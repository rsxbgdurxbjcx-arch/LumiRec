# LumiRec

**多平台直播自动录制与上传系统**

LumiRec 是一个可自托管的多平台直播录制平台：自动监控主播开播状态，解析最高画质直播流，使用 FFmpeg 完成录制，可选采集并烧录弹幕，随后自动上传至 Telegram 或 PikPak 网盘。系统提供完整的 Web 管理界面，支持移动端与桌面端响应式布局、5 种界面语言和本地账号认证。

- 支持 **13 个直播平台**：小红书、抖音、哔哩哔哩、快手、SOOP、PandaLive、Stripchat、Chaturbate、斗鱼、虎牙、Twitch、CHZZK、TikTok
- 默认 Web UI 端口：`6565`
- 默认登录账号：`lumirec` / `admin`
- 一键脚本部署，自动安装 Docker、FFmpeg 等依赖

---

## 功能特性

- **多平台监控**：按轮询间隔检查主播状态，在播自动开录；快手 / TikTok 自动降频降低风控风险
- **录制清晰度**：原画（OD）/ 超清（UHD）/ 高清（HD）/ 标清（SD）/ 流畅（LD），支持全局默认与单主播覆盖
- **弹幕录制与烧录**：虎牙 / 斗鱼 / 哔哩哔哩支持弹幕采集（B 站兼容 XML，与视频同名同目录）、emoji 与文本表情过滤、上传前烧录进画面
- **自动切片**：按时长（HH:MM:SS）和/或文件大小（MB）自动切片，片段自动触发上传
- **双上传通道**：Telegram（grammY + 内置 Local Bot API Server）与 PikPak（内置 rclone v1.75.1）
- **预览图**：Telegram 上传时生成带时间戳的多帧网格预览图，与视频在同一媒体组发送
- **上传并发控制**：Telegram / PikPak 分别设置最大并发数，保存后立即生效
- **磁盘空间预警**：可用空间不足 4GB 自动暂停录制与监控、限制上传并发并全局提示，恢复到 8GB 自动恢复
- **主播管理**：添加 / 编辑 / 删除、长按多选、批量停止 / 重启 / 删除、主播导入导出、实时直播画面快照与头像代理
- **文件管理**：录制中实时时长、上传阶段提示、在线播放、批量上传 / 删除、手动上传、已上传记录清理
- **本地账号系统**：账号与密码以哈希形式保存在本地，支持在 Web UI 中修改账号与密码；修改后全部登录会话失效
- **多语言界面**：English / 简体中文 / 繁體中文 / 日本語 / 한국어，自动深色模式

---

## 支持平台

| 平台 | 地址示例 | Cookie / 说明 |
|------|----------|---------------|
| 小红书 | `https://www.xiaohongshu.com/user/profile/...`、`/livestream/...`、`xhslink.com` 短链 | 需 `a1` + `web_session`（roomId 每场直播会变化） |
| 抖音 | `https://live.douyin.com/123456`、`https://www.douyin.com/user/...`、`v.douyin.com` 短链 | 无需 Cookie（自动获取 ttwid 并签名），配置后更稳定 |
| 哔哩哔哩 | `https://live.bilibili.com/12345`、`space.bilibili.com/...`、`b23.tv` 短链 | 可选 `SESSDATA` + `buvid3`；自动识别付费 DRM / 大航海 / 密码房 |
| 快手 | `https://live.kuaishou.com/u/{eid}`、`https://live.kuaishou.com/{eid}` | 推荐 `did` + `userId` |
| SOOP（原 AfreecaTV） | `https://www.sooplive.com/{bjId}`、`play.sooplive.com/{bjId}`、`afreecatv.com` | Cookie 或设置页账号密码自动登录 |
| PandaLive | `https://www.pandalive.co.kr/...` | 公共直播间无需 Cookie；19+ 等受限房间在设置中填写 PandaLive 账号密码自动登录（需账号已完成成人认证） |
| Stripchat | `https://stripchat.com/{username}` | fMP4 → MP4 独立录制链路；支持公开秀 / 私密秀 / 群组秀 / P2P 等状态 |
| Chaturbate | `https://chaturbate.com/{username}`（`.eu` / `.global` 亦可） | 公开秀无需登录 |
| 斗鱼 | `https://www.douyu.com/{房间号}` | 无需 Cookie；默认原画 FLV；支持弹幕 |
| 虎牙 | `https://www.huya.com/{房间号}` | 无需 Cookie；默认原画 FLV；支持弹幕 |
| Twitch | `https://www.twitch.tv/{channel}` | 公开频道无需 Cookie；订阅限定 / 私有频道需配置 Cookie |
| CHZZK | `https://chzzk.naver.com/{频道ID}`、`/live/{频道ID}` | 普通频道无需 Cookie；成人 / 受限频道需 Cookie |
| TikTok | `https://www.tiktok.com/@{username}`（或直接填写 `@username` / 用户名） | 可留空（内置匿名 ttwid），也可配置 Cookie |

