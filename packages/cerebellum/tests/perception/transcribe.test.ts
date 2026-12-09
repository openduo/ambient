// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

import { describe, it, expect } from "vitest";
import { createAsrTranscriber } from "../../src/asr/transcribe";
import { ASR_TIMEOUT_MS } from "../../src/perception-defaults";

type Call = { url: string; init: RequestInit };

function fakeFetch(replies: (Response | Error)[]): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const fetchImpl = (async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: (init ?? {}) as RequestInit });
    const next = replies[i++];
    if (!next) throw new Error(`fetch called once too many (call ${i}); the stub has no reply`);
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function jsonReply(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

const URL_ = "http://127.0.0.1:30185/v1/audio/transcriptions";
const WAV = Buffer.from("RIFFxxxxWAVEfmt ");

describe("request shape", () => {
  it("sends verbose_json + word timestamps + default language=zh without prompt or output cap", async () => {
    const { fetchImpl, calls } = fakeFetch([
      jsonReply({
        text: "你好世界。",
        words: [
          { word: "你", start: 0.08, end: 0.24 },
          { word: "好", start: 0.24, end: 0.4 }
        ]
      })
    ]);
    const asr = createAsrTranscriber({ url: URL_, fetchImpl });
    await asr.transcribe(WAV, 2.0);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL_);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toBeUndefined();

    const form = calls[0]?.init.body as unknown as FormData;
    expect(form.get("model")).toBe("cohere");
    expect(form.get("language")).toBe("zh");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.getAll("timestamp_granularities[]")).toEqual(["word"]);
    expect(form.has("prompt")).toBe(false);
    expect(form.has("temperature")).toBe(false);
    expect(form.has("max_tokens")).toBe(false);
    expect(form.has("max_completion_tokens")).toBe(false);

    const file = form.get("file") as File;
    expect(file.name).toBe("audio.wav");
    expect(file.type).toBe("audio/wav");
    expect(file.size).toBe(WAV.byteLength);
  });

  it("supports plain json without word timestamps for voice notes", async () => {
    const { fetchImpl, calls } = fakeFetch([jsonReply({ text: "明早提醒我开会。" })]);
    const asr = createAsrTranscriber({ url: URL_, fetchImpl });
    const res = await asr.transcribe(WAV, 3.0, { wordTimestamps: false });

    const form = calls[0]?.init.body as unknown as FormData;
    expect(form.get("response_format")).toBe("json");
    expect(form.has("timestamp_granularities[]")).toBe(false);
    expect(res.text).toBe("明早提醒我开会。");
    expect(res.words).toEqual([]);
  });

  it("omits language when explicitly set to auto, and allows overriding model and language", async () => {
    const { fetchImpl, calls } = fakeFetch([
      jsonReply({ text: "hello" }),
      jsonReply({ text: "bonjour" })
    ]);
    const autoAsr = createAsrTranscriber({
      url: URL_,
      model: "whisper-v3",
      language: "auto",
      fetchImpl
    });
    await autoAsr.transcribe(WAV, 1.0);
    const form1 = calls[0]?.init.body as unknown as FormData;
    expect(form1.get("model")).toBe("whisper-v3");
    expect(form1.has("language")).toBe(false);

    const frAsr = createAsrTranscriber({ url: URL_, language: "fr", fetchImpl });
    await frAsr.transcribe(WAV, 1.0);
    const form2 = calls[1]?.init.body as unknown as FormData;
    expect(form2.get("language")).toBe("fr");
  });
});

describe("word timestamp parsing and hygiene", () => {
  it("parses valid words, clamps slight overrun to audioSeconds, and drops invalid/OOB words", async () => {
    const { fetchImpl } = fakeFetch([
      jsonReply({
        text: "  你好 world。 ",
        words: [
          { word: "你", start: -0.05, end: 0.24 },
          { word: "好", start: 0.24, end: 0.48 },
          { word: "", start: 0.48, end: 0.6 },
          { word: "bad-inverted", start: 0.8, end: 0.7 },
          { word: "world", start: 0.6, end: 1.08 },
          { word: "past-eof", start: 1.2, end: 1.8 }
        ]
      })
    ]);
    const asr = createAsrTranscriber({ url: URL_, fetchImpl });
    const r = await asr.transcribe(WAV, 1.0);

    expect(r.text).toBe("你好 world。");
    expect(r.words).toEqual([
      { word: "你", t0: 0, t1: 0.24 },
      { word: "好", t0: 0.24, t1: 0.48 },
      { word: "world", t0: 0.6, t1: 1.0 }
    ]);
  });

  it("treats empty text as silence with no words", async () => {
    const { fetchImpl } = fakeFetch([jsonReply({ text: "   ", words: [] })]);
    const asr = createAsrTranscriber({ url: URL_, fetchImpl });
    const r = await asr.transcribe(WAV, 2.0);
    expect(r.text).toBe("");
    expect(r.words).toEqual([]);
  });
});

describe("failures throw — no silent fallback", () => {
  it("HTTP error carries status and server body", async () => {
    const { fetchImpl } = fakeFetch([
      new Response("Invalid or unsupported audio file.", { status: 400 })
    ]);
    const asr = createAsrTranscriber({ url: URL_, fetchImpl });
    await expect(asr.transcribe(WAV, 2.0)).rejects.toThrow(
      /ASR transcription failed — HTTP 400: Invalid or unsupported audio file\./
    );
  });

  it("200 without a string text field fails loudly instead of looking like silence", async () => {
    for (const payload of [{ error: "model not loaded" }, { text: 42 }]) {
      const { fetchImpl } = fakeFetch([jsonReply(payload)]);
      const asr = createAsrTranscriber({ url: URL_, fetchImpl });
      await expect(asr.transcribe(WAV, 1.0)).rejects.toThrow(/without a string/);
    }
  });

  it("timeout aborts the request and throws", async () => {
    let aborted = false;
    const fetchImpl = (async (_url: unknown, init: unknown) => {
      const signal = (init as { signal?: AbortSignal }).signal;
      return await new Promise<Response>((_res, rej) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          rej(new Error("The operation was aborted"));
        });
      });
    }) as unknown as typeof fetch;

    const asr = createAsrTranscriber({ url: URL_, timeoutMs: 5, fetchImpl });
    await expect(asr.transcribe(WAV, 2.0)).rejects.toThrow(/ASR transcription failed/);
    expect(aborted).toBe(true);
  });

  it("defaults timeout to shared ASR_TIMEOUT_MS and measures latency via injected clock", async () => {
    expect(ASR_TIMEOUT_MS).toBe(15000);
    const ticks = [1000, 1156];
    let i = 0;
    const { fetchImpl } = fakeFetch([jsonReply({ text: "测试", words: [] })]);
    const asr = createAsrTranscriber({ url: URL_, fetchImpl, now: () => ticks[i++] ?? 1156 });
    const r = await asr.transcribe(WAV, 1.0);
    expect(r.latencyMs).toBe(156);
  });
});
