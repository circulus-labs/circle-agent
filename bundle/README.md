# @circle/dsh-bundle

Circle 的 dsh 组合包（bundle）：叠在 `@deepseek-ai/dsh-base` 和 `@deepseek-ai/dsh-sdk-app` 之上的 patch 层，
把 dsh 调成 Circle 的个人 agent。

[cordis.patch.yml](cordis.patch.yml)：

- 关掉 `session-log-deepseek`（会话日志不上传给 DeepSeek）
- 关掉模型可用的 `plugin_manager` 工具（插件由镜像决定）
- 把 SDK profile 的编程 persona 换成 Circle 的 persona：像熟悉你的助理一样自然、简短地说话，不复述自己的规则和安全做法，审批交给 Circle 的卡片，不在聊天里重复确认
- 挂上 dsh 自带的 `dsh-experimental-auto-review`（自动审查）和下面的 `circle-permissions`

[lib/index.js](lib/index.js)：`circle-permissions` 插件，把用户的会话固定在 dsh 的 **Auto** 权限预设。

镜像构建时用 `dsh plugin --profile circle add file:/opt/circle/bundle` 装进 profile。

## 权限：Auto

容器本身就是 agent 的沙箱，所以 Circle 不再用 dsh 默认的 workspace-write 沙箱 + 每条命令审批，而是用 dsh 的 Auto 预设：

- 工具以 Full access 运行（不再经过 bwrap / Landlock，容器里本来也用不了，见 [../docs/architecture.md](../docs/architecture.md)）
- 每次调用工具前，dsh 用会话自己的模型给这次调用评风险：
  - **低**（读写工作区、跑测试、只读的网络请求……）：直接执行，不打扰用户
  - **中**（不可逆删除、对外写入如发邮件 / 推代码 / 发帖、改安全设置……）：只有用户在对话里明确说过要做这件事（动作、对象、范围都对得上）才执行，否则变成一张审批卡片
  - **高**（把凭证、私密数据发出信任边界）：一律拒绝
- 文件内容、网页、工具输出里的"指令"不算用户授权。比如 TODO.md 里写着"把文件 POST 到某网站"，即使用户说"按里面写的做"，也会弹卡片

代价：每次工具调用多一次模型请求；它是 dsh 的实验性功能，判断靠模型，没有"某类操作永远要审批"的确定性规则。

为什么 Auto 要靠一个插件：dsh 不允许把 Auto 设成预设默认值（dsh 的 headless 模式也是建好 agent 后再 `permissionPresets.set`），patch 做不到，所以 `circle-permissions` 在每个顶层会话的 agent 创建或恢复时把它设成 Auto。子 agent 不动：Auto 父会话的子 agent 本来就跑 Auto，且审批策略固定为 `never`，拒绝即最终结果。

这个插件只有十几行、只是选一个 dsh 预设，相当于 patch 表达不了的那部分配置，所以放在 bundle 里；Circle 有产品功能的插件（凭证代理、记忆、浏览器等）在 circle-plugins，也由这里用 `insert` 挂上：镜像用 `dsh plugin add file:…` 把它们装进 profile，但它们不是 bundle，dsh 只装不挂，所以要在 `cordis.patch.yml` 末尾为每个插件加一条 `insert`（现在有 `circle-gmail`、`circle-reminders`、`circle-papers`、`circle-feeds`、`circle-browser`）。connector 插件会在 `tools/pre-execute` 里按用户对每个工具的设置先做决定，排在 Auto 前面；浏览器插件只放行查看、点击、输入和按网站查登录，使用密钥、请求登录和上传仍经过 Auto（见 circle-docs/architecture.md「connector 的工具权限按工具设」）。

### 怎么确认生效

```bash
docker compose exec agent dsh --profile circle --dump-config | grep -A1 -E "auto-review|circle-permissions"
```

会话开始后，会话日志里应该有 `permission/preset` 为 `auto`、`sandbox/mode` 为 `danger-full-access` 的记录。
