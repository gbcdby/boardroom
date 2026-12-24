#!/usr/bin/env python3
"""真实 Chromium + 独立 PostgreSQL：WebUI 布局、键盘和聊天交互回归。

沿用 e2e-managed-web.py 的 Playwright 环境。--capture-only 仅保存改进前截图，
不会把基线截图当成新候选通过证据；不启动真实模型、不触碰用户数据。
"""
from __future__ import annotations
import argparse
from datetime import datetime, timezone
import json
import os
import re
from pathlib import Path
import select
import subprocess
import time
import traceback
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect
from e2e_webui_fixture import record_fixture_message_id, expected_fixture_message_ids

ROOT = Path(__file__).resolve().parent.parent

def request(page, origin, method, path, body=None):
    response = page.request.fetch(origin + path, method=method, data=body)
    assert response.ok, f"{method} {path}: {response.status} {response.text()[:400]}"
    return response.json() if response.status != 204 else None

def seed(page, origin):
    records = []
    for name in ["Boardroom 产品迭代", "设计系统与体验优化", "很长的项目名称用于验证窄窗口内容增长与换行"]:
        project = request(page, origin, "POST", "/api/projects", {"name": name})["project"]
        pid = project["id"]
        members = [request(page, origin, "POST", f"/api/projects/{pid}/members", {"kind": "human", "displayName": label})["member"] for label in ["林可", "陈一"]]
        request(page, origin, "POST", f"/api/projects/{pid}/members", {"kind": "human", "displayName": "尚未加入群组的成员"})
        root_node = request(page, origin, "POST", f"/api/projects/{pid}/org/nodes", {"name": "项目统筹", "role": "top_manager"})["node"]
        child = request(page, origin, "POST", f"/api/projects/{pid}/org/nodes", {"name": "产品设计", "role": "member", "parentId": root_node["id"]})["node"]
        request(page, origin, "PUT", f"/api/org/nodes/{root_node['id']}/assignee", {"memberId": members[0]["id"]})
        request(page, origin, "PUT", f"/api/org/nodes/{child['id']}/assignee", {"memberId": members[1]["id"]})
        groups = [request(page, origin, "POST", f"/api/projects/{pid}/groups", {"name": label, "participantMemberIds": [m["id"] for m in members]})["group"] for label in ["产品协作", "设计讨论"]]
        fixture_message_ids = {group["id"]: [] for group in groups}
        for group, text in zip(groups, ["新的协作从这里开始。\n先整理目标，再一起推进。", "这条消息只属于设计讨论。"]):
            message = request(page, origin, "POST", f"/api/groups/{group['id']}/messages", {"senderMemberId": members[0]["id"], "text": text})["message"]
            record_fixture_message_id(fixture_message_ids, message, group["id"])
            expected_fixture_message_ids(fixture_message_ids, 1, group["id"])
        expected_fixture_message_ids(fixture_message_ids, 2)
        records.append({"project": project, "members": members, "groups": groups, "fixtureMessageIds": fixture_message_ids})
    return records

def layout(page, label, strict=True):
    dimensions = page.evaluate("""() => ({ viewport: innerWidth,
      document: document.documentElement.scrollWidth, body: document.body.scrollWidth,
      title: document.querySelector('h1')?.textContent })""")
    assert dimensions["title"], f"{label}: 缺少标题"
    if strict:
        assert max(dimensions["document"], dimensions["body"]) <= dimensions["viewport"] + 1, f"{label}: 整页溢出 {dimensions}"
    return {"view": label, **dimensions}

def settle_viewport(page, width, height):
    # CDP 的 viewport 命令完成后，vw/dvh 和媒体查询可到下一帧才更新。
    # 先核实实际 viewport，再跨过布局帧；不等待或放宽任何弹窗几何断言。
    page.wait_for_function("([w, h]) => window.innerWidth === w && window.innerHeight === h", arg=[width, height])
    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")

def check_confirmation_layout(page, kind, label, width, height, report, require_overflow=False):
    settle_viewport(page, width, height)
    dialog = page.get_by_test_id("confirmation-dialog")
    body = dialog.locator(".confirm-dialog-body")
    impact = page.get_by_test_id(f"{kind}-purge-confirm")
    body.evaluate("el => { el.scrollTop = 0; }")
    measure = "el => ({ scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth })"
    before = body.evaluate(measure)
    rect = dialog.bounding_box()
    geometry = {"view": label, "width": width, "height": height, "requireOverflow": require_overflow,
        "viewport": page.evaluate("() => ({ width: innerWidth, height: innerHeight, documentWidth: document.documentElement.clientWidth })"),
        "dialog": rect, "body": body.bounding_box(), "before": before}
    report.setdefault("confirmationLayouts", []).append(geometry)
    assert rect and rect["x"] >= 0 and rect["y"] >= 0 and rect["x"] + rect["width"] <= width + 1 and rect["y"] + rect["height"] <= height + 1, f"弹窗超出视口: {geometry}"
    assert before["scrollWidth"] <= before["clientWidth"] + 1, f"影响清单横向溢出: {geometry}"
    expect(impact.locator("li").first).to_be_in_viewport(ratio=1)
    if require_overflow:
        assert before["scrollHeight"] > before["clientHeight"], f"受限高度场景必须产生正文溢出: {geometry}"
    body.evaluate("el => { el.scrollTop = el.scrollHeight; }")
    after = body.evaluate(measure)
    geometry["after"] = after
    if before["scrollHeight"] > before["clientHeight"]:
        assert after["scrollTop"] > before["scrollTop"], f"溢出正文未实际滚动: {geometry}"
        assert after["scrollTop"] >= after["scrollHeight"] - after["clientHeight"] - 1, f"未滚动到正文末尾: {geometry}"
    expect(impact.locator("p").filter(has_text="全局托管配置")).to_be_in_viewport(ratio=1)
    expect(impact.locator("p").last).to_be_in_viewport(ratio=1)
    for action in ("cancel", "confirm"):
        button = page.get_by_test_id(f"{action}-purge-{kind}")
        expect(button).to_be_in_viewport(ratio=1)
        expect(button).to_be_enabled()
        button.click(trial=True)  # 检查真实命中与可操作性，不执行取消或删除。

def observe_reconcile_requests(page, report):
    """只记录 API 请求阶段；不等待网络、不读取响应正文，也不改变拦截行为。"""
    started = time.monotonic()
    trace = {"stage": "observer-installed", "events": [], "requests": [], "active": True}
    report["memberReconcileNetwork"] = trace
    records = {}
    def record(event, request=None, **details):
        if not trace["active"]:
            return
        at = round((time.monotonic() - started) * 1000, 3)
        entry = {"event": event, "atMs": at, "stage": trace["stage"], **details}
        if request is not None:
            parsed = urlsplit(request.url)
            if not parsed.path.startswith("/api/"):
                return
            if request not in records:
                item = {"id": len(records) + 1, "method": request.method,
                    "path": parsed.path + ("?" + parsed.query if parsed.query else "")}
                records[request] = item
                trace["requests"].append(item)
            item = records[request]
            item.update({"lastEvent": event, "lastAtMs": at, **details})
            item["networkStage" if event in ("request", "response-headers", "request-finished", "request-failed") else "routeStage"] = event
            entry["requestId"] = item["id"]
        else:
            trace["stage"] = event
            entry["stage"] = event
        trace["events"].append(entry)
    handlers = {
        "request": lambda request: record("request", request),
        "response": lambda response: record("response-headers", response.request, status=response.status),
        "requestfinished": lambda request: record("request-finished", request, timing=request.timing),
        "requestfailed": lambda request: record("request-failed", request, failure=request.failure),
    }
    for event, handler in handlers.items():
        page.on(event, handler)
    def stop():
        trace["active"] = False
        for event, handler in handlers.items():
            page.remove_listener(event, handler)
    return record, stop

