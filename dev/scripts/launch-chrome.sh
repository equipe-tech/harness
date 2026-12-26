#!/bin/sh
for argument do
  case "$argument" in
    --user-data-dir=*)
      profile="${argument#*=}"
      ;;
  esac
done

export TMPDIR="$profile" MAC_CHROMIUM_TMPDIR="$profile"

echo "$$" >"$profile/browser.pid" || exit 1

for browser in "$BUN_CHROME_PATH" google-chrome-stable google-chrome chromium-browser chromium \
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'; do
  if command -v "$browser" >/dev/null 2>&1; then
    exec perl -e 'setpgrp or die; exec { $ARGV[0] } @ARGV or die' "$browser" "$@"
  fi
done

exit 127
