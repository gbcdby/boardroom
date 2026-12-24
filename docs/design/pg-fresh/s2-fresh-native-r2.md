# BR-COLLAB-PG-FRESH / #507 — S2 全新 PG 配置权威 R2（拟议）

DESIGN_DRAFT / NOT_ACCEPTED；产品、迁移、宿主、模型、CI 均 NOT_RUN。父 #122，关联 #126 r4/D、#153、#152、#164、#162。owner 2026-12-24 21:08 +08 选择优先全新 PG 原生安装（#507、#122 comment8033977527）。基线 main 11e7ea2f4248ce040cc13973e7ceb3f5dcc1942b / tree 9d93c6c9c9f9fff5d293b507463538e58477c02b。仅定义 fresh 专属产物；不释放旧 S2/S4 产物、不授权历史迁移/B/既有 binding PUT/terminal/生产切换、不执行旧引擎。此文为待合并评审的 #507 S2 章节，不改 Ticket 目录。

## 1. 当前事实与选择

- 普通显式 PostgreSQL DSN 能运行旧 layout 1（environment.ts L320–355）；layout v1 是根/协议版本而非数据库引擎。普通 PG 默认路径、现有实例/配置/根/业务数据不动。旧 layout2 config 缺可核验激活记录时仍 recovery_required，fresh 不手工声明其 active。
- v22 已有 PG Profile/Binding heads、versions、compat mapping、mutation receipts/audit、native immutable guards。profile-config-service.ts L220–252/L292–331 可内部创建无 legacy IDs/attachments 的版本；L254–291/L333–369 CAS 构造块。尚无生产授权/接线，角色/范围/重试须补齐。L205–218 仅查对象存在与参加，不证明成员真属该 Agent/当前有效角色；L119–125 仅本地 human(owner) writer。L189–202 写 receipt/audit，重复请求不仅依赖唯一键报错。
- v24 config_authority 的 owner=profile 必须引用 v24/v25 历史 activation receipt（含真实旧源/快照/capture、复合 FK）。config-write-adapter.ts L10–21/L67–88 只是旧配置委托/接管后拒绝，非 fresh 权威。profile-config-facade.ts L119–133 明确 trusted-maintenance 尚不可用。controller 三旧接管命令在 PG 路径拒绝。
- 选独立 new-install lane 而非空旧库接管，复用 v22 身份/版本结构，新的单一不可变安装模式/来源选择 fresh-profile owner，与旧迁移 authority 记录**排斥**，非第二可切换配置头。代价：显式全新独立实例，不接受普通 DSN 或空表启发式。冻结旧 schema/checksum/历史 receipt，绝不伪造 capture。

## 2. 新安装身份、初始化及与 S4 的接线

### 2.1 可信分配与范围

明确受信本地 owner action（不是普通启动；不认外部 JSON/flag 自称 fresh）提交 installRequestId + 规范请求摘要；allocator 必须实际创建全新专用 PG cluster/instance + DB/schema、独占新根。禁止在已有 PG cluster CREATE DB，禁止用现有 DSN/库/schema/根/空表/随机 ID 推定新安装。allocator 具备真实可验证新资源分配凭据与排他控制，否则 BLOCKED_NEW_INSTALL。installationId/requestId/requestDigest/allocationGeneration 唯一关联真实资源；同 key 同内容恢复、同 key 异意图冲突；不同请求不能认领同一资源。分配 UNKNOWN 时按名字/空状态猜测拥有权不成立。

与 S4 共用两层 ref，不能互换：
- FreshAllocationReservation/r1：installationId、requestId、requestDigest、allocationGeneration、真实 allocator/reservation receipt ref/digest、实际新 cluster system identifier、DB OID/名称、schema OID/名称（尚未创建 namespace 则只绑定 planned 名称，后续实际 OID）、端点身份、owner/实际 server profile、root 分配 identity。**不能预设 databaseInstanceId**，v18 storage-maintenance.ts L54–60 PG INSERT 自己生成 gen_random_uuid；不改变 v18 字节/生成语义。
- FreshInstallTargetRef/r1：在未公开新 PG 目标私有执行准确 common PG manifest 和 fresh 专属 schema 准备，独立真实 native readback v18 storage_maintenance.singleton=1 database_instance_id，核验实际 cluster/DB/namespace/owner/allocator/迁移 roster，绑定完整 reservation digest + 实际 ID/最终 namespace OID；缺失/重复/错/未知 fail closed，不接受 caller ID/DSN fingerprint，不读取秘密。物理身份属性不单独证明新安装和所有权。
- S4 FreshRootReceipt/r1（boardroom-fresh-native-root/r1）：同一安装/请求/代次及最终 target ref/digest，独立 storageId、物理 root/slots/格式/manifest/digest、真实耐久准备。仅在实际 v18 ID + finalized target 验证后写不可变 root receipt/marker（exclusive no-overwrite、file/dir fsync、exact readback）。不能复用旧根/marker，不冒充历史 v2 激活或记忆/Skills 已可用。