def confirmation_flows(page, origin, project_id, org_project_id, output, report):
    """真实操作与数据结果；仅对拒绝/响应丢失场景注入传输故障。"""
    observed = []
    toast_target_checked = False
    def collect(req):
        if req.method in ("POST", "DELETE"):
            observed.append({"path": urlsplit(req.url).path, "method": req.method, "body": json.loads(req.post_data) if req.post_data else None})
    page.on("request", collect)
    def writes(path, method):
        return [item for item in observed if item["path"] == path and item["method"] == method]
    def committed_purges(path):
        return [item for item in writes(path, "DELETE") if item["body"] and item["body"].get("confirm")]
    def toast(message):
        nonlocal toast_target_checked
        item = page.get_by_test_id("toast").filter(has_text=message)
        expect(item).to_have_count(1)
        close = item.get_by_role("button")
        if not toast_target_checked:
            close.focus()  # 暂停提示计时，测量真实桌面和窄屏命中区。
            previous_viewport = page.viewport_size
            for width, height, minimum in [(1440, 1000, 38), (390, 844, 44)]:
                page.set_viewport_size({"width": width, "height": height})
                settle_viewport(page, width, height)
                rect = close.bounding_box()
                assert rect and rect["width"] >= minimum and rect["height"] >= minimum, f"Toast关闭命中区不足：{width}px {rect}"
                filename = f"toast-close-target-{width}-light.png"
                page.screenshot(path=str(output / filename), animations="disabled")
                report["screenshots"].append(filename)
            page.set_viewport_size(previous_viewport)
            report["checks"].append("S6-AC04/05: Toast关闭按钮桌面38px/窄屏44px命中区与焦点暂停计时")
            toast_target_checked = True
        close.click()
    def check_tab_cycle():
        dialog = page.get_by_test_id("confirmation-dialog")
        for key in ("Tab", "Shift+Tab"):
            for _ in range(4):
                page.keyboard.press(key)
                assert dialog.evaluate("el => el.contains(document.activeElement)"), f"{key} 焦点离开模态窗口"
    def check_pending_focus():
        dialog = page.get_by_test_id("confirmation-dialog")
        expect(dialog.locator("h2")).to_be_focused()
        check_tab_cycle()
        expect(dialog.locator("h2")).to_be_focused()
    def cancel_with_keyboard(trigger, cancel_id="confirm-cancel"):
        dialog = page.get_by_test_id("confirmation-dialog")
        expect(dialog).to_be_visible()
        assert dialog.evaluate("el => el.tagName === 'DIALOG' && el.open"), "必须使用原生模态 dialog"
        expect(page.get_by_test_id(cancel_id)).to_be_focused()
        check_tab_cycle()
        page.keyboard.press("Escape")
        expect(dialog).not_to_be_visible()
        expect(trigger).to_be_focused()

    page.goto(origin + f"/projects/{project_id}/overview?archived=1")
    expect(page.get_by_test_id("member-list")).to_contain_text("可访问性验证成员")
    member = request(page, origin, "GET", f"/api/projects/{project_id}/members")["members"][0]
    member_path = f"/api/projects/{project_id}/members/{member['id']}"
    member_row = page.get_by_test_id("member-list").locator("li").filter(has_text=member["displayName"])
    member_row.locator("summary").click()
    remove = member_row.get_by_role("button", name="移除", exact=True)
    page.get_by_test_id("open-add-member").click()
    page.get_by_test_id("new-member-name").fill("删除成员期间保留的草稿")
    remove.click()
    expect(page.get_by_test_id("confirmation-dialog")).to_contain_text(member["displayName"])
    cancel_with_keyboard(remove)
    assert not writes(member_path, "DELETE"), "取消成员移除产生了写请求"
    assert any(item["id"] == member["id"] for item in request(page, origin, "GET", f"/api/projects/{project_id}/members")["members"])

    held = []
    def hold_remove(route):
        if route.request.method == "DELETE": held.append(route)
        else: route.continue_()
    route_pattern = "**" + member_path
    page.route(route_pattern, hold_remove)
    remove.click()
    confirm = page.get_by_test_id("confirm-submit")
    confirm.click()
    expect(confirm).to_be_disabled()
    expect(page.get_by_test_id("confirm-cancel")).to_be_disabled()
    check_pending_focus()
    confirm.dispatch_event("click")
    page.keyboard.press("Escape")
    expect(page.get_by_test_id("confirmation-dialog")).to_be_visible()
    assert len(held) == 1, "pending 中重复提交成员移除"
    held.pop().fulfill(status=409, content_type="application/json", body=json.dumps({"error": {"code": "ui_test_conflict", "message": "测试：成员关系已变化，请核对后重试"}}))
    expect(page.get_by_test_id("confirmation-error")).to_contain_text("成员关系已变化")
    expect(confirm).to_be_enabled()
    page.keyboard.press("Tab")
    expect(page.get_by_test_id("confirm-cancel")).to_be_focused()
    page.keyboard.press("Shift+Tab")
    expect(confirm).to_be_focused()
    confirm.click()
    expect(confirm).to_be_disabled()
    assert len(held) == 1
    failed_response = held.pop()
    actual = failed_response.fetch()
    assert actual.status == 204, f"真实移除未完成：{actual.status}"
    failed_response.abort("failed")  # 服务端已提交，但浏览器没有可信完成回执。
    expect(page.get_by_test_id("confirmation-error")).to_contain_text("操作结果未知")
    expect(confirm).to_be_disabled()
    page.unroute(route_pattern, hold_remove)
    recovery = page.get_by_test_id("confirmation-reconcile")
    page.get_by_test_id("confirm-cancel").focus()
    page.keyboard.press("Tab")
    expect(recovery).to_be_focused()
    page.keyboard.press("Shift+Tab")
    expect(page.get_by_test_id("confirm-cancel")).to_be_focused()
    reads = []
    reconcile_released = False
    record_reconcile, stop_reconcile_observer = observe_reconcile_requests(page, report)
    def hold_reconcile(route):
        record_reconcile("route-enter", route.request, released=reconcile_released)
        if route.request.method == "GET" and not reconcile_released:
            reads.append(route)
            record_reconcile("route-held", route.request)
        else:
            try:
                route.continue_()
                record_reconcile("route-continued", route.request)
            except Exception as error:
                record_reconcile("route-error", route.request, error=str(error))
                raise
    read_pattern = f"**/api/projects/{project_id}/members"
    page.route(read_pattern, hold_reconcile)
    try:
        record_reconcile("reconcile-click")
        with page.expect_request(lambda req: req.method == "GET" and urlsplit(req.url).path == f"/api/projects/{project_id}/members"):
            recovery.click()
        expect(recovery).to_have_count(0)
        check_pending_focus()
        assert len(reads) == 1, "权威核对应该读取成员一次"
        # unroute 移除最后一个 handler 会自动放行挂起请求；先显式放行并等待响应。
        # 核对释放后，后续成功刷新直接通过，不再次挂起。
        reconcile_released = True
        record_reconcile("held-read-release")
        with page.expect_response(lambda response: response.request.method == "GET" and urlsplit(response.url).path == f"/api/projects/{project_id}/members"):
            reads[0].continue_()
            record_reconcile("held-read-continue-returned", reads[0].request)
        expect(page.get_by_test_id("confirmation-dialog")).not_to_be_visible()
        record_reconcile("dialog-closed")
        expect(page.locator("h1")).to_be_focused()
        expect(page.get_by_test_id("new-member-name")).to_have_value("删除成员期间保留的草稿")
        page.get_by_test_id("new-member-name").fill("")
        assert len(writes(member_path, "DELETE")) == 2, "一次被拒绝、一次明确重试后，不应再次发送移除"
        assert not request(page, origin, "GET", f"/api/projects/{project_id}/members")["members"]
        toast(f"成员「{member['displayName']}」已移除。")
        report["checks"].append("S6-AC01/02/05: 成员取消/Escape与还焦；Tab/Shift+Tab边界循环；提交/核对全禁用时标题焦点；恢复slot加入/移除；pending单飞；注入409拒绝与提交后响应丢失，权威核对完成且保留草稿")
    except Exception as error:
        network = report["memberReconcileNetwork"]
        network["failure"] = {"stage": network["stage"], "error": str(error)[:5000]}
        raise
    finally:
        # 保持透明 handler 直到成功刷新与原成功断言完成；失败路径也统一清理。
        try:
            record_reconcile("unroute-start")
            page.unroute(read_pattern, hold_reconcile)
            record_reconcile("unroute-returned")
        finally:
            stop_reconcile_observer()

    group = request(page, origin, "GET", f"/api/projects/{project_id}/groups")["groups"][0]
    group_path = f"/api/groups/{group['id']}"
    page.get_by_test_id("group-management").locator("summary").click()
    archive_group = page.get_by_test_id("archive-group")
    archive_group.click()
    cancel_with_keyboard(archive_group)
    assert not writes(group_path + "/archive", "POST")
    archive_group.click()
    page.get_by_test_id("confirm-submit").click()
    expect(page.get_by_test_id("group-archived-badge")).to_be_visible()
    assert len(writes(group_path + "/archive", "POST")) == 1
    toast(f"群组「{group['name']}」已归档")
    page.get_by_test_id("restore-group").click()
    expect(page.get_by_test_id("group-archived-badge")).to_have_count(0)
    toast(f"群组「{group['name']}」已恢复")

    purge_group = page.get_by_test_id("purge-group")
    purge_group.click()
    expect(page.get_by_test_id("group-purge-confirm")).to_contain_text("记忆正文与版本历史全部保留")
    expect(page.get_by_test_id("confirm-purge-group")).to_be_enabled()
    cancel_with_keyboard(purge_group, "cancel-purge-group")
    assert not committed_purges(group_path), "预览取消不能发送确认 token"
    assert len(request(page, origin, "GET", f"/api/projects/{project_id}/groups")["groups"]) == 1
    with page.expect_response(lambda r: r.url.endswith(group_path) and r.request.method == "DELETE") as preview_response:
        purge_group.click()
    previous_token = preview_response.value.json()["confirmation"]["token"]
    def changed_confirmation(route):
        if route.request.method == "DELETE" and route.request.post_data:
            route.fulfill(status=409, content_type="application/json", body=json.dumps({"error": {"code": "confirmation_changed", "message": "测试：删除影响已变化，请重新预览"}}))
        else: route.continue_()
    group_pattern = "**" + group_path
    page.route(group_pattern, changed_confirmation)
    page.get_by_test_id("confirm-purge-group").click()
    expect(page.get_by_test_id("confirmation-error")).to_contain_text("删除影响已变化")
    expect(page.get_by_test_id("confirm-purge-group")).to_be_disabled()
    page.get_by_test_id("cancel-purge-group").focus()
    page.keyboard.press("Tab")
    expect(page.get_by_test_id("confirmation-preview")).to_be_focused()
    page.keyboard.press("Shift+Tab")
    expect(page.get_by_test_id("cancel-purge-group")).to_be_focused()
    page.unroute(group_pattern, changed_confirmation)
    with page.expect_response(lambda r: r.url.endswith(group_path) and r.request.method == "DELETE") as latest_response:
        page.get_by_test_id("confirmation-preview").click()
    latest_token = latest_response.value.json()["confirmation"]["token"]
    expect(page.get_by_test_id("cancel-purge-group")).to_be_focused()
    assert previous_token != latest_token
    assert len(committed_purges(group_path)) == 1, "重新预览不能自动删除"
    page.get_by_test_id("confirm-purge-group").click()
    expect(page.get_by_test_id("confirmation-dialog")).not_to_be_visible()
    assert len(committed_purges(group_path)) == 2
    assert committed_purges(group_path)[-1]["body"]["confirm"] == latest_token
    assert not request(page, origin, "GET", f"/api/projects/{project_id}/groups?includeArchived=true")["groups"]
    toast(f"群组「{group['name']}」已永久删除")
    report["checks"].append("S6-AC01/03: 群归档取消/确认/恢复；群purge取消；注入confirmation_changed后重新预览及再次确认，实际删除仅使用新token（不作为后端CAS证据）")

    page.get_by_test_id("project-actions").locator("summary").click()
    archive_project = page.get_by_test_id("archive-project")
    archive_project.click()
    cancel_with_keyboard(archive_project)
    assert not writes(f"/api/projects/{project_id}/archive", "POST")
    archive_project.click()
    page.get_by_test_id("confirm-submit").click()
    expect(page.get_by_test_id("project-archived-badge")).to_be_visible()
    expect(page.get_by_test_id("new-member-name")).to_be_disabled()
    assert len(writes(f"/api/projects/{project_id}/archive", "POST")) == 1
    toast("项目「浏览器操作创建的项目」已归档")
    page.get_by_test_id("restore-project").click()
    expect(page.get_by_test_id("project-archived-badge")).to_have_count(0)
    toast("项目「浏览器操作创建的项目」已恢复")
    project_path = f"/api/projects/{project_id}"
    purge_project = page.get_by_test_id("purge-project")
    purge_project.click()
    expect(page.get_by_test_id("project-purge-confirm")).to_contain_text("组织岗位")
    expect(page.get_by_test_id("confirm-purge-project")).to_be_enabled()
    for width, height in [(1440, 1000), (390, 844), (390, 560)]:
        page.set_viewport_size({"width": width, "height": height})
        check_confirmation_layout(page, "project", f"confirmation-{width}x{height}", width, height, report, require_overflow=height == 560)
        filename = f"confirmation-project-purge-{width}x{height}-light.png"
        page.screenshot(path=str(output / filename), animations="disabled")
        report["screenshots"].append(filename)
        report["layouts"].append(layout(page, f"confirmation-{width}x{height}"))
    cancel_with_keyboard(purge_project, "cancel-purge-project")
    assert not committed_purges(project_path)
    assert any(item["id"] == project_id for item in request(page, origin, "GET", "/api/projects?includeArchived=true")["projects"])
    page.set_viewport_size({"width": 1440, "height": 1000})
    purge_project.click()
    page.get_by_test_id("confirm-purge-project").click()
    expect(page.get_by_test_id("confirmation-dialog")).not_to_be_visible()
    expect(page.locator("h1")).to_be_focused()
    assert len(committed_purges(project_path)) == 1
    assert not any(item["id"] == project_id for item in request(page, origin, "GET", "/api/projects?includeArchived=true")["projects"])
    toast("项目「浏览器操作创建的项目」已永久删除。")
    report["checks"].append("S6-AC01/03/04/05: 项目归档/恢复与只读保护，purge清单1440x1000/390x844可达及390x560正文实际滚动、末尾保留说明与按钮可操作，取消与单次确认，目标消失后标题还焦及全局Toast")

    org = request(page, origin, "GET", f"/api/projects/{org_project_id}/org")
    target = next(node for node in org["nodes"] if node["name"] == "产品设计")
    child = request(page, origin, "POST", f"/api/projects/{org_project_id}/org/nodes", {"name": "验证下级提升", "role": "member", "parentId": target["id"]})["node"]
    page.goto(origin + f"/projects/{org_project_id}/org")
    page.locator(f"button[aria-controls='node-editor-{target['id']}']").click()
    editor = page.get_by_role("region", name="编辑岗位：产品设计", exact=True)
    delete_node = editor.get_by_role("button", name="删除岗位", exact=True)
    delete_node.click()
    expect(page.get_by_test_id("confirmation-dialog")).to_contain_text("下级岗位会移交给上级")
    cancel_with_keyboard(delete_node)
    node_path = f"/api/org/nodes/{target['id']}"
    assert not writes(node_path, "DELETE")
    delete_node.click()
    page.get_by_test_id("confirm-submit").click()
    expect(page.get_by_test_id("confirmation-dialog")).not_to_be_visible()
    expect(page.locator("h1")).to_be_focused()
    assert len(writes(node_path, "DELETE")) == 1
    latest_org = request(page, origin, "GET", f"/api/projects/{org_project_id}/org")
    assert not any(node["id"] == target["id"] for node in latest_org["nodes"])
    assert next(node for node in latest_org["nodes"] if node["id"] == child["id"])["parentId"] == target["parentId"]
    assert len(latest_org["members"]) == len(org["members"]), "删除岗位不能删除成员"
    toast("岗位「产品设计」已删除，成员与历史保留。")
    report["checks"].append("S6-AC01/05: 岗位删除取消/确认、下级提升与成员保留，目标消失后可用焦点")
    report["confirmationRequests"] = {"member": len(writes(member_path, "DELETE")), "groupArchive": len(writes(group_path + "/archive", "POST")), "groupPurgeWithToken": len(committed_purges(group_path)), "projectArchive": len(writes(project_path + "/archive", "POST")), "projectPurgeWithToken": len(committed_purges(project_path)), "orgDelete": len(writes(node_path, "DELETE"))}
    page.remove_listener("request", collect)

def purge_snapshot_flows(page, origin, output, report):
    """#130：实际HTTP写入改变快照；不拦截或伪造确认响应。"""
    page.set_viewport_size({"width": 1440, "height": 1000})
    project = request(page, origin, "POST", "/api/projects", {"name": "删除快照真实集成"})["project"]
    project_id = project["id"]
    member = request(page, origin, "POST", f"/api/projects/{project_id}/members", {"kind": "human", "displayName": "另一入口的发信人"})["member"]
    groups = [request(page, origin, "POST", f"/api/projects/{project_id}/groups", {"name": name, "participantMemberIds": [member["id"]]})["group"] for name in ["快照目标群", "项目确认时的群"]]
    page.goto(origin + f"/projects/{project_id}/overview")
    expect(page.get_by_test_id("group-list")).to_contain_text(groups[0]["name"])
    report["purgeSnapshotFlows"] = []
    for kind, group in zip(["group", "project"], groups):
        target = f"/api/groups/{group['id']}" if kind == "group" else f"/api/projects/{project_id}"
        if kind == "group":
            row = page.get_by_test_id("group-list").locator("li").filter(has_text=group["name"])
            row.get_by_test_id("group-management").locator("summary").click()
            trigger = row.get_by_test_id("purge-group")
        else:
            details = page.get_by_test_id("project-actions")
            if not details.evaluate("el => el.open"): details.locator("summary").click()
            trigger = page.get_by_test_id("purge-project")
        with page.expect_response(lambda r: r.url.endswith(target) and r.request.method == "DELETE") as initial_response:
            trigger.click()
        assert initial_response.value.status == 409
        initial = initial_response.value.json()["confirmation"]
        message = request(page, origin, "POST", f"/api/groups/{group['id']}/messages", {"senderMemberId": member["id"], "text": f"{kind}预览之后由另一HTTP入口写入"})["message"]
        confirm = page.get_by_test_id(f"confirm-purge-{kind}")
        with page.expect_response(lambda r: r.url.endswith(target) and r.request.method == "DELETE") as refused_response:
            confirm.click()
        refused = refused_response.value.json()
        assert refused_response.value.status == 409 and refused["error"]["code"] == "confirmation_changed"
        expect(page.get_by_test_id("confirmation-error")).to_contain_text("影响范围已变化")
        expect(confirm).to_be_disabled()
        assert page.request.get(origin + target).status == 200
        assert any(item["id"] == message["id"] for item in request(page, origin, "GET", f"/api/groups/{group['id']}/messages")["messages"]), "被拒确认清掉了新事实"
        consumed = page.request.delete(origin + target, data={"confirm": initial["token"]})
        assert consumed.status == 400 and consumed.json()["error"]["code"] == "invalid_confirmation"
        filename = f"purge-snapshot-{kind}-changed-1440-light.png"
        page.screenshot(path=str(output / filename), animations="disabled")
        report["screenshots"].append(filename)
        with page.expect_response(lambda r: r.url.endswith(target) and r.request.method == "DELETE") as latest_response:
            page.get_by_test_id("confirmation-preview").click()
        latest = latest_response.value.json()["confirmation"]
        assert latest["token"] != initial["token"]
        assert latest["cascade"]["messages"] == initial["cascade"]["messages"] + 1
        assert page.request.get(origin + target).status == 200, "重新预览不能自动删除"
        expect(confirm).to_be_enabled()
        with page.expect_response(lambda r: r.url.endswith(target) and r.request.method == "DELETE") as deleted_response:
            confirm.click()
        assert deleted_response.value.status == 204
        assert json.loads(deleted_response.value.request.post_data)["confirm"] == latest["token"]
        expect(page.get_by_test_id("confirmation-dialog")).not_to_be_visible()
        assert page.request.get(origin + target).status == 404
        if kind == "group":
            assert any(item["id"] == member["id"] for item in request(page, origin, "GET", f"/api/projects/{project_id}/members")["members"])
            assert page.request.get(origin + f"/api/groups/{groups[1]['id']}").status == 200
        report["purgeSnapshotFlows"].append({"kind": kind, "target": target, "newMessageId": message["id"], "before": initial["cascade"], "after": latest["cascade"], "rejection": refused, "consumedTokenStatus": consumed.status, "confirmedStatus": deleted_response.value.status, "preservedBeforeReconfirmation": True})
    report["checks"].append("S6-AC03 / #130: 项目与群均走真实预览→另一HTTP入口新增消息→409 confirmation_changed且完整保留→旧token作废→重预览不自动删除→再次点击才204；群成员与其他群保留")

