// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── The room's sight in the channel ──
 *
 * The video relayed to the cerebellum is kept in the room's sight cache, and only that video: the
 * cache stops when the relay stops. An ingress the cerebellum judged with a picture
 * (`picture_follows`) waits for its `ingress_picture`, which the channel keeps beside the raw frame
 * of the same moment, decoded from the kept video, and hands the brain as an attachment with an
 * `<ambient-camera>` block before the input.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  encodeEdgeVideoFrame,
  readIvf,
  type AmbientCameraCapture,
  type AmbientPlace,
  type CereDownlinkFrame
} from "@openduo/ambient-protocol";

import { createAmbientBridge, type AmbientBridge, type BridgeTuning } from "../src/bridge/assemble";
import { formatLocalIso } from "../src/bridge/room-context";
import type * as Translate from "../src/bridge/translate";
import type { CereSocket } from "../src/bridge/cere-client";
import { createBridgeRoomStore } from "../src/bridge/room-store";
import { createSightCache } from "../src/bridge/sight-cache";
import { createAmbientStore } from "../src/server/store";

/** Makes the picture check throw, to show a throw there costs the ingress its picture only. */
const pictureCheck = vi.hoisted(() => ({ throws: false }));
vi.mock("../src/bridge/translate", async (importOriginal) => {
  const real = await importOriginal<typeof Translate>();
  return {
    ...real,
    ingressPictureOf: (frame: Parameters<typeof real.ingressPictureOf>[0]) => {
      if (pictureCheck.throws) throw new Error("picture check failed");
      return real.ingressPictureOf(frame);
    }
  };
});

const CAPTURE: AmbientCameraCapture = {
  width: 1280,
  height: 720,
  video: { codec: "avc1.42E01F", fps: 25, min_fps: 2, bitrate: 1_200_000, key_interval_ms: 2_000 }
};
const T_PICTURE = Date.parse("2026-10-30T08:00:00.000Z");
const KEY_PAYLOAD = new Uint8Array([0, 0, 0, 1, 0x67, 66, 0x00, 31, 0, 0, 0, 1, 0x65, 0x88]);
const DELTA_PAYLOAD = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]);

function keyFrame(seq: number, at: number, over: { width?: number } = {}): Uint8Array {
  return encodeEdgeVideoFrame({
    key: true,
    seq,
    at,
    config: { width: over.width ?? CAPTURE.width, height: CAPTURE.height },
    rate: { fps: 25, bitrate: 1_200_000 },
    payload: KEY_PAYLOAD
  });
}

function deltaFrame(seq: number, at: number): Uint8Array {
  return encodeEdgeVideoFrame({ key: false, seq, at, payload: DELTA_PAYLOAD });
}

const LABELLED = {
  at: T_PICTURE,
  mime: "image/jpeg" as const,
  data: Buffer.from("labelled").toString("base64")
};
const REMINDER = "<ambient-reminder>\nWhy you were woken: named\n</ambient-reminder>";
const INGRESS = {
  ev: "action" as const,
  action: "ingress" as const,
  utt_id: "u1",
  text: "看看这是什么",
  why: "named"
};

const TUNING: BridgeTuning = {
  turnThinkingIntervalMs: 2_000,
  heartbeatMs: 15_000,
  backoff: { initialMs: 500, maxMs: 8_000, factor: 2 },
  uplink: { maxInflightBytes: 64_000, maxQueuedPackets: 100, packetMs: 20 },
  downlink: { maxQueuedPackets: 100, maxInflightMs: 1_000 },
  audioParams: { rate: 16_000, frameMs: 120 },
  seat: { starveMs: 15_000, checkMs: 5_000 }
};

function socketDouble() {
  const handlers = new Map<string, (a?: unknown, b?: unknown) => void>();
  const socket: CereSocket = {
    send: () => {},
    close: () => handlers.get("close")?.(),
    ping: () => {},
    bufferedAmount: () => 0,
    on: (event, fn) => void handlers.set(event, fn)
  };
  return {
    socket,
    emit: (event: string, a?: unknown, b?: unknown) => handlers.get(event)?.(a, b),
    say: (frame: CereDownlinkFrame) => handlers.get("message")?.(JSON.stringify(frame), false)
  };
}

