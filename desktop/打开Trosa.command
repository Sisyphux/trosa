#!/bin/zsh
set -eu
cd "${0:A:h}"
# Use Launch Services so Terminal can close without taking the app with it.
# TROSA_CHANNEL=dev 用测试通道身份：独立数据目录、测试图标、⌘⌥⇧空格快捷键，
# 可以和正式版同时运行；前端仍从本工作树 app/static 读取，数据接正式服务。
exec /usr/bin/open --env "TROSA_LOCAL_UI=$PWD/../app/static" \
  --env 'TROSA_CHANNEL=dev' \
  --env 'TROSA_URL=https://app.trosa.space' \
  --env 'TROSA_DATA_DIR=' --env 'TROSA_E2E=0' \
  "$PWD/node_modules/electron/dist/Electron.app" --args "$PWD"
