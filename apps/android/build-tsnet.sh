#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="$SCRIPT_DIR/app/src/main/jniLibs/arm64-v8a"
mkdir -p "$OUT_DIR"

cd "$SCRIPT_DIR/tsnet-helper"
GOOS=android GOARCH=arm64 CGO_ENABLED=0 go build \
  -tags ts_omit_aws,ts_omit_bird,ts_omit_capture,ts_omit_completion,ts_omit_drive,ts_omit_kube,ts_omit_posture,ts_omit_printer,ts_omit_relayserver,ts_omit_serve,ts_omit_ssh,ts_omit_taildrop,ts_omit_tap,ts_omit_tpm,ts_omit_webclient \
  -trimpath \
  -ldflags="-s -w" \
  -o "$OUT_DIR/libt3tsnet.so" \
  .

ls -lh "$OUT_DIR/libt3tsnet.so"
