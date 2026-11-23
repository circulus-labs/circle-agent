# circle-agent

Circle 的 agent 镜像：每个用户一个容器，容器里跑 [dsh（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness)，
加载 Circle 的 profile，并通过 agent-host 把 dsh 的 SDK 协议暴露给 Circle 网关。
这个 repo 的目标是一个成熟、可批量创建容器的 Docker 镜像；Circle 的产品功能在网关、服务端和客户端里。

- 产品整体架构和路线：[circle-docs](../circle-docs/README.md)
- 镜像内部设计、agent-host 行为、已知问题：[docs/architecture.md](docs/architecture.md)
- 给编程 agent 的说明：[AGENTS.md](AGENTS.md)

## 目录结构

| 路径 | 内容 |
|---|---|
| `Dockerfile` | 镜像：Node 24 + dsh（锁定 `0.2.2-rc.1`）+ circle profile + circle-plugins 里的插件 + agent-host |
| `compose.yaml` | 本地模拟一个用户的容器 |
| `bundle/` | `@circle/dsh-bundle`：叠在 `dsh-base` 和 `dsh-sdk-app` 上的 patch 层（关闭日志上报、换 persona、Auto 权限预设等） |
| `host/` | `@circle/agent-host`：持有 dsh 子进程，把 stdio JSON-RPC 转成带鉴权的 WebSocket；`probe` 是模拟网关的调试客户端 |
| `scripts/entrypoint.sh` | 容器入口：把镜像里的 profile 链接进数据卷，然后启动 agent-host |
| `docker/` | 早先的 dsh + DS Bot 原型容器，只作参考（见文末） |

## 网关怎么连

两种模式，连接建立以后帧的内容完全一样：

| 模式 | 怎么开 | 用在哪 |
|---|---|---|
| **外连**（正式部署） | 设置 `CIRCLE_GATEWAY_URL`，例如 `ws://gateway:8081/v1/agent` | agent-host 带着 agent 凭证主动连网关，断线后带抖动重连；容器不开放入站端口。见 [circle-docs/deployment.md](../circle-docs/deployment.md) |
| **监听**（调试） | 不设置 `CIRCLE_GATEWAY_URL`（或 `CIRCLE_AGENT_LISTEN=1`） | `ws://<容器>:8787/v1/dsh`，给 `probe`、`circle-client/dev-desktop` 用 |

```
外连：agent-host ──► wss://<网关>/v1/agent      Authorization: Bearer <agent 凭证>
监听：probe     ──► ws://<容器>:8787/v1/dsh     Authorization: Bearer <agent 凭证>
```

自部署的完整组合（网关 + agent）在 [circle-gateway/compose.yaml](../circle-gateway/compose.yaml)；本 repo 的 `compose.yaml` 只起一个 agent 容器，用于开发 agent-host。

连上之后说的就是 dsh 官方的 SDK 协议（按帧的 JSON-RPC 2.0）：

1. `initialize`，参数例如 `{ cwd: "/workspace", provider: "deepseek-official", model: "deepseek-flash", approvalRequests: true, capabilities: { userQuestions: true } }`（Circle 对外写成 `deepseek/deepseek-flash`，见下文「模型命名」）
2. `session/resume { sessionId: "main" }`（第一次会报 not found，直接发消息即可创建）
3. `session/prompt { sessionId: "main", contentBlocks: [{ type: "text", text: "..." }] }`
4. 接收 `session.event`、`session.status`；回答 `user-question/ask` 和 `approval/request`

方法列表见 [circle-docs/architecture.md](../circle-docs/architecture.md)，`host/src/probe.ts` 是一个完整的最小示例。
agent-host 自己加的帧都以 `circle/` 开头：每次连上先发 `circle/agent.hello`；运行时重启时发 `circle/runtime.exited` / `started`；网关可以发 `circle/runtime.restart` 让 dsh 立即重启（dsh 没有取消方法，abort 靠它）；用户发来的非图片附件，网关用 `circle/attachment.save` 让 agent-host 存进工作区的 `attachments/<id>/<文件名>`（只读），再把路径告诉模型（图片走 dsh 原生的内联图片，不经过这里）。