def purge_runtime_impact_flows(page, origin, workdir, output, report):
    """R-S6-CONFIRM-REQ-001：真实托管关系变动；只有预留关系删除数量从0变1。"""
    project = request(page, origin, "POST", "/api/projects", {"name": "托管删除影响清单"})["project"]
    project_id = project["id"]
    groups = [request(page, origin, "POST", f"/api/projects/{project_id}/groups", {"name": name})["group"] for name in ["托管清单目标群", "保留成员关系的其他群"]]
    retained_project = request(page, origin, "POST", "/api/projects", {"name": "托管配置的其他项目"})["project"]
    retained_group = request(page, origin, "POST", f"/api/projects/{retained_project['id']}/groups", {"name": "保留托管绑定"})["group"]
    runtime = request(page, origin, "POST", "/api/runtimes", {
        "name": "跨群与跨项目的托管配置", "backend": "claude-code", "defaults": {"workdir": workdir},
        "bindings": [{"projectId": project_id, "groupId": group["id"]} for group in groups]
        + [{"projectId": retained_project["id"], "groupId": retained_group["id"]}],
    })["runtime"]
    selected = next(item["binding"] for item in runtime["bindings"] if item["binding"]["groupId"] == groups[0]["id"])
    sibling = next(item["binding"] for item in runtime["bindings"] if item["binding"]["groupId"] == groups[1]["id"])
    retained = next(item["binding"] for item in runtime["bindings"] if item["binding"]["groupId"] == retained_group["id"])
    assert selected["memberId"] == sibling["memberId"]
    assert all(item["binding"]["desiredState"] == "stopped" and item["runner"]["state"] == "stopped" for item in runtime["bindings"]), "创建验证配置不得启动模型"
    runtime_path = f"/api/runtimes/{runtime['runtime']['id']}"
    project_path = f"/api/projects/{project_id}"
    group_path = f"/api/groups/{groups[0]['id']}"
    runtime_labels = {"agentRuntimeBindings": "托管群绑定", "agentRunnerStates": "托管运行状态", "agentRuntimeMembers": "托管成员预留关系"}

    def visible_impact(kind, cascade):
        impact = page.get_by_test_id(f"{kind}-purge-confirm")
        for field, label in runtime_labels.items():
            expect(impact.get_by_text(f"{label}：{cascade[field]} 条", exact=True)).to_be_visible()
        return impact

    def capture_impact(kind, phase, cascade):
        for width, height in [(1440, 1000), (390, 844), (390, 560)]:
            page.set_viewport_size({"width": width, "height": height})
            impact = visible_impact(kind, cascade)
            check_confirmation_layout(page, kind, f"purge-runtime-{kind}-{phase}-{width}x{height}", width, height, report, require_overflow=kind == "project" and height == 560)
            for field, label in runtime_labels.items():
                expect(impact.get_by_text(f"{label}：{cascade[field]} 条", exact=True)).to_be_in_viewport()
            filename = f"purge-runtime-{kind}-{phase}-{width}x{height}-light.png"
            page.screenshot(path=str(output / filename), animations="disabled")
            report["screenshots"].append(filename)
            report["layouts"].append(layout(page, f"purge-runtime-{kind}-{phase}-{width}x{height}"))
        page.set_viewport_size({"width": 1440, "height": 1000})

    page.goto(origin + f"/projects/{project_id}/overview")
    row = page.get_by_test_id("group-list").locator("li").filter(has_text=groups[0]["name"])
    row.get_by_test_id("group-management").locator("summary").click()
    with page.expect_response(lambda r: r.url.endswith(group_path) and r.request.method == "DELETE") as initial_response:
        row.get_by_test_id("purge-group").click()
    assert initial_response.value.status == 409
    initial = initial_response.value.json()["confirmation"]
    assert {key: initial["cascade"][key] for key in runtime_labels} == {"agentRuntimeBindings": 1, "agentRunnerStates": 1, "agentRuntimeMembers": 0}
    expect(visible_impact("group", initial["cascade"])).to_contain_text("全局托管配置和项目成员保留")
    capture_impact("group", "before", initial["cascade"])
    request(page, origin, "DELETE", f"/api/runtime-bindings/{sibling['id']}")
    confirm = page.get_by_test_id("confirm-purge-group")
    with page.expect_response(lambda r: r.url.endswith(group_path) and r.request.method == "DELETE") as refused_response:
        confirm.click()
    refused = refused_response.value.json()
    assert refused_response.value.status == 409 and refused["error"]["code"] == "confirmation_changed"
    expect(page.get_by_test_id("confirmation-error")).to_contain_text("影响范围已变化")
    expect(confirm).to_be_disabled()
    visible_impact("group", initial["cascade"])
    assert page.request.get(origin + group_path).status == 200
    assert page.request.get(origin + f"/api/runtime-bindings/{selected['id']}").status == 200, "被拒的确认不能删除原绑定"
    consumed = page.request.delete(origin + group_path, data={"confirm": initial["token"]})
    assert consumed.status == 400 and consumed.json()["error"]["code"] == "invalid_confirmation"
    with page.expect_response(lambda r: r.url.endswith(group_path) and r.request.method == "DELETE") as latest_response:
        page.get_by_test_id("confirmation-preview").click()
    latest = latest_response.value.json()["confirmation"]
    assert latest["token"] != initial["token"]
    assert latest["cascade"] == {**initial["cascade"], "agentRuntimeMembers": 1}, "此场景只允许预留关系的删除影响从0变1"
    impact = visible_impact("group", latest["cascade"])
    expect(impact.get_by_text("托管成员预留关系：0 条", exact=True)).to_have_count(0)
    expect(impact).to_contain_text("其他群的托管绑定与运行状态保留")
    expect(impact).to_contain_text("仅清除删除后不再有其他群绑定的未占用预留关系")
    capture_impact("group", "repreview", latest["cascade"])
    assert page.request.get(origin + group_path).status == 200, "新清单显示后仍须再次明确确认"
    expect(confirm).to_be_enabled()
    with page.expect_response(lambda r: r.url.endswith(group_path) and r.request.method == "DELETE") as group_deleted:
        confirm.click()
    assert group_deleted.value.status == 204
    assert json.loads(group_deleted.value.request.post_data)["confirm"] == latest["token"]
    expect(page.get_by_test_id("confirmation-dialog")).not_to_be_visible()
    assert page.request.get(origin + group_path).status == 404
    assert page.request.get(origin + f"/api/runtime-bindings/{selected['id']}").status == 404
    assert any(item["id"] == selected["memberId"] for item in request(page, origin, "GET", project_path + "/members")["members"])
    assert any(item["id"] == selected["memberId"] for item in request(page, origin, "GET", f"/api/groups/{groups[1]['id']}/participants")["participants"]), "其他群的成员关系必须保留"
    after_group = page.request.delete(origin + project_path)
    assert after_group.status == 409
    after_group_counts = after_group.json()["confirmation"]["cascade"]
    assert all(after_group_counts[key] == 0 for key in runtime_labels), "删群后确实清除目标项目的托管预留关系"
    surviving_runtime = request(page, origin, "GET", runtime_path)["runtime"]
    assert [item["binding"]["id"] for item in surviving_runtime["bindings"]] == [retained["id"]]

    # 重新绑定保留下来的成员，让项目确认分支也展示真实非零的三项影响。
    request(page, origin, "POST", runtime_path + "/bindings", {"projectId": project_id, "groupId": groups[1]["id"], "expectedRuntimeRevision": surviving_runtime["runtime"]["revision"]})
    details = page.get_by_test_id("project-actions")
    if not details.evaluate("el => el.open"): details.locator("summary").click()
    with page.expect_response(lambda r: r.url.endswith(project_path) and r.request.method == "DELETE") as project_preview:
        page.get_by_test_id("purge-project").click()
    project_confirmation = project_preview.value.json()["confirmation"]
    assert {key: project_confirmation["cascade"][key] for key in runtime_labels} == {"agentRuntimeBindings": 1, "agentRunnerStates": 1, "agentRuntimeMembers": 1}
    project_impact = visible_impact("project", project_confirmation["cascade"])
    expect(project_impact).to_contain_text("全局托管配置和 Agent 身份保留")
    expect(project_impact).to_contain_text("其他项目的成员、托管群绑定与运行状态保留")
    capture_impact("project", "preview", project_confirmation["cascade"])
    assert page.request.get(origin + project_path).status == 200
    with page.expect_response(lambda r: r.url.endswith(project_path) and r.request.method == "DELETE") as project_deleted:
        page.get_by_test_id("confirm-purge-project").click()
    assert project_deleted.value.status == 204
    assert json.loads(project_deleted.value.request.post_data)["confirm"] == project_confirmation["token"]
    expect(page.get_by_test_id("confirmation-dialog")).not_to_be_visible()
    assert page.request.get(origin + project_path).status == 404
    preserved_runtime = request(page, origin, "GET", runtime_path)["runtime"]
    assert preserved_runtime["runtime"] == runtime["runtime"], "永久删除项目不能修改全局托管配置"
    assert [item["binding"]["id"] for item in preserved_runtime["bindings"]] == [retained["id"]]
    assert preserved_runtime["bindings"][0]["runner"]["state"] == "stopped"
    assert page.request.get(origin + f"/api/groups/{retained_group['id']}").status == 200
    assert any(item["id"] == retained["memberId"] for item in request(page, origin, "GET", f"/api/projects/{retained_project['id']}/members")["members"])
    report["purgeRuntimeImpactFlows"] = {"groupBefore": initial["cascade"], "groupAfter": latest["cascade"], "rejection": refused,
        "consumedTokenStatus": consumed.status, "groupConfirmedStatus": group_deleted.value.status, "afterGroup": after_group_counts,
        "projectPreview": project_confirmation["cascade"], "projectConfirmedStatus": project_deleted.value.status,
        "preservedRuntimeId": runtime["runtime"]["id"], "preservedBindingId": retained["id"], "preservedMemberId": retained["memberId"]}
    report["checks"].append("R-S6-CONFIRM-REQ-001 / S6-AC03/05: 实际托管绑定与状态非零，跨群关系变化仅使预留关系0→1；旧确认409且作废，新预览明确展示1并等待再次确认；项目分支显示1/1/1，390/1440长清单与动作可达，全局配置/项目成员/其他群与其他项目关系按政策保留")

def exercise_taskflow(page, origin, records, report, output):
    """#180 阶段 1：P03 只读看板的切 tab、空态、失败态、键盘与响应式显式断言。"""
    project_id = records[0]["project"]["id"]
    task_path = f"/api/projects/{project_id}/tasks"

    page.goto(origin + "/?view=tasks")
    board = page.get_by_test_id("p03-taskflow")
    expect(board).to_be_visible()
    tab = page.get_by_test_id("p03-tasks-tab")
    expect(tab).to_have_attribute("aria-pressed", "true")
    title = board.locator("#taskflow-title")
    expect(title).to_contain_text("真实数据")
    expect(title).not_to_contain_text("示例数据")
    detail_title = page.get_by_test_id("p03-task-detail").locator("#task-detail-title")
    expect(detail_title).to_contain_text("真实数据")
    expect(detail_title).not_to_contain_text("示例数据")
    expect(page.get_by_test_id("p03-task-column")).to_have_count(5)
    assert [request(page, origin, "GET", task_path)["tasks"]] == [[]], "种子项目不应预置任务"
    expect(page.get_by_test_id("p03-board-empty")).to_be_visible()
    assert page.get_by_test_id("p03-task-card").count() == 0
    assert not any(label in board.inner_text() for label in ["前端工程师", "协作总览升级", "成员会话侧栏"])
    report["checks"].append("P03-01: 切 tab/深链显示真实看板五列；空任务列表为空看板，无示例任务注入")

    failed_task_requests = []

    def fail_tasks(route):
        failed_task_requests.append(route.request)
        route.fulfill(status=503, content_type="application/json", body=json.dumps({"error": {"code": "ui_test_unavailable", "message": "任务来源暂不可用"}}))

    # Let the first graph request fail while the overview's startup health read is still held.
    held_startup_health = []
    health_pattern = "**/api/health"

    def hold_startup_health(route):
        held_startup_health.append(route)

    page.route(health_pattern, hold_startup_health, times=1)
    page.route(f"**{task_path}", fail_tasks)
    with page.expect_request(health_pattern):
        page.goto(origin + "/?view=tasks")
    expect(page.get_by_test_id("p03-board-error")).to_be_visible()
    expect(page.get_by_test_id("p03-board-error")).to_contain_text("任务来源读取失败")
    expect(page.get_by_test_id("p03-task-refresh")).to_be_visible()
    assert page.get_by_test_id("p03-task-card").count() == 0
    refresh = page.get_by_test_id("p03-task-refresh")
    refresh.focus()
    expect(refresh).to_be_focused()
    focused_retry = refresh.element_handle()
    assert focused_retry is not None
    overview = page.locator(".overview-metrics")
    expect(overview).to_have_attribute("aria-busy", "true")
    assert len(held_startup_health) == 1, "应恰好挂起一次挂载健康读取"
    held_startup_health.pop().continue_()
    expect(overview).to_have_attribute("aria-busy", "false")
    assert focused_retry.evaluate("(node) => node.isConnected && document.activeElement === node")
    expect(refresh).to_be_focused()
    assert len(failed_task_requests) == 1, "挂载概览完成不能重新请求同项目任务"
    page.unroute(f"**{task_path}", fail_tasks)
    with page.expect_response(lambda response: response.request.method == "GET"
                              and urlsplit(response.url).path == task_path and response.status == 200):
        page.keyboard.press("Enter")
    expect(page.get_by_test_id("p03-board-empty")).to_be_visible()
    expect(tab).to_be_focused()
    report["checks"].append("P03-02: 任务读取失败显示来源与重试入口，无示例回填；键盘 Enter 重试后焦点返回 tab")

    members_tab = page.get_by_role("button", name="成员关系", exact=True)
    members_tab.focus()
    page.keyboard.press("Enter")
    expect(page.get_by_test_id("p03-taskflow")).to_have_count(0)
    expect(members_tab).to_have_attribute("aria-pressed", "true")
    tab.focus()
    page.keyboard.press("Enter")
    expect(page.get_by_test_id("p03-taskflow")).to_be_visible()
    report["checks"].append("P03-03: 分段切换可键盘完成，任务详情与看板同步显示当前项目真实范围")

    for width, height, theme in [(1440, 1000, "light"), (390, 844, "light"), (1440, 1000, "dark"), (390, 844, "dark")]:
        page.set_viewport_size({"width": width, "height": height})
        page.emulate_media(color_scheme=theme, reduced_motion="reduce")
        page.goto(origin + "/?view=tasks")
        page.wait_for_timeout(450)
        expect(page.get_by_test_id("p03-taskflow")).to_be_visible()
        expect(page.get_by_test_id("p03-task-column")).to_have_count(5)
        key = f"taskflow-{width}-{theme}"
        report["layouts"].append(layout(page, key, strict=True))
        page.screenshot(path=str(output / f"{key}.png"), full_page=True, animations="disabled")
        report["screenshots"].append(f"{key}.png")
    report["checks"].append("P03-04: 390/1440 × 浅/深 + reduce 下五列看板无横向溢出并留截图")
    page.emulate_media(color_scheme="light", reduced_motion="no-preference")
    page.set_viewport_size({"width": 1440, "height": 1000})

