#!/usr/bin/env bash
set -euo pipefail

# build-binary.sh — Compile devspace to a standalone binary via bun build --compile.
#
# Prerequisites:
#   bun >= 1.2
#   npm run build (TypeScript + Vite) completed
#
# Output:
#   dist/devspace — standalone binary for the current platform
#
# Multi-platform builds (on same host):
#   TARGETS="bun-linux-x64,bun-darwin-arm64" bash scripts/build-binary.sh

cd "$(dirname "$0")/.."

TARGETS="${TARGETS:-bun-$(uname -s | tr '[:upper:]' '[:lower:]')-$(uname -m | sed 's/x86_64/x64/' | sed 's/aarch64/arm64/')}"

echo "→ Building TypeScript + UI…"
npm run build

echo "→ Compiling to binary for: ${TARGETS}"

IFS=',' read -ra TARGET_ARRAY <<< "$TARGETS"
for target in "${TARGET_ARRAY[@]}"; do
  target=$(echo "$target" | xargs) # trim whitespace
  outfile="dist/devspace-${target#bun-}"
  echo "  → ${target} → ${outfile}"
  bun build dist/cli.js \
    --compile \
    --outfile "$outfile" \
    --target "$target"
  echo "  → $(file "$outfile" 2>/dev/null || echo "binary")"
done

# Symlink primary binary
if [[ "${#TARGET_ARRAY[@]}" -eq 1 ]]; then
  ln -sf "$(basename "dist/devspace-${TARGET_ARRAY[0]#bun-}")" dist/devspace
fi

echo ""
echo "Done. Binary at dist/devspace"
echo ""
echo "Note: The binary bundles the bun runtime + JS code."
echo "better-sqlite3 (.node native addon) and dist/ui/ assets"
echo "must be present alongside the binary at runtime."
echo ""
echo "Run: ./dist/devspace serve"
