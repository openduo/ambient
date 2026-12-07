// Copyright 2026 openduo
// SPDX-License-Identifier: Apache-2.0

/**
 * ── IVF files of H.264 ──
 *
 * A file header naming H.264 and a millisecond time base, then each frame behind its length and
 * timestamp; a reader gets back every whole frame and stops at one cut short.
 */
import { describe, expect, it } from "vitest";

import {
  IVF_FILE_HEADER_BYTES,
  IVF_FRAME_HEADER_BYTES,
  ivfFile,
  ivfFileHeader,
  ivfFrameHeader,
  readIvf
} from "../src/index";

const SIZE = { width: 1280, height: 720 };

describe("an IVF file", () => {
  it("has the libvpx header: signature, H.264 fourcc, size, ms time base, frame count", () => {
    const header = ivfFileHeader(SIZE, 3);
    const view = new DataView(header.buffer);
    expect(header.length).toBe(IVF_FILE_HEADER_BYTES);
    expect(new TextDecoder().decode(header.subarray(0, 4))).toBe("DKIF");
    expect(view.getUint16(4, true)).toBe(0);
    expect(view.getUint16(6, true)).toBe(32);
    expect(new TextDecoder().decode(header.subarray(8, 12))).toBe("H264");
    expect([view.getUint16(12, true), view.getUint16(14, true)]).toEqual([1280, 720]);
    expect([view.getUint32(16, true), view.getUint32(20, true)]).toEqual([1000, 1]);
    expect(view.getUint32(24, true)).toBe(3);
    expect(new DataView(ivfFileHeader(SIZE).buffer).getUint32(24, true)).toBe(0);
  });

  it("puts each frame behind its length and 64-bit timestamp", () => {
    const at = 1_761_800_000_123;
    const header = ivfFrameHeader(5, at);
    const view = new DataView(header.buffer);
    expect(header.length).toBe(IVF_FRAME_HEADER_BYTES);
    expect(view.getUint32(0, true)).toBe(5);
    expect(Number(view.getBigUint64(4, true))).toBe(at);
  });

  it("reads back what it wrote, and stops at a frame cut short", () => {
    const frames = [
      { pts: 1_000, data: new Uint8Array([0, 0, 0, 1, 0x65]) },
      { pts: 1_040, data: new Uint8Array([0, 0, 0, 1, 0x41, 9]) },
      { pts: 1_130, data: new Uint8Array([0, 0, 0, 1, 0x41]) }
    ];
    const file = ivfFile(SIZE, frames);
    const read = readIvf(file)!;
    expect({ width: read.width, height: read.height }).toEqual(SIZE);
    expect(read.frames.map((f) => f.pts)).toEqual([1_000, 1_040, 1_130]);
    expect(read.frames.map((f) => Array.from(file.subarray(f.start, f.end)))).toEqual(
      frames.map((f) => Array.from(f.data))
    );
    expect(readIvf(file.subarray(0, file.length - 1))!.frames).toHaveLength(2);
    expect(readIvf(file.subarray(0, IVF_FILE_HEADER_BYTES))!.frames).toEqual([]);
  });

  it("is not read from anything else", () => {
    const file = ivfFile(SIZE, []);
    expect(readIvf(file.subarray(0, 31))).toBeNull();
    const vp8 = file.slice();
    vp8.set([0x56, 0x50, 0x38, 0x30], 8);
    expect(readIvf(vp8)).toBeNull();
    const other = file.slice();
    other[0] = 0;
    expect(readIvf(other)).toBeNull();
  });

  it("refuses a size or timestamp the format cannot hold", () => {
    expect(() => ivfFileHeader({ width: 65_536, height: 720 })).toThrow();
    expect(() => ivfFileHeader({ width: 0, height: 720 })).toThrow();
    expect(() => ivfFrameHeader(1, -1)).toThrow();
    expect(() => ivfFrameHeader(1, 1.5)).toThrow();
  });
});
