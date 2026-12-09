// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

import { describe, expect, it } from "vitest";

import type { AsrWord } from "../../src/asr/transcribe";
import { createTrackTimeline, type DiarSegment } from "../../src/diarize/timeline";
import {
  assignWordsToTracks,
  OVERLAP_FLICKER_MAX_TOKENS,
  WORD_GAP_FALLBACK_S
} from "../../src/diarize/word-assign";

function timelineOf(segments: DiarSegment[], diarizedS = 10) {
  const tl = createTrackTimeline();
  tl.apply({ diarizedS, ended: segments, active: [] });
  return tl;
}

describe("assignWordsToTracks", () => {
  it("maps two speakers in one segment directly onto their Nemotron tracks, preserving punctuation", () => {
    const tl = timelineOf([
      { speaker: 0, start: 0.0, end: 1.5 },
      { speaker: 1, start: 1.6, end: 3.2 }
    ]);
    const words: AsrWord[] = [
      { word: "你", t0: 0.1, t1: 0.3 },
      { word: "好", t0: 0.3, t1: 0.6 },
      { word: "吗", t0: 0.6, t1: 0.9 },
      { word: "我", t0: 1.7, t1: 1.9 },
      { word: "很", t0: 1.9, t1: 2.2 },
      { word: "好", t0: 2.2, t1: 2.5 }
    ];
    const runs = assignWordsToTracks({
      text: "你好吗？我很好。",
      words,
      audioSeconds: 3.2,
      timeline: tl,
      offsetS: 0
    });
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ track: 0, text: "你好吗？" });
    expect(runs[1]).toMatchObject({ track: 1, text: "我很好。" });
  });

  it("uses ±300 ms nearest-track fallback for words landing in brief diarizer gaps", () => {
    expect(WORD_GAP_FALLBACK_S).toBe(0.3);
    const tl = timelineOf([
      { speaker: 0, start: 0.0, end: 1.0 },
      { speaker: 0, start: 1.4, end: 2.5 }
    ]);
    const words: AsrWord[] = [
      { word: "今", t0: 0.2, t1: 0.4 },
      // Lands cleanly inside [1.0, 1.4] gap, 0.15 s from both sides (within ±0.30 s).
      { word: "天", t0: 1.15, t1: 1.25 },
      { word: "好", t0: 1.6, t1: 1.8 }
    ];
    const runs = assignWordsToTracks({
      text: "今天好。",
      words,
      audioSeconds: 2.5,
      timeline: tl,
      offsetS: 0
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ track: 0, text: "今天好。" });
  });

  it("leaves a word unattributed (track=null) when outside ±300 ms of any active track", () => {
    const tl = timelineOf([{ speaker: 0, start: 0.0, end: 0.5 }]);
    const words: AsrWord[] = [
      { word: "前", t0: 0.1, t1: 0.3 },
      { word: "后", t0: 1.2, t1: 1.4 }
    ];
    const runs = assignWordsToTracks({
      text: "前后",
      words,
      audioSeconds: 2.0,
      timeline: tl,
      offsetS: 0
    });
    expect(runs.map((r) => [r.track, r.text])).toEqual([
      [0, "前"],
      [null, "后"]
    ]);
  });

  it("absorbs A-B(<=2)-A flicker ONLY when track A overlaps track B in the diarizer", () => {
    expect(OVERLAP_FLICKER_MAX_TOKENS).toBe(2);
    // Track 0 is active throughout [0, 3.0], while track 1 overlaps briefly at [1.0, 1.4].
    const tl = timelineOf([
      { speaker: 0, start: 0.0, end: 3.0 },
      { speaker: 1, start: 1.0, end: 1.4 }
    ]);
    // Word "的" sits at [1.05, 1.35] where both tracks overlap; even if track 1 got a sliver
    // more overlap (e.g. track 0 had a 20 ms dip inside [1.05, 1.35]), track 0 is still active
    // during its span so the 1-token overlap flicker is absorbed into track 0.
    const tlWithOverlap = timelineOf([
      { speaker: 0, start: 0.0, end: 1.15 },
      { speaker: 0, start: 1.3, end: 3.0 },
      { speaker: 1, start: 1.05, end: 1.35 }
    ]);
    expect(tl).toBeDefined();
    const words: AsrWord[] = [
      { word: "我", t0: 0.2, t1: 0.5 },
      { word: "说", t0: 0.5, t1: 0.9 },
      { word: "的", t0: 1.05, t1: 1.35 },
      { word: "很", t0: 1.6, t1: 2.0 },
      { word: "对", t0: 2.0, t1: 2.4 }
    ];
    const runs = assignWordsToTracks({
      text: "我说的很对。",
      words,
      audioSeconds: 3.0,
      timeline: tlWithOverlap,
      offsetS: 0
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ track: 0, text: "我说的很对。" });
  });

  it("preserves independent 1-2 word backchannels when track A is NOT active during B", () => {
    const tl = timelineOf([
      { speaker: 0, start: 0.0, end: 1.0 },
      { speaker: 1, start: 1.1, end: 1.6 },
      { speaker: 0, start: 1.7, end: 3.0 }
    ]);
    const words: AsrWord[] = [
      { word: "今", t0: 0.2, t1: 0.5 },
      { word: "天", t0: 0.5, t1: 0.9 },
      { word: "嗯", t0: 1.2, t1: 1.5 },
      { word: "去", t0: 1.8, t1: 2.2 },
      { word: "吧", t0: 2.2, t1: 2.6 }
    ];
    const runs = assignWordsToTracks({
      text: "今天。嗯。去吧。",
      words,
      audioSeconds: 3.0,
      timeline: tl,
      offsetS: 0
    });
    expect(runs.map((r) => [r.track, r.text])).toEqual([
      [0, "今天。"],
      [1, "嗯。"],
      [0, "去吧。"]
    ]);
  });

  it("preserves English spacing when slicing mixed CJK/Latin transcripts across speakers", () => {
    const tl = timelineOf([
      { speaker: 0, start: 0.0, end: 1.5 },
      { speaker: 1, start: 1.6, end: 3.0 }
    ]);
    const words: AsrWord[] = [
      { word: "用", t0: 0.1, t1: 0.3 },
      { word: "Open", t0: 0.4, t1: 0.7 },
      { word: "AI", t0: 0.7, t1: 1.0 },
      { word: "好的", t0: 1.8, t1: 2.3 },
      { word: "OK", t0: 2.4, t1: 2.8 }
    ];
    const runs = assignWordsToTracks({
      text: "用 Open AI。好的 OK！",
      words,
      audioSeconds: 3.0,
      timeline: tl,
      offsetS: 0
    });
    expect(runs.map((r) => [r.track, r.text])).toEqual([
      [0, "用 Open AI。"],
      [1, "好的 OK！"]
    ]);
  });

  it("applies stream offsetS when reading the diarizer timeline", () => {
    const tl = timelineOf(
      [
        { speaker: 0, start: 0.0, end: 10.0 },
        { speaker: 1, start: 10.0, end: 13.0 }
      ],
      13.0
    );
    const runs = assignWordsToTracks({
      text: "帮我查电话",
      words: [{ word: "帮我查电话", t0: 0.0, t1: 3.0 }],
      audioSeconds: 3.0,
      timeline: tl,
      offsetS: 10.0
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ track: 1, text: "帮我查电话", overlapS: 3 });
  });

  it("handles missing timeline or missing words array gracefully", () => {
    const noTl = assignWordsToTracks({
      text: "你好",
      words: [{ word: "你好", t0: 0, t1: 1 }],
      audioSeconds: 1.0,
      timeline: null,
      offsetS: 0
    });
    expect(noTl).toEqual([{ track: null, t0: 0, t1: 1.0, text: "你好", overlapS: 0 }]);

    const tl = timelineOf([{ speaker: 2, start: 0, end: 2 }]);
    const noWords = assignWordsToTracks({
      text: "没有词时间戳",
      words: [],
      audioSeconds: 2.0,
      timeline: tl,
      offsetS: 0
    });
    expect(noWords).toEqual([{ track: 2, t0: 0, t1: 2.0, text: "没有词时间戳", overlapS: 2 }]);
  });
});
