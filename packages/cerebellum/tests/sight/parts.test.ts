// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── Sight's video from the cerebellum link ──
 *
 * The camera's chunks arrive as binary parts, joined by the protocol's `VideoPartReassembler`
 * (the golden vectors' cerebellum section runs through it here). The chain continues when `seq`
 * follows by one modulo 2^32; `stream_reset` ends it and stops the decoder without asking for a key
 * frame; each rate segment ends in one `video_rate` event; and a clip holds one size.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LIVE_MAX_FRAME_BYTES,
  MEDIA_KIND_VIDEO,
  VideoPartReassembler,
  type CereDownlinkFrame,
  type VideoPartStep
} from "@openduo/ambient-protocol";

import type { ClipJob } from "../../src/sight/clip";
import type { SightConfig } from "../../src/sight/config";
import { createVideoRing, type VideoChunk } from "../../src/sight/ring";
import { createSightRoom } from "../../src/sight/room";
import { createSightStore } from "../../src/sight/store";
import type { FrameDecoderStart } from "../../src/sight/video";
import { annexB, partsOf, sendChunk } from "./feed";

/** Midday UTC: the same local date on any host within eleven hours of UTC. */
const T0 = Date.parse("2026-10-29T12:00:00.000Z");
const FRAME = 40;
const SIZE = { width: 1280, height: 720 };
const CONFIG: SightConfig = {
  rooms: new Set(["office"]),
  capture: {
    ...SIZE,
    video: { codec: "avc1.42E01F", fps: 25, min_fps: 2, bitrate: 1_000_000, key_interval_ms: 2000 }
  },
  decision: SIZE,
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

let root = "";
let clock = T0;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "sight-parts-"));
  clock = T0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function build() {
  const store = createSightStore({ root, retentionDays: 30, sweepMs: 3_600_000, now: () => clock });
  const decoders: Array<{ size: { width: number; height: number }; stopped: boolean }> = [];
  const start: FrameDecoderStart = (size, on) => {
    const d = { size, stopped: false };
    decoders.push(d);
    return {
      write: (pts) => {
        if (!d.stopped) on.frame({ pts, jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), ...size });
      },
      stop: () => void (d.stopped = true)
    };
  };
  const clips: ClipJob[] = [];
  const sent: CereDownlinkFrame[] = [];
  const room = createSightRoom({
    room: "office",
    config: { ...CONFIG, storeDir: root },
    understandTimeoutMs: 15_000,
    store,
    facingCheck: async () => 0.9,
    writeClip: async (job) => void clips.push(job),
    scalePicture: async (input) => input,
    startDecoder: start,
    now: () => clock
  });
  const conn = room.connect();
  conn.bind((frame) => void sent.push(frame));
  const film = (
    seq: number,
    at: number,
    key: boolean,
    over: { size?: { width: number; height: number }; fps?: number } = {}
  ) => {
    clock = at;
    return sendChunk(conn, {
      seq,
      at,
      key,
      data: annexB(Buffer.from(`chunk ${seq}`)),
      ...(key ? { config: over.size ?? SIZE } : {}),
      ...(over.fps !== undefined ? { rate: { fps: over.fps, bitrate: 1_000_000 } } : {})
    });
  };
  const events = async () => {
    for (let i = 0; i < 10; i += 1) await new Promise<void>((r) => setImmediate(r));
    await store.flush();
    const file = path.join(root, "2026-10-29", "office", "events.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  return { room, conn, decoders, clips, sent, film, events };
}

// ── The golden vectors ──

type Step = { audio?: string; chunk?: Record<string, unknown>; dropped?: string; discarded?: true };
type CereCase = {
  name: string;
  link: "cerebellum";
  frames: string[];
  steps: Step[];
  max_chunk_bytes?: number;
};

const vectors = JSON.parse(
  readFileSync(
    path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "../../../ambient-protocol/test-vectors/camera-v1.json"
    ),
    "utf8"
  )
) as { defaults: { max_chunk_bytes: number }; cases: Array<{ link: string } & CereCase> };

/**
 * Every cerebellum case whose bound is sight's own, `LIVE_MAX_FRAME_BYTES`. The two cases with a
 * bound of a few bytes pin the reassembler's bound check; sight's bound is fixed, and its check per
 * part is tested in room.test.ts.
 */
const cereCases = vectors.cases.filter(
  (c): c is CereCase =>
    c.link === "cerebellum" &&
    (c.max_chunk_bytes ?? vectors.defaults.max_chunk_bytes) === LIVE_MAX_FRAME_BYTES
);