受审 installer 控制其独立新建实例；bootstrap admin 与最小权限运行角色分离，默认私网/认证/角色隔离，未证明外部隔离则 BLOCKED，不自称能防超级用户/宿主。实际业务角色不能安装/DDL/改 authority，独立真实负控验证。premarker 阶段以独占凭据/物理网络 barrier 阻断普通连接；一旦 marker 存在，指向 fresh 目标的普通 DSN 或不正确 context 在普通迁移或业务写前拒绝，不得回退 legacy。既有普通实例仍按原行为。缺/错目标、root、身份/摘要、角色、source 或任何矛盾拒绝，保留诊断、不建替代空库。

### 2.2 初始化状态、唯一提交点、恢复

allocator 持久 RESERVED -> ALLOCATED -> SCHEMA_PREPARED -> TARGET_FINALIZED -> ROOT_PREPARED -> ACTIVATION_ADMITTED -> COMMIT_UNKNOWN|COMMITTED -> VERIFIED；并行根分配允许先发生，但 finalized receipt 必须遵守上述 v18 顺序；阶段控制仅资源生命周期，非配置 owner。分配、schema prep、root prepared 不开放 HTTP/stdio/MCP/supervisor。若 prep crash/UNKNOWN，保留两资源，只能核同目标真实迁移/marker 状态安全续原步骤；同请求查询原资源，不重复分配。实际 common v1–v25 manifest 与 fresh schema 合同未完整/异常不发布 final receipt，不能拿普通启动来初始化。

**唯一业务提交点：同一新 PG 事务**。受信 allocator/native admission owner 独占同代际、未有效取消，核实真实 target/role/实际 v18 marker、exact finalized root receipt、完整 schema、无此前业务/迁移/其他 installation 证据，原子记录不可变安装 provenance（含 root receipt exact ref/digest）与唯一配置 owner=fresh-profile。请求/摘要/身份/guard 不符须在提交前拒绝或实际 rollback。事务外 root 仅 prepared，持久 local config locator 可选，**serve/admission 前必须构造并核验 matching derived locator**，可用受信已解析值而不一定额外写文件；无 matching locator、普通 DSN 误接或 identity 不符拒绝，绝不从 config/指针重建另一 authority。DB committed 而 locator publication 失败仍保留 DB/root，不删/重建；独立 exact readback + root/derived locator/角色核验后才服务。响应丢失持 COMMIT_UNKNOWN，占用资源且停服务、禁止 cleanup；可信 installer 新连接按原 request+物理身份+immutable receipt 核验。exact committed 返原结果；只有原事务确已结束、正向证明未提交、同 allocation 仍独占且尚未生效取消，才允许恢复原步骤。混合/孤儿/冲突/身份变化/不可读保持 BLOCKED。

**不可逆取消与激活共享真实原生 admission serialization，取消请求≠生效取消。** 已 admitted/in-flight/UNKNOWN 激活事务不可接受有效取消，等待独立证明 native outcome；committed 则拒绝取消。只有有效 cancel 获胜，建立 exact installationId/requestId/allocationGeneration 的 durable irrevocable tombstone/fence，再做 native no-commit/no-pending 的正向证明；该 fence 排斥当前及未来同代际激活提交（包括旧凭据/session/restart/retry），从证明前一直覆盖所有资源删除/收尾，不接受仅 flag、末次 SELECT、心跳或独立 advisory。实际 enforcement provider 不可证明时 BLOCKED、零删除；不自动修改既有 instance 权限。只有有效 fence + 确证尚未提交/无 pending/无服务 + exact owned resource identities + 无其他合法引用，才可清理任务自有资源。清理失败/UNKNOWN 保留剩余资源及不可逆 fence，永不重开、永不按名字/glob 删除。same canceled request 只报告取消/清理状态（不重新 allocate/initialize），新安装需新明确 request/generation 与独立新资源。PG 已提交不允许本 initializer cleanup，任务测试 teardown 单独核 exact owned 边界。PG 原生 durable commit、目录持久化、连续互斥和跨边界 fault injection 为真实资格；模型不替代物理证明。

