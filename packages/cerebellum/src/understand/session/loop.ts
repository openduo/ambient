// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── The judge loop ──
 *
 * `drain (cursor, now] → build one carrier → invoke → parse → apply → repeat`. Everything else in
 * this directory is pure; this module alone sequences the room's judging.
 *
 * Requests are rebuilt from runtime state; only cooked records enter later history.
 *
 * ## State transition analysis
 *
 * **Participants.** The segment layer, playback fold, and knowledge seam append to one timeline.
 * This loop is its sole consumer. Shared resources are that append-only timeline and `cursor`,
 * plus `inFlight`.
 *
 * ```text
 *            wake / re-entry                 carrier built
 *   ┌────────┐ ───────────────▶ ┌────────────┐ ────────────▶ ┌────────────┐
 *   │ Idle_n │                  │ Draining_n │               │ Invoking_n │
 *   └────────┘ ◀─────────────── └────────────┘   nothing     └────────────┘
 *       ▲                                                          │
 *       │                                                 result / failure
 *       └──────────── Idle_{n+1} ◀───────── Applying_n ◀────────────┘
 * ```
 *
 * The turn index is the monotonic potential; unrolled by `n` the graph is acyclic.
 *
 * **Progress.** `cursor` is monotonic and advances only for a turn actually sent. A drain with no
 * current content does not invoke and stays behind the cursor until real content arrives, so the
 * loop cannot provoke itself indefinitely.
 *
 * **Convergence.** Carrier construction is a pure function of the timeline, the pre-call cursor, and
 * the current knowledge, evaluated synchronously before the first await. Entries appended during a
 * decode have larger ids and deterministically ride the next turn.
 *
 * **Serialization.** `inFlight` is the existing gate; the drain snapshot and cursor advance happen
 * synchronously before the first await. **Settlement happens-before the gate reopens** — `apply`
 * stamps `cookedRows`, and the next turn's history projection reads them. Making `apply`
 * asynchronous would let the next carrier render an already-judged interval as raw or as a hole.
 * That ordering is free from this function's shape today; it is written down because it stopped
 * being obvious once the carrier began reading settled state back.
 *
 * **Why `wake` checks the gate only on entry, and not again per iteration.** A reviewer
 * reconstructed this as a race: wake A's `finally` clears `inFlight`, wake B slips in and starts a
 * decode, then A loops without rechecking and starts a third. It is not reachable, and the reason is
 * worth stating so the next reader does not re-derive it. A second `wake` can only be *entered* from
 * `submit`, which runs as an event-loop callback. Between `finally` clearing the flag and A's next
 * statement there is only a microtask boundary — A's own continuation — and microtasks drain before
 * the loop dispatches another callback, so nothing can be entered in that window. A `wake` that
 * arrives during a decode instead returns immediately and deliberately does not retry: its rows are
 * behind the cursor, so A's own next iteration picks them up. That is the "Progress" paragraph above,
 * seen from the other side. Adding a per-iteration recheck would harden a branch nobody reaches.
 */

import { UNKNOWN_SPEAKER_LABEL } from "@openduo/ambient-protocol";

import type { MindView } from "../../ports";
import type { Timeline, TimelineEntry, VoiceEntry } from "../timeline";
import { stripTranscriptLabels } from "../../wake/room-record";
import { mapTurn, type MappedInterval } from "./adapter";
import { buildCarrier } from "./carrier";
import {
  JudgeHttpError,
  type JudgeFn,
  type JudgeMessage,
  type JudgeRequest,
  type JudgeResponse,
  type JudgeToolCall
} from "./client";
import {
  estimatePromptTokens,
  JUDGE_HIGH_WATERMARK,
  JUDGE_LOW_WATERMARK,
  wireByteLength
} from "./budget";
import { isHistoryOnArrival, renderKnowledge, renderTurn } from "./slice";
import { closedMembers } from "./early";
import { buildToolSchemas, parseTurn, type Action, type RecordRow } from "./tools";
import type { RequestPicture } from "../../sight/wording";

/** The brain-state line beside the notes. Prompt text, so it is injected; absent, no line. */
export type MindLine = (mind: { step?: string; elapsedMs: number }) => string;

