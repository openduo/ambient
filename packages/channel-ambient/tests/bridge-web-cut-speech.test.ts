// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

import "./web-zh"; // First: the web modules below read the page language when they load.
import { describe, expect, it } from "vitest";

import type { CereUplinkFrame } from "@openduo/ambient-protocol";

import { createDeliveryQueue } from "../src/bridge/delivery-queue";
import { BridgeRuntime, type RuntimeDeps } from "../src/bridge/runtime";
// @ts-expect-error — browser-side module, no .d.ts
import { createAudioLink } from "../web/audio-link.js";
// @ts-expect-error — same as above; the real play clock, for real watermark semantics
import { createPlayClock } from "../web/opus.js";

/**
 * The channel runtime driving the room page's real audio link and play clock, with the page's
 * `played` reports fed back to the runtime. Each packet decodes to one 20 ms block at once; a
 * block finishes playing when the case drains the sink.
 *
 * The cerebellum's playback account is modelled by its own rule: an account opens at
 * `speak_begin`, learns its total at `speak_done` and every `played` report the edge sends (the
 * channel relays them all), and closes when played reaches the total or on `cancel`. The mouth is
 * busy while an account has started playing and is not complete.
 */
function makeRoom() {
  const cereFrames: CereUplinkFrame[] = [];
  const reports: Array<[string, number]> = [];
  let queued: Array<() => void> = [];
  const accounts = new Map<string, { played?: number; total?: number }>();

  // eslint-disable-next-line prefer-const -- assigned once the runtime that reports to it exists
  let rt: BridgeRuntime;
  const clock = createPlayClock({
    reportEveryMs: 20,
    onReport: (id: string, ms: number) => {
      reports.push([id, ms]);
      const account = accounts.get(id);
      if (account) account.played = Math.max(account.played ?? 0, ms);
      rt.onEdgeFrame({ type: "played", speech_id: id, ms });
    }
  });
  const link = createAudioLink({
    decoder: {
      push: () => link.pcm(new Float32Array(320), 16000),
      reset: () => {}
    },
    clock,
    sink: {
      enqueue: (_pcm: Float32Array, _rate: number, onDone: () => void) => queued.push(onDone),
      // Web Audio fires the completion of every cleared source.
      clear: () => {
        const fire = queued;
        queued = [];
        for (const done of fire) done();
      }
    }
  });

  const deps: RuntimeDeps = {
    delivery: createDeliveryQueue(),
    timeouts: { thinkingFrameMs: 2000 },
    cerebellum: { send: (f) => cereFrames.push(f), sendAudio: () => {}, connected: () => true },
    edge: {
      toMaster: (f) => link.frame(f),
      toMasterAudio: (p) => link.binary(p),
      notePlayed: () => {},
      feedPosition: () => null,
      stopFeedAt: () => {},
      feedStopped: () => false,
      broadcast: (f) => link.frame(f),
      publishState: () => {},
      mouthOn: () => true,
      liveMouth: () => true,
      messageMode: () => false,
      masterSurface: () => null,
      takeMasterPlace: () => null
    },
    brain: { ingress: async (input) => `evt-${input.uttId}`, cancel: async () => {} },
    store: {
      persistUtterance: async () => {},
      noteSkipped: () => {},
      appendImlog: async (entries) => entries.map((entry, index) => ({ ...entry, seq: index + 1 })),
      loadImlogToday: () => [],
      imlogPath: () => "/tmp/imlog-test.jsonl",
      transcriptPath: () => "/tmp/transcript-test.jsonl",
      notesPath: () => "/tmp/room-test/notes.md",
      tenantNotesPath: () => "/tmp/tenants/home/people.md"
    }
  };
  rt = new BridgeRuntime(deps);

  return {
    rt,
    reports,
    /** The cerebellum synthesizes `ms` of audio for this speech, in 20 ms packets. */
    synthesize(speechId: string, ms: number) {
      accounts.set(speechId, {});
      rt.onCerebellumFrame({ ev: "speak_begin", speech_id: speechId });
      for (let at = 0; at < ms; at += 20) rt.forwardDownlink(new Uint8Array([1]));
      accounts.get(speechId)!.total = ms;
      rt.onCerebellumFrame({ ev: "speak_done", speech_id: speechId, audio_ms: ms });
    },
    /** The page plays `n` more blocks (all when omitted). */
    play(n = Infinity) {
      while (n-- > 0 && queued.length) queued.shift()!();
    },
    spokenTo: () => cereFrames.filter((f) => f.ev === "speak").map((f) => f.speech_id),
    mouthBusy() {
      const cancelled = new Set(
        cereFrames.filter((f) => f.ev === "cancel").map((f) => f.speech_id)
      );
      return [...accounts].some(
        ([id, a]) =>
          !cancelled.has(id) &&
          a.played !== undefined &&
          (a.total === undefined || a.played < a.total)
      );
    }
  };
}

describe("a second hand-off over a line, then the brain's answer, on the room page", () => {
  it("the line is cut and cancelled, the next speeches' watermarks complete, and the mouth is free", () => {
    const room = makeRoom();
    // The first input goes to the brain; a line for it plays later.
    room.rt.dispatch({ t: "action_ingress", uttId: "u1", text: "第一句" });
    room.rt.dispatch({ t: "early_reaction", uttId: "u1", speechId: "s41" });
    room.synthesize("s41", 400);
    room.play(5);
    expect(room.mouthBusy()).toBe(true);

    // A second hand-off, with its own filler, while the line still plays.
    room.rt.dispatch({
      t: "action_ingress",
      uttId: "u2",
      text: "第二句",
      reaction: { speechId: "s42" }
    });
    const cutAt = room.reports.length;
    room.synthesize("s42", 100);
    // The brain answers the second input: it waits behind that input's own filler.
    room.rt.dispatch({
      t: "output",
      uttId: "u2",
      eventId: "o2",
      text: "答案",
      order: null,
      speechId: "c-u2"
    });
    expect(room.rt.state().playing?.speechId).toBe("s42");

    room.play();
    // The filler completed, so the answer was declared; its audio arrives and plays.
    expect(room.spokenTo()).toContain("c-u2");
    room.synthesize("c-u2", 160);
    room.play();

    const after = room.reports.slice(cutAt);
    // Nothing more is reported for the cut line.
    expect(after.some(([id]) => id === "s41")).toBe(false);
    // Neither later watermark froze short of its speech.
    expect(after.filter(([id]) => id === "s42").at(-1)).toEqual(["s42", 100]);
    expect(after.filter(([id]) => id === "c-u2").at(-1)).toEqual(["c-u2", 160]);
    expect(room.rt.state().playing).toBeNull();
    expect(room.mouthBusy()).toBe(false);
  });
});
