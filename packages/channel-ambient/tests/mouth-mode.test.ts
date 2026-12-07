// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * Mouth mode through the real bridge: the cerebellum owns the mouth, the channel forwards the
 * brain's text at once, relays stops, executes cuts, and writes rows and reports from `said`.
 */

import { afterEach, describe, expect, it } from "vitest";

import type { BridgeDeps } from "../src/bridge/assemble";
import { buildGolden, closeGoldens, type GoldenEntry } from "./golden-harness";

afterEach(closeGoldens);

type Frame = Record<string, unknown>;

function mouthRoom(input: { extra?: Partial<BridgeDeps>; ready?: boolean } = {}) {
  const logs: Array<{ message: string; detail?: Record<string, unknown> }> = [];
  const h = buildGolden({
    extra: {
      mouth: "cerebellum",
      onLog: (message, detail) => logs.push({ message, ...(detail ? { detail } : {}) }),
      ...input.extra
    }
  });
  h.connect();
  const dev = h.capture("dev");
  if (input.ready !== false) h.say({ ev: "mouth_ready", version: 1 });
  return { h, dev, logs };
}

const cere = (t: GoldenEntry[]): Frame[] =>
  t.flatMap((e) => (e.to === "cerebellum" && "frame" in e ? [e.frame] : []));
const edge = (t: GoldenEntry[]): Frame[] =>
  t.flatMap((e) => (e.to === "edge" && "frame" in e ? [e.frame] : []));
const rows = (t: GoldenEntry[]): Frame[] => t.flatMap((e) => (e.to === "row" ? [e.row] : []));
const brain = (t: GoldenEntry[]): string[] =>
  t.flatMap((e) => (e.to === "brain" && "text" in e ? [e.text] : []));
const commands = (t: GoldenEntry[]): string[] =>
  t.flatMap((e) => (e.to === "brain" && "command" in e ? [e.command] : []));
/** Mouth-mode frames up, without the frames every room sends (open, knowledge, mind). */
const uplink = (t: GoldenEntry[]): Frame[] =>
  cere(t).filter((f) => !["open", "knowledge", "mind", "stream_reset"].includes(String(f.ev)));

function said(fields: Frame): Frame {
  return {
    ev: "said",
    kind: "answer",
    state: "heard",
    text: "",
    heard_text: "",
    exact: false,
    joined: false,
    merge: "none",
    ...fields
  };
}

describe("negotiation", () => {
  it("open carries mouth: 1 only in a mouth room", async () => {
    const plain = buildGolden();
    plain.connect();
    plain.capture("dev");
    const open = cere(await plain.transcript()).find((f) => f.ev === "open");
    expect(open).not.toHaveProperty("mouth");
    const { h } = mouthRoom({ ready: false });
    expect(cere(await h.transcript()).find((f) => f.ev === "open")).toMatchObject({ mouth: 1 });
  });

  it("mouth mode starts at mouth_ready, which mouth_on follows at once", async () => {
    const { h } = mouthRoom({ ready: false });
    h.ingress("u1", "Hello there.");
    await h.settle();
    h.record("o1", "evt-1", "Hello.");
    // Before mouth_ready: the channel's own mouth, as in any room.
    expect(uplink(await h.transcript()).map((f) => f.ev)).toEqual([
      "speak",
      "speak_text",
      "speak_end"
    ]);
    h.say({ ev: "mouth_ready", version: 1 });
    expect(uplink(await h.transcript()).at(-1)).toEqual({ ev: "mouth_on", on: true });
  });

  it("mouth_on follows every change of whether an edge can play", async () => {
    const { h, dev } = mouthRoom();
    dev.port.close();
    const phone = h.capture("phone");
    phone.port.close();
    const ons = uplink(await h.transcript()).filter((f) => f.ev === "mouth_on");
    expect(ons.map((f) => f.on)).toEqual([true, false, true, false]);
  });

  it("a mouth_ready the room did not ask for is ignored", async () => {
    const plain = buildGolden();
    plain.connect();
    plain.capture("dev");
    plain.say({ ev: "mouth_ready", version: 1 });
    plain.ingress("u1", "Hello there.");
    await plain.settle();
    plain.record("o1", "evt-1", "Hello.");
    const t = await plain.transcript();
    expect(cere(t).some((f) => f.ev === "mouth_on")).toBe(false);
    expect(edge(t).some((f) => f.type === "speech")).toBe(true);
  });
});

