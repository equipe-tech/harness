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

evaluate() {
  local root=$1 variant=$2 commit=$3
  mkdir "$root/src" "$root/home" "$root/tmp" || return 1
  git archive "$commit" | tar -xf - -C "$root/src" || return 1
  cd "$root/src" || return 1

  if ! "$bun" install --frozen-lockfile --ignore-scripts >"$root/install.log" 2>&1; then
    cat "$root/install.log" >&2
    return 1
  fi

  cp "$driver"/{code-mode-eval,code-mode-wire,code-mode-events,code-mode-tasks,source-files}.ts dev/scripts/ || return 1

  env -i HOME="$root/home" TMPDIR="$root/tmp" PATH=/usr/bin:/bin LC_ALL=C \
    "$bun" --no-install --no-env-file dev/scripts/code-mode-eval.ts "$variant" "$commit" "$format"
}

for entry in "$@"; do
  case "$entry" in
    baseline=?*|compact=?*|discovery=?*|state=?*) ;;
    *)
      echo "Expected baseline, compact, discovery or state followed by =REF" >&2
      exit 2
      ;;
  esac

  variant=${entry%%=*}
  ref=${entry#*=}
  root=$(mktemp -d "$scratch/$variant.XXXXXXXX")
  if commit=$(git rev-parse --verify --end-of-options "$ref^{commit}") &&
    (evaluate "$root" "$variant" "$commit") >"$root/result"; then
    cat "$root/result"
  else
    status=1
    printf 'Failed to evaluate %s\n' "$entry" >&2
    if [[ "$format" == json ]]; then
      "$bun" --no-env-file -e 'const [variant, ref] = Bun.argv.slice(1); console.log(JSON.stringify({ variant, ref, success: false }))' -- "$variant" "$ref"
    else
      cat "$root/result" 2>/dev/null || true
    fi
  fi
  rm -rf "$root"
done

exit "$status"
