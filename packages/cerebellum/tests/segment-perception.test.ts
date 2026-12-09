// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { AsrResult, AsrWord } from "../src/asr/transcribe";
import {
  createSileroDetector,
  measureVoicedRun,
  type VoiceDetector
} from "../src/capture/voice-segmenter";
import {
  CAPTURE_RATE,
  ECHO_TEXT_SIMILARITY,
  SPEAKER_BIND_AFTER_S,
  UNKNOWN_SPEAKER_LABEL
} from "../src/perception-defaults";
import type { DiarizerStream } from "../src/diarize/stream";
import { createTrackTimeline, type DiarSegment } from "../src/diarize/timeline";
import { createTrackBinder, type TrackBinder, type UtteranceScoring } from "../src/speaker/binder";
import type { OwnerTemplate } from "../src/speaker/owner-template";
import type { VoiceLibrary } from "../src/speaker/voice-library";
import type { TrackCut } from "../src/speaker/track-cuts";
import { createMemoryRecord, type MemoryRecord } from "../src/wake/memory-record";
import {
  createSegmentPerception,
  processSegment,
  type SegmentContext,
  type SegmentPerceptionDeps,
  type SegmentTracks
} from "../src/ports/segment-perception";
import type { TranscriptRow } from "../src/wake/room-record";
import { createSessionJudge } from "../src/ports/session-judge";
import type { JudgeRequest } from "../src/understand/session/client";
import type {
  InjectedKnowledge,
  MouthState,
  PerceivedAction,
  Perception,
  PerceptionEvents,
  PerceptionSignals
} from "../src/ports";

/** Empty `spokenText` keeps the default fixture outside the echo-comparison window. */
const IDLE_MOUTH: MouthState = { busy: () => false, spokenText: () => [] };
/** Cells calling `processSegment` directly need only a correctly shaped signal set; they do not drive it. */
const IDLE_SIGNALS: PerceptionSignals = {
  mouthBusy: () => false,
  mind: () => ({ working: false })
};

it("logs ASR timing and attribution without transcript payloads", async () => {
  const d = makeDeps();
  const c = makeCtx();
  await processSegment(d.deps, () => c.ctx, SEG);
  expect(d.logs.find((entry) => entry.message === "asr timing")?.detail).toEqual({
    uttId: "u1",
    latencyMs: 7,
    audioSeconds: SEG_SECONDS,
    words: 1,
    rows: 1,
    farEnd: false
  });
  const speaker = d.logs.find((entry) => entry.message === "speaker")?.detail;
  expect(speaker).toMatchObject({ track: 0, overlapS: 3, status: "bound" });
  expect(speaker).not.toHaveProperty("text");
});

it("reports queue delay from a monotonic clock without acoustic timestamp subtraction", async () => {
  let clock = 100;
  const timer = vi.spyOn(performance, "now").mockImplementation(() => clock);
  try {
    let unblock!: () => void;
    const first = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let calls = 0;
    const d = makeDeps({
      transcribe: async () => {
        if (++calls === 1) await first;
        return heardOf([]);
      }
    });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);
    speakOneSegment(p);
    await vi.waitFor(() => expect(calls).toBe(1));
    clock = 120;
    speakOneSegment(p);
    await vi.waitFor(() => expect(c.ends).toHaveLength(2));
    clock = 170;
    unblock();
    await vi.waitFor(() =>
      expect(d.logs.filter((entry) => entry.message === "segment queue timing")).toHaveLength(2)
    );
    expect(
      d.logs.filter((entry) => entry.message === "segment queue timing")[1]?.detail
    ).toMatchObject({ waitMs: 50, queued: 1 });
  } finally {
    timer.mockRestore();
  }
});

it("admits a complete ASR segment before an idle judge builds its first request", async () => {
  const requests: JudgeRequest[] = [];
  const c = makeCtx();
  const judge = createSessionJudge({
    now: () => SEG_STARTED_AT,
    timeoutMs: 15000,
    judge: async (request) => {
      requests.push(request);
      return {
        calls: [{ id: "empty", name: "record", argumentsJson: '{"rows":[]}' }],
        content: ""
      };
    }
  });
  judge.open(c.events, IDLE_SIGNALS);
  const d = makeDeps({ judge });
  d.setHeard(
    heardOf([
      { t0: 0, t1: 1, text: "多多帮我查一下" },
      { t0: 1.5, t1: 2.5, text: "明天北京天气" }
    ])
  );
  const twoTracks = tracksOf(
    [
      { speaker: 0, start: 0, end: 1.2 },
      { speaker: 1, start: 1.4, end: 3 }
    ],
    { 0: "V1", 1: "V2" }
  );
  await processSegment(d.deps, () => c.ctx, { ...SEG, tracks: twoTracks });
  await vi.waitFor(() => expect(c.actions).toHaveLength(2));
  expect(requests).toHaveLength(1);
  expect(requests[0]?.messages.at(-1)?.content).toContain("明天北京天气");
  expect(
    requests[0]?.messages.filter((message) => message.content?.startsWith("[HISTORY]"))
  ).toEqual([]);
  expect(c.actions.map((action) => action.uttId)).toEqual(["u1.1", "u1.2"]);
});

/**
 * Use Silero's upstream operating point without creating a production default. `minRunMs` is not
 * upstream's; it is the example deployment's value, a fixture here.
 */
const UPSTREAM_OPERATING_POINT = {
  threshold: 0.5,
  negThresholdOffset: 0.15,
  minSpeechMs: 250,
  minRunMs: 192
};

/** This amplitude threshold belongs only to the scripted test detector, never production. */
const SCRIPT_VOICE_AMPLITUDE = 0.05;

/**
 * Script probabilities to isolate orchestration while keeping the real segmenter lifecycle.
 * Return a fresh detector because one instance may bind to only one segmenter.
 */
function scriptedDetector(): VoiceDetector {
  return {
    infer: async (window: Float32Array): Promise<number> => {
      let peak = 0;
      for (const v of window) {
        const a = Math.abs(v);
        if (a > peak) peak = a;
      }
      return peak >= SCRIPT_VOICE_AMPLITUDE ? 0.9 : 0;
    },
    reset: () => {},
    revision: "scripted-detector@test"
  };
}

/**
 * These cells pin orchestration: empty text never reaches identity, gaps and mute invalidate partial
 * speech, and speaker attribution follows ASR. Segmentation behavior belongs to the voice segmenter,
 * so direct `processSegment` cells do not mock it.
 */

type TestSpan = { t0: number; t1: number; text: string; local?: string };

/** Build an `AsrResult` from timed word spans for orchestration tests. */
function heardOf(rows: readonly TestSpan[]): AsrResult {
  const text = rows.map((r) => r.text).join("");
  const words: AsrWord[] = rows.map((r) => ({ word: r.text, t0: r.t0, t1: r.t1 }));
  return {
    text,
    words,
    latencyMs: 7
  };
}

/**
 * Diarizer evidence for direct `processSegment` cells: `segments` on a stream whose origin is the
 * segment's first sample, decided through the whole segment.
 */
function tracksOf(
  segments: DiarSegment[],
  voices: Record<number, string> = {},
  diarizedS = SEG_SECONDS
): SegmentTracks {
  const timeline = createTrackTimeline();
  timeline.apply({ diarizedS, ended: segments, active: [] });
  return { timeline, originSample: 0, voiceOf: (track) => voices[track] ?? null };
}

/**
 * A scripted diarizer stream for production-path cells: the chunks the scripted detector calls
 * voice are track `voiceTrack`, everything else is silence. Progress is reported per chunk.
 */
type FakeStream = DiarizerStream & {
  fed: number;
  fail(): void;
  /** Finish the handshake of a stream made with `connecting`. */
  opened(): void;
  closedBy: string | null;
};
function fakeDiarizer(voiceTrack: () => number | null, connecting = false): FakeStream {
  const timeline = createTrackTimeline();
  let origin: number | null = null;
  let fed = 0;
  let state: ReturnType<DiarizerStream["state"]> = connecting ? "connecting" : "open";
  const stream: FakeStream = {
    feed(pcm, sample) {
      if (state !== "open") return;
      origin ??= sample;
      const from = fed / CAPTURE_RATE;
      fed += pcm.length / 2;
      const to = fed / CAPTURE_RATE;
      let peak = 0;
      for (let i = 0; i + 1 < pcm.length; i += 2)
        peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
      const track = voiceTrack();
      const voiced = track !== null && peak / 32768 >= SCRIPT_VOICE_AMPLITUDE;
      timeline.apply({
        diarizedS: to,
        ended: voiced ? [{ speaker: track, start: from, end: to }] : [],
        active: []
      });
      stream.fed = fed;
    },
    close() {
      if (state !== "closed") stream.closedBy = "owner";
      state = "closed";
    },
    originSample: () => origin,
    timeline,
    state: () => state,
    fed: 0,
    fail() {
      state = "failed";
    },
    opened() {
      if (state === "connecting") state = "open";
    },
    closedBy: null
  };
  return stream;
}

function makeDeps(overrides: Partial<SegmentPerceptionDeps> = {}) {
  /** The voice each track is bound to; tests delete or change entries to script the binder. */
  const voices = new Map<number, string>([[0, "V2"]]);
  /** The track the scripted diarizer reports for voiced chunks. */
  let voiceTrack: number | null = 0;
  let connecting = false;
  const streams: FakeStream[] = [];
  const binders: { key: string; cuts: TrackCut[]; closed: boolean }[] = [];
  const submitted: Array<{ uttId: string; size: number; row: TranscriptRow }> = [];
  const logs: Array<{ message: string; detail?: Record<string, unknown> }> = [];
  let judgeEvents: import("../src/ports").PerceptionEvents | undefined;
  /** Capture live signal closures to prove assembly wiring. */
  let judgeSignals: PerceptionSignals | undefined;
  const playbacks: Array<{ speechId: string; ms: number }> = [];
  const interruptions: string[] = [];
  /** Default spans clear the identity evidence floor. */
  let heard: AsrResult = heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: "帮我查电话" }]);
  let asrError: Error | null = null;
  let n = 0;

  const deps: SegmentPerceptionDeps = {
    decode: (p) => Buffer.from(p),
    transcribe: async () => {
      if (asrError) throw asrError;
      return heard;
    },
    openDiarizer: () => {
      const stream = fakeDiarizer(() => voiceTrack, connecting);
      streams.push(stream);
      return stream;
    },
    createBinder: (key) => {
      const record = { key, cuts: [] as TrackCut[], closed: false };
      binders.push(record);
      const binder: TrackBinder = {
        add: (cuts) => void record.cuts.push(...cuts),
        voiceOf: (track) => voices.get(track) ?? null,
        score: () => null,
        verifyOwner: () => null,
        close: () => {
          record.closed = true;
        },
        idle: async () => {}
      };
      return binder;
    },
    judge: {
      open: (e, s) => {
        judgeEvents = e;
        judgeSignals = s;
      },
      noteTyped: () => {},
      noteMouthGone: () => {},
      submit: ({ rows, record }) => {
        for (const { uttId, row } of rows) {
          submitted.push({ uttId, size: record.size(), row });
          judgeEvents?.onAction({
            uttId,
            kind: "ingress",
            text: row.text,
            why: "test fixture"
          });
        }
      }
    },
    notePlayback: (speechId, ms) => playbacks.push({ speechId, ms }),
    noteInterrupted: (_speechId, heardText) => interruptions.push(heardText),
    createVoiceDetector: async () => scriptedDetector(),
    voice: UPSTREAM_OPERATING_POINT,
    maxRows: 50,
    nextUttId: () => `u${++n}`,
    now: () => 1_700_000_000_000,
    onLog: (message, detail) => logs.push({ message, detail }),
    ...overrides
  };

  return {
    deps,
    voices,
    streams,
    binders,
    setVoiceTrack: (track: number | null) => {
      voiceTrack = track;
    },
    /** New streams wait for `opened()`, like a socket still in its handshake. */
    streamsStartConnecting: () => {
      connecting = true;
    },
    /** One entry per attributed local, in order. */
    attributions: () => logs.filter((l) => l.message === "speaker").map((l) => l.detail ?? {}),
    submitted,
    playbacks,
    interruptions,
    logs,
    signals: (): PerceptionSignals | undefined => judgeSignals,
    setAsr: (t: string) => {
      heard = t.trim() ? heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: t }]) : heardOf([]);
    },
    setHeard: (next: AsrResult) => {
      heard = next;
    },
    failAsr: (e: Error | null) => {
      asrError = e;
    }
  };
}

/** Ordering assertions share one timeline; independent counters cannot prove precedence. */
function makeCtx(record?: MemoryRecord, mouth: MouthState = IDLE_MOUTH) {
  const actions: PerceivedAction[] = [];
  const transcripts: Parameters<PerceptionEvents["onTranscript"]>[0][] = [];
  const imlogs: Array<{ entries: Array<Record<string, unknown>> }> = [];
  const starts: string[] = [];
  const ends: string[] = [];
  const timeline: string[] = [];
  const events: PerceptionEvents = {
    onSpeechStart: (id: string) => {
      starts.push(id);
      timeline.push(`speech_start:${id}`);
    },
    onSpeechEnd: (id: string) => {
      ends.push(id);
      timeline.push(`speech_end:${id}`);
    },
    onTranscript: (input) => {
      transcripts.push(input);
      timeline.push(`transcript:${input.uttId}`);
    },
    onAction: (a: PerceivedAction) => {
      actions.push(a);
      timeline.push(`action:${a.uttId}`);
    },
    // Audio-log output. Enter timeline so "its position relative to action" is assertable.
    onImlog: (entries: Array<Record<string, unknown>>) => {
      imlogs.push({ entries });
      timeline.push(`imlog:${entries.length}`);
    }
  };
  const ctx: SegmentContext = {
    record: record ?? createMemoryRecord({ maxRows: 50 }),
    knowledge: {},
    events,
    mouth
  };
  return { ctx, events, actions, transcripts, imlogs, starts, ends, timeline };
}