## 环境要求

- Docker（构建镜像时要用 buildx 的命名构建上下文，Docker Desktop 自带）
- 旁边要有 [circle-plugins](../circle-plugins) 这个 repo（`../circle-plugins`）：镜像构建时从那里装 Circle 自己的 dsh 插件（现在是 Gmail）。`pnpm image` 和 `docker compose build` 都已经带上了这个构建上下文；直接用 `docker build` 时要加 `--build-context circle-plugins=../circle-plugins`
- Node.js 24.9 或更高、pnpm 10（只在本地开发 agent-host 或运行 probe 时需要）

## 如何验证

### 1. agent-host 单元测试（不需要 Docker，不花 token）

```bash
pnpm install
pnpm test
```

测试用一个假的运行时代替 dsh（外连模式再加一个假网关），覆盖以下几点：

- 鉴权和健康检查
- 请求 id 重映射
- `initialize` 只执行一次，之后返回缓存结果
- 网关断线重连后，未回答的提问会重发，离线期间的通知会补发
- 运行时崩溃后自动重启；`circle/runtime.restart` 立即重启
- `circle/attachment.save` 把文件只读地存进工作区，重复保存返回同一路径，拒绝不合法的 id，文件名去掉目录
- 外连：带凭证连网关并先发 `circle/agent.hello`，被断开后重连并补发；401 后继续重试；被顶替（4000）后等更久再连；关掉监听后 `/v1/dsh` 不可用而 `/healthz` 仍在；`stop()` 后不再重连

全部显示 `✔` 即通过（连同模型命名的测试共 17 个）。

### 2. 容器 + 真实模型

```bash
cp .env.example .env
```

在 `.env` 里填好 `CIRCLE_AGENT_TOKEN`（随机字符串，例如用 `openssl rand -hex 32` 生成）和 `DEEPSEEK_API_KEY`，然后启动容器：

```bash
docker compose up -d --build
```

```bash
curl http://127.0.0.1:8787/healthz
```

返回 `"runtime":"running"` 说明 dsh 已经启动。然后用 probe 扮演网关：

```bash
pnpm build
```

```bash
pnpm probe
```

在 probe 里直接打字聊天。agent 提问或申请审批时，按提示输入选项编号或 `y` / `n`，`/quit` 退出。也可以一次性运行，自动回答所有提问：

```bash
pnpm probe --say "用 ask_user_question 让我在 15:30 和 16:00 之间选一个，然后告诉我选了哪个" --auto
```

预期会看到 `· ask_user_question ...`、一张问题卡片、`(answered)`，最后是 `circle: ...` 的回复。

接着重启容器，确认会话还在：

```bash
docker compose restart
```

```bash
pnpm probe --say "我刚才选了哪个时间？" --auto
```

开头应显示 `resumed session main`，模型能答出刚才的选择。

最后查看组合后的 dsh 配置，确认 Circle bundle 生效：

```bash
docker compose exec agent sh -c 'grep -n -A2 "session-log-deepseek\|personaPrefix" /opt/circle/circle-profile.dump.yml'
```

应该能看到 `session-log-deepseek` 为 `disabled: true`，persona 以 "You are Circle" 开头。

### 3. 外连模式（不需要网关）

`probe --serve` 可以扮演网关的 agent 入口，让容器主动连过来：

```bash
pnpm probe --serve
```

另开一个终端，让容器改为外连（Docker Desktop 上容器用 `host.docker.internal` 访问本机）：

```bash
CIRCLE_GATEWAY_URL=ws://host.docker.internal:8081/v1/agent docker compose up -d
```

probe 显示 `agent-host dialed in`、`[host] circle/agent.hello ...` 后就可以聊天。验证完去掉这个变量再 `docker compose up -d` 回到监听模式。和真正的网关一起验证，见 circle-gateway 的 README。

### 排错

