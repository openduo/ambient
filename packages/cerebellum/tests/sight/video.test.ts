// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── One room's video ──
 *
 * The capture master's H.264 chunks arrive as binary parts and are kept encoded and whole chains
 * only: a gap in the sequence numbers (modulo 2^32), or a delta whose chain the horizon pruned
 * away, ends the chain, drops what follows until the next key frame and asks for one, once;
 * `stream_reset` ends it without asking. Each connection runs one decoder from its first key frame:
 * every chunk goes in with a pts, every frame comes out as a JPEG named by that pts. A chain that
 * ends stops the decoder, and the next key frame starts a new one; so does a key frame of another
 * size, and nothing else (a rate change or a camera switch keeps it). Each rate segment is recorded
 * as a `video_rate` event. The decision picture is the decoded frame taken nearest the utterance's
 * end; a wait for it ends when the frame comes, when it can no longer come (stopped, skipped, aged
 * out) or at the judge's deadline. Clips are the video itself at its full frame rate, cut at a size
 * change. With ffmpeg: a real stream comes out frame by frame as it goes in, each frame with its own
 * pts, a frame the decoder cannot decode is skipped without moving the others, and a clip keeps
 * every frame at its capture time.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AmbientRateConfig,
  AmbientVideoCapture,
  AmbientVideoConfig,
  CereDownlinkFrame
} from "@openduo/ambient-protocol";

import { CAPTURE_RATE, VAD_HANGOVER_MS } from "../../src/perception-defaults";
import { createClipWriter, type ClipJob } from "../../src/sight/clip";
import type { SightConfig } from "../../src/sight/config";
import { createVideoRing, ivfOf, type VideoChunk } from "../../src/sight/ring";
import { createSightRoom } from "../../src/sight/room";
import { createSightStore } from "../../src/sight/store";
import {
  checkVideoTools,
  createFrameDecoderStart,
  createFramePairing,
  createJpegReader,
  createVideoFrames,
  decodeArgs,
  showinfoOf,
  type DecodedFrame,
  type FrameDecoderStart
} from "../../src/sight/video";
import { annexB, sendChunk, unAnnexB } from "./feed";

/** Midday UTC: the same local date on any host within eleven hours of UTC. */
const T0 = Date.parse("2026-10-29T12:00:00.000Z");
const FRAME = 40;
const VIDEO: AmbientVideoCapture = {
  codec: "avc1.42E01F",
  fps: 25,
  min_fps: 2,
  bitrate: 1_000_000,
  key_interval_ms: 2_000
};
const CONFIG: SightConfig = {
  rooms: new Set(["office"]),
  capture: { width: 1280, height: 720, video: VIDEO },
  decision: { width: 1280, height: 720 },
  freshMs: 1000,
  clipPreMs: 1000,
  clipPostMs: 1000,
  retentionDays: 30,
  sweepMs: 3_600_000,
  storeDir: "",
  ffmpegPath: "/usr/bin/false",
  ackPhrase: "嗯？",
  facingThreshold: 0.5,
  d1Url: "http://d1.test/v1/system_one",
  d1TimeoutMs: 300
};
const CODEC: AmbientVideoConfig = { width: 1280, height: 720 };
const UNDERSTAND_TIMEOUT_MS = 15_000;

/** A whole JPEG as far as the room reads one: start and end markers around a tag. */
function fakeJpeg(tag: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(tag), Buffer.from([0xff, 0xd9])]);
}

/** A decoder that records what it is given and makes frames when told, or at once. */
type FakeDecoder = {
  size: { width: number; height: number };
  written: Array<{ pts: number; data: string }>;
  stopped: boolean;
  /** Emit the frame of the `i`-th chunk written. */
  emit(i: number): void;
  /** Emit any frame. */
  send(frame: DecodedFrame): void;
  /** End by itself, as a dead ffmpeg does. */
  exit(reason: string): void;
};

function fakeDecoders(auto: boolean, size = { width: 1280, height: 720 }) {
  const decoders: FakeDecoder[] = [];
  const start: FrameDecoderStart = (streamSize, on) => {
    const frameOf = (w: { pts: number; data: string }): DecodedFrame => ({
      pts: w.pts,
      jpeg: fakeJpeg(`frame ${w.data}`),
      ...size
    });
    // As a real decoder: nothing is reported once it was stopped or has exited.
    let exited = false;
    const live = () => !d.stopped && !exited;
    const d: FakeDecoder = {
      size: streamSize,
      written: [],
      stopped: false,
      emit: (i) => void (live() && on.frame(frameOf(d.written[i]!))),
      send: (frame) => void (live() && on.frame(frame)),
      exit: (reason) => {
        if (!live()) return;
        exited = true;
        on.exit(reason);
      }
    };
    decoders.push(d);
    return {
      write(pts, data) {
        const w = { pts, data: unAnnexB(data).toString() };
        d.written.push(w);
        if (auto) on.frame(frameOf(w));
      },
      stop() {
        d.stopped = true;
      }
    };
  };
  return { decoders, start };
}

let root = "";
let clock = T0;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "sight-video-"));
  clock = T0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function build(
  over: {
    /** Frames come only when a test emits them. */
    manual?: boolean;
    config?: SightConfig;
    size?: { width: number; height: number };
  } = {}
) {
  const config = over.config ?? CONFIG;
  const store = createSightStore({ root, retentionDays: 30, sweepMs: 3_600_000, now: () => clock });
  const clips: ClipJob[] = [];
  const faced: string[] = [];
  const logs: string[] = [];
  const scaledBy: string[] = [];
  const sent: CereDownlinkFrame[] = [];
  const { decoders, start } = fakeDecoders(!over.manual, over.size);
  const room = createSightRoom({
    room: "office",
    config: { ...config, storeDir: root },
    understandTimeoutMs: UNDERSTAND_TIMEOUT_MS,
    store,
    facingCheck: async (file) => {
      faced.push(file);
      return 0.9;
    },
    writeClip: async (job) => void clips.push(job),
    scalePicture: async (input, s) => {
      scaledBy.push("scaler");
      return Buffer.from(`png ${s.width}x${s.height} of ${input.subarray(2, -2).toString()}`);
    },
    startDecoder: start,
    now: () => clock,
    onLog: (m) => void logs.push(m)
  });
  const conn = room.connect();
  conn.bind((frame) => void sent.push(frame));
  const settle = async () => {
    for (let i = 0; i < 10; i += 1) await new Promise<void>((r) => setImmediate(r));
    await store.flush();
  };
  return { room, conn, store, clips, faced, logs, decoders, scaledBy, sent, settle };
}

