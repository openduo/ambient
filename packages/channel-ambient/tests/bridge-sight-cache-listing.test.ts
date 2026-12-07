// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── A segment written while the cache lists its oldest day ──
 *
 * The listing may miss a file written after it read the folder; that file registers itself, so it
 * still goes when its time is up instead of staying for good.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSightCache, type SightCache } from "../src/bridge/sight-cache";

/** A folder whose listing is held, after it was read, until `release` resolves. */
const held = vi.hoisted(() => ({
  dir: "",
  entered: (): void => {},
  release: Promise.resolve()
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    readdir: async (...args: Parameters<typeof real.readdir>) => {
      const names = await real.readdir(...args);
      if (held.dir && String(args[0]) === held.dir) {
        held.dir = "";
        held.entered();
        await held.release;
      }
      return names;
    }
  };
});

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-10-30T08:00:00.000Z");

describe("the cache's listing of its oldest day", () => {
  let dir = "";
  let clock = T0;
  let made: SightCache | null = null;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ambient-sight-listing-"));
    clock = T0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    made?.stop();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it("expires a segment written while the listing was under way", async () => {
    const day = path.join(dir, "stream", "2026-10-30");
    const earlier = path.join(day, `${T0 - HOUR / 2}.jpg`);
    mkdirSync(day, { recursive: true });
    writeFileSync(earlier, "earlier");
    utimesSync(earlier, (T0 - HOUR / 2) / 1000, (T0 - HOUR / 2) / 1000);

    let release = (): void => {};
    const entered = new Promise<void>((resolve) => {
      held.dir = day;
      held.entered = resolve;
      held.release = new Promise<void>((r) => (release = r));
    });
    made = createSightCache({
      dir,
      config: { streamRetentionMs: HOUR, keyframeRetentionMs: HOUR },
      now: () => clock,
      freeSpace: async () => Number.MAX_SAFE_INTEGER
    });
    made.start();
    await entered;

    // Written after the folder was read, registered before the listing returns.
    made.keepVideo({
      key: true,
      seq: 0,
      at: T0,
      config: { width: 16, height: 16 },
      rate: { fps: 2, bitrate: 1_200_000 },
      payload: new Uint8Array([0, 0, 1, 0x65])
    });
    const later = path.join(day, `${T0}.ivf`);
    await vi.waitFor(() => expect(existsSync(later)).toBe(true));
    for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
    release();
    await made.settled();

    clock += HOUR / 2;
    await vi.advanceTimersByTimeAsync(HOUR / 2);
    await made.settled();
    expect(existsSync(earlier)).toBe(false);
    expect(existsSync(later)).toBe(true);
    clock += HOUR / 2;
    await vi.advanceTimersByTimeAsync(HOUR / 2);
    await made.settled();
    expect(existsSync(later)).toBe(false);
  });
});
