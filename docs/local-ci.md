# 本地 CI 入口

状态：本地入口保留；GitHub Actions 仅按需手动运行，不因 PR 或 push 触发。

## 目的

`scripts/ci/local-ci.mjs` 是本地验收入口：默认 preflight 集中跑 typecheck、Web 构建、原生维护工具构建、Python 纯控制、macOS 原生维护定向回归；`--full` / `--shard=i/8` 才跑 8 分片全量，`--focus` 跑指定测试。所有省略均在摘要中记为 SKIP 并说明原因，只改变执行位置与并发方式。`ci:local` 的红/绿按实际宿主执行结果判定；本机与 GitHub runner 的结果分别记录。

## 用法

```bash
npm run ci:local                       # 默认 preflight
npm run ci:local -- --focus=tests/foo.test.ts,tests/bar.test.ts
npm run ci:local -- --shard=3/8
npm run ci:local:full -- --jobs=4
npm run ci:local -- --no-web --no-native
npm run ci:local:linux -- tests/maintenance-source-file-native.test.ts --test-name-pattern=P3_TEST_MB_LIMIT
```

`ci:local:linux` 在只读挂载当前仓库的 `node:24.22.3-bookworm` 容器内复制源码、按锁文件安装依赖、构建 Linux `--source-files` 桥接后运行指定 Node 测试参数；不会改动宿主机 `node_modules` 或 `build/`。

- `preflight`：typecheck、Web 构建、原生维护工具构建、Python 纯控制、分区合同，以及 macOS 上的原生维护定向回归。
- `--focus`：只跑指定测试文件。
- `--shard=i/8`：跑一个 macOS 全量分片。
- `--full`：本地并行跑 8 个 macOS 分片，日志写入 `.agent-output/local-ci/`。
- `--jobs=N`：本地并行度，默认 4。
- `--no-web` / `--no-native`：跳过 Web 构建或原生维护工具构建，仅用于定位环境问题；被省略的步骤及其 macOS 原生回归会逐项记为 SKIP，摘要顶层同时记录选项，不能作为完整结果。
- `--skip-local-limited`：显式跳过 `tests/maintenance-sqlite.test.ts` 中仅两项已知本机 libproc 受限用例；同文件其余四项仍执行，跳过项记为 SKIP。这两项只在本机受限，需在具备完整进程审计的 macOS 宿主补跑；可在真实 Mac 或可运行相同用例的 macOS runner 补证。

结果摘要写入 `.agent-output/local-ci/summary.json`，包含每步命令、退出码、耗时、候选 commit/tree（`candidate`）、平台/架构与 macOS 版本（`host`）、Node 版本、影响覆盖范围的选项与各 SKIP 原因；每个 shard 步骤另带 `detail.partition` 绑定分片。

## 边界

- 验收以本机为准：候选 commit/tree、本机架构与 macOS 版本已写入 `ci:local` 摘要的 `candidate`/`host` 字段，不同宿主之间不能互相替代；本机 libproc 等能力受限时按 `--skip-local-limited` 的 SKIP 口径处理，不伪造为通过。
- Linux 专属原生用例与完整分片可在具备 Ubuntu 24.04、Node 24.22.3、PostgreSQL 16.16 镜像与 16.15 私有工具的环境用 `ci:local:linux` 容器定向执行；当前 `ci:local` 只复现其纯控制部分，不在 macOS 本机冒充 Linux 原生验收。
- Chromium/UI 用例可用本地 UI 脚本排查，但依赖同次运行的 artifact ID 绑定与固定容器；不满足这些条件的本地 UI 结果只作定向证据。
- 工具不自动改 workflow、不上传产物、不合并 PR，也不把本地结果写成任何云端 PASS。

## GitHub Actions 手动验收

在 Actions 中选择「数据库与 SDK 集成验证」，用 `main` 手动运行。仓库所有者也可以将 [CI 控制 Issue #390](https://github.com/gbcdby/boardroom/issues/390) 标为「完成」关闭，执行 `main` 的完整 Linux 验收（不额外启动 macOS）；评论、编辑、其他 Issue 或其他操作者不分配 runner。再次请求前先确认没有在途运行，再重新打开并关闭一次。不修改分支保护，不设 PR、推送或周期触发，不使用账户凭据或付费模型。

| 选择 | 覆盖 |
| --- | --- |
| 基础检查（常规主线） | 类型、Web 构建、本地预检的 Linux 可运行部分，以及固定 Node Docker 镜像中的一项原生回归；Docker 成功启动不代表测试成功，必须有一项实际通过、零失败、零跳过。 |
| `full_matrix`（默认开启） | Linux 16 分片（最多 8 个并行）；固定 PostgreSQL 16.16 服务、独立私有 16.15 工具与恢复检查；SQLite/PG 下的 SDK、任务、记忆、安装与重启；真实 Chromium 的 UI、交互与负载，浏览器取同一次运行的确切依赖产物。 |
| `postgres_web_only`（默认关闭） | 仅所有者在 `main` 手动勾选，同时关闭 `full_matrix`、`macos_native`、`browser_preview`、`candidate_mode`，不填写候选标识。只跑准入门及现有依赖准备、PostgreSQL Chromium 验收（含清理和确切产物绑定），不跑基础 smoke/Docker、混合数据库分片或 macOS。冲突拒绝，不代表其余矩阵通过；该入口使用独立主线并发组。 |
| `macos_native`（按需勾选） | macOS 原生构建和本地 preflight（含进程审计）；不是本机八分片全量验收。 |

SDK 任务、记忆、安装的 JSON 回执必须和同一命令 stderr 的 `SDK fixture run:` 标记核对 `runId`，并确认命令退出 0、回执状态为 `PASS`。没有本轮标记、回执发布失败、标记不匹配或仍为 `RUNNING` 都不算通过；不得使用上次的 JSON 回执补证。

没有执行的选项不算通过。macOS 八分片依旧用本机 `ci:local:full`。真实 Claude/Codex 双宿主、认证和 ACP 端到端仍是独立验收；模拟或无凭据 CI 不替代。按同一候选、运行 ID、宿主和产物核对结果；取消、超时和跳过均不算通过。

全量 Linux 分片与独立数据库验收并行。分片只跑原全量测试并保留各自的真实数据库环境、版本检查、诊断证据及收尾；固定 SQLite/PostgreSQL 诊断、私有 PostgreSQL 重启、SDK／任务／记忆／安装与负载验收放在独立验收作业，每项按原数据库组合只跑一遍。数据库汇总要求 16 个分片和独立验收全部成功；Chromium 继续独立执行。

### 已结束的一次性 macOS 验收

2026-12-17 的 [#152 一次性进程审计](https://github.com/gbcdby/boardroom/actions/runs/50057150279) 已结束，临时 workflow 不再保留。实际候选 `3fb190c70f00c355b04e4a065ca756a1557601ca` / tree `30c2bb607028f53dc6e5decbc6939cbebe280725`，macOS 26.7.3 arm64。未知进程占用阻断和重复原生读取者归属两项均通过，0 失败、0 跳过。原始日志和 [产物](https://github.com/gbcdby/boardroom/actions/runs/50057150279/artifacts/17119545741) 保持原样，产物 SHA-256 为 `38dd026fbc731b0ce0030ec90a913b81448496b6958563937663dbc31c3c6287`，按原保留设置于北京时间 2026-12-24 21:02 过期。该结果不替代其他候选或 macOS 全量分片；以后原生预检使用上面的 `macos_native`。
