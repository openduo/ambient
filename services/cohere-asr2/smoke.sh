#!/usr/bin/env bash
# Copyright 2026 openduo
# SPDX-License-Identifier: FSL-1.1-Apache-2.0
set -euo pipefail

WAV="${1:-}"
if [ -z "$WAV" ] || [ ! -f "$WAV" ]; then
  echo "usage: $0 <16k-mono.wav> [language]" >&2
  exit 2
fi

LANG_CODE="${2:-zh}"
HOST="${COHERE_ASR2_HOST:-127.0.0.1}"
PORT="${COHERE_ASR2_PORT:-30185}"
MODEL="${COHERE_ASR2_SERVED_NAME:-cohere}"

curl -fsS -m 15 -X POST "http://$HOST:$PORT/v1/audio/transcriptions" \
  -F "model=$MODEL" \
  -F "language=$LANG_CODE" \
  -F "response_format=verbose_json" \
  -F "timestamp_granularities[]=word" \
  -F "file=@$WAV;type=audio/wav"
echo