def exercise_member_filter(page, origin, records, output, report):
    project_id = records[0]["project"]["id"]
    group_a, group_b = [g["id"] for g in records[0]["groups"]]
    group_control = page.get_by_test_id("p01-group-accessible")
    canvas = page.get_by_test_id("p01-graph-canvas-element")
    picker = page.get_by_test_id("p01-member-filter")
    search = page.get_by_test_id("p01-member-search")
    results = page.get_by_test_id("p01-member-search-result")
    # 通过真实项目路由选定作用域；/ 是全局工作台。
    page.goto(origin + f"/projects/{project_id}/overview")
    page.wait_for_function("id => localStorage.getItem('agent-studio:lastProjectId') === id", arg=project_id)
    for width, height, theme in [(1440, 1000, "light"), (390, 844, "light"), (1440, 1000, "dark"), (390, 844, "dark")]:
        page.set_viewport_size({"width": width, "height": height})
        page.emulate_media(color_scheme=theme, reduced_motion="reduce")
        page.goto(origin + "/")
        expect(canvas).to_be_visible()
        expect(group_control).to_have_count(2)
        expect(picker).to_be_enabled()
        expect(picker.locator("option")).to_have_count(3)
        settle_viewport(page, width, height)
        original_height = canvas.evaluate("el => el.height")
        requests = []
        def collect(req):
            path = urlsplit(req.url).path
            # 独立 15 秒健康轮询不是成员筛选产生的请求；所有其它 API
            # 读取及全部写入（含 health 的非 GET）都不能被过滤掉。
            if "/api/" in path and (req.method, path) != ("GET", "/api/health"):
                requests.append((req.method, path))
        page.on("request", collect)
        try:
            expect(search).to_be_enabled()
            search.fill(" 林可 ")
            expect(results).to_have_count(2)
            expect(results.filter(has_text="产品协作")).to_have_count(1)
            expect(results.filter(has_text="设计讨论")).to_have_count(1)
            expect(group_control).to_have_count(2)
            expect(page.get_by_test_id("p01-message-accessible")).to_have_count(2)
            assert canvas.evaluate("el => el.height") == original_height, "搜索不应改变原画布布局"
            search_key = f"member-search-{width}-{theme}"
            report["layouts"].append(layout(page, search_key, strict=True))
            page.screenshot(path=str(output / f"{search_key}.png"), full_page=True, animations="disabled")
            report["screenshots"].append(f"{search_key}.png")
            picker.focus()
            page.keyboard.press("Shift+Tab")
            page.keyboard.press("Tab")
            expect(picker).to_be_focused()
            picker.select_option(group_b)
            expect(picker).to_have_value(group_b)
            expect(picker).to_be_focused()
            expect(group_control).to_have_count(1)
            expect(group_control).to_have_attribute("data-group-id", group_b)
            expect(results).to_have_count(1)
            expect(results.first).to_contain_text("设计讨论")
            expect(page.get_by_test_id("p01-filter-status")).to_contain_text("隐藏 2 个群成员")
            expect(page.get_by_test_id("p01-message-accessible")).to_have_count(1)
            expect(page.get_by_test_id("p01-message-layer-status")).to_contain_text("当前显示 1 条标记 · 项目共 2 条")
            key = f"member-filter-{width}-{theme}"
            report["layouts"].append(layout(page, key, strict=True))
            page.screenshot(path=str(output / f"{key}.png"), full_page=True, animations="disabled")
            report["screenshots"].append(f"{key}.png")
            picker.select_option(index=0)
            expect(picker).to_be_focused()
            expect(group_control).to_have_count(2)
            expect(page.get_by_test_id("p01-filter-status")).to_have_count(0)
            expect(page.get_by_test_id("p01-message-accessible")).to_have_count(2)
            expect(page.get_by_test_id("p01-message-layer-status")).to_contain_text("当前显示 2 条标记 · 项目共 2 条")
            expect(results).to_have_count(2)
            search.fill("没有授权可读的名称")
            expect(results).to_have_count(0)
            expect(page.get_by_test_id("p01-member-search-results")).to_contain_text("未找到可读取的群成员")
            page.get_by_test_id("p01-member-search-clear").click()
            expect(search).to_be_focused()
            expect(search).to_have_value("")
            expect(page.get_by_test_id("p01-member-search-results")).to_have_count(0)
            search.fill("林可")
            search.press("Escape")
            expect(search).to_be_focused()
            expect(search).to_have_value("")
            settle_viewport(page, width, height)
            assert canvas.evaluate("el => el.height") == original_height, "清空筛选未恢复原画布布局"
            assert requests == [], f"仅筛选不应产生业务 API 请求: {requests}"
        finally:
            page.remove_listener("request", collect)
    # 明确导航才允许现有群内检查器只读请求；搜索本身没有该请求。
    search.fill("林可")
    requests = []
    page.on("request", collect)
    try:
        result = results.filter(has_text="设计讨论")
        result.focus()
        with page.expect_request(lambda req: req.method == "GET" and urlsplit(req.url).path == f"/api/groups/{group_b}/messages"):
            page.keyboard.press("Enter")
        expect(page.get_by_test_id("p02-inspector-messages")).to_contain_text("这条消息只属于设计讨论。")
        assert requests == [("GET", f"/api/groups/{group_b}/messages")], f"搜索结果导航只允许当前群只读消息: {requests}"
    finally:
        page.remove_listener("request", collect)
    page.get_by_role("button", name="关闭会话检查器").click()
    page.get_by_test_id("p01-member-search-clear").click()
    report["checks"].append("P01-#178:搜索只看当前快照/群，同名分群、零查询请求、空态/清空焦点，仅明确 Enter 读取所属群检查器")
    report["checks"].append("P01-#178:真实群筛选、Tab 焦点、还原布局、过滤后方向来源及零筛选相关 API 请求")
    page.emulate_media(color_scheme="light", reduced_motion="no-preference")
    page.set_viewport_size({"width": 1440, "height": 1000})

def exercise_inspector_retry(page, origin, records, output, report):
    """#179 阶段1：真实当前群 GET 的可恢复错误，以及实际浏览器取消信号。"""
    pid = records[0]["project"]["id"]
    group_a, group_b = [group["id"] for group in records[0]["groups"]]
    path_a, path_b = [f"/api/groups/{gid}/messages" for gid in (group_a, group_b)]
    page.goto(origin + f"/projects/{pid}/overview")
    page.wait_for_function("id => localStorage.getItem('agent-studio:lastProjectId') === id", arg=pid)
    group_controls = page.get_by_test_id("p01-group-accessible")
    a = group_controls.and_(page.locator(f'[data-group-id="{group_a}"]'))
    b = group_controls.and_(page.locator(f'[data-group-id="{group_b}"]'))
    refresh = page.get_by_test_id("p02-inspector-refresh")
    messages = page.get_by_test_id("p02-inspector-messages")
    snapshot = page.get_by_test_id("p01-snapshot-state")
    def current_graph():
        page.goto(origin + "/")
        expect(group_controls).to_have_count(2)
        expect(snapshot).to_contain_text("上次关系快照")
        expect(snapshot).not_to_contain_text("提示连接未就绪")
        expect(page.get_by_test_id("p01-graph-refreshing")).to_have_count(0)
    def select_group(control):
        control.focus(); page.keyboard.press("Enter")
    for width, height, theme in [(1440,1000,"light"),(390,844,"light"),(1440,1000,"dark"),(390,844,"dark")]:
        page.set_viewport_size({"width":width,"height":height})
        page.emulate_media(color_scheme=theme,reduced_motion="reduce")
        current_graph()
        requests=[]
        def collect(req):
            path=urlsplit(req.url).path
            if "/api/" in path and (req.method,path)!=("GET","/api/health"):
                requests.append((req.method,path))
        def transient_failure(route):
            assert route.request.method == "GET"
            route.fulfill(status=503,content_type="application/json",body=json.dumps({"error":{"code":"fixture_unavailable","message":"暂时不可读"}}))
        page.on("request",collect)
        page.route(origin+path_a,transient_failure)
        try:
            select_group(a)
            expect(page.get_by_test_id("p02-inspector-error")).to_be_visible()
            expect(messages).to_have_count(0)
            expect(refresh).to_have_text("重试读取")
            expect(refresh).to_be_enabled()
            refresh.focus()
            key=f"inspector-retry-{width}-{theme}"
            settle_viewport(page,width,height)
            report["layouts"].append(layout(page,key,strict=True))
            page.screenshot(path=str(output/f"{key}.png"),full_page=True,animations="disabled")
            report["screenshots"].append(f"{key}.png")
            page.unroute(origin+path_a,transient_failure)
            with page.expect_response(lambda r:r.request.method=="GET" and urlsplit(r.url).path==path_a and r.status==200):
                page.keyboard.press("Enter")
            expect(messages).to_contain_text("新的协作从这里开始。")
            expect(messages).not_to_contain_text("这条消息只属于设计讨论。")
            expect(refresh).to_have_text("刷新本群消息")
            expect(refresh).to_be_focused()
            assert requests==[("GET",path_a),("GET",path_a)],requests
        finally:
            page.unroute(origin+path_a,transient_failure)
            page.remove_listener("request",collect)
        page.get_by_role("button",name="关闭会话检查器").click()
    # Hold the old group's real GET at the browser transport, observe its
    # AbortSignal and actual fetch AbortError, then read the other authorized group.
    current_graph()
    page.evaluate("""path => {
      const native=window.fetch; window.__p02Abort={captured:false,aborted:false,rejected:false};
      window.fetch=function(input,init) {
        if(new URL(typeof input==='string'?input:input.url,location.href).pathname!==path)
          return native.apply(this,arguments);
        const signal=init?.signal; window.__p02Abort.captured=signal instanceof AbortSignal;
        signal?.addEventListener('abort',()=>{window.__p02Abort.aborted=true},{once:true});
        return native.apply(this,arguments).catch(error=>{window.__p02Abort.rejected=error?.name==='AbortError';throw error;});
      };
    }""",path_a)
    held=[]
    def hold(route): held.append(route)
    page.route(origin+path_a,hold)
    try:
        with page.expect_request(lambda req:req.method=="GET" and urlsplit(req.url).path==path_a):
            select_group(a)
        expect(page.get_by_test_id("p02-inspector-loading")).to_be_visible()
        page.wait_for_function("window.__p02Abort.captured")
        select_group(b)
        expect(messages).to_contain_text("这条消息只属于设计讨论。")
        expect(messages).not_to_contain_text("新的协作从这里开始。")
        page.wait_for_function("window.__p02Abort.aborted && window.__p02Abort.rejected")
        assert page.evaluate("window.__p02Abort") == {"captured":True,"aborted":True,"rejected":True}
    finally:
        # The native fetch has already rejected. Resolve the test interception
        # only for transport cleanup (never produce an old group response).
        for route in held:
            try: route.abort()
            except Exception: pass
        page.unroute(origin+path_a,hold)
    page.get_by_role("button",name="关闭会话检查器").click()
    page.emulate_media(color_scheme="light",reduced_motion="no-preference")
    page.set_viewport_size({"width":1440,"height":1000})
    report["checks"].append("P02-#179: 当前群读取503→键盘重试真实GET、同名跨群隔离/焦点、390/1440浅深、切群实际AbortSignal/AbortError、无业务写入")