/** Segment start intentionally differs from model completion time. */
const SEG_STARTED_AT = 1_699_999_999_000;
/**
 * The PCM is silent on purpose: `processSegment` receives already-confirmed voice and must not add
 * an amplitude veto. The default stream has one voice, track 0 bound to V2, over the whole segment.
 */
const SEG_SECONDS = 3;
const SEG = {
  uttId: "u1",
  pcm: Buffer.alloc(CAPTURE_RATE * 2 * SEG_SECONDS),
  startedAt: SEG_STARTED_AT,
  startSample: 0,
  tracks: tracksOf([{ speaker: 0, start: 0, end: SEG_SECONDS }], { 0: "V2" })
};

// Production-path cells drive `open()` through the real voice segmenter into `processSegment`.

/** 1 kHz sine at 0.366 full scale — above `SCRIPT_VOICE_AMPLITUDE`, so the scripted detector calls it voice. */
function loudPcm(ms: number): Buffer {
  const b = Buffer.alloc(Math.floor(16000 * 2 * (ms / 1000)));
  for (let i = 0; i < b.length / 2; i += 1) {
    b.writeInt16LE(Math.round(Math.sin((i / 16000) * 2 * Math.PI * 1000) * 12000), i * 2);
  }
  return b;
}

/** Feed enough voice to clear both confirmation and identity floors, then enough silence to close. */
function speakOneSegment(p: Perception, ms = 1200): void {
  for (let k = 0; k < ms / 20; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
  for (let k = 0; k < 2; k += 1) p.feedAudio(new Uint8Array(Buffer.alloc(16000 * 2)));
}

/**
 * Let asynchronous detector construction settle before feeding audio. Real sockets deliver `open`
 * and audio in separate callbacks, so same-tick input is not a production shape.
 */
async function openAndSettle(
  p: Perception,
  knowledge: InjectedKnowledge,
  events: PerceptionEvents,
  mouth: MouthState = IDLE_MOUTH
): Promise<void> {
  p.open(knowledge, events, mouth);
  await Promise.resolve();
  await Promise.resolve();
}

/** Script voice over silent PCM to prove the production path adds no amplitude veto after Silero. */
function levelBlindDetector(voiceHops: number): VoiceDetector {
  let calls = 0;
  return {
    infer: async (): Promise<number> => {
      calls += 1;
      return calls <= voiceHops ? 0.9 : 0;
    },
    reset: () => {},
    revision: "level-blind-detector@test"
  };
}

describe("an empty-text segment stops before attribution", () => {
  it("empty ASR ⇒ nothing is attributed or judged", async () => {
    const d = makeDeps();
    d.setAsr("");
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);
    expect(d.attributions()).toEqual([]);
    expect(c.actions).toHaveLength(0);
  });

  /** Whitespace-only ASR output takes the same empty branch and logs the segment drop. */
  it("whitespace-only ASR output takes the empty branch and logs the segment drop", async () => {
    const d = makeDeps();
    d.setHeard({ text: "   ", words: [], latencyMs: 40 });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);

    expect(d.attributions()).toEqual([]);
    expect(c.actions).toHaveLength(0);
    const dropped = d.logs.find((l) => l.message === "asr empty, segment dropped");
    expect(dropped?.detail).toMatchObject({ uttId: SEG.uttId });
  });
});

/**
 * The voiced-run gate: a segment whose longest voiced run is short (by its own detector, or by the
 * external one when configured) is dropped after the ear, before any row, unless the ear's text
 * holds the wake word. The ear writes text for faint, broken audio that nobody said, and that text
 * was being answered.
 */
describe("the voiced-run gate decides after the ear, before any row", () => {
  const SHORT = { sustained: false, longestMs: 160 };
  const LONG = { sustained: true, longestMs: 224 };
  const gateLine = (d: ReturnType<typeof makeDeps>) =>
    d.logs.filter((l) => l.message === "voiced-run gate").map((l) => l.detail);

  it("short run, no exception ⇒ the ear is asked, then no row, no judgment, one numbers-only line", async () => {
    let asrCalls = 0;
    const d = makeDeps({
      transcribe: async () => {
        asrCalls += 1;
        return heardOf([{ t0: 0, t1: 1, local: "S01", text: "幻听" }]);
      }
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    const seen: Buffer[] = [];
    await processSegment(d.deps, () => c.ctx, {
      ...SEG,
      voicedRun: async (pcm) => {
        seen.push(pcm);
        return SHORT;
      }
    });

    expect(seen).toEqual([SEG.pcm]);
    expect(asrCalls).toBe(1);
    expect(c.transcripts).toEqual([]);
    expect(c.ctx.record.size()).toBe(0);
    expect(d.submitted).toEqual([]);
    expect(c.actions).toEqual([]);
    expect(gateLine(d)).toEqual([
      {
        uttId: "u1",
        ms: SEG_SECONDS * 1000,
        sileroRunMs: 160,
        externalRunMs: null,
        sileroShort: true,
        externalShort: false,
        exception: null,
        dropped: true
      }
    ]);
  });

  it("long run ⇒ the segment goes on unchanged, and the decision is logged", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, voicedRun: async () => LONG });
    expect(d.submitted).toHaveLength(1);
    expect(gateLine(d)).toEqual([expect.objectContaining({ sileroShort: false, dropped: false })]);
  });

  it("wake word in the ear's text keeps a short segment", async () => {
    const d = makeDeps();
    d.setAsr("多多帮我查一下");
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, voicedRun: async () => SHORT });
    expect(d.submitted).toHaveLength(1);
    expect(gateLine(d)).toEqual([
      expect.objectContaining({ sileroShort: true, exception: "wake", dropped: false })
    ]);
  });

  it("an owner label does not keep a short segment: only the wake word does", async () => {
    const scoring: UtteranceScoring = {
      read: () => ({ state: "ready", vector: [1], generation: 1, ms: 5 }),
      settled: Promise.resolve()
    };
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, {
      ...SEG,
      tracks: {
        ...tracksOf([{ speaker: 0, start: 0, end: SEG_SECONDS }]),
        score: () => scoring,
        verifyOwner: () => "V1"
      },
      voicedRun: async () => SHORT
    });
    expect(d.submitted).toEqual([]);
    expect(gateLine(d)).toEqual([expect.objectContaining({ exception: null, dropped: true })]);
  });

  it("the external arm drops at or below its own cut, even when the own run is long", async () => {
    const at = (externalMs: number) => {
      const d = makeDeps({ speechDetector: { measure: async () => externalMs, minRunMs: 304 } });
      const c = makeCtx();
      d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
      return {
        d,
        run: processSegment(d.deps, () => c.ctx, { ...SEG, voicedRun: async () => LONG })
      };
    };
    const atCut = at(304);
    await atCut.run;
    expect(atCut.d.submitted).toEqual([]);
    expect(gateLine(atCut.d)).toEqual([
      expect.objectContaining({
        externalRunMs: 304,
        sileroShort: false,
        externalShort: true,
        dropped: true
      })
    ]);
    const above = at(320);
    await above.run;
    expect(above.d.submitted).toHaveLength(1);
    expect(gateLine(above.d)).toEqual([
      expect.objectContaining({ externalRunMs: 320, externalShort: false, dropped: false })
    ]);
  });

  it("an external detector that fails leaves the own run to decide alone, and says so", async () => {
    const d = makeDeps({
      speechDetector: {
        measure: async () => {
          throw new Error("no answer within 1 ms");
        },
        minRunMs: 304
      }
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, voicedRun: async () => LONG });
    expect(d.submitted).toHaveLength(1);
    expect(d.logs.find((l) => l.message.startsWith("speech detector failed"))?.detail).toEqual({
      uttId: "u1",
      error: "Error: no answer within 1 ms"
    });
    expect(gateLine(d)).toEqual([
      expect.objectContaining({ externalRunMs: null, externalShort: false, dropped: false })
    ]);
  });

  it("both measures start beside the ear, before it answers", async () => {
    let release!: () => void;
    const earHeld = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    const d = makeDeps({
      transcribe: async () => {
        started.push("ear");
        await earHeld;
        return heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: "帮我查电话" }]);
      },
      speechDetector: {
        measure: async (wav) => {
          started.push(`external:${wav.length}`);
          return 400;
        },
        minRunMs: 304
      }
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    const run = processSegment(d.deps, () => c.ctx, {
      ...SEG,
      voicedRun: async () => {
        started.push("silero");
        return LONG;
      }
    });
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started.sort()).toEqual(["ear", `external:${44 + SEG.pcm.length}`, "silero"].sort());
    release();
    await run;
    expect(d.submitted).toHaveLength(1);
  });

  it("an ear failure while a measure fails ends the segment quietly, with nothing unhandled", async () => {
    const d = makeDeps({
      speechDetector: {
        measure: async () => {
          throw new Error("down");
        },
        minRunMs: 304
      }
    });
    d.failAsr(new Error("ear down"));
    const c = makeCtx();
    await processSegment(d.deps, () => c.ctx, {
      ...SEG,
      voicedRun: async () => {
        throw new Error("detector broke");
      }
    });
    expect(d.logs.map((l) => l.message)).toContain("asr failed");
    expect(gateLine(d)).toEqual([]);
  });

  /**
   * The own measure runs on one detector per perception and resets it when it ends. A segment that
   * stops early must not leave its measure running into the next segment's: the late reset lands in
   * the middle of the next measure and splits its run.
   */
  describe("a segment that stops early settles its measure before the next one starts", () => {
    /** Voiced on every hop but the first after a reset, as a recurrent model warming up; async per hop. */
    function warmUpDetector(): VoiceDetector {
      let sinceReset = 0;
      return {
        infer: async () => {
          await new Promise((r) => setTimeout(r, 0));
          sinceReset += 1;
          return sinceReset === 1 ? 0 : 0.9;
        },
        reset: () => {
          sinceReset = 0;
        },
        revision: "warm-up@test"
      };
    }
    const HOP_SAMPLES = 512;
    const HOP_MS = (HOP_SAMPLES / CAPTURE_RATE) * 1000;
    const segOf = (uttId: string, hops: number) => ({
      ...SEG,
      uttId,
      pcm: Buffer.alloc(HOP_SAMPLES * 2 * hops)
    });

    for (const first of ["empty", "failed"] as const) {
      it(`first segment's ear ${first} ⇒ the second segment's run is measured whole`, async () => {
        const detector = warmUpDetector();
        // No early stop, so the measure scans every hop and reports the exact longest run.
        const voice = { ...UPSTREAM_OPERATING_POINT, minRunMs: 1e9 };
        const gate = (pcm: Buffer) =>
          measureVoicedRun(detector, pcm, voice.threshold, voice.minRunMs);
        let calls = 0;
        const d = makeDeps({
          voice,
          transcribe: async () => {
            calls += 1;
            if (calls === 1) {
              if (first === "failed") throw new Error("ear down");
              return heardOf([]);
            }
            return heardOf([{ t0: 0, t1: 1, local: "S01", text: "多多帮我查一下" }]);
          }
        });
        const c = makeCtx();
        d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
        // Serially, as the segment queue runs them.
        await processSegment(d.deps, () => c.ctx, { ...segOf("u1", 20), voicedRun: gate });
        await processSegment(d.deps, () => c.ctx, { ...segOf("u2", 40), voicedRun: gate });

        // 40 hops, the first unvoiced after the measure's own reset: 39 voiced in a row.
        expect(
          d.logs.filter((l) => l.message === "voiced-run gate").map((l) => l.detail?.sileroRunMs)
        ).toEqual([39 * HOP_MS]);
      });
    }
  });

  /**
   * Production entry point: the segmenter confirms the voice, the gate's own detector never sees a
   * run past six hops. The ear is asked, the rows never appear, and the utterance still closes.
   */
  it("★ the production path measures with a second detector and drops after the ear", async () => {
    let built = 0;
    let asrCalls = 0;
    let liveResets = 0;
    const d = makeDeps({
      createVoiceDetector: async () => {
        built += 1;
        if (built === 1) {
          const live = scriptedDetector();
          return { ...live, reset: () => void (liveResets += 1) };
        }
        // The gate's detector: voiced hops, broken by an unvoiced one every seventh call.
        let calls = 0;
        return {
          infer: async () => ((calls += 1) % 7 === 0 ? 0 : 0.9),
          reset: () => {
            calls = 0;
          },
          revision: "broken-run@test"
        };
      },
      transcribe: async () => {
        asrCalls += 1;
        return heardOf([{ t0: 0, t1: 1, local: "S01", text: "幻听" }]);
      }
    });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    speakOneSegment(p);
    speakOneSegment(p);
    await vi.waitFor(() => expect(gateLine(d)).toHaveLength(2));

    expect(built).toBe(2);
    expect(asrCalls).toBe(2);
    expect(c.transcripts).toEqual([]);
    expect(d.submitted).toEqual([]);
    expect(c.starts).toHaveLength(2);
    expect(c.ends).toEqual(c.starts);
    expect(gateLine(d).map((l) => [l?.sileroRunMs, l?.dropped])).toEqual([
      [192, true],
      [192, true]
    ]);
    // The measure resets only its own detector; the live stream's recurrence is never broken.
    expect(liveResets).toBe(0);
  });

  /** Fails closed: without the check nothing reaches the ear, and the cause is named once. */
  it("★ a check detector that fails to load sends nothing to the ear", async () => {
    let built = 0;
    let asrCalls = 0;
    const d = makeDeps({
      createVoiceDetector: async () => {
        built += 1;
        if (built === 1) return scriptedDetector();
        throw new Error("artifact gone");
      },
      transcribe: async () => {
        asrCalls += 1;
        return heardOf([{ t0: 0, t1: 1, local: "S01", text: "帮我查电话" }]);
      }
    });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    speakOneSegment(p);
    await vi.waitFor(() =>
      expect(d.logs.filter((l) => l.message === "segment failed")).toHaveLength(1)
    );
    expect(asrCalls).toBe(0);
    expect(d.submitted).toEqual([]);
    expect(c.ends).toEqual(c.starts);
    expect(
      d.logs.filter((l) => l.message.startsWith("voiced-run detector unavailable"))
    ).toHaveLength(1);
  });
});

