// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * The channel's side of mouth mode: the cerebellum owns the room's mouth, and the channel forwards
 * the brain's text to it at once, relays the room's stops, and settles each forwarded speech by the
 * cerebellum's `said`. One link per cerebellum connection in mouth mode; it ends with the
 * connection. `BridgeRuntime` uses it only while the connection is in mouth mode, so every other
 * room keeps the channel's own mouth.
 */

import {
  CHANNEL_SPEECH_PREFIX,
  type AmbientCutReason,
  type AmbientImlogEntry,
  type AmbientStopReason,
  type CereSaidFrame,
  type CereUplinkFrame,
  type CereVerdictFrame
} from "@openduo/ambient-protocol";

/** A brain speech forwarded to the mouth and not yet settled by its `said`. */
export type Forwarded = {
  speechId: string;
  /** The answer's accounting key (the runtime's open answers and turns). */
  key: string;
  uttId: string | null;
  /** The inbound event the speech answers; null for proactive output. */
  anchor: string | null;
  /** The text forwarded so far, as written. */
  text: string;
  /** Its `speak_begin` arrived: some of it may have been heard. */
  released: boolean;
  /** Its `speak_end` was sent. */
  ended: boolean;
  /** When its turn's record arrived (the turn's end), in ms since the epoch. */
  writtenAt?: number;
};

/** The edge's stop reason for each reason the mouth cuts. */
const STOP_REASON: Record<AmbientCutReason, AmbientStopReason> = {
  person: "barge_in",
  press: "barge_in",
  hush: "hush",
  withdraw: "superseded"
};

export function stopReasonOf(reason: AmbientCutReason): AmbientStopReason {
  return STOP_REASON[reason];
}

export function isChannelSpeech(speechId: string): boolean {
  return speechId.startsWith(CHANNEL_SPEECH_PREFIX);
}

export class MouthLink {
  private readonly forwarded = new Map<string, Forwarded>();
  /** The `mouth_on` value last sent on this connection; null before the first. */
  private mouthOnSent: boolean | null = null;
  /** What each speech's captions have shown so far: `speak_words` is cumulative, captions are deltas. */
  private readonly shown = new Map<string, string>();

  constructor(private readonly send: (frame: CereUplinkFrame) => void) {}

  /** `mouth_ready` arrived (again): the mouth learns whether an edge can play, at once. */
  ready(on: boolean): void {
    this.mouthOnSent = null;
    this.syncMouthOn(on);
  }

  /** Send `mouth_on` when the value changed since the last one sent. */
  syncMouthOn(on: boolean): void {
    if (on === this.mouthOnSent) return;
    this.mouthOnSent = on;
    this.send({ ev: "mouth_on", on });
  }

  /** Brain content opens in the mouth at once; the channel holds no queue. */
  open(speech: Omit<Forwarded, "text" | "released" | "ended">, text: string): void {
    this.forwarded.set(speech.speechId, { ...speech, text: "", released: false, ended: false });
    this.send({
      ev: "speak",
      speech_id: speech.speechId,
      ...(speech.uttId ? { utt_id: speech.uttId } : {})
    });
    if (text) this.text(speech.speechId, text);
  }

  text(speechId: string, delta: string): void {
    const speech = this.forwarded.get(speechId);
    if (speech) speech.text += delta;
    this.send({ ev: "speak_text", speech_id: speechId, t: delta });
  }

  end(speechId: string, writtenAt?: number): void {
    const speech = this.forwarded.get(speechId);
    if (speech) {
      speech.ended = true;
      if (writtenAt !== undefined) speech.writtenAt = writtenAt;
    }
    this.send({ ev: "speak_end", speech_id: speechId });
  }

  /** The turn's record arrived for a speech already ended (a stream cut while written). */
  noteWritten(speechId: string, writtenAt: number): void {
    const speech = this.forwarded.get(speechId);
    if (speech) speech.writtenAt = writtenAt;
  }

  withdraw(speechId: string): void {
    this.send({ ev: "withdraw", speech_id: speechId });
  }

  hush(): void {
    this.send({ ev: "hush", reason: "device" });
  }

  interrupted(speechId: string): void {
    this.send({ ev: "interrupted", speech_id: speechId });
  }