describe("the room's sight through the bridge", () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanup.splice(0)) fn();
  });

  function boot(opts: { keep?: boolean; explain?: boolean; decode?: false } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "ambient-sight-bridge-"));
    const cere = socketDouble();
    const ingressed: Array<{ text: string; attachments?: Array<{ path: string; mime: string }> }> =
      [];
    const logs: string[] = [];
    /** The frames each raw decode was asked for: the segment's length and the frame's index. */
    const decodes: Array<{ frames: number; index: number }> = [];
    // The daemon calls in the order they are made.
    const calls: string[] = [];
    let ingressOrdinal = 0;
    const bridge: AmbientBridge = createAmbientBridge({
      onLog: (message) => void logs.push(message),
      room: { roomId: "office", sessionKey: "ambient:office:0123456789ab", cwdAbs: dir },
      store: createBridgeRoomStore({ store: createAmbientStore({ dir }) }),
      inboxDir: path.join(dir, "inbox"),
      ingress: async () => {
        calls.push("ingress");
        return { event_id: `e${++ingressOrdinal}` };
      },
      command: async (params) => {
        calls.push(params.command);
        return {};
      },
      buildIngressParams: (input) => {
        ingressed.push({
          text: input.text,
          ...(input.attachments ? { attachments: input.attachments } : {})
        });
        return { session_key: input.sessionKey, cwd_abs: input.cwdAbs, text: input.text } as never;
      },
      ...(opts.keep === false
        ? {}
        : {
            sight: createSightCache({
              dir: path.join(dir, "sight"),
              config: { streamRetentionMs: 3_600_000, keyframeRetentionMs: 86_400_000 },
              // Folders are named by the write's day on the channel's clock.
              now: () => T_PICTURE,
              onLog: (message) => void logs.push(message),
              // No decoder: the channel has no ffmpeg, or its ffmpeg failed the start check.
              ...(opts.decode === false
                ? {}
                : {
                    decodeFrame: async (ivf: Buffer, index: number) => {
                      decodes.push({ frames: readIvf(ivf)?.frames.length ?? -1, index });
                      return Buffer.from(`raw frame ${index}`);
                    }
                  })
            })
          }),
      roomKnowledge: () => ({ notes: "" }),
      tenantNotesPath: path.join(dir, "people.md"),
      cerebellum: { url: "wss://cere.test/", token: "t", connect: () => cere.socket },
      tuning: TUNING,
      explainCamera: opts.explain ?? false,
      scheduler: { after: () => () => {} }
    });
    cleanup.push(() => {
      bridge.close();
      rmSync(dir, { recursive: true, force: true });
    });
    bridge.start();
    cere.emit("open");
    const edge = (id: string, options: { place?: AmbientPlace } = {}) => {
      const frames: Array<Record<string, unknown>> = [];
      const port = bridge.attachEdge(
        { id, send: (f) => void frames.push(f), sendAudio: () => {} },
        { media: 1, ...options }
      );
      return {
        frames,
        port,
        hello: () =>
          port.text(
            JSON.stringify({ type: "hello", room: "office", conn: id, edge: "web", aec: true })
          )
      };
    };
    const day = path.join(dir, "sight", "stream", "2026-10-30");
    const keyframes = path.join(dir, "sight", "keyframes", "2026-10-30");
    /** A framed capture master the cerebellum asked for video, with one key frame kept. */
    const filming = async () => {
      const master = edge("c1");
      master.hello();
      cere.say({ ev: "camera", capture: CAPTURE });
      master.port.binary(keyFrame(0, T_PICTURE));
      await vi.waitFor(() => expect(existsSync(path.join(day, `${T_PICTURE}.ivf`))).toBe(true));
      return master;
    };
    return { bridge, cere, edge, filming, day, keyframes, ingressed, logs, calls, decodes };
  }

  /**
   * The channel has no frame decoder when AMBIENT_SIGHT_FFMPEG is unset, and when it failed its
   * start check: the two reach the bridge as the same thing, and neither costs the room its camera.
   */
  it("relays the camera ask and keeps the video when the channel has no frame decoder", async () => {
    const { bridge, cere, edge, day } = boot({ decode: false });
    const master = edge("c1");
    master.hello();
    cere.say({ ev: "camera", capture: CAPTURE });
    cere.say({ ev: "key_frame" });
    expect(master.frames.filter((f) => f.type === "camera")).toEqual([
      expect.objectContaining({ capture: CAPTURE })
    ]);
    expect(master.frames.some((f) => f.type === "key_frame")).toBe(true);
    master.port.binary(keyFrame(0, T_PICTURE));
    await vi.waitFor(() => expect(existsSync(path.join(day, `${T_PICTURE}.ivf`))).toBe(true));
    expect(bridge.visionOff()).toBeNull();
  });

  it("names no raw picture when the channel has no frame decoder, and gives the brain the labelled one", async () => {
    const { cere, filming, keyframes, ingressed, decodes, logs } = boot({ decode: false });
    await filming();
    cere.say({ ...INGRESS, picture_follows: true, note: REMINDER });
    cere.say({ ev: "ingress_picture", utt_id: INGRESS.utt_id, picture: LABELLED });
    await vi.waitFor(() => expect(ingressed).toHaveLength(1));

    expect(ingressed[0]!.attachments).toEqual([
      { path: path.join(keyframes, `${T_PICTURE}.faces.jpg`), mime: "image/jpeg" }
    ]);
    expect(ingressed[0]!.text).toContain(`<ambient-camera at="${formatLocalIso(T_PICTURE)}"/>`);
    expect(existsSync(path.join(keyframes, `${T_PICTURE}.png`))).toBe(false);
    expect(decodes).toEqual([]);
    // One line for both causes: the ffmpeg is unset, or it failed its start check.
    expect(logs).toContain(
      "sight video frame not decoded: no frame decoder (AMBIENT_SIGHT_FFMPEG unset or failed its start check)"
    );
  });

  it("keeps the video it relays in the room's stream, and only that video", async () => {
    const { cere, edge, day } = boot();
    const master = edge("c1");
    master.hello();
    const viewer = edge("c2");
    cere.say({ ev: "camera", capture: CAPTURE });
    master.port.binary(keyFrame(0, T_PICTURE));
    master.port.binary(deltaFrame(1, T_PICTURE + 40));
    viewer.port.binary(keyFrame(0, T_PICTURE + 1));
    const segment = path.join(day, `${T_PICTURE}.ivf`);
    await vi.waitFor(() => expect(readIvf(readFileSync(segment))?.frames).toHaveLength(2));
    const ivf = readIvf(readFileSync(segment))!;
    expect({ width: ivf.width, height: ivf.height }).toEqual({ width: 1280, height: 720 });
    expect(ivf.frames.map((f) => f.pts)).toEqual([T_PICTURE, T_PICTURE + 40]);
    expect(existsSync(path.join(day, `${T_PICTURE + 1}.ivf`))).toBe(false);
  });

  /** Spec: "relays or caches no further video" after a decline on the edge's behalf. */
  it("stops keeping video when the channel declines for the edge, with the relay", async () => {
    const { cere, edge, day } = boot();
    const master = edge("c1");
    master.hello();
    cere.say({ ev: "camera", capture: CAPTURE });
    master.port.binary(keyFrame(0, T_PICTURE));
    // A key frame of a size the request did not ask: the channel declines on the edge's behalf.
    master.port.binary(keyFrame(1, T_PICTURE + 40, { width: 640 }));
    master.port.binary(keyFrame(2, T_PICTURE + 80));
    expect(master.frames.filter((f) => f.type === "camera").at(-1)).toMatchObject({
      capture: null,
      reason: "nonconforming"
    });
    await vi.waitFor(() => expect(existsSync(path.join(day, `${T_PICTURE}.ivf`))).toBe(true));
    for (let i = 0; i < 20; i += 1) await new Promise<void>((r) => setImmediate(r));
    expect(existsSync(path.join(day, `${T_PICTURE + 40}.ivf`))).toBe(false);
    expect(existsSync(path.join(day, `${T_PICTURE + 80}.ivf`))).toBe(false);
  });

  it("hands the brain an ingress's picture as an attachment, and names the raw frame decoded from the video", async () => {
    const { cere, filming, keyframes, ingressed, decodes } = boot();
    await filming();
    cere.say({ ...INGRESS, picture_follows: true, note: REMINDER });
    cere.say({ ev: "ingress_picture", utt_id: INGRESS.utt_id, picture: LABELLED });
    await vi.waitFor(() => expect(ingressed).toHaveLength(1));

    const labelled = path.join(keyframes, `${T_PICTURE}.faces.jpg`);
    const raw = path.join(keyframes, `${T_PICTURE}.png`);
    expect(ingressed[0]!.attachments).toEqual([{ path: labelled, mime: "image/jpeg" }]);
    expect(readFileSync(labelled)).toEqual(Buffer.from(LABELLED.data, "base64"));
    expect(readFileSync(raw, "utf8")).toBe("raw frame 0");
    expect(decodes).toEqual([{ frames: 1, index: 0 }]);
    // The block sits right before the input it describes; the reminder follows the input, last.
    const [context, ...rest] = ingressed[0]!.text.split("\n\n");
    expect(context).toMatch(
      /^<ambient-room-context file="[^"]+" raw="[^"]+" rows="0" order="chronological"\/>$/
    );
    expect(rest).toEqual([
      `<ambient-camera at="${formatLocalIso(T_PICTURE)}" raw="${raw}"/>`,
      INGRESS.text,
      REMINDER
    ]);
  });

  /** Every block at once: the prefix in its fixed order, the picture, the input, the reminder last. */
  it("joins the prefix blocks, the camera, the input and the reminder in that order", async () => {
    const { bridge, cere, edge, day, ingressed } = boot();
    const master = edge("c1", {
      place: { name: "<place>", area: "<area>", arrived: "2026-10-30T16:00:00+08:00" }
    });
    master.hello();
    master.port.text(JSON.stringify({ type: "surface", display: "phone", spoken: true }));
    bridge.onDaemonConnected();
    cere.say({ ev: "camera", capture: CAPTURE });
    master.port.binary(keyFrame(0, T_PICTURE));
    await vi.waitFor(() => expect(existsSync(path.join(day, `${T_PICTURE}.ivf`))).toBe(true));
    // An earlier answer still in flight: the barge-in's report rides the next ingress.
    bridge.onBrainOutput({ id: "o1", payload: { text: "<earlier answer>" } } as never);
    cere.say({ ...INGRESS, picture_follows: true, note: REMINDER });
    cere.say({ ev: "ingress_picture", utt_id: INGRESS.utt_id, picture: LABELLED });
    await vi.waitFor(() => expect(ingressed).toHaveLength(1));

    const blocks = ingressed[0]!.text.split("\n\n");
    expect(blocks.map((block) => block.split(/[\s>]/)[0])).toEqual([
      "<ambient-room-notes",
      "<ambient-tenant-notes",
      "<ambient-room-context",
      "<ambient-playback",
      "<ambient-place",
      "<ambient-surface",
      "<ambient-camera",
      INGRESS.text,
      "<ambient-reminder"
    ]);
    expect(blocks.at(-1)).toBe(REMINDER);
  });

  /** A room whose doctrine predates the camera block gets the explanation in the block itself. */
  it("explains the camera block in a room whose doctrine predates it", async () => {
    const { cere, filming, keyframes, ingressed } = boot({ explain: true });
    await filming();
    cere.say({ ...INGRESS, picture_follows: true, note: REMINDER });
    cere.say({ ev: "ingress_picture", utt_id: INGRESS.utt_id, picture: LABELLED });
    await vi.waitFor(() => expect(ingressed).toHaveLength(1));

    const raw = path.join(keyframes, `${T_PICTURE}.png`);
    expect(
      ingressed[0]!.text.endsWith(
        [
          `<ambient-camera at="${formatLocalIso(T_PICTURE)}" raw="${raw}">`,
          "The attached picture is the room camera at that time, scaled down.",
          "Faces the cerebellum found are boxed and labelled: f<n> is an anonymous face id, and ? is a face too small or too turned to identify.",
          "raw is the same moment at full resolution, without labels: read it with your Read tool when you need detail.",
          "</ambient-camera>",
          "",
          INGRESS.text,
          "",
          REMINDER
        ].join("\n")
      )
    ).toBe(true);
  });

  it("names no raw picture when the stream holds no frame of that moment", async () => {
    const { cere, edge, keyframes, ingressed, logs } = boot();
    edge("c1").hello();
    cere.say({ ...INGRESS, picture_follows: true });
    cere.say({ ev: "ingress_picture", utt_id: INGRESS.utt_id, picture: LABELLED });
    await vi.waitFor(() => expect(ingressed).toHaveLength(1));
    expect(ingressed[0]!.attachments).toEqual([
      { path: path.join(keyframes, `${T_PICTURE}.faces.jpg`), mime: "image/jpeg" }
    ]);
    expect(ingressed[0]!.text).toContain(`<ambient-camera at="${formatLocalIso(T_PICTURE)}"/>`);
    expect(logs).toContain("sight raw picture not kept, key frame without it");
  });

  it("holds an ingress until its announced picture arrives", async () => {
    const { cere, edge, ingressed } = boot();
    edge("c1").hello();
    cere.say({ ...INGRESS, picture_follows: true });
    for (let i = 0; i < 20; i += 1) await new Promise<void>((r) => setImmediate(r));
    expect(ingressed).toHaveLength(0);
    cere.say({ ev: "ingress_picture", utt_id: INGRESS.utt_id, picture: LABELLED });
    await vi.waitFor(() => expect(ingressed).toHaveLength(1));
    expect(ingressed[0]!.text).toContain("<ambient-camera");
  });

  /** The picture is still being written when the hush comes. */
  it("a hush's /cancel goes after the ingress handed over before it, never ahead", async () => {
    const { cere, edge, calls } = boot();
    edge("c1").hello();
    cere.say({ ...INGRESS, picture_follows: true });
    cere.say({ ev: "ingress_picture", utt_id: INGRESS.utt_id, picture: LABELLED });
    cere.say({ ev: "action", action: "stop", utt_id: "u9" });
    // Cancelling before the daemon has the input would cancel nothing.
    await vi.waitFor(() => expect(calls).toEqual(["ingress", "/cancel", "ingress"]));
  });

  it("sends the ingress without its picture when the picture is damaged", async () => {
    const { cere, edge, ingressed, logs } = boot();
    edge("c1").hello();
    cere.say({ ...INGRESS, picture_follows: true });
    cere.emit(
      "message",
      JSON.stringify({
        ev: "ingress_picture",
        utt_id: INGRESS.utt_id,
        picture: { ...LABELLED, data: "not base64!" }
      }),
      false
    );
    await vi.waitFor(() => expect(ingressed).toHaveLength(1));
    expect(ingressed[0]!.attachments).toBeUndefined();
    expect(ingressed[0]!.text).not.toContain("<ambient-camera");
    expect(logs).toContain("ingress picture malformed, ingress sent without it");
  });

  it("sends the ingress without its picture when checking the picture throws", async () => {
    const { cere, edge, ingressed, logs } = boot();
    edge("c1").hello();
    pictureCheck.throws = true;
    try {
      cere.say({ ...INGRESS, picture_follows: true });
      cere.say({ ev: "ingress_picture", utt_id: INGRESS.utt_id, picture: LABELLED });
      await vi.waitFor(() => expect(ingressed).toHaveLength(1));
    } finally {
      pictureCheck.throws = false;
    }
    expect(ingressed[0]!.text).not.toContain("<ambient-camera");
    expect(logs).toContain("ingress picture malformed, ingress sent without it");
  });

  it("sends the ingress without its picture when the link misses a heartbeat, before it closes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { cere, edge, ingressed, logs } = boot();
      // Half-open: the close never completes.
      cere.socket.close = () => {};
      edge("c1").hello();
      cere.say({ ...INGRESS, picture_follows: true });
      vi.advanceTimersByTime(2 * TUNING.heartbeatMs);
      await vi.waitFor(() => expect(ingressed).toHaveLength(1));
      expect(ingressed[0]!.text).not.toContain("<ambient-camera");
      expect(logs).toContain("ingress picture did not follow, ingress sent without it");
      expect(logs).toContain("cerebellum heartbeat missed, reconnecting");
      expect(logs).not.toContain("cerebellum reconnecting");
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the ingress without its picture when the next action or the link's close comes first", async () => {
    for (const end of ["action", "close"] as const) {
      const { cere, edge, ingressed, logs } = boot();
      edge("c1").hello();
      cere.say({ ...INGRESS, picture_follows: true });
      if (end === "action") cere.say({ ev: "action", action: "ignore", utt_id: "u2" });
      else cere.emit("close", 1006);
      await vi.waitFor(() => expect(ingressed.length, end).toBeGreaterThan(0));
      expect(ingressed[0]!.text, end).not.toContain("<ambient-camera");
      expect(logs, end).toContain("ingress picture did not follow, ingress sent without it");
    }
  });

  it("hands ingresses to the brain in order while a picture is being kept", async () => {
    const { cere, edge, ingressed } = boot();
    edge("c1").hello();
    cere.say({ ...INGRESS, picture_follows: true });
    cere.say({ ev: "ingress_picture", utt_id: INGRESS.utt_id, picture: LABELLED });
    cere.say({ ...INGRESS, utt_id: "u2", text: "还有这个" });
    await vi.waitFor(() => expect(ingressed).toHaveLength(2));
    expect(ingressed[0]!.text).toContain("<ambient-camera");
    expect(ingressed[1]!.text.endsWith("还有这个")).toBe(true);
  });

  it("sends an ingress without its picture as before when there is none or nowhere to keep it", async () => {
    for (const [keep, picture] of [
      [true, undefined],
      [false, LABELLED]
    ] as const) {
      const { cere, edge, ingressed } = boot({ keep });
      edge("c1").hello();
      cere.say({ ...INGRESS, ...(picture ? { picture_follows: true as const } : {}) });
      if (picture) cere.say({ ev: "ingress_picture", utt_id: INGRESS.utt_id, picture });
      await vi.waitFor(() => expect(ingressed).toHaveLength(1));
      expect(ingressed[0]!.attachments, String(keep)).toBeUndefined();
      expect(ingressed[0]!.text, String(keep)).not.toContain("<ambient-camera");
    }
  });
});
