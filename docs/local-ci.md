# 本地 CI 入口

状态：已确认，2026-12-02；macOS 验收改以本地 `ci:local` 为执行位置，云端不再运行 macOS runner。

## 目的

`scripts/ci/local-ci.mjs` 是 macOS 验收的执行入口，也是云端 Linux 矩阵之前的本地预检：默认 preflight 集中跑 typecheck、Web 构建、原生维护工具构建、Python 纯控制、macOS 原生维护定向回归；`--full` / `--shard=i/8` 才跑 8 分片全量。它不修改测试门槛；所有省略均在摘要中记为 SKIP 并说明原因，只改变执行位置与并发方式。macOS 侧的完整验收证据由本地产生，`ci:local` 的红/绿按本机真实结果判定，不再等待云端 macos-26 分片。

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
- `--skip-local-limited`：显式跳过 `tests/maintenance-sqlite.test.ts` 中仅两项已知本机 libproc 受限用例；同文件其余四项仍执行，跳过项记为 SKIP。这两项只在本机受限，需在具备完整进程审计的 macOS 宿主补跑；云端已无 macOS 分片兜底。

结果摘要写入 `.agent-output/local-ci/summary.json`，包含每步命令、退出码、耗时、候选 commit/tree（`candidate`）、平台/架构与 macOS 版本（`host`）、Node 版本、影响覆盖范围的选项与各 SKIP 原因；每个 shard 步骤另带 `detail.partition` 绑定分片。

## 边界

- macOS 验收以本机为准：候选 commit/tree、本机架构与 macOS 版本已写入 `ci:local` 摘要的 `candidate`/`host` 字段，不同宿主之间不能互相替代；本机 libproc 等能力受限时按 `--skip-local-limited` 的 SKIP 口径处理，不伪造为通过。
- Linux 16 分片依赖 Ubuntu 24.04、Node 24.22.3、PostgreSQL 16.16 镜像、16.15 私有工具和非 root 隔离，云端矩阵仍执行；当前脚本只复现其纯控制部分，Linux 专属原生用例需用 Docker 定向或云端分片。
- Chromium job 依赖同次运行的 artifact ID 绑定和固定容器，云端 matrix 执行；本地 UI 脚本只能用于排查。
- 工具不自动改 workflow、不上传产物、不合并 PR，也不把本地结果写成云端 PASS。

## 云端矩阵范围

`.github/workflows/database-ci.yml` 已移除 `macos-partitions` 与 `macos-tests` 两个 job：云端不再运行 macOS runner。PR 与 main 推送默认只跑 `smoke`（typecheck、构建、本地入口通用控制）；完整 16 个 Linux 分片与 Chromium 矩阵仅在 `workflow_dispatch` 勾选 `full_matrix`，或 PR 打 `ci-full` 标签时运行。macOS 侧验收由本地 `ci:local` 承担，Linux/Chromium 的最终全矩阵证据按需从云端取得，并绑定准确 checkout/tree 与 artifact；仓库分支保护若仍要求已移除的 macOS 检查名，需由仓库管理员调整，否则合并会一直等待。

本地入口与云端矩阵不是等价替代：macOS 以本地为准，Linux/Chromium 以云端按需矩阵为准；两者证据分别记录，不互相冒充。