describe("forwarding", () => {
  it("streamed text reaches the cerebellum at once and ends with the record", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "What is next?");
    await h.settle();
    h.stream("evt-1", "The call, ");
    expect(uplink(await h.transcript()).slice(-2)).toEqual([
      { ev: "speak", speech_id: "c-u1.1", utt_id: "u1" },
      { ev: "speak_text", speech_id: "c-u1.1", t: "The call, " }
    ]);
    h.stream("evt-1", "then lunch.");
    h.record("o1", "evt-1", "The call, then lunch.");
    const t = await h.transcript();
    expect(uplink(t).slice(-2)).toEqual([
      { ev: "speak_text", speech_id: "c-u1.1", t: "then lunch." },
      { ev: "speak_end", speech_id: "c-u1.1" }
    ]);
    // Nothing is declared to the edge before the mouth releases it, and no caption comes from text.
    expect(edge(t).some((f) => f.type === "speech" || f.type === "duoduo_said")).toBe(false);
    expect(edge(t)).toContainEqual(
      expect.objectContaining({ type: "answer_final", text: "The call, then lunch." })
    );
  });

  it("two answers in a row are both forwarded; the channel cuts nothing", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "First question.");
    await h.settle();
    h.ingress("u2", "Second question.");
    await h.settle();
    h.record("o1", "evt-1", "First answer.");
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer", utt_id: "u1" });
    h.audio(1);
    h.record("o2", "evt-2", "Second answer.");
    const t = await h.transcript();
    expect(uplink(t).filter((f) => f.ev === "speak")).toEqual([
      { ev: "speak", speech_id: "c-u1.1", utt_id: "u1" },
      { ev: "speak", speech_id: "c-u2.2", utt_id: "u2" }
    ]);
    expect(cere(t).some((f) => f.ev === "cancel")).toBe(false);
    // The ingresses stopped nothing either: no stop without an id.
    expect(edge(t).filter((f) => f.type === "stop_audio")).toEqual([]);
  });

  it("a Skip after text sends withdraw and keeps the text folded", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "They talk among themselves.");
    await h.settle();
    h.stream("evt-1", "Perhaps ");
    h.bridge.onBrainStreamEnd("skipped", "evt-1");
    h.say(said({ speech_id: "c-u1.1", utt_id: "u1", state: "withdrawn", text: "Perhaps" }));
    const t = await h.transcript();
    expect(uplink(t).at(-1)).toEqual({ ev: "withdraw", speech_id: "c-u1.1" });
    expect(cere(t).some((f) => f.ev === "cancel")).toBe(false);
    expect(rows(t)).toEqual([
      expect.objectContaining({ text: "Perhaps ", unspoken: true, folded: true, utt_id: "u1" })
    ]);
  });

  it("text written while no mouth is on is recorded unspoken and not forwarded", async () => {
    const { h, dev } = mouthRoom();
    dev.port.close();
    h.ingress("u1", "Note this.");
    await h.settle();
    h.record("o1", "evt-1", "Noted.");
    const t = await h.transcript();
    expect(uplink(t).some((f) => f.ev === "speak")).toBe(false);
    expect(rows(t)).toEqual([
      expect.objectContaining({ text: "Noted.", unspoken: true, utt_id: "u1" })
    ]);
    expect(rows(t)[0]).not.toHaveProperty("folded");
  });
});