/**
 * The device produced six verbatim echoes while browser AEC produced none, so text echo suppression
 * remains a fallback. Assert effects on judgment, identity, and timeline rather than action count.
 */
describe("the echo gate: what it heard is itself", () => {
  /** The mouth just finished this sentence, and the microphone heard it again. */
  const SPOKEN = "羽衣甘蓝的口感偏脆，微微带苦";
  const speaking = (text: string): MouthState => ({ busy: () => true, spokenText: () => [text] });

  it("verbatim echo skips judgment, V retention, and timeline", async () => {
    const d = makeDeps();
    d.setAsr(SPOKEN);
    const record = createMemoryRecord({ maxRows: 50 });
    const c = makeCtx(record, speaking(SPOKEN));
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);

    // Judgment never starts, cutting the self-dialogue path here.
    expect(d.submitted).toHaveLength(0);
    expect(c.actions).toHaveLength(0);
    // The echo never reaches identity.
    expect(d.attributions()).toEqual([]);
    // The echo never enters the understander's timeline.
    expect(record.all()).toHaveLength(0);
  });

  /** A false echo match silently swallows real human speech, so unrelated speech must pass. */
  it("the mouth is sounding but the person said something else ⇒ judged as usual", async () => {
    const d = makeDeps();
    d.setAsr("多多你别说了");
    const c = makeCtx(undefined, speaking(SPOKEN));
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);

    expect(d.submitted).toHaveLength(1);
    expect(d.attributions()).toHaveLength(1);
  });

  /** A long answer must not dilute the score of a short fragment of it. */
  it("a short fragment of a long answer is still its echo", async () => {
    const d = makeDeps();
    d.setAsr("口感偏脆，微微");
    const long = `${SPOKEN}。煮汤的时候可以先焯水去掉一部分苦味，再和豆腐、蘑菇一起炖十分钟，最后加盐调味。`;
    const c = makeCtx(undefined, speaking(long));
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);

    expect(d.submitted).toHaveLength(0);
    expect(d.logs.some((l) => l.message === "echo text dropped")).toBe(true);
  });

  /** A short command must reach judgment even when the answer happens to contain its words. */
  it("a short command the answer happens to contain is judged as usual", async () => {
    const d = makeDeps();
    d.setAsr("停下来吧");
    const long = `${SPOKEN}。觉得太苦就停下来吧，换一种做法，比如凉拌或者打成果汁。`;
    const c = makeCtx(undefined, speaking(long));
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);

    expect(d.submitted).toHaveLength(1);
  });

  /** Empty `spokenText` means no comparable playback, so identical human text must still pass. */
  it("the mouth has spoken nothing ⇒ identical text is judged as usual", async () => {
    const d = makeDeps();
    d.setAsr(SPOKEN);
    const c = makeCtx(); // IDLE_MOUTH: spokenText is always empty.
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);

    expect(d.submitted).toHaveLength(1);
    expect(d.attributions()).toHaveLength(1);
  });

  /** Log every echo drop because a false positive is otherwise indistinguishable from silence. */
  it("every drop is logged, with its length and similarity and never its text", async () => {
    const d = makeDeps();
    d.setAsr(SPOKEN);
    const c = makeCtx(undefined, speaking(SPOKEN));
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);

    const dropped = d.logs.find((l) => l.message === "echo text dropped");
    expect(dropped).toBeDefined();
    expect(dropped?.detail?.chars).toBe([...SPOKEN].length);
    expect(dropped?.detail).not.toHaveProperty("text");
    expect(JSON.stringify(dropped?.detail)).not.toContain(SPOKEN);
    expect(Number(dropped?.detail?.similarity)).toBeGreaterThanOrEqual(ECHO_TEXT_SIMILARITY);
  });

  it("text present ⇒ one attribution per local, labelled with its track's voice", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);
    expect(d.attributions()).toEqual([expect.objectContaining({ speaker: "V2", status: "bound" })]);
    expect(d.submitted[0]?.row.text).toBe("V2: 帮我查电话");
  });
});

describe("concurrency and degradation", () => {
  it("a segment without diarizer evidence is still transcribed and judged, as V?", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks: null });
    expect(c.actions).toHaveLength(1);
    expect(d.submitted[0]?.row.text).toBe(`${UNKNOWN_SPEAKER_LABEL}: 帮我查电话`);
    expect(d.attributions()).toEqual([
      expect.objectContaining({ status: "diarizer_unavailable", speaker: null })
    ]);
  });

  /** Attribution reads MOSS's rows, so it cannot start before they exist. */
  it("attribution does not start until ASR returns", async () => {
    const gate: { release?: (v: AsrResult) => void } = {};
    const d = makeDeps({
      transcribe: () => new Promise((r) => (gate.release = r))
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    const running = processSegment(d.deps, () => c.ctx, SEG);
    await new Promise((r) => setTimeout(r, 5));
    expect(d.attributions()).toEqual([]); // ASR is pending; attribution has not moved once.
    gate.release?.(heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: "门后才跑" }]));
    await running;
    expect(d.attributions()).toHaveLength(1);
    expect(c.actions).toHaveLength(1);
  });

  /** ASR failure provides no text, so it cannot reach identity or judgment. */
  it("ASR failure emits no action and retains no V evidence", async () => {
    const d = makeDeps();
    d.failAsr(new Error("asr 502"));
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);
    expect(c.actions).toHaveLength(0);
    expect(d.attributions()).toEqual([]);
  });

  /** No diarizer is **degradation, not failure** — this machine lacks identity, but still has ears. */
  it("no diarizer port ⇒ actions are still emitted", async () => {
    const d = makeDeps({ openDiarizer: undefined, createBinder: undefined });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);
    expect(c.actions).toHaveLength(1);
    expect(c.actions[0]?.uttId).toBe("u1");
  });
});

/**
 * Silero's voice decision is authoritative. The measured short-output population was quieter than
 * zero-output, so a second amplitude veto would discard real short turns before waste.
 */
describe("no second amplitude veto survives in front of the ear", () => {
  it("a silent voiced segment is transcribed, numbered, and judged like any other", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);

    // `SEG.pcm` is all zeros — the loudest possible statement that level decides nothing here.
    await processSegment(d.deps, () => c.ctx, SEG);

    expect(d.attributions()).toHaveLength(1);
    expect(d.submitted).toHaveLength(1);
    expect(c.actions).toHaveLength(1);
  });

  /**
   * Guard the production entry point too: a `processSegment` veto failed 12 cells, while the same
   * veto in `onVoicedSegment` left the suite green and could publish start/end with no transcript.
   */
  it("★ an all-zero segment survives the production entry point, not just processSegment", async () => {
    /** 3.2 s: past `minSpeechMs`. */
    const VOICE_HOPS = 100;
    const d = makeDeps({ createVoiceDetector: async () => levelBlindDetector(VOICE_HOPS) });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events);

    /** 20 ms of digital silence, the loudest possible statement that level decides nothing here. */
    const quiet = (): Uint8Array => new Uint8Array(Buffer.alloc(16000 * 2 * 0.02));
    // Past the voiced hops, then well past the 600 ms endpoint wait so the segment closes.
    for (let k = 0; k < 220; k += 1) p.feedAudio(quiet());

    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));
    expect(c.starts).toHaveLength(1);
    expect(c.ends).toEqual(c.starts);
    expect(c.transcripts).toHaveLength(1);
    // Silence carries no diarizer track, so the row is unnamed but still judged.
    expect(d.attributions()).toEqual([expect.objectContaining({ status: "no_track" })]);
    expect(c.actions).toHaveLength(1);
  });
});

describe("timeline", () => {
  it("this segment's transcript enters the timeline where judgment can see it", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);
    expect(d.submitted).toMatchObject([{ uttId: "u1", size: 1 }]);
  });

  /**
   * Use acoustic segment start for transcript time. Model completion timestamps can fabricate row
   * order whenever ASR latency differs between segments.
   */
  it("a transcript row's at is the segment start, not the model completion time", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);
    expect(d.submitted[0]?.row.at).toBe(new Date(SEG_STARTED_AT).toISOString());
    expect(d.submitted[0]?.row.at).not.toBe(new Date(d.deps.now()).toISOString());
  });

  it("emits the raw row before judgment even when judgment produces no action", async () => {
    const c: ReturnType<typeof makeCtx> = makeCtx();
    let transcriptCountAtSubmit = 0;
    const d = makeDeps({
      judge: {
        open: () => {},
        noteTyped: () => {},
        noteMouthGone: () => {},
        submit: () => {
          transcriptCountAtSubmit = c.transcripts.length;
        }
      }
    });
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);

    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks: null });

    expect(transcriptCountAtSubmit).toBe(1);
    expect(c.actions).toEqual([]);
    expect(c.transcripts).toEqual([
      {
        uttId: SEG.uttId,
        at: new Date(SEG_STARTED_AT).toISOString(),
        text: `${UNKNOWN_SPEAKER_LABEL}: 帮我查电话`,
        speaker: null,
        spkStatus: "diarizer_unavailable"
      }
    ]);
  });

  it("injected history counts inside the window", async () => {
    const d = makeDeps();
    const rec = createMemoryRecord({ maxRows: 50 });
    rec.seed([
      { at: "x", text: "历史一" },
      { at: "y", text: "历史二" }
    ]);
    const c = makeCtx(rec);
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);
    expect(d.submitted[0]?.size).toBe(3);
  });
});

describe("connection lifecycle", () => {
  /** Injected history must seed the same live record later submitted to judgment. */
  it("open seeds the injected history into the timeline", async () => {
    const d = makeDeps();
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();
    await openAndSettle(
      p,
      {
        context: [
          { at: "x", text: "历史一" },
          { at: "y", text: "历史二" }
        ]
      },
      c.events,
      IDLE_MOUTH
    );
    speakOneSegment(p);
    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));
    expect(d.submitted[0]?.size).toBe(3); // Two injected rows + the newly spoken row.

    /**
     * Also pin **one port, one clock**: row `at` now comes from `VoicedSegment.startedAt`, stamped by
     * VAD — if injected `now` cannot reach VAD, this becomes the real wall clock.
     * (Do not hard-code preroll subtraction: that is VAD's internal concern; pinning it copies
     * the VAD implementation into this test.)
     */
    const at = new Date(d.submitted[0]!.row.at).getTime();
    expect(at).toBeLessThanOrEqual(d.deps.now());
    expect(at).toBeGreaterThan(d.deps.now() - 1000);
  });

  it("audio is no longer consumed after mute", () => {
    let decoded = 0;
    const d = makeDeps({
      decode: (p) => {
        decoded += 1;
        return Buffer.from(p);
      }
    });
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();
    p.open({}, c.ctx.events, IDLE_MOUTH);
    p.setMuted(true);
    p.feedAudio(new Uint8Array([1]));
    expect(decoded).toBe(0);
    p.setMuted(false);
    p.feedAudio(new Uint8Array([1]));
    expect(decoded).toBe(1);
  });

  /**
   * A gap invalidates discontinuous partial audio rather than splicing an ASR chimera. Invalidation
   * itself must not allocate a replacement utterance id.
   */
  it("a gap invalidates the identity of a half utterance", () => {
    const ids: string[] = [];
    const d = makeDeps({ nextUttId: () => `u${ids.push("x")}` });
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();
    p.open({}, c.ctx.events, IDLE_MOUTH);
    const before = ids.length;
    p.feedGap(300);
    // Invalidation closes the current id without allocating the next one.
    expect(ids.length).toBe(before);
  });

  /** Playback receipts are judgment input, not a log line. */
  it("played receipts really are fed to the continuation window", () => {
    const d = makeDeps();
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();
    p.open({}, c.ctx.events, IDLE_MOUTH);
    p.notePlayed("s41", 1200);
    expect(d.playbacks).toEqual([{ speechId: "s41", ms: 1200 }]);
  });

  it("forwards the heard prefix of interrupted speech", () => {
    const d = makeDeps();
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();
    p.open({}, c.ctx.events, IDLE_MOUTH);

    p.noteInterrupted("s1", "heard prefix");

    expect(d.interruptions).toEqual(["heard prefix"]);
  });
});