未配置平台专属 Cookie 时回退到全局 Cookie；斗鱼 / 虎牙无需 Cookie。添加主播时系统会校验链接与账号是否真实存在。

PandaLive 公共直播间与回放无需登录 Cookie，系统会自动续期取流凭证以支持长时间连续录制。成人（19+）房间需在「设置 → 平台 Cookie → PandaLive」填写 PandaLive 账号与密码，系统会自动登录并维护会话（账号需已完成成人认证），无需手动获取网页登录 Cookie；也可手动填写 Cookie 作为备选。粉丝团、密码等受限房间同样受平台账号权限限制。

### Cookie 字段参考

| 平台 | 关键字段 |
|------|----------|
| 小红书 | `a1`、`web_session` |
| 抖音 | `ttwid`、`msToken` |
| 哔哩哔哩 | `SESSDATA`、`buvid3` |
| 快手 | `did`、`userId` |
| SOOP | SOOP Cookie，或设置页账号密码自动登录 |
| PandaLive / Twitch / CHZZK / TikTok | 对应平台 Cookie（按需） |

---

## 项目结构

```text
LumiRec/
├── client/                          # 前端（Vue 3 + Vite + TypeScript）
│   ├── public/                      # 图标、字标等静态资源
│   ├── src/
│   │   ├── views/                   # 页面：主播 / 文件 / 后处理 / 设置 / 登录 / 重置密码
│   │   ├── locales/                 # 多语言字典（en-US / zh-CN / zh-TW / ja-JP / ko-KR）
│   │   ├── api.ts                   # API 客户端与认证 token 管理
│   │   ├── router.ts                # 前端路由与登录守卫
│   │   ├── styles.css               # 全局主题、响应式与深浅色样式
│   │   └── ...                      # 组件、格式化、提示、自动保存等
│   ├── index.html
│   ├── vite.config.ts
│   └── package.json
├── server/                          # 后端（Node.js + Express + SQLite）
│   ├── src/
│   │   ├── routes/                  # REST API：auth / streamers / files / postprocess / settings / system
│   │   ├── services/                # 核心服务：monitor / recorder / postprocess / grammy / rclone / disk-alert
│   │   ├── xhs/ douyin/ bilibili/   # 13 个直播平台解析与取流模块
│   │   │   kuaishou/ soop/ pandalive/ stripchat/ chaturbate/
│   │   │   douyu/ huya/ twitch/ chzzk/ tiktok/
│   │   ├── danmaku/                 # 弹幕协议、过滤、XML 输出、ASS 渲染与烧录
│   │   ├── db/                      # SQLite 数据访问层
│   │   ├── auth.ts                  # 本地账号认证与会话管理
│   │   ├── config.ts                # 配置、路径与默认设置
│   │   ├── app.ts / index.ts        # Express 应用与启动入口
│   │   └── types.ts / utils.ts
│   ├── tsconfig.json
│   └── package.json
├── scripts/
│   ├── deploy.sh                    # 一键部署脚本（安装依赖 / 拉取源码 / 构建 / 启动）
│   ├── upgrade.sh                   # 已安装用户升级脚本（拉取最新源码 / 重建 / 重启）
│   ├── entrypoint.sh                # 容器入口（PUID/PGID 权限处理）
│   ├── verify.sh                    # 部署验证（rclone 与健康检查）
│   ├── cleanup-disk.sh              # 磁盘临时文件清理
│   ├── install-tools.sh             # 宿主机工具安装辅助脚本
│   ├── build-hardened.sh            # 加固版镜像构建脚本
│   └── minify-server.mjs            # 服务端构建产物压缩
├── Dockerfile                       # 标准镜像构建
├── Dockerfile.hardened              # 加固镜像构建（裁减运行镜像）
├── docker-compose.yml               # 容器编排配置
├── .env.example                     # 环境变量示例
├── .dockerignore
├── .gitignore
├── package.json                     # npm workspaces 根配置
├── package-lock.json
├── LICENSE
└── README.md
```