def exercise_workbench_scope(page, origin, records, output, report):
    """当前已授权项目单选、路由历史和三个真实读取通道的 scope 取消。"""
    project_a, project_b, project_long = [record["project"]["id"] for record in records]
    group_a, group_b = [group["id"] for group in records[0]["groups"]]
    groups_a = {group["id"] for group in records[0]["groups"]}
    groups_b = {group["id"] for group in records[1]["groups"]}
    groups_long = {group["id"] for group in records[2]["groups"]}
    picker = page.get_by_test_id("p01-scope")
    groups = page.get_by_test_id("p01-group-accessible")
    snapshot = page.get_by_test_id("p01-snapshot-state")
    def graph_ready(pid, expected_groups):
        expect(picker).to_have_value(pid)
        page.wait_for_function("id => new URL(location.href).searchParams.get('scopeProjectId')===id", arg=pid)
        expect(groups).to_have_count(2)
        page.wait_for_function("ids => JSON.stringify([...document.querySelectorAll('[data-testid=p01-group-accessible]')].map(el=>el.dataset.groupId).sort())===JSON.stringify([...ids].sort())",arg=list(expected_groups))
        expect(snapshot).to_contain_text("上次关系快照")
        expect(snapshot).not_to_contain_text("提示连接未就绪")
        expect(page.get_by_test_id("p01-graph-refreshing")).to_have_count(0)
    page.goto(origin+f"/projects/{project_a}/overview")
    page.wait_for_function("id=>localStorage.getItem('agent-studio:lastProjectId')===id",arg=project_a)
    page.goto(origin+"/")
    graph_ready(project_a,groups_a)
    allowed_projects=request(page,origin,"GET","/api/projects?includeArchived=true")["projects"]
    allowed_ids=sorted(project["id"] for project in allowed_projects)
    assert sorted(picker.locator("option").evaluate_all("options=>options.map(option=>option.value)"))==allowed_ids
    page.get_by_test_id("p01-member-filter").select_option(group_a)
    page.get_by_test_id("p01-member-search").fill("林可")
    page.get_by_test_id("p01-zoom-in").click()
    expect(page.get_by_test_id("p01-zoom-value")).to_have_text("125%")
    paths=[f"/api/projects/{project_a}/decisions?status=pending",f"/api/groups/{group_a}/messages",f"/api/projects/{project_a}/org"]
    page.evaluate("""paths => {
      const native=window.fetch;window.__scopeProbe=[];
      window.fetch=function(input,init) {
        const url=new URL(typeof input==='string'?input:input.url,location.href), path=url.pathname+url.search;
        if(!paths.includes(path))return native.apply(this,arguments);
        const signal=init?.signal, row={path,captured:signal instanceof AbortSignal,aborted:false,rejected:false};window.__scopeProbe.push(row);
        signal?.addEventListener('abort',()=>{row.aborted=true},{once:true});
        return native.apply(this,arguments).catch(error=>{row.rejected=error?.name==='AbortError';throw error;});
      };
    }""",paths)
    held=[]
    def hold(route): held.append(route)
    for path in paths: page.route(origin+path,hold)
    requests=[]
    def collect(req):
        path=urlsplit(req.url).path
        if "/api/" in path and (req.method,path)!=("GET","/api/health"):
            requests.append((req.method,path))
    try:
        pending=page.locator('section[aria-labelledby="pending-title"]').get_by_role("button",name="刷新",exact=True)
        expect(pending).to_be_enabled()
        with page.expect_request(lambda req:req.method=="GET" and req.url==origin+paths[0]): pending.click()
        control=groups.and_(page.locator(f'[data-group-id="{group_a}"]'))
        with page.expect_request(lambda req:req.method=="GET" and req.url==origin+paths[1]):
            control.focus();page.keyboard.press("Enter")
        expect(page.get_by_test_id("p02-inspector-loading")).to_be_visible()
        # Explicit authorized synthetic fixture message provokes the existing
        # real WS hint/GET snapshot, not a fabricated UI event or filter write.
        with page.expect_request(lambda req:req.method=="GET" and req.url==origin+paths[2]):
            message = request(page,origin,"POST",f"/api/groups/{group_a}/messages",{"senderMemberId":records[0]["members"][0]["id"],"text":"工作台切换时的独立合成消息"})["message"]
            record_fixture_message_id(records[0]["fixtureMessageIds"], message, group_a)
            expected_fixture_message_ids(records[0]["fixtureMessageIds"], 3)
            expected_fixture_message_ids(records[0]["fixtureMessageIds"], 2, group_a)
            expected_fixture_message_ids(records[0]["fixtureMessageIds"], 1, group_b)
        expect(page.get_by_test_id("p01-graph-refreshing")).to_be_visible()
        page.wait_for_function("paths=>paths.every(path=>window.__scopeProbe.some(r=>r.path===path&&r.captured))",arg=paths)
        page.on("request",collect)
        picker.select_option(project_b)
        graph_ready(project_b,groups_b)
        page.wait_for_function("paths=>paths.every(path=>window.__scopeProbe.some(r=>r.path===path&&r.captured&&r.aborted&&r.rejected))",arg=paths)
        probe=page.evaluate("window.__scopeProbe")
        assert len(probe)==3 and all(row["aborted"] and row["rejected"] for row in probe),probe
        assert all(method=="GET" for method,_ in requests),requests
        # Existing global project/runtime list reads have no per-project target;
        # all actual scoped requests after selection must belong to B only.
        for method,path in requests:
            if path.startswith("/api/projects/"):
                assert path.startswith(f"/api/projects/{project_b}/"),requests
            if path.startswith("/api/groups/"):
                assert path.split("/")[3] in groups_b,requests
        assert any(path==f"/api/projects/{project_b}/decisions" for _,path in requests),requests
        report["workbenchScope"]= {"cancelledOldReads":probe,"newScopedReads":requests}
        expect(page.get_by_test_id("p02-conversation")).to_have_count(0)
        member_filter=page.get_by_test_id("p01-member-filter")
        assert member_filter.evaluate("el=>el.selectedIndex")==0
        expect(member_filter.locator("option:checked")).to_have_text("全部成员")
        expect(page.get_by_test_id("p01-member-search")).to_have_value("")
        expect(page.get_by_test_id("p01-zoom-value")).to_have_text("100%")
    finally:
        page.remove_listener("request",collect)
        for route in held:
            try: route.abort()
            except Exception: pass
        for path in paths: page.unroute(origin+path,hold)
    page.go_back();graph_ready(project_a,groups_a)
    page.go_forward();graph_ready(project_b,groups_b)
    for invalid, notice in [("scopeProjectId=not-readable-workbench-project","项目不存在或无权访问"),
                            (f"scopeProjectId={project_a}&scopeProjectId={project_long}","项目范围无效")]:
        requests=[];page.on("request",collect)
        try:
            page.goto(origin+"/?"+invalid)
            graph_ready(project_b,groups_b)
            expect(page.get_by_test_id("p01-scope-notice")).to_contain_text(notice)
            for method,path in requests:
                assert method=="GET",requests
                if path.startswith("/api/projects/"):
                    assert path.startswith(f"/api/projects/{project_b}/"),requests
                if path.startswith("/api/groups/"):
                    assert path.split("/")[3] in groups_b,requests
        finally: page.remove_listener("request",collect)
    page.goto(origin+f"/?projectId={project_a}&view=tasks")
    expect(page).to_have_url(origin+f"/projects/{project_a}/overview?view=tasks")
    # Deep link stays on Home and uses the actual long-named authorized project.
    page.goto(origin+f"/?scopeProjectId={project_long}")
    graph_ready(project_long,groups_long)
    for width,height,theme in [(1440,1000,"light"),(390,844,"light"),(1440,1000,"dark"),(390,844,"dark")]:
        page.set_viewport_size({"width":width,"height":height})
        page.emulate_media(color_scheme=theme,reduced_motion="reduce")
        settle_viewport(page,width,height)
        key=f"workbench-scope-{width}-{theme}"
        report["layouts"].append(layout(page,key,strict=True))
        page.screenshot(path=str(output/f"{key}.png"),full_page=True,animations="disabled")
        report["screenshots"].append(f"{key}.png")
    page.emulate_media(color_scheme="light",reduced_motion="no-preference")
    page.set_viewport_size({"width":1440,"height":1000})
    page.goto(origin+f"/projects/{project_a}/overview")
    report["checks"].append("P01工作台：授权单项目/深链/回退前进与旧路由，图/检查器/待决实际旧GET取消、新项目无外域GET、选择重置、390/1440浅深；不增领域写入")


def exercise_canvas_zoom(page, origin, records, output, report):
    """真实 PostgreSQL 快照的表现层缩放、原生横向滚动与缩放后命中。"""
    pid = records[0]["project"]["id"]
    project = next(p for p in request(page, origin, "GET", "/api/projects")["projects"] if p["id"] == pid)
    top_manager = records[0]["members"][0]["id"]  # seed 的真实组织岗位分配
    manager = project.get("manager")
    has_root = manager is not None
    has_lead = not has_root or manager["id"] != top_manager
    group_top = (205 if has_root else 110) if has_lead else 100
    page.goto(origin + f"/projects/{pid}/overview")
    page.wait_for_function("id => localStorage.getItem('agent-studio:lastProjectId') === id", arg=pid)
    canvas = page.get_by_test_id("p01-graph-canvas-element")
    viewport = page.get_by_test_id("p01-graph-viewport")
    zoom = page.get_by_test_id("p01-zoom-value")
    plus = page.get_by_test_id("p01-zoom-in")
    minus = page.get_by_test_id("p01-zoom-out")
    fit = page.get_by_test_id("p01-zoom-fit")
    for width, height, color in [(1440,1000,"light"),(390,844,"light"),(1440,1000,"dark"),(390,844,"dark")]:
        page.set_viewport_size({"width":width,"height":height})
        page.emulate_media(color_scheme=color,reduced_motion="reduce")
        page.goto(origin + "/")
        expect(page.get_by_test_id("p01-group-accessible")).to_have_count(2)
        expect(canvas).to_be_visible()
        expect(plus).to_be_enabled()
        expect(zoom).to_have_text("100%")
        settle_viewport(page,width,height)
        base_width = canvas.evaluate("el => el.getBoundingClientRect().width")
        base_height = canvas.evaluate("el => el.getBoundingClientRect().height")
        logical_width = max(280, round(viewport.evaluate("el => el.clientWidth")))
        requests = []
        def collect(req):
            path = urlsplit(req.url).path
            if "/api/" in path and (req.method,path) != ("GET","/api/health"):
                requests.append((req.method,path))
        page.on("request",collect)
        try:
            plus.focus()
            page.keyboard.press("Enter")
            expect(zoom).to_have_text("125%")
            expect(plus).to_be_focused()
            plus.click()
            expect(zoom).to_have_text("150%")
            expect(plus).to_be_disabled()
            settle_viewport(page,width,height)
            assert abs(canvas.evaluate("el=>el.getBoundingClientRect().width")-1.5*base_width)<=1
            assert abs(canvas.evaluate("el=>el.getBoundingClientRect().height")-1.5*base_height)<=1
            page.wait_for_function("Math.abs(document.querySelector('[data-testid=p01-graph-canvas-element]').width - document.querySelector('[data-testid=p01-graph-canvas-element]').getBoundingClientRect().width * devicePixelRatio)<=1")
            viewport.evaluate("el => el.scrollIntoView({block:'start'})")
            viewport.focus()
            page.keyboard.press("ArrowRight")
            page.wait_for_function("document.querySelector('[data-testid=p01-graph-viewport]').scrollLeft > 0")
            # Wait until the browser's native scroll movement settles; no scripted pan.
            page.wait_for_timeout(200)
            pan = viewport.evaluate("el => el.scrollLeft")
            canvas.evaluate("el => window.__zoomCanvas=el")
            next_color = "dark" if color=="light" else "light"
            page.emulate_media(color_scheme=next_color,reduced_motion="reduce")
            expect(page.locator("html")).to_have_attribute("data-theme",next_color)
            expect(zoom).to_have_text("150%")
            assert canvas.evaluate("el => el === window.__zoomCanvas")
            assert viewport.evaluate("el => el.scrollLeft")==pan
            page.emulate_media(color_scheme=color,reduced_motion="reduce")
            expect(page.locator("html")).to_have_attribute("data-theme",color)
            key=f"canvas-zoom-{width}-{color}"
            report["layouts"].append(layout(page,key,strict=True))
            page.screenshot(path=str(output/f"{key}.png"),full_page=True,animations="disabled")
            report["screenshots"].append(f"{key}.png")
            assert requests==[], f"缩放/滚动/主题不应请求业务 API: {requests}"
            # Click the first actual group's first member at 150% after native scroll.
            # Coordinates derive from the confirmed stage-1 layout with two real participants.
            cols = 3 if logical_width-32>=180*3+16*2 else 2 if logical_width-32>=180*2+16 else 1
            group_width=(logical_width-32-16*(cols-1))/cols
            group_id=page.get_by_test_id("p01-group-accessible").first.get_attribute("data-group-id")
            expect(page.get_by_test_id("p01-group-accessible")).to_have_count(2)
            group=next(g for g in records[0]["groups"] if g["id"]==group_id)
            viewport.evaluate("el => el.scrollIntoView({block:'start'})")
            rect=canvas.bounding_box()
            x=rect["x"]+(16+group_width/2)*rect["width"]/logical_width
            y=rect["y"]+(group_top+57+29)*rect["height"]/(base_height*logical_width/base_width)
            assert viewport.bounding_box()["x"]<=x<=viewport.bounding_box()["x"]+viewport.bounding_box()["width"]
            with page.expect_request(lambda req: req.method=="GET" and urlsplit(req.url).path==f"/api/groups/{group_id}/messages"):
                page.mouse.click(x,y)
            expect(page.get_by_test_id("p02-conversation")).to_contain_text(group["name"])
            expect(page.get_by_test_id("p02-inspector-messages")).to_be_visible()
            expect(zoom).to_have_text("150%")
            assert viewport.evaluate("el => el.scrollLeft")==pan
            assert requests==[("GET",f"/api/groups/{group_id}/messages")], requests
            page.get_by_role("button",name="关闭会话检查器").click()
            assert viewport.evaluate("el => el.scrollLeft")==pan
            fit.focus()
            page.keyboard.press("Enter")
            expect(zoom).to_have_text("100%")
            expect(fit).to_be_focused()
            assert viewport.evaluate("el => el.scrollLeft")==0
            minus.click();minus.click()
            expect(zoom).to_have_text("50%")
            expect(minus).to_be_disabled()
            fit.click()
            expect(zoom).to_have_text("100%")
            settle_viewport(page,width,height)
            assert canvas.evaluate("el=>el.getBoundingClientRect().width")==base_width
            assert requests==[("GET",f"/api/groups/{group_id}/messages")], requests
        finally:
            page.remove_listener("request",collect)
    report["checks"].append("P01-#178: 缩放上/下界、适应宽度、原生横向键盘滚动、主题/检查器保留视图、缩放后实际成员命中及仅所属群只读 GET")
    page.emulate_media(color_scheme="light",reduced_motion="no-preference")
    page.set_viewport_size({"width":1440,"height":1000})


