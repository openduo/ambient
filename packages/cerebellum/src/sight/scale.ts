// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * The decision picture: what the judge and the facing check see. A captured picture that fits the
 * deployment's decision size goes as it was captured; a larger one is scaled down to fit, its shape
 * kept, and sent as PNG, so no lossy step is added after the picture's own JPEG (a video frame's,
 * at the mjpeg encoder's highest quality) and no second quality setting exists.
 *
 * The judge's image tokens and latency grow with the picture's size; the decision size is the size
 * its latency was measured at. The clip keeps the captured size.
 */

import { execFileSync, spawn } from "node:child_process";

import { FFMPEG_THREAD_ARGS, yieldCpu } from "./clip";

export type PictureSize = { width: number; height: number };

export type DecisionPicture = {
  mime: "image/jpeg" | "image/png";
  width: number;
  height: number;
  bytes: Buffer;
};

/** Scales one JPEG down to `size`; resolves to PNG bytes. */
export type PictureScaler = (jpeg: Buffer, size: PictureSize) => Promise<Buffer>;

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The size `size` takes inside `box`, its shape kept; null when it already fits. */
export function fitWithin(size: PictureSize, box: PictureSize): PictureSize | null {
  if (size.width <= box.width && size.height <= box.height) return null;
  const scale = Math.min(box.width / size.width, box.height / size.height);
  return {
    width: Math.max(1, Math.min(box.width, Math.round(size.width * scale))),
    height: Math.max(1, Math.min(box.height, Math.round(size.height * scale)))
  };
}

function scaleArgs(size: PictureSize): string[] {
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-f",
    "jpeg_pipe",
    "-i",
    "pipe:0",
    "-vf",
    // ffmpeg's default scaling, to exactly `size`.
    `scale=${size.width}:${size.height}`,
    ...FFMPEG_THREAD_ARGS,
    "-frames:v",
    "1",
    "-f",
    "image2pipe",
    "-c:v",
    "png",
    "pipe:1"
  ];
}

/**
 * One ffmpeg per picture. `timeoutMs` is the judge's own deadline: nothing the judge waits on may
 * take longer than the judge itself is allowed to.
 */
export function createPictureScaler(opts: {
  ffmpegPath: string;
  timeoutMs: number;
}): PictureScaler {
  return (jpeg, size) =>
    new Promise((resolve, reject) => {
      const child = spawn(opts.ffmpegPath, scaleArgs(size), { stdio: ["pipe", "pipe", "pipe"] });
      yieldCpu(child.pid);
      const out: Buffer[] = [];
      let stderr = "";
      let settled = false;
      const settle = (result: Buffer | Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      // The deadline settles the promise itself, not the child's exit: a process that keeps the
      // pipes open after the kill (a wrapper that forks) must not hold the judge.
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        settle(new Error(`ffmpeg took longer than the judge's deadline (${opts.timeoutMs} ms)`));
      }, opts.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => void out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => void (stderr += String(chunk)));
      child.on("error", (error) => settle(error));
      child.on("close", (code) => {
        const png = Buffer.concat(out);
        settle(
          code === 0 && png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
            ? png
            : new Error(`ffmpeg scale failed (${String(code)}): ${stderr.slice(0, 300)}`)
        );
      });
      // An ffmpeg that exits before reading its input closes the pipe; `close` reports why.
      child.stdin.on("error", () => {});
      child.stdin.end(jpeg);
    });
}

/**
 * Scale a synthetic JPEG of the captured size to the decision size with the scaler's own flags.
 * Run at start when the capture is larger than the decision size, so an ffmpeg that cannot do it
 * refuses the start instead of sending every request without its picture.
 */
export function checkScaler(ffmpegPath: string, capture: PictureSize, box: PictureSize): void {
  const size = fitWithin(capture, box);
  if (!size) return;
  const jpeg = execFileSync(
    ffmpegPath,
    [
      "-hide_banner",
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=gray:s=${capture.width}x${capture.height}`,
      "-frames:v",
      "1",
      "-f",
      "image2pipe",
      "-c:v",
      "mjpeg",
      "pipe:1"
    ],
    { stdio: ["ignore", "pipe", "pipe"], maxBuffer: Infinity }
  );
  const png = execFileSync(ffmpegPath, scaleArgs(size), {
    input: jpeg,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: Infinity
  });
  if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error("ffmpeg did not scale a JPEG to PNG");
  }
}
