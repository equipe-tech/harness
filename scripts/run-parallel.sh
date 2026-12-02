#!/usr/bin/env bash

set -uo pipefail

logs=$(mktemp -d)
pids=()

stop() {
  kill "${pids[@]}" 2>/dev/null
  exit 130
}

trap 'rm -rf "$logs"' EXIT
trap stop INT TERM

for index in $(seq 0 $(($# - 1))); do
  command=${*:$((index + 1)):1}
  bash -c "$command" >"$logs/$index" 2>&1 &
  pids+=("$!")
done

status=0
index=0
for command in "$@"; do
  if wait "${pids[$index]}"; then
    printf 'ok   %s\n' "$command"
  else
    status=1
    printf 'FAIL %s\n' "$command"
    cat "$logs/$index"
  fi
  index=$((index + 1))
done

exit "$status"
