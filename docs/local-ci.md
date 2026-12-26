# 本地 CI 入口

状态：PostgreSQL-only 切换中。历史混合测试入口已退役（RETIRED/NOT_RUN），保留原测试文件、发现／权重／分区定义及既有证据。普通本地入口不执行 SQLite，不以缩减后的检查替代全量 PASS。GitHub Actions 仍只允许显式按需入口，不因 PR 或 push 触发。

## 显式本地检查

```bash
npm run ci:local -- --type-build
```

该入口只调用已安装锁定依赖下的 TypeScript 服务端、Vue 类型检查和 Web 构建三个固定 CLI，不安装依赖、不执行 npm 生命周期钩子、不构建原生组件、不选择测试文件或打开数据库。失败即停止；摘要写入 `.agent-output/local-ci/summary.json`，包含实际步骤、退出码、候选 commit/tree、平台和 Node 版本，范围为 BUILD_ONLY，PostgreSQL 与历史测试均为 NOT_RUN。无参数、旧 `--focus` / `--full` / `--shard` / `--darwin-host-preflight` 等选项及额外参数一律拒绝；不允许环境 Node 执行覆盖。

固定 PostgreSQL identity 专项仅支持 Linux（依赖 Linux 进程组超时控制）。Mac 须在独立 Linux Docker 测试环境内运行，不可在原生 macOS 直接调用：

```bash
# 先准备仅本次测试拥有的 PostgreSQL 实例及 DB boardroom_identity，
# AGENT_STUDIO_PG_TEST_URL 必须为专用 loopback、非 5432 端口、无应用 DSN 或 ambient PG 配置。
node scripts/ci/run-identity-pg-batch.mjs
```

此入口固定 15 个文件／57 个断言，实际拦截器、专属 PostgreSQL、零跳过与收尾仍为验收条件；没有真实测试环境时不运行，不把静态检查视为 PASS。C1 与维护、Chromium 的其他专项沿用各自明确准入与环境约束，不通过任意文件参数绕过特定门禁。

## 已退役入口

`npm test`、macOS 八分片、Linux 全量及 16 分片、`ci:local:full`、`ci:local:shard`、`ci:local:linux` 和相关直接 runner 都明确非零退出，输出 RETIRED/NOT_RUN，不调度测试、不启动 Docker 或原生构建。旧命令及实现可从退役前版本 `d2d1760582acd683702b63a4704bc8cae151d2d2` 回读。发现计划、权重、原始测试及历史日志不删除；不能用它们替代当前 PostgreSQL 资格。此前 macOS 原生与分片结果只说明对应历史候选、实际宿主和范围。

## GitHub Actions 手动验收

在 Actions 中选择「数据库与 SDK 集成验证」，仅仓库所有者在 `main` 手动显式选一个已登记模式。`full_matrix` 与 `macos_native` 必须保持 false；旧 [CI 控制 Issue #390](https://github.com/gbcdby/boardroom/issues/390) 的真实所有者完成关闭只返回退役拒绝，不再分配测试作业；仅固定控制 Issue [#519](https://github.com/gbcdby/boardroom/issues/519)（C1）、[#520](https://github.com/gbcdby/boardroom/issues/520)（Memory）、[#521](https://github.com/gbcdby/boardroom/issues/521)（Chromium）、[#529](https://github.com/gbcdby/boardroom/issues/529)（Transaction）、[#532](https://github.com/gbcdby/boardroom/issues/532)（Decision）、[#538](https://github.com/gbcdby/boardroom/issues/538)（Memory Reader；仅固定 Issue，不支持手动 dispatch）由真实所有者以 completed 首次关闭事件选择对应专项；正文、标签和评论不作为输入。其他 Issue 事件不分配本工作流 runner。无模式、冲突或未经授权的输入均失败，不修改分支保护，不执行 PR、推送或周期触发。

| 明确专项 | 覆盖 |
| --- | --- |
| `postgres_web_only` | 已登记 PostgreSQL Chromium、专属依赖产物绑定和清理。 |
| `postgres_regressions` | `postgres_regression_preset=c1-private`（默认）：C1 三个独立固定 PostgreSQL 专项（PARTIAL_PG）；`memory-data`：固定四个文件 38 项；`transaction-data`：固定提交回调 5、读取快照 3、工作事件 3 项，合计 11 项；`decision-data`：固定数据库存储、清除及仓储各 1 项，合计 3 项。三个数据专项各使用独占 PG16.16 专用环回服务和实际非特权 UID，严格无引擎依赖、原生/子进程拦截、零跳过和清理证据；仅报告各自实际结果。 |
| `memory-reader-data`（仅 #538） | 固定 Memory Reader 4、Runtime 1、stdio 1 项，合计 6 项；同样使用独占 PG16.16 专用环回服务、非特权 UID、无引擎依赖、零跳过和清理证据。不属于手动 `postgres_regressions` 可选 preset。 |
| `browser_preview` | 已批准的候选注册预览，精确候选／产物绑定。 |
| `candidate_mode` | 固定候选 PostgreSQL preset，精确 PR/base/head/tree 及差异范围。 |
| `mb1_isolation` | 专属外部隔离合成控制，不启动数据库或 guest。 |

历史专项证据：[Decision 3/3](https://github.com/gbcdby/boardroom/actions/runs/51629408852)、[Memory Reader 6/6](https://github.com/gbcdby/boardroom/actions/runs/51664594925) 均仅限各自当时的精确主线与范围，不构成当前候选或全量 CI 的通过证明。

每次只报告实际所选范围。没有执行的历史混合全量、macOS 原生混合预检与尚未完成严格 PostgreSQL 资格的工作均为 NOT_RUN，不得声称 474 文件全部通过。

SDK 任务、记忆、安装的 JSON 回执（在各自已批准环境执行时）必须与同一命令 stderr 的 SDK fixture run: 标记核对 runId、退出 0 及 PASS 状态；缺失、失败、错配或仍 RUNNING 都不算通过。真实 Claude/Codex 双宿主、认证与 ACP 端到端仍是独立验收。工具不自动改 workflow、不上传产物、不合并 PR，不把本地结果写成云端 PASS。

### 已结束的一次性 macOS 验收

2026-12-17 的 [#152 一次性进程审计](https://github.com/gbcdby/boardroom/actions/runs/50057150279) 已结束，临时 workflow 不再保留。实际候选 `3fb190c70f00c355b04e4a065ca756a1557601ca` / tree `30c2bb607028f53dc6e5decbc6939cbebe280725`，macOS 26.7.3 arm64。未知进程占用阻断和重复原生读取者归属两项均通过，0 失败、0 跳过。原始日志和 [产物](https://github.com/gbcdby/boardroom/actions/runs/50057150279/artifacts/17119545741) 保持原样，产物 SHA-256 为 `38dd026fbc731b0ce0030ec90a913b81448496b6958563937663dbc31c3c6287`，按原保留设置于北京时间 2026-12-24 21:02 过期。该结果不替代其他候选或 macOS 全量分片；后续历史混合 `macos_native` 已退役，此结果仅作历史证据。