/**
 * One chunk as the channel sends it: binary parts of 8 payload bytes, the payload Annex B. A key
 * frame carries `config` and a rate config; a delta carries `rate` when given.
 */
function film(
  conn: ReturnType<typeof build>["conn"],
  seq: number,
  at: number,
  key: boolean,
  data: Buffer = Buffer.from(`chunk ${seq}`),
  config = CODEC,
  rate?: AmbientRateConfig
) {
  sendChunk(conn, {
    seq,
    at,
    key,
    data: annexB(data),
    ...(key ? { config } : {}),
    ...(rate ? { rate } : {})
  });
}

/**
 * Frames one apart from `from`, a key frame every key-frame interval as the edge sends them, each
 * received when it was taken.
 */
function filmRun(
  conn: ReturnType<typeof build>["conn"],
  from: number,
  frames: number,
  config = CODEC
) {
  const every = VIDEO.key_interval_ms / FRAME;
  for (let i = 0; i < frames; i += 1) {
    clock = from + i * FRAME;
    film(conn, i, clock, i % every === 0, undefined, config);
  }
}

function events(): Array<Record<string, unknown>> {
  const file = path.join(root, "2026-10-29", "office", "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Settles `p` without awaiting it: `pending`, or what it settled to. */
async function state<T>(p: Promise<T>): Promise<"pending" | { value: T } | { error: unknown }> {
  let result: "pending" | { value: T } | { error: unknown } = "pending";
  p.then(
    (value) => void (result = { value }),
    (error: unknown) => void (result = { error })
  );
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  return result;
}

describe("the decision frame", () => {
  it("is the frame taken nearest the utterance's end, already a JPEG when speech ends", async () => {
    const { conn, room, decoders, settle } = build();
    filmRun(conn, T0, 10);
    conn.down({ ev: "speech_start", utt_id: "u000001", at_ms: T0 - 500 });
    // 175 is 15 ms after the frame of 160 and 25 before the frame of 200.
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 175 });

    const { turnId, picture } = room.judge.request("u000001");
    expect(await picture).toEqual({
      at: T0 + 160,
      mime: "image/jpeg",
      base64: fakeJpeg("frame chunk 4").toString("base64")
    });
    expect(await room.judge.facing("u000001")).toMatchObject({ kind: "ok", pictureAt: T0 + 160 });
    // One decoder for the connection, every chunk in, each with its capture time as its pts.
    expect(decoders).toHaveLength(1);
    expect(decoders[0]!.size).toEqual({ width: 1280, height: 720 });
    expect(decoders[0]!.written.map((w) => w.pts)).toEqual(
      Array.from({ length: 10 }, (_, i) => i * FRAME)
    );
    await settle();
    const frame = `2026-10-29/office/frames/${T0 + 160}.jpg`;
    expect(readFileSync(path.join(root, frame))).toEqual(fakeJpeg("frame chunk 4"));
    expect(events().find((e) => e.type === "judge_request")).toMatchObject({
      turnId,
      picture: { at: T0 + 160, source: "video", seq: 4, frame, scaled: false }
    });
  });

  it("may be a frame taken after the end, when that one is nearer", async () => {
    const { conn, room } = build();
    filmRun(conn, T0, 10);
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 190 });
    expect((await room.judge.request("u000001").picture)?.at).toBe(T0 + 200);
  });

  it("is scaled for the judge and d1 when larger than the decision size", async () => {
    const { conn, room, faced, scaledBy, settle } = build({ size: { width: 1920, height: 1080 } });
    filmRun(conn, T0, 3, { ...CODEC, width: 1920, height: 1080 });
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 80 });
    expect(await room.judge.request("u000001").picture).toMatchObject({
      mime: "image/png",
      base64: Buffer.from("png 1280x720 of frame chunk 2").toString("base64")
    });
    await room.judge.facing("u000001");
    await settle();
    expect(scaledBy).toEqual(["scaler"]);
    expect(faced).toEqual([path.join(root, "2026-10-29/office/frames", `${T0 + 80}.png`)]);
    expect(events().find((e) => e.type === "judge_request")).toMatchObject({
      picture: { width: 1280, height: 720, scaled: true }
    });
  });

  it("is nothing when no frame is fresh", async () => {
    const { conn, room } = build();
    filmRun(conn, T0, 2);
    conn.down({ ev: "speech_end", utt_id: "u000002", at_ms: T0 + 9_000 });
    expect(room.judge.request("u000002").picture).toBeUndefined();
  });

  it("is waited for when not yet decoded, and comes when its decoder makes it", async () => {
    const { conn, room, decoders } = build({ manual: true });
    filmRun(conn, T0, 3);
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 80 });
    const picture = room.judge.request("u000001").picture!;
    expect(await state(picture)).toBe("pending");
    decoders[0]!.emit(0);
    decoders[0]!.emit(1);
    expect(await state(picture)).toBe("pending");
    decoders[0]!.emit(2);
    expect(await picture).toMatchObject({
      at: T0 + 80,
      base64: fakeJpeg("frame chunk 2").toString("base64")
    });
  });

  it("decoded before a gap, is still found after the gap stopped its decoder", async () => {
    const { conn, room, decoders } = build();
    filmRun(conn, T0, 3);
    film(conn, 9, T0 + 120, false); // a gap: the decoder stops
    expect(decoders[0]!.stopped).toBe(true);
    // Nothing picked the frame before the gap; it is still within the kept span.
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 80 });
    expect((await room.judge.request("u000001").picture)?.at).toBe(T0 + 80);
  });

  it("decoded by a decoder a new stream replaced, is still found", async () => {
    const { conn, room, decoders } = build();
    filmRun(conn, T0, 3);
    film(conn, 0, T0 + 120, true, undefined, { ...CODEC, width: 640, height: 360 });
    expect(decoders).toHaveLength(2);
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 60 });
    expect((await room.judge.request("u000001").picture)?.at).toBe(T0 + 40);
  });

  it("stays with its chunk once picked, after its decoder has stopped", async () => {
    const { conn, room, decoders } = build();
    filmRun(conn, T0, 3);
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 80 });
    film(conn, 9, T0 + 120, false); // a gap: the decoder stops
    expect(decoders[0]!.stopped).toBe(true);
    expect((await room.judge.request("u000001").picture)?.at).toBe(T0 + 80);
  });
});

