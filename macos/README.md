# Circle macOS 一体化桌面安装包（Agent + Client）

无需安装 Docker 或 Node.js，打开 `.dmg` 将 `Circle.app` 拖入「应用程序」即可同时安装 Circle 桌面客户端与本机 Agent 运行时。

## 首次启动与配对（不需要账号）

1. 打开 `Circle.app`，点「启动」。内置的 agent 在本机生成两把密钥：X25519（端到端加密的身份，写在配对码里）和 Ed25519（向中继证明自己）。
2. agent 主动连到中继（默认 `wss://circulus.top/v2/agent`），对中继的挑战签名。它在中继上的 id 是公钥的哈希，所以不用登记，别人知道 id 也冒充不了。
3. 这台 Mac 的窗口自动和它配对。要加手机：设置 → 设备 → 添加设备，用手机扫二维码。
4. 中继只转发密文。换中继：启动前设 `CIRCLE_RELAY_URL`。

## 本机目录与沙箱边界（`~/.circle/workspace`）

本机运行状态统一存放在 `~/.circle`（权限 `700`）：

- `~/.circle/workspace`：Agent 的默认工作区，文件读写与命令执行默认锁定在此目录内。
- **系统级限制**：模型启动的每个子进程（bash、ripgrep 等）都在 macOS Seatbelt 里运行（`bundle/lib/seatbelt.js`）：只能写工作区，读不到用户的文件，也不能借 AppleScript、launchd、钥匙串、Docker 绕出去。不靠识别命令文本，所以拼接路径、`python -c`、软硬链接、后台进程都一样拦得住。`HOME` 和 `TMPDIR` 在工作区内。
- **授权卡片**：要读写工作区以外的文件时弹卡片，只对那一次调用有效；拒绝就不执行（`bundle/lib/workspace-guard.js`、`workspace-lock.js`）。命令里看不出路径、被系统拦下时，模型可以带理由申请放开这一次，同样弹卡片。
- **Circle 自己的状态**：`~/.circle` 里除工作区以外的部分（身份私钥、凭证、浏览器资料）永远不可访问，批准过的命令也读不到。
- **挡不住的**：网络不限制；批准放开的那一条命令能访问用户的其他文件；PDF 解析（papers 插件）等 dsh 进程内的代码只受路径门禁约束，不在 Seatbelt 里。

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

## 不休眠

agent 运行时，runner 会起 `caffeinate -s`：接着电源时 Mac 不会自己睡着，手机随时能连上。合上笔记本的盖子仍然会睡（除非接着电源和外接显示器）；Mac mini 这类没有盖子的机器可以一直开着。不想要这个行为，设 `CIRCLE_KEEP_AWAKE=0`。