/**
 * Use the real segmenter because a matching fake once left 14 cells green while the wire was invalid.
 * Only detector probabilities are scripted.
 */
describe("segmenter wiring uses the real module", () => {
  /** A non-empty RIFF/WAVE buffer proves the real `onSegment → processSegment` wire reached ASR. */
  it("real voice ⇒ speech_start fires, and the segment reaches ASR as a valid wav", async () => {
    const seen: Buffer[] = [];
    const d = makeDeps({
      transcribe: async (wav) => {
        seen.push(wav);
        return heardOf([]); // Reaching transcription is enough; content does not matter.
      }
    });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    // The input must exceed `minSpeechMs`; shorter input exercises rejection instead of ASR.
    speakOneSegment(p);
    await vi.waitFor(() => expect(seen).toHaveLength(1));

    expect(c.starts.length).toBeGreaterThan(0);
    const wav = seen[0]!;
    expect(Buffer.isBuffer(wav)).toBe(true);
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    // There must be real samples after the 44-byte header — an empty segment can still make a
    // RIFF header, which does not count as "the path ran".
    expect(wav.length).toBeGreaterThan(44);
  });
});

/**
 * Invalidation must never emit partial audio. It closes the announced utterance exactly once under
 * the same id so the next voiced run cannot coexist with a stranded predecessor.
 */
describe("invalidating a partial utterance (production path)", () => {
  async function boot() {
    const d = makeDeps();
    const starts: string[] = [];
    const ends: string[] = [];
    const transcripts: string[] = [];
    const actions: string[] = [];
    const p = createSegmentPerception({ ...d.deps, decode: (b) => Buffer.from(b) });
    await openAndSettle(
      p,
      {},
      {
        onSpeechStart: (id) => starts.push(id),
        onSpeechEnd: (id) => ends.push(id),
        onTranscript: (input) => transcripts.push(input.uttId),
        onAction: (a) => actions.push(a.uttId),
        onImlog: () => {}
      },
      IDLE_MOUTH
    );
    // Past `minSpeechMs` and no trailing silence: a confirmed candidate, still open.
    for (let k = 0; k < 30; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
    await vi.waitFor(() => expect(starts.length).toBeGreaterThan(0));
    return { p, d, starts, ends, transcripts, actions };
  }

  it("mute cuts a half utterance ⇒ no judgment, and identity does not split", async () => {
    const h = await boot();
    h.p.setMuted(true);
    await vi.waitFor(() => expect(h.ends).toEqual([h.starts[0]]));
    expect(h.transcripts).toEqual([]);
    expect(h.actions).toEqual([]);
    // The evidence is broken, not classified: this is never a `voice absent` observation.
    expect(h.d.logs.map((l) => l.message)).not.toContain("voice absent");
    expect(
      h.d.logs.find((l) => l.message === "voice invalidated, partial utterance discarded")?.detail
    ).toMatchObject({ reason: "muted", uttId: h.starts[0] });
  });

  it("a gap cuts a half utterance ⇒ no judgment, and identity does not split", async () => {
    const h = await boot();
    h.p.feedGap(20);
    await vi.waitFor(() => expect(h.ends).toEqual([h.starts[0]]));
    expect(h.transcripts).toEqual([]);
    expect(h.actions).toEqual([]);
    expect(
      h.d.logs.find((l) => l.message === "voice invalidated, partial utterance discarded")?.detail
    ).toMatchObject({ reason: "uplink_gap" });
  });

  /**
   * Rejection, empty ASR, and invalidation need distinct telemetry because they point respectively to
   * detector, ear, and transport or mute failures.
   */
  it("★ rejection, empty ASR, and invalidation are three distinct outcomes", async () => {
    const d = makeDeps();
    d.setAsr(""); // Voice confirmed, ear returns nothing.
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    // ① A candidate too short to confirm: rejected before the ear is called at all.
    for (let k = 0; k < 5; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
    for (let k = 0; k < 2; k += 1) p.feedAudio(new Uint8Array(Buffer.alloc(16000 * 2)));
    await vi.waitFor(() => expect(d.logs.some((l) => l.message === "voice absent")).toBe(true));

    // ② A confirmed voiced segment whose transcription comes back empty.
    speakOneSegment(p);
    await vi.waitFor(() =>
      expect(d.logs.some((l) => l.message === "asr empty, segment dropped")).toBe(true)
    );

    // ③ A confirmed candidate whose evidence is then broken.
    for (let k = 0; k < 30; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
    await vi.waitFor(() => expect(c.starts.length).toBe(2));
    p.resetStream();
    await vi.waitFor(() =>
      expect(
        d.logs.some((l) => l.message === "voice invalidated, partial utterance discarded")
      ).toBe(true)
    );

    // Each outcome left exactly one line, under its own message. A single counter over "nothing
    // came of this segment" would read 3 and say nothing about which defect to chase.
    const counts = (m: string): number => d.logs.filter((l) => l.message === m).length;
    expect(counts("voice absent")).toBe(1);
    expect(counts("asr empty, segment dropped")).toBe(1);
    expect(counts("voice invalidated, partial utterance discarded")).toBe(1);
    // The rejected candidate never reached the ear: only the voiced segment was transcribed.
    expect(d.logs.filter((l) => l.message === "asr empty, segment dropped")).toHaveLength(1);
  });

  /**
   * Outcomes spend different work: rejected candidates never reach the ear, empty ASR never reaches
   * identity, and text survives whether identity is known. This prevents the 74.6% no-text ear cost
   * and empty-text identity vectors from returning. Run all four on one detector to catch leakage.
   */
  it("★ the four segment outcomes spend different work and stay distinguishable", async () => {
    let transcribeCalls = 0;
    let heard: AsrResult = heardOf([]);
    const d = makeDeps({
      transcribe: async () => {
        transcribeCalls += 1;
        return heard;
      }
    });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    // ── Row 1: candidate rejected. Under `minSpeechMs`, so it never becomes voice. ──
    for (let k = 0; k < 5; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
    for (let k = 0; k < 2; k += 1) p.feedAudio(new Uint8Array(Buffer.alloc(16000 * 2)));
    await vi.waitFor(() => expect(d.logs.some((l) => l.message === "voice absent")).toBe(true));
    expect(transcribeCalls).toBe(0); // not called
    expect(d.attributions()).toEqual([]); // not attributed
    expect(c.transcripts).toHaveLength(0); // no row
    expect(c.starts).toHaveLength(0); // and no utterance was ever announced

    // ── Row 2: voice confirmed, the ear returns no usable row. ──
    heard = heardOf([]);
    speakOneSegment(p);
    await vi.waitFor(() => expect(transcribeCalls).toBe(1)); // called
    await vi.waitFor(() =>
      expect(d.logs.some((l) => l.message === "asr empty, segment dropped")).toBe(true)
    );
    expect(d.attributions()).toEqual([]); // still not attributed: no row to attribute
    expect(c.transcripts).toHaveLength(0); // no row

    // ── Row 3: text exists, its track is not bound to a voice yet. ──
    d.voices.delete(0);
    heard = heardOf([{ t0: 0, t1: 0.6, local: "S01", text: "开一下门" }]);
    speakOneSegment(p);
    await vi.waitFor(() => expect(c.transcripts).toHaveLength(1));
    expect(transcribeCalls).toBe(2); // called
    expect(c.transcripts[0]?.speaker).toBeNull(); // speaker: null
    expect(c.transcripts[0]?.text).toBe(`${UNKNOWN_SPEAKER_LABEL}: 开一下门`); // row retained
    expect(c.transcripts[0]?.spkStatus).toBe("unbound");

    // ── Row 4: text exists and the track is bound. ──
    d.voices.set(0, "V2");
    heard = heardOf([{ t0: 0, t1: 1, local: "S01", text: "帮我查电话" }]);
    speakOneSegment(p);
    await vi.waitFor(() => expect(c.transcripts).toHaveLength(2));
    expect(transcribeCalls).toBe(3); // called
    expect(d.attributions()).toHaveLength(2);
    expect(c.transcripts[1]?.speaker).toBe("V2");
    expect(c.transcripts[1]?.text).toBe("V2: 帮我查电话");

    // Separate counters preserve whether to inspect the detector or the ear.
    expect(d.logs.filter((l) => l.message === "voice absent")).toHaveLength(1);
    expect(d.logs.filter((l) => l.message === "asr empty, segment dropped")).toHaveLength(1);
  });

  /** Empty output after confirmed voice is an ear result, never a detector rejection. */
  it("★ a voiced segment with empty MOSS output is `asr empty`, never `voice_absent`", async () => {
    const d = makeDeps();
    d.setAsr("");
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    speakOneSegment(p);
    await vi.waitFor(() =>
      expect(d.logs.some((l) => l.message === "asr empty, segment dropped")).toBe(true)
    );

    expect(d.logs.map((l) => l.message)).not.toContain("voice absent");
    // The voice decision stands: `speech_start` and `speech_end` both fired for this utterance.
    expect(c.ends).toEqual([c.starts[0]]);
    expect(d.attributions()).toEqual([]);
  });
});

/** Call-site contracts require the production `open() → segmenter → processSegment` path. */
describe("segment processing order and failure isolation (production path)", () => {
  /** Serialize by speech order so ASR completion order cannot reorder timeline rows or actions. */
  it("whoever spoke first gets its action first, even when its ASR returns later", async () => {
    const gate: { release?: () => void } = {};
    let call = 0;
    const d = makeDeps({
      transcribe: async () => {
        call += 1;
        if (call === 1) {
          await new Promise<void>((r) => (gate.release = r));
          return heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: "先说的" }]);
        }
        return heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: "后说的" }]);
      }
    });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    speakOneSegment(p);
    await vi.waitFor(() => expect(gate.release).toBeTypeOf("function"));
    speakOneSegment(p);
    await vi.waitFor(() => expect(c.ends).toHaveLength(2));

    gate.release!();
    await vi.waitFor(() => expect(c.actions).toHaveLength(2));
    expect(d.submitted.map(({ row }) => row.text)).toEqual(["V2: 先说的", "V2: 后说的"]);
    expect(c.actions.map((a) => a.uttId)).toEqual([c.starts[0], c.starts[1]]);
  });

  /** Catch each serialized item independently so one failure cannot poison later segments. */
  it("a throwing judge port is logged, and the next segment is still processed", async () => {
    let boom = true;
    const d = makeDeps({
      judge: {
        open: () => {},
        noteTyped: () => {},
        noteMouthGone: () => {},
        submit: () => {
          if (boom) {
            boom = false;
            throw new Error("judge 炸了");
          }
        }
      }
    });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    speakOneSegment(p);
    await vi.waitFor(() =>
      expect(d.logs.find((l) => l.message === "segment failed")?.detail?.error).toBe(
        "Error: judge 炸了"
      )
    );

    speakOneSegment(p);
    await vi.waitFor(() => expect(c.ends).toHaveLength(2));
    // The second segment was attributed too, so the queue recovered.
    await vi.waitFor(() => expect(d.attributions()).toHaveLength(2));
  });
});

/**
 * Judgment is a callback-driven port: submission may return before zero or many later actions, so a
 * one-input/one-output function cannot express its lifecycle.
 */
describe("judge is a port, not a function", () => {
  it("submission returns immediately — the decision is not awaited", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);
    expect(d.submitted).toHaveLength(1);
  });

  /** Late settlements can still emerge together, which the former one-in/one-out signature could not express. */
  it("can emit several settlements long after submission", async () => {
    let events: import("../src/ports").PerceptionEvents | undefined;
    const held: Array<{ uttId: string; text: string }> = [];
    const d = makeDeps({
      judge: {
        open: (e) => {
          events = e;
        },
        noteTyped: () => {},
        noteMouthGone: () => {},
        submit: ({ rows }) =>
          held.push(...rows.map(({ uttId, row }) => ({ uttId, text: row.text })))
      }
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);
    await processSegment(d.deps, () => c.ctx, SEG);
    expect(c.actions).toHaveLength(0);

    events?.onAction({
      uttId: held[0]!.uttId,
      kind: "ingress",
      text: held[0]!.text,
      why: "test fixture"
    });
    events?.onAction({
      uttId: held[1]!.uttId,
      kind: "ack",
      speechText: "我看看"
    });
    expect(c.actions).toHaveLength(2);
  });
});

