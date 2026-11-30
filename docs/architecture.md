# circle-agent 镜像设计

产品层面的整体架构和路线在 [circle-docs](../../circle-docs/architecture.md)。本文只讲这个镜像本身。

## 容器里有什么

```
tini (PID 1)
└─ entrypoint.sh            把镜像里的 circle profile 链接进 $DSH_HOME/profiles/circle
   └─ agent-host (node)     外连 CIRCLE_GATEWAY_URL（正式）· :8787 GET /healthz · WS /v1/dsh（调试，Bearer token）
      └─ dsh --profile circle    stdio 上的 JSON-RPC（dsh SDK 协议）
```

| 路径 | 内容 | 来源 |
|---|---|---|
| `/opt/circle/dsh-home/profiles/circle` | circle profile：`dsh-base` + `dsh-sdk-app` + `@circle/dsh-bundle` | 镜像构建时生成 |
| `/opt/circle/circle-profile.dump.yml` | 组合后的完整配置，排查问题用 | 镜像构建时生成 |
| `/opt/circle/host` | agent-host | 本 repo `host/` |
| `/data/dsh` | `DSH_HOME`：会话、storages（profile 是指向镜像的符号链接） | 数据卷 |
| `/data/agents` | `DSH_AGENTS_HOME`：用户级 skills、AGENTS.md | 数据卷 |
| `/data/home` | `HOME` | 数据卷 |
| `/workspace` | agent 的工作目录 | 数据卷 |

profile 放在镜像里而不是数据卷里，是为了让"镜像版本 = 运行的 profile 版本"：批量升级只需要换镜像，用户数据不动。

## agent-host 做什么

dsh 的 SDK 模式是"一个客户端通过 stdio 驱动一个运行时"。agent-host 把它变成网关可以远程连接、可以断线重连的服务：

- **连接方向**：设置了 `CIRCLE_GATEWAY_URL` 时外连（正式部署，见 [circle-docs/deployment.md](../../circle-docs/deployment.md)）：带 `Authorization: Bearer <agent 凭证>` 主动连网关；断线后按 1s 起、最长 60s 的指数退避加全随机抖动重连；被网关以 4000（被顶替）关闭时 5 分钟后再试，401 / 4001 时按最长间隔重试；每 30s ping 一次，收不到 pong 就断开重连。没有网关地址时是监听模式，网关（或 probe）连进来，只用于调试。
- **鉴权**：外连时出示 agent 凭证；监听时只接受带 `Authorization: Bearer <agent 凭证>` 的 WebSocket。凭证来自 `CIRCLE_AGENT_TOKEN` 或 `CIRCLE_AGENT_TOKEN_FILE`。
- **单连接**：同一时间只服务一个网关连接；新连接会顶掉旧连接（关闭码 4000）。
- **hello**：每条新连接的第一帧是 `circle/agent.hello { protocol: 2, host: { version }, features, runtime: { state, initialized, restarts } }`，`features` 是 `["settings", "credentials", "models"]`。
- **id 重映射**：网关的请求 id 换成内部 id，所以新连接可以随意复用 id；旧连接未完成的请求，结果会被丢弃。
- **initialize 缓存**：每个 dsh 进程只真正 `initialize` 一次；之后的连接用相同参数调用会直接拿到缓存结果，参数不同则返回 `-32002`。
- **提问与审批不丢**：dsh 发出的 `user-question/ask`、`approval/request` 在被回答之前一直保留，新连接上来会重发。
- **离线通知缓冲**：没有网关连接时，通知最多保留 5000 条，连上后补发；溢出时先发 `circle/backlog.dropped`。
- **崩溃重启**：dsh 退出后按 1s、2s、4s……（最长 30s）重启，并发 `circle/runtime.exited` / `circle/runtime.started`。重启后网关要重新 `initialize` 并 `session/resume`。
- **按需重启**：网关发 `circle/runtime.restart` 请求时，先走下面的优雅关闭，再立即重启（不退避），`exited` 里带 `requested: true`。dsh 的 SDK 协议没有取消方法，这是打断一个回合的唯一办法。
- **优雅关闭**：SIGTERM 时依次尝试协议 `shutdown`、关闭 stdin、SIGTERM、SIGKILL。
- **存附件**：`circle/attachment.save { id, name, data }`（data 是 base64）把用户发的文件写到 `<工作目录>/attachments/<id>/<文件名>`，权限 0444，返回 `{ path }`。文件名去掉目录和控制字符；同一个附件再存一次（断线重发）直接返回同一个路径。先写 `.part` 再改名，不会留下半个文件。只碰磁盘，dsh 重启期间也能用。dsh 的 SDK 协议只能内联图片，其他文件靠这个交给 agent。
- **模型设置**（[host/src/settings.ts](../host/src/settings.ts)，都只碰磁盘，dsh 重启期间也能用）：
  - `circle/settings.status` → `{ features, hash }`：`hash` 是容器里自定义端点的版本（还没收到过时为 `null`）。旧镜像不认识这个方法，会返回 `-32601`，网关据此知道它不支持设置。
  - `circle/settings.apply { hash, providers }` → `{ changed, restarting }`：`hash` 变了才写 `CIRCLE_SETTINGS_FILE`（先写 `.part` 再改名），写完如果 dsh 在跑就重启它（circle profile 在 dsh 启动时读这个文件）。
  - `circle/credentials.set { name, value }` / `circle/credentials.unset { name }` → `{ configured, source?, hint? }`：改 dsh 的凭证库 `$DSH_HOME/.credentials.yaml` 的 `refs`。一次只写一个、写临时文件再改名、权限 600、保留注释和别的插件写的 `records`、不折行。dsh 自己会重新加载，不用重启。`name` 必须像 `OPENAI_API_KEY`。日志只记名字，不记值。
  - `circle/credentials.status { names }` → `{ credentials: { NAME: { configured, source: "store" | "env", hint } } }`：`hint` 是末 4 位（key 至少 16 个字符时才给），永远不返回 key 本身。
  - `circle/models.list` → 镜像构建时导出的 `/opt/circle/models.json`。
  agent-host 不解释这些内容，只负责存到 dsh 读取的位置。