describe("a frame that can no longer come", () => {
  async function without(room: ReturnType<typeof build>["room"], uttId: string) {
    expect(await room.judge.request(uttId).picture).toBeUndefined();
  }

  it("is skipped by the decoder: a later chunk's frame came out first", async () => {
    const { conn, room, decoders, logs, settle } = build({ manual: true });
    filmRun(conn, T0, 4);
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 40 });
    const picture = room.judge.request("u000001").picture!;
    decoders[0]!.emit(0);
    decoders[0]!.emit(2); // the frame of chunk 1 never came
    expect(await picture).toBeUndefined();
    // The skip moves nothing: the next frame is still its own chunk's.
    decoders[0]!.emit(3);
    conn.down({ ev: "speech_end", utt_id: "u000002", at_ms: T0 + 120 });
    expect(await room.judge.request("u000002").picture).toMatchObject({
      at: T0 + 120,
      base64: fakeJpeg("frame chunk 3").toString("base64")
    });
    await settle();
    expect(logs).toContain("sight video frame not decoded");
    expect(logs).toContain("sight frame not decoded, request sent without it");
    expect(events().find((e) => e.type === "judge_request")).toMatchObject({
      picture: null,
      reason: "frame not decoded"
    });
  });

  it("waited on a stopped decoder: a gap ends the chain", async () => {
    const { conn, room } = build({ manual: true });
    filmRun(conn, T0, 3);
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 80 });
    const picture = room.judge.request("u000001").picture!;
    film(conn, 9, T0 + 120, false);
    expect(await picture).toBeUndefined();
  });

  it("is not decoded within the judge's deadline, which resyncs the connection", async () => {
    const { conn, room, decoders, sent, settle } = build({ manual: true });
    filmRun(conn, T0, 3);
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 80 });
    const picture = room.judge.request("u000001").picture!;
    vi.advanceTimersByTime(UNDERSTAND_TIMEOUT_MS - 1);
    expect(await state(picture)).toBe("pending");
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(await picture).toBeUndefined();
    // The decoder is taken as stuck: stopped, a key frame asked for, the next one starts another.
    expect(decoders[0]!.stopped).toBe(true);
    expect(sent).toEqual([{ ev: "key_frame" }]);
    film(conn, 3, T0 + 120, false);
    expect(decoders).toHaveLength(1);
    film(conn, 4, T0 + 160, true);
    expect(decoders).toHaveLength(2);
    await settle();
    expect(events().find((e) => e.type === "key_frame_asked")).toMatchObject({
      reason: "frame not decoded in time"
    });
  });

  it("leaves no deadline behind once its frame came, or once it could no longer come", async () => {
    const { conn, room, decoders, sent } = build({ manual: true });
    filmRun(conn, T0, 4);
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 40 });
    conn.down({ ev: "speech_end", utt_id: "u000002", at_ms: T0 + 80 });
    const skipped = room.judge.request("u000001").picture!;
    const decoded = room.judge.request("u000002").picture!;
    decoders[0]!.emit(0);
    decoders[0]!.emit(2); // chunk 1 skipped, chunk 2 decoded
    expect(await skipped).toBeUndefined();
    expect((await decoded)?.at).toBe(T0 + 80);
    vi.advanceTimersByTime(UNDERSTAND_TIMEOUT_MS + 1);
    expect(sent).toEqual([]);
    expect(decoders[0]!.stopped).toBe(false);
  });

  it("aged out: decoded frames are kept FRESH_MS plus the hangover behind the newest", async () => {
    const { conn, room } = build();
    filmRun(conn, T0, 100);
    const newest = T0 + 99 * FRAME;
    const oldestKept = newest - (CONFIG.freshMs + VAD_HANGOVER_MS);
    // The utterance ends are within the freshness bound of these frames.
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: oldestKept });
    expect((await room.judge.request("u000001").picture)?.at).toBe(oldestKept);
    conn.down({ ev: "speech_end", utt_id: "u000002", at_ms: oldestKept - FRAME });
    await without(room, "u000002");
  });

  it("was in a decoder that exited, which is logged once; the next key frame starts another", async () => {
    const { conn, room, decoders, logs } = build({ manual: true });
    filmRun(conn, T0, 3);
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 80 });
    const picture = room.judge.request("u000001").picture!;
    decoders[0]!.exit("ffmpeg exited (1)");
    decoders[0]!.exit("ffmpeg exited (1)");
    expect(await picture).toBeUndefined();
    expect(logs.filter((l) => l === "sight video decoder exited")).toHaveLength(1);
    // Deltas go nowhere until the next key frame starts a decoder.
    film(conn, 3, T0 + 120, false);
    expect(decoders).toHaveLength(1);
    film(conn, 4, T0 + 160, true);
    expect(decoders).toHaveLength(2);
    expect(decoders[1]!.written).toEqual([{ pts: 0, data: "chunk 4" }]);
  });
});

