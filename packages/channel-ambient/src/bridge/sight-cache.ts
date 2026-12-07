// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * What the channel keeps of a room's camera, under the room's own directory:
 *
 *   `sight/stream/<YYYY-MM-DD>/<at>.ivf`          the room's H.264 video, one segment per key frame;
 *   `sight/keyframes/<YYYY-MM-DD>/<at>.png`       the raw picture of an ingress's turn, decoded
 *                                                 from the video;
 *   `sight/keyframes/<YYYY-MM-DD>/<at>.faces.jpg` the labelled copy that ingress carried.
 *
 * `at` is the capture time on the edge's clock, ms since the epoch; the day is the UTC date the
 * channel wrote the file. The brain reads key frames by the paths an ingress names; nothing else
 * reads them.
 *
 * **Video segments.** A segment is an IVF file named by its key frame's capture time: the key
 * frame and every chunk after it up to the next key frame, appended as they come, each stamped with
 * its own capture time, so the file plays alone and keeps the capture's timing. A chunk that does
 * not follow the segment's last (a gap in `seq`, modulo 2^32, so a wrap is not a gap) ends it, and
 * nothing is kept until the next key frame, since nothing in between would decode. The chunks are
 * the ones relayed to the cerebellum: the cache stops when the relay does. The raw picture of an ingress's turn is decoded
 * from its segment with ffmpeg, losslessly as PNG, when the channel has an ffmpeg
 * (`AMBIENT_SIGHT_FFMPEG`); without one the ingress names no raw picture.
 *
 * **Retention counts from the write, on the channel's clock** (a file's mtime across a restart).
 * The edge's clock may be wrong: a picture stamped in the past must not go on arrival, nor one
 * stamped in the future stay for good. The segment of a key frame's raw picture is found by its
 * name in the stream's day folders, newest first, so a skewed `at` still finds it.
 *
 * Files of an older channel (still pictures, `<at>.jpg`, in both directories) are expired like any
 * other file the directories own; nothing writes them any more.
 *
 * **Retention is exact, without a sweep interval.** Each directory keeps its files in write order
 * and arms one timer for the oldest file's end of retention; when it fires, every file due goes and
 * the timer is armed for the next. A file therefore lives its retention and no longer, idle room or
 * not, and no polling period has to be chosen. Only the oldest day is ever listed, once, so a long
 * collection costs no more per deletion than an hour of stream.
 *
 * At start each directory logs how many files it removed, and how much more it will grow at the
 * rate it has been written, against the free space of its file system.
 *
 * The content is room footage: directories are created 0700 and files 0600, like the record.
 */
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rmdir,
  stat,
  statfs,
  unlink,
  utimes,
  writeFile
} from "node:fs/promises";
import path from "node:path";

import {
  isNextVideoSeq,
  ivfFileHeader,
  ivfFrameHeader,
  readIvf,
  type AmbientIngressPicture,
  type VideoChunk
} from "@openduo/ambient-protocol";

import { RECORD_DIR_MODE, RECORD_FILE_MODE } from "../server/store";
import type { FrameDecoder } from "./video-frame";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Node's `setTimeout` ceiling: a longer delay fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export type SightCacheConfig = {
  /** How long a relayed video segment is kept. */
  streamRetentionMs: number;
  /** How long the pictures of an ingress are kept. */
  keyframeRetentionMs: number;
};

/**
 * The default values, for an installed kind config written before the `sight:` block existed: an
 * hour of stream answers "what was just on camera", a month of key frames keeps every picture the
 * brain was shown as long as the room's record is useful, and collecting keeps the stream a month
 * too.
 */
export const SIGHT_CACHE_DEFAULTS = {
  stream_retention_hours: 1,
  keyframe_retention_days: 30,
  collect: false,
  collect_stream_retention_days: 30
} as const;

function positive(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `kind config sight.${name} must be a positive number (got ${JSON.stringify(value)})`
    );
  }
  return value;
}