  released(speechId: string): void {
    const speech = this.forwarded.get(speechId);
    if (speech) speech.released = true;
  }

  get(speechId: string): Forwarded | undefined {
    return this.forwarded.get(speechId);
  }

  /** Forwarded speeches with no `said` yet, in forwarding order. */
  unsettled(): Forwarded[] {
    return [...this.forwarded.values()];
  }

  /** The speech's `said` arrived: it leaves the link. */
  settle(speechId: string): Forwarded | undefined {
    const speech = this.forwarded.get(speechId);
    this.forwarded.delete(speechId);
    this.shown.delete(speechId);
    return speech;
  }

  /**
   * The caption delta of a `speak_words` frame: what its text adds to what the captions already
   * show. A text that does not extend it (the mouth rewrote what it says) shows nothing more.
   */
  captionDelta(speechId: string, text: string): string | null {
    const before = this.shown.get(speechId) ?? "";
    if (!text.startsWith(before) || text.length === before.length) return null;
    this.shown.set(speechId, text);
    return text.slice(before.length);
  }
}

/**
 * The spoken row of one settled speech: what the room heard. Null when nothing was said and
 * nothing was to be said (withdrawn, an empty merge, or no text).
 */
export function spokenRowOf(
  said: CereSaidFrame
): (Pick<AmbientImlogEntry, "text"> & Partial<AmbientImlogEntry>) | null {
  switch (said.state) {
    case "heard":
      return { text: said.heard_text || said.text };
    case "cut":
      if (said.heard_text) return { text: said.heard_text, truncated: true, full_text: said.text };
      // Cut while it played, the heard part unknown: "played text unknown", as on a lost link.
      return said.text.trim() ? { text: "", truncated: true, full_text: said.text } : null;
    case "failed":
      if (said.heard_text) return { text: said.heard_text, truncated: true, full_text: said.text };
      return said.text.trim() ? { text: said.text, unspoken: true } : null;
    case "dropped":
      return said.text.trim() ? { text: said.text, unspoken: true } : null;
    case "withdrawn":
    case "empty":
      return null;
  }
}

/** Day-scoped counts of the trial measures the channel owns. Numbers and ids only. */
export class MouthCounts {
  private day: string | null = null;
  private earlyLinesOnNone = 0;
  private textAfterNone = 0;
  private merges: Record<string, number> = {};
  private waited: number[] = [];
  private emptyMerges = 0;
  /** Inputs the room judge ruled `none` or `ignore` after their hand-off, this day. */
  private ruledOut = new Set<string>();

  constructor(private readonly log: (message: string, detail: Record<string, unknown>) => void) {}

  /** At the first event of a new day, log the day before and start again. */
  roll(now: number): void {
    const day = localDay(now);
    if (this.day !== null && this.day !== day) {
      this.log("mouth day counts", {
        day: this.day,
        early_lines_on_none: this.earlyLinesOnNone,
        text_after_none: this.textAfterNone,
        merges: { ...this.merges },
        empty_merges: this.emptyMerges,
        waited_ms: [...this.waited].sort((a, b) => a - b)
      });
      this.earlyLinesOnNone = 0;
      this.textAfterNone = 0;
      this.merges = {};
      this.waited = [];
      this.emptyMerges = 0;
      this.ruledOut = new Set();
    }
    this.day = day;
  }

  noteVerdict(verdict: CereVerdictFrame): void {
    if (verdict.kind !== "none" && verdict.kind !== "ignore") return;
    this.ruledOut.add(verdict.utt_id);
    if (verdict.kind === "none" && verdict.line_heard) this.earlyLinesOnNone += 1;
  }

  /** The brain wrote text for an input; counted when the judge had ruled the input out. */
  noteWritten(uttId: string | null): void {
    if (uttId && this.ruledOut.has(uttId)) this.textAfterNone += 1;
  }

  noteSaid(said: CereSaidFrame): void {
    if (!isChannelSpeech(said.speech_id)) return;
    if (said.waited_ms !== undefined) this.waited.push(said.waited_ms);
    // An empty merge said nothing: counted once, as empty, never as a merge used.
    if (said.state === "empty") this.emptyMerges += 1;
    else this.merges[said.merge] = (this.merges[said.merge] ?? 0) + 1;
  }
}

function localDay(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