- probe 显示 `! turn failed [AUTH]`：模型 key 无效。改 `.env` 后运行 `docker compose up -d`，让容器带着新 key 重建。
- `initialize` 返回 `-32002`：这个 dsh 进程已经用别的模型初始化过。改了 `CIRCLE_MODEL` 后要运行 `docker compose restart`。
- `! turn failed [NO_ADAPTER]`：provider 在 dsh 里没有注册对应的路由，见下文「模型命名」。

## 模型命名

Circle 对外用一个字符串 `provider/model` 表示模型，例如 `deepseek/deepseek-flash`，方便以后接入别家模型。dsh 的 `initialize` 要求 provider 和 model 分开传，拆分由 [host/src/model-ref.ts](host/src/model-ref.ts) 的 `parseModelRef` 完成，probe 在用，网关以后也可以复用。规则：

- 只按**第一个** `/` 拆，所以 `openrouter/anthropic/claude-sonnet-4-5` 的模型部分是 `anthropic/claude-sonnet-4-5`。
- provider 先查别名表：目前只有 `deepseek` → `deepseek-official`。查不到时原样当作 dsh 的路由名。
- 不带 `/` 时，provider 默认是 `deepseek-official`。

dsh 里的 provider 是 LLM 适配器插件注册的**路由名**。目前 circle profile 只注册了 DeepSeek 的路由：`deepseek-official` 走 API key，另一条走 DeepSeek 账号。要接 OpenAI、Anthropic 或自建的 OpenAI 兼容网关，需要在 `bundle/cordis.patch.yml` 里给 `llm-pi-ai` 配上 `providers`，每个键就是一个路由名，key 用 `apiKeyEnv` 引用，不要直接写进配置。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `CIRCLE_AGENT_TOKEN` | — | agent 凭证（外连时出示给网关，监听时要求客户端出示）。和下一项二选一 |
| `CIRCLE_AGENT_TOKEN_FILE` | — | 从文件读 agent 凭证；文件还没出现时最多等 `CIRCLE_AGENT_TOKEN_WAIT_MS`（120000）毫秒。自部署时网关生成这个文件 |
| `CIRCLE_GATEWAY_URL` | 不设置 | 设置后外连网关（`ws://` 或 `wss://`） |
| `CIRCLE_AGENT_LISTEN` | 没有网关地址时为 `1`，否则 `0` | 是否开放监听端点 `/v1/dsh`；`/healthz` 总是开放 |
| `CIRCLE_AGENT_ALLOW_NO_AUTH` | 不设置 | 设为 `1` 时允许空 token，仅限本地开发 |
| `DEEPSEEK_API_KEY` 等 | — | dsh 读取的模型 key |
| `CIRCLE_AGENT_HOST` | `0.0.0.0`（镜像里） | 本地 HTTP 服务的监听地址；外连模式下建议 `127.0.0.1`，只给健康检查用 |
| `CIRCLE_AGENT_PORT` | `8787` | 容器内监听端口 |
| `CIRCLE_RUNTIME_COMMAND` | `dsh --profile circle` | agent-host 启动的运行时命令 |
| `HOST_PORT` | `8787` | compose 发布到宿主机的端口，probe 默认也连这个端口 |
| `CIRCLE_MODEL` | `deepseek/deepseek-flash` | 仅 probe 使用：`provider/model`，见「模型命名」 |
| `CIRCLE_PROBE_PORT` | `8081` | 仅 `probe --serve` 使用：等待外连的端口（路径 `/v1/agent`） |

## 升级 dsh

修改 `Dockerfile` 里的 `DSH_VERSION`，重新构建镜像，再把"如何验证"第 2 步完整跑一遍。
dsh 还在 rc 阶段，升级前先看它的发布说明，确认 `dsh-base`、`dsh-sdk-app` 的 patch 条目 id 没有变化。

## 关于 `docker/` 和 `.data/`

- `docker/` 是之前跑 dsh 0.2.2-rc.1 + DS Bot 0.3.6 的原型容器。你的 `dsh-bot` 容器（compose 项目 `dsh-docker`）还在使用它，所以暂时原地保留；停掉那个容器后，建议移出本 repo。
- `.data/` 是早期 pi 版本留下的本地数据，现在已经用不到，确认不需要后可以直接删除。
