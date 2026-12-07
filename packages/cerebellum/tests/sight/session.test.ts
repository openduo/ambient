// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── Sight on the link ──
 *
 * A session for a room with sight asks for the camera after `open`, hands the binary video parts to
 * sight and returns sight's drop for the bad-frame log, sends sight's key frame requests, and lets
 * sight see every frame it sends and receives, `stream_reset` included. A session without sight
 * sends no camera frame and drops a video part as `no_sight`. The facing check asks d1 its fixed
 * question and fails closed.
 */
import { describe, expect, it } from "vitest";

import {
  CERE_PROTOCOL_MAJOR,
  type AmbientCameraCapture,
  type CereDownlinkFrame,
  type CereUplinkFrame
} from "@openduo/ambient-protocol";

import type { Perception, PerceptionEvents, Synthesis, SynthesisSink } from "../../src/ports";
import { CerebellumSession } from "../../src/session";
import { createFacingCheck } from "../../src/sight/facing";
import type { SightConnection } from "../../src/sight/room";
import { annexB, partsOf, RATE } from "./feed";

const CAPTURE: AmbientCameraCapture = {
  width: 1280,
  height: 720,
  video: { codec: "avc1.42E01F", fps: 25, min_fps: 2, bitrate: 1_000_000, key_interval_ms: 2000 }
};
const OPEN: CereUplinkFrame = {
  ev: "open",
  room: "office",
  edge: "web",
  protocol: CERE_PROTOCOL_MAJOR
};

function session(withSight: boolean, throwing = false) {
  let events: PerceptionEvents | null = null;
  const perception = {
    open: (_k: unknown, e: PerceptionEvents) => {
      events = e;
    },
    feedAudio: () => {},
    feedGap: () => {},
    noteTyped: () => {},
    noteMessage: () => {},
    notePlayed: () => {},
    noteInterrupted: () => {},
    noteMouthGone: () => {},
    setMuted: () => {},
    resetStream: () => {},
    updateKnowledge: () => {},
    updateMind: () => {},
    close: () => {}
  } as unknown as Perception;
  let sink: SynthesisSink | null = null;
  const synthesis: Synthesis = {
    begin: (_id, s) => {
      sink = s;
      return { push: () => {}, flush: () => {}, end: () => {}, abort: () => {} };
    }
  };
  const seen = {
    up: [] as string[],
    down: [] as string[],
    audio: 0,
    video: [] as number[],
    closed: 0
  };
  /** What sight was given to send its own frames with. */
  let sightSend: ((frame: CereDownlinkFrame) => void) | null = null;
  const fail = () => {
    throw new Error("sight bug");
  };
  const sight: SightConnection = throwing
    ? {
        capture: CAPTURE,
        bind: fail,
        videoPart: fail,
        up: fail,
        down: fail,
        audio: fail,
        close: fail
      }
    : {
        capture: CAPTURE,
        bind: (send) => void (sightSend = send),
        videoPart: (f) => {
          seen.video.push(f[14]!);
          // A part numbered 7 stands for one the reassembly refuses.
          return f[14] === 7 ? "part_order" : null;
        },
        up: (f) => void seen.up.push(f.ev),
        down: (f) => void seen.down.push(f.ev),
        audio: () => void (seen.audio += 1),
        close: () => void (seen.closed += 1)
      };
  const logs: string[] = [];
  const sent: CereDownlinkFrame[] = [];
  let audio = 0;
  let n = 0;
  const s = new CerebellumSession({
    perception,
    synthesis,
    sink: { sendFrame: (f) => void sent.push(f), sendAudio: () => void (audio += 1) },
    nextSpeechId: () => `s${++n}`,
    transcribeVoiceNote: async () => ({ ok: true, text: "" }),
    now: () => Date.now(),
    onLog: (m) => void logs.push(m),
    ...(withSight ? { sight } : {})
  });
  return {
    s,
    sent,
    seen,
    events: () => events!,
    synth: () => sink!,
    audio: () => audio,
    sightSend: () => sightSend,
    logs
  };
}

/** One binary video part: part 0 of a one-part key frame. */
const VIDEO_PART = partsOf(
  {
    key: true,
    seq: 0,
    at: 1,
    config: { width: 1, height: 1 },
    rate: RATE,
    payload: new Uint8Array(annexB(Buffer.from("k")))
  },
  64
)[0]!;
/** The same part numbered 7, which the double above refuses. */
const REFUSED_PART = (() => {
  const part = new Uint8Array(VIDEO_PART);
  part[14] = 7;
  return part;
})();

