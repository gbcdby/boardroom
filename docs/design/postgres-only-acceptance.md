# PostgreSQL-only：范围裁决与验收口径

状态：增量范围记录（基于 owner 最新明确指令：不再使用 SQLite，包括历史/合成执行分支）。适用主 Spec [#122](https://github.com/gbcdby/boardroom/issues/122) 及其子 Spec/Ticket；审计基线 main `a889490da5c8a58180066e032270fcf5168de48c`、既有 Issues 原文。此记录是增量裁决，不改写历史 Spec、证据、失败记录或迁移 checksum，不宣告产品验收。

## 统一口径

- 新产品运行、安装、迁移、维护、验收、CI 和测试只允许 PostgreSQL；旧引擎实际安装、加载、创建、打开、备份、恢复、DDL/DML 或测试均停止。不得因测试缺库而降级到旧引擎或空数据库。静态记录、原始证据及不会触发旧引擎的纯值/拒绝测试可以留存。
- 旧引擎专属的新增执行义务标记 **SUPERSEDED_BY_PG_ONLY / NOT_RUN**（不再执行，不表示 PASS）；曾经运行的证据保留原候选、原结果和原边界。混合验收仅取消旧引擎一腿，不能用历史或静态分类代替 PostgreSQL 真运行。
- PostgreSQL 当前门槛保留，缺失设计为 **PG_REDESIGN_REQUIRED**，缺运行证据为 **NOT_RUN**；现有有效历史 PG 证据按原范围继承，不自动成为当前候选 PASS。每项业务完成仍需相应实际候选证据、独立需求/标准两轴、合并及实际 main 复验；未知宿主及未测条件保持原状态。
- 不处分用户旧库，不自动转换/删除/移动旧数据或重写旧归档。真实旧数据处置另有明确授权才可进行；本裁决不解除提交 B、HTTP binding PUT、terminal null 或生产发布的既有约束。

## 条款映射

| 范围（原条款） | 旧引擎腿停止执行 | 当前 PostgreSQL 义务与释放边界 |
|---|---|---|
| [#122](https://github.com/gbcdby/boardroom/issues/122) 存储总要求、AC-M03 | 双引擎支持及非空旧 SQLite 升级/回退腿 | HTTP/stdio 同源，显式错误、不建空库；非空 PG 升级保留身份、项目、群、任务、消息、评审、记忆版本和 ACL；逐点中断、激活前撤销、激活后有新写入不得覆盖新事实，恢复相容新格式备份或向前修复。未完成。 |
| [#128](https://github.com/gbcdby/boardroom/issues/128) S4 默认 state/agent-studio.db、备份、S4-AC06/07 | SQLite 默认、WAL、专属备份/恢复及双引擎腿 | PostgreSQL 显式配置，受保护根、同恢复点的 DB/正文/清单/journal、故障恢复、根切换条件与读者门禁均保留；不自动切换根，旧路径仅作历史诊断。 |
| [#152](https://github.com/gbcdby/boardroom/issues/152) CAP01、r3 §§4–6/7组验收及完整 validation matrix | SQLite WAL/backup/typed restore、mutex.sqlite、BEGIN IMMEDIATE、PRAGMA/旧原生写者及对应宿主探针 | PG 持久 marker/OID/schema/endpoint 身份、advisory 操作锁、业务 SHARE/NOWAIT 与 FOR SHARE guard、全部真实入口准入/drain/退出及旧/未知 PG 写者阻断；真实 PG16 dump/隔离恢复、角色/ACL/全量 typed ID/count/digest、Fs/B闭包与 journal锚点、故障/取消/恢复、真实所需宿主耐久、联合候选验收。三项命名产物 `S4/storage-maintenance`、`S4/consistent-storage-snapshot`、`S4/migration-plan-journal` 已于 2026-11-23 按 [有限 CAP01 书面释放](https://github.com/gbcdby/boardroom/issues/152#issuecomment-7089757553) RELEASED，仅供原候选及四项 fixture 资格范围消费。当前 PostgreSQL-only 候选重验 NOT_RUN，完整一致快照/可信退出/生产 72 表及 production registry 未获资格，`completeCap01PdO04=NOT_RUN`、`productionRegistry=UNCHANGED_EMPTY` 保持；#153/#161/#162 的额外依赖未解除。无 active-storage 或 migrated 声明，不撤回或扩大原释放。 |
| [#153](https://github.com/gbcdby/boardroom/issues/153) M2、三类快照、非空双引擎 | SQLite 旧 runtime/旧 catalog 专属执行及历史补偿/导入 | 非空 PG 同 runtime 跨项目/群覆盖、effective≠applied/requested/三类快照/真实 cwd/旧 SID/进程证据、歧义及升权拒绝；M2 PG schema、真实 producer、事务和后备恢复重新设计；仍依赖 #152 实际产物。S2/profile-config-authority、S2/immutable-config-sources、S2/config-authority-migration-receipt 未释放。 |
| [#161](https://github.com/gbcdby/boardroom/issues/161) S4 memory object authority | 双引擎的旧腿 | PG 记忆 body/version/权限/对象摘要、非空复制、引用一致、恢复及故障完整性，真实 CAP01 与前置保持；S4/memory-object-authority 未释放。 |
| [#162](https://github.com/gbcdby/boardroom/issues/162) S4 layout v2 | SQLite WAL 非空快照与恢复腿 | PG 非空稳定恢复、ACL/ID/count/version/digest、新旧根/坏 storageId/断电/旧备份拒绝、旧/未知写者阻断、实际前置产物及宿主验收；S4/layout-v2-activation 未释放，现有定向授权不等于激活许可。 |
| [#367](https://github.com/gbcdby/boardroom/issues/367) S9 EV-AC01–06，DR12/21/27/29/36/38 | DR12 非 SQLite 拒绝的旧 producer 路由及 EV-AC05 sealed SQLite E2E、SQLite catalog/PRAGMA/guard 物理实现，不再新执行 | **PG_REDESIGN_REQUIRED**：EV-AC01 artifact kind/白名单/字节往返与冻结证据保留；EV-AC03 P 与 A 分离、payload/ref/request digest 等式及操作域隔离；EV-AC04 在 DDL 前核验并记录 J_A，同一受信 PG 事务发布真实 post-DDL evidence、digest 不等则整事务回滚；非 sealed 来源、身份歧义或 fixture 派生计划一律拒绝；EV-AC02/05 需新 PG sealed 真实 catalog/guard/producer 与 E2E 设计及实际证据，不能直把 SQLite 路由打开给 PG。EV-AC06 提交 B、PUT 与 terminal null 不变。 |
| [#385](https://github.com/gbcdby/boardroom/issues/385) T-EV7 | 冻结的旧 r2 key-only classifier、旧 catalog/cid/collation/PRAGMA 特定规则只作历史，不再运行 | **PG_REDESIGN_REQUIRED**：机械派生 FK 缺失和 partial unique 例外、按 PostgreSQL 有序键/类型/collation/opclass/谓词/约束语义证明等价、真实证据生产与原子回读；补齐前保留 `p1ForeignKeyComplete:false`，不凭纯字节/fixture/旧结论声称 no-op，不释放提交 B。 |

## 其他引用的一致口径

| 原 Spec/Ticket 阶段 | 保留 PG 验收（仅旧引擎执行腿 SUPERSEDED_BY_PG_ONLY / NOT_RUN） |
|---|---|
| #126 S2 §迁移、S2-AC09/13 | ID/FK、绑定、成员代际、旧别名、配置选择、三快照和旧会话追溯，不双写、不静默升权。 |
| #125 S1 事务/CAS/额度与 lock scope | PG 原子领取、epoch、CAS、撤权竞争；真实浏览器、双入口及持久队列。 |
| #129 S5-AC09、Candidate/Evidence v2 | PG 非空历史、旧 MCP/HTTP Git 客户端、候选/决定/两轴/受保护 artifactsRoot 回归。 |
| #123 S6-AC03 | PG 原子快照绑定、服务端错误、重新预览、未知结果对账；仍需 #124 与 S6-T2 集成。 |
| #142 S7 依赖、#163 同候选门槛、#185 整体验收 | PG、协议、文件系统、浏览器、迁移中断/恢复、HTTP/stdio 同源、真实宿主和双轴。 |
| #312 S8 AC01–23、#318 AC-06/07/09/15/19/22 | PG 非空迁移、多宿主真实 ACP、单一 owner/fence、重复/未知副作用防护、工具与授权、行为/成本对照、浏览器；形式模型不替代真实运行。 |

## 后续执行

1. 给每个相关验收记录登记旧腿 superseded、原证据历史、PG 当前状态；不得整票关闭或在进度分母中视为已完成。
2. 维护/快照链优先补 #152 PG-only 当前候选实际合同与独立双轴，再按真实释放边界推进 #153/#161/#162；不跨越 CAP01。
3. 对 #367/#385 开展窄的 PG 原生证据/producer/事务方案审查并重规划验收票，保持旧 r1/r2 artifacts 与日志可追溯；具体 PG catalog、FK/partial/index 等价与提交阶段仍须独立设计与验证。
4. 本次仅范围裁决和验收映射；没有数据库/CI/产品实跑、Issue 状态更新、schema 分配、数据转换/删除、发布或整票关闭。暂无需重复向 owner 确认已经明确的 PG-only 方向；只有涉及真实旧数据处置或解除另设的提交 B 等权限边界才另行取得明确授权。