describe("the golden vectors through sight's reassembly", () => {
  it("cover the cerebellum section", () => {
    expect(cereCases.length).toBeGreaterThan(30);
  });

  it.each(cereCases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const steps: VideoPartStep[] = [];
    const push = VideoPartReassembler.prototype.push;
    vi.spyOn(VideoPartReassembler.prototype, "push").mockImplementation(function (
      this: VideoPartReassembler,
      frame: Uint8Array
    ) {
      const step = push.call(this, frame);
      steps.push(step);
      return step;
    });
    const { conn } = build();
    c.frames.forEach((hex, i) => {
      const frame = new Uint8Array(Buffer.from(hex, "hex"));
      const want = c.steps[i]!;
      // The server dispatches by byte 0: only a video part reaches sight.
      if (frame[0] !== MEDIA_KIND_VIDEO) {
        expect(want.chunk, `${i}`).toBeUndefined();
        return;
      }
      const before = steps.length;
      const answer = conn.videoPart(frame);
      // A dropped part is reported for the bad-frame log; a discard alone is not.
      expect(answer, `${i}`).toBe(want.dropped ?? null);
      expect(steps.length).toBe(before + 1);
      const step = steps.at(-1)!;
      expect(step.dropped, `${i}`).toBe(want.dropped);
      expect(step.discarded, `${i}`).toBe(want.discarded);
      if (want.chunk) {
        expect(step.chunk?.seq, `${i}`).toBe(want.chunk.seq);
        expect(step.chunk?.key, `${i}`).toBe(want.chunk.key);
        expect(Buffer.from(step.chunk!.payload).toString("hex"), `${i}`).toBe(want.chunk.payload);
      } else {
        expect(step.chunk, `${i}`).toBeUndefined();
      }
    });
  });
});

// ── The chain ──

describe("the chain", () => {
  /** `seq` is u32: the successor of 0xFFFFFFFF is 0, which continues the chain. */
  it("continues across a seq wrap, modulo 2^32: no gap, no key frame asked", () => {
    const { film, decoders, sent } = build();
    film(0xfffffffe, T0, true);
    film(0xffffffff, T0 + FRAME, false);
    film(0, T0 + 2 * FRAME, false);
    film(1, T0 + 3 * FRAME, false);
    expect(sent).toEqual([]);
    expect(decoders).toHaveLength(1);
    expect(decoders[0]!.stopped).toBe(false);
  });

  it("ends at a seq gap and asks for a key frame once", () => {
    const { film, decoders, sent } = build();
    film(0, T0, true);
    film(2, T0 + FRAME, false);
    film(3, T0 + 2 * FRAME, false);
    expect(sent).toEqual([{ ev: "key_frame" }]);
    expect(decoders[0]!.stopped).toBe(true);
  });

  /** A new capture master starts with a key frame: `stream_reset` ends the chain without asking. */
  it("ends on stream_reset and stops the decoder, without asking for a key frame", () => {
    const { conn, film, decoders, sent } = build();
    film(0, T0, true);
    film(1, T0 + FRAME, false);
    conn.up({ ev: "stream_reset" });
    expect(decoders[0]!.stopped).toBe(true);
    expect(sent).toEqual([]);
    // The new master's first key frame starts a new decoder.
    film(0, T0 + 2 * FRAME, true);
    expect(decoders).toHaveLength(2);
    expect(sent).toEqual([]);
  });

  /**
   * The old master's ask went to its own connection. When the new master's first key frame is
   * cut, its next delta asks again rather than waiting a key interval.
   */
  it("asks the new master for a key frame after stream_reset, though the old master was asked", () => {
    const { conn, film, sent } = build();
    film(0, T0, true);
    film(1, T0 + FRAME, false);
    film(3, T0 + 3 * FRAME, false); // seq 2 never came: the old master is asked
    expect(sent).toEqual([{ ev: "key_frame" }]);
    conn.up({ ev: "stream_reset" });
    // The new master's first key frame is cut: its first part arrives, the next chunk interrupts it.
    const cut = partsOf(
      {
        key: true,
        seq: 0,
        at: T0 + 4 * FRAME,
        config: SIZE,
        rate: { fps: 25, bitrate: 1_000_000 },
        payload: new Uint8Array(annexB(Buffer.from("cut key frame")))
      },
      4
    );
    expect(conn.videoPart(cut[0]!)).toBeNull();
    film(1, T0 + 5 * FRAME, false);
    expect(sent).toEqual([{ ev: "key_frame" }, { ev: "key_frame" }]);
  });

  /** A chunk the channel cut ends at `stream_reset`: its later parts start nothing. */
  it("drops the chunk in progress on stream_reset", () => {
    const { conn, room } = build();
    const cut = partsOf(
      {
        key: true,
        seq: 0,
        at: T0,
        config: SIZE,
        rate: { fps: 25, bitrate: 1_000_000 },
        payload: new Uint8Array(annexB(Buffer.from("cut by a seat change")))
      },
      4
    );
    expect(conn.videoPart(cut[0]!)).toBeNull();
    conn.up({ ev: "stream_reset" });
    expect(conn.videoPart(cut[1]!)).toBe("part_order");
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 });
    expect(room.judge.request("u000001").picture).toBeUndefined();
  });
});

// ── The rate record ──

