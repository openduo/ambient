// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * Where sight keeps what it saw: `<root>/<YYYY-MM-DD>/<room>/` holds the room's `events.jsonl`,
 * `frames/` (the pictures decisions used) and `clips/` (one video per utterance). The judge's
 * request dumps sit under the same root, so one retention rule covers everything sight writes.
 *
 * **Retention.** A file is deleted once it is `retentionDays` old by its modification time, at
 * start and then every `sweepMs`; a directory left empty goes once it has stayed unchanged for a
 * sweep interval, so one just made is never taken from its writer. Only regular files are
 * deleted, and links are neither followed nor removed, so nothing outside the root can be reached.
 *
 * The content is room footage: directories are created 0700 and files 0600, like the dumps.
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { appendFile, lstat, mkdir, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** The file that marks a directory as a sight store. Never swept: it is the root's own. */
export const STORE_MARK = ".sight-store";

const DAY_MS = 24 * 60 * 60 * 1000;

export type SightStore = {
  /** Absolute. */
  root: string;
  /** `<YYYY-MM-DD>/<room>`, relative to the root, for this host's local date of `ms`. */
  roomPath(room: string, ms: number): string;
  /** Append one event line to the room's log for the day of `event.t`. Never throws. */
  event(room: string, event: { t: number; type: string } & Record<string, unknown>): void;
  /** Resolves once every event appended so far is on disk. */
  flush(): Promise<void>;
  /** Write a file, creating its directories. */
  write(file: string, data: Buffer | string): Promise<void>;
  /** Delete files past retention as of `now`; returns how many went. */
  sweep(now: number): Promise<number>;
  /**
   * Take the root for this store: create it, or accept it when it is empty or already marked as a
   * sight store, then mark it. Throws for a populated directory without the mark, so retention can
   * never sweep a directory that holds something else.
   */
  claim(): void;
  /** Sweep now and every `sweepMs` until `stop`. */
  start(): void;
  stop(): void;
};

export function createSightStore(opts: {
  root: string;
  retentionDays: number;
  sweepMs: number;
  now?: () => number;
  onLog?: (message: string, detail?: Record<string, unknown>) => void;
}): SightStore {
  const root = path.resolve(opts.root);
  const mark = path.join(root, STORE_MARK);
  const now = opts.now ?? Date.now;
  /** One append chain per file keeps each log's lines in event order. */
  const chains = new Map<string, Promise<void>>();
  let timer: NodeJS.Timeout | null = null;

  function roomPath(room: string, ms: number): string {
    return path.join(localDate(ms), room);
  }

  /**
   * Create the file's directory, then run `put`. A sweep may remove a directory it finds empty
   * between the two steps, so a missing directory is created again, once.
   */
  async function inDir(file: string, put: () => Promise<void>): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      await put();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await put();
    }
  }

  async function write(file: string, data: Buffer | string): Promise<void> {
    await inDir(file, () => writeFile(file, data, { mode: 0o600 }));
  }

  function event(room: string, ev: { t: number; type: string } & Record<string, unknown>): void {
    const file = path.join(root, roomPath(room, ev.t), "events.jsonl");
    const line = `${JSON.stringify(ev)}\n`;
    const next = (chains.get(file) ?? Promise.resolve())
      .then(() => inDir(file, () => appendFile(file, line, { mode: 0o600 })))
      .catch((error: unknown) => opts.onLog?.("sight event not written", { error: String(error) }));
    chains.set(file, next);
    void next.then(() => {
      if (chains.get(file) === next) chains.delete(file);
    });
  }

  async function sweep(at: number): Promise<number> {
    const cutoff = at - opts.retentionDays * DAY_MS;
    let deleted = 0;
    async function walk(dir: string): Promise<void> {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        return;
      }
      for (const name of names) {
        const file = path.join(dir, name);
        let stat;
        try {
          stat = await lstat(file);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          await walk(file);
          // Dot directories (the encoder's scratch space) stay: a clip may be about to use one.
          if (name.startsWith(".")) continue;
          /**
           * An empty directory goes only once it has stayed unchanged for a sweep interval: one
           * just made (a clip's scratch directory, a day's first folder) is about to be written
           * to, and one this sweep emptied goes at the next.
           */
          try {
            const current = await lstat(file);
            if (current.mtimeMs < at - opts.sweepMs && (await readdir(file)).length === 0) {
              await rmdir(file);
            }
          } catch {
            // Written to while sweeping, or already gone: the next sweep sees it again.
          }
        } else if (stat.isFile() && stat.mtimeMs < cutoff && file !== mark) {
          try {
            await unlink(file);
            deleted += 1;
          } catch {
            // Already gone.
          }
        }
      }
    }
    await walk(root);
    return deleted;
  }

  function runSweep(): void {
    const at = now();
    void sweep(at).then(
      (deleted) => opts.onLog?.("sight retention sweep", { deleted }),
      (error: unknown) => opts.onLog?.("sight retention sweep failed", { error: String(error) })
    );
  }

  function claim(): void {
    if (existsSync(root) && !existsSync(mark) && readdirSync(root).length > 0) {
      throw new Error(
        `sight store ${root} already holds files and is not marked as a sight store ` +
          `(${STORE_MARK}); its retention would delete them. Name an empty or new directory.`
      );
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!existsSync(mark)) writeFileSync(mark, "", { mode: 0o600 });
  }

  return {
    root,
    roomPath,
    event,
    claim,
    flush: async () => {
      await Promise.all([...chains.values()]);
    },
    write,
    sweep,
    start() {
      if (timer) return;
      runSweep();
      timer = setInterval(runSweep, opts.sweepMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    }
  };
}

/** This host's local calendar date, `YYYY-MM-DD`. */
function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
