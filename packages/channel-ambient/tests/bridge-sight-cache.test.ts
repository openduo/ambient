// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── The room's camera cache ──
 *
 * Every relayed video chunk is kept, in one IVF segment per key frame, for the stream's retention,
 * and the pictures of each ingress (the labelled copy it carried and the raw picture of the same
 * moment, decoded from the video) for the key frames'. Each file
 * goes when its own time is up, counted from its write on the channel's clock, whether the room is
 * busy or idle and across a restart; nothing else in the directory is touched.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readIvf, type VideoChunk } from "@openduo/ambient-protocol";

import { buildCameraBlock } from "../src/bridge/room-context";
import { createSightCache, readSightCacheConfig, type SightCache } from "../src/bridge/sight-cache";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-10-30T08:00:00.000Z");
const b64 = (text: string) => Buffer.from(text).toString("base64");
/** An Annex B access unit: a start code and the text. */
const unit = (text: string) =>
  new Uint8Array(Buffer.concat([Buffer.from([0, 0, 1]), Buffer.from(text)]));
const SIZE = { width: 16, height: 16 };
const RATE = { fps: 2, bitrate: 1_200_000 };
/** A key frame captured at `at`, which starts a segment. */
const key = (at: number, text = "key", seq = 0): VideoChunk => ({
  key: true,
  seq,
  at,
  config: SIZE,
  rate: RATE,
  payload: unit(text)
});
/** A delta frame captured at `at`. */
const delta = (at: number, seq: number, text = "delta"): VideoChunk => ({
  key: false,
  seq,
  at,
  payload: unit(text)
});

describe("the sight: block of the kind config", () => {
  it("defaults to an hour of stream and a month of key frames", () => {
    expect(readSightCacheConfig(undefined)).toEqual({
      streamRetentionMs: HOUR,
      keyframeRetentionMs: 30 * DAY
    });
    expect(readSightCacheConfig({ sight: {} })).toEqual(readSightCacheConfig({}));
  });

  it("reads its values, and keeps the stream as long as collecting says while collecting", () => {
    const sight = {
      stream_retention_hours: 2,
      keyframe_retention_days: 7,
      collect_stream_retention_days: 14
    };
    expect(readSightCacheConfig({ sight })).toEqual({
      streamRetentionMs: 2 * HOUR,
      keyframeRetentionMs: 7 * DAY
    });
    for (const collect of ["on", true]) {
      expect(readSightCacheConfig({ sight: { ...sight, collect } }).streamRetentionMs).toBe(
        14 * DAY
      );
    }
    for (const collect of ["off", false]) {
      expect(readSightCacheConfig({ sight: { ...sight, collect } }).streamRetentionMs).toBe(
        2 * HOUR
      );
    }
  });

  it("refuses a value that is not one", () => {
    for (const sight of [
      { stream_retention_hours: 0 },
      { keyframe_retention_days: "30" },
      { collect_stream_retention_days: -1 },
      { collect: "yes" }
    ]) {
      expect(() => readSightCacheConfig({ sight }), JSON.stringify(sight)).toThrow("sight.");
    }
  });
});

describe("the camera block", () => {
  /** The kind doctrine explains the block, so it is only the tag. */
  it("names the capture time and the raw picture, and nothing else", () => {
    expect(buildCameraBlock({ at: T0, raw: "/r/k/1.png", explain: false })).toBe(
      '<ambient-camera at="2026-10-30T08:00:00.000Z" raw="/r/k/1.png"/>'
    );
  });

  it("says nothing of a raw picture it does not have, and escapes paths", () => {
    expect(buildCameraBlock({ at: T0, raw: null, explain: false })).toBe(
      '<ambient-camera at="2026-10-30T08:00:00.000Z"/>'
    );
    expect(buildCameraBlock({ at: T0, raw: '/r/"x"/1.jpg', explain: false })).toBe(
      '<ambient-camera at="2026-10-30T08:00:00.000Z" raw="/r/&quot;x&quot;/1.jpg"/>'
    );
  });

  /** A doctrine from before the block cannot explain it, so the block does. */
  it("explains itself for a room whose doctrine predates it", () => {
    expect(buildCameraBlock({ at: T0, raw: "/r/k/1.png", explain: true }).split("\n")).toEqual([
      '<ambient-camera at="2026-10-30T08:00:00.000Z" raw="/r/k/1.png">',
      "The attached picture is the room camera at that time, scaled down.",
      "Faces the cerebellum found are boxed and labelled: f<n> is an anonymous face id, and ? is a face too small or too turned to identify.",
      "raw is the same moment at full resolution, without labels: read it with your Read tool when you need detail.",
      "</ambient-camera>"
    ]);
    expect(buildCameraBlock({ at: T0, raw: null, explain: true }).split("\n")).toEqual([
      '<ambient-camera at="2026-10-30T08:00:00.000Z">',
      "The attached picture is the room camera at that time, scaled down.",
      "Faces the cerebellum found are boxed and labelled: f<n> is an anonymous face id, and ? is a face too small or too turned to identify.",
      "</ambient-camera>"
    ]);
  });
});

