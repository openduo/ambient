// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * The scripted sessions of the golden transcripts. Each one drives a room built by
 * `buildGolden` and returns its transcript. The words are neutral fixtures.
 */

import type { BridgeDeps } from "../src/bridge/assemble";
import { buildGolden, type GoldenEntry } from "./golden-harness";

type Script = (extra?: Partial<BridgeDeps>) => Promise<GoldenEntry[]>;

/** The brain streams an answer, its record follows, it plays to the end. */
const streamedAnswer: Script = async (extra) => {
  const h = buildGolden({ extra });
  h.connect();
  const dev = h.capture("dev");
  h.ingress("u1", "What is on the list today?");
  await h.settle();
  h.stream("evt-1", "Two things: ");
  h.stream("evt-1", "the report and the call.");
  h.record("o1", "evt-1", "Two things: the report and the call.");
  h.say({ ev: "speak_begin", speech_id: "c-u1.1" });
  h.audio(2);
  h.say({ ev: "speak_done", speech_id: "c-u1.1", audio_ms: 40 });
  dev.send({ type: "played", speech_id: "c-u1.1", ms: 40 });
  return h.transcript();
};

/** An answer plays; the answer to a newer input cuts it. */
const newerAnswer: Script = async (extra) => {
  const h = buildGolden({ heard: () => "First part.", extra });
  h.connect();
  const dev = h.capture("dev");
  h.ingress("u1", "Read the first note.");
  await h.settle();
  h.ingress("u2", "Read the second note instead.");
  await h.settle();
  h.record("o1", "evt-1", "First part. Second part.");
  h.say({ ev: "speak_begin", speech_id: "c-u1.1" });
  h.audio(2);
  dev.send({ type: "played", speech_id: "c-u1.1", ms: 20 });
  h.record("o2", "evt-2", "The second note is short.");
  await h.settle();
  h.say({ ev: "speak_begin", speech_id: "c-u2.2" });
  h.audio(1);
  h.say({ ev: "speak_done", speech_id: "c-u2.2", audio_ms: 20 });
  dev.send({ type: "played", speech_id: "c-u2.2", ms: 20 });
  return h.transcript();
};

/** A filler covers the wait; the answer queues behind it and plays after it. */
const fillerThenAnswer: Script = async (extra) => {
  const h = buildGolden({ extra });
  h.connect();
  const dev = h.capture("dev");
  h.ingress("u1", "How long is the walk?", {
    reaction: { text: "Let me look.", speech_id: "s000001" }
  });
  h.say({ ev: "speak_begin", speech_id: "s000001" });
  h.audio(1);
  h.say({
    ev: "imlog",
    entries: [
      { at: "2026-01-01T00:00:01.000Z", speaker: "多多", kind: "ack", text: "Let me look." }
    ]
  });
  await h.settle();
  h.record("o1", "evt-1", "About twenty minutes.");
  h.say({ ev: "speak_done", speech_id: "s000001", audio_ms: 20 });
  dev.send({ type: "played", speech_id: "s000001", ms: 20 });
  h.say({ ev: "speak_begin", speech_id: "c-u1.1" });
  h.audio(1);
  h.say({ ev: "speak_done", speech_id: "c-u1.1", audio_ms: 20 });
  dev.send({ type: "played", speech_id: "c-u1.1", ms: 20 });
  return h.transcript();
};

/** A person addresses the terminal while its answer plays: the cut rides the new input. */
const bargeIn: Script = async (extra) => {
  const h = buildGolden({ heard: () => "Part one.", extra });
  h.connect();
  const dev = h.capture("dev");
  h.ingress("u1", "Tell me the plan.");
  await h.settle();
  h.record("o1", "evt-1", "Part one. Part two.");
  h.say({ ev: "speak_begin", speech_id: "c-u1.1" });
  h.audio(3);
  dev.send({ type: "played", speech_id: "c-u1.1", ms: 40 });
  h.say({ ev: "speech_start", utt_id: "u2", at_ms: 1000 });
  h.ingress("u2", "Wait, start with part two.");
  await h.settle();
  return h.transcript();
};

/** The brain streams text, then ends its turn with a Skip. */
const skipAfterText: Script = async (extra) => {
  const h = buildGolden({ extra });
  h.connect();
  h.capture("dev");
  h.ingress("u1", "They were talking among themselves.");
  await h.settle();
  h.stream("evt-1", "Perhaps ");
  h.say({ ev: "speak_begin", speech_id: "c-u1.1" });
  h.audio(1);
  h.bridge.onBrainStreamEnd("skipped", "evt-1");
  return h.transcript();
};

/** A device hush while an answer plays and the brain works on another input. */
const deviceHush: Script = async (extra) => {
  const h = buildGolden({ heard: () => "One.", extra });
  h.connect();
  const dev = h.capture("dev");
  h.ingress("u1", "Count to three.");
  await h.settle();
  h.ingress("u2", "And then backwards.");
  await h.settle();
  h.record("o1", "evt-1", "One. Two. Three.");
  h.say({ ev: "speak_begin", speech_id: "c-u1.1" });
  h.audio(2);
  dev.send({ type: "played", speech_id: "c-u1.1", ms: 20 });
  // The brain is at work on the second input when the hush comes.
  h.bridge.onTurnActivity({ phase: "thinking", anchorEventId: "evt-2" });
  dev.send({ type: "hush" });
  return h.transcript();
};

/** A spoken stop while an answer plays. */
const voiceStop: Script = async (extra) => {
  const h = buildGolden({ heard: () => "", extra });
  h.connect();
  h.capture("dev");
  h.ingress("u1", "Describe the weather.");
  await h.settle();
  h.record("o1", "evt-1", "It is mild. A light wind.");
  h.say({ ev: "speak_begin", speech_id: "c-u1.1" });
  h.audio(1);
  h.say({
    ev: "transcript",
    utt_id: "u2",
    at: "2026-01-01T00:00:02.000Z",
    text: "Stop.",
    speaker: "V1",
    spk_status: null
  });
  h.say({ ev: "action", action: "stop", utt_id: "u2" });
  return h.transcript();
};

/** No surface has its mouth on: the answer is text only. */
const noMouth: Script = async (extra) => {
  const h = buildGolden({ extra });
  h.connect();
  h.capture("dev", false);
  h.ingress("u1", "Note the time.");
  await h.settle();
  h.record("o1", "evt-1", "Noted.");
  return h.transcript();
};

/** The cerebellum link drops while an answer plays; an answer written while it is down. */
const linkLoss: Script = async (extra) => {
  const h = buildGolden({ extra });
  h.connect();
  const dev = h.capture("dev");
  h.ingress("u1", "List the rooms.");
  await h.settle();
  h.ingress("u2", "And the floors.");
  await h.settle();
  h.record("o1", "evt-1", "The hall and the kitchen.");
  h.say({ ev: "speak_begin", speech_id: "c-u1.1" });
  h.audio(1);
  dev.send({ type: "played", speech_id: "c-u1.1", ms: 20 });
  h.disconnect();
  await h.settle();
  h.record("o2", "evt-2", "Two floors.");
  return h.transcript();
};

export const GOLDEN_SCRIPTS: Record<string, Script> = {
  "streamed-answer": streamedAnswer,
  "newer-answer": newerAnswer,
  "filler-then-answer": fillerThenAnswer,
  "barge-in": bargeIn,
  "skip-after-text": skipAfterText,
  "device-hush": deviceHush,
  "voice-stop": voiceStop,
  "no-mouth": noMouth,
  "link-loss": linkLoss
};