export type JudgeLoopDeps = {
  timeline: Timeline;
  judge: JudgeFn;
  /** Resolved per turn; the carrier is rebuilt anyway, so nothing is frozen for a conversation. */
  systemPrompt: () => string;
  /** Current `notes.md` body — the authority for speaker naming, copied whole every turn. */
  knowledge: () => string;
  timeoutMs: number;
  /** Named intervals fail open when the judge turn fails. */
  isNamed: (row: VoiceEntry) => boolean;
  /** Apply one interval projection and settle every runtime-owned utterance in it. */
  apply: (rows: readonly VoiceEntry[], result: MappedInterval) => void;
  /**
   * The streaming reply has already fixed an ingress decision's filler: `carrier` is the utterance
   * the interval's effect will ride, `afterMs` the time since the call was sent. Called at most once
   * per call, before `apply`; whether the filler plays now is the caller's rule.
   */
  earlyFiller?: (
    carrier: VoiceEntry,
    say: string,
    afterMs: number,
    interval: readonly VoiceEntry[]
  ) => void;
  /**
   * Sight, for a room that has it: called once per request, with the interval's last utterance,
   * before the request is sent. `picture` goes into the request (`sight/wording.ts`); without one
   * the request is exactly what it is without sight. `dumpStamp` names the request's dump. The
   * picture is awaited after the gate closes, so the carrier is still built before the first await.
   */
  visual?: (carrier: VoiceEntry) => {
    dumpStamp: string;
    picture?: Promise<RequestPicture | undefined>;
    /** The judge refused the request with its picture; the turn is judged again without it. */
    onBlindRetry?: (status: number) => void;
  };
  /** The brain's state, read at render. */
  mind?: () => MindView | null;
  mindLine?: MindLine;
  /** This host's clock, for the brain-state line's elapsed time. */
  now?: () => number;
  onLog?: (message: string, detail?: Record<string, unknown>) => void;
  budget?: { highWatermark: number; lowWatermark: number; initialTokensPerByte?: number };
};

export type JudgeLoop = {
  wake(): Promise<void>;
  busy(): boolean;
};

/**
 * Keep this text stable: production logs attribute fail-open decisions by matching it exactly.
 * It was renamed once when the codebase moved to English strings, so logs older than that rename
 * carry the previous wording.
 */
const FAIL_OPEN_WHY = "understanding layer unavailable; passed through on bare name match";

/** Statuses that say the judge is overloaded, not that it refused this request. */
const OVERLOADED: ReadonlySet<number> = new Set([429, 503]);