describe("the decoder", () => {
  it("starts at the connection's first key frame and runs through later key frames", () => {
    const { conn, decoders } = build();
    film(conn, 7, T0, false);
    expect(decoders).toHaveLength(0);
    filmRun(conn, T0 + FRAME, 120);
    expect(decoders).toHaveLength(1);
    expect(decoders[0]!.written).toHaveLength(120);
  });

  it("stops at a gap and starts again at the key frame asked for", () => {
    const { conn, decoders, sent } = build();
    filmRun(conn, T0, 2);
    film(conn, 3, T0 + 120, false); // seq 2 never came
    expect(sent).toEqual([{ ev: "key_frame" }]);
    expect(decoders[0]!.stopped).toBe(true);
    film(conn, 4, T0 + 160, false);
    film(conn, 5, T0 + 200, true);
    film(conn, 6, T0 + 240, false);
    expect(decoders).toHaveLength(2);
    expect(decoders[1]!.written).toEqual([
      { pts: 0, data: "chunk 5" },
      { pts: 40, data: "chunk 6" }
    ]);
  });

  /** `sameSize` compares the size only: a rate change or a camera switch keeps the decoder. */
  it("keeps running through a rate change and a camera switch, which are not a new size", () => {
    const { conn, decoders, sent } = build();
    filmRun(conn, T0, 3);
    // A rate change rides a delta frame.
    film(conn, 3, T0 + 120, false, undefined, CODEC, { fps: 10, bitrate: 500_000 });
    // A camera switch is a key frame with another view.
    film(conn, 4, T0 + 220, true, undefined, { ...CODEC, view: "room" });
    film(conn, 5, T0 + 320, false);
    expect(decoders).toHaveLength(1);
    expect(decoders[0]!.stopped).toBe(false);
    expect(decoders[0]!.written).toHaveLength(6);
    expect(sent).toEqual([]);
  });

  it("starts again at a key frame of another size, with that size", () => {
    const { conn, decoders, sent } = build();
    filmRun(conn, T0, 3);
    const small = { ...CODEC, width: 640, height: 360 };
    film(conn, 0, T0 + 200, true, undefined, small);
    expect(sent).toEqual([]);
    expect(decoders[0]!.stopped).toBe(true);
    expect(decoders[1]!.size).toEqual({ width: 640, height: 360 });
    // A key frame of the same stream does not.
    film(conn, 1, T0 + 240, true, undefined, small);
    expect(decoders).toHaveLength(2);
  });

  it("starts again when the height alone changes: the size is width and height", () => {
    const { conn, decoders } = build();
    filmRun(conn, T0, 3);
    const taller = { ...CODEC, height: CODEC.height + 2 };
    film(conn, 0, T0 + 200, true, undefined, taller);
    expect(decoders[0]!.stopped).toBe(true);
    expect(decoders[1]!.size).toEqual({ width: CODEC.width, height: CODEC.height + 2 });
  });

  it("stops when the connection closes", () => {
    const { conn, decoders } = build();
    filmRun(conn, T0, 3);
    conn.close();
    expect(decoders[0]!.stopped).toBe(true);
  });

  it("gives each chunk a pts that only goes forward, even when the edge clock steps back", () => {
    const { conn, decoders } = build();
    film(conn, 0, T0 + 1_000, true);
    film(conn, 1, T0 + 1_040, false);
    film(conn, 2, T0 + 1_030, false);
    expect(decoders[0]!.written.map((w) => w.pts)).toEqual([0, 40, 41]);
  });
});

describe("decoded frames", () => {
  const chunk = (seq: number, at: number, key = seq === 0): VideoChunk => ({
    seq,
    at,
    recvAt: at,
    key,
    data: Buffer.from(`chunk ${seq}`),
    config: CODEC
  });

  it("are found by the pts their chunk went in with, not by their count", async () => {
    const { decoders, start } = fakeDecoders(false);
    const frames = createVideoFrames({ start, keepMs: 1_000 });
    const chunks = [0, 1, 2, 3].map((i) => chunk(i, T0 + i * FRAME));
    for (const c of chunks) frames.add(c);
    const waits = chunks.map((c) => frames.frameOf(c));
    // The decoder skips chunk 1: three frames come out, named 0, 80 and 120.
    for (const i of [0, 2, 3]) decoders[0]!.emit(i);
    expect((await waits[0])?.bytes).toEqual(fakeJpeg("frame chunk 0"));
    await expect(waits[1]).rejects.toThrow("skipped");
    expect((await waits[2])?.bytes).toEqual(fakeJpeg("frame chunk 2"));
    expect((await waits[3])?.bytes).toEqual(fakeJpeg("frame chunk 3"));
  });

  it("are dropped once older than the kept span behind the newest", async () => {
    const { decoders, start } = fakeDecoders(true);
    const frames = createVideoFrames({ start, keepMs: 100 });
    const chunks = [0, 1, 2, 3, 4].map((i) => chunk(i, T0 + i * FRAME));
    for (const c of chunks) frames.add(c);
    expect(decoders[0]!.written).toHaveLength(5);
    // The newest is at 160: 60 and later stay.
    await expect(frames.frameOf(chunks[1]!)).rejects.toThrow("not held");
    expect((await frames.frameOf(chunks[2]!)).at).toBe(T0 + 80);
  });

  it("stop the decoder and refuse every wait when stopped", async () => {
    const { decoders, start } = fakeDecoders(false);
    const frames = createVideoFrames({ start, keepMs: 1_000 });
    const c = chunk(0, T0);
    frames.add(c);
    const wait = frames.frameOf(c);
    frames.stop();
    await expect(wait).rejects.toThrow("stopped");
    expect(decoders[0]!.stopped).toBe(true);
    await expect(frames.frameOf(c)).rejects.toThrow("not held");
  });

  it("keep what a stopped decoder decoded, and drop it all when closed", async () => {
    const { decoders, start } = fakeDecoders(false);
    const frames = createVideoFrames({ start, keepMs: 1_000 });
    const [a, b] = [chunk(0, T0), chunk(1, T0 + FRAME)];
    frames.add(a);
    frames.add(b);
    decoders[0]!.emit(0);
    const waitB = frames.frameOf(b);
    frames.stop();
    await expect(waitB).rejects.toThrow("stopped");
    expect((await frames.frameOf(a)).at).toBe(T0);
    frames.close();
    await expect(frames.frameOf(a)).rejects.toThrow("not held");
  });

  it("stop a decoder that names a pts no chunk went in with, saying why", async () => {
    const logs: string[] = [];
    const { decoders, start } = fakeDecoders(false);
    const frames = createVideoFrames({ start, keepMs: 1_000, onLog: (m) => void logs.push(m) });
    const c = chunk(0, T0);
    frames.add(c);
    const wait = frames.frameOf(c);
    decoders[0]!.send({ pts: 7, jpeg: fakeJpeg("x"), width: 1, height: 1 });
    await expect(wait).rejects.toThrow("decoder sent pts 7, which no chunk went in with");
    expect(decoders[0]!.stopped).toBe(true);
    expect(logs).toEqual(["sight video decoder sent an unknown frame, stopped"]);
    // The next key frame starts another.
    frames.add(chunk(0, T0 + FRAME, true));
    expect(decoders).toHaveLength(2);
  });
});

