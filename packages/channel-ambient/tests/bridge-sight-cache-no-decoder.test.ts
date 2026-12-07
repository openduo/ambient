// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── An ingress's picture in a cache with no frame decoder ──
 *
 * The raw picture of a turn is decoded from the kept video, so a cache with no decoder (no ffmpeg
 * is set, or the set one failed its start check) has none to give. It must not read the stream to
 * find that out: each ingress would pay a segment read for nothing.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { VideoChunk } from "@openduo/ambient-protocol";

import { createSightCache, type SightCache } from "../src/bridge/sight-cache";

/** The stream files the cache read and the stream folders it listed, since the last reset. */
const touched = vi.hoisted(() => ({ read: [] as string[], listed: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    readFile: async (...args: Parameters<typeof real.readFile>) => {
      touched.read.push(String(args[0]));
      return real.readFile(...args);
    },
    readdir: async (...args: Parameters<typeof real.readdir>) => {
      touched.listed.push(String(args[0]));
      return real.readdir(...args);
    }
  };
});

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-10-30T08:00:00.000Z");
const NO_DECODER_LINE =
  "sight video frame not decoded: no frame decoder (AMBIENT_SIGHT_FFMPEG unset or failed its start check)";
const b64 = (text: string) => Buffer.from(text).toString("base64");
const KEY: VideoChunk = {
  key: true,
  seq: 0,
  at: T0,
  config: { width: 16, height: 16 },
  rate: { fps: 2, bitrate: 1_200_000 },
  payload: new Uint8Array([0, 0, 1, 0x65])
};

describe("a cache's raw picture for an ingress", () => {
  let dir = "";
  let made: SightCache | null = null;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ambient-sight-no-decoder-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    made?.stop();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A cache holding one key frame, with the file access of everything before this reset. */
  async function cacheWithVideo(decodeFrame?: (ivf: Buffer, index: number) => Promise<Buffer>) {
    const logs: string[] = [];
    made = createSightCache({
      dir,
      config: { streamRetentionMs: HOUR, keyframeRetentionMs: HOUR },
      now: () => T0,
      freeSpace: async () => Number.MAX_SAFE_INTEGER,
      ...(decodeFrame ? { decodeFrame } : {}),
      onLog: (message) => void logs.push(message)
    });
    made.start();
    made.keepVideo(KEY);
    await made.settled();
    for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
    touched.read.length = 0;
    touched.listed.length = 0;
    return { cache: made, logs };
  }

  const streamAccess = () =>
    [...touched.read, ...touched.listed].filter((file) => file.includes(`${path.sep}stream`));

  it("reads nothing of the stream when the cache has no frame decoder, and says why once", async () => {
    const { cache, logs } = await cacheWithVideo();
    const first = await cache.keepKeyframe({ at: T0, mime: "image/jpeg", data: b64("one") });
    const second = await cache.keepKeyframe({ at: T0, mime: "image/jpeg", data: b64("two") });
    expect(first.raw).toBeNull();
    expect(second.raw).toBeNull();
    expect(first.labelled).toMatch(/\.faces\.jpg$/);
    expect(streamAccess()).toEqual([]);
    expect(logs.filter((line) => line === NO_DECODER_LINE)).toHaveLength(1);
  });

  it("says why even when the stream holds no frame of that moment", async () => {
    const { cache, logs } = await cacheWithVideo();
    await cache.keepKeyframe({ at: T0 + 7, mime: "image/jpeg", data: b64("one") });
    expect(logs).toContain(NO_DECODER_LINE);
  });

  /** Guards the counters above: with a decoder the same picture does read the segment. */
  it("reads the segment of the frame when the cache has a decoder", async () => {
    const { cache, logs } = await cacheWithVideo(async () => Buffer.from("raw"));
    const kept = await cache.keepKeyframe({ at: T0, mime: "image/jpeg", data: b64("one") });
    expect(kept.raw).toMatch(/\.png$/);
    expect(touched.read.filter((file) => file.endsWith(`${T0}.ivf`))).toHaveLength(1);
    expect(logs).not.toContain(NO_DECODER_LINE);
  });
});
