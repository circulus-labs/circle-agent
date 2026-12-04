<div align="center">

<img src="docs/assets/logo.svg" width="96" alt="Circle" />

# Circle Agent

**跑在你自己电脑上的私人 agent。**<br />
手机和网页随时叫得动它；对话、文件和密钥一直留在你的机器上。

[![build-agent](https://github.com/circulus-labs/circle-agent/actions/workflows/build-agent.yml/badge.svg?branch=dev)](https://github.com/circulus-labs/circle-agent/actions/workflows/build-agent.yml)
![platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey)
![dsh](https://img.shields.io/badge/dsh-0.2.2--rc.1-blue)

[官网](https://circulus.top) · [网页版客户端](https://circulus.top/client/) · [开发说明](docs/development.md)

</div>

---

## 特点

- **在你的电脑上跑**：agent 装在 Mac 或 Linux 上，不托管在别人的服务器里。
- **不要账号**：agent 自己生成密钥，向中继证明身份；设备靠配对时记下的指纹认它。
- **端到端加密**：设备和 agent 之间的消息都加密，中继 [circulus.top](https://circulus.top) 只转发密文。
- **有边界**：模型只能写自己的工作目录；要碰目录外的文件，每次弹卡片问你（Mac 用 Seatbelt 沙箱，Linux 用容器隔离）。
- **任意模型**：17 家内置供应商（OpenAI、Anthropic、Gemini、DeepSeek……），或任何 OpenAI 兼容的端点（Ollama、vLLM、LM Studio）。
- **密码模型看不到**：网站登录加密存在 agent 里，只能由浏览器在绑定的网站上填入。

```
 手机 / 网页 / Mac 客户端  ──端到端加密──▶  中继 circulus.top  ──▶  你电脑上的 Circle Agent（dsh）
```

## 快速开始

1. **装 agent**：[macOS](#macos) 或 [Linux](#linux)。
2. **连客户端**：Mac 版自带，打开就连上；其他设备用[网页版](https://circulus.top/client/)或手机扫码配对，见[连接客户端](#连接客户端)。
3. **填模型 key**：客户端里 设置 → 模型，选供应商、填 key。

## 安装

### macOS

Apple 芯片，macOS 11 以上。一个 dmg 同时装好 agent 和桌面客户端，**不需要 Docker 或 Node.js**。

1. 下载 `Circle_*_macos_arm64.dmg`：[Actions → build-agent](https://github.com/circulus-labs/circle-agent/actions/workflows/build-agent.yml) 里最近一次成功的运行 → Artifacts → `circle-macos-arm64`。
2. 把 `Circle.app` 拖进「应用程序」。安装包没有经过 Apple 公证，第一次打开会被拦：到 系统设置 → 隐私与安全性，点「仍要打开」。
3. 打开 Circle，点「启动」。本机的窗口自动和 agent 配对。

数据都在 `~/.circle`，模型的工作目录是 `~/.circle/workspace`。沙箱边界、不休眠等细节见 [macos/README.md](macos/README.md)。

### Linux

适合没有显示器的机器：家里的小主机、NAS、云服务器（x86_64 或 arm64）。agent 跑在一个容器里，需要 Docker 和 docker compose。

```bash
git clone https://github.com/circulus-labs/circle-agent.git
cd circle-agent/linux
cp config.example.json config/config.json   # 填上模型和 key
docker compose up -d
docker compose logs agent                   # 第一次启动时打印配对二维码
```

镜像是 CI 构建的 `ghcr.io/circulus-labs/circle-agent:dev`。仓库私有期间，先用有 `read:packages` 权限的 token `docker login ghcr.io`。更新、换中继、清空数据见 [linux/README.md](linux/README.md)。

## 连接客户端

| 客户端 | 怎么用 |
|---|---|
| **网页版** | 打开 [circulus.top/client](https://circulus.top/client/)，扫码或粘贴配对码。凭证加密存在浏览器里 |
| **Mac 桌面** | dmg 自带，和本机 agent 自动配对 |
| **自己编译** | 见 [circle-client](https://github.com/circulus-labs/circle-client)：`pnpm web:build` 得到可以静态托管的网页版，`pnpm dist` 打桌面安装包，iOS 用 Xcode 编译 |

配对码一次性、5 分钟内有效。在哪生成：

- Mac：设置 → 通用 → 添加设备
- Linux：`docker compose exec agent circle-pair`
- 已经连上的手机或网页：设置 → 通用 → 添加设备（agent 远程生成，人在外面也能加新设备）

## 自建中继

默认中继是 `wss://circulus.top/v2/agent`，对所有人开放，只转发密文。想用自己的：照 [circle-gateway](https://github.com/circulus-labs/circle-gateway) 部署 `circle-relay`，再在启动 agent 前设 `CIRCLE_RELAY_URL=wss://你的中继/v2/agent`。

## 从源码构建

`circle-agent`、`circle-gateway`、`circle-plugins`、`circle-client` 放在同一个父目录下，用同一个分支（`main` 是发布版，`dev` 是开发中）。需要 Node.js 24.9+ 和 pnpm 10。

```bash
pnpm install && pnpm test   # 单元测试，不需要 Docker，不花 token
pnpm macos:dmg              # Mac 一体化安装包 → dist-macos/
pnpm image                  # Linux 镜像 circle-agent:dev（需要 Docker）
```

镜像里有什么、agent-host 的协议、模型和 key 的存放、环境变量、排错：见 **[docs/development.md](docs/development.md)**。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `bundle/` | 叠在 dsh 上的 Circle profile：persona、供应商、沙箱、权限预设 |
| `host/` | agent-host：持有 dsh 进程，把它接到 home / 网关 |
| `browserd/` | 浏览器和网站密码，以单独的用户运行 |
| `macos/` | Mac 的 runner 和说明 |
| `linux/` | Linux 的 compose 和配置样例 |
| `scripts/` | 打包、容器入口、`circle-pair`、隔离检查 |

## 相关仓库

- [circle-client](https://github.com/circulus-labs/circle-client)：桌面、iOS、网页客户端
- [circle-gateway](https://github.com/circulus-labs/circle-gateway)：中继和对话服务器（home）
- [circle-plugins](https://github.com/circulus-labs/circle-plugins)：Gmail、提醒事项、论文阅读、浏览器
- [circle-docs](https://github.com/circulus-labs/circle-docs)：架构和路线图

Circle 建立在 [dsh（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 之上。
