// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── One room's sight ──
 *
 * The decision picture is the decoded frame taken nearest the utterance's end and no further than
 * the freshness bound, scaled down to the decision size when it was captured larger; every
 * utterance gets a clip of its window; the event log joins frames, clips, requests and decisions by
 * id; and nothing is kept past the room's horizon. Video arrives as binary parts; a malformed part
 * drops its chunk and is reported for the bad-frame log, a cut chunk is not.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BINARY_DROP_LOG_EVERY,
  LIVE_MAX_FRAME_BYTES,
  type CereDownlinkFrame
} from "@openduo/ambient-protocol";

import {
  ASR_TIMEOUT_MS,
  VAD_HANGOVER_MS,
  VAD_MAX_SEGMENT_MS,
  VAD_PREROLL_MS
} from "../../src/perception-defaults";
import type { ClipJob } from "../../src/sight/clip";
import type { SightConfig } from "../../src/sight/config";
import { createSightRoom, parentOf } from "../../src/sight/room";
import type { PictureSize } from "../../src/sight/scale";
import { createSightStore } from "../../src/sight/store";
import { annexB, instantDecoders, jpegOf, partsOf, pictureSender, RATE } from "./feed";

/** Midday UTC: the same local date on any host within eleven hours of UTC. */
const T0 = Date.parse("2026-10-29T12:00:00.000Z");

const CONFIG: SightConfig = {
  rooms: new Set(["office"]),
  capture: {
    width: 1280,
    height: 720,
    video: { codec: "avc1.42E01F", fps: 25, min_fps: 2, bitrate: 1_000_000, key_interval_ms: 2000 }
  },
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

let root = "";
let clock = T0;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "sight-room-"));
  clock = T0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function build(
  over: {
    facing?: (p: string) => Promise<number>;
    scale?: (jpeg: Buffer, size: PictureSize) => Promise<Buffer>;
  } = {}
) {
  const store = createSightStore({ root, retentionDays: 30, sweepMs: 3_600_000, now: () => clock });
  flushStore = () => store.flush();
  const clips: ClipJob[] = [];
  const faced: string[] = [];
  const logs: string[] = [];
  const scaled: PictureSize[] = [];
  const room = createSightRoom({
    room: "office",
    config: { ...CONFIG, storeDir: root },
    understandTimeoutMs: 15_000,
    store,
    facingCheck: async (file) => {
      faced.push(file);
      return (await over.facing?.(file)) ?? 0.9;
    },
    writeClip: async (job) => void clips.push(job),
    startDecoder: instantDecoders().start,
    scalePicture: async (input, size) => {
      scaled.push(size);
      return over.scale
        ? over.scale(input, size)
        : Buffer.from(`png ${size.width}x${size.height} of ${input.subarray(2, -2).toString()}`);
    },
    now: () => clock,
    onLog: (m) => void logs.push(m)
  });
  const conn = room.connect();
  return { room, conn, store, clips, faced, logs, scaled };
}

/** `body` between the JPEG start and end markers: the frame the decoder double makes of it. */
const jpeg = (body: Buffer) => jpegOf(body);

const senders = new WeakMap<object, ReturnType<typeof pictureSender>>();

/** One frame of the room: a key frame the decoder double decodes to `jpeg(bytes)` at `shape`. */
function picture(
  conn: ReturnType<typeof build>["conn"],
  _id: string,
  at: number,
  bytes: Buffer,
  shape: PictureSize = { width: 1280, height: 720 }
) {
  let send = senders.get(conn);
  if (!send) senders.set(conn, (send = pictureSender(conn)));
  send(at, bytes, shape);
}

const down = (conn: ReturnType<typeof build>["conn"], frame: CereDownlinkFrame) => conn.down(frame);

