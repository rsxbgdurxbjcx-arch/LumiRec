#!/usr/bin/env bash
# LumiRec 一键部署脚本
#
# 功能：
#   1. 检测并自动安装基础依赖（git / curl / ffmpeg / ca-certificates）
#   2. 检测并自动安装 Docker 与 Docker Compose，启动 Docker 服务
#   3. 自动拉取或更新 LumiRec 源码
#   4. 创建数据目录与默认 .env，构建镜像并启动服务
#   5. 执行健康检查并输出访问信息
#
# 用法（请以 root 用户执行）：
#   curl -fsSL https://raw.githubusercontent.com/rsxbgdurxbjcx-arch/LumiRec/main/scripts/deploy.sh | bash
#   或
#   git clone https://github.com/rsxbgdurxbjcx-arch/LumiRec.git
#   cd LumiRec && bash scripts/deploy.sh
#
# 可选环境变量：
#   APP_DIR=/opt/lumirec   部署目录（默认 /opt/lumirec）
#   REPO_URL=...           Git 仓库地址（默认官方仓库）
#   SKIP_PULL=1            跳过已存在仓库的 git pull

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/rsxbgdurxbjcx-arch/LumiRec.git}"
APP_DIR_WAS_SET=0
if [ -n "${APP_DIR:-}" ]; then APP_DIR_WAS_SET=1; fi
APP_DIR="${APP_DIR:-/opt/lumirec}"
PORT="${HOST_PORT:-${PORT:-}}"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

log()  { echo -e "${GREEN}[LumiRec]${NC} $*"; }
warn() { echo -e "${YELLOW}[LumiRec]${NC} $*"; }
err()  { echo -e "${RED}[LumiRec]${NC} $*" >&2; }

# ---- 权限检查 ----------------------------------------------------------------

if [ "$(id -u)" -ne 0 ]; then
  err "请以 root 用户身份运行本脚本"
  exit 1
fi

# ---- 包管理器 ----------------------------------------------------------------

detect_pkg_manager() {
  if command -v apt-get >/dev/null 2>&1; then
    echo "apt"
  elif command -v dnf >/dev/null 2>&1; then
    echo "dnf"
  elif command -v yum >/dev/null 2>&1; then
    echo "yum"
  elif command -v apk >/dev/null 2>&1; then
    echo "apk"
  else
    echo "unknown"
  fi
}

PKG_MANAGER="$(detect_pkg_manager)"
log "检测到系统包管理器：$PKG_MANAGER"

pkg_install() {
  if [ "$#" -eq 0 ]; then return 0; fi
  case "$PKG_MANAGER" in
    apt)
      DEBIAN_FRONTEND=noninteractive apt-get update -y
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"
      ;;
    dnf)
      dnf install -y "$@"
      ;;
    yum)
      yum install -y "$@"
      ;;
    apk)
      apk add --no-cache "$@"
      ;;
    *)
      err "未识别的包管理器，请手动安装：$*"
      return 1
      ;;
  esac
}

# ---- 基础依赖（git / curl / ffmpeg） -----------------------------------------

MISSING_PKGS=()
command -v git >/dev/null 2>&1 || MISSING_PKGS+=(git)
command -v curl >/dev/null 2>&1 || MISSING_PKGS+=(curl)
command -v ffmpeg >/dev/null 2>&1 || MISSING_PKGS+=(ffmpeg)
if [ ! -f /etc/ssl/certs/ca-certificates.crt ] && [ ! -f /etc/pki/tls/certs/ca-bundle.crt ]; then
  MISSING_PKGS+=(ca-certificates)
fi

if [ "${#MISSING_PKGS[@]}" -gt 0 ]; then
  log "检测到缺失依赖，正在安装：${MISSING_PKGS[*]}"
  pkg_install "${MISSING_PKGS[@]}"
fi
GIT_VER="$(git --version 2>/dev/null | awk '{print $3}' || true)"
FFMPEG_VER="$(ffmpeg -version 2>/dev/null | awk 'NR==1{print $3}' || true)"
log "基础依赖已就绪：git ${GIT_VER:-未知}，ffmpeg ${FFMPEG_VER:-未知}"

# ---- Docker 与 Docker Compose ------------------------------------------------

if ! command -v docker >/dev/null 2>&1; then
  log "未检测到 Docker，开始自动安装 Docker..."
  DOCKER_INSTALLED=0
  if [ "$PKG_MANAGER" = "apk" ]; then
    pkg_install docker docker-cli-compose && DOCKER_INSTALLED=1
  else
    if curl -fsSL https://get.docker.com -o /tmp/get-docker.sh; then
      if sh /tmp/get-docker.sh; then
        DOCKER_INSTALLED=1
      fi
    fi
    rm -f /tmp/get-docker.sh
    if [ "$DOCKER_INSTALLED" -ne 1 ]; then
      warn "Docker 官方脚本安装失败，尝试通过系统包管理器安装..."
      case "$PKG_MANAGER" in
        apt)
          if pkg_install docker.io docker-compose-plugin; then
            DOCKER_INSTALLED=1
          elif pkg_install docker.io docker-compose; then
            DOCKER_INSTALLED=1
          fi
          ;;
        dnf|yum)
          if pkg_install docker docker-compose-plugin; then
            DOCKER_INSTALLED=1
          elif pkg_install docker docker-compose; then
            DOCKER_INSTALLED=1
          fi
          ;;
      esac
    fi
  fi
  if [ "$DOCKER_INSTALLED" -ne 1 ] || ! command -v docker >/dev/null 2>&1; then
    err "Docker 安装失败，请手动安装 Docker 后重试"
    exit 1
  fi
fi
log "Docker 已就绪：$(docker --version)"

