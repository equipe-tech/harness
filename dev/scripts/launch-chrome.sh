#!/bin/sh
for argument do
  case "$argument" in
    --user-data-dir=*)
      export TMPDIR="${argument#*=}" MAC_CHROMIUM_TMPDIR="${argument#*=}"
      ;;
  esac
done

for browser in "$BUN_CHROME_PATH" google-chrome-stable google-chrome chromium-browser chromium \
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'; do
  if command -v "$browser" >/dev/null 2>&1; then
    exec "$browser" "$@"
  fi
done

exit 127
