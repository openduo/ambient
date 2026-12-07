// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * One frame of the room's video, decoded from the stream cache with ffmpeg: the raw picture of an
 * ingress's turn, which the brain reads by path when it needs detail.
 *
 * ffmpeg reads the frame's segment from its key frame through the frame, as an IVF file on its
 * stdin, and writes that one frame as PNG: lossless, so the edge's encoder stays the only lossy step
 * and no quality setting exists. The profile asked for (Constrained Baseline) has no B-frames, so
 * frames come out in the order they go in, and the frame is the last one decoded.
 *
 * A decode ends by itself: ffmpeg is given the whole segment and its stdin closed, and its output
 * is drained as it comes, so it reads to the end, writes one frame and exits. The promise settles
 * when it exits, or when it cannot be started.
 */

import { execFileSync, spawn } from "node:child_process";

import { ivfFile } from "@openduo/ambient-protocol";

/** Decodes frame `index` of an IVF file of H.264 to PNG bytes. */
export type FrameDecoder = (ivf: Buffer, index: number) => Promise<Buffer>;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The start check's video: one 16x16 key frame of the H.264 byte stream (sequence and picture
 * parameter sets and one IDR slice of grey), encoded once with libx264 at Baseline profile.
 * Decoding it shows this host's ffmpeg has the IVF demuxer, the H.264 decoder and the PNG encoder.
 */
const CHECK_FRAME = Buffer.from(
  "AAAAAWdCwArZHsBEAAADAAQAAAMAyDxImSAAAAABaMuDyyAAAAABZYiECvJigAF8",
  "base64"
);

/** ffmpeg arguments that decode frame `index` (from 0, in decode order) of an IVF file on stdin. */
export function decodeArgs(index: number): string[] {
  return [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-f",
    "ivf",
    "-i",
    "pipe:0",
    "-vf",
    `select=eq(n\\,${index})`,
    "-fps_mode",
    "passthrough",
    "-frames:v",
    "1",
    "-f",
    "image2pipe",
    "-c:v",
    "png",
    "pipe:1"
  ];
}

const isPng = (bytes: Buffer): boolean =>
  bytes.length > PNG_SIGNATURE.length &&
  bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);

/**
 * Decode the start check's frame with the decoder's own flags. Throws when this ffmpeg cannot do
 * it, so the channel leaves it unused at start instead of failing every raw frame later.
 */
export function checkFrameDecoder(ffmpegPath: string): void {
  const png = execFileSync(ffmpegPath, decodeArgs(0), {
    input: Buffer.from(ivfFile({ width: 16, height: 16 }, [{ pts: 0, data: CHECK_FRAME }])),
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: Infinity
  });
  if (!isPng(png)) throw new Error(`${ffmpegPath} did not decode an H.264 frame to PNG`);
}

export function createFrameDecoder(ffmpegPath: string): FrameDecoder {
  return (ivf, index) =>
    new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, decodeArgs(index), { stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => void out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => void (stderr += String(chunk)));
      // Not started (no such file, not executable): `close` may not follow.
      child.on("error", reject);
      child.on("close", (code) => {
        const png = Buffer.concat(out);
        if (code === 0 && isPng(png)) resolve(png);
        else reject(new Error(`ffmpeg decode failed (${String(code)}): ${stderr.slice(0, 300)}`));
      });
      // An ffmpeg that exits before reading its input closes the pipe; `close` reports why.
      child.stdin.on("error", () => {});
      child.stdin.end(ivf);
    });
}
