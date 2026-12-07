// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * `main` turns each room the gateway hands it into a bridge. The gateway's room seam is driven
 * directly and the bridge's dependencies are captured, so a room value that `main` drops or
 * hardcodes fails here. Everything else `main` starts is a stand-in, and `listen` never resolves.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

type Seams = { makeBridge: (room: Record<string, unknown>) => unknown };

const state = vi.hoisted(() => ({
  seams: null as Seams | null,
  bridgeDeps: [] as Array<Record<string, unknown>>,
  sightCacheOpts: [] as Array<Record<string, unknown>>,
  warnings: [] as unknown[][]
}));

vi.mock("../src/log", () => {
  const quiet = (): void => {};
  return {
    log: {
      debug: quiet,
      info: quiet,
      warn: (...args: unknown[]) => state.warnings.push(args),
      error: quiet
    },
    setLogLevel: quiet
  };
});
vi.mock("../src/daemon/transport", () => ({
  resolveChannelDaemonTransport: () => ({}),
  describeChannelTransport: () => "test"
}));
vi.mock("../src/daemon/client", () => ({
  createAmbientDaemonClient: () => ({
    runtimeInfo: async () => ({
      version: "0.7.0",
      runtime_id: "r",
      runtime_mode: "host",
      runtime_dir: "/rt",
      work_dir: "/work",
      kernel_dir: "/kernel"
    })
  })
}));
vi.mock("../src/server/gateway", () => ({
  createAmbientGateway: (input: { seams: Seams }) => {
    state.seams = input.seams;
    return {
      config: { runtimeDir: "/rt", rooms: [], issues: [] },
      rooms: [],
      room: () => undefined,
      close: () => {}
    };
  }
}));
vi.mock("../src/server/surface-config", () => ({
  readSurfaceConfig: () => ({
    auth: false,
    sessionsPollMs: 3_000,
    pairingCodeTtlMs: 600_000,
    pushRelay: null
  })
}));
vi.mock("../src/server/sessions", () => ({ createSessionViewer: () => ({}) }));
vi.mock("../src/server/http", () => ({
  createAmbientHttpServer: () => ({
    broadcast: () => {},
    listen: () => new Promise(() => {})
  })
}));
vi.mock("../src/bridge/tuning", () => ({
  readBridgeTuning: () => ({ ok: true, tuning: {} })
}));
vi.mock("../src/bridge/sight-cache", () => ({
  readSightCacheConfig: () => ({}),
  createSightCache: (opts: Record<string, unknown>) => {
    state.sightCacheOpts.push(opts);
    return {};
  }
}));
vi.mock("../src/bridge/room-store", () => ({
  createBridgeRoomStore: () => ({ onPersisted: () => {} })
}));
vi.mock("../src/bridge/assemble", () => ({
  createAmbientBridge: (deps: Record<string, unknown>) => {
    state.bridgeDeps.push(deps);
    return {};
  }
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

const ENV = {
  AMBIENT_HTTP_PORT: "0",
  AMBIENT_CEREBELLUM_URL: "wss://cere.test/",
  AMBIENT_CEREBELLUM_TOKEN: "t",
  AMBIENT_CEREBELLUM_ALT_URL: "",
  AMBIENT_CEREBELLUM_ALT_TOKEN: "",
  AMBIENT_TRANSCRIBE_URL: "",
  AMBIENT_TRANSCRIBE_MODEL: "",
  AMBIENT_TRANSCRIBE_TOKEN: "",
  AMBIENT_SIGHT_FFMPEG: ""
};

/** Run `main` afresh under `env`, and wait for the gateway's room seam. */
async function startMain(env: Record<string, string>): Promise<void> {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  state.seams = null;
  state.bridgeDeps = [];
  state.sightCacheOpts = [];
  state.warnings = [];
  vi.resetModules();
  // No verb: importing the entry runs `main`.
  const argv = process.argv;
  process.argv = argv.slice(0, 2);
  try {
    await import("../src/main");
  } finally {
    process.argv = argv;
  }
  await vi.waitFor(() => expect(state.seams).not.toBeNull());
}

/** The start warnings about the sight ffmpeg; main logs others, such as auth being off. */
const ffmpegWarnings = (): unknown[][] =>
  state.warnings.filter(([, message]) => String(message).includes("AMBIENT_SIGHT_FFMPEG"));

const ROOM = {
  roomId: "office",
  sessionKey: "ambient:office:0123456789ab",
  cwdAbs: "/work",
  instanceDir: "/rt/var/channels/ambient-office",
  explainCamera: false,
  store: {},
  onTranscript: () => {}
};

describe("main's bridge for each room", () => {
  it("passes the room's camera explanation through to its bridge", async () => {
    await startMain(ENV);

    for (const explainCamera of [true, false]) {
      state.seams!.makeBridge({ ...ROOM, explainCamera });
    }
    expect(state.bridgeDeps.map((deps) => deps.explainCamera)).toEqual([true, false]);
  });

  it("starts with no frame decoder and one warning naming the part when its ffmpeg fails the start check", async () => {
    await startMain({ ...ENV, AMBIENT_SIGHT_FFMPEG: "/nonexistent/ffmpeg" });
    state.seams!.makeBridge(ROOM);
    expect(state.sightCacheOpts.at(-1)).not.toHaveProperty("decodeFrame");
    expect(ffmpegWarnings()).toHaveLength(1);
    const [, message, detail] = ffmpegWarnings()[0]!;
    expect(message).toContain("AMBIENT_SIGHT_FFMPEG failed its start check");
    expect(message).toContain("no raw pictures");
    expect(detail).toMatchObject({ part: "AMBIENT_SIGHT_FFMPEG", ffmpeg: "/nonexistent/ffmpeg" });
  });

  it("treats an ffmpeg that fails the start check exactly as an unset one", async () => {
    const shapeOf = async (env: Record<string, string>) => {
      await startMain(env);
      state.seams!.makeBridge(ROOM);
      return {
        bridge: Object.keys(state.bridgeDeps.at(-1)!).sort(),
        sightCache: Object.keys(state.sightCacheOpts.at(-1)!).sort()
      };
    };
    const unset = await shapeOf(ENV);
    const failed = await shapeOf({ ...ENV, AMBIENT_SIGHT_FFMPEG: "/nonexistent/ffmpeg" });
    expect(failed).toEqual(unset);
    expect(unset.sightCache).not.toContain("decodeFrame");
  });

  it("gives the sight cache a frame decoder, and no warning, when its ffmpeg passes the start check", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ambient-wiring-"));
    try {
      // An ffmpeg that answers any decode with the PNG signature, which is all the check reads.
      const ffmpeg = path.join(dir, "ffmpeg");
      writeFileSync(ffmpeg, "#!/bin/sh\ncat > /dev/null\nprintf '\\211PNG\\r\\n\\032\\nx'\n", {
        mode: 0o755
      });
      await startMain({ ...ENV, AMBIENT_SIGHT_FFMPEG: ffmpeg });
      state.seams!.makeBridge(ROOM);
      expect(typeof state.sightCacheOpts.at(-1)!.decodeFrame).toBe("function");
      expect(ffmpegWarnings()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves the sight cache without a frame decoder, and warns of nothing, when no ffmpeg is configured", async () => {
    await startMain(ENV);
    state.seams!.makeBridge(ROOM);
    expect(state.sightCacheOpts.at(-1)).not.toHaveProperty("decodeFrame");
    expect(ffmpegWarnings()).toEqual([]);
  });

  it("starts without a cerebellum URL when the room takes text only", async () => {
    await startMain({ ...ENV, AMBIENT_CEREBELLUM_URL: "", AMBIENT_CEREBELLUM_TOKEN: "" });
    state.seams!.makeBridge({ ...ROOM, cerebellum: "none" });
    expect(state.bridgeDeps.at(-1)).not.toHaveProperty("cerebellum");
  });

  it("refuses a room that uses a cerebellum when no URL is set", async () => {
    await startMain({ ...ENV, AMBIENT_CEREBELLUM_URL: "", AMBIENT_CEREBELLUM_TOKEN: "" });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => state.seams!.makeBridge(ROOM)).toThrow("exit");
      expect(exit).toHaveBeenCalledWith(1);
      expect(String(error.mock.calls[0]?.[0])).toContain("AMBIENT_CEREBELLUM_URL is not set");
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });

  it("gives the judge the tenant notes and the room notes, joined, tenant first", async () => {
    await startMain(ENV);
    const dir = mkdtempSync(path.join(tmpdir(), "ambient-wiring-"));
    try {
      const tenantNotesPath = path.join(dir, "people.md");
      writeFileSync(path.join(dir, "notes.md"), "V3 是我");
      state.seams!.makeBridge({ ...ROOM, instanceDir: dir, tenantNotesPath });
      const knowledge = state.bridgeDeps.at(-1)!.roomKnowledge as () => { notes?: string };
      // No tenant notes yet: exactly the room notes, as before.
      expect(knowledge()).toEqual({ notes: "V3 是我" });
      writeFileSync(tenantNotesPath, "f2 是张三。");
      expect(knowledge()).toEqual({ notes: "f2 是张三。\n\n### This room only\n\nV3 是我" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes the mouth switch to the bridge only for a room that says it", async () => {
    await startMain(ENV);
    state.seams!.makeBridge({ ...ROOM, mouth: "cerebellum" });
    expect(state.bridgeDeps.at(-1)).toMatchObject({ mouth: "cerebellum" });
    state.seams!.makeBridge(ROOM);
    expect(state.bridgeDeps.at(-1)).not.toHaveProperty("mouth");
  });

  it("keeps the default cerebellum for a room that does not say none", async () => {
    await startMain(ENV);
    state.seams!.makeBridge(ROOM);
    expect(state.bridgeDeps.at(-1)).toMatchObject({
      cerebellum: { url: "wss://cere.test/", token: "t" }
    });
  });
});