/** The kind config's `sight:` block; every key is optional and defaults to its value here. */
export function readSightCacheConfig(fm: Record<string, unknown> | undefined): SightCacheConfig {
  const raw = fm?.sight;
  const block =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const collect = block.collect;
  if (
    collect !== undefined &&
    collect !== true &&
    collect !== false &&
    collect !== "on" &&
    collect !== "off"
  ) {
    throw new Error(`kind config sight.collect must be on or off (got ${JSON.stringify(collect)})`);
  }
  const collecting = collect === true || collect === "on";
  const d = SIGHT_CACHE_DEFAULTS;
  const streamHours = positive(
    block.stream_retention_hours,
    "stream_retention_hours",
    d.stream_retention_hours
  );
  const keyframeDays = positive(
    block.keyframe_retention_days,
    "keyframe_retention_days",
    d.keyframe_retention_days
  );
  const collectDays = positive(
    block.collect_stream_retention_days,
    "collect_stream_retention_days",
    d.collect_stream_retention_days
  );
  return {
    streamRetentionMs: collecting ? collectDays * DAY_MS : streamHours * HOUR_MS,
    keyframeRetentionMs: keyframeDays * DAY_MS
  };
}

export type SightCache = {
  /**
   * Keep one relayed video chunk in its key frame's segment. Never throws; a failed write is
   * logged, and nothing more is kept until the next key frame.
   */
  keepVideo(chunk: VideoChunk): void;
  /**
   * Keep the pictures of one ingress: the labelled copy it carries, and the raw picture taken at
   * the same time, decoded from the stream's video. `raw` is null when the stream holds no frame
   * taken at `at`, or the frame could not be decoded. Rejects when the labelled copy cannot be
   * written.
   */
  keepKeyframe(picture: AmbientIngressPicture): Promise<{ labelled: string; raw: string | null }>;
  /** List what is on disk and start expiring it. */
  start(): void;
  stop(): void;
  /** Resolves once every write and deletion started so far has finished. For tests. */
  settled(): Promise<void>;
};

const DAY_NAME = /^\d{4}-\d{2}-\d{2}$/;
const FILE_AT = /^(\d+)\./;
const SEGMENT = /^(\d+)\.ivf$/;

/**
 * A capture time a file can be named by: a whole number of milliseconds a `Date` can hold
 * (ECMAScript bounds a time value by 8.64e15 ms), not before the epoch.
 */