错误码：`-32001` 运行时不可用，`-32002` 已用不同参数初始化，`-32003` 附件或设置没存成，`-32602` 参数不对，`-32600` / `-32700` 帧格式错误。

## Circle bundle 改了什么

见 [bundle/cordis.patch.yml](../bundle/cordis.patch.yml)：关闭 `session-log-deepseek`（不上传会话日志）、关闭模型可调用的 `plugin_manager`、换成 Circle 的 persona，并让用户的会话跑在 dsh 的 **Auto** 权限预设下（见下一节）。
镜像另外设置 `DSH_TELEMETRY_DISABLED=1` 关闭 OTel 遥测。

## 权限模型（2026-11-19 决定）

容器是 agent 的外层沙箱，所以 dsh 里不再加一层严格的工具沙箱：用户会话固定用 dsh 的 Auto 预设（Full access + 每次工具调用前由模型做风险审查）。日常操作直接执行；用户没有明确要求的对外写入、不可逆操作变成审批卡片；外泄凭证或私密数据一律拒绝。细节、代价和实现方式见 [bundle/README.md](../bundle/README.md)。

因此下面的沙箱问题不再影响使用，`systempaths=unconfined` 也不需要加。

## 已知问题

- **dsh 的 workspace-write 沙箱在容器里不可用**（Auto 预设下用不到它，记录在这里备查）。原因（2026-11-19）：
  - dsh 的 `sandbox-local` 在 Linux 上依次探测两个后端，都不能用就拒绝执行（fail closed）。
  - **bwrap**：探测命令是 `bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent -- true`。用户命名空间本身没问题，失败的只有 `--proc /proc`：Docker 默认给容器的 `/proc` 盖了一批路径（`/proc/kcore`、`/proc/keys` 等），内核因此不允许在用户命名空间里挂新的 procfs，报 `Can't mount proc on /newroot/proc: Operation not permitted`。
  - **Landlock**：Docker Desktop 的 linuxkit 内核没有启用 Landlock。
  - 给 agent 加 `security_opt: systempaths=unconfined`（去掉这些遮盖）后，探测通过，实测 `/workspace` 可写、`/data` 只读、`/tmp` 是私有的、只看得见沙箱内的进程，bash 不再弹审批卡片。代价是容器能读到原本被遮盖的 `/proc`、`/sys` 条目；agent 以 uid 1000 运行且没有任何 capability，写不了它们，主要多出的是一些只读的内核信息。改用 Auto 后没有写进 compose。
  - 生产用的 Linux 主机上还要另外确认：Docker 默认的 seccomp 规则不允许没有 `CAP_SYS_ADMIN` 的进程创建用户命名空间，bwrap 会更早失败；Landlock 不需要命名空间和挂载，较新的内核和 Docker 上可能直接可用。
- **镜像 1.17GB**：主要是 dsh 及其约 90 个插件包，以后可以看能否裁掉 Web 前端等用不到的包。
- **网关断线期间**的通知只缓冲在内存里；agent-host 自己重启的话缓冲会丢，但会话事件已经由 dsh 持久化。