def assert_graph_message_facts(page, expected_ids, project_total):
    """Verify exact write-derived marker IDs and project total; no DOM-derived expectations."""
    expect(page.get_by_test_id("p01-message-accessible")).to_have_count(len(expected_ids))
    page.wait_for_function("""ids => JSON.stringify([...document.querySelectorAll('[data-testid=p01-message-accessible]')].map(el=>el.dataset.messageId).sort())===JSON.stringify(ids)""", arg=expected_ids, timeout=5000)
    expect(page.get_by_test_id("p01-message-layer-status")).to_contain_text(f"当前显示 {len(expected_ids)} 条标记 · 项目共 {project_total} 条")


def exercise_group_fold(page, origin, records, output, report):
    """真实快照内折叠只改变画布成员行，搜索/检查器/消息事实仍保持。"""
    pid = records[0]["project"]["id"]
    group = records[0]["groups"][0]
    gid, group_name = group["id"], group["name"]
    page.goto(origin + f"/projects/{pid}/overview")
    page.wait_for_function("id => localStorage.getItem('agent-studio:lastProjectId') === id", arg=pid)
    canvas = page.get_by_test_id("p01-graph-canvas-element")
    viewport = page.get_by_test_id("p01-graph-viewport")
    fold = page.get_by_test_id("p01-fold-control")
    option = page.locator(f'[data-testid=p01-group-fold][data-fold-group-id="{gid}"]')
    search = page.get_by_test_id("p01-member-search")
    result = page.get_by_test_id("p01-member-search-result").filter(has_text=group_name)
    accessible = page.locator(".graph-accessible-controls").get_by_role("button", name=f"查看林可（{group_name}）的成员会话")
    zoom = page.get_by_test_id("p01-zoom-value")
    # The preceding workbench scope test deliberately persists a third real
    # message in this project. Verify all exact returned IDs, independent of
    # message ordering, both before and after folding (never infer from DOM).
    expected_ids = expected_fixture_message_ids(records[0]["fixtureMessageIds"], 3)
    for width,height,color in [(1440,1000,"light"),(390,844,"light"),(1440,1000,"dark"),(390,844,"dark")]:
        page.set_viewport_size({"width":width,"height":height})
        page.emulate_media(color_scheme=color,reduced_motion="reduce")
        page.goto(origin+"/")
        expect(page.get_by_test_id("p01-group-accessible")).to_have_count(2)
        expect(fold).to_be_enabled()
        assert_graph_message_facts(page, expected_ids, 3)
        settle_viewport(page,width,height)
        original_height = canvas.evaluate("el => el.getBoundingClientRect().height")
        page.get_by_test_id("p01-zoom-in").click()
        expect(zoom).to_have_text("125%")
        page.wait_for_function("height => Math.abs(document.querySelector('[data-testid=p01-graph-canvas-element]').getBoundingClientRect().height-height*1.25)<=1",arg=original_height)
        expanded_height = canvas.evaluate("el => el.getBoundingClientRect().height")
        viewport.evaluate("el => el.scrollIntoView({block:'start'})")
        viewport.focus(); page.keyboard.press("ArrowRight")
        page.wait_for_function("document.querySelector('[data-testid=p01-graph-viewport]').scrollLeft>0")
        page.wait_for_timeout(200); pan=viewport.evaluate("el=>el.scrollLeft")
        requests=[]
        def collect(req):
            path=urlsplit(req.url).path
            if "/api/" in path and (req.method,path)!=("GET","/api/health"):
                requests.append((req.method,path))
        page.on("request",collect)
        try:
            fold.focus(); page.keyboard.press("Enter")
            expect(fold).to_have_attribute("aria-expanded","true")
            expect(option).to_have_attribute("aria-pressed","false")
            option.focus(); page.keyboard.press("Enter")
            expect(option).to_have_attribute("aria-pressed","true")
            expect(option).to_be_focused()
            expect(page.get_by_test_id("p01-fold-status")).to_contain_text("隐藏 2 个群成员")
            assert canvas.get_attribute("aria-label").find(f"{group_name}已折叠 2 名成员")>=0
            expect(page.get_by_test_id("p01-group-accessible")).to_have_count(2)
            assert_graph_message_facts(page, expected_ids, 3)
            expect(accessible).to_have_count(1)
            settle_viewport(page,width,height)
            if width==390:
                assert canvas.evaluate("el=>el.getBoundingClientRect().height")<expanded_height
            expect(zoom).to_have_text("125%")
            assert viewport.evaluate("el=>el.scrollLeft")==pan
            search.fill("林可");expect(result).to_have_count(1)
            expect(page.get_by_test_id("p01-member-search-result")).to_have_count(2)
            next_color="dark" if color=="light" else "light"
            canvas.evaluate("el=>window.__foldCanvas=el")
            page.emulate_media(color_scheme=next_color,reduced_motion="reduce")
            expect(page.locator("html")).to_have_attribute("data-theme",next_color)
            assert canvas.evaluate("el=>el===window.__foldCanvas")
            expect(option).to_have_attribute("aria-pressed","true")
            expect(zoom).to_have_text("125%")
            assert viewport.evaluate("el=>el.scrollLeft")==pan
            page.emulate_media(color_scheme=color,reduced_motion="reduce")
            expect(page.locator("html")).to_have_attribute("data-theme",color)
            key=f"group-fold-{width}-{color}"
            report["layouts"].append(layout(page,key,strict=True))
            page.screenshot(path=str(output/f"{key}.png"),full_page=True,animations="disabled")
            report["screenshots"].append(f"{key}.png")
            assert requests==[], requests
            # Explicit hidden member search result restores group then reads its real messages only.
            result.focus()
            with page.expect_request(lambda req: req.method=="GET" and urlsplit(req.url).path==f"/api/groups/{gid}/messages"):
                page.keyboard.press("Enter")
            expect(option).to_have_attribute("aria-pressed","false")
            expect(page.get_by_test_id("p02-inspector-messages")).to_be_visible()
            expect(page.get_by_test_id("p02-conversation")).to_contain_text(group_name)
            expect(accessible).to_have_attribute("aria-pressed","true")
            expect(page.get_by_test_id("p01-fold-status")).to_have_count(0)
            settle_viewport(page,width,height)
            restored_height = canvas.evaluate("el=>el.getBoundingClientRect().height")
            assert restored_height==expanded_height,(width,color,expanded_height,restored_height)
            # Fold an already selected member: inspector and stable ID remain, selected hidden label is explicit.
            option.click()
            expect(option).to_have_attribute("aria-pressed","true")
            assert "含所选成员" in canvas.get_attribute("aria-label")
            expect(accessible).to_have_attribute("aria-pressed","true")
            expect(page.get_by_test_id("p02-inspector-messages")).to_be_visible()
            assert requests==[("GET",f"/api/groups/{gid}/messages")],requests
            accessible.focus();page.keyboard.press("Enter")
            expect(option).to_have_attribute("aria-pressed","false")
            expect(accessible).to_have_attribute("aria-pressed","true")
            expect(zoom).to_have_text("125%")
            assert viewport.evaluate("el=>el.scrollLeft")==pan
            assert requests==[("GET",f"/api/groups/{gid}/messages")],requests
            page.get_by_role("button",name="关闭会话检查器").click()
            page.get_by_test_id("p01-member-search-clear").click()
            fold.click()
        finally:
            page.remove_listener("request",collect)
    # Actual project switch cannot carry the old fold IDs into another project.
    fold.click();option.click()
    other=records[1]["project"]["id"]
    page.goto(origin+f"/projects/{other}/overview")
    page.wait_for_function("id => localStorage.getItem('agent-studio:lastProjectId')===id",arg=other)
    page.goto(origin+"/")
    expect(page.get_by_test_id("p01-group-accessible")).to_have_count(2)
    expect(fold).to_have_attribute("aria-expanded","false")
    fold.click()
    expect(option).to_have_count(0)
    expect(page.locator('[data-testid=p01-group-fold][aria-pressed=true]')).to_have_count(0)
    expect(zoom).to_have_text("100%")
    # Restore the original seed project for later existing tests.
    page.goto(origin+f"/projects/{pid}/overview")
    page.wait_for_function("id => localStorage.getItem('agent-studio:lastProjectId')===id",arg=pid)
    report["checks"].append("P01-#178: 群折叠/隐藏计数、真实消息来源保留、显式搜索/辅助成员恢复、选择/检查器/缩放/主题/横滚稳定、项目隔离、仅所属群 GET")
    page.emulate_media(color_scheme="light",reduced_motion="no-preference")
    page.set_viewport_size({"width":1440,"height":1000})


def exercise_outside_group_members(page, origin, records, output, report):
    """已授权项目成员不出现在当前可读群，真实独立状态，筛选查询零API。"""
    pid=records[0]["project"]["id"]
    gid=records[0]["groups"][0]["id"]
    actual_members=request(page,origin,"GET",f"/api/projects/{pid}/members")["members"]
    outside=next(member for member in actual_members if member["displayName"]=="尚未加入群组的成员")
    assert all(outside["id"] not in [m["id"] for m in record["members"]] for record in records)
    statuses=request(page,origin,"GET",f"/api/projects/{pid}/member-statuses")["memberStatuses"]
    status=next((item for item in statuses if item["memberId"]==outside["id"]),None)
    state={"online":"在线","offline":"离线"}.get(status["state"] if status else None,"状态未观测")
    if status and state=="在线" and any(status[key] for key in ("stale","disconnected","heartbeatTimedOut","heartbeatStale")):
        state="报告在线"
    zero=request(page,origin,"POST","/api/projects",{"name":"零群成员验收"})["project"]
    zero_id=zero["id"]
    zero_member=request(page,origin,"POST",f"/api/projects/{zero_id}/members",{"kind":"human","displayName":"零群可读成员"})["member"]
    assert request(page,origin,"GET",f"/api/projects/{zero_id}/groups")["groups"]==[]
    section=page.get_by_test_id("p01-outside-members")
    row=page.get_by_test_id("p01-outside-member")
    search=page.get_by_test_id("p01-member-search")
    group_filter=page.get_by_test_id("p01-member-filter")
    for width,height,color in [(1440,1000,"light"),(390,844,"light"),(1440,1000,"dark"),(390,844,"dark")]:
        page.set_viewport_size({"width":width,"height":height})
        page.emulate_media(color_scheme=color,reduced_motion="reduce")
        page.goto(origin+f"/projects/{pid}/overview")
        page.wait_for_function("id=>localStorage.getItem('agent-studio:lastProjectId')===id",arg=pid)
        page.goto(origin+"/")
        expect(row).to_have_count(1)
        expect(row).to_have_attribute("data-member-id",outside["id"])
        expect(row).to_contain_text(outside["displayName"])
        expect(row).to_contain_text(f"成员状态：{state}")
        expect(row).to_contain_text("连接：人工无需 MCP")
        expect(section).to_contain_text("不代表其他群的加入情况")
        expect(section.get_by_role("button")).to_have_count(0)
        expect(page.get_by_test_id("p01-counts")).to_contain_text("2 位群成员")
        expect(page.get_by_test_id("p01-group-accessible")).to_have_count(2)
        requests=[]
        def collect(req):
            path=urlsplit(req.url).path
            if "/api/" in path and (req.method,path)!=("GET","/api/health"):
                requests.append((req.method,path))
        # 等待页面原有项目/侧栏初始化读取结束后，才捕获纯查询交互。
        page.wait_for_load_state("networkidle")
        page.on("request",collect)
        try:
            search.fill("尚未加入")
            expect(row).to_have_count(1)
            expect(page.get_by_test_id("p01-member-search-result")).to_have_count(0)
            expect(page.get_by_test_id("p02-conversation")).to_have_count(0)
            search.fill("不存在")
            expect(row).to_have_count(0)
            expect(section).to_contain_text("匹配 0 名")
            search.press("Escape")
            expect(search).to_be_focused()
            expect(row).to_have_count(1)
            group_filter.select_option(gid)
            expect(section).to_have_count(0)
            search.fill("尚未加入")
            expect(page.get_by_test_id("p01-member-search-result")).to_have_count(0)
            expect(section).to_have_count(0)
            group_filter.select_option(label="全部成员")
            expect(row).to_have_count(1)
            assert requests==[],requests
            key=f"outside-group-members-{width}-{color}"
            report["layouts"].append(layout(page,key,strict=True))
            page.screenshot(path=str(output/f"{key}.png"),full_page=True,animations="disabled")
            report["screenshots"].append(f"{key}.png")
        finally:
            page.remove_listener("request",collect)
        page.goto(origin+f"/projects/{zero_id}/overview")
        page.wait_for_function("id=>localStorage.getItem('agent-studio:lastProjectId')===id",arg=zero_id)
        page.goto(origin+"/")
        expect(row).to_have_count(1)
        expect(row).to_have_attribute("data-member-id",zero_member["id"])
        expect(row).to_contain_text("零群可读成员")
        expect(page.get_by_test_id("p01-graph-empty")).to_contain_text("仍有可读取的项目成员")
        expect(page.get_by_test_id("p01-graph-canvas-element")).not_to_be_visible()
        expect(page.get_by_test_id("p01-group-accessible")).to_have_count(0)
        expect(search).to_be_enabled()
        expect(group_filter).to_be_disabled()
        expect(page.get_by_test_id("p01-counts")).to_contain_text("0 位群成员")
        page.wait_for_load_state("networkidle")
        page.on("request",collect);requests.clear()
        try:
            search.fill("尚未加入");expect(row).to_have_count(0)
            search.fill("零群");expect(row).to_have_count(1)
            expect(page.get_by_test_id("p02-conversation")).to_have_count(0)
            assert requests==[],requests
            key=f"outside-zero-group-{width}-{color}"
            report["layouts"].append(layout(page,key,strict=True))
            page.screenshot(path=str(output/f"{key}.png"),full_page=True,animations="disabled")
            report["screenshots"].append(f"{key}.png")
        finally:
            page.remove_listener("request",collect)
    page.goto(origin+f"/projects/{pid}/overview")
    page.wait_for_function("id=>localStorage.getItem('agent-studio:lastProjectId')===id",arg=pid)
    page.emulate_media(color_scheme="light",reduced_motion="no-preference")
    page.set_viewport_size({"width":1440,"height":1000})
    report["checks"].append("P01-#178: 当前授权项目群外成员真实 ID/状态、群筛选互斥、查询/清空/零群/项目隔离、零请求及无伪群/会话入口")