# 启动 Docker 服务
if ! docker info >/dev/null 2>&1; then
  log "正在启动 Docker 服务..."
  if command -v systemctl >/dev/null 2>&1; then
    systemctl enable --now docker >/dev/null 2>&1 || systemctl start docker >/dev/null 2>&1 || true
  elif command -v service >/dev/null 2>&1; then
    service docker start >/dev/null 2>&1 || true
  fi
  for _ in $(seq 1 30); do
    docker info >/dev/null 2>&1 && break
    sleep 1
  done
fi

if ! docker info >/dev/null 2>&1; then
  err "Docker 服务启动失败，请检查 Docker 安装或运行：systemctl status docker"
  exit 1
fi

# Docker Compose
COMPOSE=()
if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  log "未检测到 Docker Compose，开始安装..."
  case "$PKG_MANAGER" in
    apt)
      pkg_install docker-compose-plugin >/dev/null 2>&1 || pkg_install docker-compose >/dev/null 2>&1 || true
      ;;
    dnf|yum)
      pkg_install docker-compose-plugin >/dev/null 2>&1 || pkg_install docker-compose >/dev/null 2>&1 || true
      ;;
    apk)
      pkg_install docker-cli-compose >/dev/null 2>&1 || true
      ;;
  esac
  if docker compose version >/dev/null 2>&1; then
    COMPOSE=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE=(docker-compose)
  else
    err "Docker Compose 安装失败，请手动安装 Docker Compose 插件后重试"
    exit 1
  fi
fi
COMPOSE_VER="$("${COMPOSE[@]}" version 2>/dev/null | awk 'NR==1' || true)"
log "Docker Compose 已就绪：${COMPOSE_VER:-OK}"

# ---- 获取源码 ----------------------------------------------------------------

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

LOCAL_ROOT=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../Dockerfile" ] && [ -f "$SCRIPT_DIR/../package.json" ]; then
  LOCAL_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
fi

if [ "$APP_DIR_WAS_SET" -eq 0 ] && [ -n "$LOCAL_ROOT" ]; then
  # 当前位于源码仓库内且未显式指定 APP_DIR：直接使用当前目录
  APP_DIR="$LOCAL_ROOT"
fi

if [ -d "$APP_DIR/.git" ] && command -v git >/dev/null 2>&1; then
  if [ "${SKIP_PULL:-0}" != "1" ]; then
    log "检测到已有仓库，拉取最新代码：$APP_DIR"
    git -C "$APP_DIR" fetch --all --prune >/dev/null 2>&1 || warn "拉取远程分支失败，将使用本地现有代码"
    if ! git -C "$APP_DIR" pull --ff-only >/dev/null 2>&1; then
      warn "git pull 失败（可能存在本地改动或分支分叉），将继续使用当前目录代码"
    fi
  fi
elif [ -f "$APP_DIR/Dockerfile" ] && [ -f "$APP_DIR/package.json" ]; then
  log "使用已有源码目录：$APP_DIR"
elif [ ! -d "$APP_DIR" ] || [ -z "$(ls -A "$APP_DIR" 2>/dev/null || true)" ]; then
  log "克隆仓库到：$APP_DIR"
  mkdir -p "$(dirname "$APP_DIR")"
  git clone --depth 1 "$REPO_URL" "$APP_DIR"
else
  err "目标目录非空且不是 LumiRec 源码目录：$APP_DIR（可设置 APP_DIR 指定其他目录）"
  exit 1
fi

if [ ! -f "$APP_DIR/Dockerfile" ] || [ ! -f "$APP_DIR/package.json" ]; then
  err "源码目录缺少 Dockerfile 或 package.json，请检查仓库：$APP_DIR"
  exit 1
fi

cd "$APP_DIR"

# ---- 准备数据目录与配置 ------------------------------------------------------

mkdir -p data recordings logs config/rclone

if [ ! -f .env ]; then
  if [ -f .env.example ]; then
    cp .env.example .env
  else
    printf 'PUID=1000\nPGID=1000\nTZ=Asia/Shanghai\n' > .env
  fi
  log "已生成默认环境配置：$APP_DIR/.env"
fi

if [ -z "$PORT" ]; then
  PORT="$(awk -F= '/^HOST_PORT=/{v=$2} END{print v}' .env 2>/dev/null | tr -d '\r' || true)"
  PORT="${PORT:-6565}"
fi

# ---- 构建并启动 --------------------------------------------------------------

export HOST_PORT="$PORT"
log "开始构建镜像并启动服务（首次构建约 1-3 分钟）..."
if ! "${COMPOSE[@]}" up -d --build; then
  err "Docker Compose 构建或启动失败，请检查上方输出"
  exit 1
fi

# ---- 健康检查 ----------------------------------------------------------------

HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
HEALTH_OK=0
log "等待服务启动..."
for _ in $(seq 1 60); do
  if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  sleep 2
done

if [ "$HEALTH_OK" -ne 1 ]; then
  err "服务健康检查失败：$HEALTH_URL"
  "${COMPOSE[@]}" logs --tail 50 lumirec || true
  exit 1
fi

SERVER_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
[ -n "$SERVER_IP" ] || SERVER_IP="<服务器IP>"

echo ""
echo "============================================"
echo -e " ${GREEN}LumiRec 部署完成${NC}"
echo ""
echo " Web UI:   http://${SERVER_IP}:${PORT}"
echo " 本机地址: http://127.0.0.1:${PORT}"
echo " 初始账号: lumirec"
echo " 初始密码: admin"
echo " 数据目录: ${APP_DIR}/data"
echo ""
echo " 首次登录后请在「设置 → 账户&语言 → 重置密码」修改账号密码"
echo "============================================"
