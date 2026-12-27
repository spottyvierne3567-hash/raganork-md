#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COUNT=0

while IFS= read -r -d '' FILE; do
  node --check "$FILE"
  COUNT=$((COUNT + 1))
done < <(find "$ROOT" \
  -type d \( -name node_modules -o -name .git \) -prune -o \
  -type f -name '*.js' -print0)

printf 'Syntax check passed for %s JavaScript files.\n' "$COUNT"
