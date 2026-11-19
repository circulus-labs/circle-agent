# dsh + DS Bot（Ubuntu 24.04 容器）

无图形界面的 DeepSeek Harness：容器里跑 `dsh web`，挂 DS Bot 插件，浏览器从宿主机访问。

| 组件 | 版本 |
|---|---|
| Ubuntu | 24.04 |
| Node | 24.21.0 |
| dsh | 0.2.2-rc.1（npm `latest`，DS Bot 标注的测试版本） |
| pnpm | 11.28.5 |
| ds-bot | 0.3.6 |

版本都是 `Dockerfile` 顶部的 `ARG`，改完 `docker compose build` 即可。

## 启动

```bash
cp .env.example .env      # 填 DEEPSEEK_API_KEY，也可以留空，之后在网页里填
docker compose up -d
docker compose logs dsh | grep "dsh web: http"
```

最后一条命令打印带 token 的登录链接，在浏览器打开即可。token 每次容器启动都会换，
浏览器拿到的 cookie 随之失效，重启后要重新取一次链接。

第一次启动会联网安装 ds-bot（约 10 秒），之后的启动不需要。

## 配置在哪里

| 想改什么 | 改哪里 |
|---|---|
| API key | `.env` 的 `DEEPSEEK_API_KEY`；或网页 设置 → 模型（网页里保存的优先） |
| 时区 | `.env` 的 `TZ` |
| 默认权限 | `compose.yaml` 默认 `DSH_PERMISSION_MODE=danger-full-access`（无沙箱、不弹审批）；在 `.env` 里设成 `workspace-write` 可恢复审批。只影响之后新建的会话和 Bot，已有 Bot 在它的详情面板里改 |
| 宿主机端口 | `.env` 的 `HOST_PORT`，并同步改 `DSH_PUBLIC_URL` 和 `DSH_TRUSTED_HOSTS` |
| 默认模型、其它 dsh 插件配置 | 卷里的 `/data/dsh/profiles/web/cordis.patch.yml` |
| DS Bot 选项（记忆、checkRatio 等） | 同一个文件，加 `- id: bot` / `name: ds-bot` / `config: …` |
| 装别的插件 | `docker compose exec dsh dsh plugin --profile web add <包名>`，然后重启 |

编辑卷里的文件：

```bash
docker compose exec dsh sh -c 'cat $DSH_HOME/profiles/web/cordis.patch.yml'
docker compose cp dsh:/data/dsh/profiles/web/cordis.patch.yml ./cordis.patch.yml   # 取出
docker compose cp ./cordis.patch.yml dsh:/data/dsh/profiles/web/cordis.patch.yml   # 放回
```

## 数据

- `dsh-data` 卷 → `/data/dsh`：profile、会话日志、凭据、Bot 团队（`bot/state.json`）、记忆（`bot/memory/`）。
- `./workspace` → `/workspace`：和 agent 共享文件的目录。Bot 默认在 `/data/dsh/bot/workspace` 里工作，
  要让某个 Bot 用 `/workspace`，在它的设置里改工作目录。

备份：`docker compose down` 后打包 `dsh-data` 卷。`docker compose down -v` 会删掉全部数据。

## 其它用法

```bash
docker compose run --rm dsh dsh headless "列出 /workspace 下的文件"   # 一次性任务，读 .env 里的 key
docker compose exec dsh bash                                          # 进容器
docker compose logs -f dsh                                            # 看日志
```

## 浏览器

镜像里带 Playwright 的 Chromium，以有界面模式跑在容器内的虚拟屏幕（Xvfb `:99`，1440×1000）上。
在宿主机浏览器打开下面的地址就能看到这块屏幕，并用鼠标键盘接管（登录、扫码、验证码）：

    http://localhost:6080/vnc.html?autoconnect=1&resize=scale

Bot 没开浏览器时屏幕是黑的。默认没有密码，端口只发布到宿主机 `127.0.0.1`；要加密码在 `.env` 里设
`VNC_PASSWORD`，换端口设 `VNC_HOST_PORT`，换分辨率设 `SCREEN_SIZE`（如 `1920x1080x24`）。

首次启动时入口脚本会在 `cordis.patch.yml` 里加一行 `bot` 配置，打开 DS Bot 的浏览器插件。
三选一，改 `browserPlugin` 后重启：

| 插件 | Bot 得到的工具 | 特点 |
|---|---|---|
| `refs`（默认） | `browser_open`、`browser_snapshot`、`browser_click`、`browser_type`、`browser_screenshot` 等 | 一步一个工具调用，最稳，最费轮次 |
| `script` | `browser_exec` | Bot 一次写一整段浏览器脚本 |
| `task` | `browser_task` | 给一个目标，插件内部自己跑完再返回步骤和结果 |

每个 Bot 有自己的浏览器配置目录（`/data/dsh/bot/browser-profiles/<botId>/`），cookie 互不相通。
Bot 遇到登录或验证码会请你接手，这时去上面的 noVNC 页面操作；付款一律被插件拒绝。
不想要浏览器工具：`.env` 里设 `DS_BOT_BROWSER_PLUGIN=`（空），并删掉 patch 里的 `browserPlugin` 那行。

## 两个必须知道的限制

- dsh 拒绝绑定 `0.0.0.0`，所以启动脚本绑的是容器自己的 IP；浏览器地址栏里的主机名和端口
  必须在 `--trusted-host` 名单里，否则 API 请求会被拒。换端口或换域名时两处都要改。
- 端口是明文 HTTP。`compose.yaml` 只发布到宿主机的 `127.0.0.1`。要从别的机器访问，
  请在前面放反向代理（HTTPS）或用 SSH 端口转发，不要直接把端口暴露出去。