describe("the decoder's output", () => {
  /** A minimal real JPEG layout: SOI, a frame header of `w` x `h`, a scan, EOI. */
  function jpegOf(w: number, h: number, scan: number[]): Buffer {
    const sof = [0xff, 0xc0, 0x00, 0x0b, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 1, 1, 0x11, 0];
    const sos = [0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0];
    return Buffer.from([0xff, 0xd8, ...sof, ...sos, ...scan, 0xff, 0xd9]);
  }

  it("is split into whole JPEGs however its bytes arrive, past stuffed and restart bytes", () => {
    const a = jpegOf(64, 48, [1, 0xff, 0x00, 2, 0xff, 0xd0, 3]);
    const b = jpegOf(32, 24, [0xff, 0x00, 0xff, 0xd9 - 2, 9]);
    const read = createJpegReader();
    const all = Buffer.concat([a, b]);
    const got = [];
    for (let i = 0; i < all.length; i += 3) got.push(...read(all.subarray(i, i + 3)));
    expect(got).toEqual([
      { jpeg: a, width: 64, height: 48 },
      { jpeg: b, width: 32, height: 24 }
    ]);
    expect(() => createJpegReader()(Buffer.from("not a jpeg"))).toThrow("not a JPEG");
  });

  it("pairs each showinfo line with its JPEG, and refuses a lost line", () => {
    const line = (n: number, pts: number) =>
      `[Parsed_showinfo_0 @ 0x1] n:${String(n).padStart(4)} pts:${String(pts).padStart(7)} pts_time:0\n`;
    expect(showinfoOf(line(3, 120))).toEqual({ n: 3, pts: 120 });
    expect(showinfoOf("[Parsed_showinfo_0 @ 0x1] config in time_base: 1/1000")).toBeNull();
    const pairing = createFramePairing();
    const j = jpegOf(8, 8, [1]);
    expect(pairing.stdout(j)).toEqual([]);
    const half = line(0, 1000);
    expect(pairing.stderr(half.slice(0, 20))).toEqual([]);
    expect(pairing.stderr(half.slice(20))).toEqual([{ pts: 1000, jpeg: j, width: 8, height: 8 }]);
    expect(pairing.stderr(line(1, 1040))).toEqual([]);
    expect(pairing.stdout(j)).toEqual([{ pts: 1040, jpeg: j, width: 8, height: 8 }]);
    expect(() => pairing.stderr(line(3, 1120))).toThrow("frame 3 came where 2 was due");
  });

  it("counts again from 0 when ffmpeg rebuilds its filter graph, and keeps showinfo out of errors", () => {
    const line = (n: number, pts: number) =>
      `[Parsed_showinfo_0 @ 0x1] n:${String(n).padStart(4)} pts:${String(pts).padStart(7)} pts_time:0\n`;
    const pairing = createFramePairing();
    const j = jpegOf(8, 8, [1]);
    for (const [n, pts] of [
      [0, 0],
      [1, 40],
      // A key frame with another colour range: the graph is rebuilt and its showinfo starts at 0.
      [0, 80],
      [1, 120]
    ] as const) {
      pairing.stderr(line(n, pts));
      pairing.stderr("[Parsed_showinfo_0 @ 0x1]   color_range:tv color_space:bt709\n");
    }
    const frames = [0, 1, 2, 3].flatMap(() => pairing.stdout(j));
    expect(frames.map((f) => f.pts)).toEqual([0, 40, 80, 120]);
    expect(() => pairing.stderr(line(3, 160))).toThrow("frame 3 came where 2 was due");
    pairing.stderr("[vist#0:0/h264 @ 0x2] Error while decoding\n");
    expect(pairing.tail()).toBe("[vist#0:0/h264 @ 0x2] Error while decoding\n");
  });
});

describe("the clip", () => {
  it("is the window's video at its full frame rate, from the key frame its first frame needs", () => {
    const { conn, clips } = build();
    filmRun(conn, T0 - 1_400, 125);
    conn.down({ ev: "speech_start", utt_id: "u000001", at_ms: T0 });
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 1_000 });
    clock = T0 + 1_000 + CONFIG.clipPostMs + 500;
    vi.runAllTimers();
    expect(clips).toHaveLength(1);
    const job = clips[0]!;
    const ats = job.video.map((c) => c.at);
    expect(job.video[0]!.key).toBe(true);
    expect(ats[0]).toBe(T0 - 1_400);
    expect(ats.at(-1)).toBeLessThanOrEqual(T0 + 1_000 + CONFIG.clipPostMs);
    expect(ats.at(-1)).toBeGreaterThan(T0 + 1_000 + CONFIG.clipPostMs - FRAME);
    expect(new Set(ats.slice(1).map((at, i) => at - ats[i]!))).toEqual(new Set([FRAME]));
  });
});

describe("the video ring", () => {
  const chunk = (seq: number, at: number, key: boolean, recvAt = at): VideoChunk => ({
    seq,
    at,
    recvAt,
    key,
    data: Buffer.from([seq]),
    config: CODEC
  });

  it("finds the nearest frame and a window's chunks", () => {
    const ring = createVideoRing();
    const all = [chunk(0, 0, true), chunk(1, 40, false), chunk(2, 80, true), chunk(3, 120, false)];
    for (const c of all) ring.add(c);
    expect(ring.nearest(100, 1000)).toBe(all[2]); // 20 from both: the earlier
    expect(ring.nearest(500, 100)).toBeNull();
    expect(ring.between(30, 90).map((c) => c.seq)).toEqual([0, 1, 2]);
    expect(ring.between(130, 200)).toEqual([]);
    ring.prune(100);
    expect(ring.size()).toBe(2);
  });

  it("is written to IVF with times relative to the first frame, always going forward", () => {
    const file = ivfOf([chunk(0, 1_000, true), chunk(1, 1_040, false), chunk(2, 1_030, false)]);
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const pts: number[] = [];
    for (let at = 32; at < file.length;) {
      pts.push(Number(view.getBigUint64(at + 4, true)));
      at += 12 + view.getUint32(at, true);
    }
    expect(pts).toEqual([0, 40, 41]);
  });
});

