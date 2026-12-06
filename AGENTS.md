# AGENTS.md

给在本 repo 里工作的编程 agent（Claude Code、Codex 等）看的说明。

## 这个 repo 是什么

Circle 的 agent 镜像：dsh（DeepSeek Harness）+ circle profile + agent-host。**这里不写 agent 引擎**：
agent 循环、会话、工具、沙箱都来自 dsh；Circle 的产品功能在 circle-gateway、circle-server、circle-client；
Circle 自己的 dsh 插件在 circle-plugins。先读 [README.md](README.md)、[docs/development.md](docs/development.md)、[docs/architecture.md](docs/architecture.md) 和 [../circle-docs/architecture.md](../circle-docs/architecture.md)。

## 常用命令

```bash
pnpm install
pnpm test                     # agent-host 单元测试（假运行时，不花 token）
pnpm image                    # docker build -t circle-agent:dev .
docker compose up -d --build
pnpm build && pnpm probe      # 扮演网关连容器
```

改了 agent-host 要跑 `pnpm test`；改了 Dockerfile、bundle 或 dsh 版本，要构建镜像并按 [docs/development.md](docs/development.md)「开发和验证」第 2 步用真实模型跑一遍。

## 约定

- 想改 dsh 的行为，先在 `bundle/cordis.patch.yml` 里用 patch 解决（按 id 覆盖、`disabled`、`insert`）；patch 会替换目标条目的整个 `config`，要重述保留的字段。用 `dsh --profile circle --dump-config` 检查结果。
- 不要 fork 或修改 dsh 的包。
- agent-host 只做协议搬运、连接管理，以及把网关发来的东西存到 dsh 读取的位置（附件、key、自定义端点），不解析业务语义；业务翻译和设置的取舍属于网关。
- 不要把 key 打进日志，也不要通过任何返回值带出 key（最多带末 4 位）。
- 容器协议就是 dsh SDK 协议；agent-host 自己的通知统一用 `circle/` 前缀。
- 不要把密码、key、token 写进代码、日志或测试。
- 文档用中文；代码标识符和注释用英文。
- `docker/` 是旧原型，不要改，也不要当成 Circle 的代码。