---

## 快速部署

### 环境要求

- Linux 服务器（amd64 / arm64，推荐 Debian 11+ / Ubuntu 20.04+）
- root 用户权限（直接以 root 用户执行）
- 可访问互联网（用于安装依赖与拉取源码）

部署脚本会自动检测并安装：`git`、`curl`、`ffmpeg`、`ca-certificates`、Docker、Docker Compose，随后自动克隆/更新源码、构建镜像并启动容器。

### 一键脚本部署（推荐）

```bash
curl -fsSL https://raw.githubusercontent.com/rsxbgdurxbjcx-arch/LumiRec/main/scripts/deploy.sh | bash
```

也可以先克隆仓库再执行：

```bash
git clone https://github.com/rsxbgdurxbjcx-arch/LumiRec.git
cd LumiRec
bash scripts/deploy.sh
```

脚本执行流程：

1. 自动识别系统包管理器并安装缺失依赖（git / curl / ffmpeg / ca-certificates）
2. 自动检测并安装 Docker 与 Docker Compose，启动 Docker 服务
3. 自动拉取或更新仓库到部署目录（默认 `/opt/lumirec`，源码仓库内执行时直接使用当前目录）
4. 创建数据目录与默认 `.env`，执行镜像构建并启动容器
5. 等待健康检查通过并输出访问地址

部署完成后访问：`http://<服务器IP>:6565`

- 初始账号：`lumirec`
- 初始密码：`admin`

可选环境变量：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `APP_DIR` | `/opt/lumirec` | 部署目录（通过管道执行时使用） |
| `HOST_PORT` / `PORT` | `6565` | 宿主机 Web UI 端口 |
| `REPO_URL` | 官方 GitHub 仓库 | 源码仓库地址 |
| `SKIP_PULL` | `0` | 设为 `1` 跳过已存在仓库的 `git pull` |

示例：

```bash
curl -fsSL https://raw.githubusercontent.com/rsxbgdurxbjcx-arch/LumiRec/main/scripts/deploy.sh | APP_DIR=/srv/lumirec HOST_PORT=6565 bash
```

### 已安装用户升级至最新版本

已部署的用户可直接执行升级脚本，自动拉取最新源码、重新构建镜像并重启容器，数据目录（录像、配置、账号等）保持不变：

```bash
curl -fsSL https://raw.githubusercontent.com/rsxbgdurxbjcx-arch/LumiRec/main/scripts/upgrade.sh | bash
```

默认升级 `/opt/lumirec` 目录；如使用自定义部署目录：

```bash
curl -fsSL https://raw.githubusercontent.com/rsxbgdurxbjcx-arch/LumiRec/main/scripts/upgrade.sh | APP_DIR=/srv/lumirec bash
```

升级脚本同样直接以 root 用户执行。

### 首次配置

1. 浏览器打开 `http://<服务器IP>:6565`，使用 `lumirec / admin` 登录。
2. **设置** → 配置各平台 Cookie、轮询间隔、切片时长 / 大小、默认录制清晰度。
3. **后处理** → 选择上传目标：
   - **Telegram**：填写 Bot Token、Chat ID、API ID、API Hash，启动内置 Local Bot API Server（Proxy Node）。
   - **PikPak**：填写网盘账号密码，系统自动生成并验证 rclone 配置。
4. **主播** → 添加直播间 / 主页链接并选择清晰度；虎牙 / 斗鱼 / B 站可开启「录制弹幕」。

### 修改账号与密码

**设置 → 账户&语言 → 重置密码**，进入重置密码页面：

- 输入当前密码验证身份；
- 可修改登录账号；
- 填写新密码并确认（留空则只修改账号，不修改密码）；
- 保存后立即生效，全部登录状态失效并自动退出登录，需使用新账号密码重新登录。

