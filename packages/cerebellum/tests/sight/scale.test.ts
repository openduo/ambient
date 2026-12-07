// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── The decision size ──
 *
 * A picture larger than the decision size is scaled down to fit it, its shape kept; one that fits
 * is left alone. The scaled picture is PNG, so the edge's JPEG stays the only lossy step.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { checkScaler, createPictureScaler, fitWithin } from "../../src/sight/scale";

const BOX = { width: 1280, height: 720 };

describe("fitting a picture to the decision size", () => {
  it("leaves a picture that fits alone", () => {
    expect(fitWithin({ width: 1280, height: 720 }, BOX)).toBeNull();
    expect(fitWithin({ width: 640, height: 360 }, BOX)).toBeNull();
    expect(fitWithin({ width: 720, height: 720 }, BOX)).toBeNull();
  });

  it("scales a larger one down to fit, its shape kept", () => {
    expect(fitWithin({ width: 1920, height: 1080 }, BOX)).toEqual({ width: 1280, height: 720 });
    expect(fitWithin({ width: 1440, height: 1080 }, BOX)).toEqual({ width: 960, height: 720 });
    expect(fitWithin({ width: 2560, height: 720 }, BOX)).toEqual({ width: 1280, height: 360 });
    expect(fitWithin({ width: 1280, height: 1280 }, BOX)).toEqual({ width: 720, height: 720 });
  });
});

const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(
  (candidate) => existsSync(candidate)
);

/** Width and height from a PNG's IHDR chunk. */
function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

describe.skipIf(!ffmpeg)("scaling with ffmpeg", () => {
  const jpeg = (width: number, height: number) =>
    execFileSync(ffmpeg!, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x204080:s=${width}x${height}`,
      "-frames:v",
      "1",
      "-f",
      "image2pipe",
      "-c:v",
      "mjpeg",
      "pipe:1"
    ]);

  it("turns a captured JPEG into a PNG of the decision size", async () => {
    const scale = createPictureScaler({ ffmpegPath: ffmpeg!, timeoutMs: 15_000 });
    const png = await scale(jpeg(1920, 1080), { width: 1280, height: 720 });
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(pngSize(png)).toEqual({ width: 1280, height: 720 });
  });

  it("rejects input that is not a picture", async () => {
    const scale = createPictureScaler({ ffmpegPath: ffmpeg!, timeoutMs: 15_000 });
    await expect(scale(Buffer.from("not a jpeg"), BOX)).rejects.toThrow("ffmpeg scale failed");
  });

  it("gives up at its deadline even when a forked process keeps the pipes open", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sight-scale-"));
    try {
      const wrapper = path.join(dir, "ffmpeg");
      writeFileSync(wrapper, "#!/bin/sh\nsleep 3 &\nwait\n");
      chmodSync(wrapper, 0o755);
      const scale = createPictureScaler({ ffmpegPath: wrapper, timeoutMs: 200 });
      const started = Date.now();
      await expect(scale(jpeg(1920, 1080), BOX)).rejects.toThrow("deadline");
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is checked at start only when the capture is larger than the decision size", () => {
    expect(() => checkScaler(ffmpeg!, { width: 1920, height: 1080 }, BOX)).not.toThrow();
    expect(() => checkScaler("/usr/bin/false", { width: 1920, height: 1080 }, BOX)).toThrow();
    expect(() => checkScaler("/usr/bin/false", { width: 1280, height: 720 }, BOX)).not.toThrow();
  });
});