/** Use real `open()` so the cell covers production judgment wiring instead of calling the port directly. */
describe("open() really connects the judge port, rather than the test connecting it", () => {
  it("createSegmentPerception.open opens the judge", () => {
    let opened = 0;
    const d = makeDeps({
      judge: {
        open: () => {
          opened += 1;
        },
        submit: () => {},
        noteTyped: () => {},
        noteMouthGone: () => {}
      }
    });
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();
    p.open({}, c.ctx.events, IDLE_MOUTH);
    expect(opened).toBe(1);
  });

  /** Reconnect means a new epoch — the output must switch to this epoch's event sink. */
  it("a second open ⇒ the judge port is connected again", () => {
    let opened = 0;
    const d = makeDeps({
      judge: {
        open: () => {
          opened += 1;
        },
        submit: () => {},
        noteTyped: () => {},
        noteMouthGone: () => {}
      }
    });
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();
    p.open({}, c.ctx.events, IDLE_MOUTH);
    p.open({}, c.ctx.events, IDLE_MOUTH);
    expect(opened).toBe(2);
  });

  /**
   * A live re-open swaps the event sink without rebuilding the stateful detector. Rebuilding can
   * throw on a second bind and discard an in-flight candidate, so count detector construction.
   */
  it("★ a second open() reuses the detectors rather than building more", async () => {
    let built = 0;
    const d = makeDeps({
      createVoiceDetector: async () => {
        built += 1;
        return scriptedDetector();
      }
    });
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();

    await openAndSettle(p, {}, c.events, IDLE_MOUTH);
    p.open({}, c.events, IDLE_MOUTH);
    // Speak, so the segmenter is proven alive after the second open rather than merely uncounted.
    speakOneSegment(p);
    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));

    // One for the segmenter, one for the voiced-run check, both built by the first open.
    expect(built).toBe(2);
  });

  /**
   * Because the segmenter survives a live re-open, its announced candidate must retain the same id
   * through close. A genuine reconnect creates a new `Perception` instead.
   */
  it("★ an utterance announced before a live re-open still closes under its own id", async () => {
    const d = makeDeps();
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    // Mid-utterance: past `minSpeechMs`, no trailing silence yet.
    for (let k = 0; k < 30; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
    await vi.waitFor(() => expect(c.starts).toHaveLength(1));

    // The seat changes hands while the person is still talking.
    p.open({}, c.events, IDLE_MOUTH);
    for (let k = 0; k < 30; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
    for (let k = 0; k < 2; k += 1) p.feedAudio(new Uint8Array(Buffer.alloc(16000 * 2)));

    await vi.waitFor(() => expect(c.ends).toHaveLength(1));
    expect(c.ends).toEqual([c.starts[0]]);
    expect(c.starts).toHaveLength(1);
  });

  /**
   * `speech_start` uses the buffered acoustic onset, not detector confirmation, which lagged by
   * 424 ms at the production operating point. The transcript row must use that same timestamp.
   */
  it("★ speech_start and BOTH kinds of speech_end report the segment's own clock, not the port's", async () => {
    /** The true duration of the audio handed to the ear — the span the two frames must bracket. */
    let heardSeconds = 0;
    const d = makeDeps({
      transcribe: async (_wav, audioSeconds) => {
        heardSeconds = audioSeconds;
        return heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: "帮我查电话" }]);
      }
    });
    const announced: Array<{ id: string; at: number }> = [];
    const closed: Array<{ id: string; at: number }> = [];
    const events: PerceptionEvents = {
      onSpeechStart: (id, at) => announced.push({ id, at }),
      onSpeechEnd: (id, at) => closed.push({ id, at }),
      onTranscript: () => {},
      onAction: () => {},
      onImlog: () => {}
    };
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, events);

    speakOneSegment(p);
    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));

    expect(announced).toHaveLength(1);
    expect(closed).toHaveLength(1);
    /**
     * `deps.now()` is frozen, so a clock read lands **exactly** on it. That is what makes these two
     * assertions the discriminating ones — an implementation reading the clock cannot miss it.
     */
    expect(announced[0]?.at).not.toBe(d.deps.now());
    expect(closed[0]?.at).not.toBe(d.deps.now());
    expect(announced[0]?.at).toBeLessThan(d.deps.now());
    // One utterance, one start time: `TranscriptRow.at` is stamped from the same `startedAt`.
    expect(Date.parse(d.submitted[0]!.row.at)).toBe(announced[0]?.at);
    /**
     * End minus start equals carried audio duration. Comparing end to a frozen wall clock would encode
     * the harness: feeding audio advances sample time without advancing `now()`.
     */
    expect(closed[0]!.at - announced[0]!.at).toBe(Math.round(heardSeconds * 1000));

    /** Invalidated and normal closes must share the acoustic time axis. */
    for (let k = 0; k < 30; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
    await vi.waitFor(() => expect(announced).toHaveLength(2));
    p.setMuted(true);
    await vi.waitFor(() => expect(closed).toHaveLength(2));

    expect(closed[1]?.at).not.toBe(d.deps.now());
    // A pending partial hop keeps the classified audio end strictly before the frozen clock.
    expect(closed[1]!.at).toBeLessThan(d.deps.now());
    expect(closed[1]!.at).toBeGreaterThanOrEqual(announced[1]!.at);
  });

  /**
   * A live re-open during ASR must route the completed transcript, record row, and action to the new
   * sink. Distinct event objects are required to make the sink swap observable.
   */
  it("★ a segment sealed before a live re-open reports into the new epoch, not the retired one", async () => {
    const gate: { release?: () => void } = {};
    const d = makeDeps({
      transcribe: async () => {
        await new Promise<void>((r) => (gate.release = r));
        return heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: "帮我查电话" }]);
      }
    });
    const before = makeCtx();
    const after = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, before.events);

    speakOneSegment(p);
    await vi.waitFor(() => expect(gate.release).toBeTypeOf("function"));
    await vi.waitFor(() => expect(before.ends).toHaveLength(1));
    expect(before.transcripts).toHaveLength(0);

    // The seat changes hands while that segment's ASR is still out. The seed is what the channel
    // knew at handover — it cannot contain the row still in flight.
    const seed = [
      { at: "2026-08-26T00:00:00.000Z", text: "V1: 早", speaker: "V1", spk_status: "assigned" },
      { at: "2026-08-26T00:00:01.000Z", text: "V1: 在", speaker: "V1", spk_status: "assigned" }
    ];
    p.open({ context: seed }, after.events, IDLE_MOUTH);

    gate.release!();
    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));

    // The text leaves through the sink that is actually on the wire.
    expect(after.transcripts.map((t) => t.text)).toEqual(["V2: 帮我查电话"]);
    expect(before.transcripts).toHaveLength(0);
    // And into the live record: the seed plus this row. On the orphaned record the size is 1.
    expect(d.submitted[0]?.size).toBe(seed.length + 1);
    // The action follows the transcript instead of arriving without one.
    expect(after.actions).toHaveLength(1);
    expect(before.actions).toHaveLength(0);
  });
});

/**
 * `voicedMs` and `queued` must reach the trace so a stalled ear is distinguishable from a quiet
 * room. Assert field presence and movement, not magnitude; neither value controls behavior.
 */
describe("voice trace reports what passed and what is still waiting", () => {
  it("★ emits voicedMs and queued, and queued follows the ear", async () => {
    /** The trace samples at most once a second, so the clock must move for a second line to exist. */
    let clock = 1_700_000_000_000;
    const gate: { release?: () => void } = {};
    const d = makeDeps({
      now: () => clock,
      transcribe: async () => {
        await new Promise<void>((r) => (gate.release = r));
        return heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: "帮我查电话" }]);
      }
    });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events);

    // Seal a segment and leave the ear unanswered: the chain is holding it, with its PCM.
    speakOneSegment(p);
    await vi.waitFor(() => expect(gate.release).toBeTypeOf("function"));

    clock += 2000;
    p.feedAudio(new Uint8Array(Buffer.alloc(16000 * 2 * 0.02)));
    const stalled = d.logs.filter((l) => l.message === "voice trace").at(-1);

    // Both fields present — the regression this cell exists for is one of them silently vanishing.
    expect(stalled?.detail).toHaveProperty("voicedMs");
    expect(stalled?.detail).toHaveProperty("queued");
    // A stalled pipeline is visible as a stalled pipeline, not as a quiet room.
    expect(stalled?.detail?.queued).toBe(1);
    // `voicedMs` counts only emitted segments, so it is non-zero exactly because one was sealed.
    expect(stalled?.detail?.voicedMs).toBeGreaterThan(0);

    gate.release!();
    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));

    clock += 2000;
    p.feedAudio(new Uint8Array(Buffer.alloc(16000 * 2 * 0.02)));
    const drained = d.logs.filter((l) => l.message === "voice trace").at(-1);
    // It is a depth, not a running total: it comes back down when the ear answers.
    expect(drained?.detail?.queued).toBe(0);
  });
});

/**
 * Before detector construction resolves, audio and controls are deliberately dropped. The safety
 * contract is no stranded utterance, burned id, or poisoned queue, followed by normal operation.
 * The test does not pin a loss count.
 */
describe("the detector-load window drops audio without stranding anything", () => {
  it("★ audio and control frames before the detector exists cost nothing but themselves", async () => {
    const releasers: Array<() => void> = [];
    const releaseDetector = (): void => releasers.forEach((r) => r());
    const d = makeDeps({
      createVoiceDetector: async () => {
        await new Promise<void>((r) => {
          releasers.push(r);
        });
        return scriptedDetector();
      }
    });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);

    // Deliberately NOT `openAndSettle` — this cell is the one that lives inside the window.
    p.open({}, c.events, IDLE_MOUTH);
    expect(releasers).toHaveLength(2);

    // A whole utterance plus every control-frame shape arrives before the detector.
    speakOneSegment(p);
    p.setMuted(true);
    p.feedGap(20);
    p.resetStream();
    p.setMuted(false);
    speakOneSegment(p);
    await Promise.resolve();

    // Nothing was announced, so nothing can be left open.
    expect(c.starts).toEqual([]);
    expect(c.ends).toEqual([]);
    expect(d.submitted).toEqual([]);

    releaseDetector();
    await Promise.resolve();
    await Promise.resolve();

    // The window's audio is not replayed once the detector arrives.
    expect(c.starts).toEqual([]);

    // And the very next utterance is handled normally — the port is not wedged.
    speakOneSegment(p);
    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));
    expect(c.starts).toHaveLength(1);
    expect(c.ends).toEqual(c.starts);
    /**
     * `nextUttId` counts from `u1`, so this also proves no id was burned in the window: an
     * allocation there would push the surviving utterance to `u2` or later.
     */
    expect(c.starts[0]).toBe("u1");
    // The queue is alive, not poisoned by anything that happened in the window.
    expect(d.logs.map((l) => l.message)).not.toContain("segment failed");
  });
});

/** Live-state signals must remain closures; snapshots would leave `mouthBusy` stale after changes. */
describe("live-state signals: mouthBusy really reaches the judge port", () => {
  it("mouthBusy forwards the mouth the session supplied, read live rather than snapshotted", () => {
    const d = makeDeps();
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();
    let busy = false;
    p.open({}, c.ctx.events, { busy: () => busy, spokenText: () => [] });

    const signals = d.signals();
    expect(signals?.mouthBusy()).toBe(false);
    // Mutate after `open` so a boolean snapshot remains false and fails this assertion.
    busy = true;
    expect(signals?.mouthBusy()).toBe(true);
  });
});

/** `resetStream` resets decoding, invalidates partial speech, and leaves the next utterance usable. */
describe("resetStream, the behavioural half of a stream_reset", () => {
  it("stream reset replaces the decoder and drops the open segment before ASR or V retention", async () => {
    let resets = 0;
    const d = makeDeps({
      resetDecode: () => {
        resets += 1;
      }
    });
    const p = createSegmentPerception(d.deps);
    const c = makeCtx();
    p.open({}, c.events, IDLE_MOUTH);

    // A segment is mid-air: loud frames, no trailing silence.
    for (let k = 0; k < 15; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));

    p.resetStream();
    expect(resets).toBe(1);

    // The half segment is invalidated as `stream_reset`: no judgment or identity work.
    await new Promise((r) => setTimeout(r, 10));
    expect(d.submitted).toHaveLength(0);
    expect(d.attributions()).toEqual([]);

    // The new tenure still hears: a full utterance flows end to end.
    speakOneSegment(p);
    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));
  });
});

/**
 * Playback must never become anyone's voiceprint: the cutter drops every frame the mouth was
 * audible in, so a segment heard over playback is still attributed but feeds the binder nothing.
 */
describe("playback-overlap audio never reaches the binder", () => {
  it("a far-end segment is attributed as usual and logs its provenance", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);

    await processSegment(d.deps, () => c.ctx, { ...SEG, farEnd: true });

    expect(d.submitted[0]?.row.speaker).toBe("V2");
    expect(c.actions).toHaveLength(1);
    expect(d.attributions()).toEqual([expect.objectContaining({ farEnd: true })]);
  });

  it("near-end voice on the production path reaches the binder as one single-track cut", async () => {
    const d = makeDeps();
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    speakOneSegment(p);

    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));
    expect(d.binders).toHaveLength(1);
    expect(d.binders[0]?.cuts.map((cut) => [cut.track, cut.endS - cut.startS])).toEqual([
      [0, expect.closeTo(1.2, 5)]
    ]);
    expect(d.binders[0]?.cuts[0]?.pcm.length).toBe(1.2 * CAPTURE_RATE * 2);
  });

  /** `farEnd` must cross from the mouth into the cutter, not stop at the segment. */
  it("★ real segmenter + a sounding mouth ⇒ the row is attributed, the binder gets nothing", async () => {
    const BUSY_MOUTH: MouthState = { busy: () => true, spokenText: () => [] };
    const d = makeDeps();
    const c = makeCtx(undefined, BUSY_MOUTH);
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, BUSY_MOUTH);

    speakOneSegment(p);

    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));
    expect(d.submitted[0]?.row.speaker).toBe("V2");
    expect(d.binders[0]?.cuts).toEqual([]);
  });

  /**
   * Echo arrived 0.6–2.0 s after `speak_done` with `busy()` already false. Holding `spokenText()`
   * extends far-end provenance over that tail without adding a second timer.
   */
  it("echo tail after the watermark: busy=false + spokenText held ⇒ still kept from the binder", async () => {
    const TAIL_MOUTH: MouthState = { busy: () => false, spokenText: () => ["刚念完的那句话"] };
    const d = makeDeps();
    const c = makeCtx(undefined, TAIL_MOUTH);
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, TAIL_MOUTH);

    speakOneSegment(p);

    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));
    expect(d.binders[0]?.cuts).toEqual([]);
  });

  /**
   * The mouth measures its echo tail from the last time its text was read while audible, so the
   * uplink path reads the text on every chunk, including chunks heard while playback is audible.
   */
  it("reads the spoken text on every uplink chunk, also while the mouth is busy", async () => {
    let reads = 0;
    const COUNTING_MOUTH: MouthState = {
      busy: () => true,
      spokenText: () => {
        reads += 1;
        return [];
      }
    };
    const d = makeDeps();
    const c = makeCtx(undefined, COUNTING_MOUTH);
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, COUNTING_MOUTH);
    const before = reads;
    for (let k = 0; k < 5; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
    expect(reads - before).toBe(5);
  });

  /** Playback provenance withholds voiceprint audio, never the voice itself. */
  it("★ far-end playback does not suppress a real overlapping voice", async () => {
    const BUSY_MOUTH: MouthState = { busy: () => true, spokenText: () => ["我正在念别的东西"] };
    const d = makeDeps();
    d.setAsr("多多你别说了");
    const c = makeCtx(undefined, BUSY_MOUTH);
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, BUSY_MOUTH);

    speakOneSegment(p);

    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));
    expect(d.submitted[0]?.row.text).toContain("多多你别说了");
    expect(c.actions).toHaveLength(1);
  });
});