function events(): Array<Record<string, unknown>> {
  const file = path.join(root, "2026-10-29", "office", "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

let flushStore: () => Promise<void> = async () => {};

/** Let the store's writes finish: frames and clips first, then every event line. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise<void>((r) => setImmediate(r));
  await flushStore();
}

describe("the decision picture", () => {
  it("is the newest picture taken at or before the utterance's end, within the freshness bound", async () => {
    const { conn, room, scaled } = build();
    picture(conn, "p1", T0 + 500, Buffer.from("first-jpeg"));
    picture(conn, "p2", T0 + 1500, Buffer.from("second-jpeg"));
    picture(conn, "p3", T0 + 2500, Buffer.from("after-the-end"));
    down(conn, { ev: "speech_start", utt_id: "u000001", at_ms: T0 });
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 2000 });

    const request = room.judge.request("u000001");
    expect(await request.picture).toEqual({
      at: T0 + 1500,
      mime: "image/jpeg",
      base64: jpeg(Buffer.from("second-jpeg")).toString("base64")
    });
    // A split row belongs to its segment.
    expect((await room.judge.request("u000001.2").picture)?.at).toBe(T0 + 1500);
    // It fits the decision size: sent as captured.
    expect(scaled).toEqual([]);
  });

  it("is scaled down to the decision size when captured larger, once for the judge and d1", async () => {
    const { conn, room, scaled, faced } = build();
    picture(conn, "p1", T0 + 1500, Buffer.from("big"), { width: 1920, height: 1080 });
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 2000 });
    // Started at the utterance's end, before anything asks for it, once its frame is decoded.
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(scaled).toEqual([{ width: 1280, height: 720 }]);

    const facing = await room.judge.facing("u000001");
    const { turnId, picture: sent } = room.judge.request("u000001");
    const png = Buffer.from("png 1280x720 of big");
    expect(await sent).toEqual({
      at: T0 + 1500,
      mime: "image/png",
      base64: png.toString("base64")
    });
    expect(scaled).toHaveLength(1);
    await settle();

    const frame = `2026-10-29/office/frames/${T0 + 1500}.png`;
    expect(facing).toMatchObject({ kind: "ok", frame });
    expect(faced).toEqual([path.join(root, frame)]);
    expect(readFileSync(path.join(root, frame))).toEqual(png);
    expect(events().find((e) => e.type === "judge_request")).toMatchObject({
      turnId,
      picture: { frame, bytes: png.length, width: 1280, height: 720, scaled: true }
    });
  });

  it("keeps the captured shape inside the decision size", async () => {
    const { conn, room, scaled } = build();
    picture(conn, "p1", T0, Buffer.from("tall"), { width: 1440, height: 1080 });
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 10 });
    await room.judge.request("u000001").picture;
    expect(scaled).toEqual([{ width: 960, height: 720 }]);
  });

  it("goes without the picture, and says why, when scaling fails", async () => {
    const { conn, room, logs } = build({
      scale: async () => {
        throw new Error("ffmpeg scale failed");
      }
    });
    picture(conn, "p1", T0, Buffer.from("big"), { width: 1920, height: 1080 });
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 10 });
    expect(await room.judge.request("u000001").picture).toBeUndefined();
    expect(await room.judge.facing("u000001")).toMatchObject({ kind: "failed" });
    await settle();
    expect(events().find((e) => e.type === "judge_request")).toMatchObject({
      picture: null,
      reason: "picture not scaled"
    });
    expect(logs).toContain("sight picture not scaled, request sent without it");
  });

  it("is absent when the newest one is older than the bound, and the request says why", async () => {
    const { conn, room } = build();
    picture(conn, "p1", T0, Buffer.from("old"));
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + CONFIG.freshMs + 1 });
    expect(room.judge.request("u000001").picture).toBeUndefined();
    expect(room.judge.request("u000009").picture).toBeUndefined();
    await settle();
    expect(
      events()
        .filter((e) => e.type === "judge_request")
        .map((e) => e.reason)
    ).toEqual(["no fresh picture", "utterance end unknown"]);
  });

  it("is written once and named in the event log, relative to the store", async () => {
    const { conn, room } = build();
    picture(conn, "p1", T0 + 1500, Buffer.from("jpeg"));
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 2000 });
    const { turnId, picture: sent } = room.judge.request("u000001");
    await sent;
    const facing = await room.judge.facing("u000001");
    await settle();

    const frame = `2026-10-29/office/frames/${T0 + 1500}.jpg`;
    expect(readFileSync(path.join(root, frame))).toEqual(jpeg(Buffer.from("jpeg")));
    expect(facing).toMatchObject({ kind: "ok", p: 0.9, pictureAt: T0 + 1500, frame });
    expect(events().find((e) => e.type === "judge_request")).toMatchObject({
      turnId,
      carrier: "u000001",
      picture: { at: T0 + 1500, frame, bytes: 8, width: 1280, height: 720, scaled: false }
    });
  });
});

describe("the video parts", () => {
  const key = (seq: number, at: number, text: string) => ({
    key: true,
    seq,
    at,
    config: { width: 1280, height: 720 },
    rate: RATE,
    payload: new Uint8Array(annexB(Buffer.from(text)))
  });

  /** A malformed part drops the chunk in progress; the session logs the rule it returns. */
  it("drops the chunk in progress on a malformed part, and every part until the next part 0", () => {
    const { conn, room } = build();
    const parts = partsOf(key(0, T0, "a whole key frame"));
    expect(parts.length).toBeGreaterThan(2);
    expect(conn.videoPart(parts[0]!)).toBeNull();
    // Part 2 where part 1 was due.
    expect(conn.videoPart(parts[2]!)).toBe("part_order");
    expect(conn.videoPart(parts[1]!)).toBe("part_order");
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 10 });
    expect(room.judge.request("u000001").picture).toBeUndefined();
    // The next chunk is taken whole.
    for (const part of partsOf(key(1, T0 + 20, "next"))) expect(conn.videoPart(part)).toBeNull();
    expect(room.judge.request("u000001").picture).toBeDefined();
  });

  /** A part 0 that interrupts an incomplete chunk ends a chunk the channel cut: no bad frame. */
  it("takes a part 0 that interrupts an incomplete chunk as a cut, not as a bad frame", async () => {
    const { conn, room } = build();
    const cut = partsOf(key(0, T0, "cut short by the channel"));
    expect(conn.videoPart(cut[0]!)).toBeNull();
    const next = partsOf(key(1, T0 + 40, "whole"));
    expect(next.map((part) => conn.videoPart(part))).toEqual(next.map(() => null));
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 40 });
    expect(await room.judge.request("u000001").picture).toMatchObject({ at: T0 + 40 });
  });

  /** The bound is checked at every part: the chunk is dropped at the part that passes it. */
  it("drops a chunk whose parts pass the frame size bound", () => {
    const { conn } = build();
    const big = key(0, T0, "x".repeat(LIVE_MAX_FRAME_BYTES));
    const answers = partsOf(big, 64 * 1024).map((part) => conn.videoPart(part));
    expect(answers.filter((a) => a === "chunk_too_large")).toHaveLength(1);
  });

  /** One constant rate-limits every binary drop log; the room only reports, the session logs. */
  it("reports each drop, so the session's log can count them with the shared constant", () => {
    const { conn } = build();
    const part = partsOf(key(0, T0, "a whole key frame"))[1]!;
    const answers = Array.from({ length: BINARY_DROP_LOG_EVERY }, () => conn.videoPart(part));
    expect(answers.every((a) => a === "part_order")).toBe(true);
  });
});

