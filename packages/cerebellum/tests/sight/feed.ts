// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * Test helpers for sight: video chunks sent to a connection as the channel sends them (binary
 * parts, `cutVideoChunk`), and a decoder double that turns each chunk into a JPEG at once.
 */
import {
  cutVideoChunk,
  decodeEdgeMediaFrame,
  encodeEdgeVideoFrame,
  type AmbientRateConfig,
  type AmbientVideoConfig,
  type VideoChunk,
  type VideoPartError
} from "@openduo/ambient-protocol";

import type { DecodedFrame, FrameDecoderStart } from "../../src/sight/video";

/** The Annex B start code a key frame's payload begins with. */
export const START_CODE = Buffer.from([0, 0, 1]);

/** The payload with a start code in front, so a key frame is Annex B. */
export const annexB = (data: Buffer): Buffer => Buffer.concat([START_CODE, data]);

/** The payload without its leading start code, when it has one. */
export const unAnnexB = (data: Buffer): Buffer =>
  data.subarray(0, 3).equals(START_CODE) ? data.subarray(3) : data;

/** A whole JPEG as far as the room reads one: start and end markers around a body. */
export const jpegOf = (body: Buffer | string): Buffer =>
  Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(body), Buffer.from([0xff, 0xd9])]);

export const RATE: AmbientRateConfig = { fps: 25, bitrate: 1_000_000 };

/** The chunk as a decoder hands it to a relay: the block bytes filled in beside the objects. */
export function wireChunk(chunk: VideoChunk): VideoChunk {
  const decoded = decodeEdgeMediaFrame(encodeEdgeVideoFrame(chunk));
  if (!decoded.ok || decoded.kind !== "video") throw new Error("not a video chunk");
  return decoded.chunk;
}

/** The binary parts of one chunk on the cerebellum link, `slice` payload bytes each. */
export function partsOf(chunk: VideoChunk, slice = 8): Uint8Array[] {
  return cutVideoChunk(wireChunk(chunk), slice);
}

/** Anything that takes binary video parts: a sight connection. */
export type PartSink = { videoPart(frame: Uint8Array): VideoPartError | null };

/**
 * Send one chunk to `conn`. A key frame carries `config` and a rate config; a delta carries
 * `rate` when given. Returns what each part answered.
 */
export function sendChunk(
  conn: PartSink,
  c: {
    seq: number;
    at: number;
    key: boolean;
    data: Buffer;
    config?: AmbientVideoConfig;
    rate?: AmbientRateConfig;
  },
  slice = 8
): Array<VideoPartError | null> {
  const chunk: VideoChunk = {
    key: c.key,
    seq: c.seq,
    at: c.at,
    ...(c.key ? { config: c.config!, rate: c.rate ?? RATE } : c.rate ? { rate: c.rate } : {}),
    payload: new Uint8Array(c.data)
  };
  return partsOf(chunk, slice).map((part) => conn.videoPart(part));
}

/** What a decoder double turns a chunk into: `jpegOf` of its payload, without the start code. */
export function decodedJpeg(data: Buffer): Buffer {
  return jpegOf(unAnnexB(data));
}

/**
 * A decoder that decodes every chunk at once, at the size it was started with: a frame per chunk,
 * its JPEG `decodedJpeg(payload)`. `starts` records each start's size.
 */
export function instantDecoders(): {
  start: FrameDecoderStart;
  starts: Array<{ width: number; height: number }>;
} {
  const starts: Array<{ width: number; height: number }> = [];
  const start: FrameDecoderStart = (size, on) => {
    starts.push(size);
    let stopped = false;
    return {
      write(pts, data) {
        if (stopped) return;
        const frame: DecodedFrame = { pts, jpeg: decodedJpeg(data), ...size };
        on.frame(frame);
      },
      stop() {
        stopped = true;
      }
    };
  };
  return { start, starts };
}

/**
 * One picture of the room as the camera now sends it: a key frame at `at` whose decoded frame is
 * `jpegOf(body)` at `shape`. The connection's `seq` goes on by one per call.
 */
export function pictureSender(
  conn: PartSink
): (at: number, body: Buffer | string, shape?: { width: number; height: number }) => void {
  let seq = 0;
  return (at, body, shape = { width: 1280, height: 720 }) => {
    sendChunk(conn, {
      seq: seq++,
      at,
      key: true,
      data: annexB(Buffer.from(body)),
      config: shape
    });
  };
}
