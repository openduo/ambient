// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * One utterance's clip, with the window's decoded room audio as AAC, in one MP4. The clip is the
 * room's video at its full frame rate, remuxed from the ring without re-encoding: every frame at its
 * capture time, from the key frame its first frame in the window decodes from. A window that spans
 * a size change (a turn between landscape and portrait) is cut at the change and keeps the part
 * with the window's end, so the clip holds one size, as its one IVF header does (`ring.ts`).
 *
 * **Two clocks.** Frames carry the edge's capture time; audio carries this host's
 * receive time. Both hosts keep NTP time, so the two are placed on one axis as they are; the offset
 * between them (network delay plus clock skew) is not corrected, and `skewMs` in the event log
 * measures it. The later of the two starts after the earlier by its offset: video through
 * `-itsoffset`, audio through silence written before it, since ffmpeg ignores `-itsoffset` on a raw
 * audio input.
 *
 * Encoder settings are ffmpeg's defaults: the clip is kept for labelling, and no setting here was
 * chosen for it.
 */

import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { constants as osConstants, setPriority } from "node:os";
import path from "node:path";

import { CAPTURE_RATE } from "../perception-defaults";
import { ivfOf, type AudioSpan, type VideoChunk } from "./ring";

export type ClipJob = {
  /** The window's video, at least one chunk: the clip is remuxed from it. */
  video: readonly VideoChunk[];
  audio: AudioSpan | null;
  /** The window's end. Same clock as the video. */
  to: number;
  out: string;
};

export type ClipWriter = (job: ClipJob) => Promise<void>;

/**
 * ffmpeg runs on one thread at the lowest priority: it shares the host with the models, clips are
 * written one at a time, and a remux or one connection's video decoded at its frame rate need no
 * more.
 */
export const FFMPEG_THREAD_ARGS = ["-threads", "1", "-filter_threads", "1"] as const;

/** Bytes of one sample of the room audio: s16le, mono. */
const PCM_SAMPLE_BYTES = 2;

/** yuv420p needs even sides; a picture of odd size loses its last row or column. */
const EVEN_SIZE = "scale=trunc(iw/2)*2:trunc(ih/2)*2";

/** Give a child process the lowest CPU priority; one already gone needs none. */
export function yieldCpu(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    setPriority(pid, osConstants.priority.PRIORITY_LOW);
  } catch {
    // Exited before it could be lowered.
  }
}

/**
 * Clips are written one at a time: a room speaks one utterance at a time, and a queue keeps a
 * burst of short utterances from starting a burst of encoders.
 */
export function createClipWriter(opts: {
  ffmpegPath: string;
  scratchDir: string;
  /** What this host's ffmpeg took to encode the start check (`checkEncoder`), ms. */
  startMs: number;
}): ClipWriter {
  let chain: Promise<void> = Promise.resolve();
  return (job) => {
    const run = chain.then(() => writeClip(opts, job));
    chain = run.catch(() => {});
    return run;
  };
}

/**
 * Where the video and the audio start on the clip's axis, s: the earlier of the two starts at 0.
 * Exported so the timing can be checked without ffmpeg.
 */
export function clipOffsets(
  firstAt: number,
  audio: AudioSpan | null
): { videoOffsetS: number; audioOffsetS: number | null } {
  const t0 = Math.min(firstAt, audio?.startAt ?? firstAt);
  return {
    videoOffsetS: (firstAt - t0) / 1000,
    audioOffsetS: audio ? (audio.startAt - t0) / 1000 : null
  };
}

/** The window's audio as the clip's input: silence for its offset, then the audio itself. */
export function paddedPcm(pcm: Buffer, offsetS: number): Buffer {
  const silence = Buffer.alloc(Math.round(offsetS * CAPTURE_RATE) * PCM_SAMPLE_BYTES);
  return silence.length ? Buffer.concat([silence, pcm]) : pcm;
}

/**
 * ffmpeg arguments that remux an IVF file of H.264 with stream copy, every frame at its own
 * timestamp, and add an audio input as AAC. `audio` is the audio's input arguments, `-i`
 * included, its offset already in it (`paddedPcm`); `out` ends the command.
 */