describe("the edge", () => {
  it("speak_begin declares the speech before its audio; speak_words become captions", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Say hello.");
    await h.settle();
    h.record("o1", "evt-1", "Hello.");
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer", utt_id: "u1" });
    h.audio(2);
    h.say({ ev: "speak_words", speech_id: "c-u1.1", text: "Hel", final: false });
    h.say({ ev: "speak_words", speech_id: "c-u1.1", text: "Hello.", final: true });
    const t = await h.transcript();
    const devLog = t.filter((e) => e.to === "edge" && e.edge === "dev");
    const declared = devLog.findIndex((e) => "frame" in e && e.frame.type === "speech");
    const firstAudio = devLog.findIndex((e) => "audio" in e);
    expect(declared).toBeGreaterThanOrEqual(0);
    expect(firstAudio).toBeGreaterThan(declared);
    expect(edge(t).filter((f) => f.type === "duoduo_said")).toEqual([
      { type: "duoduo_said", speech_id: "c-u1.1", text: "Hel", kind: "answer" },
      { type: "duoduo_said", speech_id: "c-u1.1", text: "lo.", kind: "answer" }
    ]);
  });

  it("cut stops the speech at the edge", async () => {
    const { h } = mouthRoom();
    h.say({ ev: "cut", speech_id: "c-u1.1", reason: "person" });
    expect(edge(await h.transcript()).at(-1)).toEqual({
      type: "stop_audio",
      speech_id: "c-u1.1",
      reason: "barge_in"
    });
  });

  it("a device hush stops the edge first, then tells the mouth", async () => {
    const { h, dev } = mouthRoom();
    dev.send({ type: "hush" });
    const t = await h.transcript();
    const stop = t.findIndex(
      (e) => e.to === "edge" && "frame" in e && e.frame.type === "stop_audio"
    );
    const hush = t.findIndex((e) => e.to === "cerebellum" && "frame" in e && e.frame.ev === "hush");
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(hush).toBeGreaterThan(stop);
    expect(cere(t).find((f) => f.ev === "hush")).toEqual({ ev: "hush", reason: "device" });
  });

  it("a device press stops the speech, then tells the mouth; its said makes the report", async () => {
    const { h, dev } = mouthRoom();
    h.ingress("u1", "Read it.");
    await h.settle();
    h.record("o1", "evt-1", "One. Two.");
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer" });
    dev.send({ type: "interrupted", speech_id: "c-u1.1" });
    let t = await h.transcript();
    const stop = t.findIndex(
      (e) => e.to === "edge" && "frame" in e && e.frame.type === "stop_audio"
    );
    const relay = t.findIndex(
      (e) => e.to === "cerebellum" && "frame" in e && e.frame.ev === "interrupted"
    );
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(relay).toBeGreaterThan(stop);
    // The report waits for the mouth's settlement.
    expect(brain(t)).toHaveLength(1);
    h.say(
      said({
        speech_id: "c-u1.1",
        state: "cut",
        reason: "press",
        text: "One. Two.",
        heard_text: "One.",
        exact: true
      })
    );
    t = await h.transcript();
    expect(brain(t)).toHaveLength(2);
    expect(brain(t)[1]).toContain('<ambient-playback reason="barge_in">');
    expect(brain(t)[1]).toContain('<tts_interrupted heard="One." unheard=" Two."/>');
  });

  it("a press reports the queued speeches it dropped in the same report", async () => {
    const { h, dev } = mouthRoom();
    h.ingress("u1", "Read it.");
    await h.settle();
    h.ingress("u2", "And the next.");
    await h.settle();
    h.record("o1", "evt-1", "One. Two.");
    h.record("o2", "evt-2", "Three.");
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer" });
    dev.send({ type: "interrupted", speech_id: "c-u1.1" });
    h.say(
      said({
        speech_id: "c-u1.1",
        state: "cut",
        reason: "press",
        text: "One. Two.",
        heard_text: "One.",
        exact: true
      })
    );
    h.say(said({ speech_id: "c-u2.2", state: "dropped", reason: "press", text: "Three." }));
    const report = brain(await h.transcript()).at(-1) ?? "";
    expect(report).toContain('<ambient-playback reason="barge_in">');
    expect(report).toContain('<tts_interrupted heard="One." unheard=" Two."/>');
    expect(report).toContain('<tts_skipped unheard="Three."/>');
  });
});

