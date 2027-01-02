#!/bin/sh
# 构建加固版 LumiRec Linux 镜像。
# 不包含 Docker Hub 凭据，也不自动登录。
#
# 本地构建：
#   IMAGE=lumirec TAG=hardened ./scripts/build-hardened.sh
#
# 推送构建（必须先完成 docker login）：
#   IMAGE=<dockerhub-user>/<repo> TAG=vX.Y.Z PUSH=1 ./scripts/build-hardened.sh
#
# PUSH=1 时使用 BuildKit 生成 SBOM 与 provenance；不把密码写入本脚本。
set -eu

cd "$(dirname "$0")/.."

IMAGE="${IMAGE:-lumirec}"
TAG="${TAG:-hardened}"
PUSH="${PUSH:-0}"
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
REVISION="$(git rev-parse --short HEAD 2>/dev/null || date -u +%Y%m%d%H%M%S)"

echo "=== LumiRec hardened image ==="
echo "image:    ${IMAGE}:${TAG}"
echo "revision: ${REVISION}"
echo "build:    ${BUILD_DATE}"
echo "push:     ${PUSH}"

COMMON_ARGS="
  --file Dockerfile.hardened
  --build-arg BUILD_DATE=${BUILD_DATE}
  --build-arg BUILD_REVISION=${REVISION}
  --tag ${IMAGE}:${TAG}
"

if [ "$PUSH" = "1" ]; then
  # registry 输出才能保存 SBOM/provenance attestation
  docker buildx build \
    $COMMON_ARGS \
    --tag "${IMAGE}:latest" \
    --sbom=true \
    --provenance=mode=max \
    --push \
    .
else
  docker build \
    $COMMON_ARGS \
    --tag "${IMAGE}:latest" \
    .
fi

echo "=== done: ${IMAGE}:${TAG} ==="