## 3. 数据、权威、接口及模块归属

拟议 fresh 安装 singleton（fresh_install_authority/r1，名称可经评审定），一条不可变 provenance 行绑定安装/请求/规范摘要/allocator 代次/目标/root receipt refs + digest/common schema manifest + fresh 版本、owner=fresh-profile、创建证据；唯一 singleton/installId/requestId/target。只选择一次、不设另一可更新 owner/active head，正常业务角色不能 UPDATE/DELETE/INSERT 伪造。**fresh DB 中 v24 config_authority、config_activation_receipts、legacy_config_captures 不使用且保持空**。双记录/异常直接拒绝所有相关新旧 writer。所有 app writer 与 PG 权限/守卫共用唯一 mode 判断，防旧 SQL、旧 takeover row 与新 owner 共存，不只 app 一次读取。现有普通 PG 没有 fresh provenance 不进入新入口，保持原 writer 和数据。

共同迁移 v1–v25 checksum 不改。新 physical PG 目标用准确 common manifest；fresh 专有 schema 版本由总控串行分配（UNASSIGNED，不预占 v26），仅受信 fresh installer 运行 PG-only 增量。独立 fresh-only schema manifest/版本归安装记录，不重复 common schema_migrations。普通 PG boot 不自动装配该增量、不在已有 DB 预建/回填/切换数据。新增表/guards、备份复制/清理范围与 restore/source compatibility 须独立映射，未可证明则 fail closed，不能把历史备份资格扩展本路径。

- Installer/S4：allocator/新物理目标、根、持久初始化与物理验收；S2 不伪造这些。S2 FreshProfileAuthority（拟议模块）仅私有受信上下文 + 同新 DB 事务内复核安装/模式/角色，唯一掌管 Profile/Binding 版本、配置 CAS、审计和授权读。Agent/Member/Role 继续 #134/#126 目录权威，不新增身份/权限系统。
- 复用 v22 heads/versions/receipts/audit/immutable guards 与 m2-config-values 值基础；新用途单独 fresh value contract/version，不改历史 M2 意义。补实际关系与并发证明：RoleTemplateRef 指 exact 已存在、可读的不可变角色 revision；成员属于指定 Agent、同 project、有当前 group participation，有效性/归档状态，不只查 ID 存在；每 (memberId,groupId) 唯一，同 Agent 跨群 IDs 各自稳定。角色 ref 持久关联/引用保留，与 JSON 内容一致，不能仅把关系字段 NULL；不足的 FK/guard 在 fresh-only schema 补齐，不改普通存量。角色文本不发权限，未经授权 read 不能探测存在/正文。
- Fresh DTO 含 profile/binding revision、contentDigest、实际安装 ref/来源、独立审计。Profile host/model/instructions/defaultRoleRef/空 skill-tool-memory 与容量配置沿 #126；Binding 真实 Agent/Project/Group/Member、roleRef、ordinary overrides、pendingApply。无旧 runtime attachment/cwd/SID、无伪 effective/requested/applied 来源；不授予 advanced bypass、不自动安装/加载。未释放非空 Skills/Tools/Memory 版本 structured missing/拒绝，未知 host unsupported，普通保存不发 auth epoch，不启动实例。#164 拥有 enable/revoke/authorizationEpoch/reservation/capacity lifecycle 权威；可记录设置的容量、不发 actual admission。#164 未来新增 mode/enabled/epoch 的同 owner 接线另验收，未释放前默认不可运行；不假造授权字段/第二头。

### 可观察管理行为

