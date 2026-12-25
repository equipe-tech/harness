#!/usr/bin/env bash

set -euo pipefail

scripts=$(dirname "$0")

exec bun "$scripts/ci/verified-tree.ts" bash "$scripts/run-parallel.sh" \
  'bun fmt --check' \
  'bun check --incremental --project apps/web/tsconfig.json' \
  'bun lint --type-aware --type-check --max-warnings 0' \
  'bun dev/scripts/unimported.ts' \
  'bun dev/scripts/duplicate-declarations.ts' \
  'bun dev/scripts/unscoped-has.ts'