const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(
  (candidate) => existsSync(candidate)
);
const ffprobe = ffmpeg ? path.join(path.dirname(ffmpeg), "ffprobe") : undefined;

/**
 * A tiny real H.264 stream from libx264, Constrained Baseline as the edge encodes it, cut into
 * frames at its access unit delimiters, with each frame's kind read from its slice type.
 */
function realStream(
  frames: number,
  keyint: number,
  source = "testsrc=size=64x48:rate=25",
  extra: string[] = []
): { raw: Buffer; units: Buffer[] } {
  const raw = execFileSync(
    ffmpeg!,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      source,
      ...extra,
      "-frames:v",
      String(frames),
      "-c:v",
      "libx264",
      "-profile:v",
      "baseline",
      "-pix_fmt",
      "yuv420p",
      "-x264-params",
      `keyint=${keyint}:min-keyint=${keyint}:scenecut=0:aud=1`,
      "-f",
      "h264",
      "pipe:1"
    ],
    { maxBuffer: Infinity }
  );
  const starts: number[] = [];
  for (let i = 0; i + 4 < raw.length; i += 1) {
    if (raw[i] === 0 && raw[i + 1] === 0 && raw[i + 2] === 0 && raw[i + 3] === 1) {
      if ((raw[i + 4]! & 0x1f) === 9) starts.push(i);
    }
  }
  const units = starts.map((s, i) => raw.subarray(s, starts[i + 1] ?? raw.length));
  return { raw, units };
}

