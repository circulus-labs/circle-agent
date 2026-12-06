# 在 Linux 服务器上跑 Circle agent

适合没有显示器、只有命令行的机器：家里的小主机、NAS、云服务器。agent 跑在 docker 容器里，手机扫码连上来，中间经过中继（默认 `circulus.top`），全程端到端加密。

## 需要什么

- docker 和 docker compose 插件
- x86_64 或 arm64
- 一个模型的 API key

## 启动

```bash
cd circle-agent/linux
cp config.example.json config/config.json   # 填上模型和 key
docker compose up -d
```

镜像默认用 `ghcr.io/circulus-labs/circle-agent:dev`，由 CI 构建。想用本地构建的镜像：

```bash
CIRCLE_AGENT_IMAGE=circle-agent:dev docker compose up -d
```

## 连手机

第一次启动、还没有设备配对时，agent 会把配对二维码打印在日志里：

```bash
docker compose logs agent
```

手机上打开 Circle，扫这个二维码；终端显示不了二维码的话，把下面那行 `circle://pair?…` 复制到手机上粘贴也行。

之后想再加设备，随时生成一个新的：

```bash
docker compose exec agent circle-pair
```

配对码 5 分钟内有效，只能用一次。

## 隔离

模型的工具在容器里运行，只能碰 `/workspace`（docker volume `agent-workspace`）。宿主机的文件、你的密钥和 agent 自己的身份密钥都不在它能读到的地方。

dsh 自带的沙箱只限制写、不限制读，而且在 Auto 模式下是关的，所以在 Linux 上我们用容器本身做隔离，不直接在宿主机上跑 agent。

## 常用操作

| 做什么 | 命令 |
|---|---|
| 看日志 | `docker compose logs -f agent` |
| 更新 | `docker compose pull && docker compose up -d` |
| 停 | `docker compose down` |
| 清空所有数据（对话、配对、身份） | `docker compose down -v` |
| 换中继 | 设 `CIRCLE_RELAY_URL=wss://你的中继/v2/agent` 后重启 |