describe("the rate record", () => {
  it("writes one video_rate event per rate segment, with declared and measured rates", async () => {
    const { film, events } = build();
    // Segment 1: a key frame declaring 25 fps and 4 deltas without a rate config, 40 ms apart.
    film(0, T0, true, { fps: 25 });
    for (let i = 1; i <= 4; i += 1) film(i, T0 + i * FRAME, false);
    // Segment 2: a delta declares 10 fps; two frames 100 ms apart.
    film(5, T0 + 260, false, { fps: 10 });
    film(6, T0 + 360, false);
    // A key frame redeclares the rate and ends segment 2.
    film(7, T0 + 460, true, { fps: 10 });
    const rates = (await events()).filter((e) => e.type === "video_rate");
    expect(rates).toEqual([
      expect.objectContaining({
        first_at: T0,
        declared_fps: 25,
        frames: 5,
        span_ms: 160,
        measured_fps: 25
      }),
      expect.objectContaining({
        first_at: T0 + 260,
        declared_fps: 10,
        frames: 2,
        span_ms: 100,
        measured_fps: 10
      })
    ]);
  });

  it("ends a segment with its chain (a gap, stream_reset) and with the connection", async () => {
    const { conn, film, events } = build();
    film(0, T0, true, { fps: 25 });
    film(1, T0 + FRAME, false);
    film(5, T0 + 5 * FRAME, false); // a gap
    film(6, T0 + 6 * FRAME, true, { fps: 25 });
    conn.up({ ev: "stream_reset" });
    film(0, T0 + 10 * FRAME, true, { fps: 20 });
    conn.close();
    const rates = (await events()).filter((e) => e.type === "video_rate");
    expect(rates.map((e) => [e.first_at, e.declared_fps, e.frames])).toEqual([
      [T0, 25, 2],
      [T0 + 6 * FRAME, 25, 1],
      [T0 + 10 * FRAME, 20, 1]
    ]);
  });

  /** The measured rate is written as computed, unrounded. */
  it("writes a fractional measured rate exactly", async () => {
    const { conn, film, events } = build();
    film(0, T0, true, { fps: 25 });
    film(1, T0 + 30, false);
    film(2, T0 + 70, false);
    conn.close();
    const [rate] = (await events()).filter((e) => e.type === "video_rate");
    expect(rate).toMatchObject({ frames: 3, span_ms: 70 });
    expect(rate!.measured_fps).toBe(2000 / 70);
  });

  /** One frame, or frames with no time between them, have no measured rate. */
  it("leaves the measured rate out when a segment has one frame", async () => {
    const { conn, film, events } = build();
    film(0, T0, true, { fps: 25 });
    conn.close();
    const [rate] = (await events()).filter((e) => e.type === "video_rate");
    expect(rate).toMatchObject({ frames: 1, span_ms: 0 });
    expect(rate).not.toHaveProperty("measured_fps");
  });
});

// ── The clip ──

describe("a clip across a size change", () => {
  const chunk = (seq: number, at: number, key: boolean, size = SIZE): VideoChunk => ({
    seq,
    at,
    recvAt: at,
    key,
    data: Buffer.from([seq]),
    config: size
  });
  const PORTRAIT = { width: 720, height: 1280 };

  /**
   * One IVF header carries one size, so the clip is cut at the change; no re-encode. The part kept
   * holds the window's end: the room nearest the turn.
   */
  it("is cut at the change and keeps the part with the window's end, so it holds one size", () => {
    const ring = createVideoRing();
    const all = [
      chunk(0, 0, true),
      chunk(1, 40, false),
      chunk(2, 80, true, PORTRAIT),
      chunk(3, 120, false, PORTRAIT)
    ];
    for (const c of all) ring.add(c);
    expect(ring.between(0, 200).map((c) => c.seq)).toEqual([2, 3]);
    // A window that ends before the change keeps its own size.
    expect(ring.between(0, 40).map((c) => c.seq)).toEqual([0, 1]);
    // Two changes: the last size wins.
    const twice = createVideoRing();
    for (const c of [...all, chunk(4, 160, true), chunk(5, 200, false)]) twice.add(c);
    expect(twice.between(0, 200).map((c) => c.seq)).toEqual([4, 5]);
    // A key frame of the same size does not cut.
    const same = createVideoRing();
    for (const c of [chunk(0, 0, true), chunk(1, 40, false), chunk(2, 80, true)]) same.add(c);
    expect(same.between(0, 200).map((c) => c.seq)).toEqual([0, 1, 2]);
  });

  it("reaches the clip writer cut, through the room", () => {
    const { conn, film, clips } = build();
    film(0, T0, true);
    film(1, T0 + FRAME, false);
    film(2, T0 + 2 * FRAME, true, { size: { width: 720, height: 1280 } });
    film(3, T0 + 3 * FRAME, false);
    conn.down({ ev: "speech_start", utt_id: "u000001", at_ms: T0 });
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 3 * FRAME });
    vi.runAllTimers();
    expect(clips).toHaveLength(1);
    expect(clips[0]!.video.map((c) => c.seq)).toEqual([2, 3]);
    expect(new Set(clips[0]!.video.map((c) => `${c.config.width}x${c.config.height}`))).toEqual(
      new Set(["720x1280"])
    );
  });
});
