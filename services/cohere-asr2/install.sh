#!/usr/bin/env bash
# Copyright 2026 openduo
# SPDX-License-Identifier: FSL-1.1-Apache-2.0
set -euo pipefail

ROOT="${COHERE_ASR2_ROOT:-/opt/ambient/cohere-asr2}"
IMAGE="${COHERE_ASR2_IMAGE:-vllm/vllm-openai:cohere-asr-v2}"
MODEL_ID="${COHERE_ASR2_MODEL_ID:-CohereLabs/cohere-transcribe-2.0-vllm}"
SOURCE="${COHERE_ASR2_MODEL_SOURCE:-huggingface}"
MODEL_DIR="$ROOT/model/cohere-transcribe-2.0-vllm"

mkdir -p "$ROOT/model"

if [ ! -f "$MODEL_DIR/config.json" ]; then
  echo "Downloading $MODEL_ID from $SOURCE into $MODEL_DIR ..."
  if [ "$SOURCE" = "modelscope" ]; then
    env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
      modelscope download --model "$MODEL_ID" --local_dir "$MODEL_DIR"
  else
    huggingface-cli download "$MODEL_ID" --local-dir "$MODEL_DIR"
  fi
else
  echo "Weights already present at $MODEL_DIR"
fi

echo "Pulling container image $IMAGE ..."
docker pull "$IMAGE"
echo "Done. Start with: COHERE_ASR2_ROOT=$ROOT ./service_ctl.sh start"