describe("the facing check", () => {
  it("fails closed, with its time, when d1 does", async () => {
    const { conn, room } = build({
      facing: async () => {
        throw new Error("d1 HTTP 500");
      }
    });
    picture(conn, "p1", T0, Buffer.from("jpeg"));
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 10 });
    expect(await room.judge.facing("u000001")).toMatchObject({ kind: "failed" });
    expect(await room.judge.facing("u000002")).toEqual({
      kind: "no_picture",
      reason: "utterance end unknown"
    });
  });
});

describe("the clip", () => {
  it("covers the utterance's window, cut once the window has closed", async () => {
    const { conn, room, clips } = build();
    for (let at = T0 - 2000; at <= T0 + 6000; at += 500) {
      picture(conn, `p${at}`, at, Buffer.from(`f${at}`));
    }
    clock = T0 + 100;
    room.pcm(Buffer.alloc(3200)); // 100 ms received at T0 + 100.
    down(conn, { ev: "speech_start", utt_id: "u000001", at_ms: T0 });
    clock = T0 + 3600;
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 3000 });

    // Cut at end + post + one frame interval at the rate floor: 3000 + 1000 + 500 ms after T0.
    vi.advanceTimersByTime(T0 + 4500 - clock - 1);
    expect(clips).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(clips).toHaveLength(1);
    const job = clips[0]!;
    expect(job.video.map((p) => p.at - T0)).toEqual([
      -1000, -500, 0, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000
    ]);
    expect(job.to).toBe(T0 + 4000);
    expect(job.audio).toEqual({ startAt: T0, pcm: Buffer.alloc(3200) });
    expect(job.out).toBe(path.join(root, "2026-10-29", "office", "clips", `${T0}-u000001.mp4`));
    await settle();
    expect(events().find((e) => e.type === "clip")).toMatchObject({
      uttId: "u000001",
      file: `2026-10-29/office/clips/${T0}-u000001.mp4`,
      frames: 11,
      audioMs: 100
    });
  });

  it("is skipped, and says so, without a start or without pictures", async () => {
    const { conn } = build();
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 });
    down(conn, { ev: "speech_start", utt_id: "u000002", at_ms: T0 });
    down(conn, { ev: "speech_end", utt_id: "u000002", at_ms: T0 + 1000 });
    vi.runAllTimers();
    await settle();
    expect(events().filter((e) => e.type === "clip_skipped")).toEqual([
      expect.objectContaining({ uttId: "u000001", reason: "utterance start unknown" }),
      expect.objectContaining({ uttId: "u000002", reason: "no pictures" })
    ]);
  });
});

