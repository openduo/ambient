// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * Frames from the room's H.264 video, decoded as the chunks arrive: one long-lived ffmpeg per
 * connection turns every chunk into a JPEG at the mjpeg encoder's highest quality, so when speech
 * ends the decision frame is already a picture, read by the judge, the facing check and the face
 * overlay.
 *
 * **Each JPEG finds its chunk by timestamp, never by count.** Every chunk goes into the decoder's
 * IVF stream with a pts of its own; ffmpeg carries it through the decode (`-copyts`), and the
 * `showinfo` filter prints it on stderr for each frame it passes on. The k-th `showinfo` line and
 * the k-th JPEG on stdout are the same output frame (the filter's own `n` is checked against k), and
 * the pts names the chunk. A chunk the decoder skips is simply never named, so no later frame moves
 * onto the wrong chunk; it is known to be gone once a later chunk's frame comes out, as frames come
 * out in the order they go in (Constrained Baseline has no B-frames).
 *
 * **Frames come out as they go in.** The decoder runs on one thread (frame threads would hold
 * frames back by their count), and stream probing is off (it would read seconds of input before
 * decoding the first frame); the IVF header already gives the stream's size.
 *
 * **The JPEG holds the frame's own colours.** mjpeg writes full-range BT.601 YCbCr, the JPEG
 * convention; browser encoders tag their video BT.709. The scaler converts the frame to the JPEG's
 * matrix and range before the encoder, so a reader of the JPEG sees the colours the camera saw.
 *
 * Decoded JPEGs are kept for the freshness bound plus the segmenter's hangover behind the newest
 * one: the frame an utterance's end picks is at most that old when the end is reported. They belong
 * to the connection, not to one decoder: a decoder stopped at a gap or replaced by a new stream
 * leaves its frames to age out; only the connection's end drops them. The room keeps the frame it
 * picked with its chunk.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";

import { ivfFileHeader, ivfFrameHeader, type AmbientVideoConfig } from "@openduo/ambient-protocol";

import { CAPTURE_RATE } from "../perception-defaults";
import { FFMPEG_THREAD_ARGS, remuxArgs, yieldCpu } from "./clip";
import { ivfOf, nextPts, sameSize, type Picture, type VideoChunk } from "./ring";

/** One decoded frame: the pts its chunk went in with, and the frame as JPEG. */
export type DecodedFrame = { pts: number; jpeg: Buffer; width: number; height: number };

/** One running ffmpeg: chunks in, in decode order, each with its pts. */
export type FrameDecoder = {
  write(pts: number, data: Buffer): void;
  /** Ends the decoder; `exit` is not reported for a decoder stopped here. */
  stop(): void;
};

/**
 * Starts a decoder for a stream of `size`. `frame` is called for each decoded frame, `exit` once
 * when the decoder ends by itself.
 */
export type FrameDecoderStart = (
  size: { width: number; height: number },
  on: { frame(frame: DecodedFrame): void; exit(reason: string): void }
) => FrameDecoder;

/** ffmpeg arguments that decode an IVF stream on stdin to one JPEG per frame on stdout. */
export function decodeArgs(): string[] {
  return [
    ...["-hide_banner", "-nostdin", "-loglevel", "info", "-nostats"],
    // Decoder side: one thread, so no frame waits for others; no probing, so none waits for input.
    ...["-threads", "1", "-nofind_stream_info", "-copyts"],
    ...["-f", "ivf", "-i", "pipe:0"],
    // After showinfo: the conversion must not hide the frame's pts or its own colour tags.
    ...["-vf", "showinfo=checksum=0,scale=out_color_matrix=bt601:out_range=pc"],
    ...["-fps_mode", "passthrough", ...FFMPEG_THREAD_ARGS],
    ...["-c:v", "mjpeg", "-qmin", "1", "-q:v", "1", "-f", "image2pipe", "pipe:1"]
  ];
}

/** The output frame number and pts of a `showinfo` line; null for any other line. */
export function showinfoOf(line: string): { n: number; pts: number } | null {
  if (!line.includes("Parsed_showinfo")) return null;
  const m = /\bn:\s*(\d+)\s+pts:\s*(-?\d+)/.exec(line);
  return m ? { n: Number(m[1]), pts: Number(m[2]) } : null;
}

/** JPEG markers: start and end of image, start of scan, and the restart markers between. */
const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
const isRst = (m: number) => m >= 0xd0 && m <= 0xd7;
/** Start-of-frame markers: every one but DHT (C4), JPG (C8) and DAC (CC). */
const isSof = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

/** How far a JPEG has been read: the next byte to look at, and its size once its header came. */
type JpegCursor = { at: number; inScan: boolean; size: { width: number; height: number } | null };

/**
 * Reads the JPEG at the start of `buf` by its segments, from where `cursor` left off: where it ends
 * and its size, or null while it is incomplete (the cursor then holds the place to go on from).
 * Throws when the bytes are not a JPEG.
 */
function readJpeg(
  buf: Buffer,
  cursor: JpegCursor
): { end: number; width: number; height: number } | null {
  if (buf.length < 2) return null;
  if (buf[0] !== 0xff || buf[1] !== SOI) throw new Error("decoder output is not a JPEG");
  let i = Math.max(cursor.at, 2);
  try {
    for (;;) {
      if (cursor.inScan) {
        // Entropy-coded data: a 0xFF in it is followed by 0x00 (stuffing) or a restart marker.
        for (;;) {
          if (i + 1 >= buf.length) return null;
          const next = buf[i + 1]!;
          if (buf[i] === 0xff && next !== 0x00 && !isRst(next)) break;
          i += 1;
        }
        cursor.inScan = false;
      }
      // A marker may be preceded by any number of fill bytes (0xFF).
      while (i + 1 < buf.length && buf[i] === 0xff && buf[i + 1] === 0xff) i += 1;
      if (i + 1 >= buf.length) return null;
      if (buf[i] !== 0xff) throw new Error("decoder output is not a JPEG");
      const marker = buf[i + 1]!;
      if (marker === EOI) {
        if (!cursor.size) throw new Error("decoder output is a JPEG without a frame header");
        return { end: i + 2, ...cursor.size };
      }
      // Restart markers come only inside entropy-coded data, which the scan loop above steps over.
      if (i + 4 > buf.length) return null;
      const length = buf.readUInt16BE(i + 2);
      if (isSof(marker)) {
        if (i + 9 > buf.length) return null;
        cursor.size = { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      if (i + 2 + length > buf.length) return null;
      i += 2 + length;
      if (marker === SOS) cursor.inScan = true;
    }
  } finally {
    cursor.at = i;
  }
}

/** Splits a stream of concatenated JPEGs into whole ones as its bytes arrive. Throws on non-JPEG. */
export function createJpegReader(): (
  data: Buffer
) => Array<{ jpeg: Buffer; width: number; height: number }> {
  let pending: Buffer = Buffer.alloc(0);
  let cursor: JpegCursor = { at: 0, inScan: false, size: null };
  return (data) => {
    pending = pending.length ? Buffer.concat([pending, data]) : data;
    const out: Array<{ jpeg: Buffer; width: number; height: number }> = [];
    for (;;) {
      const found = readJpeg(pending, cursor);
      if (!found) break;
      // A copy: the frame must not keep the rest of the read buffer alive.
      out.push({
        jpeg: Buffer.from(pending.subarray(0, found.end)),
        width: found.width,
        height: found.height
      });
      pending = pending.subarray(found.end);
      cursor = { at: 0, inScan: false, size: null };
    }
    return out;
  };
}

/**
 * Pairs the `showinfo` lines of stderr with the JPEGs of stdout, frame for frame. Returns the
 * frames paired by each call; throws when a line's frame number is not the next one (a line was
 * lost, and pairing on would move every later frame). A number 0 is a new start: ffmpeg rebuilds
 * the filter graph when the frames' format changes (a key frame with another colour range), and the
 * new `showinfo` counts from 0 again.
 */
export function createFramePairing(): {
  stdout(data: Buffer): DecodedFrame[];
  stderr(data: Buffer | string): DecodedFrame[];
  /** The last stderr lines not from `showinfo`, for an error message. */
  tail(): string;
} {
  const read = createJpegReader();
  const shown: number[] = [];
  const jpegs: Array<{ jpeg: Buffer; width: number; height: number }> = [];
  let paired = 0;
  /** Frames before the filter graph's last start. */
  let base = 0;
  let line = "";
  let tail = "";
  const pair = (): DecodedFrame[] => {
    const out: DecodedFrame[] = [];
    while (shown.length && jpegs.length) {
      out.push({ pts: shown.shift()!, ...jpegs.shift()! });
      paired += 1;
    }
    return out;
  };
  return {
    stdout(data) {
      jpegs.push(...read(data));
      return pair();
    },
    stderr(data) {
      line += String(data);
      const lines = line.split("\n");
      line = lines.pop()!;
      for (const l of lines) {
        if (l.includes("Parsed_showinfo")) {
          const info = showinfoOf(l);
          if (!info) continue;
          const count = paired + shown.length;
          if (info.n === 0) base = count;
          else if (info.n !== count - base) {
            throw new Error(`decoder frame ${info.n} came where ${count - base} was due`);
          }
          shown.push(info.pts);
          continue;
        }
        if (l.trim()) tail = `${tail}${l}\n`.slice(-300);
      }
      return pair();
    },
    tail: () => tail
  };
}

/** One ffmpeg per decoder, at the lowest CPU priority like every sight ffmpeg. */
export function createFrameDecoderStart(opts: { ffmpegPath: string }): FrameDecoderStart {
  return (size, on) => {
    const child = spawn(opts.ffmpegPath, decodeArgs(), { stdio: ["pipe", "pipe", "pipe"] });
    yieldCpu(child.pid);
    const pairing = createFramePairing();
    let ended = false;
    const end = (reason: string | null) => {
      if (ended) return;
      ended = true;
      child.kill("SIGKILL");
      if (reason !== null) on.exit(reason);
    };
    const take = (read: () => DecodedFrame[]) => {
      if (ended) return;
      let frames: DecodedFrame[];
      try {
        frames = read();
      } catch (error) {
        end(String(error));
        return;
      }
      for (const frame of frames) on.frame(frame);
    };
    child.stdout.on("data", (data: Buffer) => take(() => pairing.stdout(data)));
    child.stderr.on("data", (data: Buffer) => take(() => pairing.stderr(data)));
    child.on("error", (error) => end(String(error)));
    child.on("close", (code, signal) =>
      end(`ffmpeg exited (${String(code ?? signal)}): ${pairing.tail()}`)
    );
    // An ffmpeg that exits closes the pipe; `close` reports why.
    child.stdin.on("error", () => {});
    child.stdin.write(ivfFileHeader(size));
    return {
      write(pts, data) {
        if (ended) return;
        child.stdin.write(ivfFrameHeader(data.length, pts));
        child.stdin.write(data);
      },
      stop: () => end(null)
    };
  };
}

/** One connection's decoded video. */
export type VideoFrames = {
  /** A chunk the room's ring took, in decode order. A key frame starts a decoder when needed. */
  add(chunk: VideoChunk): void;
  /**
   * The chunk's frame as a picture, once decoded. Rejects when it can no longer come: its decoder
   * stopped or skipped it, it aged out, or it was never given to a decoder.
   */
  frameOf(chunk: VideoChunk): Promise<Picture>;
  /** Stop the decoder: what it has not decoded never comes; what it decoded stays. */
  stop(): void;
  /** Stop the decoder and drop every frame: the connection is gone. */
  close(): void;
};

type Waiter = { resolve: (picture: Picture) => void; reject: (error: Error) => void };
/** A chunk in a decoder, its frame not out yet. */
type Pending = { chunk: VideoChunk; pts: number; waiters: Waiter[] };
type Run = {
  decoder: FrameDecoder;
  config: AmbientVideoConfig;
  firstAt: number;
  lastPts: number;
  /** In decode order, which is pts order. */
  byPts: Map<number, Pending>;
  byChunk: Map<VideoChunk, Pending>;
};

export function createVideoFrames(deps: {
  start: FrameDecoderStart;
  /** How long decoded frames are kept behind the newest, by capture time, ms. */
  keepMs: number;
  onLog?: (message: string, detail?: Record<string, unknown>) => void;
}): VideoFrames {
  let run: Run | null = null;
  /** Decoded frames of this connection's decoders, kept for `keepMs` behind the newest. */
  const kept = new Map<VideoChunk, Picture>();

  const fail = (p: Pending, why: string) => {
    for (const w of p.waiters) w.reject(new Error(why));
  };

  /** The current run ends: its waits reject, its decoded frames stay. */
  function end(r: Run, why: string): void {
    run = null;
    for (const p of r.byPts.values()) fail(p, why);
  }

  function decoded(r: Run, frame: DecodedFrame): void {
    const entry = r.byPts.get(frame.pts);
    if (!entry) {
      // Past the start check this cannot happen; if it does, the mapping is not to be trusted.
      r.decoder.stop();
      end(r, `decoder sent pts ${frame.pts}, which no chunk went in with`);
      deps.onLog?.("sight video decoder sent an unknown frame, stopped", { pts: frame.pts });
      return;
    }
    // Frames come out in the order they went in: a chunk still waiting before this one was skipped.
    for (const p of r.byPts.values()) {
      r.byPts.delete(p.pts);
      r.byChunk.delete(p.chunk);
      if (p === entry) break;
      fail(p, "decoder skipped the frame");
    }
    const picture: Picture = {
      at: entry.chunk.at,
      recvAt: entry.chunk.recvAt,
      mime: "image/jpeg",
      width: frame.width,
      height: frame.height,
      bytes: frame.jpeg
    };
    kept.set(entry.chunk, picture);
    for (const w of entry.waiters) w.resolve(picture);
    const before = picture.at - deps.keepMs;
    for (const [chunk, p] of kept) if (p.at < before) kept.delete(chunk);
  }

  function startAt(key: VideoChunk): Run {
    const r: Run = {
      decoder: null as unknown as FrameDecoder,
      config: key.config,
      firstAt: key.at,
      lastPts: -1,
      byPts: new Map(),
      byChunk: new Map()
    };
    r.decoder = deps.start(
      { width: key.config.width, height: key.config.height },
      {
        frame: (frame) => decoded(r, frame),
        // A decoder reports neither frames nor its exit once stopped, so `r` is the current run.
        exit: (reason) => {
          end(r, `decoder exited: ${reason}`);
          deps.onLog?.("sight video decoder exited", { reason });
        }
      }
    );
    return r;
  }

  function stop(): void {
    if (!run) return;
    run.decoder.stop();
    end(run, "decoder stopped");
  }

  return {
    add(chunk) {
      // A decoder decodes one size: a turn to portrait restarts it; a rate change or a camera
      // switch (`view`) does not.
      if (chunk.key && run && !sameSize(run.config, chunk.config)) stop();
      if (!run) {
        if (!chunk.key) return;
        run = startAt(chunk);
      }
      const r = run;
      const pts = nextPts(r.lastPts, chunk.at - r.firstAt);
      r.lastPts = pts;
      const entry: Pending = { chunk, pts, waiters: [] };
      r.byPts.set(pts, entry);
      r.byChunk.set(chunk, entry);
      r.decoder.write(pts, chunk.data);
    },
    frameOf(chunk) {
      const picture = kept.get(chunk);
      if (picture) return Promise.resolve(picture);
      const entry = run?.byChunk.get(chunk);
      if (!entry) return Promise.reject(new Error("frame is not held by a decoder"));
      return new Promise((resolve, reject) => entry.waiters.push({ resolve, reject }));
    },
    stop,
    close() {
      stop();
      kept.clear();
    }
  };
}

/** The pts the start check's frame goes in with: any but 0 (see `checkVideoTools`). */
const CHECK_PTS = 1;

/**
 * Encode one synthetic frame at the captured size with libx264 (which the clip writer already
 * needs), decode it with the decoder's own arguments, and remux it with the clip's. Run at start
 * when the room asks for video, so an ffmpeg without the IVF demuxer, the H.264 decoder, the
 * `showinfo` and `scale` filters, the colour conversion or the mjpeg encoder, or one that does not
 * keep a frame's pts, refuses the start instead of sending every request without
 * its picture.
 */
export function checkVideoTools(
  ffmpegPath: string,
  capture: { width: number; height: number }
): void {
  const h264 = execFileSync(
    ffmpegPath,
    [
      ...["-hide_banner", "-nostdin", "-loglevel", "error"],
      ...["-f", "lavfi", "-i", `color=c=gray:s=${capture.width}x${capture.height}`],
      ...["-frames:v", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", ...FFMPEG_THREAD_ARGS],
      ...["-f", "h264", "pipe:1"]
    ],
    { stdio: ["ignore", "pipe", "pipe"], maxBuffer: Infinity }
  );
  const config = { width: capture.width, height: capture.height };
  const chain: VideoChunk[] = [{ seq: 0, at: 0, recvAt: 0, key: true, data: h264, config }];
  const decoded = spawnSync(ffmpegPath, decodeArgs(), {
    // Any pts but 0: a decoder that moved timestamps to start at 0 would read 0 back.
    input: Buffer.concat([ivfFileHeader(config), ivfFrameHeader(h264.length, CHECK_PTS), h264]),
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: Infinity
  });
  let frames: DecodedFrame[] = [];
  let why = "";
  try {
    const pairing = createFramePairing();
    frames = [
      ...pairing.stderr(decoded.stderr ?? ""),
      ...pairing.stdout(decoded.stdout ?? Buffer.alloc(0))
    ];
    why = pairing.tail();
  } catch (error) {
    why = String(error);
  }
  const frame = frames[0];
  if (
    decoded.status !== 0 ||
    frames.length !== 1 ||
    frame!.pts !== CHECK_PTS ||
    frame!.width !== capture.width ||
    frame!.height !== capture.height
  ) {
    throw new Error(
      "ffmpeg did not decode an H.264 frame to a JPEG with its pts: " +
        String(decoded.error ?? why).slice(0, 300)
    );
  }
  execFileSync(
    ffmpegPath,
    remuxArgs({
      video: "pipe:0",
      videoOffsetS: 0,
      audio: ["-f", "lavfi", "-i", `anullsrc=r=${CAPTURE_RATE}:cl=mono`],
      // The silent source never ends; the one frame does.
      out: ["-shortest", "-f", "mp4", "/dev/null"]
    }),
    { input: ivfOf(chain), stdio: ["pipe", "ignore", "pipe"] }
  );
}