明确 fresh 新 create/read/save/history profile/binding 与 mutation-result 读回；HTTP/CLI 具体路径/DTO 冻结后实现，不能沿用旧 runtime PUT / binding PUT 或隐式 adopt。没有真实管理入口不称 product writer 已完成。最小现行权限为真实同源本地 human owner；agent/project-scoped human/unknown 非 owner 不可写。所有读/回执按当前 scope/reference 解析且不得凭 caller-provided actor/authority。完整审查每个 legacy/runtime POST/PUT/DELETE、MCP/stdio、repository/supervisor/CLI/启动维护写者的 dispatch 和 DB guard；fresh 路径不装配旧配置 writer/旧实例意图；旧管理请求 409/unsupported 零写/不代管；至多明确真实只读兼容展示。不能以关闭现有普通 PG 合法功能换取新验收。

同事务先核实 fresh 权威、actor/current scope，再查 receipt（canonical domain: installId、actor stable scope、mutationId、operation、target、expected revision、normalized intent）。exact 已提交 receipt 且当前仍有权时返回原结果，不再追加版本/审计；同键异内容/目标/actor/op 冲突且不泄露他人记录。无 receipt 才确认真实对象/role/参与关系及 expected revision，并原子 append immutable version+canonical digest、CAS head、audit、receipt；create 仅不存在，save 仅 exact head，不覆盖旧版本。并发同 key exact 一次 effect 同一结果，异内容冲突；不同 key 同 predecessor 至多一成功，失败无 version/audit/receipt 残留。读回比 canonical bytes/digest/ref，不能仅 id/revision 或 DAO 行数。引用在用不可删。权限变化与写竞争必须实际可证明序列化/guard 检查，不事前检查后盲写；无法证明即拒绝。未知事务结果独立 readback 原 key/完整 intent，未证实际 rollback 不宣称无写，禁止盲重放。未授权 replay，即使曾成功，也不返回 receipt 内容。

## 4. 稳定验收（均 NOT_RUN）

| AC | 最低可观察验收 |
|---|---|
| S2F-AC01 | 实际专用新 PG cluster/DB/root allocator 正例；旧 cluster、空现存 schema/根、普通 DSN、自称/复用 identity、目标/角色/endpoint/OID/root 错、不同请求同资源均拒绝；已有实例零改动。 |
| S2F-AC02 | 并发同请求/同键异意图/不同键争目标；unique allocation/root prepared/DB 原子 provenance+single owner，receipt immutable，双 authority/旧 receipt/orphan/错 root 拒绝，普通和 fresh 启动绕过不成立。 |
| S2F-AC03 | 实际分配、根 fsync、迁移/commit 前、commit 回复丢失、locator 发布前崩溃；独立 readback、精确恢复、确证 rollback 与 unknown 分开，不重复分配/提交/盲清理；物理耐久不足明确 BLOCKED。 |
| S2F-AC04 | 真实新管理 create/save、mode 与 v24 互斥；旧 runtime/binding POST/PUT/DELETE、MCP/stdio/supervisor、旧 takeover、应用角色直接旧 SQL、普通 DSN 误接 fresh 一律零非法写/不启动。既有普通 PG 行为数据 checksum 不变。 |
| S2F-AC05 | 真 PG head/immutable versions/bytes digest/role refs/history、同 Agent 跨群稳定 IDs、当前关系/FK/引用；不存在/错成员Agent/project/group/role、归档/未知/无权 read、历史 UPDATE/DELETE 拒绝。 |
| S2F-AC06 | 两真实连接同 mutation exact 一次结果、异意图冲突；不同 key 同 revision 只一 CAS；错误/事务中断无半版本或 receipt；真实 COMMIT lost reply 独立 exact receipt readback；撤权不可重放读内容。 |
| S2F-AC07 | 真实 owner 与非 owner/agent/异项目/无参与/过时角色、权限变化竞争及 scoped receipt；未释放非空 Skills/Tools/Memory、未知 host 结构拒绝，不伪造授权/实际 apply。 |
| S2F-AC08 | exact fresh PG-only 管理入口真实 create/read/save/history/receipt、明确 fresh 来源/作用域/错误、既有普通 PG 回归；无老引擎、无 Run/宿主/ACP 声明；实际 PG/根/cleanup、typecheck/必要 CI、双轴独审+actual main 重验。 |

