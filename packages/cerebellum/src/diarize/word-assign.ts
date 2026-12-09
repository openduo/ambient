// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * Direct word-to-track speaker attribution on the streaming diarizer's timeline.
 *
 * ASR owns text and word timestamps; the streaming diarizer (`Nemotron-3-Diarization`) is the sole
 * speaker-turn authority. Each ASR word is placed onto the diarizer's 10 ms frame timeline by its
 * `[t0, t1]` span, grouped into consecutive speaker runs, cleaned of brief overlap flickers, and
 * sliced verbatim out of the original transcript string so punctuation and Latin spacing survive.
 */
import type { AsrWord } from "../asr/transcribe";
import { DIAR_FRAME_S, DIAR_MAX_TRACKS, type TrackTimeline } from "./timeline";

/**
 * Nearest-track fallback window (seconds) when a word lands in a brief diarizer silence gap.
 * Measured on 149 far-field meeting chains (12,269 tokens): raises token attribution coverage from
 * 99.30% (direct overlap only) to 99.89%.
 */
export const WORD_GAP_FALLBACK_S = 0.3;

/**
 * Maximum word count of an interior `A - B - A` flicker absorbed into `A` when `A` and `B`
 * simultaneously overlap in the diarizer timeline. Independent short backchannels (where `A` is
 * not active during `B`) are preserved.
 */
export const OVERLAP_FLICKER_MAX_TOKENS = 2;

export type SpeakerRun = {
  /** Diarizer track id, or `null` when unattributed (no track or diarizer unavailable). */
  track: number | null;
  t0: number;
  t1: number;
  text: string;
  /** Seconds of diarizer overlap between this run's span and `track` (diagnostic). */
  overlapS: number;
};

type InternalRun = {
  track: number | null;
  wordIndices: number[];
  t0: number;
  t1: number;
};

const LATIN_OR_DIGIT_RE = /[A-Za-z0-9]/;

function needsSpaceBetween(prev: string, next: string): boolean {
  if (!prev || !next) return false;
  const a = prev[prev.length - 1] ?? "";
  const b = next[0] ?? "";
  return LATIN_OR_DIGIT_RE.test(a) && LATIN_OR_DIGIT_RE.test(b);
}

/** Fallback text join when a third-party server's `words[]` do not match `text` verbatim. */
function joinWordsFallback(words: readonly string[]): string {
  let out = "";
  for (const raw of words) {
    const piece = raw.trim();
    if (!piece) continue;
    if (out && needsSpaceBetween(out, piece)) out += " ";
    out += piece;
  }
  return out;
}

function pickFromOverlap(ov: ReadonlyMap<number, number>, prevTrack: number | null): number | null {
  let bestTrack: number | null = null;
  let bestSec = -1;
  for (const [track, sec] of ov) {
    if (sec <= 0) continue;
    const better =
      sec > bestSec + 1e-9 ||
      (Math.abs(sec - bestSec) <= 1e-9 &&
        bestTrack !== null &&
        ((track === prevTrack && bestTrack !== prevTrack) ||
          (bestTrack !== prevTrack && track < bestTrack)));
    if (better) {
      bestTrack = track;
      bestSec = sec;
    }
  }
  return bestTrack;
}

function pickFromGap(
  timeline: TrackTimeline,
  a: number,
  b: number,
  prevTrack: number | null
): number | null {
  const decided = timeline.decidedFrames();
  if (decided <= 0) return null;
  const from = Math.max(0, Math.round((a - WORD_GAP_FALLBACK_S) / DIAR_FRAME_S));
  const to = Math.min(decided, Math.round((b + WORD_GAP_FALLBACK_S) / DIAR_FRAME_S));
  const mid = (a + b) / 2;

  let bestMask = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let f = from; f < to; f += 1) {
    const mask = timeline.maskAt(f);
    if (!mask) continue;
    const dist = Math.abs((f + 0.5) * DIAR_FRAME_S - mid);
    if (dist < bestDist - 1e-9) {
      bestDist = dist;
      bestMask = mask;
    }
  }
  if (!bestMask) return null;
  if (prevTrack !== null && bestMask & (1 << prevTrack)) return prevTrack;
  for (let k = 0; k < DIAR_MAX_TRACKS; k += 1) {
    if (bestMask & (1 << k)) return k;
  }
  return null;
}

function mergeAdjacentRuns(runs: readonly InternalRun[]): InternalRun[] {
  const merged: InternalRun[] = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && last.track === run.track) {
      last.wordIndices.push(...run.wordIndices);
      last.t0 = Math.min(last.t0, run.t0);
      last.t1 = Math.max(last.t1, run.t1);
    } else {
      merged.push({
        track: run.track,
        wordIndices: [...run.wordIndices],
        t0: run.t0,
        t1: run.t1
      });
    }
  }
  return merged;
}

