#!/usr/bin/env bash
# LumiRec 已安装用户升级脚本
#
# 功能：
#   1. 拉取最新源码（git pull --ff-only）
#   2. 重新构建镜像并重启容器（数据目录保持不变）
#   3. 健康检查并输出升级结果
#
# 用法（请以 root 用户执行）：
#   curl -fsSL https://raw.githubusercontent.com/rsxbgdurxbjcx-arch/LumiRec/main/scripts/upgrade.sh | bash
#
# 可选环境变量：
#   APP_DIR=/opt/lumirec   已安装目录（默认 /opt/lumirec）
#   HOST_PORT=6565         宿主机 Web UI 端口（默认读取 .env，其次 6565）

set -euo pipefail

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

if [ "$(id -u)" -ne 0 ]; then
  err "请以 root 用户身份运行本脚本"
  exit 1
fi

# 在源码仓库内执行时优先使用当前目录（除非显式指定 APP_DIR）
SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi
if [ "$APP_DIR_WAS_SET" -eq 0 ] && [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../Dockerfile" ] && [ -f "$SCRIPT_DIR/../package.json" ]; then
  APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
fi

if [ ! -d "$APP_DIR" ] || [ ! -f "$APP_DIR/docker-compose.yml" ] || [ ! -f "$APP_DIR/package.json" ]; then
  err "未找到已安装的 LumiRec 目录：$APP_DIR"
  err "如使用自定义安装目录，请通过 APP_DIR=/path bash 指定"
  exit 1
fi

cd "$APP_DIR"

# ---- 拉取最新源码 ------------------------------------------------------------

if ! command -v git >/dev/null 2>&1; then
  err "未检测到 git，请先安装 git 后重试"
  exit 1
fi

if [ -d "$APP_DIR/.git" ]; then
  log "拉取最新源码：$APP_DIR"
  git -C "$APP_DIR" fetch --all --prune
  if ! git -C "$APP_DIR" pull --ff-only; then
    err "拉取最新代码失败（可能存在本地修改或分支分叉），请检查后再试"
    exit 1
  fi
  log "当前版本：$(git -C "$APP_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
else
  warn "目标目录不是 Git 仓库，跳过代码拉取，将直接重新构建当前目录代码"
fi

# ---- Docker 与 Docker Compose ------------------------------------------------

if ! command -v docker >/dev/null 2>&1; then
  err "未检测到 Docker，请先运行部署脚本完成环境安装"
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl start docker >/dev/null 2>&1 || true
  elif command -v service >/dev/null 2>&1; then
    service docker start >/dev/null 2>&1 || true
  fi
  for _ in $(seq 1 30); do
    docker info >/dev/null 2>&1 && break
    sleep 1
  done
fi
if ! docker info >/dev/null 2>&1; then
  err "Docker 服务未运行，请检查 Docker 服务状态"
  exit 1
fi

COMPOSE=()
if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  err "未检测到 Docker Compose，请先运行部署脚本完成环境安装"
  exit 1
fi

# ---- 确定端口 ----------------------------------------------------------------

if [ -z "$PORT" ]; then
  PORT="$(awk -F= '/^HOST_PORT=/{v=$2} END{print v}' .env 2>/dev/null | tr -d '\r' || true)"
  PORT="${PORT:-6565}"
fi
export HOST_PORT="$PORT"

# ---- 重建并重启 --------------------------------------------------------------

log "开始构建镜像并升级服务（数据目录保持不变）..."
if ! "${COMPOSE[@]}" up -d --build; then
  err "镜像构建或服务启动失败，请检查上方输出"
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

echo ""
echo "============================================"
echo -e " ${GREEN}LumiRec 升级完成${NC}"
echo ""
echo " 当前版本: $(git -C "$APP_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
echo " Web UI:   http://127.0.0.1:${PORT}"
echo " 数据目录: ${APP_DIR}/data（保持不变）"
echo "============================================"
