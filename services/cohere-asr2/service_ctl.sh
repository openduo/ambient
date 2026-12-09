#!/usr/bin/env bash
# Copyright 2026 openduo
# SPDX-License-Identifier: FSL-1.1-Apache-2.0
set -euo pipefail

NAME="${COHERE_ASR2_NAME:-cohere-asr2}"
IMAGE="${COHERE_ASR2_IMAGE:-vllm/vllm-openai:cohere-asr-v2}"
ROOT="${COHERE_ASR2_ROOT:-/opt/ambient/cohere-asr2}"
MODEL_HOST="${COHERE_ASR2_MODEL_HOST:-$ROOT/model/cohere-transcribe-2.0-vllm}"
SERVED_NAME="${COHERE_ASR2_SERVED_NAME:-cohere}"
HOST="${COHERE_ASR2_HOST:-127.0.0.1}"
PORT="${COHERE_ASR2_PORT:-30185}"
GPU="${COHERE_ASR2_GPU:-0}"
API_SERVERS="${COHERE_ASR2_API_SERVERS:-4}"
PREPROCESS_WORKERS="${COHERE_ASR2_PREPROCESS_WORKERS:-8}"
MAX_NUM_SEQS="${COHERE_ASR2_MAX_NUM_SEQS:-128}"
MAX_BATCHED_TOKENS="${COHERE_ASR2_MAX_BATCHED_TOKENS:-16384}"
GPU_MEM_UTIL="${COHERE_ASR2_GPU_MEM_UTIL:-0.25}"

start() {
  if [ ! -d "$MODEL_HOST" ]; then
    echo "model directory not found: $MODEL_HOST" >&2
    exit 1
  fi
  if docker ps --format "{{.Names}}" | grep -qx "$NAME"; then
    echo "$NAME is already running"
    return 0
  fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d \
    --name "$NAME" \
    --restart unless-stopped \
    --gpus "\"device=$GPU\"" \
    -p "$HOST:$PORT:8000" \
    -v "$MODEL_HOST:/models/cohere:ro" \
    -e VLLM_USE_V2_MODEL_RUNNER=1 \
    -e "VLLM_MAX_AUDIO_PREPROCESS_WORKERS=$PREPROCESS_WORKERS" \
    -e VLLM_MAX_AUDIO_DECODE_DURATION_S=4000 \
    -e VLLM_MAX_AUDIO_CLIP_FILESIZE_MB=700 \
    -e VLLM_MAX_AUDIO_DECODE_BYTES=536870912 \
    "$IMAGE" \
    /models/cohere \
    --served-model-name "$SERVED_NAME" \
    --trust-remote-code \
    --api-server-count "$API_SERVERS" \
    --max-num-seqs "$MAX_NUM_SEQS" \
    --max-num-batched-tokens "$MAX_BATCHED_TOKENS" \
    --gpu-memory-utilization "$GPU_MEM_UTIL" \
    --disable-uvicorn-access-log \
    --kernel-config '{"ir_op_priority":{"rms_norm":["vllm_c","native"],"fused_add_rms_norm":["vllm_c","native"]}}' \
    --compilation-config "{\"custom_ops\":[\"none\",\"+rotary_embedding\",\"+silu_and_mul\"],\"max_cudagraph_capture_size\":$MAX_NUM_SEQS,\"decode_cudagraph_capture_request_sizes\":[1,2,4,8,16,32,64,128]}" >/dev/null

  echo "Waiting for http://$HOST:$PORT/health ..."
  for i in $(seq 1 120); do
    code=$(curl -s -o /dev/null -w "%{http_code}" "http://$HOST:$PORT/health" || true)
    if [ "$code" = "200" ]; then
      echo "$NAME ready in ${i}s"
      return 0
    fi
    sleep 1
  done
  echo "$NAME did not become healthy within 120s" >&2
  docker logs --tail 40 "$NAME" >&2 || true
  exit 1
}

stop() {
  docker rm -f "$NAME" 2>/dev/null || echo "not running"
}

status() {
  docker ps -a --filter "name=^/${NAME}$" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
  curl -s -m 5 -o /dev/null -w "health: %{http_code}\n" "http://$HOST:$PORT/health" || true
  nvidia-smi --query-gpu=index,memory.used,memory.free,memory.total --format=csv,noheader -i "$GPU"
}

verify() {
  echo "--- /v1/models ---"
  curl -fsS -m 10 "http://$HOST:$PORT/v1/models"
  echo
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) status ;;
  verify) verify ;;
  *) echo "usage: $0 {start|stop|restart|status|verify}"; exit 2 ;;
esac