function absorbOverlapFlickers(
  initial: readonly InternalRun[],
  timeline: TrackTimeline,
  offsetS: number
): InternalRun[] {
  let runs = mergeAdjacentRuns(initial);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 1; i < runs.length - 1; i += 1) {
      const prev = runs[i - 1]!;
      const cur = runs[i]!;
      const next = runs[i + 1]!;
      if (prev.track === null || prev.track !== next.track) continue;
      if (cur.track === prev.track) continue;
      if (cur.wordIndices.length > OVERLAP_FLICKER_MAX_TOKENS) continue;
      // Only absorb when track A was simultaneously active during B's span (overlap jitter).
      const aOverlap = timeline.overlap(offsetS + cur.t0, offsetS + cur.t1).get(prev.track) ?? 0;
      if (aOverlap <= 0) continue;
      cur.track = prev.track;
      runs = mergeAdjacentRuns(runs);
      changed = true;
      break;
    }
  }
  return runs;
}

/**
 * Slice each speaker run directly out of `text` by locating each word sequentially with an
 * advancing cursor. Preserves all punctuation and Latin spacing verbatim; falls back to smart
 * word joining if any word cannot be located in `text`.
 */
function reconstructRunTexts(
  trimmedText: string,
  words: readonly AsrWord[],
  runs: readonly InternalRun[]
): string[] {
  if (runs.length === 1) return [trimmedText];

  const starts: number[] = new Array<number>(words.length);
  let cursor = 0;
  let matchedAll = true;
  for (let i = 0; i < words.length; i += 1) {
    const needle = words[i]!.word.trim();
    if (!needle) {
      starts[i] = cursor;
      continue;
    }
    const pos = trimmedText.indexOf(needle, cursor);
    if (pos < 0) {
      matchedAll = false;
      break;
    }
    starts[i] = pos;
    cursor = pos + needle.length;
  }

  if (matchedAll) {
    return runs.map((run, r) => {
      const firstWord = run.wordIndices[0]!;
      const sliceStart = r === 0 ? 0 : starts[firstWord]!;
      const sliceEnd =
        r === runs.length - 1 ? trimmedText.length : starts[runs[r + 1]!.wordIndices[0]!]!;
      return trimmedText.slice(sliceStart, sliceEnd).trim();
    });
  }

  return runs.map((run) => joinWordsFallback(run.wordIndices.map((idx) => words[idx]!.word)));
}

export function assignWordsToTracks(input: {
  text: string;
  words: readonly AsrWord[];
  audioSeconds: number;
  timeline: TrackTimeline | null;
  offsetS: number;
}): SpeakerRun[] {
  const trimmed = input.text.trim();
  if (!trimmed) return [];
  const duration = Math.max(0, input.audioSeconds);

  if (!input.timeline) {
    return [{ track: null, t0: 0, t1: duration, text: trimmed, overlapS: 0 }];
  }

  const timeline = input.timeline;
  const offsetS = input.offsetS;
  const baseWords: readonly AsrWord[] =
    input.words.length > 0 ? input.words : [{ word: trimmed, t0: 0, t1: duration }];

  // Stable sort by `t0` so out-of-order emissions still leave in speech order.
  const ordered = [...baseWords].sort((a, b) => a.t0 - b.t0);

  let prevTrack: number | null = null;
  const initialRuns: InternalRun[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const w = ordered[i]!;
    const a = offsetS + w.t0;
    const b = offsetS + w.t1;
    const ov = timeline.overlap(a, b);
    let track = pickFromOverlap(ov, prevTrack);
    if (track === null) {
      track = pickFromGap(timeline, a, b, prevTrack);
    }
    if (track !== null) prevTrack = track;
    initialRuns.push({ track, wordIndices: [i], t0: w.t0, t1: w.t1 });
  }

  const smoothed = absorbOverlapFlickers(initialRuns, timeline, offsetS);
  const texts = reconstructRunTexts(trimmed, ordered, smoothed);

  const out: SpeakerRun[] = [];
  for (let r = 0; r < smoothed.length; r += 1) {
    const run = smoothed[r]!;
    const text = texts[r] ?? "";
    if (!text) continue;
    const overlapS =
      run.track === null
        ? 0
        : Number(
            (timeline.overlap(offsetS + run.t0, offsetS + run.t1).get(run.track) ?? 0).toFixed(2)
          );
    out.push({
      track: run.track,
      t0: run.t0,
      t1: run.t1,
      text,
      overlapS
    });
  }
  return out;
}
