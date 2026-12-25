#!/usr/bin/env bash

set -euo pipefail

exec bash "$(dirname "$0")/run-parallel.sh" \
  'bun fmt --check' \
  'bun check --incremental --project apps/web/tsconfig.json' \
  'bun lint --type-aware --type-check --max-warnings 0' \
  'bun dev/scripts/unimported.ts' \
  'bun dev/scripts/duplicate-declarations.ts'
