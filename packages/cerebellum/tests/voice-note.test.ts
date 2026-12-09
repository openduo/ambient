// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

import { describe, expect, it, vi } from "vitest";

import type { AsrCallOptions, AsrResult } from "../src/asr/transcribe";
import {
  createVoiceNoteTranscriber,
  splitForAsr,
  VOICE_NOTE_CUT_FRAME_SAMPLES,
  VOICE_NOTE_MAX_PIECE_SAMPLES,
  type ClipDecoder
} from "../src/voice-note";

/** PCM of `samples` int16 samples, all `level` except a silent run at `[quietFrom, quietTo)`. */
function pcm(samples: number, level = 1000, quietFrom = -1, quietTo = -1): Buffer {
  const out = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    out.writeInt16LE(i >= quietFrom && i < quietTo ? 0 : level, i * 2);
  }
  return out;
}

function asr(text: string): AsrResult {
  return { text, words: [], latencyMs: 1 };
}

describe("splitForAsr", () => {
  it("leaves a clip within the bound whole", () => {
    expect(splitForAsr(pcm(100), 100, 10)).toHaveLength(1);
  });

  it("cuts at the quietest frame in the second half of each window", () => {
    // Bound 100 samples; the only silence is frame [70, 80), so the cut lands at its middle.
    const pieces = splitForAsr(pcm(150, 1000, 70, 80), 100, 10);
    expect(pieces.map((p) => p.length / 2)).toEqual([75, 75]);
  });

  it("never loses or duplicates a sample and keeps every piece within the bound", () => {
    const total = 1234;
    const pieces = splitForAsr(pcm(total), 100, 10);
    expect(pieces.reduce((n, p) => n + p.length / 2, 0)).toBe(total);
    for (const p of pieces) expect(p.length / 2).toBeLessThanOrEqual(100);
    for (const p of pieces.slice(0, -1)) expect(p.length / 2).toBeGreaterThanOrEqual(50);
  });

  it("uses the room segment bound and the contract's 20 ms frame", () => {
    expect(VOICE_NOTE_MAX_PIECE_SAMPLES).toBe(15 * 16000);
    expect(VOICE_NOTE_CUT_FRAME_SAMPLES).toBe(320);
  });
});

/** `samplesPerPacket` samples per packet; a packet starting with 0xff fails to decode. */
function decoder(samplesPerPacket: number, freed: { n: number }): ClipDecoder {
  return {
    decode: (packet) => (packet[0] === 0xff ? null : pcm(samplesPerPacket)),
    free: () => {
      freed.n += 1;
    }
  };
}

describe("createVoiceNoteTranscriber", () => {
  it("decodes the clip with its own decoder and requests plain JSON without word timestamps", async () => {
    const freed = { n: 0 };
    const transcribe = vi.fn<
      (wav: Buffer, seconds: number, call?: AsrCallOptions) => Promise<AsrResult>
    >(async () => asr("第一句。第二句。"));
    const run = createVoiceNoteTranscriber({
      openDecoder: async () => decoder(320, freed),
      transcribe
    });
    const outcome = await run([new Uint8Array([1]), new Uint8Array([2])]);
    expect(outcome).toEqual({ ok: true, text: "第一句。第二句。" });
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe.mock.calls[0]?.[1]).toBeCloseTo(0.04);
    expect(transcribe.mock.calls[0]?.[2]).toEqual({ wordTimestamps: false });
    expect(freed.n).toBe(1);
  });

  it("splits a clip longer than the ear accepts, dispatches pieces in parallel, and joins in order", async () => {
    let inflight = 0;
    let peakInflight = 0;
    const seconds: number[] = [];
    let nextIdx = 0;
    const run = createVoiceNoteTranscriber({
      // 1 s per packet, 40 packets = 40 s of audio.
      openDecoder: async () => decoder(16000, { n: 0 }),
      transcribe: async (_wav, audioSeconds) => {
        const myIdx = ++nextIdx;
        seconds.push(audioSeconds);
        inflight += 1;
        peakInflight = Math.max(peakInflight, inflight);
        // Resolve later pieces sooner to prove output preserves piece order, not completion order.
        await new Promise((r) => setTimeout(r, Math.max(1, (6 - myIdx) * 5)));
        inflight -= 1;
        return asr(`piece ${myIdx}`);
      }
    });
    const outcome = await run(Array.from({ length: 40 }, () => new Uint8Array([1])));
    expect(seconds.length).toBeGreaterThan(2);
    expect(peakInflight).toBe(seconds.length);
    for (const s of seconds) expect(s).toBeLessThanOrEqual(15);
    expect(seconds.reduce((a, b) => a + b, 0)).toBeCloseTo(40);
    expect(outcome).toEqual({
      ok: true,
      text: seconds.map((_, i) => `piece ${i + 1}`).join("\n")
    });
  });

  it("returns an empty transcript when the ear hears nothing", async () => {
    const run = createVoiceNoteTranscriber({
      openDecoder: async () => decoder(320, { n: 0 }),
      transcribe: async () => asr("")
    });
    expect(await run([new Uint8Array([1])])).toEqual({ ok: true, text: "" });
  });

  it("fails the whole clip when any piece fails, rather than return a transcript with a hole", async () => {
    let call = 0;
    const run = createVoiceNoteTranscriber({
      openDecoder: async () => decoder(16000, { n: 0 }),
      transcribe: async () => {
        if (++call === 2) throw new Error("ASR transcription failed — HTTP 500");
        return asr("ok");
      }
    });
    const outcome = await run(Array.from({ length: 40 }, () => new Uint8Array([1])));
    expect(outcome.ok).toBe(false);
    expect(outcome).toMatchObject({ reason: expect.stringContaining("HTTP 500") });
  });

  it("fails when no packet decodes, and frees the decoder", async () => {
    const freed = { n: 0 };
    const transcribe = vi.fn(async () => asr("x"));
    const run = createVoiceNoteTranscriber({
      openDecoder: async () => decoder(320, freed),
      transcribe
    });
    expect(await run([new Uint8Array([0xff])])).toEqual({
      ok: false,
      reason: "no decodable audio"
    });
    expect(transcribe).not.toHaveBeenCalled();
    expect(freed.n).toBe(1);
  });

  it("reports a decoder that cannot be built", async () => {
    const run = createVoiceNoteTranscriber({
      openDecoder: async () => {
        throw new Error("wasm");
      },
      transcribe: async () => asr("")
    });
    expect(await run([new Uint8Array([1])])).toMatchObject({ ok: false });
  });
});
