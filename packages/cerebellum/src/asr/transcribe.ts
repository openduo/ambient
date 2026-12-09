// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * Standard OpenAI `/v1/audio/transcriptions` client (Cohere Transcribe 2.0 reference server).
 *
 * Returns transcript text and word-level timestamps `[t0, t1]` in seconds (80 ms CTC forced
 * alignment on Cohere Transcribe 2.0 when `language` is passed). Speaker attribution is strictly
 * decoupled: `diarize/word-assign.ts` maps words onto the streaming diarizer's tracks.
 */
import { ASR_TIMEOUT_MS } from "../perception-defaults";

/** One word with `[t0, t1]` in seconds from the start of the submitted clip, clamped to real audio. */
export type AsrWord = {
  word: string;
  t0: number;
  t1: number;
};

export type AsrResult = {
  text: string;
  words: AsrWord[];
  latencyMs: number;
};

export type AsrCallOptions = {
  /**
   * Request word-level timestamps (`response_format=verbose_json` +
   * `timestamp_granularities[]=word`). Defaults to `true`. Set `false` when no diarizer runs
   * (e.g. voice notes) to use plain `response_format=json`.
   */
  wordTimestamps?: boolean;
};

export type AsrOptions = {
  /** Full `/v1/audio/transcriptions` route. **Required.** */
  url: string;
  /** Served model name. Defaults to `cohere`. */
  model?: string;
  /**
   * ISO-639-1 language sent in the `language` form field. Defaults to `"zh"`.
   * On Cohere Transcribe 2.0, `language=zh` (or `ja`) enables 80 ms per-character CTC alignment;
   * omitting it collapses CJK sentences into a single span. Pass `"auto"` to omit the field.
   */
  language?: string;
  /** Hard-failure deadline in ms. Defaults to `ASR_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Injected only for tests (the network is fully stubbed); unset in production. */
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export type AsrTranscriber = {
  /**
   * Transcribe one 16 kHz mono s16le WAV.
   * `audioSeconds` is the caller's true duration, used to validate and clamp word timestamps.
   */
  transcribe(wav: Buffer, audioSeconds: number, call?: AsrCallOptions): Promise<AsrResult>;
};

function clamp(value: number, hi: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  return value > hi ? hi : value;
}

type RawWord = {
  word?: unknown;
  start?: unknown;
  end?: unknown;
};

function parseWords(raw: unknown, audioSeconds: number): AsrWord[] {
  if (!Array.isArray(raw)) return [];
  const words: AsrWord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as RawWord;
    if (typeof entry.word !== "string" || entry.word.trim() === "") continue;
    if (typeof entry.start !== "number" || typeof entry.end !== "number") continue;
    if (!Number.isFinite(entry.start) || !Number.isFinite(entry.end)) continue;
    if (entry.end <= entry.start) continue;
    if (entry.end <= 0 || entry.start >= audioSeconds) continue;
    const t0 = clamp(entry.start, audioSeconds);
    const t1 = clamp(entry.end, audioSeconds);
    if (t1 <= t0) continue;
    words.push({ word: entry.word, t0, t1 });
  }
  return words;
}

export function createAsrTranscriber(options: AsrOptions): AsrTranscriber {
  const url = options.url;
  const model = options.model ?? "cohere";
  const language = options.language ?? "zh";
  const timeoutMs = options.timeoutMs ?? ASR_TIMEOUT_MS;
  const doFetch = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;

  async function post(
    wav: Buffer,
    wordTimestamps: boolean
  ): Promise<{ text: string; words?: unknown }> {
    const form = new FormData();
    form.set("model", model);
    // Filename and type are load-bearing: the server loads the part through soundfile.
    form.set("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
    if (language && language.toLowerCase() !== "auto") {
      form.set("language", language);
    }
    if (wordTimestamps) {
      form.set("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "word");
    } else {
      form.set("response_format", "json");
    }

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      // No Content-Type header: fetch writes the multipart boundary itself.
      const res = await doFetch(url, { method: "POST", body: form, signal: ctl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
      const body = (await res.json()) as { text?: unknown; words?: unknown };
      /**
       * A 200 without a string `text` field is a schema failure, not silence. An empty string
       * remains valid no-speech output.
       */
      if (typeof body.text !== "string") {
        throw new Error(
          `asr 200 without a string \`text\` field: ${JSON.stringify(body).slice(0, 160)}`
        );
      }
      return { text: body.text, words: body.words };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async transcribe(wav: Buffer, audioSeconds: number, call?: AsrCallOptions): Promise<AsrResult> {
      const wordTimestamps = call?.wordTimestamps ?? true;
      const started = now();
      let body: { text: string; words?: unknown };
      try {
        body = await post(wav, wordTimestamps);
      } catch (err) {
        throw new Error(`ASR transcription failed — ${String((err as Error)?.message || err)}`);
      }
      const text = body.text.trim();
      const words = wordTimestamps && text !== "" ? parseWords(body.words, audioSeconds) : [];
      return { text, words, latencyMs: now() - started };
    }
  };
}