export function createJudgeLoop(deps: JudgeLoopDeps): JudgeLoop {
  const tools = buildToolSchemas();
  const budget = {
    highWatermark: deps.budget?.highWatermark ?? JUDGE_HIGH_WATERMARK,
    lowWatermark: deps.budget?.lowWatermark ?? JUDGE_LOW_WATERMARK,
    initialTokensPerByte: deps.budget?.initialTokensPerByte
  };
  let cursor = 0;
  let inFlight = false;
  let historyStartId = 0;
  let accounting: { previousPromptTokens?: number; previousBytes?: number } = {};
  /** Highest entry id already scanned for empty utterances; never behind `cursor`. */
  let emptyScanned = 0;

  /** What the runtime decided to record and do for one interval. */
  type Settlement = {
    rows: readonly RecordRow[];
    action?: Action;
    degraded?: boolean;
  };

  /**
   * The projection for an interval the judge did not record: raw rows rather than a clean-looking
   * hole in the imlog. Reached when the turn threw, when no call parsed, and when an action arrived
   * without its `record` — an action never stands in for the record, because settling with `rows: []`
   * writes no imlog entry while marking every raw utterance handled.
   */
  function degradeSettlement(rows: readonly VoiceEntry[]): Settlement {
    const cooked = rows.flatMap((row) => {
      const text = stripTranscriptLabels(row.text).trim();
      return text ? [{ text, speaker: row.speaker || UNKNOWN_SPEAKER_LABEL }] : [];
    });
    const namedRow = rows.find((row) => deps.isNamed(row));
    return {
      rows: cooked,
      ...(namedRow
        ? {
            action: {
              kind: "ingress" as const,
              text: cooked.map((row) => `${row.speaker}: ${row.text}`).join("\n"),
              why: FAIL_OPEN_WHY
            }
          }
        : {}),
      degraded: true
    };
  }

  /**
   * Every utterance the runtime submitted must be settled exactly once, because the channel holds
   * later inputs behind it until its action arrives. A row whose label-stripped text is empty never
   * enters an interval, so it is settled here with no record rows, which `apply` turns into
   * `ignore`. This runs before the interval check: a drain holding only empty rows buys no judge
   * call and does not advance `cursor`, so the scan keeps its own watermark to settle each row once.
   */
  function settleEmpty(drained: readonly TimelineEntry[]): void {
    const empty = drained.filter(
      (entry): entry is VoiceEntry =>
        entry.id > emptyScanned &&
        entry.kind === "voice" &&
        !stripTranscriptLabels(entry.text).trim()
    );
    const last = drained.at(-1);
    if (last && last.id > emptyScanned) emptyScanned = last.id;
    if (empty.length) deps.apply(empty, { rows: [] });
  }

  /** The brain-state line for this request, or nothing while the brain is idle. */
  function mindLine(): string | undefined {
    const view = deps.mind?.();
    if (!view?.working || !deps.mindLine) return undefined;
    const now = (deps.now ?? Date.now)();
    return deps.mindLine({
      ...(view.step ? { step: view.step } : {}),
      elapsedMs: Math.max(0, now - view.since)
    });
  }

  /**
   * Fit one request into the history budget. `render` builds the request from a history
   * boundary; when the estimate passes the high watermark the boundary moves forward over
   * settled history until it falls under the low watermark. `limit` is the cursor the request
   * renders against: entries after it count as history only when they are history on arrival.
   */
  function fitHistory(
    render: (boundary: number) => JudgeMessage[],
    requestTools: readonly Record<string, unknown>[],
    limit: number
  ) {
    let boundary = historyStartId;
    const build = () => {
      const messages = render(boundary);
      const bytes = wireByteLength(messages, requestTools);
      return {
        messages,
        bytes,
        estimatedTokens: estimatePromptTokens(bytes, accounting, budget.initialTokensPerByte)
      };
    };
    let candidate = build();
    if (candidate.estimatedTokens > budget.highWatermark) {
      for (const entry of deps.timeline.entries()) {
        if (entry.id <= boundary) continue;
        if (entry.id > limit && !isHistoryOnArrival(entry)) continue;
        boundary = entry.id;
        candidate = build();
        if (candidate.estimatedTokens <= budget.lowWatermark) break;
      }
      historyStartId = boundary;
      deps.onLog?.("judge history eviction", {
        historyStartId,
        estimatedTokens: candidate.estimatedTokens,
        highWatermark: budget.highWatermark,
        lowWatermark: budget.lowWatermark
      });
    }
    return candidate;
  }

  /** Calibrate the bytes-to-tokens estimate from what the server reports. */
  function noteUsage(
    usage: { prompt_tokens: number } | undefined,
    candidate: { bytes: number; estimatedTokens: number }
  ): void {
    if (!usage) return;
    if (accounting.previousPromptTokens && accounting.previousBytes) {
      deps.onLog?.("judge prompt estimate", {
        estimatedTokens: candidate.estimatedTokens,
        promptTokens: usage.prompt_tokens,
        errorTokens: candidate.estimatedTokens - usage.prompt_tokens
      });
    }
    accounting = { previousPromptTokens: usage.prompt_tokens, previousBytes: candidate.bytes };
  }

  async function cycle(): Promise<void> {
    // Synchronous through the drain: an entry appended during decode must be strictly after cursor.
    const drained: TimelineEntry[] = [...deps.timeline.since(cursor)];
    if (!drained.length) return;

    settleEmpty(drained);

    const interval = drained.filter(isJudgedVoice);
    // Playback feedback waits for human input; it must not buy a model call by itself.
    if (!interval.length) return;
    const entries = deps.timeline.entries();

    // A drain with no current content never buys a decode by itself.
    if (!renderTurn(entries, drained, cursor, historyStartId).current) return;
    const systemPrompt = deps.systemPrompt();
    const knowledge = renderKnowledge(deps.knowledge());
    const mind = mindLine();
    const candidate = fitHistory(
      (boundary) => {
        const turn = renderTurn(entries, drained, cursor, boundary);
        return buildCarrier({
          systemPrompt,
          knowledge,
          ...(mind ? { mind } : {}),
          narrative: turn.narrative,
          current: turn.current
        });
      },
      tools,
      cursor
    );

    cursor = drained.at(-1)!.id;

    // Estimates only choose the history boundary. They are not exact enough to reject a live
    // interval before the judge sees it; the serving layer remains the authority for context and
    // finish_reason=length keeps the existing degraded settlement for an actual truncation.

    const messages = candidate.messages;
    const visual = visualFor(interval.at(-1)!);

    inFlight = true;
    const invokedAt = performance.now();
    const onCalls = deps.earlyFiller
      ? watchFiller(interval.at(-1)!, interval, invokedAt)
      : undefined;
    try {
      const camera = visual?.picture ? await cameraFor(visual.picture) : undefined;
      const request: JudgeRequest = {
        messages,
        tools,
        timeoutMs: deps.timeoutMs,
        ...(onCalls ? { onCalls } : {}),
        ...(visual ? { dumpStamp: visual.dumpStamp } : {})
      };
      let response: JudgeResponse;
      try {
        response = await deps.judge(camera ? { ...request, camera } : request);
      } catch (error) {
        /**
         * A refusal of the request with its picture (a picture the server cannot decode, an
         * image input it does not accept; SGLang answers those 400 or 500) is retried once as the
         * request without sight, so the turn is judged blind instead of degraded. Not retried:
         * 429 and 503, an overloaded judge that a second request would only load more, and
         * timeouts and transport failures, which the same request without a picture would meet
         * again.
         */
        if (!camera || !(error instanceof JudgeHttpError) || OVERLOADED.has(error.status)) {
          throw error;
        }
        deps.onLog?.("sight picture refused by the judge, judged blind", { status: error.status });
        visual?.onBlindRetry?.(error.status);
        response = await deps.judge({ ...request, dumpStamp: `${visual!.dumpStamp}-blind` });
      }
      noteUsage(response.usage, candidate);
      deps.onLog?.("judge timing", {
        latencyMs: performance.now() - invokedAt,
        rows: interval.length
      });
      const parsed = parseTurn(
        response.calls.map((call) => ({
          name: call.name,
          args: safeParse(call.argumentsJson)
        }))
      );
      for (const error of parsed.errors) deps.onLog?.("tool call rejected", { ...error });
      apply(
        parsed.rows
          ? { rows: parsed.rows, ...(parsed.action ? { action: parsed.action } : {}) }
          : degradeSettlement(interval),
        interval
      );
    } catch (error) {
      deps.onLog?.("judge slice failed", {
        error: String(error),
        rows: interval.length,
        latencyMs: performance.now() - invokedAt
      });
      apply(degradeSettlement(interval), interval);
    } finally {
      inFlight = false;
    }
  }

  /**
   * Watch one streaming call for its filler: once the single `decision` call has closed `action`
   * and `say`, an ingress with a non-blank `say` is reported, once. A closed non-ingress action ends
   * the watch. The final decision is still parsed from the complete reply.
   */
  function watchFiller(
    carrier: VoiceEntry,
    interval: readonly VoiceEntry[],
    invokedAt: number
  ): (calls: readonly JudgeToolCall[]) => void {
    let watching = true;
    return (calls) => {
      if (!watching || calls.length !== 1 || calls[0]!.name !== "decision") return;
      const members = closedMembers(calls[0]!.argumentsJson);
      const action = members.get("action");
      if (action === undefined) return;
      if (action !== "ingress") {
        watching = false;
        return;
      }
      const say = members.get("say");
      if (say === undefined) return;
      watching = false;
      if (typeof say === "string" && say.trim()) {
        deps.earlyFiller?.(carrier, say, performance.now() - invokedAt, interval);
      }
    };
  }

  /** Sight's part of this request. A failure sends the request as it is without sight. */
  function visualFor(
    carrier: VoiceEntry
  ): ReturnType<NonNullable<JudgeLoopDeps["visual"]>> | undefined {
    if (!deps.visual) return undefined;
    try {
      return deps.visual(carrier);
    } catch (error) {
      deps.onLog?.("sight request failed, sent without sight", { error: String(error) });
      return undefined;
    }
  }

  /** The request's picture. A failure sends the request as it is without sight. */
  async function cameraFor(
    picture: Promise<RequestPicture | undefined>
  ): Promise<RequestPicture | undefined> {
    try {
      return await picture;
    } catch (error) {
      deps.onLog?.("sight picture failed, sent without sight", { error: String(error) });
      return undefined;
    }
  }

  /**
   * The next request reads cooked rows from the settled interval, never raw model output.
   * This prevents rejected calls from becoming demonstrations in later requests.
   */
  function apply(settled: Settlement, interval: readonly VoiceEntry[]): void {
    deps.apply(interval, {
      ...mapTurn(settled),
      ...(settled.degraded ? { degraded: true } : {})
    });
  }

  return {
    async wake(): Promise<void> {
      if (inFlight) return;
      for (;;) {
        const before = cursor;
        await cycle();
        if (cursor === before) return;
      }
    },
    busy: () => inFlight
  };
}

/** Room speech with words in it after its labels: what a room-speech interval judges. */
function isJudgedVoice(entry: TimelineEntry): entry is VoiceEntry {
  return entry.kind === "voice" && Boolean(stripTranscriptLabels(entry.text).trim());
}

/** Malformed arguments are model output data, not an exception path. */
function safeParse(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return {};
  }
}
