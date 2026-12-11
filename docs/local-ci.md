# 本地 CI 入口

状态：已确认，2026-12-12；云端 CI 已移除，所有验收改为本地执行（见 [agent-workflow.md](agent-workflow.md)）。

## 目的

`scripts/ci/local-ci.mjs` 是唯一的验收执行入口：默认 preflight 集中跑 typecheck、Web 构建、原生维护工具构建、Python 纯控制、macOS 原生维护定向回归；`--full` / `--shard=i/8` 才跑 8 分片全量，`--focus` 跑指定测试。所有省略均在摘要中记为 SKIP 并说明原因，只改变执行位置与并发方式。验收证据由本地产生，`ci:local` 的红/绿按本机真实结果判定；不同宿主之间不能互相替代。仓库不再运行任何 GitHub Actions 验证 workflow。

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
- `--skip-local-limited`：显式跳过 `tests/maintenance-sqlite.test.ts` 中仅两项已知本机 libproc 受限用例；同文件其余四项仍执行，跳过项记为 SKIP。这两项只在本机受限，需在具备完整进程审计的 macOS 宿主补跑，没有云端兜底。

结果摘要写入 `.agent-output/local-ci/summary.json`，包含每步命令、退出码、耗时、候选 commit/tree（`candidate`）、平台/架构与 macOS 版本（`host`）、Node 版本、影响覆盖范围的选项与各 SKIP 原因；每个 shard 步骤另带 `detail.partition` 绑定分片。

## 边界

- 验收以本机为准：候选 commit/tree、本机架构与 macOS 版本已写入 `ci:local` 摘要的 `candidate`/`host` 字段，不同宿主之间不能互相替代；本机 libproc 等能力受限时按 `--skip-local-limited` 的 SKIP 口径处理，不伪造为通过。
- Linux 专属原生用例与完整分片可在具备 Ubuntu 24.04、Node 24.22.3、PostgreSQL 16.16 镜像与 16.15 私有工具的环境用 `ci:local:linux` 容器定向执行；当前 `ci:local` 只复现其纯控制部分，不在 macOS 本机冒充 Linux 原生验收。
- Chromium/UI 用例可用本地 UI 脚本排查，但依赖同次运行的 artifact ID 绑定与固定容器；没有云端 matrix，本地 UI 结果只作定向证据。
- 工具不自动改 workflow、不上传产物、不合并 PR，也不把本地结果写成任何云端 PASS。

## 验收范围

仓库已移除全部 GitHub Actions 验证 workflow，PR 与推送不再触发云端 CI。验收门槛统一为本地 `ci:local`：默认 preflight 覆盖类型、构建与可本机执行的控制与定向回归，`--full` 或 `--shard=i/8` 覆盖本机完整分片；Linux 专属原生与 Chromium 用例按上一节在具备对应环境时定向执行。证据绑定准确候选 commit/tree、`host`/`candidate` 与 SKIP 口径，分别记录、不互相冒充。仓库分支保护不应再要求任何已移除的云端检查名；若仍有残留要求，需由仓库管理员调整。
