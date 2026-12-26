# BR-COLLAB-PG-FRESH — 全新 PostgreSQL 原生安装

规格：[子 Spec #507](https://github.com/gbcdby/boardroom/issues/507) · [主 Spec #122 的范围决定](https://github.com/gbcdby/boardroom/issues/122#issuecomment-8033977527) · [S2 #126](https://github.com/gbcdby/boardroom/issues/126) · [S4 #128](https://github.com/gbcdby/boardroom/issues/128)

## 方向与限制

2026-12-24 所有者选择优先交付全新 PostgreSQL 原生安装。现有 PostgreSQL 实例及历史数据不动、历史接管义务保持未释放；不使用 SQLite。普通显式 PostgreSQL DSN 和现有部署的行为不改变。新安装只接受明确由受信分配器创建且归属可核验的专属新 PostgreSQL 实例/数据库和专属新根，不因 DSN、空表或目录名称推定新安装。无真实分配器、入口隔离或取消围栏证明就拒绝，不扩展权限或修改已有实例/HBA/host 管理设置。此路线不释放历史 #152/#153/#161/#162、Commit B、既有 binding PUT、terminal、历史 layout v2、真实 Run/ACP 或生产迁移。

## 固定设计文件与范围

基线 `11e7ea2f4248ce040cc13973e7ceb3f5dcc1942b` / tree `9d93c6c9c9f9fff5d293b507463538e58477c02b`；R1 的发现与修订结果保留在各自工作证据中。下列精确 R2 文件原样保留，内部 DRAFT/NOT_RUN 状态是冻结的初始设计记录，不是后续独立审查或真实运行的声明。

| 固定设计 | SHA256 | 范围 |
|---|---|---|
| [S2 R2 配置权威](s2-fresh-native-r2.md) / [源码 pins](s2-source-pins.txt) | `75ae5238d594933d32c6ae3436c2033d93a9f3511ab3e6f0641cc12f9b686bc9` | S2F-AC01–08，单一 fresh owner、不可变版本和回执 |
| [S4 R2 新根和身份准备](s4-fresh-root-r2.md) / [源码 pins](s4-source-pins.txt) | `d036a03cfb828252eca86bc6cd15ee210d186f083a054f10403be183ff3f936e` | FR-S4-01–05，实际 v18 ID、Durable RootReady、取消清理互斥 |

联合顺序：物理分配 reservation（不含预造数据库 ID）→ 私有 schema 准备并读取 v18 实际 native ID → 最终 target/root receipt/readback → 唯一 fresh 原生 authority/provenance 提交 → exact readback+matching locator → 受限服务。取消请求不是生效取消；实际 durable irreversible fence 才能在无在途或未知提交的前提下允许归属资源清理，且保持到精确清理完成。不能清理已提交资源；未知时保持隔离。v24/v25 旧迁移 receipt/authority 不能提供 fresh owner，相关表保持空且不可使用，新增 fresh-only schema 版本串行分配，历史 checksum 不改。

两份联合 R2 设计已独立 REQ/STD 审查通过（设计范围）。真实部署/原生分配器、权限/入口阻断、durability、cancel fencing 等仍未取得产品运行证明。

## 有限模型

- [FreshInit R2](init-tla/HANDOFF.md) / [verification](init-tla/verification.json) — 初始化/取消时序模型。Baseline exhaustive, 4021 generated / 1122 distinct / 0 queued, 20 safety invariants + deadlock check; 14 mutant and 17 witness profiles reached intended *first* counterexample, not exhaustive. Independent model evidence review PASS_WITHIN_SCOPE. Exact model SHA256 `9c2b3cb33b075a40415a26764459a731dede5e60c8344b340a908ea61b4d9ef8`. Model is limited to one symbolic allocation target/generation, two competing claims/activation actors; partial resource deletion needs each actual prefix check.
- [FreshConfig R6](config-tla/HANDOFF.md) / [verification](config-tla/verification.json) — assumes already verified fresh install, separate configuration authority/version/CAS/receipt/audit/current scope model. Baseline exhaustive 13,395,137 generated / 2,778,872 distinct / 0 queued, 8 safety invariants + deadlock check; 19 mutant and 15 witness profiles each hit the intended *first* counterexample, not exhaustive. Final R6 independent REQ/STD PASS_WITHIN_SCOPE; R5 overlapping CASE guard and wrong replay-witness blockers explicitly corrected. Exact model SHA256 `ec5dc7cb5ea64051b1c0b54cd1b284ddf2702f81019ca22e7a753f9aca9d8a5c`. No proof of composition with initialization, physical allocator/DB, historical migration, role/fk/bytes implementation or liveness.

Model profiles use the existing pinned repository worker-tla runner; external TLC jar is verified by manifest hash, not checked into this repository. Raw logs/archived checks have separate SHA records. Models are explicitly finite safety abstractions; actual integration, source correspondence, deployment TCB and implementation obligations remain separate.

## 初始分配环境的可行性

[F1 只读环境调查与受限可行性](f1-feasibility.md) 确认现有 Linux ARM64 Docker Desktop/固定 PG 镜像可作为首个独立验证目标。Docker/宿主管理员属于明确 TCB；仅网络隔离不是权限/归属证明。TCP 禁用时 helper 必须使用明确拥有且跟踪的私有 Unix socket 挂载或容器内执行，不能仅靠共享网络命名空间。实际分配、持久围栏、凭据/权限隔离、root 物理身份和耐久均待验收；其他环境不得冒称支持。

[F1 局部实现候选](f1-allocator.md) 记录 #510 专属分配入口、受限 provider 和专项复验方式；只在独立审查并实际释放后供后继消费，不影响上方冻结设计/模型身份及原未释放边界。

## 执行计划与释放

[五阶段任务图草案](ticket-plan-draft.md) 保留规划快照，实际 ticket 编号、当前依赖及释放条件以 #507 的记录为准。F1 真实分配/入口隔离 → F2 private schema/actual identity/root receipt → F3 唯一原生 authority/取消与未知恢复 → F4 Profile/Binding 实际管理/immutable CAS/receipt → F5 联合真实 PostgreSQL 验收。中间产物仅由总控按实际证据向下一片有限释放；三份 fresh 命名产物必须经过完整实际组合验收后独立确认，旧迁移产物继续 NOT_RELEASED。任何实际实现必须先有对应 ticket 和前置资格，不能先执行后补记录。

当前设计修订：R2 shared source sections + FreshInit R2 + FreshConfig R6，独立设计/有限模型审查通过，可作为本次 F1–F5 实施规格基线（各票前置产物仍须实际释放）。实际分配器、原生 fence、产品代码、真实环境及整合验收仍 NOT_RUN / 未释放。不存在“设计或模型审查即视为安装完成”的口径。

## 实际实施证据更新（2026-12-24）

上方设计与有限模型记录维持原有时间口径。#510 已完成首个受限分配 profile；另见 [F2：Cloud 原生 schema、身份与新根](f2-native-schema-root.md) 的独立真实验收、同一受控调用限制与未释放范围。F3 [#512 限定内部交付](https://github.com/gbcdby/boardroom/issues/512#issuecomment-8038126486) 已通过 [PR #528](https://github.com/gbcdby/boardroom/pull/528) 合并并仅向 #513 释放受控 Cloud Linux x64、同一调用内 PostgreSQL 16.16 原生测试 profile 的前置产物；最终原生重验证据归档存在该回执所列持久化限制。F4 与 F5 仍未完成，实际产品/权限开放及三份最终 fresh 命名产物均未释放，旧迁移产物仍 NOT_RELEASED；不能把已清理的测试回执用作活凭据。