describe("records", () => {
  it("the spoken row is what said heard; the written row is folded beside it", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Plan the day.");
    await h.settle();
    h.record("o1", "evt-1", "[soft] Coffee first. Then the call.");
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer" });
    h.say(
      said({
        speech_id: "c-u1.1",
        utt_id: "u1",
        state: "heard",
        text: "Sure, coffee first. Then the call.",
        heard_text: "Sure, coffee first. Then the call.",
        joined: true,
        merge: "used"
      })
    );
    const t = await h.transcript();
    expect(rows(t)).toEqual([
      expect.objectContaining({
        kind: "answer",
        text: "Coffee first. Then the call.",
        unspoken: true,
        folded: true,
        utt_id: "u1"
      }),
      expect.objectContaining({
        kind: "answer",
        text: "Sure, coffee first. Then the call.",
        utt_id: "u1"
      })
    ]);
    expect(rows(t)[1]).not.toHaveProperty("unspoken");
    expect(rows(t)[1]).not.toHaveProperty("folded");
  });

  it("a cut speech's row is truncated at the heard text; a dropped one is unspoken", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Two things.");
    await h.settle();
    h.record("o1", "evt-1", "One. Two.");
    h.record("o2", "evt-1", "Also three.");
    h.say(
      said({
        speech_id: "c-u1.1",
        state: "cut",
        reason: "hush",
        text: "One. Two.",
        heard_text: "One."
      })
    );
    h.say(said({ speech_id: "c-u1.2", state: "dropped", reason: "hush", text: "Also three." }));
    const spoken = rows(await h.transcript()).filter((r) => !r.folded);
    expect(spoken).toEqual([
      expect.objectContaining({ text: "One.", truncated: true, full_text: "One. Two." }),
      expect.objectContaining({ text: "Also three.", unspoken: true })
    ]);
  });

  it("an answer to a typed message has one reply row: the spoken one", async () => {
    const { h } = mouthRoom();
    const id = "00000000-0000-4000-8000-000000000001";
    h.bridge.submitMessage({ kind: "typed", id, text: "What time is it?" });
    await h.settle();
    h.record("o1", "evt-1", "Ten past nine.");
    const speechId = String(uplink(await h.transcript()).find((f) => f.ev === "speak")?.speech_id);
    h.say(said({ speech_id: speechId, text: "Ten past nine.", heard_text: "Ten past nine." }));
    const answers = rows(await h.transcript()).filter((r) => r.kind === "answer");
    expect(answers).toEqual([
      expect.objectContaining({ text: "Ten past nine.", folded: true }),
      expect.objectContaining({ text: "Ten past nine.", message_ids: [id] })
    ]);
    // Only the spoken row is a reply: the page and the push see one answer.
    expect(answers.filter((r) => !r.folded)).toHaveLength(1);
  });

  it("the brain's room context leaves the written row out and keeps the spoken one", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Plan the day.");
    await h.settle();
    h.record("o1", "evt-1", "Written words.");
    h.say(
      said({
        speech_id: "c-u1.1",
        state: "heard",
        text: "Spoken words.",
        heard_text: "Spoken words."
      })
    );
    await h.settle();
    h.ingress("u2", "And tomorrow?");
    const t = await h.transcript();
    const last = brain(t).at(-1) ?? "";
    expect(last).toContain("Spoken words.");
    expect(last).not.toContain("Written words.");
  });

  it("a cover of the cerebellum gets a spoken row only when some of it was heard", async () => {
    const { h } = mouthRoom();
    h.say({ ev: "speak_begin", speech_id: "s000001", kind: "line", utt_id: "u1" });
    h.say(
      said({
        speech_id: "s000001",
        kind: "line",
        utt_id: "u1",
        text: "One moment.",
        heard_text: "One moment."
      })
    );
    h.say(said({ speech_id: "s000002", kind: "line", state: "dropped", text: "Hold on." }));
    expect(rows(await h.transcript())).toEqual([
      expect.objectContaining({ kind: "line", text: "One moment.", utt_id: "u1", speaker: "多多" })
    ]);
  });
});