export function remuxArgs(plan: {
  video: string;
  videoOffsetS: number;
  audio: string[] | null;
  out: string[];
}): string[] {
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"];
  args.push("-itsoffset", plan.videoOffsetS.toFixed(3), "-f", "ivf", "-i", plan.video);
  if (plan.audio) args.push(...plan.audio);
  args.push("-map", "0:v", "-c:v", "copy");
  if (plan.audio) args.push("-map", "1:a", "-c:a", "aac");
  args.push("-movflags", "+faststart", ...FFMPEG_THREAD_ARGS, ...plan.out);
  return args;
}

/** The raw audio input of a clip: 16 kHz mono s16le from `file`. */
function pcmInput(file: string): string[] {
  return ["-f", "s16le", "-ar", String(CAPTURE_RATE), "-ac", "1", "-i", file];
}

/**
 * The window's video remuxed, not encoded: each frame keeps its bytes and its capture time, so the
 * clip has the capture's full frame rate at no encoding cost. Same deadline as an encode.
 */
async function writeClip(
  opts: { ffmpegPath: string; scratchDir: string; startMs: number },
  job: ClipJob
): Promise<void> {
  const first = job.video[0];
  if (!first) throw new Error("a clip needs at least one frame");
  const firstAt = first.at;
  const offsets = clipOffsets(firstAt, job.audio);
  await mkdir(opts.scratchDir, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(opts.scratchDir, "clip-"));
  try {
    const video = path.join(dir, "video.ivf");
    await writeFile(video, ivfOf(job.video), { mode: 0o600 });
    let audio: string[] | null = null;
    if (job.audio && offsets.audioOffsetS !== null) {
      const pcm = path.join(dir, "audio.pcm");
      await writeFile(pcm, paddedPcm(job.audio.pcm, offsets.audioOffsetS), { mode: 0o600 });
      audio = pcmInput(pcm);
    }
    const tmpOut = path.join(dir, "clip.mp4");
    const args = remuxArgs({ video, videoOffsetS: offsets.videoOffsetS, audio, out: [tmpOut] });
    await run(opts.ffmpegPath, args, footageMs(job, firstAt) + opts.startMs);
    await keep(tmpOut, job.out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * An encode may take as long as the footage it encodes plus what ffmpeg took to start and encode
 * the start check on this host: the room makes footage in real time, so an encoder slower than that
 * would queue clips without end, and a hung one would hold the queue forever. The start time keeps
 * a window of one or two frames from being cut before ffmpeg is up.
 */
function footageMs(job: ClipJob, firstAt: number): number {
  return (
    Math.max(job.to, job.audio ? job.audio.startAt : firstAt) -
    Math.min(firstAt, job.audio?.startAt ?? firstAt)
  );
}

/** Move a finished clip to its place, readable by its owner only. */
async function keep(tmpOut: string, out: string): Promise<void> {
  await mkdir(path.dirname(out), { recursive: true, mode: 0o700 });
  await chmod(tmpOut, 0o600);
  await rename(tmpOut, out);
}

/**
 * The deadline settles the promise itself, not the child's exit: a process that keeps ffmpeg's
 * pipes open after the kill (a wrapper that forks) must not hold the clip queue.
 */
function run(file: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const child = execFile(file, args, (error, _stdout, stderr) =>
      settle(error ? new Error(`ffmpeg failed: ${String(stderr).slice(0, 300)}`) : undefined)
    );
    yieldCpu(child.pid);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle(new Error(`ffmpeg took longer than the footage (${Math.round(timeoutMs)} ms)`));
    }, timeoutMs);
  });
}

/**
 * Encode a half-second of synthetic picture and sound at the capture's size and rate. Run at start,
 * so an ffmpeg without libx264 (the video tools check makes its test frame with it) or aac (the
 * clip's audio) fails the start check instead of every clip later. Returns how long it took, ms: the
 * time ffmpeg needs to start and encode on this host, which every clip's deadline adds.
 */
export function checkEncoder(
  ffmpegPath: string,
  capture: { width: number; height: number; fps: number }
): number {
  const started = performance.now();
  execFileSync(
    ffmpegPath,
    [
      "-hide_banner",
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=black:s=${capture.width}x${capture.height}:r=${capture.fps}:d=0.5`,
      "-f",
      "lavfi",
      "-i",
      `anullsrc=r=${CAPTURE_RATE}:cl=mono`,
      "-t",
      "0.5",
      "-vf",
      EVEN_SIZE,
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-fps_mode",
      "vfr",
      "-c:a",
      "aac",
      ...FFMPEG_THREAD_ARGS,
      "-f",
      "mp4",
      "-y",
      "/dev/null"
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  return performance.now() - started;
}
