#!/usr/bin/env bash

set -euo pipefail

exec bash "$(dirname "$0")/run-parallel.sh" \
  'bun fmt --check' \
  'bun lint --type-aware --type-check --max-warnings 0'
