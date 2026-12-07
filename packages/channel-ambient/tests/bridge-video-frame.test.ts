// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── The raw frame decoder ──
 *
 * The channel decodes an ingress's raw picture from the IVF segment the sight cache kept, with the
 * host's ffmpeg (`AMBIENT_SIGHT_FFMPEG`), losslessly as PNG. Run only where an ffmpeg is installed.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ivfFile } from "@openduo/ambient-protocol";

import { createSightCache, type SightCache } from "../src/bridge/sight-cache";
import { checkFrameDecoder, createFrameDecoder } from "../src/bridge/video-frame";

const T_VIDEO = Date.parse("2026-10-30T08:00:00.000Z");

const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(
  (candidate) => existsSync(candidate)
);

/** Width and height from a PNG's IHDR chunk. */
const pngSize = (png: Buffer) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

describe.skipIf(!ffmpeg)("the frame decoder with ffmpeg", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ambient-decode-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("passes its start check, and an ffmpeg that cannot decode fails it", () => {
    expect(() => checkFrameDecoder(ffmpeg!)).not.toThrow();
    expect(() => checkFrameDecoder("/usr/bin/false")).toThrow();
  });

  it("decodes the frame asked for out of a real segment kept by the cache", async () => {
    const raw = execFileSync(ffmpeg!, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=64x48:rate=25",
      "-frames:v",
      "6",
      "-c:v",
      "libx264",
      "-profile:v",
      "baseline",
      "-pix_fmt",
      "yuv420p",
      "-x264-params",
      "keyint=6:aud=1",
      "-f",
      "h264",
      "pipe:1"
    ]);
    const starts: number[] = [];
    for (let i = 0; i + 4 < raw.length; i += 1) {
      if (raw[i] === 0 && raw[i + 1] === 0 && raw[i + 2] === 0 && raw[i + 3] === 1) {
        if ((raw[i + 4]! & 0x1f) === 9) starts.push(i);
      }
    }
    const units = starts.map((s, i) => raw.subarray(s, starts[i + 1] ?? raw.length));
    const sight: SightCache = createSightCache({
      dir: path.join(dir, "sight"),
      config: { streamRetentionMs: 3_600_000, keyframeRetentionMs: 86_400_000 },
      now: () => T_VIDEO,
      decodeFrame: createFrameDecoder(ffmpeg!)
    });
    units.forEach((data, seq) =>
      sight.keepVideo({
        seq,
        at: T_VIDEO + seq * 40,
        key: seq === 0,
        payload: new Uint8Array(data),
        ...(seq === 0
          ? { config: { width: 64, height: 48 }, rate: { fps: 25, bitrate: 1_200_000 } }
          : {})
      })
    );
    const kept = await sight.keepKeyframe({
      at: T_VIDEO + 3 * 40,
      mime: "image/jpeg",
      data: Buffer.from("labelled").toString("base64")
    });
    const png = readFileSync(kept.raw!);
    expect(pngSize(png)).toEqual({ width: 64, height: 48 });
    const reference = execFileSync(
      ffmpeg!,
      ["-hide_banner", "-loglevel", "error", "-f", "h264", "-i", "pipe:0"].concat([
        "-vf",
        "select=eq(n\\,3)",
        "-fps_mode",
        "passthrough",
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-c:v",
        "png",
        "pipe:1"
      ]),
      { input: raw }
    );
    expect(png.equals(reference)).toBe(true);
    sight.stop();
  });

  it("decodes a key frame at the capture's size, however long ffmpeg takes to start", async () => {
    const h264 = execFileSync(ffmpeg!, [
      ...["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=1280x720"],
      ...["-frames:v", "1", "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p"],
      ...["-f", "h264", "pipe:1"]
    ]);
    const ivf = Buffer.from(ivfFile({ width: 1280, height: 720 }, [{ pts: 0, data: h264 }]));
    const png = await createFrameDecoder(ffmpeg!)(ivf, 0);
    expect(pngSize(png)).toEqual({ width: 1280, height: 720 });
  });

  it("rejects when ffmpeg fails or cannot be started", async () => {
    const failing = path.join(dir, "ffmpeg");
    writeFileSync(failing, "#!/bin/sh\necho broken >&2\nexit 1\n");
    chmodSync(failing, 0o755);
    await expect(createFrameDecoder(failing)(Buffer.alloc(0), 0)).rejects.toThrow(
      "ffmpeg decode failed (1): broken"
    );
    await expect(createFrameDecoder(path.join(dir, "missing"))(Buffer.alloc(0), 0)).rejects.toThrow(
      "ENOENT"
    );
  });
});
