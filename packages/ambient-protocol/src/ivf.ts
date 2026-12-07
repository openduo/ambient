// Copyright 2026 openduo
// SPDX-License-Identifier: Apache-2.0

/**
 * IVF files of H.264 video, for keeping and decoding the room's video with each frame's capture
 * time. IVF is the smallest container that stamps every frame: a 32-byte file header, then per
 * frame a 12-byte header (the frame's length and a 64-bit timestamp) and the frame itself. ffmpeg
 * reads it with the `H264` fourcc and keeps each frame's timestamp, so a remux with stream copy
 * places every frame at its own time however irregular the capture was. No dependency.
 *
 * Every number below is a definition of the format (libvpx `ivfenc.c`, read by ffmpeg's `ivfdec`),
 * not a setting. Timestamps count milliseconds (time base 1/1000), the unit of `at` on the wire.
 */

const SIGNATURE = [0x44, 0x4b, 0x49, 0x46]; // "DKIF"
const FOURCC_H264 = [0x48, 0x32, 0x36, 0x34]; // "H264"
export const IVF_FILE_HEADER_BYTES = 32;
export const IVF_FRAME_HEADER_BYTES = 12;
const TIMEBASE_DENOMINATOR = 1000;
const TIMEBASE_NUMERATOR = 1;
/** The header stores width and height in 16 bits. */
export const IVF_MAX_SIDE = 0xffff;

export type IvfSize = { width: number; height: number };

/**
 * The file header. `frames` is the frame count when it is known; a file still being written says
 * 0, which readers take as "read to the end".
 */
export function ivfFileHeader(size: IvfSize, frames = 0): Uint8Array {
  for (const side of [size.width, size.height]) {
    if (!Number.isSafeInteger(side) || side <= 0 || side > IVF_MAX_SIDE) {
      throw new Error(`an IVF side must be a whole number from 1 to ${IVF_MAX_SIDE}: ${side}`);
    }
  }
  const bytes = new Uint8Array(IVF_FILE_HEADER_BYTES);
  const view = new DataView(bytes.buffer);
  bytes.set(SIGNATURE, 0);
  view.setUint16(4, 0, true); // version
  view.setUint16(6, IVF_FILE_HEADER_BYTES, true);
  bytes.set(FOURCC_H264, 8);
  view.setUint16(12, size.width, true);
  view.setUint16(14, size.height, true);
  view.setUint32(16, TIMEBASE_DENOMINATOR, true);
  view.setUint32(20, TIMEBASE_NUMERATOR, true);
  view.setUint32(24, frames, true);
  return bytes;
}

/** One frame's header: its length and its timestamp, ms. */
export function ivfFrameHeader(length: number, pts: number): Uint8Array {
  if (!Number.isSafeInteger(pts) || pts < 0) {
    throw new Error(`an IVF timestamp must be a whole number of ms, not negative: ${pts}`);
  }
  const bytes = new Uint8Array(IVF_FRAME_HEADER_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, length, true);
  view.setBigUint64(4, BigInt(pts), true);
  return bytes;
}

/** A whole IVF file of `frames` in order. */
export function ivfFile(
  size: IvfSize,
  frames: ReadonlyArray<{ pts: number; data: Uint8Array }>
): Uint8Array {
  const parts: Uint8Array[] = [ivfFileHeader(size, frames.length)];
  for (const frame of frames) {
    parts.push(ivfFrameHeader(frame.data.length, frame.pts), frame.data);
  }
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** One frame of a read file: its timestamp and where its bytes are, `[start, end)`. */
export type IvfFrame = { pts: number; start: number; end: number };

/**
 * The size and the whole frames of an IVF file of H.264, or null when it is not one. A frame cut
 * short (a file still being written) ends the list.
 */
export function readIvf(bytes: Uint8Array): (IvfSize & { frames: IvfFrame[] }) | null {
  if (bytes.length < IVF_FILE_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!SIGNATURE.every((b, i) => bytes[i] === b)) return null;
  if (!FOURCC_H264.every((b, i) => bytes[8 + i] === b)) return null;
  const headerBytes = view.getUint16(6, true);
  if (headerBytes < IVF_FILE_HEADER_BYTES) return null;
  const frames: IvfFrame[] = [];
  let at = headerBytes;
  while (at + IVF_FRAME_HEADER_BYTES <= bytes.length) {
    const length = view.getUint32(at, true);
    const pts = Number(view.getBigUint64(at + 4, true));
    const start = at + IVF_FRAME_HEADER_BYTES;
    if (start + length > bytes.length) break;
    frames.push({ pts, start, end: start + length });
    at = start + length;
  }
  return { width: view.getUint16(12, true), height: view.getUint16(14, true), frames };
}
