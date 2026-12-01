# Circle macOS 一体化桌面安装包（Agent + Client）

无需安装 Docker 或 Node.js，打开 `.dmg` 将 `Circle.app` 拖入「应用程序」即可同时安装 Circle 桌面客户端与本机 Agent 运行时。

## 首次启动与绑定流程

1. 打开 `Circle.app`，首次进入显示 **「本机 Agent（账号登录）」** 界面（默认连接 `https://circulus.top`）。
2. 完成账号**注册**或**登录**后，客户端自动调用 `POST /api/agents` 将当前这台 Mac 的 Agent 登记到你的账号名下，获取专属 `agentId` 与中继凭证。
3. 桌面端自动在后台拉起内置的 `agent-runtime`（含独立 `node`、`dsh`、`home`、`agent-host` 以及在检测到本机 Chrome/Chromium 时自动启用的 `browserd`），并在本机自动完成 Noise IK 端到端加密配对，直接进入对话界面。
4. 之后每次打开 `Circle.app`，后台会自动拉起本机已登记的 Agent；退出应用时自动优雅停止子进程。

## 本机目录与沙箱边界（`~/.circle/workspace`）

本机运行状态统一存放在 `~/.circle`（权限 `700`）：

- `~/.circle/workspace`：Agent 的默认工作区，文件读写与命令执行默认锁定在此目录内。
- **外部文件授权卡片**：开启 `CIRCLE_WORKSPACE_LOCK=1` 后，`@circle/dsh-bundle` 的 `workspace-guard` 在 `tools/pre-execute` 最前端拦截所有文件与命令调用——一旦访问 `~/.circle/workspace` 以外的本机路径（含通过软链接跳出工作区），必定在客户端弹出**授权审批卡片**，只有用户点击允许后才会执行。
- **内部密钥隔离**：`~/.circle/home`、`~/.circle/browser`、`~/.circle/secrets`、`~/.circle/dsh` 等内部状态目录被无条件拒绝访问（`deny`），防止模型工具读取身份私钥、中继凭证或已保存的网站密码。

## 构建命令

确保 `circle-agent`、`circle-gateway`、`circle-plugins`、`circle-client` 位于同一父目录下：

```bash
pnpm macos:runtime   # 仅组装 dist-macos/agent-runtime
pnpm macos:dmg       # 构建完整一体化安装包 dist-macos/Circle_0.1.0_macos_arm64.dmg
```
