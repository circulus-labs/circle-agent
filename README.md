# circle-agent

Circle 的 agent 镜像：每个用户一个容器，容器里跑 [dsh（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness)，
加载 Circle 的 profile。端到端加密（主方案）下，容器里还有对话服务器（home）和 browserd（浏览器和网站密钥），设备经中继和它端到端加密地说话；容器主动连出，不开端口。
这个 repo 的目标是一个成熟、可批量创建容器的 Docker 镜像；Circle 的产品功能在网关、服务端和客户端里。

## 部署和运行

- **Mac**：装 dmg，见 [macos/README.md](macos/README.md)。
- **Linux 服务器（没有显示器）**：一个 docker 容器，手机扫日志里的二维码连上来，见 [linux/README.md](linux/README.md)。
- **CI**：`.github/workflows/build-agent.yml` 构建 Linux 镜像（amd64 + arm64，推到 `ghcr.io/circulus-labs/circle-agent`）和 Mac 的 dmg。需要仓库密钥 `CIRCLE_REPOS_READ_TOKEN`（能读 circle-gateway、circle-plugins、circle-client）。

完整步骤（启动、配对、更新、备份、排错）在 **[circle-gateway 的 README](../circle-gateway/README.md#部署和运行)**。这个仓库负责其中构建镜像和检查隔离两步。

旁边要有 [circle-plugins](../circle-plugins) 和 [circle-gateway](../circle-gateway)（镜像从它们取插件和 home 的代码），三个仓库用同一个分支（`main` 是发布过的版本，`dev` 是开发中的）：

```bash
docker build --build-context circle-plugins=../circle-plugins --build-context circle-gateway=../circle-gateway -t circle-agent:e2e .
```

启动（在 circle-gateway 目录里）：

```bash
cd ../circle-gateway && docker compose -f compose.e2e.yaml up -d --build
```

改了 `Dockerfile`、`scripts/entrypoint.sh` 或 `browserd/` 之后，重建并启动，再检查隔离，应该输出 `isolation holds`：

```bash
../circle-agent/scripts/check-isolation.sh circle-e2e-agent-1
```

`pnpm image` 构建的是 `circle-agent:dev`，给 v1 和本仓库的 `compose.yaml` 用，**端到端的部署不用它**。

## 容器里有什么

| 进程 | 系统用户 | 做什么 |
|---|---|---|
| `entrypoint.sh` | root | 设好归属后把下面的进程降权启动；任何一个退出，容器就退出、由 Docker 重启 |
| home | `circle` | 对话、设备、身份私钥；设了 `CIRCLE_RELAY_URL` 才启动，代码来自 circle-gateway |
| browserd | `circle` | Chromium、网站密钥（落盘加密，密钥在 `/keys`） |
| agent-host、dsh、模型的所有工具 | `node` | 读不到、也换不掉 `circle` 和 root 的东西 |

| 卷 | 内容 |
|---|---|
| `/data` | 顶层归 root。`circle-home`、`circle-browser` 归 `circle`（700），其余归 `node` |
| `/workspace` | agent 的工作目录 |
| `/keys` | 解开网站登录的密钥，要和 `/data` 分开。没挂时退回 `/data`，启动时有警告 |

隔离的边界（挡得住什么、挡不住什么）见 [circle-docs/browser-secrets.md](../circle-docs/browser-secrets.md) 第 4、5 节。要保留 compose 里的 `cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, KILL, SETUID, SETGID]`；用 `--user node` 跑就没有隔离，也没有 browserd。

- 产品整体架构和路线：[circle-docs](../circle-docs/README.md)
- 镜像内部设计、agent-host 行为、已知问题：[docs/architecture.md](docs/architecture.md)
- 给编程 agent 的说明：[AGENTS.md](AGENTS.md)

## 目录结构

| 路径 | 内容 |
|---|---|
| `Dockerfile` | 镜像：Node 24 + dsh（锁定 `0.2.2-rc.1`）+ circle profile + circle-plugins 里的插件 + agent-host + home + browserd + Chromium |
| `compose.yaml` | 开发 agent-host 用的单个容器（监听模式，没有 home）。部署用 circle-gateway 的 `compose.e2e.yaml` |
| `bundle/` | `@circle/dsh-bundle`：叠在 `dsh-base` 和 `dsh-sdk-app` 上的 patch 层（关闭日志上报、换 persona、Auto 权限预设等） |
| `host/` | `@circle/agent-host`：持有 dsh 子进程，把 stdio JSON-RPC 转成带鉴权的 WebSocket；`probe` 是模拟网关的调试客户端 |
| `browserd/` | 浏览器和网站密钥，以 `circle` 用户运行；移植自 DS Bot（Apache-2.0，见 `LICENSE.DS-Bot`） |
| `scripts/entrypoint.sh` | 容器入口：设好归属，链接 profile，降权启动 home、browserd 和 agent-host |
| `linux/` | Linux 服务器上的 compose 和配置样例 |
| `scripts/circle-pair` | 容器里生成新的配对码和二维码：`docker compose exec agent circle-pair` |
| `scripts/check-isolation.sh` | 在运行中的容器里检查模型的工具读不到、也换不掉密钥和身份 |
| `docker/` | 早先的 dsh + DS Bot 原型容器，只作参考（见文末） |

## 网关怎么连

三种情况，连接建立以后帧的内容完全一样。端到端的部署里，agent-host 连的“网关”就是同一个容器里的 home：

| 模式 | 怎么开 | 用在哪 |
|---|---|---|
| **外连到 home**（端到端，主方案） | 设置 `CIRCLE_RELAY_URL`，入口脚本会启动 home 并把 `CIRCLE_GATEWAY_URL` 设成 `ws://127.0.0.1:8081/v1/agent` | 部署。home 再经中继和设备通信，见 [circle-docs/e2e-relay.md](../circle-docs/e2e-relay.md) |
| **外连到网关**（v1） | 设置 `CIRCLE_GATEWAY_URL`，例如 `ws://gateway:8081/v1/agent` | agent-host 带着 agent 凭证主动连网关，断线后带抖动重连；容器不开放入站端口。见 [circle-docs/deployment.md](../circle-docs/deployment.md) |
| **监听**（调试） | 不设置 `CIRCLE_GATEWAY_URL`（或 `CIRCLE_AGENT_LISTEN=1`） | `ws://<容器>:8787/v1/dsh`，给 `probe` 用 |

```
外连：agent-host ──► wss://<网关>/v1/agent      Authorization: Bearer <agent 凭证>
监听：probe     ──► ws://<容器>:8787/v1/dsh     Authorization: Bearer <agent 凭证>
```

自部署的完整组合在 [circle-gateway/compose.e2e.yaml](../circle-gateway/compose.e2e.yaml)（v1 是 `compose.yaml`）；本 repo 的 `compose.yaml` 只起一个 agent 容器，用于开发 agent-host。

连上之后说的就是 dsh 官方的 SDK 协议（按帧的 JSON-RPC 2.0）：

1. `initialize`，参数例如 `{ cwd: "/workspace", provider: "openai", model: "gpt-6-luna", approvalRequests: true, capabilities: { userQuestions: true } }`（Circle 对外写成 `openai/gpt-6-luna`，见下文「模型」；网关还会带上 `reasoningEffort`）
2. `session/resume { sessionId: "main" }`（第一次会报 not found，直接发消息即可创建）
3. `session/prompt { sessionId: "main", contentBlocks: [{ type: "text", text: "..." }] }`
4. 接收 `session.event`、`session.status`；回答 `user-question/ask` 和 `approval/request`

方法列表见 [circle-docs/architecture.md](../circle-docs/architecture.md)，`host/src/probe.ts` 是一个完整的最小示例。
agent-host 自己加的帧都以 `circle/` 开头（协议版本 2）：每次连上先发 `circle/agent.hello`（带 `features`）；运行时重启时发 `circle/runtime.exited` / `started`；网关可以发 `circle/runtime.restart` 让 dsh 立即重启（dsh 没有取消方法，abort 靠它）；用户发来的非图片附件，网关用 `circle/attachment.save` 让 agent-host 存进工作区的 `attachments/<id>/<文件名>`（只读），再把路径告诉模型（图片走 dsh 原生的内联图片，不经过这里）；模型设置走 `circle/settings.status` / `settings.apply`（自定义端点）、`circle/credentials.set` / `unset` / `status`（key）和 `circle/models.list`（模型目录），见下文「模型」和 [docs/architecture.md](docs/architecture.md)。

## 环境要求

- Docker（构建镜像时要用 buildx 的命名构建上下文，Docker Desktop 自带）
- 旁边要有 [circle-plugins](../circle-plugins)（Gmail、提醒事项、论文阅读、浏览器插件；论文阅读用镜像里的 poppler-utils 读 PDF）和 [circle-gateway](../circle-gateway)（home）。`pnpm image` 和 `docker compose build` 都已经带上这两个构建上下文；直接用 `docker build` 时要自己加，见开头
- Node.js 24.9 或更高、pnpm 10（只在本地开发 agent-host 或运行 probe 时需要）

## 开发和验证

部署见开头；这一节是开发 agent-host 和 browserd 用的。

### 1. 单元测试（不需要 Docker，不花 token）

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
- 模型设置：key 写进凭证库（只写不读，保留文件里别的内容和注释，权限 600，并发写入不会写坏，很长的 key 不折行），凭证库优先于环境变量；自定义端点只在内容变化时写入并重启运行时；运行时重启期间这些调用照样能用
- 外连：带凭证连网关并先发 `circle/agent.hello`，被断开后重连并补发；401 后继续重试；被顶替（4000）后等更久再连；关掉监听后 `/v1/dsh` 不可用而 `/healthz` 仍在；`stop()` 后不再重连

全部显示 `✔` 即通过。browserd 的测试用本机的 Chrome（macOS 默认路径，别处用 `CIRCLE_TEST_CHROME`；没有就跳过那几个）：按网站填入、脱敏、审批、登录不算提交、落盘加密。

### 2. 单个容器 + 真实模型（不带 home 和中继）

```bash
cp .env.example .env
```

在 `.env` 里填好 `CIRCLE_AGENT_TOKEN`（随机字符串，例如用 `openssl rand -hex 32` 生成）和所选模型的 key（默认模型 `openai/gpt-6-luna` 用 `OPENAI_API_KEY`），然后启动容器：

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
- `! turn failed [NO_ADAPTER]`：provider 在 dsh 里没有注册对应的路由，见下文「模型」。
- `! turn failed [MISSING_CREDENTIAL]`：所选供应商的 key 变量没设置，报错里会写出变量名。
- `! turn failed [UNKNOWN_MODEL]`：该路由的 catalog 里没有这个模型 id。catalog 跟着 dsh 版本走；新模型可以先用 `custom` 路由接入。

## 模型

### 命名

Circle 对外用一个字符串 `provider/model` 表示模型，例如 `openai/gpt-6-luna`（默认）、`anthropic/claude-haiku-5-5`、`deepseek/deepseek-flash`、`ollama/qwen3:8b`。dsh 的 `initialize` 要求 provider 和 model 分开传，拆分由 [host/src/model-ref.ts](host/src/model-ref.ts) 的 `parseModelRef` 完成，probe 和网关都在用（网关里是一份副本）。规则：

- 只按**第一个** `/` 拆，所以 `openrouter/openai/gpt-6-luna` 的模型部分是 `openai/gpt-6-luna`。
- provider 先查别名表：目前只有 `deepseek` → `deepseek-official`。查不到时原样当作 dsh 的路由名。
- 不带 `/` 时按模型名推断：`gpt-*`、`o3` 等 → `openai`，`claude-*` → `anthropic`，`gemini-*` → `google`，`grok-*` → `xai`，`deepseek-*` → `deepseek-official`，`kimi-*` → `moonshotai`，`glm-*` → `zai`；都不匹配时用 `openai`。

推理强度不属于模型名：网关把它作为 `initialize` 的 `reasoningEffort` 传给 dsh（不传就是模型的默认值）。

### 供应商从哪来

dsh 里的 provider 是 LLM 适配器插件注册的**路由名**，circle profile 注册两类：

- **内置供应商**：列在 [bundle/providers.json](bundle/providers.json)，现在 17 家（OpenAI、Anthropic、Gemini、DeepSeek、OpenRouter、xAI、Mistral、Groq、Moonshot、Z.ai 等），每家写明 key 的名字（`OPENAI_API_KEY` 这样）。DeepSeek 走 dsh 自带的 `dsh-llm-deepseek`，其余走 `dsh-llm-pi-ai`：端点、协议、模型列表和价格来自 dsh 内置的 pi-ai catalog。要加一家 catalog 里有的供应商，在 providers.json 里加一行。
- **自定义端点**：用户在 Circle 的设置里加的任意 OpenAI 兼容（或 Anthropic 兼容）端点，比如 Ollama、vLLM、LM Studio、硅基流动、通义、豆包、各种代理。网关用 `circle/settings.apply` 发过来，agent-host 写进 `CIRCLE_SETTINGS_FILE`（镜像里是 `/data/circle/settings.json`），然后重启 dsh。

两类都由 [bundle/cordis.patch.yml](bundle/cordis.patch.yml) 里 `llm-pi-ai` 条目的 `!!js` 表达式在 dsh 启动时读出来。镜像构建时 [scripts/export-models.mjs](scripts/export-models.mjs) 把所有内置供应商的模型导出成 `/opt/circle/models.json`（17 家、1000 多个模型，带价格和上下文长度），设置页用它列模型。catalog 跟着 dsh 版本走；catalog 里还没有的新模型可以先用自定义端点接入。

### key 存在哪

key 存在 dsh 的凭证库 `$DSH_HOME/.credentials.yaml`（数据卷上，权限 600），每次请求时读取，dsh 会自动重新加载这个文件，改了 key 不用重启。写入的路径是：客户端设置 → 网关 → `circle/credentials.set` → agent-host 写文件。网关不保存 key，任何接口都读不回 key，最多看到末 4 位。凭证库里没有时，dsh 退回读容器的环境变量（本仓库的 `compose.yaml` 开发时仍从 `.env` 传 key）；circle-gateway 的自部署 compose 不再把 key 放进 agent 的环境变量，因为模型自己运行 `env` 就能看到它们。

没设 key 的供应商不花钱，选中时报 `MISSING_CREDENTIAL`，报错里写着缺哪个名字。

推理模型经自定义端点走 `/v1/chat/completions` 时，有的服务商不允许同时带工具（例如 OpenAI 的 GPT-6 会返回 400），这时把端点的协议改成 `openai-responses`，或者把推理强度设为 `off`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `CIRCLE_RELAY_URL` | 不设置 | 中继的 agent 入口，例如 `ws://relay:8090/v2/agent`。设了就启动 home（端到端） |
| `CIRCLE_RELAY_TOKEN_FILE` | — | 连中继的凭证文件，中继首次启动时生成 |
| `CIRCLE_RELAY_PUBLIC_URL` | 由 `CIRCLE_RELAY_URL` 推出 | 设备访问中继的地址，写进配对码 |
| `CIRCLE_BROWSER_DIR` | `/data/circle-browser`（镜像里） | browserd 的数据：浏览器 profile、加密的网站登录 |
| `CIRCLE_BROWSER_SOCKET`、`…_ADMIN_SOCKET` | `/run/circle/…`（镜像里） | 插件用的 socket；admin socket 只有 home 能用 |
| `CIRCLE_SECRETS_KEY_FILE` | `/keys/secrets.key`，没挂 `/keys` 时在 `CIRCLE_BROWSER_DIR` 里 | 加密网站登录的密钥，由入口脚本设 |
| `CIRCLE_AGENT_TOKEN` | — | agent 凭证（外连时出示给网关，监听时要求客户端出示）。和下一项二选一 |
| `CIRCLE_AGENT_TOKEN_FILE` | — | 从文件读 agent 凭证；文件还没出现时最多等 `CIRCLE_AGENT_TOKEN_WAIT_MS`（120000）毫秒。自部署时网关生成这个文件 |
| `CIRCLE_GATEWAY_URL` | 不设置（端到端时由入口脚本设成 home） | 设置后外连网关（`ws://` 或 `wss://`） |
| `CIRCLE_AGENT_LISTEN` | 没有网关地址时为 `1`，否则 `0` | 是否开放监听端点 `/v1/dsh`；`/healthz` 总是开放 |
| `CIRCLE_AGENT_ALLOW_NO_AUTH` | 不设置 | 设为 `1` 时允许空 token，仅限本地开发 |
| `OPENAI_API_KEY`、`DEEPSEEK_API_KEY` 等 | — | 模型 key 的兜底来源：凭证库里没有时 dsh 读环境变量，见「模型」 |
| `CIRCLE_SETTINGS_FILE` | `/data/circle/settings.json`（镜像里） | 网关发来的自定义端点，circle profile 在 dsh 启动时读 |
| `CIRCLE_AGENT_HOST` | `0.0.0.0`（镜像里） | 本地 HTTP 服务的监听地址；外连模式下建议 `127.0.0.1`，只给健康检查用 |
| `CIRCLE_AGENT_PORT` | `8787` | 容器内监听端口 |
| `CIRCLE_RUNTIME_COMMAND` | `dsh --profile circle` | agent-host 启动的运行时命令 |
| `HOST_PORT` | `8787` | compose 发布到宿主机的端口，probe 默认也连这个端口 |
| `CIRCLE_MODEL` | `openai/gpt-6-luna` | 仅 probe 使用：`provider/model`，见「模型」 |
| `CIRCLE_PROBE_PORT` | `8081` | 仅 `probe --serve` 使用：等待外连的端口（路径 `/v1/agent`） |

## 升级 dsh

修改 `Dockerfile` 里的 `DSH_VERSION`，重新构建镜像，再把「开发和验证」第 2 步完整跑一遍，并按开头重建 `circle-agent:e2e`、检查隔离。
dsh 还在 rc 阶段，升级前先看它的发布说明，确认 `dsh-base`、`dsh-sdk-app` 的 patch 条目 id 没有变化。

## 关于 `docker/` 和 `.data/`

- `docker/` 是之前跑 dsh 0.2.2-rc.1 + DS Bot 0.3.6 的原型容器。你的 `dsh-bot` 容器（compose 项目 `dsh-docker`）还在使用它，所以暂时原地保留；停掉那个容器后，建议移出本 repo。
- `.data/` 是早期 pi 版本留下的本地数据，现在已经用不到，确认不需要后可以直接删除。
