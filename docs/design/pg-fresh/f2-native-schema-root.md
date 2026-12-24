# F2：私有 schema、真实身份与耐久新根（受限 Cloud 验收）

对应 [#511](https://github.com/gbcdby/boardroom/issues/511) / [#507](https://github.com/gbcdby/boardroom/issues/507)。原 [F1 #510](https://github.com/gbcdby/boardroom/issues/510) 的 ARM64 Docker 专属分配合同保持不变。下面的 Linux x64 原生专用 provider 只供受控开发和真实测试使用：固定已验证 PostgreSQL 16.16 工具、严格归属和持久分配回执、非 root owner/宿主及同 UID 执行者受信，独立高位 loopback SCRAM（无外部监听、无普通 DSN/已有实例）、单一受控调用内的进程身份/持锁边界。它不是公共部署入口、跨宿主或跨唤醒进程持久性保证，也不允许将已清理的测试回执当作活凭据；Mac profile 不作假验收。

## 内部准备合同

- F1 的 `FreshAllocationReservation/r1` 及物理/原生/credential 身份不改写。F2 在同一次独占 Ledger acquisition 内验证 exact durable start identity，持久记录 transport 和原生提交前意图后才执行固定私有 `psql`；再次 acquisition 不能使用旧 opaque token 或证明。Node 规划器绑定已审的精确工具与源码指纹，固定类型化结果和 SQL/guard 计划，非普通任意 SQL 或 DSN 入口。
- common PG v1–v25 的原 SQL、名称及 checksum 不变，使用原有 identity/TIMESTAMPTZ 迁移账本合同、精确前缀和 guard readback。v18 的 `database_instance_id` 必须由实际 native PG 生成并读回；不得预造。`boardroom_fresh_internal` 独立 fresh ordinal 1（不是 global v26），精确 catalog/dependency/role/ACL/结构 manifest；唯一 gate 表初始为空，既有历史 config authority/capture 仍为空，任何额外命名空间对象或不一致 fail closed。旧单 schema 维护/备份/恢复/transfer 不冒充支持 fresh 双 schema。
- `LiveNativeTargetProof` 仅同一次持锁 acquisition、确切 native target 与 sealed schema 事实内有效。新根与专用 slots 以物理 descriptor-relative identity、no-follow、独占创建、无覆盖链接、file/dir fsync 及 exact readback 确认；只有真实 v18 身份及 exact target proof 才可发布 `FreshRootReceipt/r1`，重复读取必须字节相同。仅 prepared，所有 activation/业务 capability 为 false。
- 真正的 `COMMIT` 标签必须与原生结果一致；丢失上层结果、原生 ROLLBACK、未知事务/资源或身份变化都不能推定成功。需先确认旧 backend 已结束、用新确切 native backend 独立读回；本次未知路径保留 durable pending/schema-unknown，不盲重试、不发布根。一般生效取消及连续 native fence 由 F3 负责，本片没有产品 cleanup/activation。

## 已获得的独立实际证据（非生产）

Cloud PG16.16 本次组合测试原树 `c91f2728d647ee34e1f90d08c6a74de7d242a185`，精确补丁 SHA256 `45aceb91d6295c1f486981ccfb6397e985bb30a110b7bc5e31a9636898cd2c76`，独立收据审查 REQ/STD PASS within bounded same-invocation test provider。common 25/25、native v18、fresh ordinal 1、真实额外 collation 拒绝并 rollback 后回读、最终 root receipt 创建及重复字节一致，真实 ROLLBACK 负控均通过。另两套真实测试在 v18 COMMIT 已收到下层标签但上层故障注入看不见、v1 COMMIT 未发出时分别独立核出 committed/prior-prefix，保留未知门禁、无重放/无根标记；这不是网络层回复丢失模拟。三套专属测试资源明确停止并清理。原始组合归档 SHA256 `9a462847e0d1247570f1e3e9f3d955412fdf9105a0384dbe1be54b7bdf82a442`，独立 16/16 明细哈希；先前独立原生 catalog 明细归档 `be9e47f7244d189c4bab8e967318709cff9dbb6d73a5d222a5b72cba41bc8583` 可核对，不假称组合回执包含未记录的逐行明细。

内部 F2 释放须由 #511 的准确合并与 total-control 记录确认，后继每次必须重新真实分配、核验尚活的 exact provider/lease/receipt。原生产环境 Provider、跨 wake、真实运行角色/唯一权威提交、不可逆取消、现有 app startup parity/backup/restore、F3/F4/F5、Run 及生产均 **NOT_RELEASED**。不执行 SQLite，不扩大历史接管、维护、layout-v2 或生产范围。