describe("reports", () => {
  it("a person's cut rides the ingress whose action follows it", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Tell me the plan.");
    await h.settle();
    h.record("o1", "evt-1", "Part one. Part two.");
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer" });
    h.say({ ev: "cut", speech_id: "c-u1.1", reason: "person" });
    h.say(
      said({
        speech_id: "c-u1.1",
        state: "cut",
        reason: "person",
        text: "Part one. Part two.",
        heard_text: "Part one.",
        exact: true
      })
    );
    h.ingress("u2", "Start with part two.");
    const t = await h.transcript();
    const input = brain(t).at(-1) ?? "";
    expect(brain(t)).toHaveLength(2);
    expect(input).toContain('<ambient-playback reason="barge_in">');
    expect(input).toContain('<tts_interrupted heard="Part one." unheard=" Part two."/>');
    expect(input).toContain("Start with part two.");
    // The reducer held nothing of the brain's: only the mouth's cut stopped the edge.
    expect(cere(t).some((f) => f.ev === "cancel")).toBe(false);
    expect(edge(t).filter((f) => f.type === "stop_audio")).toEqual([
      { type: "stop_audio", speech_id: "c-u1.1", reason: "barge_in" }
    ]);
  });

  it("a cut whose heard part is unknown reads heard unknown, never unheard", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Go on.");
    await h.settle();
    h.record("o1", "evt-1", "First part. Second part.");
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer" });
    h.say({ ev: "cut", speech_id: "c-u1.1", reason: "person" });
    h.say(
      said({
        speech_id: "c-u1.1",
        state: "cut",
        reason: "person",
        text: "First part. Second part."
      })
    );
    h.ingress("u2", "Wait.");
    const t = await h.transcript();
    const input = brain(t).at(-1) ?? "";
    expect(input).toContain('<tts_interrupted text="First part. Second part."/>');
    expect(input).not.toContain("tts_skipped");
    expect(rows(t).filter((r) => !r.folded)).toEqual([
      expect.objectContaining({ text: "", truncated: true, full_text: "First part. Second part." })
    ]);
  });

  it("a speech dropped with no mouth on is reported at once, as a lost device (N2)", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Tell me.");
    await h.settle();
    h.record("o1", "evt-1", "Here it is.");
    h.say(said({ speech_id: "c-u1.1", state: "dropped", reason: "no_mouth", text: "Here it is." }));
    const report = brain(await h.transcript()).at(-1) ?? "";
    expect(report).toContain('<ambient-playback reason="device_lost">');
    expect(report).toContain('<tts_skipped unheard="Here it is."/>');
  });

  it("N2: an answer the brain's Skip cut while it played gives the brain no input", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "They talk among themselves.");
    await h.settle();
    h.stream("evt-1", "Perhaps it rains. ");
    await h.settle();
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer", utt_id: "u1" });
    const before = brain(await h.transcript()).length;
    h.bridge.onBrainStreamEnd("skipped", "evt-1");
    h.say({ ev: "cut", speech_id: "c-u1.1", reason: "withdraw" });
    h.say(
      said({
        speech_id: "c-u1.1",
        utt_id: "u1",
        state: "cut",
        reason: "withdraw",
        text: "Perhaps it rains.",
        heard_text: "Perhaps"
      })
    );
    await h.settle();
    expect(brain(await h.transcript()).slice(before)).toEqual([]);
  });

  it("N3: fail, heard, fail on one connection gives two failure reports", async () => {
    const { h } = mouthRoom();
    const lastSpeech = async (): Promise<string> =>
      String(
        uplink(await h.transcript())
          .filter((f) => f.ev === "speak")
          .at(-1)!.speech_id
      );
    h.ingress("u1", "Tell me.");
    await h.settle();
    h.record("o1", "evt-1", "Here it is.");
    h.say(said({ speech_id: await lastSpeech(), state: "failed", text: "Here it is." }));
    await h.settle();
    // The brain answers the failure report (evt-2), and that answer is heard to its end.
    h.record("o2", "evt-2", "Heard this time.");
    const heard = await lastSpeech();
    h.say(said({ speech_id: heard, text: "Heard this time.", heard_text: "Heard this time." }));
    await h.settle();
    h.ingress("u2", "Once more.");
    await h.settle();
    h.record("o3", "evt-3", "Second one.");
    const second = await lastSpeech();
    expect(second).not.toBe(heard);
    h.say(said({ speech_id: second, state: "failed", text: "Second one." }));
    const reports = brain(await h.transcript()).filter((x) =>
      x.includes('<ambient-playback reason="speech_failed">')
    );
    expect(reports).toHaveLength(2);
    expect(reports[1]).toContain("Second one.");
  });

  it("a dropped speech of the person's talk is a skipped line", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Tell me.");
    await h.settle();
    h.record("o1", "evt-1", "Not yet said.");
    h.say(said({ speech_id: "c-u1.1", state: "dropped", reason: "person", text: "Not yet said." }));
    h.ingress("u2", "Never mind.");
    const input = brain(await h.transcript()).at(-1) ?? "";
    expect(input).toContain('<tts_skipped unheard="Not yet said."/>');
  });

  it("a device hush keeps cancelling the brain and reports what the mouth stopped", async () => {
    const { h, dev } = mouthRoom();
    h.ingress("u1", "Count.");
    await h.settle();
    h.ingress("u2", "Backwards too.");
    await h.settle();
    h.record("o1", "evt-1", "One. Two.");
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer" });
    h.bridge.onTurnActivity({ phase: "thinking", anchorEventId: "evt-2" });
    dev.send({ type: "hush" });
    h.say({ ev: "cut", speech_id: "c-u1.1", reason: "hush" });
    h.say(
      said({
        speech_id: "c-u1.1",
        state: "cut",
        reason: "hush",
        text: "One. Two.",
        heard_text: "One."
      })
    );
    const t = await h.transcript();
    expect(commands(t)).toEqual(["/cancel"]);
    const report = brain(t).at(-1) ?? "";
    expect(report).toContain('<ambient-playback reason="hush">');
    expect(report).toContain('<tts_interrupted heard="One." unheard=" Two." estimated="true"/>');
  });

  it("a spoken stop reports the lines its said frames brought", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Describe it.");
    await h.settle();
    h.record("o1", "evt-1", "It is mild.");
    h.say(said({ speech_id: "c-u1.1", state: "dropped", reason: "hush", text: "It is mild." }));
    h.say({ ev: "action", action: "stop", utt_id: "u2" });
    const report = brain(await h.transcript()).at(-1) ?? "";
    expect(report).toContain('<ambient-playback reason="hush">');
    expect(report).toContain('<tts_skipped unheard="It is mild."/>');
  });

  it("a spoken stop leaves the edge to the mouth; a device hush stops it and tells the mouth", async () => {
    const { h, dev } = mouthRoom();
    h.ingress("u1", "Look it up.");
    await h.settle();
    h.say({ ev: "speak_begin", speech_id: "s-u1.1", kind: "line", utt_id: "u1" });
    h.say({ ev: "action", action: "stop", utt_id: "u2" });
    let t = await h.transcript();
    // The mouth cuts its own entry (`cut`); the channel stops nothing behind its back.
    expect(edge(t).some((f) => f.type === "stop_audio")).toBe(false);
    expect(uplink(t).some((f) => f.ev === "hush")).toBe(false);
    dev.send({ type: "hush" });
    t = await h.transcript();
    expect(edge(t).filter((f) => f.type === "stop_audio")).toEqual([
      { type: "stop_audio", reason: "hush" }
    ]);
    expect(uplink(t).filter((f) => f.ev === "hush")).toEqual([{ ev: "hush", reason: "device" }]);
  });

  it("N1: a spoken stop over a cover is stopped by the mouth's cut, by name", async () => {
    // This pins the channel's half: no id-less stop for `action stop`, and the `cut` becomes a
    // named stop. The cerebellum's half (its mouth session test "N1"): on a 27B stop or a device
    // hush it sends `cut{speech_id, reason: "hush"}` for the released entry whatever its kind,
    // before its `said` and the `action`. Without that cut a fully synthesized cover would play
    // to its end.
    const { h } = mouthRoom();
    h.ingress("u1", "Look it up.");
    await h.settle();
    h.say({ ev: "speak_begin", speech_id: "s000001", kind: "line", utt_id: "u1" });
    h.say({ ev: "cut", speech_id: "s000001", reason: "hush" });
    h.say(
      said({
        speech_id: "s000001",
        kind: "line",
        state: "cut",
        reason: "hush",
        text: "One moment."
      })
    );
    h.say({ ev: "action", action: "stop", utt_id: "u2" });
    const t = await h.transcript();
    expect(edge(t).filter((f) => f.type === "stop_audio")).toEqual([
      { type: "stop_audio", speech_id: "s000001", reason: "hush" }
    ]);
  });

  it("a withdrawn speech writes no spoken row and no line", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Chatter.");
    await h.settle();
    h.stream("evt-1", "Maybe");
    h.bridge.onBrainStreamEnd("skipped", "evt-1");
    h.say(said({ speech_id: "c-u1.1", state: "withdrawn", text: "Maybe" }));
    h.ingress("u2", "More chatter.");
    const t = await h.transcript();
    expect(rows(t).filter((r) => !r.folded)).toEqual([]);
    expect(brain(t).at(-1)).not.toContain("ambient-playback");
  });
});