/**
 * Attribution: ASR words map directly onto the streaming diarizer's tracks, and each distinct
 * track is labelled with the voice it is bound to.
 */
describe("one segment with multiple voices: direct word-to-track attribution", () => {
  const TWO_SPEAKERS: TestSpan[] = [
    { t0: 0, t1: 1.4, text: "他叫多多，他跟多多一个名。" },
    { t0: 1.6, t1: 3, text: "多多，我想知道兔子是长怎么样的。" }
  ];
  const TWO_TRACKS = tracksOf(
    [
      { speaker: 0, start: 0, end: 1.5 },
      { speaker: 1, start: 1.5, end: 3 }
    ],
    { 0: "V1", 1: "V3" }
  );

  /** Each voice needs its own row because joining under the first speaker misattributes later text. */
  it("★ two voices in one segment ⇒ two rows, own speaker each, texts never mixed", async () => {
    const d = makeDeps({ transcribe: async () => heardOf(TWO_SPEAKERS) });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks: TWO_TRACKS });

    expect(d.submitted).toHaveLength(2);
    expect(d.submitted.map((s) => s.row.speaker)).toEqual(["V1", "V3"]);
    expect(d.submitted.map((s) => s.row.text)).toEqual([
      "V1: 他叫多多，他跟多多一个名。",
      "V3: 多多，我想知道兔子是长怎么样的。"
    ]);
    expect(d.submitted.every((s) => s.row.spk_status === "bound")).toBe(true);
    // Rows split from one span share its start time; order is carried by seq, never by `at`.
    expect(new Set(d.submitted.map((s) => s.row.at)).size).toBe(1);
    // Sub-row ids keep the parent resolvable — `speech_start` already sent it to the channel.
    expect(d.submitted.map((s) => s.uttId)).toEqual([`${SEG.uttId}.1`, `${SEG.uttId}.2`]);
    expect(c.transcripts.map((r) => [r.uttId, r.speaker, r.spkStatus])).toEqual([
      [`${SEG.uttId}.1`, "V1", "bound"],
      [`${SEG.uttId}.2`, "V3", "bound"]
    ]);
  });

  /** The single-row majority path keeps its bare parent id; suffixes exist only for actual splits. */
  it("★ single-row segment: the id takes no suffix", async () => {
    const rows: TestSpan[] = [{ t0: 0, t1: 2, text: "你帮我看一下这个" }];
    const d = makeDeps({ transcribe: async () => heardOf(rows) });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks: TWO_TRACKS });

    expect(d.submitted).toHaveLength(1);
    expect(d.submitted[0]?.uttId).toBe(SEG.uttId);
    expect(d.submitted[0]?.row.text).toBe("V1: 你帮我看一下这个");
    expect(d.submitted[0]?.row.spk_status).toBe("bound");
  });

  /** Consecutive words on the same diarizer track coalesce into one clean row with punctuation intact. */
  it("★ one speaker across multiple words ⇒ one merged row with original punctuation", async () => {
    const d = makeDeps({
      transcribe: async () => ({
        text: "你要不要，你先看，先刷牙。",
        words: [
          { word: "你要不要", t0: 0, t1: 1.0 },
          { word: "你先看", t0: 1.2, t1: 2.1 },
          { word: "先刷牙", t0: 2.3, t1: 3.0 }
        ],
        latencyMs: 7
      })
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);

    expect(d.submitted.map((s) => s.row.text)).toEqual(["V2: 你要不要，你先看，先刷牙。"]);
    expect(d.attributions()).toHaveLength(1);
  });

  /** A word landing in a brief diarizer silence gap falls back to the nearest track within ±300 ms. */
  it("★ word in a brief diarizer gap attributes to the nearest track within ±300 ms", async () => {
    const tracks = tracksOf(
      [
        { speaker: 0, start: 0, end: 1.0 },
        { speaker: 0, start: 1.4, end: 3.0 }
      ],
      { 0: "V1" }
    );
    const d = makeDeps({
      transcribe: async () =>
        heardOf([
          { t0: 0.2, t1: 0.9, text: "你把" },
          { t0: 1.15, t1: 1.25, text: "那个" },
          { t0: 1.6, t1: 2.4, text: "拿来" }
        ])
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks });

    expect(d.submitted.map((s) => s.row.text)).toEqual(["V1: 你把那个拿来"]);
  });

  it("words far outside any active diarizer track stay V? (no_track) without contaminating track 0", async () => {
    const rows: TestSpan[] = [
      { t0: 0, t1: 1.2, text: "你把那个" },
      { t0: 2.2, t1: 2.8, text: "我来我来" }
    ];
    const tracks = tracksOf([{ speaker: 0, start: 0, end: 1.3 }], { 0: "V1" });
    const d = makeDeps({ transcribe: async () => heardOf(rows) });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks });

    expect(d.submitted.map((s) => s.row.text)).toEqual([
      "V1: 你把那个",
      `${UNKNOWN_SPEAKER_LABEL}: 我来我来`
    ]);
    expect(d.attributions().map((a) => [a.track, a.status])).toEqual([
      [0, "bound"],
      [null, "no_track"]
    ]);
  });

  /** A track the binder has not heard enough of yet labels its rows V?, and says why. */
  it("a track not bound yet ⇒ V? with status unbound", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, {
      ...SEG,
      tracks: tracksOf([{ speaker: 0, start: 0, end: SEG_SECONDS }])
    });

    expect(d.submitted[0]?.row.text).toBe(`${UNKNOWN_SPEAKER_LABEL}: 帮我查电话`);
    expect(d.attributions()).toEqual([
      expect.objectContaining({ track: 0, status: "unbound", speaker: null })
    ]);
  });

  /** The segment's rows are placed on the stream by its first sample, not by its own t = 0. */
  it("★ rows are read at the segment's offset on the stream", async () => {
    // The stream started 10 s before this segment; track 1 speaks at stream 10–13 s.
    const timeline = createTrackTimeline();
    timeline.apply({
      diarizedS: 13,
      ended: [
        { speaker: 0, start: 0, end: 10 },
        { speaker: 1, start: 10, end: 13 }
      ],
      active: []
    });
    const tracks: SegmentTracks = {
      timeline,
      originSample: 5 * CAPTURE_RATE,
      voiceOf: (track) => ({ 0: "V1", 1: "V3" })[track] ?? null
    };
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, {
      ...SEG,
      startSample: 15 * CAPTURE_RATE,
      tracks
    });

    expect(d.submitted[0]?.row.speaker).toBe("V3");
  });

  /** Frames the diarizer has not decided yet are no evidence, never silence or a guess. */
  it("rows past the diarized time count only their decided part", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, {
      ...SEG,
      tracks: tracksOf([{ speaker: 0, start: 0, end: SEG_SECONDS }], { 0: "V2" }, 1)
    });

    expect(d.attributions()).toEqual([expect.objectContaining({ track: 0, overlapS: 1 })]);
  });

  /** A max-length split cannot be repaired within one segment, so close reason reaches the log. */
  it("★ close reason reaches the speaker log", async () => {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, closeReason: "max_length" });

    expect(d.attributions()[0]).toMatchObject({ closeReason: "max_length" });
  });

  /** Rows out of emission order still leave in time order — that is the contract. */
  it("rows leave in time order, not in the order the model emitted them", async () => {
    const d = makeDeps({ transcribe: async () => heardOf([...TWO_SPEAKERS].reverse()) });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks: TWO_TRACKS });

    expect(d.submitted[0]?.row.text.split("\n")[0]).toContain("他叫多多");
  });
});

/** Per-row echo suppression keeps overlapping human speech while dropping only playback rows. */
describe("the echo gate, row by row", () => {
  const SPOKEN = "羽衣甘蓝的口感偏脆，微微带苦";
  const speaking = (text: string): MouthState => ({ busy: () => true, spokenText: () => [text] });

  it("only one row is echo ⇒ drop that row; the other person's words still go out", async () => {
    const rows: TestSpan[] = [
      { t0: 0, t1: 1.4, text: SPOKEN },
      { t0: 1.6, t1: 3, text: "多多你别说了" }
    ];
    const tracks = tracksOf(
      [
        { speaker: 0, start: 0, end: 1.5 },
        { speaker: 1, start: 1.5, end: 3 }
      ],
      { 0: "V1", 1: "V2" }
    );
    const d = makeDeps({ transcribe: async () => heardOf(rows) });
    const c = makeCtx(undefined, speaking(SPOKEN));
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks });

    expect(d.submitted).toHaveLength(1);
    expect(d.submitted[0]?.row.text).toBe("V2: 多多你别说了");
    // The echo's track is never attributed: there is no voice to name.
    expect(d.attributions().map((a) => a.track)).toEqual([1]);
    expect(d.logs.filter((l) => l.message === "echo text dropped")).toHaveLength(1);
  });

  it("all-echo rows skip judgment, V retention, and timeline", async () => {
    const rows: TestSpan[] = [
      { t0: 0, t1: 1.4, text: SPOKEN },
      { t0: 1.6, t1: 3, text: SPOKEN }
    ];
    const tracks = tracksOf(
      [
        { speaker: 0, start: 0, end: 1.5 },
        { speaker: 1, start: 1.5, end: 3 }
      ],
      { 0: "V1", 1: "V2" }
    );
    const record = createMemoryRecord({ maxRows: 50 });
    const d = makeDeps({ transcribe: async () => heardOf(rows) });
    const c = makeCtx(record, speaking(SPOKEN));
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks });

    expect(d.submitted).toHaveLength(0);
    expect(c.actions).toHaveLength(0);
    expect(d.attributions()).toEqual([]);
    expect(record.all()).toHaveLength(0);
    expect(d.logs.filter((l) => l.message === "echo text dropped")).toHaveLength(2);
  });
});

/**
 * Unknown identity withholds only the number, never text. Length or filler gates would delete real
 * short speech: 76.5% of retained rows are one to nine characters.
 */
describe("unknown identity withholds the number, never the text", () => {
  it("a lone unattributed backchannel still reaches the record and the judge", async () => {
    const d = makeDeps({
      transcribe: async () => heardOf([{ t0: 0, t1: 0.6, local: "S01", text: "嗯。" }])
    });
    const record = createMemoryRecord({ maxRows: 50 });
    const c = makeCtx(record);
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    // The diarizer heard no one there: a backchannel too short or quiet to track.
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks: tracksOf([]) });

    expect(d.attributions()).toEqual([expect.objectContaining({ status: "no_track" })]);
    // …and the words survive anyway, under the unknown label, all the way to judgment.
    expect(d.submitted).toHaveLength(1);
    expect(d.submitted[0]?.row.text).toBe(`${UNKNOWN_SPEAKER_LABEL}: 嗯。`);
    expect(d.submitted[0]?.row.speaker).toBeNull();
    expect(record.all()).toHaveLength(1);
    expect(c.actions).toHaveLength(1);
    // No text-scrub path may run.
    expect(d.logs.map((l) => l.message)).not.toContain("unattributed filler rows dropped");
  });

  it("a mixed segment keeps both the named row and the unnamed short one", async () => {
    const d = makeDeps({
      transcribe: async () =>
        heardOf([
          { t0: 0, t1: 1.4, text: "他叫多多，他跟多多一个名。" },
          // >300 ms past track 0's end so it stays unattributed (`no_track`).
          { t0: 1.9, t1: 2.5, text: "嗯。" }
        ])
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, {
      ...SEG,
      tracks: tracksOf([{ speaker: 0, start: 0, end: 1.4 }], { 0: "V1" })
    });

    expect(d.submitted.map((s) => s.row.text)).toEqual([
      "V1: 他叫多多，他跟多多一个名。",
      `${UNKNOWN_SPEAKER_LABEL}: 嗯。`
    ]);
    expect(d.submitted.map((s) => s.row.speaker)).toEqual(["V1", null]);
  });
  it("keeps an attributed filler row as conversational signal", async () => {
    const d = makeDeps({
      transcribe: async () => heardOf([{ t0: 0, t1: 1.4, local: "S01", text: "嗯。" }])
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, SEG);

    expect(d.submitted[0]?.row.text).toBe("V2: 嗯。");
  });
});

