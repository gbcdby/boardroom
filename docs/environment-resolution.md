# 环境解析与旧数据来源预检

本文件说明当前兼容阶段的实际行为。普通 HTTP 与 MCP stdio 通过 [`loadConfig`](../src/server/config.ts) 和 `resolveStartupEnvironment` 仅启动 PostgreSQL；已有管理与可信装配的 [`resolveBoardroomEnvironment`](../src/server/environment.ts) 保持旧来源的描述和预检语义，不构成打开旧数据库的许可，也不据此迁移旧数据。两者共用文件、路径及来源清单规则。

当前阶段仍使用 v1 数据库及数据库内记忆正文。没有新增业务 schema、移动数据或启用 v2 存储；`~/.boardroom` 下的新目录多数是规划位置。相关需求与后续迁移合同见 [S4 #128](https://github.com/gbcdby/boardroom/issues/128)，本阶段实施范围见 [#132](https://github.com/gbcdby/boardroom/issues/132)。

## 配置和路径选择

1. 内部调用方可以提供完整 `AppConfig`。它是可信装配参数，不接受 HTTP/MCP 任意路径输入；不会重新加载配置文件或环境变量。旧的手工配置对象、测试的 `port: 0` 继续可用。
2. `BOARDROOM_HOME` 必须是绝对路径；未设置时采用系统用户目录下的 `.boardroom`。解析器不会改写 `HOME`。
3. 配置文件依次为显式 `AGENT_STUDIO_CONFIG`、`<homeRoot>/config.json`、旧 `<cwd>/config.json`。显式文件缺失、不可读或 JSON 无效均报错，不退回另一份配置。显式选择后不再加载当前 cwd 的另一份默认配置。
4. 环境变量覆盖对应文件字段。显式空字段同样进入字段校验，不能借空值悄悄回到另一个源。普通 HTTP/stdio 启动缺省选 PostgreSQL，显式其他驱动或空连接串在打开数据库前拒绝；旧库存在时不把隐式默认变更当作迁移。不自动打开 SQLite 或另建替代源。旧源只读识别仍按照其历史配置语义检查。心跳、防环、记忆限额仍由共同配置解析处理。
5. v1 文件的相对 `dataDir` 和旧环境变量中的相对 `AGENT_STUDIO_DATA_DIR` 仍以本次原启动 cwd 为基准。v2 文件里的相对资源路径以配置文件目录为基准。最终 descriptor 固定规范绝对路径。

因此，需要从不同 cwd 指向同一个本地管理目录或识别旧来源时，请把配置里的 `dataDir` 或 `AGENT_STUDIO_DATA_DIR` 固定为绝对路径。显式 v1 配置文件的位置本身不会改变旧相对路径的含义。普通启动示例须使用已核对的私有 PostgreSQL 配置文件，内含明确 `dbDriver: "postgres"` 和非空 `pgConnectionString`，不提交实际凭据：

```sh
AGENT_STUDIO_CONFIG=/absolute/path/postgres-config.json node src/server/index.ts
AGENT_STUDIO_CONFIG=/absolute/path/postgres-config.json node src/server/mcp/stdio.ts
```

合法 fresh v1 可以沿用原 `<cwd>/data` 的本地管理目录，业务连接仍必须是已核对的 PostgreSQL；不会新建 SQLite。配置错误、歧义、恢复状态或未激活 v2 都会在连接、迁移、建目录前被拒绝。stdio 诊断只写 stderr，stdout 留给 MCP 协议；HTTP 进程的配置拒绝也输出稳定错误码和恢复动作。

## 解析结果与消费者

`ResolvedBoardroomEnvironment` 包含 `layoutVersion`、`homeRoot`、`configFile`、`stateRoot`、`skillsRoot`、`memoryRoot`、`runtimeRoot`、`workspacesRoot`、`artifactsRoot`、`storageId`、`databaseDescriptor`、`startupState`、`paths`、`protectedPaths`、`diagnostics`、`inventory` 和有效 `config`。

| 字段或范围 | 当前含义 |
| --- | --- |
| `config.dataDir` | 已选择的 v1 管理数据目录；保持兼容，不从新根推导替代空库 |
| 历史 SQLite `databaseDescriptor.sqlitePath` | 来源预检中的实际规范数据库文件，可以与管理目录分开，也可具有非默认文件名；描述不授予连接资格 |
| 历史 SQLite `sourcePath`、`identity` | 原入口和设备/inode 身份；用于核实所描述的原文件及链接没有换源 |
| PG descriptor | 仅供可信连接装配及 IPC 持有连接串；不能把完整 environment/config 写入日志或接口响应 |
| `stateRoot`、`skillsRoot`、`memoryRoot`、`artifactsRoot` | v1 下是新布局的 `planned` 目标，未获准作为新的业务可写存储 |
| `runtimeRoot` | v1 继续为实际 `dataDir/managed`，标记 `legacy` |
| `workspacesRoot` | `planned`，与受保护范围分开；路径存在或解析成功不构成项目 RW 授权 |
| `storageId` | 配置声明的实例 ID，可能为 null；单凭此字段不代表新存储已激活 |
| `writable` | 路径和来源预检是否允许沿用选中的 v1 源；不是数据库运行许可，普通启动还需通过 PostgreSQL 门和实际目录权限检查 |

`loadConfig` 会调用 `resolveStartupEnvironment`、`assertEnvironmentWritable`，再将同一 environment 附到配置。`startServer` 对手工 `AppConfig` 也做相同解析和门禁；缓存的 descriptor、连接串或路径不一致会拒绝使用。普通服务实际装配 PostgreSQL 驱动。历史 SQLite descriptor 与身份检查函数仍保留原路径、真实位置、设备/inode 及硬链接核对规则；移动、替换、符号链接改向或不可访问会返回 `storage_source_changed`，解析后新增硬链接同样拒绝。旧驱动曾对已有文件使用 `fileMustExist`，不会创建替代空库；这些仅是保留的历史防换源证据，不表示当前旧引擎可连接。

历史 SQLite 权限检查针对数据库的真实父目录（原 WAL 辅助文件所在处），管理目录有写权限不能代替真实父目录权限，也不能证明原数据库可恢复。当前文件元数据预检不创建 WAL/SHM。路径规范化不会创建缺失目录，也不会把悬挂链接当成 fresh 目录。

普通服务连接成功后，`databaseForConnectedReader` 将相同 PostgreSQL 来源交给只读记忆 helper；历史文件身份分支仍保留，但不属于当前普通运行入口。helper 通过可信 IPC 接收来源，不读取配置、不从子进程 cwd 猜数据库。现有查询限额、超时、熔断、只读连接及 membershipRevision 守卫继续生效。

日志使用 `describeDatabase` 的显式白名单。SQLite 公开规范位置和文件身份；PG 只公开数据库种类、配置指纹及 `configuration_only`。指纹表示同一配置，不能证明连接成功、两个 DSN 指向同一物理数据库，或数据库格式已经激活。

## 来源发现与启动状态

`inspectLegacyStorage` 只检查所选源、当前或明确传入的旧启动目录，以及已解析的新目标位置。不递归扫描机器，不按修改时间选择，不打开 SQLite 驱动，不连接 PostgreSQL。SQLite 证据来自普通文件、16 字节格式头、大小、设备/inode、硬链接数和 WAL 是否存在；它不读取业务行或验证全库完整性。

| 状态 | 当前行为 |
| --- | --- |
| `fresh` | 没有已知已有源或新格式恢复证据；普通初始化仍仅使用明确 PostgreSQL 实例与 v1 管理目录 |
| `legacy_found`，当前源已命中 | 描述该确切来源；若为旧 SQLite 文件，只作来源与恢复预检，不授权打开或启动。显式配置或数据目录不等于数据迁移 |
| `legacy_found`，仅别处发现 | 当前源为空而另一个已知旧目录有库；拒绝新建替代空库，返回 `legacy_migration_required`。先明确原来源与备份，不能用默认驱动改变冒充迁移 |
| `ambiguous` | 多个未明确选择的旧源，或新旧不同源混存；拒绝写入，不合并、不按时间猜选 |
| `recovery_required` | 未完成/无法解析的 journal、悬挂迁移目录、格式证据缺失、storageId 不一致、维护标记、无效 SQLite 头或多硬链接数据库；返回相应恢复动作 |
| `active` | 保留给未来可核验的新格式激活状态。本实现没有 v2 数据库激活验证能力，因此不会返回此状态 |

只有规范路径和设备/inode 均相同的 SQLite 别名才会去重；普通符号链接因此沿用真实文件对应的 WAL。主数据库的硬链接数大于 1 时返回 `storage_source_ambiguous` 并要求恢复，即使只发现其中一个名字，也不能继续选择或连接。硬链接共享 inode，但不同文件名可能对应不同 WAL，不能由 inode 相同推断它们包含相同的已提交内容。操作方需停止相关连接，核对原数据库及其 WAL 的一致快照，恢复到唯一文件入口；预检不会删除硬链接或辅助文件。

只有真正不存在的迁移记录目录可以忽略。`state/migrations` 目录项存在但链接目标缺失时返回 `migration_incomplete`；目录不可读等访问错误同样阻断启动，不会新建目录或将其当成 fresh。显式旧目录刚好名为 `state` 不会因此被升级为 v2。反过来，显式选择旧源不能绕过新目标的维护、journal、storageId 或新旧混存问题。

`layoutVersion: 2`、配置和 `storage.json` 中相同的 storageId、`active: true` 或 journal 的 `completed` 文字都不是数据库激活证据。只有配置 storageId 却没有格式声明，或只有完成 journal 却缺少元数据，同样要求恢复。本阶段不创建新格式标记。

主要稳定错误为 `config_invalid`、`legacy_migration_required`、`storage_source_ambiguous`、`storage_root_mismatch`、`storage_maintenance`、`migration_incomplete` 和 `storage_source_changed`。`ConfigError` 提供 `code` 与 `recoveryAction`；错误不转发 JSON 原文、PG 连接串或底层可能包含凭据的异常。

stdio 对非配置类启动失败统一输出 `stdio_startup_failed` 和固定恢复指引，不转发驱动、迁移、传输或其他底层异常正文。该边界也覆盖非 Error 抛出值，不依赖连接串中特定凭据字段的名称或编码形式。

## 管理命令

只读来源预检输出可安全序列化的 inventory：

```sh
node scripts/inspect-storage.ts
node scripts/inspect-storage.ts --legacy-cwd /absolute/old/start-directory
node scripts/inspect-storage.ts --data-dir /absolute/old/data
```

`--legacy-cwd` 可重复。该命令不建立业务库、目录或 SQLite 辅助文件；其验收要求文件摘要和目录列表保持不变。对 PostgreSQL 只返回配置证据，不声称已核实业务记录。

历史宿主类型迁移入口 [`scripts/migrate-other-to-dsh.ts`](../scripts/migrate-other-to-dsh.ts) 已退役，**包括 dry-run**；所有参数均返回 `MIGRATION_RETIRED`，不解析或打开旧数据库。历史混合数据库迁移 [`scripts/migrate-data.ts`](../scripts/migrate-data.ts) 同样退役，包含 migrate、validate、rollback。PostgreSQL 专用迁移、校验和回滚尚未完成验收，保留原配置、旧主库及存在的 WAL/SHM 和独立一致备份，不自动迁移、切换或删除数据。

`inspect-storage` 是当前的文件及配置**元数据预检**，可识别旧来源而不打开 SQLite 或连接 PostgreSQL；它不等同历史 SQL dry-run，不读取业务行、验证全库完整性或生成迁移结果。历史 SQL dry-run 曾使用 `fileMustExist`、`readonly` 和 `query_only` 读取已提交 WAL，不改业务数据或主库，但正常 WAL/SHM 协调可能建立或更新辅助文件，不保证目录物理零写入，也不删除这些文件。上述行为及边界仅作历史证据，不再是当前可执行入口。

### 只读迁移计划预览

`inspect-storage` 只检查已知来源文件，不连接数据库。需要读取既有库的实际 schema、表计数和写者阻塞项时，可使用本地 `plan` 命令。先从清单取得所选来源的 `selectedSourceId`，再明确给出计划绑定的控制根和目标根。当前 `storage-maintenance.ts` 的 plan/persist-plan **仅接受已存在且明确配置的 PostgreSQL 来源**；旧 SQLite 来源只保留上述元数据预检，不提供 SQL 计划或保存入口。示例的私有配置文件需包含明确 PostgreSQL 驱动及该既有来源的连接串：

```sh
AGENT_STUDIO_CONFIG=/absolute/path/postgres-config.json node scripts/inspect-storage.ts --data-dir /absolute/existing/data
AGENT_STUDIO_CONFIG=/absolute/path/postgres-config.json node scripts/storage-maintenance.ts plan \
  --data-dir /absolute/existing/data \
  --expected-source-id '<selectedSourceId>' \
  --control-root /absolute/existing/data/maintenance-control \
  --target-root /absolute/future-target
```

`--expected-source-id` 只核对唯一 resolver 已选的来源，不会按这个值切换数据库。配置文件与环境变量优先级保持不变；`--data-dir` 不会把 PostgreSQL 改成 SQLite。`--legacy-cwd` 可重复指定已知旧目录，其他参数不得重复；所有路径参数使用绝对路径。控制根和目标根复用唯一环境路径规则，解析已有前缀的真实路径并保留缺失尾段，不创建目录；规范化后仍检查来源身份、保护范围及路径重叠。歧义、缺失/替换源、未激活格式、坏 schema/guard 或保护路径冲突均拒绝。

stdout 只包含一个安全 JSON 预览：`formatVersion`、`command: "plan"`、`result: "preview"`、`observationMode: "logical_read_only"`、`persisted: false`、`executionAuthorized: false`，以及公开来源 ID/数据库类型、`observedAt`、字符串精度的 `tableCounts`、`requiredCapabilities` 和 `blockers`。不输出完整计划、配置/连接串、文件正文、内部来源身份或维护/快照回执。动态内部 blocker 引用只输出诊断指纹。退出码 0 仅表示预览完成，可能仍有阻塞项；空 blockers 也不证明已经取得执行能力。输入或读取失败使用受控 stderr 错误和退出码 1。

`plan` 保持逻辑只读：不登记 client、不改变业务或维护控制行，不调用普通 driver.connect/migrate，不持久化计划，也不创建控制根、目标库、journal 或备份。它不会隐式保存或执行维护。当前命令只连接明确配置的既有 PG16 源做逻辑只读观察，旧 SQLite 不被打开；该观察区别于不连接数据库的元数据预检。无需 verification DB 或 pg_dump/pg_restore/psql，缺权限/连接失败不提权或回落其他源。返回前等待本次 adapter 关闭。

计划预览没有捕获 Fs，没有取得 provider 资格、停写或一致快照，也不会开放维护执行。其普通读取不能作为冷打开资格的预热或通过依据；Fs 准入、恢复和取消仍遵守各自已有门槛。

### 显式保存计划并回读

需要保留本次计划时，使用同一组参数显式调用 `persist-plan`：

```sh
AGENT_STUDIO_CONFIG=/absolute/path/postgres-config.json node scripts/storage-maintenance.ts persist-plan \
  --data-dir /absolute/existing/data \
  --expected-source-id '<selectedSourceId>' \
  --control-root /absolute/existing/data/maintenance-control \
  --target-root /absolute/future-target
```

这会生成新的计划，复核来源、配置、schema 和路径绑定后，只在选定的私有控制根保存不可变计划，再按摘要和来源回读核对。它不接收先前预览的 JSON；保存可能仍包含写者等阻塞项。控制根与 `plans` 目录权限为 `0700`，标记和计划文件为 `0600`。源业务、guard/client/admission、目标库与 journal 不被推进，也不授予维护执行或 Fs provider 资格。

成功时只输出 `formatVersion: 1`、`command: "persist-plan"`、`result: "persisted"`、`persisted: true`、`executionAuthorized: false`、公开 `source` ID/数据库类型、`migrationId`、`planDigest` 和 `planRef`。`planRef` 仅含相对 `ref`、`sha256` 与字符串字节数 `bytes`，不输出绝对控制路径、连接输入或完整计划。回读和 adapter 关闭都完成后才输出成功；退出码 0 不代表执行、停写或快照已经获准。

保存或回读失败返回退出码 1，stdout 不输出成功结果。控制根中可能已保留计划产物，命令不会声称已经回滚；应保留现场并核对来源、控制根与计划摘要。实际 PostgreSQL 的 inspect/execute/resume/cancel 使用单独的固定参数、执行与资格门；参见[存储维护命令](storage-maintenance.md)，计划保存成功不授予执行权限。

历史数据迁移 CLI 已退役，统一启动配置、来源预检或维护计划都不能取代尚待验收的 PostgreSQL 专用数据迁移/回滚。保留原数据，不根据预检结果自动切换到其他来源。

## 边界与检查入口

受保护范围包括规划中的 state/skills/memory、配置、控制源码、实际旧数据及 runtime 管理目录。不能把整个 homeRoot 直接作为模型可写根；workspaces 和未来实例私有 session 还需各自的授权及实际隔离验证。这里的真实路径和权限预检不是固定 FD、别名防护、宿主 RW 隔离或资源租约证据。

历史回归源码与证据保留于 [`environment.test.ts`](../tests/environment.test.ts)、[`environment-entrypoints.test.ts`](../tests/environment-entrypoints.test.ts) 和 [`environment-management.test.ts`](../tests/environment-management.test.ts)。它们记录来源不变、配置优先级、v1/v2 相对路径、恢复状态、脱敏、SQLite 换源拒绝、真实入口失败和跨 cwd 项目/记忆一致性等原覆盖，包含旧引擎实际操作，**不属于当前 PostgreSQL-only 策略下可整组运行的回归入口**。当前检查仅使用[本地 CI 入口](local-ci.md)列明、已独立核验执行资格的固定 PostgreSQL 专项或无数据库检查；未取得资格的项目不执行、不计作通过。POSIX 权限测试需要非 root 用户；真实 PostgreSQL、其他 OS 和最终集成结果按对应候选的实际 CI 记录，不从配置清单或历史 SQLite 结果推断。