function nameable(at: number): boolean {
  return Number.isSafeInteger(at) && at >= 0 && at <= 8.64e15;
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** A file and when it was written, on the channel's clock. */
type Entry = { writtenAt: number; file: string };

const byWrite = (a: Entry, b: Entry): number => a.writtenAt - b.writtenAt;

/** One directory of day folders whose files expire `retentionMs` after they were written. */
function createExpiringDir(opts: {
  root: string;
  retentionMs: number;
  now: () => number;
  freeSpace: (dir: string) => Promise<number>;
  log: (message: string, detail?: Record<string, unknown>) => void;
}) {
  const { root, retentionMs, now, freeSpace, log } = opts;
  /** Day folders on disk, oldest first. */
  let days: string[] = [];
  /** The oldest day's files, oldest first; null until it is listed. */
  let head: { day: string; entries: Entry[] } | null = null;
  let timer: NodeJS.Timeout | null = null;
  let timerAt = Infinity;
  let again = false;
  let stopped = true;
  /** Files this directory has deleted, for the count at start. */
  let removed = 0;

  /** Where a file written at `writtenAt` for a picture captured at `at` goes. */
  const fileFor = (writtenAt: number, at: number, suffix: string): string =>
    path.join(root, dayOf(writtenAt), `${at}${suffix}`);

  function arm(at: number): void {
    if (stopped || at >= timerAt) return;
    if (timer) clearTimeout(timer);
    timerAt = at;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, at - now()));
    timer = setTimeout(() => {
      timer = null;
      timerAt = Infinity;
      void expire();
    }, delay);
    timer.unref();
  }

  function insertSorted<T>(list: T[], item: T, key: (x: T) => number | string): void {
    let i = list.length;
    while (i > 0 && key(list[i - 1]!) > key(item)) i -= 1;
    list.splice(i, 0, item);
  }

  /** Register a file just written, so it expires on time. */
  function written(writtenAt: number, file: string): void {
    const day = dayOf(writtenAt);
    if (!days.includes(day)) insertSorted(days, day, (d) => d);
    if (head && day < head.day) head = null;
    else if (head?.day === day) insertSorted(head.entries, { writtenAt, file }, (e) => e.writtenAt);
    arm(writtenAt + retentionMs);
  }

  /** The files of one day folder that this directory owns, oldest write first, with sizes. */
  async function list(day: string): Promise<Array<Entry & { size: number }>> {
    let names: string[];
    try {
      names = await readdir(path.join(root, day));
    } catch {
      return [];
    }
    const entries: Array<Entry & { size: number }> = [];
    for (const name of names) {
      if (!FILE_AT.test(name)) continue;
      const file = path.join(root, day, name);
      try {
        const info = await stat(file);
        // Whole milliseconds, the clock's unit: the mtime was set from one and may read back a
        // hair off.
        if (info.isFile()) {
          entries.push({ writtenAt: Math.round(info.mtimeMs), file, size: info.size });
        }
      } catch {
        // Gone meanwhile.
      }
    }
    return entries.sort(byWrite);
  }

  async function expireOnce(): Promise<void> {
    for (;;) {
      if (stopped) return;
      if (!head) {
        const day = days[0];
        if (day === undefined) return;
        // Set before the listing: a file written to this day meanwhile registers itself here, and
        // the listing, which may or may not have seen it, is merged in.
        const listing = { day, entries: [] as Entry[] };
        head = listing;
        const found = await list(day);
        if (head !== listing) continue;
        const known = new Set(listing.entries.map((e) => e.file));
        listing.entries = [
          ...listing.entries,
          ...found
            .filter((e) => !known.has(e.file))
            .map(({ writtenAt, file }) => ({ writtenAt, file }))
        ].sort(byWrite);
        continue;
      }
      const current = head;
      const cutoff = now() - retentionMs;
      while (current.entries.length && current.entries[0]!.writtenAt <= cutoff) {
        const entry = current.entries.shift()!;
        try {
          await unlink(entry.file);
          removed += 1;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            log("sight cache file not deleted", { file: entry.file, error: String(error) });
          }
        }
      }
      const next = current.entries[0];
      if (next) {
        arm(next.writtenAt + retentionMs);
        return;
      }
      // The day is spent. A write that lands meanwhile registers itself, so look again first.
      await rmdir(path.join(root, current.day)).catch(() => {});
      if (head !== current || current.entries.length) continue;
      days = days.filter((d) => d !== current.day);
      head = null;
    }
  }

  let run: Promise<void> | null = null;
  let starting: Promise<number> = Promise.resolve(0);

  function expire(): Promise<void> {
    if (run) {
      again = true;
      return run;
    }
    run = (async () => {
      try {
        do {
          again = false;
          await expireOnce();
        } while (again && !stopped);
      } catch (error) {
        log("sight cache expiry failed", { dir: root, error: String(error) });
      } finally {
        run = null;
      }
    })();
    return run;
  }

  /**
   * How much more this directory grows before expiry balances its writes, against the free space
   * of its file system: a collection that will not fit says so at start, not when the disk is full.
   *
   * The rate is every byte on disk over the wall time from the oldest surviving write to now, so
   * idle hours count and writes a few milliseconds apart do not shrink the span: it is as long as
   * the directory has been filling. Expiry has run first, so that span is at most the retention.
   * The projection is skipped only when there is nothing to measure: no file, or a span of no time
   * on the millisecond clock. Every file is stat'ed once for it.
   */
  async function project(): Promise<void> {
    let bytes = 0;
    let files = 0;
    let oldest = Infinity;
    for (const day of [...days]) {
      for (const entry of await list(day)) {
        bytes += entry.size;
        files += 1;
        oldest = Math.min(oldest, entry.writtenAt);
      }
    }
    const observedMs = now() - oldest;
    if (files === 0 || !(observedMs > 0)) return;
    const perMs = bytes / observedMs;
    const projected = Math.round(perMs * retentionMs);
    const growth = Math.max(0, projected - bytes);
    let free: number;
    try {
      free = await freeSpace(root);
    } catch (error) {
      log("sight cache free space unknown", { dir: root, error: String(error) });
      return;
    }
    const detail = {
      dir: root,
      observed_files: files,
      observed_bytes: bytes,
      observed_ms: observedMs,
      bytes_per_hour: Math.round(perMs * HOUR_MS),
      retention_hours: retentionMs / HOUR_MS,
      projected_bytes: projected,
      growth_bytes: growth,
      free_bytes: free
    };
    log("sight cache projected size", detail);
    if (growth > free) log("sight cache projected growth exceeds the free disk space", detail);
  }

  return {
    fileFor,
    written,
    /** Day folders on disk, newest first. */
    daysNewestFirst: (): string[] => [...days].reverse(),
    /** List what is on disk, expire what is due, project the size; resolves to the count removed. */
    start(): Promise<number> {
      stopped = false;
      starting = (async () => {
        let names: string[] = [];
        try {
          names = await readdir(root);
        } catch {
          // Nothing kept yet.
        }
        for (const day of names.filter((n) => DAY_NAME.test(n))) {
          if (!days.includes(day)) insertSorted(days, day, (d) => d);
        }
        const before = removed;
        await expire();
        const count = removed - before;
        await project().catch((error: unknown) =>
          log("sight cache projection failed", { dir: root, error: String(error) })
        );
        return count;
      })();
      return starting;
    },
    /** Resolves once the listing at start and any expiry under way have finished. */
    async idle(): Promise<void> {
      await starting;
      while (run) await run;
    },
    stop(): void {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      timerAt = Infinity;
    }
  };
}