忘记密码时：停止容器，删除 `data/auth.json` 后重新启动，账号密码恢复为 `lumirec / admin`。

---

## 录制与上传

### 录制与清晰度

| 清晰度 | 代号 | 说明 |
|--------|------|------|
| 原画 | OD | 最高画质，默认 |
| 超清 | UHD | 超高清 |
| 高清 | HD | 高清 |
| 标清 | SD | 标清 |
| 流畅 | LD | 最低画质 |

- 文件命名：`<主播名>_YYYYMMDD_HHMMSS.<ext>`，保存到 `recordings/<主播名>/`，同秒冲突自动追加 `_2`、`_3`。
- 默认录制 TS（便于 Telegram 正确识别时长）；开启「MP4 容器」后，上传前使用 `-c copy` 无损重封装为 MP4（不重编码）。
- Stripchat 走独立链路，始终输出 MP4，不受「MP4 容器」开关控制。
- 设置项：轮询间隔（默认 5 秒，最小 5 秒）、最大并发录制（-1 不限制，范围 -1~1000）。

### 弹幕录制与烧录

- 支持平台：虎牙、斗鱼、哔哩哔哩（添加 / 编辑主播时开启「录制弹幕」，默认关闭）。
- 弹幕独立于视频录制，断线自动重连；以 B 站兼容 XML 与视频段同名同目录保存。
- 写入前剥离 emoji 与 `[xxx]` 文本表情，过滤后为空的弹幕直接丢弃。
- 上传前自动将弹幕渲染进视频画面；烧录成功后在 XML 写入标记，重试不会重复烧录；失败自动回退普通上传。

### 切片

- **切片时长**：`HH:MM:SS`，达到时长自动切片。
- **切片文件大小**：单位 MB，达到大小自动切片。
- 两者可单独或同时使用，先达到阈值者触发；都留空则不切片。
- 切片触发后自动执行后处理上传。

### Telegram（grammY）

- 内置 Local Bot API Server（界面中称 Proxy Node），通过 `file://` 本地路径直读上传，不产生中转副本；支持 2GB / 4GB 大文件。
- 自动提取视频元数据与首帧封面；上传不做转码。
- 自动生成标签 caption：`#主播名 #平台名`（如 `#sunaang #soop`）。
- 模式：`move`（上传后删除本地文件及同名预览图 / 弹幕 XML）或 `copy`（保留本地）。
- 最大并发上传（1-20，默认 1），保存后立即生效；429 FloodWait 自动重试，网络类失败自动延迟重试最多 3 次。

**配置步骤**：在 my.telegram.org 获取 API ID / API Hash → 通过 @BotFather 创建 Bot 获取 Token → 将 Bot 加入群组 → 获取群组 Chat ID（普通群组如 `-123456789`，超级群组以 `-100` 开头）→ 在后处理页填写并启动 Proxy Node。

### PikPak（rclone）

- 镜像内置 rclone v1.75.1（linux/amd64、linux/arm64），在 Web UI 填写 PikPak 账号密码后自动生成 `/config/rclone/rclone.conf`（权限 600）并验证连接；密码经 rclone `obscure` 混淆，不出现在日志或 API 返回值中。
- 根目录默认 `LumiRec`，目录结构：`PikPak/LumiRec/<主播名>/<文件名>`。
- 模式：`move` / `copy`；支持自定义后处理脚本。
- 最大并发上传（1-20，默认 2），保存后立即生效。

### 预览图（contact sheet）

- 位置：后处理页 Telegram 卡片「预览图」开关（默认关闭）。
- 开启后上传时生成带时间戳的多帧网格图，随视频以同一媒体组（同一消息气泡，视频在前、预览图在后）发送，并保存到视频同目录。
- 参数：截帧间隔（默认 30 秒）、单帧宽度（320px）、列数 / 行数（0=自动，自动列数取 `√帧数 × 1.33` 上取整）、时间戳字号、格式（jpg / webp / png）、质量（1-100）。

### 自动上传触发时机

