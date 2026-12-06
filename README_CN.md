<div align="center">

<img src="docs/assets/logo.svg" width="96" alt="Circle" />

# Circle

### 安装，扫码，开聊。

**不用折腾的私人 agent。**

Circle 在你的电脑上点一下就装好，替你查资料、整理日程、读文献、上网办事。<br />
扫个二维码，手机上也能用。不要账号，设备之间的消息端到端加密。

[![build-agent](https://github.com/circulus-labs/circle-agent/actions/workflows/build-agent.yml/badge.svg?branch=dev)](https://github.com/circulus-labs/circle-agent/actions/workflows/build-agent.yml)
![platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey)
![e2e](https://img.shields.io/badge/devices-end--to--end%20encrypted-black)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![release](https://img.shields.io/github/v/release/circulus-labs/circle-agent?include_prereleases)](https://github.com/circulus-labs/circle-agent/releases)

[官网](https://circulus.top/zh/) · [下载](https://github.com/circulus-labs/circle-agent/releases) · [网页版](https://circulus.top/client/) · [快速开始](#快速开始) · [开发说明](docs/development.md)

[English](README.md) · **简体中文**

</div>

<p align="center"><img src="docs/assets/screenshot.png" width="880" alt="Circle 的 Mac 桌面端：定时任务在后台跑完，结果回到对话里" /></p>

## 为什么是 Circle

大多数 AI 助手要你二选一：**好用**（云服务，对话和网站登录都存在别人的服务器上），或者**私密**（自部署的框架，要自己折腾 Docker、端口转发和配置文件）。Circle 想两样都要。

- **装上就能用。** 一个安装包装好 agent 和 app。不要 Docker，不要命令行，不要注册账号。手机扫个二维码就加进来。
- **数据留在你的电脑上。** agent 跑在你自己的电脑上，对话、文件和密码都存在本地。手机和网页经过中继连它，中继只转发端到端加密的密文；你的电脑也不用对外开端口。
- **默认就安全。** agent 被关在自己的工作目录里，要碰目录外的文件先问你。网站密码加密保存，由浏览器填入，模型永远看不到明文。

|  | 云端助手 | 自部署 agent 框架 | **Circle** |
|---|---|---|---|
| 怎么装 | 注册账号 | Docker、配置文件、开端口或搭隧道 | **装一个 app** |
| 对话和文件存在哪 | 服务商的服务器 | 你的机器 | **你的机器** |
| 手机能不能用 | 能 | 得自己暴露到公网 | **能，扫码就行** |
| 谁能看到传输内容 | 服务商 | 看你怎么配 | **只有你自己的设备** |
| 要不要账号 | 要 | 不要 | **不要** |

## 功能

- 💬 **一条对话，一直延续。** 没有「新建对话」，它记得之前聊过的事。
- 🕐 **在后台办事。** 查网页、盯日程、整理文献，你照常聊天，结果回到这条对话里。
- 🃏 **需要你时弹卡片。** 确认、选择、登录、填表都是卡片，手边哪台设备都能回答。
- 🧩 **面板和插件。** 对话旁边有提醒事项、文献库，还能实时看 agent 的浏览器；插件可以带来新面板。
- 🔐 **模型看不到的密码。** 网站账号按网站绑定、加密保存，模型只拿到一个句柄。
- 🤖 **什么模型都行，本地的也行。** 内置 17 家供应商（OpenAI、Anthropic、Gemini、DeepSeek……），也支持任何 OpenAI 兼容的端点（Ollama、vLLM、LM Studio）。用本地模型时，对话内容完全不出你的电脑。
- 📱 **哪台设备都行。** Mac 桌面端、iOS app，以及任何浏览器都能打开的网页版。

## 工作原理

```
 手机 / 网页 / 桌面端 ──端到端加密──▶ 中继 circulus.top ──▶ 你电脑上的 Circle Agent
                                     只看到密文              ├─ 对话服务器
                                     不需要账号              ├─ agent 运行时和工具
                                                             └─ 浏览器和密码库
```

- **没有账号也有身份。** agent 自己生成密钥，用它向中继证明身份。设备配对时记下 agent 的指纹，中间人冒充不了。
- **端到端加密。** 设备和 agent 之间走 Noise IK 加密通道。配对码一次性，几分钟内有效。
- **只往外连。** agent 主动连中继，你的电脑上没有任何对公网监听的端口。
- **有沙箱。** Mac 上 agent 跑在 Seatbelt 沙箱里，只能写 `~/.circle/workspace`；Linux 上跑在容器里。浏览器和密码库以单独的系统用户运行，模型的工具读不到。

更多细节：[架构](docs/architecture.md) · [开发说明](docs/development.md)。

## 快速开始

1. **装 agent**：[macOS](#macos) 或 [Linux](#linux)。
2. **连客户端**：Mac 版自带，打开就连上；其他设备打开[网页版](https://circulus.top/client/)或 iOS app 扫码配对，见[连接客户端](#连接客户端)。
3. **选模型**：客户端里 设置 → 模型，选供应商、填 key。

## 安装

### macOS

Apple 芯片，macOS 11 以上。一个 dmg 同时装好 agent 和桌面客户端，**不需要 Docker 或 Node.js**。

1. 从[最新的 Release](https://github.com/circulus-labs/circle-agent/releases) 下载 `Circle_*_macos_arm64.dmg`。想用 `dev` 的最新构建，可以去 [build-agent](https://github.com/circulus-labs/circle-agent/actions/workflows/build-agent.yml) → Artifacts → `circle-macos-arm64` 下载（要登录 GitHub）。
2. 把 `Circle.app` 拖进「应用程序」。安装包还没有经过 Apple 公证，第一次打开会被拦：到 系统设置 → 隐私与安全性，点「仍要打开」。
3. 打开 Circle，点「启动」。本机的窗口自动和 agent 配对。

数据都在 `~/.circle`，模型的工作目录是 `~/.circle/workspace`。沙箱边界、不休眠等细节见 [macos/README.md](macos/README.md)。

### Linux

适合没有显示器的机器：家里的小主机、NAS、云服务器（x86_64 或 arm64）。agent 跑在容器里，需要 Docker 和 docker compose。

```bash
git clone https://github.com/circulus-labs/circle-agent.git
cd circle-agent/linux
cp config.example.json config/config.json   # 填上模型和 key
docker compose up -d
docker compose logs agent                   # 第一次启动时打印配对二维码
```

镜像是 CI 构建的 `ghcr.io/circulus-labs/circle-agent:dev`。更新、换中继、清空数据见 [linux/README.md](linux/README.md)。

## 连接客户端

| 客户端 | 怎么用 |
|---|---|
| **网页版** | 打开 [circulus.top/client](https://circulus.top/client/)，扫码或粘贴配对码。凭证加密存在浏览器里 |
| **Mac 桌面** | dmg 自带，和本机 agent 自动配对 |
| **iOS** | 用 Circle app 或系统相机扫二维码 |
| **自己编译** | 见 [circle-client](https://github.com/circulus-labs/circle-client)：`pnpm web:build` 得到可以静态托管的网页版，`pnpm dist` 打桌面安装包，iOS 用 Xcode 编译 |

配对码一次性、5 分钟内有效。在哪生成：

- **Mac**：设置 → 通用 → 添加设备
- **Linux**：`docker compose exec agent circle-pair`
- **已经连上的手机或网页**：设置 → 通用 → 添加设备（agent 远程生成，人在外面也能加新设备）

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
| `bundle/` | Circle 的 agent profile：persona、模型供应商、沙箱、权限预设 |
| `host/` | agent-host：托管 agent 运行时，把它接到对话服务器 |
| `browserd/` | agent 的浏览器和密码库，以单独的用户运行 |
| `macos/` | Mac 的 runner 和说明 |
| `linux/` | Docker compose 配置和配置样例 |
| `scripts/` | 打包、容器入口、`circle-pair`、隔离检查 |

### Circle 的各个仓库

| 仓库 | 做什么 |
|---|---|
| **circle-agent**（本仓库） | 你装的 agent：运行时、Circle profile、浏览器和密码库、Mac 和 Linux 的打包 |
| [circle-client](https://github.com/circulus-labs/circle-client) | 桌面、iOS、网页客户端 |
| [circle-gateway](https://github.com/circulus-labs/circle-gateway) | 中继、对话服务器和端到端加密协议 |
| [circle-plugins](https://github.com/circulus-labs/circle-plugins) | 提醒事项、论文阅读、浏览器、Gmail 插件 |
| [circle-docs](https://github.com/circulus-labs/circle-docs) | 产品、架构和路线图文档 |

## 路线图

- [x] agent 跑在自己的电脑上（macOS、Linux），不要账号
- [x] 端到端加密中继，扫码配对
- [x] 桌面、iOS、网页客户端
- [x] 模型看不到的网站密码
- [ ] iOS 推送通知
- [ ] Windows 版 agent
- [ ] Android app
- [ ] 可选的常在线托管 agent，电脑休眠时也能用

## 参与贡献

欢迎提 issue 和 pull request。从 `dev` 拉分支，PR 也提到 `dev`。提交前请跑一遍 `pnpm test`：测试用假的运行时，不花 token。

## 安全

发现漏洞请通过 [GitHub 安全公告](https://github.com/circulus-labs/circle-agent/security/advisories/new)私下报告，不要开公开 issue。沙箱和密码库能防什么、防不了什么，见 [circle-docs/browser-secrets.md](https://github.com/circulus-labs/circle-docs/blob/main/browser-secrets.md)。

## 许可证

[MIT](LICENSE)。`browserd/` 中有部分代码改自 DS-Bot，按 Apache License 2.0 使用，见 [browserd/LICENSE.DS-Bot](browserd/LICENSE.DS-Bot)。

## 致谢

Circle 的 agent 运行时建立在 [dsh（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 之上。
