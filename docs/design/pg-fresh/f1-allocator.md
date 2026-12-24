# F1 独立新安装分配器（#510；受限开发候选）

实现范围：真实创建专属、尚未激活的 PostgreSQL 实例、专属数据库和 owned root，输出 FreshAllocationReservation/r1。F1 不执行 common schema migration，不生成/伪造 v18 databaseInstanceId 或最终 root receipt，不提交 S2 authority，不启动 Boardroom HTTP/stdio/MCP、Run 或任何宿主。F2/F3 及完整新安装验收仍须各自实际产物释放。本候选不能接管已有实例，普通 PostgreSQL DSN 与现有数据路径不变；不运行旧引擎。不因本片候选或 fixture 通过就宣告 F1 终点/生产资格。

## 限定环境与调用

唯一当前 provider 合同：docker-desktop-linux-arm64-pg16.16-f1-r1，macOS arm64 本地非 root owner，现有 Docker Desktop 27.3.1 本地 Unix socket/Linux ARM64，已缓存固定 PostgreSQL 16.16 及 Node helper image digest，拒绝远程/ambient DOCKER_*、其他架构/版本或缺镜像，不自动拉取/安装/改 host 设置。Docker daemon/本地 owner/宿主管理员是明确 TCB，不是多租户或敌对管理员隔离方案。其他环境 unsupported。

**仅在已明确批准的受控新安装开发环境使用**。命令本身会持久分配独立容器及卷；没有产品 delete/cancel/activate 接口，不能当成普通启动或用完即删。实际 provider/候选须完成独立审查及总控释放后供后继消费。

    python3 scripts/fresh_pg_allocator.py reserve --profile docker-desktop-linux-arm64-pg16.16-f1-r1 --request-id <new-request-id>

固定 owner ledger 为本地真实账户 home 下独立 .boardroom-fresh-allocator-r1（0700、文件 0600），不接收 DSN、路径、镜像、Docker endpoint 或数据目录参数。用真实 kernel lock/原子专属 lock 文件、file full fsync + directory fsync 持久写入 operation intent、确切 create reply、物理证据和结果；不能通过改 JSON 或给空库加标签变成 fresh。已有 exact request 只读核对相同 receipt/实际资源身份，不重复分配；异 intent 或任意不完整/UNKNOWN/资源不匹配 BLOCKED_NEW_INSTALL。已加载的 complete reservation 若 provider 身份/receipt 绑定/物理读回失败或受控异常，同样持久隔离并保留原 receipt；本地 CLI 初次 provider 构造/只读预检若先失败，则本次未读取任何 receipt、不重新开放，不能自动重新开放。保留未知记录与资源，不自行删除/reopen，禁止用新请求重试未知副作用。失败信息不反射原始 Docker/PG 错误或凭据。

PG/Node helper 分别声明固定独立容器、唯一受控 named volumes，network none、没有发布 host 端口、没有 host bind/Docker socket，明确最小 capability、只读容器镜像根。PG 以非 root postgres UID70，由明确命令原生 initdb/pg_ctl，private socket 0700、local peer authenticates exact in-container OS postgres role; host SCRAM 但禁用 TCP；没有 business login，helper 不持有 pathname socket（共享网络 namespace 不足以传递 Unix socket）。临时 bootstrap pwfile 在自有容器内 0600 生成并删除，不进入参数、日志、env 或 receipt。镜像 helper 只使用 Node fs/crypto，核对实际 NODE_OPTIONS 禁用 builtin 旧引擎，观察已加载模块列表没有旧引擎；不实际尝试导入旧引擎，不声称验证了任意 dynamic loader 或整个镜像包闭包。F2 若消费本候选，只能经受审同一确切 PG container ID 中原生 psql 单连接、同一 postgres UID 的私有控制 adapter；F1 未实现/验收 F2 migration runner。当前 helper 无 socket 路径；若后续需 pg.Client，须另冻 private owned socket mount/peer 或 credentials 合同并精确复审原分配/隔离，不能因共享网络 namespace 或普通 DSN 自动转接，不能开 host TCP。Root 与 data 卷独立，未激活的 allocation marker 用 O_EXCL 创建及 file/dir fsync/readback，比较实际 dev/ino/uid/gid/mode/字节 digest；这不是 S4 final root receipt 或跨重启/断电耐久资格。PG 事实独立 pg_controldata + actual pg_control_system、DB OID、owner、HBA/socket/login/物理目录等，namespace 仍 planned；v18 marker 不存在。Docker 标签只参与 exact reservation 核对，不单独证明物理归属。

## 专项复验

- 纯值/持久 ledger 控制（不启动 DB）：PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -p fresh_allocator_test.py
- 真实自有专属 PG 取证（**必须显式授权任务资源**）：PYTHONDONTWRITEBYTECODE=1 python3 tests/fresh_allocator_actual.py --run-owned
- 实际 runner 用独立临时 ledger 和独立 nonempty ordinary PG control，不在用户普通 PG 上测试。验收记录包括两并发同请求/重试 exact receipt，既有 matching-label volume 拒绝、真实 create reply loss 保持 UNKNOWN 且不再 allocate（独立测试 witness 知道确切响应，产品不知道）、root marker 扰动拒绝、普通 control 的独立 existing nonempty PG sentinel 不变（不是普通 app startup parity；后者由 F5）、原生 peer/foreign uid refusal/no TCP。测试清理只核验已知 never-admitted 的任务自有 container/volume，记录 exact absence；未知 ownership 保留，不能套用为产品取消/清理路径。F3 的真实 irreversible effective cancel fence 仍未证明。本测试不加入混合历史流水线，不创建一次性 hosted Actions。

已知实现坑：Docker 27.3.1 inspect CapAdd 返回没有 CAP_ 前缀的具体 capability 名称；R1 因表示不匹配而未通过 isolation guard（没有启动候选 PG，原证据保留）；独立 unstarted diagnostic 确认 CHOWN/DAC_OVERRIDE/FOWNER 精确值，限定该 daemon 版本校验，不扩大 capabilities。卷 create 返回名字不是独立 ID；实际 create intent/absence/reply + daemon inspection + marker/mount proof 必须连续成立，任何缺口保留资源。