- 下播（`stream_end`）、手动停止（`manual_stop`）、切片（`segment`）、手动上传（`manual`）。
- 上传成功后 `move` 模式删除本地视频及其同名预览图 / 弹幕 XML（保留主播文件夹）；删除文件 / 删除主播时同步清理侧车文件。
- 文件页支持手动上传；录制中的文件可「停止录制并上传」（会先关闭该主播的监控开关）。

### 空间预警

可用空间不足 **4GB** 时自动：

1. 停止所有录制（正常收尾并照常后处理上传）并关闭全部主播监控；
2. 将最大并发上传压到 1（正在上传的多路任务只保留一路，其余挂起）；
3. Web UI 全局弹出「空间预警」提示。

可用空间恢复到 **8GB** 以上后预警自动解除，并自动恢复预警前的监控开关与上传并发。

---

## 数据持久化与运维

| 路径（宿主机） | 容器路径 | 说明 |
|----------------|----------|------|
| `./data` | `/data` | SQLite 数据库、设置、账号凭据（`auth.json`）、会话（`session.json`）、Bot API 数据 |
| `./recordings` | `/recordings` | 本地录像与同名弹幕 XML |
| `./logs` | `/logs` | 运行日志 |
| `./config/rclone` | `/config/rclone` | `rclone.conf`（由 Web UI 自动生成） |

常用命令（在部署目录执行）：

```bash
docker compose logs -f lumirec       # 查看日志
docker compose restart lumirec       # 重启服务
docker compose down                  # 停止并移除容器
docker compose up -d --build         # 重新构建并启动（更新代码后）
docker exec -it lumirec sh           # 进入容器
docker exec lumirec sh /app/verify.sh  # 上传链路验证
```