describe("link loss and reopen", () => {
  it("forwarded speeches without said become unspoken rows and one report", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "List them.");
    await h.settle();
    h.ingress("u2", "And more.");
    await h.settle();
    h.record("o1", "evt-1", "The hall.");
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer" });
    h.record("o2", "evt-2", "The kitchen.");
    h.disconnect();
    const t = await h.transcript();
    expect(rows(t).filter((r) => !r.folded)).toEqual([
      expect.objectContaining({ text: "", truncated: true, full_text: "The hall." }),
      expect.objectContaining({ text: "The kitchen.", unspoken: true })
    ]);
    const reports = brain(t).filter((text) => text.includes("ambient-playback"));
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('<ambient-playback reason="cerebellum_lost">');
    expect(reports[0]).toContain('<tts_interrupted text="The hall."/>');
    expect(reports[0]).toContain('<tts_skipped unheard="The kitchen."/>');
  });

  it("said frames of a re-sent open are reported once, at the mouth_ready that follows", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Read.");
    await h.settle();
    h.record("o1", "evt-1", "One. Two.");
    h.say(
      said({
        speech_id: "c-u1.1",
        state: "cut",
        reason: "reopen",
        text: "One. Two.",
        heard_text: "One."
      })
    );
    expect(brain(await h.transcript())).toHaveLength(1);
    h.say({ ev: "mouth_ready", version: 1 });
    const t = await h.transcript();
    expect(brain(t)).toHaveLength(2);
    expect(brain(t)[1]).toContain('<ambient-playback reason="device_lost">');
    expect(brain(t)[1]).toContain(
      '<tts_interrupted heard="One." unheard=" Two." estimated="true"/>'
    );
  });
});

