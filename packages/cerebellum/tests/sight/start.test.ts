// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * A vision part that fails its start check turns sight off for every room with one warning that
 * names the part; the cerebellum still starts. Configuration mistakes are `readSightConfig`'s and
 * still refuse. The face service is no start check: down at start, it leaves sight on.
 */
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { log } from "../../src/log";
import { createSightFactory, RETIRED_SIGHT_KEYS, type CerebellumConfig } from "../../src/main";
import { readSightConfig } from "../../src/sight/config";

const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(
  (candidate) => existsSync(candidate)
);

function sightEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    CEREBELLUM_SIGHT_ROOMS: "office",
    CEREBELLUM_SIGHT_WIDTH: "320",
    CEREBELLUM_SIGHT_HEIGHT: "240",
    CEREBELLUM_SIGHT_DECISION_WIDTH: "320",
    CEREBELLUM_SIGHT_DECISION_HEIGHT: "240",
    CEREBELLUM_SIGHT_FRESH_MS: "1000",
    CEREBELLUM_SIGHT_CLIP_PRE_MS: "1000",
    CEREBELLUM_SIGHT_CLIP_POST_MS: "1000",
    CEREBELLUM_SIGHT_RETENTION_DAYS: "30",
    CEREBELLUM_SIGHT_SWEEP_MS: "3600000",
    CEREBELLUM_SIGHT_STORE_DIR: path.join(dir, "store"),
    CEREBELLUM_SIGHT_FFMPEG: ffmpeg ?? "/usr/bin/ffmpeg",
    CEREBELLUM_SIGHT_ACK_PHRASE: "嗯？",
    CEREBELLUM_SIGHT_FACING_THRESHOLD: "0.5",
    CEREBELLUM_SIGHT_D1_URL: "http://127.0.0.1:31211/v1/system_one",
    CEREBELLUM_SIGHT_D1_TIMEOUT_MS: "300",
    CEREBELLUM_SIGHT_VIDEO_CODEC: "avc1.42E01F",
    CEREBELLUM_SIGHT_VIDEO_FPS: "25",
    CEREBELLUM_SIGHT_VIDEO_BITRATE: "800000",
    CEREBELLUM_SIGHT_VIDEO_KEY_INTERVAL_MS: "2000",
    ...extra
  };
}

function faceEnv(url: string): Record<string, string> {
  return {
    CEREBELLUM_SIGHT_FACE_URL: url,
    CEREBELLUM_SIGHT_FACE_TIMEOUT_MS: "2000",
    CEREBELLUM_SIGHT_FACE_MODEL: "buffalo_l",
    CEREBELLUM_SIGHT_FACE_MATCH_FLOOR: "0.5",
    CEREBELLUM_SIGHT_FACE_MATCH_MARGIN: "0.1",
    CEREBELLUM_SIGHT_FACE_MIN_EYE_PX: "12",
    CEREBELLUM_SIGHT_FACE_MIN_DET_SCORE: "0.5",
    CEREBELLUM_SIGHT_FACE_MAX_NOSE_OFFSET: "0.25",
    CEREBELLUM_SIGHT_BRAIN_WIDTH: "320",
    CEREBELLUM_SIGHT_BRAIN_HEIGHT: "240"
  };
}

function configOf(dir: string, env: Record<string, string>): CerebellumConfig {
  return {
    understandTimeoutMs: 15_000,
    dataDir: path.join(dir, "data"),
    sight: readSightConfig(env)
  } as unknown as CerebellumConfig;
}