describe("the horizon", () => {
  it("is the longer of the clip window's reach and the latest a request can come", () => {
    const { room } = build();
    const clipReach =
      CONFIG.clipPreMs +
      VAD_PREROLL_MS +
      VAD_MAX_SEGMENT_MS +
      VAD_HANGOVER_MS +
      CONFIG.clipPostMs +
      1000 / CONFIG.capture.video.min_fps;
    const requestReach = CONFIG.freshMs + VAD_HANGOVER_MS + ASR_TIMEOUT_MS + 15_000;
    expect(room.horizonMs).toBe(Math.max(clipReach, requestReach));
  });

  it("keeps nothing older", () => {
    const { conn, room } = build();
    picture(conn, "p1", T0, Buffer.from("jpeg"));
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 10 });
    expect(room.judge.request("u000001").picture).toBeDefined();
    clock = T0 + room.horizonMs + 1;
    picture(conn, "p2", clock, Buffer.from("jpeg"));
    expect(room.judge.request("u000001").picture).toBeUndefined();
  });

  it("is kept by the room's audio alone, with no video arriving", () => {
    const { conn, room } = build();
    picture(conn, "p1", T0, Buffer.from("jpeg"));
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 10 });
    room.pcm(Buffer.alloc(3200));
    expect(room.judge.request("u000001").picture).toBeDefined();
    clock = T0 + room.horizonMs + 1;
    room.pcm(Buffer.alloc(3200));
    expect(room.judge.request("u000001").picture).toBeUndefined();
  });
});

describe("the event log", () => {
  it("records each speech's first packet and first watermark, and each action, by id", async () => {
    const { conn } = build();
    down(conn, { ev: "speech_start", utt_id: "u000001", at_ms: T0 });
    down(conn, { ev: "speech_end", utt_id: "u000001", at_ms: T0 + 900 });
    down(conn, { ev: "reaction", utt_id: "u000001", reaction: { text: "嗯？", speech_id: "s1" } });
    down(conn, { ev: "speak_begin", speech_id: "s1" });
    conn.audio();
    conn.audio();
    conn.up({ ev: "played", speech_id: "s1", ms: 120 });
    conn.up({ ev: "played", speech_id: "s1", ms: 240 });
    down(conn, {
      ev: "action",
      utt_id: "u000001",
      action: "ingress",
      text: "查一下",
      why: "named"
    });
    conn.up({ ev: "speak", speech_id: "s2", utt_id: "u000001" });
    vi.runAllTimers();
    await settle();
    const types = events().map((e) => e.type);
    expect(types).toEqual([
      "connection_open",
      "utterance",
      "reaction",
      "speak_begin",
      "first_audio",
      "first_played",
      "action",
      "speak",
      "clip_skipped"
    ]);
    expect(events().find((e) => e.type === "reaction")).toMatchObject({
      uttId: "u000001",
      speechId: "s1"
    });
    // Words never enter the log.
    expect(
      readFileSync(path.join(root, "2026-10-29", "office", "events.jsonl"), "utf8")
    ).not.toMatch(/嗯|查一下/);
  });
});

describe("split row ids", () => {
  it("belong to their segment", () => {
    expect(parentOf("u000012.2")).toBe("u000012");
    expect(parentOf("u000012")).toBe("u000012");
  });
});