/**
 * Most cells script probabilities to isolate orchestration; these prove the production port reaches
 * the verified repository artifact. The corpus under `CEREBELLUM_VAD_FIXTURES` is unredacted room
 * recording and is not published with the repository, so without it the cells skip.
 */
describe("production port over the real Silero artifact", () => {
  const fixtureDir = process.env.CEREBELLUM_VAD_FIXTURES;
  const hasFixtures = Boolean(
    process.env.CEREBELLUM_SILERO_MODEL && fixtureDir && existsSync(fixtureDir)
  );
  /** 16 kHz mono s16le, raw — the test reads bytes, so no WAV parser is involved. */
  const rawByPrefix = (prefix: string): Buffer | null => {
    if (!fixtureDir || !existsSync(fixtureDir)) return null;
    const name = readdirSync(fixtureDir).find((f) => f.startsWith(prefix) && f.endsWith(".raw"));
    return name ? readFileSync(join(fixtureDir, name)) : null;
  };

  /** Feed as 20 ms packets, exactly as the room does, then let the endpoint wait expire. */
  function play(p: Perception, pcm: Buffer, trailingSilenceMs = 1500): void {
    const packet = CAPTURE_RATE * 2 * 0.02;
    for (let at = 0; at + packet <= pcm.length; at += packet) {
      p.feedAudio(new Uint8Array(pcm.subarray(at, at + packet)));
    }
    for (let at = 0; at < trailingSilenceMs; at += 20) {
      p.feedAudio(new Uint8Array(Buffer.alloc(packet)));
    }
  }

  it.skipIf(!hasFixtures)("★ real far-field speech reaches ASR as a valid wav", async () => {
    const speech = rawByPrefix("speech-");
    expect(speech).not.toBeNull();
    const seen: Buffer[] = [];
    /**
     * Load before `open()` to match production boot verification. Building inside the factory would
     * introduce a detectorless load window that the first production connection avoids.
     */
    const detector = await createSileroDetector();
    let first = true;
    const d = makeDeps({
      decode: (b) => Buffer.from(b),
      // The boot detector first, as `createVoiceDetectorFactory` hands it out; then a fresh one.
      createVoiceDetector: async () => {
        if (!first) return createSileroDetector();
        first = false;
        return detector;
      },
      transcribe: async (wav) => {
        seen.push(wav);
        return heardOf([]);
      }
    });
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);

    play(p, speech!);

    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0), { timeout: 20_000 });
    expect(seen[0]!.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(seen[0]!.length).toBeGreaterThan(44);
    expect(c.starts.length).toBeGreaterThan(0);
    // Every announced utterance was closed: `speech_start` and `speech_end` come in pairs.
    await vi.waitFor(() => expect(c.ends.length).toBe(c.starts.length), { timeout: 20_000 });
  });

  /**
   * Mechanical-noise rejection belongs to the real-model segmenter cell. Repeating the negative here
   * would require a timing-based absence assertion that can pass vacuously; this layer owns the wire.
   */
});

it("appends typed metadata before passing the same record to the judge", () => {
  const d = makeDeps();
  const c = makeCtx();
  const typed = vi.fn();
  d.deps.judge.noteTyped = typed;
  const p = createSegmentPerception(d.deps);
  p.open({}, c.events, IDLE_MOUTH);
  p.noteTyped({
    ev: "text",
    utt_id: "typed-u1",
    at: "2026-09-13T10:00:00Z",
    text: "",
    attachments: [{ name: "desk.png", mime: "image/png" }]
  });
  expect(typed).toHaveBeenCalledTimes(1);
  const { row, record } = typed.mock.calls[0][0];
  expect(record.all()).toContain(row);
  expect(row).toMatchObject({
    speaker: null,
    kind: "typed",
    utt_id: "typed-u1",
    attachments: [{ name: "desk.png", mime: "image/png" }]
  });
  expect(c.actions).toEqual([]);
});

/**
 * Track numbers mean something only inside one continuous stream, so the diarizer stream follows
 * the segmenter's continuity: one per connection, replaced on every discontinuity.
 */
describe("diarizer stream lifecycle", () => {
  async function opened() {
    const d = makeDeps();
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);
    return { d, c, p };
  }
  const reasons = (d: ReturnType<typeof makeDeps>) =>
    d.logs.filter((l) => l.message === "diarizer stream started").map((l) => l.detail?.reason);

  it("opens one stream with its own binder when the segmenter is built", async () => {
    const { d } = await opened();
    expect(d.streams).toHaveLength(1);
    expect(d.binders).toHaveLength(1);
    expect(reasons(d)).toEqual(["connection"]);
  });

  it.each([
    ["stream reset", (p: Perception) => p.resetStream()],
    ["uplink gap", (p: Perception) => p.feedGap(300)],
    ["muted", (p: Perception) => p.setMuted(true)]
  ])("%s ends the stream and its binder and starts a new pair", async (reason, act) => {
    const { d, p } = await opened();
    act(p);
    expect(d.streams[0]?.state()).toBe("closed");
    expect(d.binders[0]?.closed).toBe(true);
    expect(d.streams).toHaveLength(2);
    expect(d.binders[1]?.key).not.toBe(d.binders[0]?.key);
    expect(reasons(d)).toEqual(["connection", reason]);
  });

  it("unmuting starts nothing: the stream opened at mute receives the audio after it", async () => {
    const { d, p } = await opened();
    p.setMuted(true);
    p.setMuted(false);
    expect(d.streams).toHaveLength(2);
  });

  it("the stream is fed the same samples as the segmenter, on the same axis", async () => {
    const { d, p } = await opened();
    speakOneSegment(p);
    expect(d.streams[0]?.originSample()).toBe(0);
    expect(d.streams[0]?.fed).toBe(1.2 * CAPTURE_RATE + 2 * CAPTURE_RATE);
  });

  it("a stream the service dropped is replaced at the next segment boundary", async () => {
    const { d, p } = await opened();
    d.streams[0]?.fail();
    speakOneSegment(p);
    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));
    expect(reasons(d)).toEqual(["connection", "previous stream failed"]);
    // The failed stream heard nothing, so the segment on it has no track.
    expect(d.attributions()).toEqual([expect.objectContaining({ status: "diarizer_unavailable" })]);
  });

  it("★ a stream opened after audio began places rows by its own origin", async () => {
    const d = makeDeps();
    d.streamsStartConnecting();
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);
    // 1.5 s of voice the stream never sees; the handshake finishes before that segment closes.
    for (let k = 0; k < 75; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
    d.streams[0]!.opened();
    for (let k = 0; k < 2; k += 1) p.feedAudio(new Uint8Array(Buffer.alloc(16000 * 2)));
    speakOneSegment(p);

    await vi.waitFor(() => expect(d.submitted).toHaveLength(2));
    expect(d.streams).toHaveLength(1);
    expect(d.streams[0]!.originSample()).toBe(1.5 * CAPTURE_RATE);
    // The first segment lies before the origin: no evidence, so no track, never a guess.
    expect(d.attributions().map((a) => a.status)).toEqual(["no_track", "bound"]);
    // Read at the right offset, the second row overlaps its whole voiced second-and-a-bit.
    expect(Number(d.attributions()[1]!.overlapS)).toBeGreaterThan(1);
  });

  it("a handshake still pending at a segment boundary is replaced", async () => {
    const d = makeDeps();
    d.streamsStartConnecting();
    const c = makeCtx();
    const p = createSegmentPerception(d.deps);
    await openAndSettle(p, {}, c.events, IDLE_MOUTH);
    speakOneSegment(p);
    await vi.waitFor(() => expect(d.submitted).toHaveLength(1));
    expect(reasons(d)).toEqual(["connection", "previous stream never opened"]);
    expect(d.streams[0]?.state()).toBe("closed");
  });

  it("a failed stream feeds the binder nothing more", async () => {
    const { d, p } = await opened();
    d.streams[0]!.fail();
    for (let k = 0; k < 100; k += 1) p.feedAudio(new Uint8Array(loudPcm(20)));
    expect(d.binders[0]!.cuts).toEqual([]);
  });

  it("close ends the stream and binder, and nothing opens another", async () => {
    const { d, p } = await opened();
    p.close();
    expect(d.streams[0]?.state()).toBe("closed");
    expect(d.binders[0]?.closed).toBe(true);
    p.resetStream();
    p.feedGap(100);
    expect(d.streams).toHaveLength(1);
  });
});

describe("the brain's state on the perception context", () => {
  it("stamps the working start on this clock and keeps it across step-only changes", () => {
    let clock = 1_000;
    const d = makeDeps({ now: () => clock });
    const p = createSegmentPerception(d.deps);
    p.open({}, makeCtx().events, IDLE_MOUTH);
    const signals = d.signals()!;
    expect(signals.mind()).toEqual({ working: false });

    p.updateMind({ working: true });
    expect(signals.mind()).toEqual({ working: true, since: 1_000 });
    clock = 5_000;
    p.updateMind({ working: true, step: "Read: notes.md" });
    expect(signals.mind()).toEqual({ working: true, step: "Read: notes.md", since: 1_000 });
    p.updateMind({ working: false });
    expect(signals.mind()).toEqual({ working: false });
    clock = 9_000;
    p.updateMind({ working: true });
    expect(signals.mind()).toEqual({ working: true, since: 9_000 });
  });

  it("records a voice message as typed text with its source and notes it to the judge", () => {
    const d = makeDeps();
    const noted: Array<{ row: unknown; recorded: number }> = [];
    d.deps.judge.noteTyped = ({ row, record }) => void noted.push({ row, recorded: record.size() });
    const p = createSegmentPerception(d.deps);
    p.open({}, makeCtx().events, IDLE_MOUTH);
    p.noteMessage({
      id: "m-1",
      at: "2026-10-12T08:00:00.000Z",
      source: "phone",
      text: "明天几点开会"
    });
    const row = {
      at: "2026-10-12T08:00:00.000Z",
      text: "明天几点开会",
      speaker: null,
      kind: "typed",
      utt_id: "m-1"
    };
    expect(noted).toEqual([{ row, recorded: 1 }]);
  });
});