/** An executable in `dir` that runs `body` as a shell script. */
function script(dir: string, body: string): string {
  const file = path.join(dir, "ffmpeg");
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

function warnings(spy: ReturnType<typeof vi.spyOn>): Array<[string, Record<string, unknown>]> {
  return spy.mock.calls
    .filter((call: unknown[]) => call[0] === "sight")
    .map((call: unknown[]) => [call[1] as string, call[2] as Record<string, unknown>]);
}

const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A port nothing listens on: bound once, then closed. */
async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

describe("a vision part failing its start check", () => {
  it("a retired still key turns sight off with one warning naming it and what replaced it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sight-start-"));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const retired = RETIRED_SIGHT_KEYS.filter(([key]) => key === "CEREBELLUM_SIGHT_FPS");
    const config = { ...configOf(dir, sightEnv(dir)), retiredSightKeys: retired };
    expect(createSightFactory(config)).toBeUndefined();
    const lines = warnings(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]![0]).toContain("sight off for every room");
    expect(lines[0]![1]).toMatchObject({
      part: "retired keys",
      rooms: ["office"],
      keys: { CEREBELLUM_SIGHT_FPS: expect.stringContaining("CEREBELLUM_SIGHT_VIDEO_FPS") }
    });
    // Nothing of sight was set up: the store was never created.
    expect(existsSync(path.join(dir, "store"))).toBe(false);
  });

  it("a retired still key without sight rooms is only named", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sight-start-"));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const config = {
      ...configOf(dir, {}),
      retiredSightKeys: RETIRED_SIGHT_KEYS
    } as CerebellumConfig;
    expect(createSightFactory(config)).toBeUndefined();
    expect(warnings(warn)).toEqual([
      [expect.stringContaining("act on nothing"), expect.objectContaining({ part: "retired keys" })]
    ]);
  });

  it("a missing ffmpeg turns sight off with one warning naming it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sight-start-"));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const env = sightEnv(dir, { CEREBELLUM_SIGHT_FFMPEG: path.join(dir, "no-ffmpeg") });
    expect(createSightFactory(configOf(dir, env))).toBeUndefined();
    const lines = warnings(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]![0]).toContain("ffmpeg");
    expect(lines[0]![1]).toMatchObject({ part: "ffmpeg", rooms: ["office"] });
  });

  it("a broken ffmpeg turns sight off with one warning naming it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sight-start-"));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const env = sightEnv(dir, { CEREBELLUM_SIGHT_FFMPEG: script(dir, "exit 1") });
    expect(createSightFactory(configOf(dir, env))).toBeUndefined();
    expect(warnings(warn).map(([, d]) => d.part)).toEqual(["ffmpeg"]);
  });

  it.skipIf(!ffmpeg)(
    "an ffmpeg that cannot decode H.264 turns sight off",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "sight-start-"));
      const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
      // Every ffmpeg run passes except the decoder's, which reads IVF.
      const wrapper = script(
        dir,
        `for a in "$@"; do [ "$a" = ivf ] && exit 1; done\nexec ${ffmpeg} "$@"`
      );
      const env = sightEnv(dir, { CEREBELLUM_SIGHT_FFMPEG: wrapper });
      expect(createSightFactory(configOf(dir, env))).toBeUndefined();
      expect(warnings(warn).map(([, d]) => d.part)).toEqual(["ffmpeg H.264 decode check"]);
    },
    30_000
  );

  it.skipIf(!ffmpeg)(
    "an unreachable face service at start keeps sight on",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "sight-start-"));
      const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
      vi.spyOn(log, "info").mockImplementation(() => {});
      const env = sightEnv(dir, faceEnv(await closedPort()));
      const sightFor = createSightFactory(configOf(dir, env));
      expect(sightFor).toBeTypeOf("function");
      expect(sightFor!("office")).not.toBeNull();
      expect(warnings(warn)).toEqual([]);
    },
    30_000
  );

  it.skipIf(!ffmpeg)(
    "does not contact the face service at start",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "sight-start-"));
      vi.spyOn(log, "warn").mockImplementation(() => {});
      vi.spyOn(log, "info").mockImplementation(() => {});
      const asked: string[] = [];
      const url = await listen((req, res) => {
        asked.push(String(req.url));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ model: "buffalo_l" }));
      });
      const sightFor = createSightFactory(configOf(dir, sightEnv(dir, faceEnv(url))));
      sightFor!("office");
      // A request would be on its way by now: the server is on loopback.
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      expect(asked).toEqual([]);
    },
    30_000
  );

  it.skipIf(!ffmpeg)(
    "logs the tenant in effect when a room's sight is made, the room standing for a missing one",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "sight-start-"));
      vi.spyOn(log, "warn").mockImplementation(() => {});
      const info = vi.spyOn(log, "info").mockImplementation(() => {});
      const env = sightEnv(dir, { CEREBELLUM_SIGHT_ROOMS: "office,den" });
      const sightFor = createSightFactory(configOf(dir, env))!;
      sightFor("office", "home");
      // The first open decides: a later tenant for the same room is not taken.
      sightFor("office", "other");
      sightFor("den");
      const ready = info.mock.calls
        .filter(([, message]) => message === "room sight ready")
        .map(([, , detail]) => detail as { room: string; tenant: string });
      expect(ready.map(({ room, tenant }) => [room, tenant])).toEqual([
        ["office", "home"],
        ["den", "den"]
      ]);
    },
    30_000
  );

  it("a configuration mistake still refuses", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sight-start-"));
    expect(() =>
      readSightConfig({ ...sightEnv(dir), CEREBELLUM_SIGHT_VIDEO_FPS: undefined })
    ).toThrow("CEREBELLUM_SIGHT_VIDEO_FPS");
  });
});