describe("the room judge's verdict", () => {
  it("a none verdict for the running turn's input hands over one report-only input", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Chatter among friends.", { fast: true });
    await h.settle();
    h.say({ ev: "verdict", utt_id: "u1", kind: "none", line_heard: true });
    const t = await h.transcript();
    expect(brain(t)).toHaveLength(2);
    expect(brain(t)[1]).toContain(
      "The room judge ruled that the room talk handed to you at <clock> UTC was not for you. " +
        "If you have not written anything for it yet, end your turn with Skip. " +
        "If you already wrote something, it is said: do nothing more about it."
    );
    expect(brain(t)[1]).not.toContain("Chatter among friends.");
    // It can be followed whenever it arrives, mid-turn included.
    expect(brain(t)[1]).not.toContain("first action");
  });

  it("after the turn ended, a verdict is only recorded", async () => {
    const { h, logs } = mouthRoom();
    h.ingress("u1", "Chatter.");
    await h.settle();
    h.record("o1", "evt-1", "Hm.");
    h.say({ ev: "verdict", utt_id: "u1", kind: "ignore", line_heard: false });
    expect(brain(await h.transcript())).toHaveLength(1);
    expect(logs).toContainEqual(expect.objectContaining({ message: "verdict recorded" }));
  });

  it("other verdicts hand nothing over", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Hello.");
    await h.settle();
    h.say({ ev: "verdict", utt_id: "u1", kind: "ingress", line_heard: false });
    expect(brain(await h.transcript())).toHaveLength(1);
  });
});