def exercise_graph_tab_restore(page, origin, records, output, report):
    """同项目成员↔任务本地切 tab 仍保留真实图与横滚，不增读写。"""
    pid=records[0]["project"]["id"]
    gid=records[0]["groups"][0]["id"]
    group_name=records[0]["groups"][0]["name"]
    # The earlier scoped POST belongs to this same group: two selected markers,
    # three project messages. Preserve the exact returned identities across tabs.
    message_ids = records[0]["fixtureMessageIds"]
    expected_fixture_message_ids(message_ids, 3)
    expected_ids = expected_fixture_message_ids(message_ids, 2, gid)
    page.goto(origin+f"/projects/{pid}/overview")
    page.wait_for_function("id=>localStorage.getItem('agent-studio:lastProjectId')===id",arg=pid)
    canvas=page.get_by_test_id("p01-graph-canvas-element")
    viewport=page.get_by_test_id("p01-graph-viewport")
    members_tab=page.get_by_role("button",name="成员关系",exact=True)
    tasks_tab=page.get_by_test_id("p03-tasks-tab")
    fold=page.get_by_test_id("p01-fold-control")
    option=page.locator(f'[data-testid=p01-group-fold][data-fold-group-id="{gid}"]')
    search=page.get_by_test_id("p01-member-search")
    for width,height,color in [(1440,1000,"light"),(390,844,"light"),(1440,1000,"dark"),(390,844,"dark")]:
        page.set_viewport_size({"width":width,"height":height})
        page.emulate_media(color_scheme=color,reduced_motion="reduce")
        page.goto(origin+"/")
        expect(page.get_by_test_id("p01-group-accessible")).to_have_count(2)
        page.get_by_test_id("p01-member-filter").select_option(gid)
        search.fill("林可")
        result=page.get_by_test_id("p01-member-search-result")
        expect(result).to_have_count(1)
        with page.expect_request(lambda req:req.method=="GET" and urlsplit(req.url).path==f"/api/groups/{gid}/messages"):
            result.focus();page.keyboard.press("Enter")
        expect(page.get_by_test_id("p02-inspector-messages")).to_be_visible()
        fold.click();option.click()
        expect(option).to_have_attribute("aria-pressed","true")
        page.get_by_test_id("p01-zoom-in").click()
        page.get_by_test_id("p01-zoom-in").click()
        expect(page.get_by_test_id("p01-zoom-value")).to_have_text("150%")
        settle_viewport(page,width,height)
        viewport.evaluate("el=>el.scrollIntoView({block:'start'})")
        # 以真实滚动容器的可滚动宽度确定稳定偏移；缩放测试另行覆盖原生方向键。
        page.wait_for_function("el=>el.scrollWidth>el.clientWidth",arg=viewport.element_handle())
        pan=viewport.evaluate("el=>{el.scrollLeft=Math.min(80,el.scrollWidth-el.clientWidth);return el.scrollLeft}")
        assert pan>0
        assert_graph_message_facts(page, expected_ids, 3)
        canvas.evaluate("el=>window.__tabGraphCanvas=el")
        requests=[]
        def collect(req):
            path=urlsplit(req.url).path
            if "/api/" in path and (req.method,path)!=("GET","/api/health"):
                requests.append((req.method,path))
        page.on("request",collect)
        try:
            tasks_tab.focus();page.keyboard.press("Enter")
            expect(tasks_tab).to_be_focused()
            expect(page.get_by_test_id("p03-taskflow")).to_be_visible()
            expect(canvas).not_to_be_visible()
            # 画布离开可见区域而不销毁，避免旧消息登记丢失。
            assert page.evaluate("window.__tabGraphCanvas.isConnected"),"切任务流转不应销毁原画布"
            assert page.locator(".graph-accessible-controls").get_by_role("button").count()==0
            members_tab.focus();page.keyboard.press("Enter")
            expect(members_tab).to_be_focused()
            expect(canvas).to_be_visible()
            settle_viewport(page,width,height)
            assert canvas.evaluate("el=>el===window.__tabGraphCanvas")
            expect(page.get_by_test_id("p01-member-filter")).to_have_value(gid)
            expect(search).to_have_value("林可")
            expect(result).to_have_count(1)
            expect(option).to_have_attribute("aria-pressed","true")
            expect(page.get_by_test_id("p01-zoom-value")).to_have_text("150%")
            assert "含所选成员" in canvas.get_attribute("aria-label")
            expect(page.get_by_test_id("p02-inspector-messages")).to_be_visible()
            expect(page.get_by_test_id("p02-conversation")).to_contain_text(group_name)
            assert viewport.evaluate("el=>el.scrollLeft")==pan,(width,color,pan,viewport.evaluate("el=>el.scrollLeft"))
            assert_graph_message_facts(page, expected_ids, 3)
            assert requests==[],requests
            key=f"graph-tab-restore-{width}-{color}"
            report["layouts"].append(layout(page,key,strict=True))
            page.screenshot(path=str(output/f"{key}.png"),full_page=True,animations="disabled")
            report["screenshots"].append(f"{key}.png")
        finally:
            page.remove_listener("request",collect)
    # 任务视图中离开当前项目；另一项目的真实图重新以默认状态出现。
    tasks_tab.click()
    other=records[1]["project"]["id"]
    page.goto(origin+f"/projects/{other}/overview")
    page.wait_for_function("id=>localStorage.getItem('agent-studio:lastProjectId')===id",arg=other)
    page.goto(origin+"/")
    expect(page.get_by_test_id("p01-group-accessible")).to_have_count(2)
    expect(search).to_have_value("")
    expect(page.get_by_test_id("p01-zoom-value")).to_have_text("100%")
    expect(fold).to_have_attribute("aria-expanded","false")
    assert viewport.evaluate("el=>el.scrollLeft")==0
    expect(page.get_by_test_id("p02-conversation")).to_have_count(0)
    assert_graph_message_facts(page, expected_fixture_message_ids(records[1]["fixtureMessageIds"], 2), 2)
    page.goto(origin+f"/projects/{pid}/overview")
    page.wait_for_function("id=>localStorage.getItem('agent-studio:lastProjectId')===id",arg=pid)
    page.emulate_media(color_scheme="light",reduced_motion="no-preference")
    page.set_viewport_size({"width":1440,"height":1000})
    report["checks"].append("P01-#178/P03: 成员↔任务 tab 保持画布实例/横滚/缩放/筛选/搜索/折叠/选中、键盘焦点、零 tab API、切项目重置")


def exercise_member_status(page, origin, records, output, report, workdir):
    """真实未启动配置/人工成员只展示观察事实；不启动宿主或模型。"""
    project = request(page, origin, "POST", "/api/projects", {"name":"成员状态验收"})["project"]
    pid = project["id"]
    human = request(page, origin, "POST", f"/api/projects/{pid}/members", {"kind":"human","displayName":"人工状态验收"})["member"]
    group = request(page, origin, "POST", f"/api/projects/{pid}/groups", {"name":"状态观察群","participantMemberIds":[human["id"]]})["group"]
    gid=group["id"]
    runtime = request(page, origin, "POST", "/api/runtimes", {
        "name":"未启动状态助手","backend":"claude-code","defaults":{"workdir":workdir},
        "bindings":[{"projectId":pid,"groupId":gid}],
    })["runtime"]
    binding=runtime["bindings"][0]
    assert binding["binding"]["desiredState"]=="stopped" and binding["runner"]["state"]=="stopped"
    agent_id=binding["binding"]["memberId"]
    status_message_ids = {gid: []}
    status_message = request(page,origin,"POST",f"/api/groups/{gid}/messages",{"senderMemberId":human["id"],"text":"只读状态验收历史消息"})["message"]
    record_fixture_message_id(status_message_ids, status_message, gid)
    expected_status_ids = expected_fixture_message_ids(status_message_ids, 1, gid)
    statuses=request(page,origin,"GET",f"/api/projects/{pid}/member-statuses")["memberStatuses"]
    status_by_id={item["memberId"]:item for item in statuses}
    agent=status_by_id.get(agent_id)
    if agent is not None:
        assert agent["connection"] in ("none","disconnected") and agent["state"] in (None,"offline"),agent
        # 从未启动的真实 member-statuses 可能无 heartbeat 而推导超时标记；它仍未连接。
        assert agent["lastHeartbeatAt"] is None and agent["connectedAt"] is None,agent
    agent_state="离线" if agent and agent["state"]=="offline" else "状态未观测"
    agent_connection=("已断开" if agent and (agent["disconnected"] or agent["connection"]=="disconnected")
                      else "未连接" if agent else "连接未观测")
    human_observation=status_by_id.get(human["id"])
    assert human_observation is None or human_observation["state"] in (None,"online","offline"),human_observation
    human_state={"online":"在线","offline":"离线"}.get(human_observation["state"] if human_observation else None,"状态未观测")
    report["memberStatusObservations"]={"agent":{k:agent[k] for k in ("connection","state","stale","disconnected","heartbeatTimedOut","heartbeatStale")} if agent else None,
        "human":{k:human_observation[k] for k in ("connection","state","stale","disconnected","heartbeatTimedOut","heartbeatStale")} if human_observation else None,
        "runner":"stopped"}
    # 真实项目负责人先无组织根岗位，再与顶级主管为同一实体。
    # 当前服务指派已有组织根岗位时同步 manager，不人为构造不可能的双负责人。
    manager=request(page,origin,"PUT",f"/api/projects/{pid}/manager",{"memberId":agent_id})["project"]["manager"]
    assert manager["id"]==agent_id
    page.goto(origin+f"/projects/{pid}/overview")
    page.wait_for_function("id=>localStorage.getItem('agent-studio:lastProjectId')===id",arg=pid)
    page.goto(origin+"/")
    canvas=page.get_by_test_id("p01-graph-canvas-element")
    header=f"项目负责人 未启动状态助手；成员状态：{agent_state}；连接：{agent_connection}"
    expect(canvas).to_have_attribute("aria-label",re.compile(re.escape(header)))
    root_node=request(page,origin,"POST",f"/api/projects/{pid}/org/nodes",{"name":"状态验收统筹","role":"top_manager"})["node"]
    request(page,origin,"PUT",f"/api/org/nodes/{root_node['id']}/assignee",{"memberId":agent_id})
    page.goto(origin+f"/projects/{pid}/overview")
    page.wait_for_function("id=>localStorage.getItem('agent-studio:lastProjectId')===id",arg=pid)
    for width,height,color in [(1440,1000,"light"),(390,844,"light"),(1440,1000,"dark"),(390,844,"dark")]:
        page.set_viewport_size({"width":width,"height":height})
        page.emulate_media(color_scheme=color,reduced_motion="reduce")
        page.goto(origin+"/")
        controls=page.locator(".graph-accessible-controls")
        agent_button=controls.get_by_role("button",name="查看未启动状态助手（状态观察群）的成员会话")
        human_button=controls.get_by_role("button",name="查看人工状态验收（状态观察群）的成员会话")
        combined=f"项目负责人 · 顶级主管岗位 未启动状态助手；成员状态：{agent_state}；连接：{agent_connection}"
        expect(canvas).to_have_attribute("aria-label",re.compile(re.escape(combined)))
        assert canvas.get_attribute("aria-label").count("顶级主管岗位")==1
        expect(agent_button).to_have_attribute("aria-description",f"成员状态：{agent_state}；连接：{agent_connection}")
        expect(human_button).to_have_attribute("aria-description",f"成员状态：{human_state}；连接：人工无需 MCP")
        assert_graph_message_facts(page, expected_status_ids, 1)
        key=f"member-status-{width}-{color}"
        report["layouts"].append(layout(page,key,strict=True))
        page.screenshot(path=str(output/f"{key}.png"),full_page=True,animations="disabled")
        report["screenshots"].append(f"{key}.png")
        requests=[]
        def collect(req):
            path=urlsplit(req.url).path
            if "/api/" in path and (req.method,path)!=("GET","/api/health"):
                requests.append((req.method,path))
        page.on("request",collect)
        try:
            agent_button.focus()
            with page.expect_request(lambda req:req.method=="GET" and urlsplit(req.url).path==f"/api/groups/{gid}/messages"):
                page.keyboard.press("Enter")
            inspector=page.get_by_test_id("p02-conversation")
            expect(inspector).to_contain_text(agent_connection)
            expect(inspector.locator(".status-badge")).to_have_text(agent_state)
            expect(inspector.locator(".status-badge")).to_have_class("status-badge idle")
            assert inspector.locator(".conv-avatar").evaluate("el=>!el.classList.contains('connection-ok')&&getComputedStyle(el,'::after').content==='none'")
            expect(page.get_by_test_id("p02-inspector-messages")).to_contain_text("只读状态验收历史消息")
            assert inspector.locator(".avatar-sm").first.evaluate("el=>getComputedStyle(el,'::after').content==='none'")
            assert requests==[("GET",f"/api/groups/{gid}/messages")],requests
        finally:
            page.remove_listener("request",collect)
        page.get_by_role("button",name="关闭会话检查器").click()
    # 保持原有后续用例的真实项目上下文。
    seed_id=records[0]["project"]["id"]
    page.goto(origin+f"/projects/{seed_id}/overview")
    page.wait_for_function("id=>localStorage.getItem('agent-studio:lastProjectId')===id",arg=seed_id)
    page.emulate_media(color_scheme="light",reduced_motion="no-preference")
    page.set_viewport_size({"width":1440,"height":1000})
    report["checks"].append("P01-#178: 真实人工与未启动托管成员，连接/状态分开、无伪健康点，历史消息头像不冒充在线，负责人单独/同人去重状态，所属群检查器只读")


