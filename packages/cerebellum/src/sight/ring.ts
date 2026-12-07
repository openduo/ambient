// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * The room's recent video and decoded audio, kept for the decision picture and the clip. Both are
 * pruned by this host's receive time against one horizon the room derives; nothing here chooses a
 * length.
 */

import { ivfFile, type AmbientVideoConfig } from "@openduo/ambient-protocol";

import { CAPTURE_RATE } from "../perception-defaults";

/** One frame of the room's video, decoded to a JPEG (`video.ts`). */
export type Picture = {
  /** The edge's wall clock when the frame was captured, ms since the epoch. */
  at: number;
  /** This host's clock when the frame's chunk arrived whole. */
  recvAt: number;
  mime: "image/jpeg";
  width: number;
  height: number;
  bytes: Buffer;
};

/** One decoded packet: 16 kHz mono s16le, received at `recvAt`. */
type AudioChunk = { recvAt: number; pcm: Buffer };

export type AudioSpan = {
  /** Where the first sample sits on this host's clock: its packet's receive time minus its length. */
  startAt: number;
  pcm: Buffer;
};

export type AudioRing = {
  add(pcm: Buffer, recvAt: number): void;
  /** The packets overlapping `[from, to]`, joined in arrival order; null when none. */
  between(from: number, to: number): AudioSpan | null;
  prune(recvAt: number): void;
};

const BYTES_PER_MS = (CAPTURE_RATE * 2) / 1000;

export function createAudioRing(): AudioRing {
  const chunks: AudioChunk[] = [];
  const startOf = (c: AudioChunk) => c.recvAt - c.pcm.length / BYTES_PER_MS;
  return {
    add(pcm, recvAt) {
      if (pcm.length) chunks.push({ recvAt, pcm });
    },
    between(from, to) {
      const hit = chunks.filter((c) => c.recvAt >= from && startOf(c) <= to);
      if (!hit.length) return null;
      return { startAt: startOf(hit[0]!), pcm: Buffer.concat(hit.map((c) => c.pcm)) };
    },
    prune(recvAt) {
      let drop = 0;
      while (drop < chunks.length && chunks[drop]!.recvAt < recvAt) drop += 1;
      if (drop) chunks.splice(0, drop);
    }
  };
}

/**
 * One chunk of the room's H.264 video: one access unit of the Annex B byte stream, as the capture
 * master encoded it.
 */
export type VideoChunk = {
  /** The edge's chunk count on its connection, u32. */
  seq: number;
  /**
   * The edge's wall clock at the frame's capture, ms since the epoch: re-anchored at every encoder
   * run, then carried forward on the camera's frame times, strictly increasing on a connection.
   */
  at: number;
  /** This host's clock when the chunk's last part arrived. */
  recvAt: number;
  key: boolean;
  data: Buffer;
  /** The decoder configuration of the key frame that starts this chunk's chain. */
  config: AmbientVideoConfig;
};

/** Whether two decoder configurations decode alike: the same size. The camera (`view`) does not matter. */
export function sameSize(a: AmbientVideoConfig, b: AmbientVideoConfig): boolean {
  return a.width === b.width && a.height === b.height;
}

/**
 * The room's recent video. A chunk decodes only from its chain: every chunk from its key frame on.
 * The ring is given whole chains only (the connection drops what follows a gap until the next key
 * frame), so a chunk's chain starts at the nearest key frame before it in arrival order.
 */
export type VideoRing = {
  add(chunk: VideoChunk): void;
  /** The frame taken nearest `ms` and at most `freshMs` from it; the earlier of two as near. */
  nearest(ms: number, freshMs: number): VideoChunk | null;
  /**
   * What a clip of `[from, to]` remuxes: every chunk from the key frame of the first frame taken in
   * the window through the last one, in decode order; empty when no frame was taken in it. A clip
   * holds one size, as its one IVF header does, so across a size change (a turn between landscape
   * and portrait) it starts at the last key frame of a new size: the part kept holds the window's
   * end, the room nearest the turn. No re-encode.
   */
  between(from: number, to: number): VideoChunk[];
  /**
   * Drop chunks received before `recvAt`, except the head of a chain whose later chunks stay: those
   * still decode only from it.
   */
  prune(recvAt: number): void;
  size(): number;
};

export function createVideoRing(): VideoRing {
  /**
   * In arrival order, which is decode order. The first chunk is always a key frame: a connection
   * adds a delta only to the chain its key frame started, and `prune` keeps the head of every chain
   * it keeps.
   */
  const chunks: VideoChunk[] = [];
  /** The key frame at or before index `i`. */
  const keyBefore = (i: number): number => {
    let k = i;
    while (!chunks[k]!.key) k -= 1;
    return k;
  };
  return {
    add(chunk) {
      chunks.push(chunk);
    },
    nearest(ms, freshMs) {
      let best: VideoChunk | null = null;
      for (const c of chunks) {
        const off = Math.abs(c.at - ms);
        if (off > freshMs) continue;
        if (
          !best ||
          off < Math.abs(best.at - ms) ||
          (off === Math.abs(best.at - ms) && c.at < best.at)
        )
          best = c;
      }
      return best;
    },
    between(from, to) {
      let first = -1;
      let last = -1;
      chunks.forEach((c, i) => {
        if (c.at < from || c.at > to) return;
        if (first < 0) first = i;
        last = i;
      });
      if (first < 0) return [];
      let start = keyBefore(first);
      for (let i = start + 1; i <= last; i += 1) {
        if (chunks[i]!.key && !sameSize(chunks[i]!.config, chunks[start]!.config)) start = i;
      }
      return chunks.slice(start, last + 1);
    },
    prune(recvAt) {
      let keep = chunks.findIndex((c) => c.recvAt >= recvAt);
      if (keep < 0) keep = chunks.length;
      else keep = keyBefore(keep);
      if (keep) chunks.splice(0, keep);
    },
    size: () => chunks.length
  };
}

/**
 * The IVF file ffmpeg reads `chunks` from: each frame stamped with its capture time relative to the
 * first, so a remux keeps the capture's own timing. A time that does not go forward (an edge clock
 * stepped back) is placed one ms after the frame before it, the least the container accepts.
 */
export function ivfOf(chunks: readonly VideoChunk[]): Buffer {
  const first = chunks[0];
  if (!first) throw new Error("an IVF file needs at least one frame");
  let previous = -1;
  const frames = chunks.map((c) => {
    const pts = nextPts(previous, c.at - first.at);
    previous = pts;
    return { pts, data: c.data };
  });
  return Buffer.from(ivfFile(first.config, frames));
}

/**
 * A frame's IVF timestamp: its capture time relative to the stream's first frame, ms, or one ms
 * after the frame before it (`previous`, -1 for none) when that time does not go forward.
 */
export function nextPts(previous: number, relativeMs: number): number {
  return Math.max(previous + 1, Math.round(relativeMs));
}