/** An ffmpeg that writes its pid to a file first, so a test can watch the process. */
async function pidWrapper() {
  const dir = mkdtempSync(path.join(tmpdir(), "sight-pid-"));
  const wrapper = path.join(dir, "ffmpeg");
  const pidFile = path.join(dir, "pid");
  writeFileSync(wrapper, `#!/bin/sh\necho $$ > "${pidFile}"\nexec "${ffmpeg!}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const pid = async () => {
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
    return Number(readFileSync(pidFile, "utf8").trim());
  };
  return { wrapper, pid, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Polls `done` until it holds or a few seconds pass. */
async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i += 1) await new Promise((r) => setTimeout(r, 20));
}

/** A frame is a key frame when it holds an IDR slice (NAL type 5). */
function holdsIdr(unit: Buffer): boolean {
  for (let i = 0; i + 4 < unit.length; i += 1) {
    if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1 && (unit[i + 3]! & 0x1f) === 5)
      return true;
  }
  return false;
}

describe.skipIf(!ffmpeg)("with ffmpeg", () => {
  beforeEach(() => vi.useRealTimers());

  const SMALL = { width: 64, height: 48 };

  /** Runs a real decoder; `frames` fills as frames come out. */
  function decoder(size = { width: 64, height: 48 }, ffmpegPath = ffmpeg!) {
    const frames: DecodedFrame[] = [];
    const exits: string[] = [];
    let waiting: (() => void) | null = null;
    const d = createFrameDecoderStart({ ffmpegPath })(size, {
      frame: (f) => {
        frames.push(f);
        waiting?.();
      },
      exit: (reason) => {
        exits.push(reason);
        waiting?.();
      }
    });
    /** Resolves once `count` frames have come out, or the decoder ended. */
    const until = (count: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (frames.length >= count || exits.length) {
            waiting = null;
            resolve();
          }
        };
        waiting = check;
        check();
      });
    return { d, frames, exits, until };
  }

  it("decodes each chunk to a JPEG as it goes in, named by the pts it went in with", async () => {
    // At 1280x720 a JPEG spans several pipe reads.
    const { units } = realStream(20, 10, "testsrc=size=1280x720:rate=25", [
      ...["-vf", "noise=alls=30:allf=t"]
    ]);
    // Irregular capture times: the pts read back must be the ones written, not a count.
    const pts = units.map((_, i) => 1_000 + i * FRAME + (i >= 10 ? 7 : 0));
    const { d, frames, exits, until } = decoder({ width: 1280, height: 720 });
    try {
      for (let i = 0; i < units.length; i += 1) {
        d.write(pts[i]!, units[i]!);
        // Each frame comes out before the next chunk goes in: the decoder holds none back.
        await until(i + 1);
        expect(frames).toHaveLength(i + 1);
      }
      expect(exits).toEqual([]);
      expect(frames.map((f) => f.pts)).toEqual(pts);
      for (const f of frames) {
        expect(f).toMatchObject({ width: 1280, height: 720 });
        expect(f.jpeg.length).toBeGreaterThan(64 * 1024);
        expect(f.jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
        expect(f.jpeg.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
      }
      // Byte for byte what the same arguments make of the whole stream at once.
      const chain: VideoChunk[] = units.map((data, i) => ({
        seq: i,
        at: pts[i]!,
        recvAt: 0,
        key: holdsIdr(data),
        data,
        config: { ...SMALL, width: 1280, height: 720 }
      }));
      const whole = spawnSync(ffmpeg!, decodeArgs(), { input: ivfOf(chain), maxBuffer: Infinity });
      const reference = createJpegReader()(whole.stdout);
      // Compared with Buffer.equals: a deep equality over megabytes is slow.
      expect(reference).toHaveLength(frames.length);
      expect(reference.every((r, i) => r.jpeg.equals(frames[i]!.jpeg))).toBe(true);
      // Frames differ: each JPEG is its own frame.
      expect(frames[12]!.jpeg.equals(frames[13]!.jpeg)).toBe(false);
    } finally {
      d.stop();
    }
  });

  /** A solid BT.709 stream of `frames` frames in colour range `range`, one GOP. */
  const solid = (range: "tv" | "pc", frames: number) =>
    realStream(frames, frames, "color=c=0x30C050:s=64x48", [
      ...["-vf", `scale=out_color_matrix=bt709:out_range=${range}`],
      ...["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"],
      ...["-color_range", range]
    ]);

  /** The centre pixel of an image, RGB, as this ffmpeg decodes it. */
  const centre = (format: "jpeg_pipe" | "png_pipe", image: Buffer) => {
    const at = 3 * (24 * 64 + 32);
    return [
      ...execFileSync(
        ffmpeg!,
        [
          ...["-hide_banner", "-loglevel", "error", "-f", format, "-i", "pipe:0"],
          ...["-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]
        ],
        { input: image }
      ).subarray(at, at + 3)
    ];
  };

  /** This ffmpeg's own PNG decode of a stream's first frame: the reference colours. */
  const pngOf = (raw: Buffer) =>
    execFileSync(
      ffmpeg!,
      [
        ...["-hide_banner", "-loglevel", "error", "-f", "h264", "-i", "pipe:0"],
        ...["-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"]
      ],
      { input: raw }
    );

  /** Per-channel distance: the largest difference over R, G and B. */
  const distance = (a: number[], b: number[]) => Math.max(...a.map((c, i) => Math.abs(c - b[i]!)));

  /** Within this of this ffmpeg's own PNG decode (rounding in the two conversions). */
  const SAME_COLOUR = 2;
  /** Read as BT.601 without the conversion, green is off by about 20. */
  const WRONG_MATRIX = 10;

  it("converts the stream's BT.709 colours to the JPEG's matrix and range", async () => {
    const { raw, units } = solid("tv", 1);
    const { d, frames, until } = decoder();
    try {
      d.write(0, units[0]!);
      await until(1);
    } finally {
      d.stop();
    }
    const reference = centre("png_pipe", pngOf(raw));
    expect(distance(centre("jpeg_pipe", frames[0]!.jpeg), reference)).toBeLessThanOrEqual(
      SAME_COLOUR
    );
    // The same chain without the conversion is far off: the test sees the matrix.
    const unconverted = spawnSync(
      ffmpeg!,
      decodeArgs().map((a) => (a.startsWith("showinfo") ? "showinfo=checksum=0" : a)),
      {
        input: ivfOf([{ seq: 0, at: 0, recvAt: 0, key: true, data: units[0]!, config: SMALL }]),
        maxBuffer: Infinity
      }
    ).stdout;
    expect(distance(centre("jpeg_pipe", unconverted), reference)).toBeGreaterThan(WRONG_MATRIX);
  });

  it("decodes every frame across a colour-range change, each named and coloured right", async () => {
    // Two GOPs in one stream: TV range, then full range. ffmpeg may rebuild its filter graph at the
    // change, which starts showinfo's count again; whether it does depends on its version.
    const tv = solid("tv", 10);
    const pc = solid("pc", 10);
    const units = [...tv.units, ...pc.units];
    const pts = units.map((_, i) => 1_000 + i * FRAME);
    const { d, frames, exits, until } = decoder();
    try {
      units.forEach((u, i) => d.write(pts[i]!, u));
      await until(units.length);
      expect(exits).toEqual([]);
      expect(frames.map((f) => f.pts)).toEqual(pts);
    } finally {
      d.stop();
    }
    expect(
      distance(centre("jpeg_pipe", frames[5]!.jpeg), centre("png_pipe", pngOf(tv.raw)))
    ).toBeLessThanOrEqual(SAME_COLOUR);
    expect(
      distance(centre("jpeg_pipe", frames[15]!.jpeg), centre("png_pipe", pngOf(pc.raw)))
    ).toBeLessThanOrEqual(SAME_COLOUR);
  });

  it("kills its ffmpeg when stopped", async () => {
    const { wrapper, pid, cleanup } = await pidWrapper();
    try {
      const { d, exits } = decoder(undefined, wrapper);
      const child = await pid();
      expect(alive(child)).toBe(true);
      d.stop();
      await waitFor(() => !alive(child));
      expect(alive(child)).toBe(false);
      expect(exits).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it("reports an ffmpeg killed mid-stream once, and rejects the waits it held", async () => {
    const { units } = realStream(3, 3);
    const { wrapper, pid, cleanup } = await pidWrapper();
    const logs: string[] = [];
    const frames = createVideoFrames({
      start: createFrameDecoderStart({ ffmpegPath: wrapper }),
      keepMs: 10_000,
      onLog: (m) => void logs.push(m)
    });
    const chunks: VideoChunk[] = units.map((data, i) => ({
      seq: i,
      at: T0 + i * FRAME,
      recvAt: 0,
      key: i === 0,
      data,
      config: SMALL
    }));
    try {
      frames.add(chunks[0]!);
      expect((await frames.frameOf(chunks[0]!)).at).toBe(T0);
      const child = await pid();
      // Frozen, it decodes nothing more: the next chunk's wait is still open when it dies.
      process.kill(child, "SIGSTOP");
      frames.add(chunks[1]!);
      const wait = frames.frameOf(chunks[1]!);
      process.kill(child, "SIGKILL");
      await expect(wait).rejects.toThrow("decoder exited");
      await new Promise((r) => setTimeout(r, 100));
      expect(logs).toEqual(["sight video decoder exited"]);
    } finally {
      frames.close();
      cleanup();
    }
  });

  it("skips a chunk it cannot decode, and every other frame keeps its own chunk", async () => {
    const { units } = realStream(8, 8);
    const ring = createVideoRing();
    const started = createFrameDecoderStart({ ffmpegPath: ffmpeg! });
    const frames = createVideoFrames({ start: started, keepMs: 10_000 });
    const chunks: VideoChunk[] = units.map((data, i) => ({
      seq: i,
      at: T0 + i * FRAME,
      recvAt: 0,
      key: i === 0,
      // Chunk 5 arrives as bytes that are not H.264: no frame comes of it.
      data: i === 5 ? Buffer.from("not h264 at all") : data,
      config: SMALL
    }));
    try {
      for (const c of chunks) {
        ring.add(c);
        frames.add(c);
      }
      const got = await Promise.allSettled(chunks.map((c) => frames.frameOf(c)));
      expect(got.map((g) => g.status)).toEqual([
        "fulfilled",
        "fulfilled",
        "fulfilled",
        "fulfilled",
        "fulfilled",
        "rejected",
        "fulfilled",
        "fulfilled"
      ]);
      // Every decoded frame carries its own chunk's capture time.
      got.forEach((g, i) => {
        if (g.status === "fulfilled") expect(g.value.at).toBe(T0 + i * FRAME);
      });
    } finally {
      frames.stop();
    }
  }, 15_000);

  it("reports an ffmpeg that cannot run, once", async () => {
    const exits: string[] = [];
    const d = createFrameDecoderStart({ ffmpegPath: path.join(tmpdir(), "no-such-ffmpeg") })(
      { width: 64, height: 48 },
      { frame: () => {}, exit: (reason) => void exits.push(reason) }
    );
    await new Promise((r) => setTimeout(r, 200));
    d.write(0, Buffer.from("x"));
    expect(exits).toHaveLength(1);
    expect(exits[0]).toContain("ENOENT");
  });

  it("reports nothing for a decoder it stopped", async () => {
    const { d, exits } = decoder();
    d.stop();
    await new Promise((r) => setTimeout(r, 200));
    expect(exits).toEqual([]);
  });

  it("remuxes a clip with every frame at its capture time, and the room's audio", async () => {
    const { units } = realStream(20, 10);
    // An irregular capture: frames 40 ms apart, then 100 ms apart (an edge falling behind).
    const times = units.map((_, i) => (i < 10 ? i * FRAME : 10 * FRAME + (i - 10) * 100));
    const video: VideoChunk[] = units.map((data, i) => ({
      seq: i,
      at: T0 + times[i]!,
      recvAt: 0,
      key: holdsIdr(data),
      data,
      config: { width: 64, height: 48 }
    }));
    const dir = mkdtempSync(path.join(tmpdir(), "sight-remux-"));
    try {
      const out = path.join(dir, "clips", "clip.mp4");
      const write = createClipWriter({
        ffmpegPath: ffmpeg!,
        scratchDir: path.join(dir, ".scratch"),
        startMs: 5_000
      });
      await write({
        video,
        audio: { startAt: T0 - 200, pcm: Buffer.alloc(32 * 3_000) },
        to: T0 + 2_000,
        out
      });
      const probe = (args: string[]) =>
        execFileSync(ffprobe!, ["-hide_banner", "-loglevel", "error", ...args, out], {
          encoding: "utf8"
        });
      const pts = probe([
        "-select_streams",
        "v",
        "-show_entries",
        "packet=pts_time",
        "-of",
        "csv=p=0"
      ])
        .trim()
        .split("\n")
        .map(Number);
      // The video starts 200 ms into the clip, after the audio's start.
      expect(pts.map((t) => Math.round(t * 1000) - 200)).toEqual(times);
      expect(
        probe(["-show_entries", "stream=codec_name", "-of", "csv=p=0"]).trim().split("\n")
      ).toEqual(["h264", "aac"]);
      execFileSync(ffmpeg!, ["-hide_banner", "-loglevel", "error", "-i", out, "-f", "null", "-"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("places the room's audio at its own time, after the video or before it", async () => {
    const { units } = realStream(30, 10);
    const video: VideoChunk[] = units.map((data, i) => ({
      seq: i,
      at: T0 + i * FRAME,
      recvAt: 0,
      key: holdsIdr(data),
      data,
      config: { width: 64, height: 48 }
    }));
    const dir = mkdtempSync(path.join(tmpdir(), "sight-remux-"));
    try {
      const write = createClipWriter({
        ffmpegPath: ffmpeg!,
        scratchDir: path.join(dir, ".scratch"),
        startMs: 5_000
      });
      for (const [audioAt, videoStartS, onsetMs] of [
        [T0 + 520, 0, 520],
        [T0 - 400, 0.4, 0]
      ] as const) {
        const out = path.join(dir, `video-${audioAt}.mp4`);
        await write({ video, audio: { startAt: audioAt, pcm: tone(1_000) }, to: T0 + 1_200, out });
        const what = `audio at ${audioAt - T0} ms`;
        expect(streamStart(out, "v"), what).toBeCloseTo(videoStartS, 3);
        expect(streamStart(out, "a"), what).toBe(0);
        expect(Math.abs(audioOnsetMs(out) - onsetMs), what).toBeLessThan(5);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes the start check of the decoder and the remux, and refuses an ffmpeg without them", () => {
    expect(() => checkVideoTools(ffmpeg!, { width: 1920, height: 1080 })).not.toThrow();
    expect(() => checkVideoTools(ffmpeg!, { width: 64, height: 48 })).not.toThrow();
    expect(() => checkVideoTools("/usr/bin/false", { width: 64, height: 48 })).toThrow();
  });

  it("refuses at start an ffmpeg that does not keep the frame's pts", () => {
    // An ffmpeg that moves its input's timestamps: the check's frame comes back at another pts.
    const dir = mkdtempSync(path.join(tmpdir(), "sight-pts-"));
    try {
      const wrapper = path.join(dir, "ffmpeg");
      writeFileSync(wrapper, `#!/bin/sh\nexec "${ffmpeg!}" -itsoffset 0.5 "$@"\n`);
      chmodSync(wrapper, 0o755);
      expect(() => checkVideoTools(wrapper, { width: 64, height: 48 })).toThrow("with its pts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** `ms` of a 1 kHz tone at half of full scale, as the room's audio (16 kHz mono s16le). */
function tone(ms: number): Buffer {
  const samples = (CAPTURE_RATE * ms) / 1000;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    pcm.writeInt16LE(
      Math.round(16_000 * Math.sin((2 * Math.PI * 1_000 * i) / CAPTURE_RATE)),
      i * 2
    );
  }
  return pcm;
}

/** Where a clip's audio becomes loud, ms from the clip's start: the tone's onset. */
function audioOnsetMs(file: string): number {
  const pcm = execFileSync(ffmpeg!, [
    ...["-v", "error", "-i", file, "-map", "0:a"],
    ...["-f", "s16le", "-ac", "1", "-ar", String(CAPTURE_RATE), "-"]
  ]);
  for (let i = 0; i < pcm.length / 2; i += 1) {
    if (Math.abs(pcm.readInt16LE(i * 2)) > 8_000) return (i * 1000) / CAPTURE_RATE;
  }
  return -1;
}

/** A stream's start time in a clip, s. */
function streamStart(file: string, stream: "v" | "a"): number {
  return Number(
    execFileSync(
      ffprobe!,
      ["-v", "error", "-select_streams", stream, "-show_entries", "stream=start_time"].concat([
        "-of",
        "csv=p=0",
        file
      ]),
      { encoding: "utf8" }
    ).trim()
  );
}