describe("the cache", () => {
  let dir = "";
  let clock = T0;
  const caches: SightCache[] = [];
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ambient-sight-"));
    clock = T0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    for (const c of caches.splice(0)) c.stop();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  let current: SightCache | null = null;

  /** Let the cache's file work finish: it runs on real I/O, not on the fake clock. */
  async function settle(): Promise<void> {
    await current?.settled();
    // The count at start is logged once both directories have finished.
    for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
  }

  /** What the decoder is asked: the segment through the frame, and the frame's index. */
  const decodes: Array<{ frames: number; index: number }> = [];

  function cache(
    config = { streamRetentionMs: HOUR, keyframeRetentionMs: 30 * DAY },
    freeSpace: (dir: string) => Promise<number> = async () => Number.MAX_SAFE_INTEGER
  ) {
    const logs: string[] = [];
    const details: Array<{ message: string; detail?: Record<string, unknown> }> = [];
    decodes.length = 0;
    const made = createSightCache({
      dir,
      config,
      now: () => clock,
      freeSpace,
      decodeFrame: async (ivf, index) => {
        decodes.push({ frames: readIvf(ivf)?.frames.length ?? -1, index });
        return Buffer.from(`raw frame ${index}`);
      },
      onLog: (message, detail) => {
        logs.push(message);
        details.push({ message, ...(detail ? { detail } : {}) });
      }
    });
    caches.push(made);
    current = made;
    made.start();
    const detailOf = (message: string) => details.find((d) => d.message === message)?.detail;
    return { cache: made, logs, detailOf };
  }

  /** Move the clock and fire whatever timers fall due, then let the file work finish. */
  async function advance(ms: number): Promise<void> {
    clock += ms;
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  }

  /** A file an earlier run left, written at `writtenAt`. */
  function leftover(file: string, writtenAt: number, body: string | Buffer = "old"): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
    utimesSync(file, writtenAt / 1000, writtenAt / 1000);
  }

  const day = "2026-10-30";
  const segmentFile = (at: number, d = day) => path.join(dir, "stream", d, `${at}.ivf`);
  /** A still picture an older channel kept in the stream. */
  const stillFile = (at: number, d = day) => path.join(dir, "stream", d, `${at}.jpg`);
  const keyFile = (at: number, suffix = ".png", d = day) =>
    path.join(dir, "keyframes", d, `${at}${suffix}`);
  /** The frames of a kept segment: each one's capture time and payload text. */
  const framesOf = (file: string) => {
    const bytes = readFileSync(file);
    const ivf = readIvf(bytes)!;
    return {
      size: { width: ivf.width, height: ivf.height },
      frames: ivf.frames.map((f) => [f.pts, bytes.subarray(f.start + 3, f.end).toString()])
    };
  };

  it("keeps the relayed video in one segment per key frame, owner-only, each frame at its capture time", async () => {
    const { cache: c } = cache();
    c.keepVideo(key(T0, "k0", 0));
    c.keepVideo(delta(T0 + 500, 1, "d1"));
    c.keepVideo(key(T0 + 1000, "k2", 2));
    await settle();
    expect(framesOf(segmentFile(T0))).toEqual({
      size: SIZE,
      frames: [
        [T0, "k0"],
        [T0 + 500, "d1"]
      ]
    });
    expect(framesOf(segmentFile(T0 + 1000)).frames).toEqual([[T0 + 1000, "k2"]]);
    expect(statSync(segmentFile(T0)).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(segmentFile(T0))).mode & 0o777).toBe(0o700);
  });

  it("ends a segment at a seq gap and keeps nothing until the next key frame", async () => {
    const { cache: c } = cache();
    c.keepVideo(key(T0, "k0", 0));
    c.keepVideo(delta(T0 + 500, 2, "after a gap"));
    c.keepVideo(delta(T0 + 1000, 3, "still after it"));
    c.keepVideo(key(T0 + 1500, "k4", 4));
    await settle();
    expect(framesOf(segmentFile(T0)).frames).toEqual([[T0, "k0"]]);
    expect(framesOf(segmentFile(T0 + 1500)).frames).toEqual([[T0 + 1500, "k4"]]);
  });

  /** `seq` is u32 and wraps: the successor of 0xFFFFFFFF is 0, which continues the segment. */
  it("checks the segment's seq continuity modulo 2^32, so a wrap is not a gap", async () => {
    const { cache: c } = cache();
    c.keepVideo(key(T0, "k", 0xfffffffe));
    c.keepVideo(delta(T0 + 500, 0xffffffff, "d1"));
    c.keepVideo(delta(T0 + 1000, 0, "d2"));
    c.keepVideo(delta(T0 + 1500, 1, "d3"));
    await settle();
    expect(framesOf(segmentFile(T0)).frames.map(([, text]) => text)).toEqual([
      "k",
      "d1",
      "d2",
      "d3"
    ]);
  });

  it("deletes each segment when its own retention is up, idle or not, and then its empty day", async () => {
    const { cache: c } = cache();
    c.keepVideo(key(T0, "a"));
    clock += 500;
    c.keepVideo(key(T0 + 500, "b"));
    clock -= 500;
    await settle();
    await advance(HOUR - 1);
    expect(existsSync(segmentFile(T0))).toBe(true);
    await advance(1);
    expect(existsSync(segmentFile(T0))).toBe(false);
    expect(existsSync(segmentFile(T0 + 500))).toBe(true);
    await advance(500);
    expect(existsSync(segmentFile(T0 + 500))).toBe(false);
    expect(existsSync(path.join(dir, "stream", day))).toBe(false);
  });

  it("counts retention from the write, whatever time the edge stamped the video with", async () => {
    const { cache: c } = cache();
    const past = T0 - 3 * DAY;
    const future = T0 + 10 * DAY;
    c.keepVideo(key(past, "stamped in the past"));
    c.keepVideo(key(future, "stamped in the future"));
    await settle();
    // Both sit in the folder of the day they were written, and neither went on arrival.
    expect(existsSync(segmentFile(past))).toBe(true);
    expect(existsSync(segmentFile(future))).toBe(true);
    await advance(HOUR - 1);
    expect(existsSync(segmentFile(past))).toBe(true);
    await advance(1);
    expect(existsSync(segmentFile(past))).toBe(false);
    expect(existsSync(segmentFile(future))).toBe(false);
  });

  /**
   * An older channel kept still pictures (`<at>.jpg`) in both directories. They are the
   * directories' own files, so they expire by their write time like any segment.
   */
  it("deletes what an earlier run left once its time is up, still pictures included, and nothing it does not own", async () => {
    const old = path.join(dir, "stream", "2026-10-29");
    leftover(path.join(old, `${T0 - 2 * HOUR}.jpg`), T0 - 2 * HOUR);
    leftover(path.join(old, `${T0 - 2 * HOUR}.ivf`), T0 - 2 * HOUR);
    leftover(path.join(old, `${T0 - 2 * HOUR}.ivf.part`), T0 - 2 * HOUR, "half");
    writeFileSync(path.join(old, "notes.txt"), "not a picture");
    // Stamped long ago by a skewed edge, written half an hour ago: it stays half an hour more.
    const skewed = segmentFile(T0 - 5 * DAY);
    leftover(skewed, T0 - HOUR / 2, "recent");
    leftover(keyFile(T0 - 31 * DAY, ".faces.jpg", "2026-09-29"), T0 - 31 * DAY);
    leftover(keyFile(T0 - 31 * DAY, ".jpg", "2026-09-29"), T0 - 31 * DAY);
    writeFileSync(path.join(dir, "stream", "README"), "kept");

    const { detailOf } = cache();
    await settle();
    expect(readdirSync(old)).toEqual(["notes.txt"]);
    expect(existsSync(skewed)).toBe(true);
    expect(detailOf("sight cache expired at start")).toEqual({ stream: 3, keyframes: 2 });
    await advance(HOUR / 2);
    expect(existsSync(skewed)).toBe(false);
    expect(existsSync(path.join(dir, "stream", "README"))).toBe(true);
  });

  it("logs at start how much more the stream grows at the rate it was written, against the free space", async () => {
    // 300 bytes in 3 files, the oldest written 2 minutes before start: 9000 bytes an hour.
    for (let i = 0; i < 3; i += 1) {
      leftover(segmentFile(T0 - i * 60_000), T0 - i * 60_000, Buffer.alloc(100));
    }
    const config = { streamRetentionMs: 30 * DAY, keyframeRetentionMs: 30 * DAY };
    const { detailOf } = cache(config, async () => 1_000_000);
    await settle();
    const expected = {
      dir: path.join(dir, "stream"),
      observed_files: 3,
      observed_bytes: 300,
      observed_ms: 120_000,
      bytes_per_hour: 9000,
      retention_hours: 720,
      projected_bytes: 6_480_000,
      growth_bytes: 6_479_700,
      free_bytes: 1_000_000
    };
    expect(detailOf("sight cache projected size")).toEqual(expected);
    expect(detailOf("sight cache projected growth exceeds the free disk space")).toEqual(expected);
  });

  it("measures the rate over the span the directory has been filling, not between two close writes", async () => {
    // Two writes 3 ms apart, 10 minutes before start, in two day folders.
    leftover(
      segmentFile(T0 - 10 * 60_000 - 3, "2026-10-29"),
      T0 - 10 * 60_000 - 3,
      Buffer.alloc(500)
    );
    leftover(segmentFile(T0 - 10 * 60_000), T0 - 10 * 60_000, Buffer.alloc(500));
    const { detailOf, logs } = cache(
      { streamRetentionMs: HOUR, keyframeRetentionMs: DAY },
      async () => 10_000
    );
    await settle();
    expect(detailOf("sight cache projected size")).toMatchObject({
      observed_files: 2,
      observed_bytes: 1000,
      observed_ms: 600_003,
      projected_bytes: 6000,
      growth_bytes: 5000
    });
    expect(logs).not.toContain("sight cache projected growth exceeds the free disk space");
  });

  it("projects nothing without a file to measure", async () => {
    const { logs } = cache();
    await settle();
    expect(logs).not.toContain("sight cache projected size");
  });

  it("reads the free space of the file system it is on", async () => {
    leftover(segmentFile(T0 - 60_000), T0 - 60_000);
    leftover(stillFile(T0), T0);
    const made = createSightCache({
      dir,
      config: { streamRetentionMs: HOUR, keyframeRetentionMs: DAY },
      now: () => clock,
      onLog: (message, detail) => {
        if (message === "sight cache projected size") free = detail?.free_bytes;
      }
    });
    let free: unknown;
    caches.push(made);
    current = made;
    made.start();
    await settle();
    expect(free).toBeGreaterThan(0);
  });

  it("logs a run of failed writes once, and the count when writing works again", async () => {
    const { cache: c, logs, detailOf } = cache();
    // A file where the stream directory goes: every write fails.
    writeFileSync(path.join(dir, "stream"), "in the way");
    for (let i = 0; i < 3; i += 1) c.keepVideo(key(T0 + i));
    await settle();
    expect(logs.filter((m) => m === "sight stream video not kept")).toHaveLength(1);
    rmSync(path.join(dir, "stream"));
    c.keepVideo(key(T0 + 3));
    await settle();
    expect(detailOf("sight stream video kept again")).toEqual({ failed: 3 });
    // A new run of failures is logged again.
    rmSync(path.join(dir, "stream"), { recursive: true });
    writeFileSync(path.join(dir, "stream"), "in the way");
    c.keepVideo(key(T0 + 4));
    await settle();
    expect(logs.filter((m) => m === "sight stream video not kept")).toHaveLength(2);
  });

  it("leaves no partial file behind when a write fails", async () => {
    const { cache: c } = cache();
    // A directory where the segment goes: the temporary is written, the rename fails.
    mkdirSync(path.join(segmentFile(T0), "inside"), { recursive: true });
    c.keepVideo(key(T0));
    await settle();
    expect(readdirSync(path.join(dir, "stream", day))).toEqual([`${T0}.ivf`]);
  });

  it("keeps an ingress's labelled copy and the raw picture of the same moment, decoded from its segment", async () => {
    const { cache: c } = cache();
    c.keepVideo(key(T0, "k0", 0));
    c.keepVideo(delta(T0 + 500, 1));
    c.keepVideo(delta(T0 + 1000, 2));
    const kept = await c.keepKeyframe({ at: T0 + 500, mime: "image/jpeg", data: b64("labelled") });
    expect(kept).toEqual({
      labelled: keyFile(T0 + 500, ".faces.jpg"),
      raw: keyFile(T0 + 500)
    });
    expect(readFileSync(kept.labelled, "utf8")).toBe("labelled");
    expect(readFileSync(kept.raw!, "utf8")).toBe("raw frame 1");
    // The decoder reads the segment from its key frame through the frame.
    expect(decodes).toEqual([{ frames: 2, index: 1 }]);
    expect(statSync(kept.labelled).mode & 0o777).toBe(0o600);
  });

  it("finds the raw picture of a skewed time, in a segment written the day before", async () => {
    const { cache: c } = cache({ streamRetentionMs: DAY, keyframeRetentionMs: 30 * DAY });
    const at = T0 + 5 * DAY;
    clock = Date.parse("2026-10-29T23:59:59.000Z");
    c.keepVideo(key(at));
    await settle();
    clock = Date.parse("2026-10-30T00:00:01.000Z");
    const kept = await c.keepKeyframe({ at, mime: "image/jpeg", data: b64("labelled") });
    expect(kept.raw).toBe(keyFile(at));
    expect(readFileSync(kept.raw!, "utf8")).toBe("raw frame 0");
    expect(existsSync(segmentFile(at, "2026-10-29"))).toBe(true);
  });

  it("keeps the labelled copy alone when the stream has no frame of that moment", async () => {
    const { cache: c } = cache();
    c.keepVideo(key(T0));
    expect(await c.keepKeyframe({ at: T0 + 7, mime: "image/jpeg", data: b64("labelled") })).toEqual(
      { labelled: keyFile(T0 + 7, ".faces.jpg"), raw: null }
    );
  });

  it("keeps key frames for their own retention, after the stream they came from is gone", async () => {
    const { cache: c } = cache();
    c.keepVideo(key(T0));
    await c.keepKeyframe({ at: T0, mime: "image/jpeg", data: b64("labelled") });
    await advance(HOUR);
    expect(existsSync(segmentFile(T0))).toBe(false);
    expect(existsSync(keyFile(T0))).toBe(true);
    await advance(30 * DAY - HOUR);
    expect(existsSync(keyFile(T0))).toBe(false);
    expect(existsSync(keyFile(T0, ".faces.jpg"))).toBe(false);
  });

  it("keeps the stream for the collection retention while collecting", async () => {
    const { cache: c } = cache({ streamRetentionMs: 30 * DAY, keyframeRetentionMs: 30 * DAY });
    c.keepVideo(key(T0));
    await settle();
    await advance(29 * DAY);
    expect(existsSync(segmentFile(T0))).toBe(true);
    await advance(DAY);
    expect(existsSync(segmentFile(T0))).toBe(false);
  });

  it("keeps nothing it could not name by its capture time", async () => {
    const { cache: c, logs } = cache();
    c.keepVideo(key(1.5));
    await expect(c.keepKeyframe({ at: -1, mime: "image/jpeg", data: b64("a") })).rejects.toThrow();
    expect(logs).toContain("sight picture time cannot name a file, not kept");
    expect(existsSync(path.join(dir, "stream"))).toBe(false);
  });
});
