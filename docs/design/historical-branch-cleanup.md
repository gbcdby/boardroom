# 历史直系祖先分支归档清理（独立入口）

**状态：v1 已执行一次，退休候选禁止再触发。** 独立 owner 控制 Issue #540（7255975928，owner gbcdby/137158171）通过 run 51666838102 在 2026-12-24 完成唯一批准执行。workflow 现以 literal false 和零占位 Issue number/id 硬关闭，Python 同时将 active control number/id 设为空；精确旧事件的 replay 在 manifest/网络/归档前即拒绝。保持 #523 的独立已合并保留命名空间入口与权限原样。未来必须另行审查新清单版本和固定控制绑定，既有 v1 原始清单和摘要不变。Issue 标题、正文、标签、输入均不决定任何 ref。禁止手动参数入口、PAT、管理员绕过和临时工作流。

## 固定批准对象

v1 数据单独存于 scripts/ci/historical-branch-cleanup-manifest-v1.json，完整文件 SHA-256 固定在可信源码；50 个原始公开 ref/tip 严格排序、无重复、均是审计基准 main 446cdcd3d7418d61e79b6382ea73d163aedc4343 的实际祖先。其等价 TSV SHA-256 为 dd1a80ae8ce76be3488631a27ff040ed2a9352e59d3e38db7a72bc613b129fc0。38 条 SAFE_MERGED_ANCESTOR 与 12 条 SAFE_EXACT_MAIN_MERGE_PARENT。其余 53 条、main、#523 专属命名空间均不进入清单。当前 Mac 工作树状态未知；仅归档与移除远端 ref，不改变本地工作树或分支。

固定 10 个不交叠序号组，每组最多 5 条，最多并行 2 组。缩小清单时保留 v1 历史数据，另建版本及重新审查固定 SHA。不存在的 ref 仅作本次正向缺席，不补入其他批次。已存在但 tip 变化、保护/规则、open PR 或读回不确定，立即拒绝该组。

## 归档与安全提交边界

每组从完整可信 main 实际证明该事件 commit 与基准 main 祖先关系及每个 tip 的直接祖先关系；固定 API 查询默认分支、实际 ref/tip、分支保护布尔值及 active rules、open PR head/base；只接受严格无保护/无规则且无 open 引用。查询保护/rules 不需管理权限，使用唯一临时 workflow token；任何缺失/失败/分页不确定拒绝。参见 [GitHub branch REST](https://docs.github.com/en/rest/branches/branches) 与 [active rules for a branch](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch)。

将最多 5 个已验证原始 tip 共同保存到一个完整 Git bundle（共享历史去重，唯一 synthetic ref），空裸仓库验证完整 bundle、精确 refs、每 tip 与 tree、严格 fsck、原始 bundle SHA/长度。固定归档元数据绑定 manifest、batch、event/main、完整选中/缺席记录。只有明确上传成功，且上传 ID/digest 及 prepare 的 selection digest 均收到，才能进入 delete。delete 从**另一空裸仓库**重新恢复同一个 bundle 和全部 tip，重新校验元数据、选择集合、摘要和树。删除前先重新确认整批，再对每个 tip 即时重复 live 检查，以精确 --force-with-lease=ref:tip 删除，并正向查证 ref 不存在。每条成功日志有独立序号+tip；遇到任何失败立即停止该组，不继续后续 ref。其他独立组可继续；已删除的每条必须有可恢复的已上传证据，绝不宣称组内原子删除。

## 权限与已知限制

- 本流程只观察当前无保护、无 open 引用及服务端 ref lease；GitHub 未提供将 PR/规则状态与 Git ref 删除合并成同一原子 CAS 的已证明接口。保护由 GitHub 服务端继续执行，禁止使用具有额外绕过能力的凭据。不能保证恶意并发外部 actor 在最后 API 查询与 push 间不操作 PR/规则；若需要此绝对保证则不得执行。
- 操作规则：同一经批准 manifest 只允许 owner 明确启动一次；结束后核对每条原始归档、独立严格恢复、正向远端缺席，再通过普通审查变更退休该版本。未完成项必须通过新缩小的审查版本重试。固定 owner Issue 不提供技术上的全局一次性 ledger；不自动重触发、不将重新出现的同名 ref 视为待清理旧对象。
- 正向清理计数须由独立核查实际上传的原始归档、恢复 exact tip/tree、确认远端缺席后增加，不能以工作流整体 success、跳过、或缺席本身替代。
- v1 [实际 run 51666838102](https://github.com/gbcdby/boardroom/actions/runs/51666838102)：10/10 batch jobs 和 30/30 prepare/upload/delete 步骤成功，10 个归档产物。2026-12-24（UTC）独立逐归档恢复、严格 fsck、原始 ref/tip 核对及远端缺席验证 **50/50** 通过。终态重新读取远端正向确认原批准 50 条全部不存在、共剩 54 条（53 条原排除分支及 main，main=fa5435b25de2d82aaabe9a1e1373c0086bb75939，保留命名空间剩 0），累计独立确认删除 266 条。此数不将工作流 success、跳过或单独日志计作删除。本退休候选仅源码测试，未执行第二次历史清理。