建议 fresh 专有命名产物（均未释放）：PG-FRESH/install-provenance（S4 联合，AC01–03+AC08 物理证据）；S2/profile-config-authority:fresh-pg（前者及 AC04–08）；S2/immutable-config-sources:fresh-pg（前两者及真实版本/receipt/审计/角色引用/授权历史）。独立命名 native-init provenance，不是旧 S2/config-authority-migration-receipt，不提供旧三快照/SID/cwd。实际 releases 后才可另立 #164 fresh scoped 预约（独占/epoch/unknown/capacity）→#165 dispatch→#167 grant；#166 还需 #163，#168/#169/#170/#171/#172 有别的 S4/S3 等依赖，不自动解阻。#163 须另取 fresh active skillsRoot 和实际目录语义；root prepared 不等于。#152/#153/#161/#162 历史及 B/PUT/terminal 不变。

## 5. worker-tla 交接（模型 NOT_RUN）

新增状态并发语义独立 FreshInstallConfig r1 manifest/版本（旧 EV-PG R8 不证明此合同）。有限 2 install requests/2 targets、2 actors/2 mutation keys、2 binding scopes、2 revs；交错 allocator/root/commit/backend/restart/reply/auth。实际新分配、可信身份/根/原生事务原子性为明示抽象环境假设，不从标记推导物理证明。

性质对应 AC：FreshTargetOnly/UniqueAllocation(01)，SingleAuthority/NoServeBeforeCommitAndVerified/NoOrdinaryFallback(02/04)，UnknownRetainsResources/NoCommittedCleanup/RetryExactOnly(03)，ImmutableVersions/HeadAndReceiptAtomic/OneBindingPerScope(05)，AtMostOneMutationEffect/NoStaleCAS/PriorReceiptExact/NoScopeReplay(06/07)，NoLegacyOrRunEffect(04/08)。区分 durable state 与 caller reply、根 prepared 与 commit/locator、仅 proved absence 才可 retry；真实撤权前后顺序和旧代次禁止效果。Witness：两请求碰撞、exact retry、commit reply loss/readback、proved abort then resume、root/marker mismatch blocked、ordinary existing PG unchanged、concurrent CAS loser no residue、revocation before mutation/replay denied、cross-group denied。变体：DSN 自称 fresh、root/owner before commit、双权威/ordinary fallback、UNKNOWN cleanup、retry wrong context、two CAS winners、receipt without audit、stale/unauthorized replay、role drift/legacy bypass。固定 profile 验证，每变体独立结果；找到首反例不称穷尽；反例交设计核对并同步修订。

未决技术评审：可信 allocator 具体宿主与物理证明（不猜空库）、fresh schema 版本与完整 scope inventory、入口/role/旧 writer guards exact 实现、S4 receipt 实际字段与验证；未取得实际证据保留 BLOCKED，不扩大权限。当前阶段无产品/DB/GH/用户数据写入。


R2 model/AC02–03 supplement (mandatory, supersedes R1 ambiguity): pre-schema reservation cannot contain databaseInstanceId; actual v18 marker generation and native readback precede immutable final target and final root receipt; no serve before verified commit + matching derived locator, regardless of whether locator separately persisted. Activation admission, transaction in-flight/unknown and effective irreversible cancel share actual serialization; cancel request is not effective fence. Positive no-commit/no-pending read only after effective fence that continuously excludes any same-generation activation through owned deletion/tombstone. Unknown cleanup preserves fence; canceled generation never retry/reopen. Commit-first rejects cancel; cancel-first blocks stale commit; unresolved activation keeps both resources. Add properties FinalRootRequiresObservedNativeId, CancelExcludesActivation, NoCleanupWithoutEffectiveFence, NoCanceledGenerationReopen, ServeRequiresMatchingLocator. Witness pre-schema root allocation, schema crash/readback, commit-first/cancel-first, cancel pending while unknown, cleanup unknown with permanent tombstone, derived locator rebuilt after commit. Mutants: fabricated/preassigned databaseInstanceId, final root published before actual marker, mismatched derived locator serving, absence read -> concurrent activation -> delete, cancel accepted while activation unknown, fence cleared on cleanup unknown, stale activation after cancel. Provider actual capability unproved = BLOCKED/no deletion; O2 neutral SQL experiment is background not qualification. TLA and actual AC remain NOT_RUN.
