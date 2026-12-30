#!/bin/zsh
set -eu
cd "${0:A:h}"
# Use Launch Services so Terminal can close without taking the app with it.
exec /usr/bin/open --env "TROSA_LOCAL_UI=$PWD/../app/static" \
  --env 'TROSA_URL=https://app.trosa.space' \
  --env 'TROSA_DATA_DIR=' --env 'TROSA_E2E=0' \
  "$PWD/node_modules/electron/dist/Electron.app" --args "$PWD"