def exercise(page, origin, records, output, report, capture_only, workdir):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    report["pageErrors"] = errors
    project_id = records[0]["project"]["id"]
    group_a, group_b = [g["id"] for g in records[0]["groups"]]
    paths = {"home": "/", "projects": "/projects", "chat": f"/chat?projectId={project_id}&groupId={group_a}", "status": f"/status?projectId={project_id}", "org": f"/org?projectId={project_id}", "audit": f"/audit?projectId={project_id}", "runtimes": f"/runtimes?projectId={project_id}", "tasks": f"/tasks?projectId={project_id}"}
    report["layouts"] = []
    report["screenshots"] = []
    report["checks"] = []
    for width, height, theme in [(1440, 1000, "light"), (768, 1000, "light"), (390, 844, "light"), (1440, 1000, "dark")]:
        page.set_viewport_size({"width": width, "height": height})
        page.emulate_media(color_scheme=theme, reduced_motion="reduce")
        for name, path in paths.items():
            page.goto(origin + path)
            expect(page.locator("h1")).to_be_visible()
            page.wait_for_timeout(450)
            if name == "projects":
                page.get_by_test_id("project-list").get_by_role("button", name=records[0]["project"]["name"], exact=True).click()
            if name in ("org", "audit", "projects"):
                page.wait_for_timeout(250)
            if name == "projects" and not capture_only:
                expect(page.get_by_test_id("group-readonly-badge")).to_have_count(0)
            key = f"{name}-{width}-{theme}"
            report["layouts"].append(layout(page, key, strict=not capture_only))
            page.screenshot(path=str(output / f"{key}.png"), full_page=True, animations="disabled")
            report["screenshots"].append(f"{key}.png")
    if capture_only:
        report["status"] = "CAPTURED_BASELINE"
        return
    exercise_member_filter(page, origin, records, output, report)
    exercise_inspector_retry(page, origin, records, output, report)
    exercise_workbench_scope(page, origin, records, output, report)
    exercise_canvas_zoom(page, origin, records, output, report)
    exercise_group_fold(page, origin, records, output, report)
    exercise_outside_group_members(page, origin, records, output, report)
    exercise_graph_tab_restore(page, origin, records, output, report)
    exercise_member_status(page, origin, records, output, report, workdir)
    report["checks"].append("UI-01/02: 8个路由×4种视口/主题，标题与页面无横向溢出")

    page.set_viewport_size({"width": 390, "height": 844})
    page.emulate_media(color_scheme="light")
    page.goto(origin + "/")
    toggle = page.get_by_role("button", name="展开导航", exact=True)
    toggle.focus()
    page.keyboard.press("Enter")
    expect(page.get_by_role("navigation", name="主导航")).to_be_visible()
    page.keyboard.press("Escape")
    expect(toggle).to_be_focused()
    expect(page.get_by_role("navigation", name="主导航")).not_to_be_visible()
    toggle.click()
    page.get_by_role("navigation", name="主导航").get_by_role("link", name="查看所有项目", exact=True).click()
    expect(page).to_have_url(origin + "/projects")
    expect(page.locator("h1")).to_be_focused()
    expect(page.get_by_role("navigation", name="主导航")).not_to_be_visible()
    report["checks"].append("UI-03: 窄窗菜单键盘展开/Escape还焦、导航后标题焦点")

    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(origin + paths["status"])
    target_id = records[1]["project"]["id"]
    target = page.get_by_test_id("current-project")
    expect(target).to_have_js_property("tagName", "SELECT")
    target.focus()
    page.keyboard.press("End")
    page.keyboard.press("Enter")
    selected_id = target.input_value()
    expect(page).to_have_url(origin + f"/projects/{selected_id}/members?tab=status")
    target.select_option(target_id)
    expect(page).to_have_url(origin + f"/projects/{target_id}/members?tab=status")
    expect(target).to_have_value(target_id)
    report["checks"].append("UI-03/#39: 顶栏项目原生选择器可键盘操作，URL和页面同步")

    page.goto(origin + paths["chat"])
    draft = page.get_by_test_id("chat-input")
    send = page.get_by_test_id("chat-send")
    expect(draft).to_be_visible()
    expect(draft).to_have_js_property("tagName", "TEXTAREA")
    expect(page.get_by_test_id("chat-sender")).not_to_have_value("")
    expect(draft).to_be_enabled()
    expect(page.get_by_test_id("chat-sender").locator("option")).to_have_count(2)
    def fail_participants(route):
        route.fulfill(status=503, content_type="application/json", body=json.dumps({"error": {"code": "ui_test_unavailable", "message": "测试参与者读取失败"}}))
    participant_url = f"**/api/groups/{group_b}/participants"
    page.route(participant_url, fail_participants)
    page.get_by_test_id("chat-group").select_option(group_b)
    expect(page.get_by_test_id("chat-error")).to_be_visible()
    expect(draft).to_be_disabled()
    page.unroute(participant_url, fail_participants)
    page.get_by_role("button", name="重新加载", exact=True).click()
    expect(draft).to_be_enabled()
    page.get_by_test_id("chat-group").select_option(group_a)
    expect(draft).to_be_enabled()
    report["checks"].append("UI-04: 发送身份仅含群参与者，读取失败不可发送且支持重试")
    before = request(page, origin, "GET", f"/api/groups/{group_a}/messages")["messages"]
    expected_chat_ids = expected_fixture_message_ids(records[0]["fixtureMessageIds"], 2, group_a)
    assert sorted(item["id"] for item in before) == expected_chat_ids
    draft.fill("输入法确认不应发送")
    draft.dispatch_event("compositionstart", {"data": "确认"})
    draft.press("Enter")
    draft.dispatch_event("compositionend", {"data": "确认"})
    page.wait_for_timeout(100)
    after = request(page, origin, "GET", f"/api/groups/{group_a}/messages")["messages"]
    assert len(after) == len(before)
    assert sorted(item["id"] for item in after) == expected_chat_ids
    draft.fill("第一行")
    draft.press("End")
    draft.press("Shift+Enter")
    draft.press("x")
    expect(draft).to_have_value("第一行\nx")
    report["checks"].append("UI-04: 输入法确认不发送，Shift+Enter保留换行")

    held = []
    def hold_send(route):
        if route.request.method == "POST":
            held.append(route)
        else:
            route.continue_()
    page.route("**/api/groups/*/messages", hold_send)
    draft.fill("只发送一次的消息")
    draft.press("Enter")
    expect(send).to_be_disabled()
    draft.fill("发送期间新输入的草稿")
    draft.press("Enter")
    assert len(held) == 1, f"重复提交: {len(held)}"
    with page.expect_response(lambda r: r.request.method == "POST" and "/messages" in r.url):
        held.pop().continue_()
    expect(send).not_to_be_disabled()
    expect(draft).to_have_value("发送期间新输入的草稿")
    page.unroute("**/api/groups/*/messages", hold_send)
    report["checks"].append("UI-04: pending时防重复，成功保留期间的新草稿")

    def fail_send(route):
        if route.request.method == "POST":
            route.fulfill(status=503, content_type="application/json", body=json.dumps({"error": {"code": "ui_test_write_unavailable", "message": "测试写入失败"}}))
        else:
            route.continue_()
    page.route("**/api/groups/*/messages", fail_send)
    draft.fill("失败后仍应保留")
    send.click()
    expect(page.get_by_test_id("chat-error")).to_be_visible()
    expect(draft).to_have_value("失败后仍应保留")
    page.unroute("**/api/groups/*/messages", fail_send)
    report["checks"].append("UI-04: 写入失败保留草稿并显示错误")

    held.clear()
    page.route("**/api/groups/*/messages", hold_send)
    draft.fill("发送后立即切换群组")
    draft.press("Enter")
    expect(send).to_be_disabled()
    page.once("dialog", lambda dialog: dialog.accept())
    page.get_by_test_id("chat-group").select_option(group_b)
    expect(page.get_by_test_id("chat-messages")).to_contain_text("这条消息只属于设计讨论。")
    with page.expect_response(lambda r: r.request.method == "POST" and "/messages" in r.url):
        held.pop().continue_()
    page.wait_for_timeout(100)
    expect(page.get_by_test_id("chat-messages")).not_to_contain_text("发送后立即切换群组")
    page.unroute("**/api/groups/*/messages", hold_send)
    report["checks"].append("UI-04: 旧群发送回包不会污染切换后的群组")

    page.goto(origin + "/projects")
    page.get_by_test_id("open-create-project").click()
    name = page.get_by_test_id("new-project-name")
    expect(name).to_be_visible()
    assert name.evaluate("el => !!(el.labels?.length || el.getAttribute('aria-label'))"), "项目名称缺少标签"
    name.fill("浏览器操作创建的项目")
    page.get_by_test_id("create-project").click()
    expect(page.get_by_test_id("project-detail")).to_contain_text("浏览器操作创建的项目")
    expect(page.get_by_test_id("toast-message").filter(has_text="项目「浏览器操作创建的项目」已创建。")).to_have_count(1)
    created_project_id = page.get_by_test_id("current-project").input_value()
    page.get_by_test_id("open-add-member").click()
    member = page.get_by_test_id("new-member-name")
    member.fill("可访问性验证成员")
    page.get_by_test_id("add-member").click()
    expect(page.get_by_test_id("member-list")).to_contain_text("可访问性验证成员")
    expect(page.get_by_test_id("toast-message").filter(has_text="成员「可访问性验证成员」已添加。")).to_have_count(1)
    page.get_by_test_id("open-create-group").click()
    page.get_by_test_id("new-group-name").fill("浏览器创建群组")
    page.get_by_test_id("participant-picker").get_by_role("checkbox").first.check()
    page.get_by_test_id("create-group").click()
    expect(page.get_by_test_id("group-list")).to_contain_text("浏览器创建群组")
    page.get_by_test_id("project-actions").locator("summary").click()
    page.get_by_test_id("purge-project").click()
    expect(page.get_by_test_id("project-purge-confirm")).to_be_visible()
    page.get_by_test_id("cancel-purge-project").click()
    expect(page.get_by_test_id("project-detail")).to_contain_text("浏览器操作创建的项目")
    report["checks"].append("UI-05: 真实项目/成员/群组创建、成功反馈与取消永久删除")
    page.goto(origin + f"/projects/{project_id}/org")
    page.get_by_test_id("org-edit-node").first.click()
    editor = page.get_by_role("region", name="编辑岗位：项目统筹", exact=True)
    editor.get_by_label("岗位名称", exact=True).fill("协作统筹")
    editor.get_by_role("button", name="改名", exact=True).click()
    expect(page.get_by_test_id("toast-message").filter(has_text="岗位已改名")).to_have_count(1)
    expect(page.get_by_test_id("org-node-list")).to_contain_text("协作统筹")
    page.goto(origin + f"/projects/{project_id}/audit")
    page.get_by_test_id("audit-revoke").first.click()
    expect(page.get_by_test_id("audit-notice")).to_contain_text("已撤销")
    nodes = request(page, origin, "GET", f"/api/projects/{project_id}/org")["nodes"]
    assert any(node["name"] == "项目统筹" and node["parentId"] is None for node in nodes), "岗位改名没有被真正撤销"
    report["checks"].append("UI-05: 组织按需编辑、实际改名与审计撤销")
    exercise_taskflow(page, origin, records, report, output)
    confirmation_flows(page, origin, created_project_id, project_id, output, report)
    purge_snapshot_flows(page, origin, output, report)
    purge_runtime_impact_flows(page, origin, workdir, output, report)
    assert not errors, f"页面JavaScript错误: {errors}"
    report["status"] = "PASS"

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture-only", action="store_true")
    parser.add_argument("--artifacts", type=Path, default=ROOT / ".agent-output/webui-e2e")
    parser.add_argument("--web-root", type=Path)
    parser.add_argument("--chromium", type=Path, help="使用已有 Chromium；CI 默认用 Playwright 安装的版本")
    args = parser.parse_args()
    output = args.artifacts.resolve()
    output.mkdir(parents=True, exist_ok=True)
    report = {"status": "FAIL", "at": datetime.now(timezone.utc).isoformat(), "commit": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(), "scope": "real Chromium / temporary PostgreSQL / no model invocation"}
    env = os.environ.copy()
    if args.web_root:
        env["AGENT_STUDIO_WEBUI_TEST_ROOT"] = str(args.web_root.resolve())
    fixture = None
    try:
        fixture = subprocess.Popen(["node", "scripts/managed-web-fixture.mjs"], cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        ready, _, _ = select.select([fixture.stdout], [], [], 20)
        assert ready, "临时服务启动超时"
        line = fixture.stdout.readline()
        assert line, "临时服务未返回地址"
        fixture_info = json.loads(line)
        assert fixture_info["driver"] == "postgres", "运行时未使用 PostgreSQL"
        report["databaseDriver"] = fixture_info["driver"]
        origin = fixture_info["url"]
        parsed = urlsplit(origin)
        assert parsed.hostname == "127.0.0.1" and parsed.scheme == "http"
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, **({"executable_path": str(args.chromium)} if args.chromium else {}))
            report["chromium"] = browser.version
            context = browser.new_context(locale="zh-CN", timezone_id="Asia/Shanghai")
            context.tracing.start(screenshots=True, snapshots=True, sources=True)
            page = context.new_page()
            page.set_default_timeout(15000)
            try:
                records = seed(page, origin)
                exercise(page, origin, records, output, report, args.capture_only, fixture_info["workdir"])
            except Exception as error:
                network = report.get("memberReconcileNetwork")
                if network and network["active"]:
                    # 冻结失败时的请求状态，避免 context.close 的取消事件覆盖现场。
                    network["failure"] = {"stage": network["stage"], "error": str(error)[:5000]}
                    network["active"] = False
                if not page.is_closed(): page.screenshot(path=str(output / "failure.png"), full_page=True)
                raise
            finally:
                context.tracing.stop(path=str(output / "trace.zip"))
                context.close()
                browser.close()
    except Exception as error:
        report["error"] = str(error)[:5000]
        report["traceback"] = traceback.format_exc()
    finally:
        if fixture:
            fixture.stdin.close()
            try: fixture.wait(timeout=10)
            except subprocess.TimeoutExpired:
                fixture.terminate()
                fixture.wait(timeout=5)
            if fixture.returncode != 0 and report["status"] in ("PASS", "CAPTURED_BASELINE"):
                report.update(status="FAIL", error="fixture_cleanup_failed")
        (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
        print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["status"] in ("PASS", "CAPTURED_BASELINE") else 1

if __name__ == "__main__":
    raise SystemExit(main())