describe("a session with sight", () => {
  it("hands video parts to sight and sends sight's key frame requests through its sink", () => {
    const h = session(true);
    h.s.handleFrame(OPEN);
    expect(h.s.handleVideoPart(VIDEO_PART)).toBeNull();
    expect(h.seen.video).toEqual([0]);
    expect(h.seen.up).toEqual(["open"]);
    h.sightSend()!({ ev: "key_frame" });
    expect(h.sent.map((f) => f.ev)).toEqual(["camera", "key_frame"]);
    // Sight sees its own request go, as it sees every frame.
    expect(h.seen.down).toEqual(["camera", "key_frame"]);
  });

  /** The session returns sight's drop to the server, which logs it as a bad binary frame. */
  it("returns the rule a part broke in sight's reassembly, for the bad-frame log", () => {
    const h = session(true);
    h.s.handleFrame(OPEN);
    expect(h.s.handleVideoPart(REFUSED_PART)).toBe("part_order");
  });

  /** Sight ends its chain on `stream_reset`: it must see the frame. */
  it("lets sight see stream_reset", () => {
    const h = session(true);
    h.s.handleFrame(OPEN);
    h.s.handleFrame({ ev: "stream_reset" });
    expect(h.seen.up).toEqual(["open", "stream_reset"]);
  });

  it("asks for the camera after open and lets sight see both directions", () => {
    const h = session(true);
    h.s.handleFrame(OPEN);
    expect(h.sent).toContainEqual({ ev: "camera", capture: CAPTURE });

    h.events().onSpeechEnd("u1", 5);
    h.events().onReaction?.({ uttId: "u1", text: "嗯？" });
    h.synth().onReady({ marks: false });
    h.synth().onChunk(new Uint8Array([1]));
    expect(h.seen.down).toEqual(["camera", "speech_end", "reaction", "speak_begin"]);
    expect(h.seen.audio).toBe(1);
    expect(h.audio()).toBe(1);
    expect(h.seen.up).toEqual(["open"]);

    h.s.close();
    expect(h.seen.closed).toBe(1);
  });
});

describe("sight sees the declaration when it goes out", () => {
  it("at readiness, with marks, before the first packet", () => {
    const h = session(true);
    h.s.handleFrame(OPEN);
    h.events().onSpeechEnd("u1", 5);
    h.events().onReaction?.({ uttId: "u1", text: "嗯？" });
    expect(h.seen.down).toEqual(["camera", "speech_end", "reaction"]);
    h.synth().onReady({ marks: true });
    expect(h.seen.down).toEqual(["camera", "speech_end", "reaction", "speak_begin"]);
    expect(h.sent.at(-1)).toEqual({
      ev: "speak_begin",
      speech_id: expect.any(String),
      marks: true
    });
    h.synth().onChunk(new Uint8Array([1]));
    expect(h.seen.down).toEqual(["camera", "speech_end", "reaction", "speak_begin"]);
    expect(h.seen.audio).toBe(1);
  });
});

describe("a session whose sight throws", () => {
  it("still sends every frame and packet, and handles every frame it receives", () => {
    const h = session(true, true);
    h.s.handleFrame(OPEN);
    expect(h.s.handleVideoPart(VIDEO_PART)).toBeNull();
    h.events().onSpeechEnd("u1", 5);
    h.events().onReaction?.({ uttId: "u1", text: "嗯？" });
    h.synth().onReady({ marks: false });
    h.synth().onChunk(new Uint8Array([1]));
    expect(h.sent.map((f) => f.ev)).toEqual(["camera", "speech_end", "reaction", "speak_begin"]);
    expect(h.audio()).toBe(1);
    h.s.close();
    // bind, open, the video part, the three frames and the packet sent, and close.
    expect(h.logs.filter((m) => m === "sight observer failed").length).toBeGreaterThanOrEqual(7);
  });
});

describe("a session without sight", () => {
  it("never asks for a camera and drops a video part as no_sight", () => {
    const h = session(false);
    h.s.handleFrame(OPEN);
    expect(h.s.handleVideoPart(VIDEO_PART)).toBe("no_sight");
    expect(h.sent.map((f) => f.ev)).not.toContain("camera");
  });
});

describe("the facing check", () => {
  it("asks d1 its fixed question about the picture's file and reads its answer", async () => {
    const bodies: unknown[] = [];
    const check = createFacingCheck({
      url: "http://d1.test/v1/system_one",
      timeoutMs: 1000,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({ answers: { facing_device: { type: "noul", noul: 0.98 } } })
        );
      }) as unknown as typeof fetch
    });
    expect(await check("/srv/store/frames/1.jpg")).toBe(0.98);
    expect(bodies).toEqual([
      {
        state: null,
        questions: {
          facing_device: { type: "noul", instructions: "Is a person facing the camera?" }
        },
        media: [{ type: "image", path: "/srv/store/frames/1.jpg" }]
      }
    ]);
  });

  it("throws on an error, another shape, or a late answer", async () => {
    const answer = (body: unknown, status = 200) =>
      createFacingCheck({
        url: "http://d1.test/",
        timeoutMs: 1000,
        fetchImpl: (async () =>
          new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
      });
    await expect(answer({}, 500)("/f.jpg")).rejects.toThrow("500");
    await expect(answer({ answers: {} })("/f.jpg")).rejects.toThrow("facing");
    await expect(answer({ answers: { facing_device: { noul: 1.5 } } })("/f.jpg")).rejects.toThrow(
      "facing"
    );
    const late = createFacingCheck({
      url: "http://d1.test/",
      timeoutMs: 5,
      fetchImpl: ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")))
        )) as unknown as typeof fetch
    });
    await expect(late("/f.jpg")).rejects.toThrow("aborted");
  });
});