### 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `HOST_PORT` | `6565` | 宿主机映射端口（docker-compose；部署脚本中也可用 `PORT` 指定） |
| `PORT` | `6565` | 容器内 Web UI 监听端口（Dockerfile 默认值） |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PUID` / `PGID` | `1000` | 容器运行用户 UID / GID |
| `TZ` | `Asia/Shanghai` | 时区 |
| `CORS_ORIGIN` | 空 | 允许跨域的来源（逗号分隔），默认同源 |
| `LUMIREC_DATA_DIR` | `/data` | 数据目录 |
| `LUMIREC_RECORDINGS_DIR` | `/recordings` | 录制目录 |
| `LUMIREC_LOGS_DIR` | `/logs` | 日志目录 |
| `LUMIREC_CLIENT_DIST` | `/app/client/dist` | 前端静态资源目录 |
| `FFMPEG_PATH` | `ffmpeg` | FFmpeg 路径（镜像内置 `/usr/bin/ffmpeg`） |
| `RCLONE_PATH` | `/usr/bin/rclone` | rclone 路径（镜像内置） |
| `TELEGRAM_BOT_API_PATH` | `telegram-bot-api` | Local Bot API Server 路径（镜像内置） |
| `RCLONE_CONFIG` | `/config/rclone/rclone.conf` | rclone 配置文件路径 |

---

## API 概览

统一响应格式：`{ ok: boolean, data?: T, error?: string, message?: string }`。
除 `/api/health` 与 `/api/auth/*` 外，所有接口需携带 `Authorization: Bearer <token>`。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/health` | 健康检查 |
| POST | `/api/auth/login` | 登录（`username` / `password`，返回 token） |
| POST | `/api/auth/logout` | 退出登录 |
| GET | `/api/auth/status` | 当前登录状态 |
| POST | `/api/auth/change-credentials` | 修改账号 / 密码（需当前密码，成功后全部会话失效） |
| GET / PUT | `/api/settings` | 获取 / 更新全局设置 |
| POST | `/api/settings/reset` | 恢复默认设置 |
| GET / POST | `/api/streamers` | 主播列表 / 添加主播 |
| GET / PUT / DELETE | `/api/streamers/:id` | 主播详情 / 更新 / 删除 |
| POST | `/api/streamers/import`、`/export` | 导入 / 导出主播 |
| POST | `/api/streamers/batch/delete`、`batch/stop`、`batch/restart` | 批量删除 / 停止 / 重启 |
| POST | `/api/streamers/:id/check`、`start`、`stop` | 检测 / 开录 / 停止 |
| GET | `/api/streamers/:id/snapshot`、`/avatar` | 直播快照 / 头像代理 |
| GET | `/api/files` | 文件列表 |
| GET | `/api/files/progress/stream`、`/sizes/stream` | 处理阶段 / 实时大小 SSE |
| DELETE | `/api/files/:id`、POST `/api/files/batch/delete` | 删除文件（含侧车文件） |
| POST | `/api/files/:id/upload`、`/api/files/sync` | 手动上传 / 同步磁盘文件 |
| GET / PUT | `/api/postprocess/config` | 后处理配置 |
| GET / POST | `/api/postprocess/rclone/status`、`connect` | rclone 状态 / 保存凭据并连接 |
| GET / POST | `/api/postprocess/bot-server/status`、`start`、`stop` | Local Bot API Server 管理 |
| GET / DELETE | `/api/postprocess/jobs` | 后处理任务记录 / 清除 |
| POST | `/api/postprocess/run/:fileId` | 手动执行后处理 |
| GET | `/api/system/status`、`recordings`、`disk-alert`、`disk-space`、`soop-login` | 系统状态与状态查询 |
| POST | `/api/system/monitor/restart`、`recover` | 重启监控 / 恢复残留录制状态 |
| GET | `/media/*` | 本地录像流媒体预览（支持 `?token=`） |

---

## 安全建议

- 公网部署请使用 HTTPS 反向代理（nginx / caddy）转发到 `127.0.0.1:6565`，不要直接暴露面板端口。
- 面板权限等同于容器执行权限（后处理脚本可执行 shell），请勿将面板暴露给不受信任的人。
- 反向代理时请用 `$remote_addr` 覆盖 `X-Forwarded-For`，避免登录限流被伪造来源绕过。
- 登录限流：同一 IP 15 分钟内最多 10 次尝试。
- `data/settings.json`、`data/auth.json`、`data/session.json` 均固定为 0600 权限。

## 常见问题

- **修改端口**：执行部署脚本时设置 `HOST_PORT=8080`，或修改部署目录 `.env` 中的 `HOST_PORT` 后执行 `docker compose up -d`。
- **磁盘空间不足**：容器内执行 `sh /app/cleanup-disk.sh --report` 查看占用，`sh /app/cleanup-disk.sh` 清理后处理临时脚本（不删除成品视频）；或直接在文件页上传 / 删除录像。
- **启动后首次上传失败**：内置 Local Bot API Server 仍在启动，稍后手动重试即可。
- **修改账号后如何登录**：使用重置密码页面保存的新账号和新密码。

## 免责声明

本项目仅面向个人学习、技术研究与合法的非商业用途，按「现状」提供，不附带任何明示或暗示的担保。使用本项目即表示你已充分理解并同意以下条款：

1. **合法合规**：使用者必须自行确认并遵守所在国家/地区法律法规、直播平台服务条款及内容版权规定；因录制、保存、传播或使用录制内容产生的一切法律责任与后果，均由使用者自行承担。
2. **禁止商业使用**：未经作者书面授权，严禁将本项目及其代码、衍生作品用于任何商业用途、盈利活动、付费服务、企业内部生产运营或对外提供托管、代录等服务。
3. **禁止违法侵权用途**：严禁将本项目用于侵犯他人隐私、著作权、肖像权或其他合法权益，严禁传播违法违规内容，严禁绕过平台付费、会员、权限、年龄验证或其他访问控制机制。
4. **无关联声明**：本项目为独立第三方工具，与任何直播平台及其关联公司无任何隶属、合作或授权关系；所有平台名称、商标及内容归其各自权利人所有。
5. **责任限制**：作者及贡献者不对本项目的可用性、稳定性、安全性、准确性或录制结果承担任何责任；因使用或无法使用本项目造成的任何直接或间接损失，作者及贡献者均不承担责任。
6. **停止使用**：如不同意本声明或无法遵守相关法律法规及平台规则，请立即停止使用并删除本项目全部文件。
7. **授权终止**：如违反本声明或协议约定，本项目授权自动终止，作者保留追究相关法律责任的权利。

## License

本项目采用 [PolyForm Noncommercial 1.0.0](LICENSE) 协议授权，仅允许非商业用途；任何商业使用均需事先获得作者书面授权。
