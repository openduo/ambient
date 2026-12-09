> **Reference implementation.** This directory provides one compatible implementation of the ears service contract (`docs/service-contracts.md`). Replace it with any OpenAI-compatible `/v1/audio/transcriptions` server that returns `verbose_json` with word timestamps (`timestamp_granularities[]=word`).

# Ears: Cohere Transcribe 2.0

Pure speech-to-text with 80 ms per-character/per-word CTC forced alignment over standard OpenAI `/v1/audio/transcriptions`. Speaker attribution is strictly decoupled: `packages/cerebellum/src/asr/transcribe.ts` reads `text` and `words[]`, and `packages/cerebellum/src/diarize/word-assign.ts` maps words directly onto the streaming diarizer's tracks (`services/diarizer`).

|                |                                                                                         |
| -------------- | --------------------------------------------------------------------------------------- |
| model          | `CohereLabs/cohere-transcribe-2.0-vllm` (2B, Apache-2.0), weights 4.02 GiB              |
| container      | `vllm/vllm-openai:cohere-asr-v2`                                                        |
| served as      | `cohere` on `127.0.0.1:30185`                                                           |
| install root   | `$COHERE_ASR2_ROOT`, default `/opt/ambient/cohere-asr2`                                 |
| GPU memory     | ~12.8 GiB at `--gpu-memory-utilization 0.15`, ~20.2 GiB at `0.25` (96 GiB `sm_90` card) |
| audio accepted | 16 kHz mono s16le WAV                                                                   |

## Install

Download the weights once (ModelScope mirror or HuggingFace) and pull the container image:

```bash
COHERE_ASR2_ROOT=/opt/ambient/cohere-asr2 ./install.sh
```

Environment overrides for `install.sh`:

- `COHERE_ASR2_IMAGE` (default `vllm/vllm-openai:cohere-asr-v2`; set a mirror prefix if needed)
- `COHERE_ASR2_MODEL_SOURCE` (`huggingface` or `modelscope`, default `huggingface`)
- `COHERE_ASR2_MODEL_ID` (default `CohereLabs/cohere-transcribe-2.0-vllm`)

## Run

```bash
COHERE_ASR2_ROOT=/opt/ambient/cohere-asr2 ./service_ctl.sh start   # blocks until /health is 200 (~50 s cold)
./service_ctl.sh status                                             # container + health + GPU memory
./service_ctl.sh verify                                             # GET /v1/models
./service_ctl.sh restart
./service_ctl.sh stop
./smoke.sh path/to/16k-mono.wav [zh]
```

## Serving flags (tuned on one `sm_90` 96 GiB card)

| flag / env                               | default                  | rationale                                                                                                                                              |
| ---------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--gpu-memory-utilization`               | `0.25`                   | Reserves ~14.8 GiB KV cache (7,568 blocks) on a 96 GiB card while leaving >70 GiB free; lower to `0.15` (~12.8 GiB resident) on a smaller card         |
| `--api-server-count`                     | `4`                      | Removes single-uvicorn multipart/audio preprocessing bottleneck under high multi-room concurrency (cuts `c=64` short-clip p50 by 40%: 314 ms → 189 ms) |
| `VLLM_MAX_AUDIO_PREPROCESS_WORKERS`      | `8`                      | Audio decode + Mel feature workers per API server (32 total with 4 API servers)                                                                        |
| `--max-num-seqs`                         | `128`                    | Maximum concurrent sequences scheduled by EngineCore                                                                                                   |
| `--max-num-batched-tokens`               | `16384`                  | Encoder batch budget (~37 audio items); raising to `32768` doubled activation memory and degraded every concurrency point                              |
| `decode_cudagraph_capture_request_sizes` | `[1,2,4,8,16,32,64,128]` | Full decode CUDA graphs across the entire operating concurrency range                                                                                  |

## API fact: always pass `language`

Cohere Transcribe 2.0's CTC word aligner splits CJK text character-by-character only when `language` is in `{zh, ja}` (`_NO_SPACE_LANGS`). Omitting `language` collapses an entire Chinese sentence into a single word timestamp span. The cerebellum passes `AMBIENT_ASR_LANGUAGE` (default `zh`).
