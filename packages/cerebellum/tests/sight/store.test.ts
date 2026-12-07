// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── Retention, clips and configuration ──
 *
 * What sight writes is deleted once it is `retentionDays` old and nothing else is touched; a clip
 * places the video and the audio on one axis within its deadline; and sight either has every value
 * it needs or refuses to start, a removed still key included.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readConfig } from "../../src/main";
import { checkEncoder, clipOffsets, createClipWriter } from "../../src/sight/clip";
import { readSightConfig, SIGHT_VIDEO_MIN_FPS_DEFAULT } from "../../src/sight/config";
import type { VideoChunk } from "../../src/sight/ring";
import { createSightStore, STORE_MARK } from "../../src/sight/store";

const DAY = 24 * 60 * 60 * 1000;
let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "sight-store-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function aged(file: string, days: number, now: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  const t = (now - days * DAY) / 1000;
  utimesSync(file, t, t);
}

describe("retention", () => {
  it("deletes files past retention and the directories they leave empty, nothing else", async () => {
    const now = Date.now();
    const store = createSightStore({ root, retentionDays: 30, sweepMs: DAY, now: () => now });
    aged(path.join(root, "2026-09-01", "office", "clips", "old.mp4"), 31, now);
    aged(path.join(root, "2026-09-01", "office", "events.jsonl"), 30.01, now);
    aged(path.join(root, "2026-10-28", "office", "frames", "new.jpg"), 29.9, now);
    aged(path.join(root, "understand", "old-understand.json"), 40, now);
    const outside = mkdtempSync(path.join(tmpdir(), "sight-outside-"));
    aged(path.join(outside, "keep.txt"), 400, now);
    symlinkSync(outside, path.join(root, "link"));

    expect(await store.sweep(now)).toBe(3);
    expect(existsSync(path.join(root, "2026-10-28", "office", "frames", "new.jpg"))).toBe(true);
    // A directory this sweep emptied goes at a later one, once it has stayed unchanged for a
    // sweep interval; by then the 29.9-day file is past retention too.
    expect(existsSync(path.join(root, "2026-09-01", "office"))).toBe(true);
    expect(await store.sweep(Date.now() + 2 * DAY)).toBe(1);
    expect(existsSync(path.join(root, "2026-09-01"))).toBe(false);
    expect(existsSync(path.join(root, "understand"))).toBe(false);
    // A link is neither followed nor removed.
    expect(existsSync(path.join(outside, "keep.txt"))).toBe(true);
    expect(existsSync(path.join(root, "link"))).toBe(true);
    rmSync(outside, { recursive: true, force: true });
  });

  it("writes owner-only files, in event order", async () => {
    const t = Date.parse("2026-10-29T12:00:00.000Z");
    const store = createSightStore({ root, retentionDays: 30, sweepMs: DAY, now: () => t });
    for (let i = 0; i < 20; i += 1) store.event("office", { t, type: "n", i });
    await store.flush();
    const file = path.join(root, store.roomPath("office", t), "events.jsonl");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines.map((l) => (JSON.parse(l) as { i: number }).i)).toEqual([...Array(20).keys()]);
    const { statSync } = await import("node:fs");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

/** One key frame of `width` x `height` captured at `at`. */
const chunk = (at: number, data = Buffer.from("x"), width = 2, height = 2): VideoChunk => ({
  seq: 0,
  at,
  recvAt: at,
  key: true,
  data,
  config: { width, height }
});

describe("the clip's axis", () => {
  it("starts the earlier of video and audio at 0 and the later after it by its offset", () => {
    expect(clipOffsets(1000, { startAt: 900, pcm: Buffer.alloc(0) })).toEqual({
      videoOffsetS: 0.1,
      audioOffsetS: 0
    });
    expect(clipOffsets(1000, null)).toEqual({ videoOffsetS: 0, audioOffsetS: null });
  });
});

const ffmpeg = (() => {
  for (const candidate of [
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg"
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
})();

describe("the store's root", () => {
  it("is claimed only when new, empty or already a sight store, and its mark is never swept", async () => {
    const fresh = path.join(root, "new");
    const store = createSightStore({ root: fresh, retentionDays: 30, sweepMs: DAY });
    store.claim();
    expect(existsSync(path.join(fresh, STORE_MARK))).toBe(true);
    store.claim();

    const used = path.join(root, "used");
    mkdirSync(used);
    writeFileSync(path.join(used, "voices.json"), "{}");
    expect(() => createSightStore({ root: used, retentionDays: 30, sweepMs: DAY }).claim()).toThrow(
      STORE_MARK
    );
    expect(readFileSync(path.join(used, "voices.json"), "utf8")).toBe("{}");

    const late = Date.now() + 400 * DAY;
    expect(await store.sweep(late)).toBe(0);
    expect(existsSync(path.join(fresh, STORE_MARK))).toBe(true);
  });

  it("keeps the encoder's scratch directory, and a clip's just-made directory in it", async () => {
    const store = createSightStore({ root, retentionDays: 30, sweepMs: DAY });
    mkdirSync(path.join(root, ".scratch", "clip-new"), { recursive: true });
    await store.sweep(Date.now());
    expect(existsSync(path.join(root, ".scratch", "clip-new"))).toBe(true);
    // A crash's leftover goes once it has stayed unchanged for a sweep interval.
    await store.sweep(Date.now() + DAY + 1);
    expect(existsSync(path.join(root, ".scratch", "clip-new"))).toBe(false);
    expect(existsSync(path.join(root, ".scratch"))).toBe(true);
  });
});

describe("a clip's deadline", () => {
  it("adds the encoder's start time, so a window of one frame is not cut before ffmpeg is up", async () => {
    // An encoder that takes 300 ms to start, then writes its output (the last argument).
    const slow = path.join(root, "slow-ffmpeg");
    writeFileSync(slow, '#!/bin/sh\nsleep 0.3\nfor a; do last="$a"; done\n: > "$last"\n');
    chmodSync(slow, 0o755);
    const job = (out: string) => ({ video: [chunk(10_000)], audio: null, to: 10_000, out });
    const bare = createClipWriter({
      ffmpegPath: slow,
      scratchDir: path.join(root, ".s1"),
      startMs: 0
    });
    await expect(bare(job(path.join(root, "a.mp4")))).rejects.toThrow("longer than the footage");
    const floored = createClipWriter({
      ffmpegPath: slow,
      scratchDir: path.join(root, ".s2"),
      startMs: 2_000
    });
    await floored(job(path.join(root, "b.mp4")));
    expect(existsSync(path.join(root, "b.mp4"))).toBe(true);
  });
});

describe.skipIf(!ffmpeg)("the encoder check at start", () => {
  it("passes with an ffmpeg that has the clip's codecs, and refuses one that fails", () => {
    const startMs = checkEncoder(ffmpeg!, { width: 1280, height: 720, fps: 2 });
    expect(startMs).toBeGreaterThan(0);
    expect(() => checkEncoder("/usr/bin/false", { width: 1280, height: 720, fps: 2 })).toThrow();
    // An odd capture size passes, as the clip's own even-size filter makes it encodable.
    expect(checkEncoder(ffmpeg!, { width: 1281, height: 721, fps: 2 })).toBeGreaterThan(0);
  });
});

describe.skipIf(!ffmpeg)("a clip whose window is not a whole number of milliseconds", () => {
  it("is still written", async () => {
    const h264 = execFileSync(ffmpeg!, [
      ...["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=gray:s=64x48"],
      ...["-frames:v", "1", "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p"],
      ...["-f", "h264", "pipe:1"]
    ]);
    const out = path.join(root, "clips", "u2.mp4");
    const write = createClipWriter({
      ffmpegPath: ffmpeg!,
      scratchDir: path.join(root, ".scratch"),
      startMs: 0
    });
    await write({ video: [chunk(10_000, h264, 64, 48)], audio: null, to: 10_400.5, out });
    expect(existsSync(out)).toBe(true);
    // The scratch directory is cleaned up.
    expect(readdir(path.join(root, ".scratch"))).toEqual([]);
  });
});

function readdir(dir: string): string[] {
  return existsSync(dir)
    ? execFileSync("ls", ["-A", dir]).toString().split("\n").filter(Boolean)
    : [];
}

const SIGHT = {
  CEREBELLUM_SIGHT_ROOMS: "office",
  CEREBELLUM_SIGHT_WIDTH: "1280",
  CEREBELLUM_SIGHT_HEIGHT: "720",
  CEREBELLUM_SIGHT_DECISION_WIDTH: "1280",
  CEREBELLUM_SIGHT_DECISION_HEIGHT: "720",
  CEREBELLUM_SIGHT_FRESH_MS: "1000",
  CEREBELLUM_SIGHT_CLIP_PRE_MS: "1000",
  CEREBELLUM_SIGHT_CLIP_POST_MS: "1000",
  CEREBELLUM_SIGHT_RETENTION_DAYS: "30",
  CEREBELLUM_SIGHT_SWEEP_MS: "3600000",
  CEREBELLUM_SIGHT_STORE_DIR: "/srv/sight/store",
  CEREBELLUM_SIGHT_FFMPEG: "/usr/bin/ffmpeg",
  CEREBELLUM_SIGHT_ACK_PHRASE: "嗯？",
  CEREBELLUM_SIGHT_FACING_THRESHOLD: "0.5",
  CEREBELLUM_SIGHT_D1_URL: "http://127.0.0.1:31211/v1/system_one",
  CEREBELLUM_SIGHT_D1_TIMEOUT_MS: "300",
  CEREBELLUM_SIGHT_VIDEO_CODEC: "avc1.42E01F",
  CEREBELLUM_SIGHT_VIDEO_FPS: "25",
  CEREBELLUM_SIGHT_VIDEO_BITRATE: "800000",
  CEREBELLUM_SIGHT_VIDEO_KEY_INTERVAL_MS: "2000"
};

describe("sight configuration", () => {
  it("is off without rooms", () => {
    expect(readSightConfig({})).toBeUndefined();
  });

  it("refuses a key set without rooms", () => {
    expect(() => readSightConfig({ CEREBELLUM_SIGHT_WIDTH: "1280" })).toThrow(
      "CEREBELLUM_SIGHT_WIDTH"
    );
    expect(() => readSightConfig({ CEREBELLUM_SIGHT_VIDEO_MIN_FPS: "2" })).toThrow(
      "CEREBELLUM_SIGHT_VIDEO_MIN_FPS"
    );
  });

  /** The video keys are required with the rooms: there is no still path to fall back on. */
  it("names every missing value, none of which has a default, the video keys included", () => {
    for (const key of Object.keys(SIGHT).filter((k) => k !== "CEREBELLUM_SIGHT_ROOMS")) {
      expect(() => readSightConfig({ ...SIGHT, [key]: undefined })).toThrow(key);
      expect(() => readSightConfig({ ...SIGHT, [key]: " " })).toThrow(key);
    }
  });

  it("refuses values outside their range and a room name that is not plain", () => {
    expect(() => readSightConfig({ ...SIGHT, CEREBELLUM_SIGHT_WIDTH: "12.5" })).toThrow("WIDTH");
    expect(() => readSightConfig({ ...SIGHT, CEREBELLUM_SIGHT_DECISION_HEIGHT: "0" })).toThrow(
      "DECISION_HEIGHT"
    );
    expect(() => readSightConfig({ ...SIGHT, CEREBELLUM_SIGHT_FACING_THRESHOLD: "2" })).toThrow(
      "FACING_THRESHOLD"
    );
    expect(() => readSightConfig({ ...SIGHT, CEREBELLUM_SIGHT_ROOMS: "../etc" })).toThrow("plain");
    for (const [key, bad] of [
      ["CEREBELLUM_SIGHT_VIDEO_CODEC", "vp8"],
      ["CEREBELLUM_SIGHT_VIDEO_CODEC", "avc1.42E0"],
      ["CEREBELLUM_SIGHT_VIDEO_FPS", "0"],
      ["CEREBELLUM_SIGHT_VIDEO_BITRATE", "800.5"],
      ["CEREBELLUM_SIGHT_VIDEO_BITRATE", "-1"],
      ["CEREBELLUM_SIGHT_VIDEO_KEY_INTERVAL_MS", "0"]
    ] as const) {
      expect(() => readSightConfig({ ...SIGHT, [key]: bad }), bad).toThrow(key);
    }
  });

  /** The camera request's size is the decoder config's range: 1 to 65535. */
  it("asks for a size within 1 to 65535 on each side", () => {
    for (const key of ["CEREBELLUM_SIGHT_WIDTH", "CEREBELLUM_SIGHT_HEIGHT"]) {
      expect(readSightConfig({ ...SIGHT, [key]: "65535" })).toBeDefined();
      expect(() => readSightConfig({ ...SIGHT, [key]: "65536" })).toThrow(key);
      expect(() => readSightConfig({ ...SIGHT, [key]: "0" })).toThrow(key);
    }
  });

  /** The camera request's `fps` is an integer: every rate comparison is exact. */
  it("reads the video rate as an integer", () => {
    expect(() => readSightConfig({ ...SIGHT, CEREBELLUM_SIGHT_VIDEO_FPS: "24.5" })).toThrow(
      "CEREBELLUM_SIGHT_VIDEO_FPS"
    );
  });

  /** The frame-rate floor: an integer config value, default 2, refused below 2 or above the rate. */
  it("asks for the rate floor of CEREBELLUM_SIGHT_VIDEO_MIN_FPS, 2 by default, from 2 up to the video rate", () => {
    expect(SIGHT_VIDEO_MIN_FPS_DEFAULT).toBe(2);
    expect(readSightConfig(SIGHT)?.capture.video.min_fps).toBe(2);
    const at = (minFps: string, fps = "25") =>
      readSightConfig({
        ...SIGHT,
        CEREBELLUM_SIGHT_VIDEO_MIN_FPS: minFps,
        CEREBELLUM_SIGHT_VIDEO_FPS: fps
      })?.capture.video.min_fps;
    expect(at("5")).toBe(5);
    expect(at("25")).toBe(25);
    for (const bad of ["1", "0", "2.5", "26"]) {
      expect(() => at(bad), bad).toThrow("CEREBELLUM_SIGHT_VIDEO_MIN_FPS");
    }
    // The default too must fit under the rate.
    expect(() => readSightConfig({ ...SIGHT, CEREBELLUM_SIGHT_VIDEO_FPS: "1" })).toThrow(
      "CEREBELLUM_SIGHT_VIDEO_MIN_FPS"
    );
  });

  /** Freshness against the floor: refused when shorter than one frame interval at `min_fps`. */
  it("refuses a freshness bound shorter than one frame interval at the rate floor", () => {
    const fresh = (ms: string, minFps = "2") =>
      readSightConfig({
        ...SIGHT,
        CEREBELLUM_SIGHT_FRESH_MS: ms,
        CEREBELLUM_SIGHT_VIDEO_MIN_FPS: minFps
      })?.freshMs;
    expect(fresh("500")).toBe(500);
    expect(() => fresh("499")).toThrow("CEREBELLUM_SIGHT_FRESH_MS");
    expect(fresh("100", "10")).toBe(100);
    expect(() => fresh("99", "10")).toThrow("CEREBELLUM_SIGHT_FRESH_MS");
  });

  it("reads every value", () => {
    expect(readSightConfig(SIGHT)).toEqual({
      rooms: new Set(["office"]),
      capture: {
        width: 1280,
        height: 720,
        video: {
          codec: "avc1.42E01F",
          fps: 25,
          min_fps: 2,
          bitrate: 800_000,
          key_interval_ms: 2_000
        }
      },
      decision: { width: 1280, height: 720 },
      freshMs: 1000,
      clipPreMs: 1000,
      clipPostMs: 1000,
      retentionDays: 30,
      sweepMs: 3600000,
      storeDir: "/srv/sight/store",
      ffmpegPath: "/usr/bin/ffmpeg",
      ackPhrase: "嗯？",
      facingThreshold: 0.5,
      d1Url: "http://127.0.0.1:31211/v1/system_one",
      d1TimeoutMs: 300
    });
  });
});

describe("the cerebellum with sight", () => {
  const FULL = {
    CEREBELLUM_PORT: "8790",
    CEREBELLUM_HOST: "192.0.2.10",
    CEREBELLUM_TOKEN: "t",
    CEREBELLUM_HEARTBEAT_MS: "15000",
    CEREBELLUM_SILERO_MODEL: "/tmp/cere-silero-test/model.onnx",
    CEREBELLUM_VOICE_THRESHOLD: "0.5",
    CEREBELLUM_VOICE_NEG_THRESHOLD_OFFSET: "0.15",
    CEREBELLUM_VOICE_MIN_SPEECH_MS: "250",
    CEREBELLUM_VOICE_MIN_RUN_MS: "192",
    CEREBELLUM_SPEAKER_OWNER_THRESHOLD: "0.547",
    CEREBELLUM_SPEAKER_OWNER_MIN_S: "2",
    CEREBELLUM_SPEAKER_OWNER_CONDITIONS: "not_far_end",
    CEREBELLUM_SPEAKER_OWNER_GUARD: "0.4",
    CEREBELLUM_SPEAKER_SAMPLE_FLOOR: "0.57",
    CEREBELLUM_MAX_ROWS: "500",
    AMBIENT_MOSS_URL: "http://moss.test/v1/audio/transcriptions",
    CEREBELLUM_ASR_PROMPT_BASE: "",
    CEREBELLUM_ASR_PROMPT_HINT: "",
    AMBIENT_UNDERSTAND_URL: "http://u.test/",
    AMBIENT_SPEAKER_URL: "http://spk.test/embed",
    AMBIENT_DIARIZER_URL: "ws://diar.test/v1/diarize/stream",
    AMBIENT_UNDERSTAND_MODEL: "qwen3-27b",
    AMBIENT_UNDERSTAND_TIMEOUT_MS: "15000",
    TTS_REALTIME_URL: "wss://tts.example/api-ws/v1/realtime",
    TTS_MODEL: "m",
    TTS_VOICE: "v",
    CEREBELLUM_DATA_DIR: "/tmp/cere-data-test"
  };

  it("keeps request dumps, which then hold pictures, under the store's retention", () => {
    expect(() => readConfig({ ...FULL, ...SIGHT })).toThrow("CEREBELLUM_DUMP_UNDERSTAND_DIR");
    expect(() =>
      readConfig({ ...FULL, ...SIGHT, CEREBELLUM_DUMP_UNDERSTAND_DIR: "/srv/sight/elsewhere" })
    ).toThrow("CEREBELLUM_DUMP_UNDERSTAND_DIR");
    expect(
      readConfig({
        ...FULL,
        ...SIGHT,
        CEREBELLUM_DUMP_UNDERSTAND_DIR: "/srv/sight/store/understand"
      }).sight?.rooms
    ).toEqual(new Set(["office"]));
  });

  it("refuses a store that is, or holds, the room data", () => {
    const dumps = { CEREBELLUM_DUMP_UNDERSTAND_DIR: "/tmp/understand" };
    for (const store of ["/tmp/cere-data-test", "/tmp"]) {
      expect(() =>
        readConfig({ ...FULL, ...SIGHT, ...dumps, CEREBELLUM_SIGHT_STORE_DIR: store })
      ).toThrow("CEREBELLUM_DATA_DIR");
    }
  });

  /** A removed still key refuses the start: the deployer would believe it acts. */
  it("does not refuse the start for a removed still key, even empty: it lists it for sight", () => {
    const dumps = { CEREBELLUM_DUMP_UNDERSTAND_DIR: "/srv/sight/store/understand" };
    expect(readConfig({ ...FULL, ...SIGHT, ...dumps }).retiredSightKeys).toBeUndefined();
    for (const key of ["CEREBELLUM_SIGHT_FPS", "CEREBELLUM_SIGHT_JPEG_QUALITY"]) {
      for (const value of ["2", ""]) {
        const config = readConfig({ ...FULL, ...SIGHT, ...dumps, [key]: value });
        expect(config.sight).toBeDefined();
        expect(config.retiredSightKeys).toEqual([
          [key, expect.stringContaining("the still pictures were deleted")]
        ]);
      }
      expect(readConfig({ ...FULL, [key]: "2" }).retiredSightKeys).toEqual([
        [key, expect.any(String)]
      ]);
    }
  });

  it("is the same cerebellum without the sight keys", () => {
    expect(readConfig(FULL)).not.toHaveProperty("sight");
  });
});