describe("the owner label comes only from the segment's own audio", () => {
  type Request = Parameters<NonNullable<SegmentTracks["verifyOwner"]>>[0];
  /** What the scripted `score` hands back; `verifyOwner` must receive this same object. */
  const SCORING: UtteranceScoring = {
    read: () => ({ state: "pending", ms: 0 }),
    settled: Promise.resolve()
  };

  /** Tracks with a scripted `score` and `verifyOwner` that record what they were asked. */
  function ownerTracks(
    segments: DiarSegment[],
    opts: { bound?: Record<number, string>; answer?: string | null }
  ) {
    const requests: Request[] = [];
    const scored: Array<{ pcm: Buffer; seconds: number; farEnd: boolean }> = [];
    const tracks: SegmentTracks = {
      ...tracksOf(segments, opts.bound ?? {}),
      score: (pcm, seconds, farEnd) => {
        scored.push({ pcm, seconds, farEnd });
        return SCORING;
      },
      verifyOwner: (request) => {
        requests.push(request);
        return opts.answer ?? null;
      }
    };
    return { tracks, requests, scored };
  }

  async function run(
    tracks: SegmentTracks,
    extra: Partial<typeof SEG> & { farEnd?: boolean } = {}
  ) {
    const d = makeDeps();
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks, ...extra });
    return { d, c };
  }

  const attribution = (d: ReturnType<typeof makeDeps>) =>
    d.logs.filter((l) => l.message === "speaker").map((l) => l.detail);

  it("a verified local is labelled V1 with status owner, and the attribution line says so", async () => {
    const { tracks, requests, scored } = ownerTracks([{ speaker: 0, start: 0, end: SEG_SECONDS }], {
      answer: "V1"
    });
    const { d, c } = await run(tracks);
    expect(scored).toEqual([{ pcm: SEG.pcm, seconds: SEG_SECONDS, farEnd: false }]);
    expect(requests).toEqual([
      {
        uttId: SEG.uttId,
        track: 0,
        seconds: SEG_SECONDS,
        speakers: 1,
        perTrack: true,
        farEnd: false,
        scoring: SCORING
      }
    ]);
    expect(d.submitted[0]?.row).toMatchObject({
      text: "V1: 帮我查电话",
      speaker: "V1",
      spk_status: "owner"
    });
    expect(c.transcripts[0]).toMatchObject({ speaker: "V1", spkStatus: "owner" });
    expect(attribution(d)).toEqual([
      expect.objectContaining({ track: 0, status: "owner", speaker: "V1" })
    ]);
  });

  it("an unverified local on an unbound track stays V?", async () => {
    const { tracks } = ownerTracks([{ speaker: 0, start: 0, end: SEG_SECONDS }], { answer: null });
    const { d } = await run(tracks);
    expect(d.submitted[0]?.row).toMatchObject({
      text: `${UNKNOWN_SPEAKER_LABEL}: 帮我查电话`,
      speaker: null,
      spk_status: "unbound"
    });
  });

  it("a bound track's local is checked too: verified, it is the owner whatever the track's number", async () => {
    const { tracks, requests } = ownerTracks([{ speaker: 0, start: 0, end: SEG_SECONDS }], {
      bound: { 0: "V2" },
      answer: "V1"
    });
    const { d } = await run(tracks);
    expect(requests).toHaveLength(1);
    expect(d.submitted[0]?.row).toMatchObject({ speaker: "V1", spk_status: "owner" });
  });

  it("a bound track's local that does not verify keeps the track's number", async () => {
    const { tracks } = ownerTracks([{ speaker: 0, start: 0, end: SEG_SECONDS }], {
      bound: { 0: "V2" },
      answer: null
    });
    const { d } = await run(tracks);
    expect(d.submitted[0]?.row).toMatchObject({ speaker: "V2", spk_status: "bound" });
  });

  it("in a two-voice segment each track is offered with the voice count", async () => {
    const rows: TestSpan[] = [
      { t0: 0, t1: 1.4, text: "你把那个" },
      { t0: 1.6, t1: 3, text: "我来我来" }
    ];
    const { tracks, requests } = ownerTracks(
      [
        { speaker: 0, start: 0, end: 1.5 },
        { speaker: 1, start: 1.5, end: 3 }
      ],
      { bound: { 0: "V2" } }
    );
    const d = makeDeps({ transcribe: async () => heardOf(rows) });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks });
    expect(requests).toEqual([
      expect.objectContaining({ track: 0, speakers: 2 }),
      expect.objectContaining({ track: 1, speakers: 2 })
    ]);
  });

  it("a far-end segment is scored and offered as far-end", async () => {
    const { tracks, requests, scored } = ownerTracks(
      [{ speaker: 0, start: 0, end: SEG_SECONDS }],
      {}
    );
    await run(tracks, { farEnd: true });
    expect(scored[0]?.farEnd).toBe(true);
    expect(requests).toEqual([expect.objectContaining({ farEnd: true })]);
  });

  it("a failed check leaves the row as attributed and the segment still reaches the judge", async () => {
    const { tracks } = ownerTracks([{ speaker: 0, start: 0, end: SEG_SECONDS }], {});
    tracks.verifyOwner = () => {
      throw new Error("template unreadable");
    };
    const { d } = await run(tracks);
    expect(d.submitted[0]?.row).toMatchObject({ speaker: null, spk_status: "unbound" });
    expect(d.logs.map((l) => l.message)).toContain("speaker owner check failed");
  });

  const TEMPLATE: OwnerTemplate = Object.freeze({
    room: "room-a",
    model: "encoder",
    vector: Object.freeze([1, 0, 0]),
    clips: 12,
    hash: "0123456789abcdef"
  });
  const POINT = {
    threshold: 0.547,
    minS: 2,
    conditions: ["not_far_end"] as const,
    guard: 0.4
  };

  /** A ready library holding the anonymous V2 on [0, 0, 1]. */
  function guestLibrary(): VoiceLibrary {
    return {
      prepare: async () => true,
      rank: (vector) => [{ id: "V2", score: vector[2] ?? 0 }],
      issue: () => null,
      upsertSample: () => "written",
      removeSample: () => false,
      flush: () => {},
      model: () => "encoder",
      generation: () => 0
    };
  }

  /** One vector per embedding call, in order; a promise holds that embedding until it settles. */
  function scriptedBinder(vectors: Array<number[] | Promise<number[]>>, logs: string[]) {
    const binder = createTrackBinder({
      library: guestLibrary(),
      embed: async () => {
        const v = vectors.shift();
        if (!v) throw new Error("no vector scripted");
        return await v;
      },
      streamKey: "s1",
      owner: TEMPLATE,
      ownerPoint: { ...POINT, conditions: [...POINT.conditions] },
      onLog: (message, detail) =>
        logs.push(`${message}:${String(detail?.reason ?? detail?.owner ?? detail?.voice)}`)
    });
    // The whole binder, so the segment path sees every method it offers, as production wires it.
    const tracks: SegmentTracks = {
      ...tracksOf([{ speaker: 0, start: 0, end: SEG_SECONDS }]),
      ...binder
    };
    return { binder, tracks };
  }

  /** Below the 0.547 threshold against the template on [1, 0, 0], and below the guard. */
  const NOT_OWNER = [0.3, 0, Math.sqrt(1 - 0.09)];

  /** One segment on track 0 whose ear answers after a quick embedding has finished. */
  async function runAfterEmbedding(tracks: SegmentTracks) {
    const d = makeDeps({
      transcribe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: "帮我查电话" }]);
      }
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks });
    return d;
  }

  it("the embedding starts before the ear answers, so a quick one labels the row", async () => {
    const order: string[] = [];
    const logs: string[] = [];
    const { tracks } = scriptedBinder(
      [
        (async () => {
          order.push("embed");
          return [1, 0, 0];
        })()
      ],
      logs
    );
    const d = makeDeps({
      transcribe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push("ear answered");
        return heardOf([{ t0: 0, t1: SEG_SECONDS, local: "S01", text: "帮我查电话" }]);
      }
    });
    const c = makeCtx();
    d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
    await processSegment(d.deps, () => c.ctx, { ...SEG, tracks });
    expect(order).toEqual(["embed", "ear answered"]);
    expect(d.submitted[0]?.row).toMatchObject({ speaker: "V1", spk_status: "owner" });
    expect(logs).toEqual(["speaker owner check:true"]);
  });

  it("an embedding slower than the ear never holds the rows: they go out V?", async () => {
    const logs: string[] = [];
    const { tracks } = scriptedBinder([new Promise<number[]>(() => {})], logs);
    const { d } = await run(tracks);
    expect(d.submitted[0]?.row).toMatchObject({ speaker: null, spk_status: "unbound" });
    expect(logs).toEqual(["speaker owner abstained:embedding_pending"]);
  });

  it("a segment dropped before attribution abandons its embedding without an error", async () => {
    const logs: string[] = [];
    let release: ((v: number[]) => void) | undefined;
    const binder = createTrackBinder({
      library: guestLibrary(),
      embed: () => new Promise<number[]>((resolve) => (release = resolve)),
      streamKey: "s1",
      owner: TEMPLATE,
      ownerPoint: { ...POINT, conditions: [...POINT.conditions] },
      onLog: (message) => logs.push(message)
    });
    const tracks: SegmentTracks = {
      ...tracksOf([{ speaker: 0, start: 0, end: SEG_SECONDS }]),
      ...binder
    };
    const scorings: Array<UtteranceScoring | null> = [];
    const score = tracks.score!;
    tracks.score = (pcm, seconds, farEnd) => {
      const scoring = score(pcm, seconds, farEnd);
      scorings.push(scoring);
      return scoring;
    };
    for (const transcribe of [
      async () => heardOf([]),
      async (): Promise<AsrResult> => {
        throw new Error("ear down");
      }
    ]) {
      const d = makeDeps({ transcribe });
      const c = makeCtx();
      d.deps.judge.open(c.ctx.events, IDLE_SIGNALS);
      await processSegment(d.deps, () => c.ctx, { ...SEG, tracks });
      expect(d.submitted).toHaveLength(0);
      await vi.waitFor(() => expect(release).toBeDefined());
      release!([1, 0, 0]);
      release = undefined;
      await scorings.at(-1)?.settled;
      await new Promise((resolve) => setImmediate(resolve));
      expect(scorings.at(-1)?.read()).toMatchObject({ state: "ready" });
    }
    expect(scorings).toHaveLength(2);
    expect(logs).toEqual([]);
  });

  it("no carry: an owner segment does not label the track's next segment, nor the track", async () => {
    const logs: string[] = [];
    const { binder, tracks } = scriptedBinder([[1, 0, 0], NOT_OWNER], logs);
    const first = await runAfterEmbedding(tracks);
    const second = await runAfterEmbedding(tracks);
    expect(first.submitted[0]?.row).toMatchObject({ speaker: "V1", spk_status: "owner" });
    expect(second.submitted[0]?.row).toMatchObject({
      text: `${UNKNOWN_SPEAKER_LABEL}: 帮我查电话`,
      speaker: null,
      spk_status: "unbound"
    });
    expect(logs).toEqual([
      "speaker owner check:true",
      "speaker track owner revoked, segment below guard:undefined",
      "speaker owner check:false"
    ]);
    expect(binder.voiceOf(0)).toBeNull();
  });

  it("a late result labels neither the track nor its next segment", async () => {
    const logs: string[] = [];
    let release!: (v: number[]) => void;
    const held = new Promise<number[]>((resolve) => (release = resolve));
    const { tracks } = scriptedBinder([held, NOT_OWNER], logs);
    const first = await run(tracks);
    expect(first.d.submitted[0]?.row).toMatchObject({ speaker: null, spk_status: "unbound" });
    release([1, 0, 0]);
    await new Promise((resolve) => setImmediate(resolve));
    const second = await runAfterEmbedding(tracks);
    expect(second.submitted[0]?.row).toMatchObject({ speaker: null, spk_status: "unbound" });
    expect(logs).toEqual([
      "speaker owner abstained:embedding_pending",
      "speaker owner check:false"
    ]);
  });

  it("a bound track labels its segments that do not verify with its anonymous number", async () => {
    const logs: string[] = [];
    // The bind's cut (a guest, far from the template), then two segments that are not the owner.
    const { binder, tracks } = scriptedBinder([[0, 0, 1], NOT_OWNER, NOT_OWNER], logs);
    binder.add([
      {
        track: 0,
        pcm: Buffer.alloc(2),
        startS: 0,
        endS: SPEAKER_BIND_AFTER_S,
        seconds: SPEAKER_BIND_AFTER_S
      }
    ]);
    await binder.idle();
    expect(binder.voiceOf(0)).toBe("V2");
    for (let i = 0; i < 2; i += 1) {
      const d = await runAfterEmbedding(tracks);
      expect(d.submitted[0]?.row).toMatchObject({
        text: "V2: 帮我查电话",
        speaker: "V2",
        spk_status: "bound"
      });
    }
    expect(logs).toEqual([
      "speaker track bound:V2",
      "speaker owner check:false",
      "speaker owner check:false"
    ]);
  });

  it("multi-speaker segment verifies each track on its own slice, and a short follow-up on the verified track inherits V1", async () => {
    const logs: string[] = [];
    const embeddedSeconds: number[] = [];
    const vectors: number[][] = [
      [0, 0, 1], // guest bind cut on track 1
      [1, 0, 0], // track 0 slice in 2-speaker segment -> owner
      NOT_OWNER // track 1 slice in 2-speaker segment -> not owner
    ];
    const binder = createTrackBinder({
      library: guestLibrary(),
      embed: async (pcm) => {
        embeddedSeconds.push(pcm.length / 2 / CAPTURE_RATE);
        const v = vectors.shift();
        if (!v) throw new Error("no vector scripted");
        return v;
      },
      streamKey: "s1",
      owner: TEMPLATE,
      ownerPoint: { ...POINT, conditions: [...POINT.conditions] },
      onLog: (message, detail) =>
        logs.push(`${message}:${String(detail?.reason ?? detail?.owner ?? detail?.voice)}`)
    });
    binder.add([
      {
        track: 1,
        pcm: Buffer.alloc(2),
        startS: 0,
        endS: SPEAKER_BIND_AFTER_S,
        seconds: SPEAKER_BIND_AFTER_S
      }
    ]);
    await binder.idle();
    expect(binder.voiceOf(1)).toBe("V2");

    // 5s segment: track 0 speaks 0..2.5s, track 1 speaks 2.5..5.0s.
    const twoTracks: SegmentTracks = {
      ...tracksOf(
        [
          { speaker: 0, start: 0, end: 2.5 },
          { speaker: 1, start: 2.5, end: 5.0 }
        ],
        {},
        5.0
      ),
      ...binder
    };
    const d1 = makeDeps({
      transcribe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return heardOf([
          { t0: 0.2, t1: 2.2, text: "帮我查电话" },
          { t0: 2.7, t1: 4.7, text: "好的收到" }
        ]);
      }
    });
    const c1 = makeCtx();
    d1.deps.judge.open(c1.ctx.events, IDLE_SIGNALS);
    await processSegment(d1.deps, () => c1.ctx, {
      ...SEG,
      uttId: "u-multi",
      pcm: Buffer.alloc(5 * CAPTURE_RATE * 2),
      startSample: 0,
      tracks: twoTracks
    });

    expect(d1.submitted.map((s) => ({ speaker: s.row.speaker, status: s.row.spk_status }))).toEqual(
      [
        { speaker: "V1", status: "owner" },
        { speaker: "V2", status: "bound" }
      ]
    );
    // Both clean 2.5s single-track slices were embedded independently (plus the initial bind cut).
    expect(embeddedSeconds.slice(1)).toEqual([2.5, 2.5]);

    // Follow-up 1.0s short utterance on verified track 0 inherits V1 without re-embedding.
    const shortTracks: SegmentTracks = {
      ...tracksOf([{ speaker: 0, start: 6.0, end: 7.0 }], {}, 7.0),
      ...binder
    };
    const d2 = makeDeps({
      transcribe: async () => heardOf([{ t0: 0.1, t1: 0.8, text: "嗯" }])
    });
    const c2 = makeCtx();
    d2.deps.judge.open(c2.ctx.events, IDLE_SIGNALS);
    await processSegment(d2.deps, () => c2.ctx, {
      ...SEG,
      uttId: "u-short",
      pcm: Buffer.alloc(1 * CAPTURE_RATE * 2),
      startSample: 6 * CAPTURE_RATE,
      tracks: shortTracks
    });

    expect(d2.submitted[0]?.row).toMatchObject({
      text: "V1: 嗯",
      speaker: "V1",
      spk_status: "owner"
    });
    expect(embeddedSeconds).toHaveLength(3);
    expect(logs).toContain("speaker owner inherited:short");
  });
});