describe("prefix facts", () => {
  it("a fast hand-off says the judge had not ruled", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "Hello.", { fast: true });
    expect(brain(await h.transcript())[0]).toContain(
      "This was handed to you before the room judge ruled whether it was for you."
    );
  });

  it("an input handed over while the brain works says so", async () => {
    const { h } = mouthRoom();
    h.ingress("u1", "First.");
    await h.settle();
    h.ingress("u2", "Second.");
    const t = await h.transcript();
    expect(brain(t)[0]).not.toContain("ambient-input-facts");
    expect(brain(t)[1]).toContain(
      "This input arrived while you were working on an earlier input (since <clock> UTC)."
    );
  });

  it("a playback report alone says nobody spoke", async () => {
    const { h, dev } = mouthRoom();
    h.ingress("u1", "Read.");
    await h.settle();
    h.record("o1", "evt-1", "One. Two.");
    h.say({ ev: "speak_begin", speech_id: "c-u1.1", kind: "answer" });
    dev.send({ type: "interrupted", speech_id: "c-u1.1" });
    h.say(
      said({
        speech_id: "c-u1.1",
        state: "cut",
        reason: "press",
        text: "One. Two.",
        heard_text: "One."
      })
    );
    expect(brain(await h.transcript())[1]).toContain(
      "This is only a playback report; nobody spoke."
    );
  });

  it("a room without mouth mode gets no facts", async () => {
    const h = buildGolden({ extra: { mouth: "cerebellum" } });
    h.connect();
    h.capture("dev");
    h.ingress("u1", "First.", { fast: true });
    await h.settle();
    h.ingress("u2", "Second.");
    const t = await h.transcript();
    expect(brain(t).some((text) => text.includes("ambient-input-facts"))).toBe(false);
  });
});

describe("defect record and counts", () => {
  it("an empty merge writes one record of ids, times and flags, and no spoken row", async () => {
    const { h, logs } = mouthRoom();
    h.ingress("u1", "Again?");
    await h.settle();
    h.record("o1", "evt-1", "As I said.");
    h.say(said({ speech_id: "c-u1.1", state: "empty", text: "", merge: "used", merge_ms: 210 }));
    const t = await h.transcript();
    expect(rows(t).filter((r) => !r.folded)).toEqual([]);
    const record = logs.filter((l) => l.message === "mouth empty merge");
    expect(record).toEqual([
      {
        message: "mouth empty merge",
        detail: {
          speechId: "c-u1.1",
          anchor: "evt-1",
          input: "u1",
          start: 0,
          end: 0,
          again: false,
          reportOnly: false,
          covered: [{ id: "u1", handedAt: 0, sentAt: 0 }],
          kept_share: 0,
          merge_ms: 210,
          waited_ms: null
        }
      }
    ]);
    expect(JSON.stringify(record)).not.toContain("As I said");
  });

  it("logs the day's counts at the first event of the next day", async () => {
    let clock = Date.parse("2026-03-01T12:00:00");
    const { h, logs } = mouthRoom({ extra: { now: () => clock } });
    h.ingress("u1", "Chatter.");
    await h.settle();
    h.say({ ev: "verdict", utt_id: "u1", kind: "none", line_heard: true });
    await h.settle();
    h.record("o1", "evt-1", "Hm.");
    h.say(
      said({ speech_id: "c-u1.1", state: "heard", text: "Hm.", heard_text: "Hm.", waited_ms: 300 })
    );
    // N8: an empty merge counts once, as empty, not under the merges used.
    h.ingress("u2", "And?");
    await h.settle();
    h.record("o2", "evt-2", "Hm again.");
    const second = String(
      uplink(await h.transcript())
        .filter((f) => f.ev === "speak")
        .at(-1)!.speech_id
    );
    h.say(said({ speech_id: second, state: "empty", text: "Hm again.", merge: "used" }));
    clock += 24 * 60 * 60 * 1000;
    h.say({ ev: "verdict", utt_id: "u9", kind: "ingress", line_heard: false });
    await h.settle();
    expect(logs.filter((l) => l.message === "mouth day counts")).toEqual([
      {
        message: "mouth day counts",
        detail: {
          day: "2026-03-01",
          early_lines_on_none: 1,
          text_after_none: 1,
          merges: { none: 1 },
          empty_merges: 1,
          waited_ms: [300]
        }
      }
    ]);
  });
});
