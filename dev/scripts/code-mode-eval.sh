#!/usr/bin/env bash

set -euo pipefail

format=table
if [[ ${1:-} == --json ]]; then
  format=json
  shift
fi

if [[ $# == 0 ]]; then
  echo "Usage: bash $0 [--json] {baseline|compact|discovery|state}=REF ..." >&2
  exit 2
fi

driver=$(cd "$(dirname "$0")" && pwd)
bun=$(command -v bun)
scratch=$(mktemp -d /tmp/harness-code-mode.XXXXXXXX)
trap 'rm -rf "$scratch"' EXIT
trap 'exit 130' INT TERM HUP
export GIT_NO_LAZY_FETCH=1 GIT_OPTIONAL_LOCKS=0
status=0

for entry in "$@"; do
  case "$entry" in
    baseline=?*|compact=?*|discovery=?*|state=?*) ;;
    *)
      echo "Expected baseline, compact, discovery or state followed by =REF" >&2
      exit 2
      ;;
  esac

  variant=${entry%%=*}
  commit=$(git rev-parse --verify --end-of-options "${entry#*=}^{commit}")
  root=$(mktemp -d "$scratch/$variant.XXXXXXXX")
  mkdir "$root/src" "$root/home" "$root/tmp"
  git archive "$commit" | tar -xf - -C "$root/src"
  (
    cd "$root/src"
    if ! "$bun" install --frozen-lockfile --ignore-scripts >"$root/install.log" 2>&1; then
      cat "$root/install.log" >&2
      exit 1
    fi
    cp "$driver"/{code-mode-eval,code-mode-wire,code-mode-events,source-files}.ts dev/scripts/
  )

  (
    cd "$root/src" || exit 1
    env -i HOME="$root/home" TMPDIR="$root/tmp" PATH=/usr/bin:/bin LC_ALL=C \
      "$bun" --no-install --no-env-file dev/scripts/code-mode-eval.ts "$variant" "$commit" "$format"
  ) || status=1
  rm -rf "$root"
done

exit "$status"
