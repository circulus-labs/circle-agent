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
- **系统级限制**：模型启动的每个子进程（bash、ripgrep 等）都在 macOS Seatbelt 里运行（`bundle/lib/seatbelt.js`）：只能写工作区，读不到用户的文件，也不能借 AppleScript、launchd、钥匙串、Docker 绕出去。不靠识别命令文本，所以拼接路径、`python -c`、软硬链接、后台进程都一样拦得住。`HOME` 和 `TMPDIR` 在工作区内。
- **授权卡片**：要读写工作区以外的文件时弹卡片，只对那一次调用有效；拒绝就不执行（`bundle/lib/workspace-guard.js`、`workspace-lock.js`）。命令里看不出路径、被系统拦下时，模型可以带理由申请放开这一次，同样弹卡片。
- **Circle 自己的状态**：`~/.circle` 里除工作区以外的部分（身份私钥、凭证、浏览器资料）永远不可访问，批准过的命令也读不到。
- **挡不住的**：网络不限制；批准放开的那一条命令能访问用户的其他文件；PDF 解析（papers 插件）等 dsh 进程内的代码只受路径门禁约束，不在 Seatbelt 里。
- 同一台 Mac 换账号登录时，前一个账号的数据移到 `~/.circle/previous-accounts/`，不会混用。

验证（真实 dsh + 本机假模型，不花 token），应该输出 `workspace lock holds`；打包时也会自动跑：

```bash
node scripts/check-workspace-lock.mjs
```

签名是 ad-hoc 的，没有 Apple 公证：别的 Mac 第一次打开会被 Gatekeeper 拦，要在「系统设置 → 隐私与安全性」里放行。

## 构建命令

确保 `circle-agent`、`circle-gateway`、`circle-plugins`、`circle-client` 位于同一父目录下：

```bash
pnpm macos:runtime   # 仅组装 dist-macos/agent-runtime
pnpm macos:dmg       # 构建完整一体化安装包 dist-macos/Circle_0.1.0_macos_arm64.dmg
```