/**
 * Write a file whole: a temporary beside it, then a rename. Creates its directory. Its mtime is
 * `writtenAt`, so a restart reads the same write time the running cache used. A failed write
 * leaves no temporary behind.
 */
async function writeWhole(file: string, data: Buffer, writtenAt: number): Promise<void> {
  const temporary = `${file}.part`;
  const when = new Date(writtenAt);
  const put = async () => {
    await mkdir(path.dirname(file), { recursive: true, mode: RECORD_DIR_MODE });
    await writeFile(temporary, data, { mode: RECORD_FILE_MODE });
    await utimes(temporary, when, when);
    await rename(temporary, file);
  };
  try {
    try {
      await put();
    } catch (error) {
      // Expiry may remove a day folder it found empty between the two steps: once more.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await put();
    }
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** Logs the first failure of a run of failures, and the count when one succeeds again. */
function failureEpisodes(log: (message: string, detail?: Record<string, unknown>) => void) {
  let failed = 0;
  return {
    failed(message: string, error: unknown): void {
      if (failed === 0) log(message, { error: String(error) });
      failed += 1;
    },
    ok(message: string): void {
      if (failed > 0) log(message, { failed });
      failed = 0;
    }
  };
}

export function createSightCache(opts: {
  /** The room's `sight/` directory. */
  dir: string;
  config: SightCacheConfig;
  /** Decodes a video frame for a raw key frame. Absent: a turn filmed as video has no raw picture. */
  decodeFrame?: FrameDecoder;
  now?: () => number;
  /** Free bytes of the file system holding `dir`; `statfs` by default. */
  freeSpace?: (dir: string) => Promise<number>;
  onLog?: (message: string, detail?: Record<string, unknown>) => void;
}): SightCache {
  const now = opts.now ?? Date.now;
  const log = opts.onLog ?? ((): void => {});
  const freeSpace =
    opts.freeSpace ??
    (async (dir: string) => {
      const info = await statfs(dir);
      return info.bavail * info.bsize;
    });
  const stream = createExpiringDir({
    root: path.join(opts.dir, "stream"),
    retentionMs: opts.config.streamRetentionMs,
    now,
    freeSpace,
    log
  });
  const keyframes = createExpiringDir({
    root: path.join(opts.dir, "keyframes"),
    retentionMs: opts.config.keyframeRetentionMs,
    now,
    freeSpace,
    log
  });
  let unnameableLogged = false;
  const writing = new Set<Promise<unknown>>();
  const videoFailures = failureEpisodes(log);
  /**
   * The segment being written: the chunk it last took, and its writes in order, which resolve to
   * whether the file is still whole. Null until a key frame, and after a chunk that does not follow.
   */
  let segment: { file: string; lastSeq: number; writes: Promise<boolean> } | null = null;
  /** Video writes in flight, of any segment: a raw frame waits for them to be on disk. */
  const filming = new Set<Promise<boolean>>();
  let undecodableLogged = false;

  function trackVideo(writes: Promise<boolean>): void {
    filming.add(writes);
    void writes.then(() => filming.delete(writes));
    track(writes);
  }

  function track<T>(work: Promise<T>): Promise<T> {
    writing.add(work);
    const forget = () => void writing.delete(work);
    work.then(forget, forget);
    return work;
  }

  function checkAt(at: number): boolean {
    if (nameable(at)) return true;
    if (!unnameableLogged) {
      unnameableLogged = true;
      log("sight picture time cannot name a file, not kept", { at });
    }
    return false;
  }

  /**
   * The raw frame of the video taken at `at`, decoded as PNG; null when there is none. Without a
   * decoder there is none, and the stream is not touched.
   */
  async function frameOf(at: number): Promise<Buffer | null> {
    if (!opts.decodeFrame) {
      if (!undecodableLogged) {
        undecodableLogged = true;
        log(
          "sight video frame not decoded: no frame decoder (AMBIENT_SIGHT_FFMPEG unset or failed its start check)",
          { at }
        );
      }
      return null;
    }
    await Promise.all([...filming]);
    for (const day of stream.daysNewestFirst()) {
      let names: string[];
      try {
        names = await readdir(path.join(opts.dir, "stream", day));
      } catch {
        continue;
      }
      let keyAt = -1;
      for (const name of names) {
        const match = SEGMENT.exec(name);
        const start = match ? Number(match[1]) : -1;
        if (start <= at && start > keyAt) keyAt = start;
      }
      if (keyAt < 0) continue;
      const bytes = await readFile(path.join(opts.dir, "stream", day, `${keyAt}.ivf`));
      const ivf = readIvf(bytes);
      const index = ivf?.frames.findIndex((f) => f.pts === at) ?? -1;
      if (!ivf || index < 0) return null;
      return opts.decodeFrame(bytes.subarray(0, ivf.frames[index]!.end), index);
    }
    return null;
  }

  return {
    keepVideo(frame) {
      if (!checkAt(frame.at)) {
        segment = null;
        return;
      }
      const data = frame.payload;
      const record = Buffer.concat([ivfFrameHeader(data.length, frame.at), data]);
      const writtenAt = now();
      if (frame.key && frame.config) {
        const file = stream.fileFor(writtenAt, frame.at, ".ivf");
        const head = Buffer.from(ivfFileHeader(frame.config));
        const writes = writeWhole(file, Buffer.concat([head, record]), writtenAt).then(
          () => {
            stream.written(writtenAt, file);
            videoFailures.ok("sight stream video kept again");
            return true;
          },
          (error: unknown) => {
            videoFailures.failed("sight stream video not kept", error);
            return false;
          }
        );
        segment = { file, lastSeq: frame.seq, writes };
        trackVideo(writes);
        return;
      }
      const current = segment;
      // A chunk that does not follow ends the segment.
      if (!current || !isNextVideoSeq(current.lastSeq, frame.seq)) {
        segment = null;
        return;
      }
      current.lastSeq = frame.seq;
      current.writes = current.writes.then(async (whole) => {
        if (!whole) return false;
        try {
          await appendFile(current.file, record, { mode: RECORD_FILE_MODE });
          return true;
        } catch (error) {
          videoFailures.failed("sight stream video not kept", error);
          if (segment === current) segment = null;
          return false;
        }
      });
      trackVideo(current.writes);
    },

    keepKeyframe(picture) {
      return track(
        (async () => {
          if (!checkAt(picture.at)) throw new Error("the picture's time cannot name a file");
          const writtenAt = now();
          const labelled = keyframes.fileFor(writtenAt, picture.at, ".faces.jpg");
          await writeWhole(labelled, Buffer.from(picture.data, "base64"), writtenAt);
          keyframes.written(writtenAt, labelled);
          const raw = keyframes.fileFor(writtenAt, picture.at, ".png");
          try {
            const bytes = await frameOf(picture.at);
            if (!bytes) return { labelled, raw: null };
            await writeWhole(raw, bytes, writtenAt);
          } catch (error) {
            log("sight raw key frame not kept", { error: String(error) });
            return { labelled, raw: null };
          }
          keyframes.written(writtenAt, raw);
          return { labelled, raw };
        })()
      );
    },

    start() {
      void Promise.all([stream.start(), keyframes.start()]).then(([fromStream, fromKeyframes]) =>
        log("sight cache expired at start", { stream: fromStream, keyframes: fromKeyframes })
      );
    },

    stop() {
      stream.stop();
      keyframes.stop();
    },

    async settled() {
      while (writing.size) await Promise.allSettled([...writing]);
      await stream.idle();
      await keyframes.idle();
    }
  };
}
