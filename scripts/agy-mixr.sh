#!/bin/sh
# The real CLI stays separate from this launcher so updates apply to the native binary.
set -eu
binary=${MIXR_AGY_BIN:-"$HOME/.local/libexec/antigravity/agy"}
if [ ! -x "$binary" ]; then
  echo '未找到 Antigravity CLI，请设置 MIXR_AGY_BIN 指向原生可执行文件。' >&2
  exit 1
fi
case ${1:-} in
  --version|--help|help|update|install|logout|changelog) exec "$binary" "$@" ;;
esac
export GEMINI_API_KEY=mixrouter-local
export GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:${MIXROUTER_PORT:-8787}/agy"
# agy 1.5 resolves a custom default reliably via --model. Later flags override it.
exec "$binary" --model mixr-agy-main "$@"
