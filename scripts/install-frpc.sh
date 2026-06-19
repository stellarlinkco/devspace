#!/usr/bin/env bash
set -euo pipefail

# install-frpc.sh — Download and install frpc binary for the current platform.
# Places frpc at ~/.devspace/frpc/frpc.
#
# Usage:
#   bash scripts/install-frpc.sh           # install latest known-good version
#   FRP_VERSION=0.68.0 bash scripts/install-frpc.sh  # install specific version

FRP_VERSION="${FRP_VERSION:-0.68.0}"
INSTALL_DIR="${INSTALL_DIR:-$HOME/.devspace/frpc}"
BINARY="$INSTALL_DIR/frpc"

# ── Platform detection ──────────────────────────────────────────────────────

OS=$(uname -s | tr '[:upper:]' '[:lower:]')
ARCH=$(uname -m)

case "$OS" in
  darwin)  FRP_OS="darwin" ;;
  linux)   FRP_OS="linux" ;;
  *)
    echo "Error: unsupported OS: $OS" >&2
    exit 1
    ;;
esac

case "$ARCH" in
  x86_64|amd64)  FRP_ARCH="amd64" ;;
  arm64|aarch64) FRP_ARCH="arm64" ;;
  *)
    echo "Error: unsupported architecture: $ARCH" >&2
    exit 1
    ;;
esac

# ── Download ────────────────────────────────────────────────────────────────

ARCHIVE="frp_${FRP_VERSION}_${FRP_OS}_${FRP_ARCH}.tar.gz"
URL="https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/${ARCHIVE}"

echo "→ Platform: ${FRP_OS}/${FRP_ARCH}"
echo "→ Version:  ${FRP_VERSION}"
echo "→ Download: ${URL}"

TMPDIR=$(mktemp -d)
trap 'rm -rf "$TMPDIR"' EXIT

echo "→ Downloading…"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$URL" -o "$TMPDIR/$ARCHIVE"
elif command -v wget >/dev/null 2>&1; then
  wget -q "$URL" -O "$TMPDIR/$ARCHIVE"
else
  echo "Error: neither curl nor wget found" >&2
  exit 1
fi

echo "→ Extracting…"
tar -xzf "$TMPDIR/$ARCHIVE" -C "$TMPDIR"

# frp archive extracts to a directory named "frp_<version>_<os>_<arch>"
EXTRACT_DIR="$TMPDIR/frp_${FRP_VERSION}_${FRP_OS}_${FRP_ARCH}"
if [ ! -d "$EXTRACT_DIR" ]; then
  echo "Error: extraction failed — expected directory not found: $EXTRACT_DIR" >&2
  exit 1
fi

# ── Install ─────────────────────────────────────────────────────────────────

mkdir -p "$INSTALL_DIR"
cp "$EXTRACT_DIR/frpc" "$BINARY"
chmod +x "$BINARY"

echo "→ Installed: $BINARY"
echo "→ Version:  $("$BINARY" --version 2>&1 || echo "unknown")"
echo ""
echo "Done. frpc is ready at $BINARY"
echo "Add it to your PATH or set DEVSPACE_FRPC_PATH=$BINARY"
