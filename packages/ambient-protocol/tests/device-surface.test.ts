// Copyright 2026 openduo
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  ambientDisplayOf,
  ambientSurfaceOf,
  cereRecordValidationError,
  decodeDisplayHeader,
  encodeDisplayHeader,
  isAmbientDisplay,
  isAmbientVoiceSource,
  isCereDownlinkFrame,
  isCereUplinkFrame,
  isEdgeUplinkFrame,
  type AmbientScreen
} from "../src/index";

/**
 * A standalone terminal pairs to the room itself, with no phone in between: it declares its voice
 * messages as `device` and its screen by what it can show. Both are additive, so every value an
 * older client sends must stay valid.
 */

const NAMED = ["phone_awake", "phone", "passport", "later"] as const;
const SCREEN: AmbientScreen = { width_px: 466, height_px: 466, format: "plain", scroll: true };

/** Screens an edge must not be able to declare: each breaks exactly one rule. */
const MALFORMED: [string, unknown][] = [
  ["a fractional width", { ...SCREEN, width_px: 466.5 }],
  ["a zero width", { ...SCREEN, width_px: 0 }],
  ["a negative height", { ...SCREEN, height_px: -1 }],
  ["a string height", { ...SCREEN, height_px: "466" }],
  ["an infinite width", { ...SCREEN, width_px: Infinity }],
  ["a missing width", { height_px: 466, format: "plain", scroll: true }],
  ["an unknown format", { ...SCREEN, format: "html" }],
  ["a missing format", { width_px: 466, height_px: 466, scroll: true }],
  ["a numeric scroll", { ...SCREEN, scroll: 1 }],
  ["a string scroll", { ...SCREEN, scroll: "true" }],
  ["an array", [466, 466, "plain", true]],
  ["null", null],
  ["an unknown name", "watch"]
];

describe("voice source", () => {
  it("accepts device beside the legacy sources and nothing else", () => {
    for (const source of ["passport", "phone", "device"]) {
      expect(isAmbientVoiceSource(source)).toBe(true);
    }
    for (const source of ["Device", "watch", "", undefined, 1]) {
      expect(isAmbientVoiceSource(source)).toBe(false);
    }
  });

  it("lets a device voice message reach the cerebellum", () => {
    const part = {
      ev: "voice_message",
      id: "m-1",
      part: 0,
      last: true,
      packets: ["AQID"],
      at: "2026-10-12T08:00:00.000Z",
      source: "device"
    };
    expect(isCereUplinkFrame(part)).toBe(true);
    expect(isCereUplinkFrame({ ...part, source: "speaker" })).toBe(false);
  });

  it("accepts a device row and names every source when refusing an unknown one", () => {
    const row = { text: "几点开会", kind: "typed", voice_source: "device" };
    expect(isCereDownlinkFrame({ ev: "imlog", entries: [row] })).toBe(true);
    expect(
      cereRecordValidationError({ ev: "imlog", entries: [{ ...row, voice_source: "watch" }] })
    ).toBe('entries[0].voice_source must be "passport", "phone" or "device" when present');
  });
});

describe("display", () => {
  it("keeps every named display valid and unchanged", () => {
    for (const name of NAMED) {
      expect(isAmbientDisplay(name)).toBe(true);
      expect(ambientDisplayOf(name)).toBe(name);
    }
  });

  it("accepts a screen with either format and either scroll", () => {
    for (const format of ["plain", "markdown"] as const) {
      for (const scroll of [true, false]) {
        const screen = { width_px: 480, height_px: 640, format, scroll };
        expect(ambientDisplayOf(screen)).toEqual(screen);
      }
    }
  });

  it.each(MALFORMED)("refuses a screen with %s", (_why, display) => {
    expect(isAmbientDisplay(display)).toBe(false);
  });

  /** As with frames and the place header, unknown keys are ignored so the shape can grow. */
  it("drops a screen's unknown keys instead of refusing them", () => {
    expect(ambientDisplayOf({ ...SCREEN, model: "s3-round", dpi: 326 })).toEqual(SCREEN);
  });
});

describe("surface frame", () => {
  it("accepts a screen and every named display", () => {
    expect(isEdgeUplinkFrame({ type: "surface", display: SCREEN, spoken: true })).toBe(true);
    for (const name of NAMED) {
      expect(isEdgeUplinkFrame({ type: "surface", display: name, spoken: false })).toBe(true);
    }
  });

  it.each(MALFORMED)("refuses a frame whose screen has %s", (_why, display) => {
    expect(isEdgeUplinkFrame({ type: "surface", display, spoken: true })).toBe(false);
  });

  it("copies only the known fields of a frame", () => {
    const frame = { type: "surface", display: { ...SCREEN, extra: 1 }, spoken: false };
    expect(ambientSurfaceOf(frame)).toEqual({ display: SCREEN, spoken: false });
    expect(ambientSurfaceOf({ display: "passport", spoken: true })).toEqual({
      display: "passport",
      spoken: true
    });
    expect(ambientSurfaceOf({ display: SCREEN, spoken: "true" })).toBeNull();
  });
});

describe("display header", () => {
  it("carries a named display as itself and a screen as compact JSON", () => {
    for (const name of NAMED) {
      expect(encodeDisplayHeader(name)).toBe(name);
      expect(decodeDisplayHeader(name)).toBe(name);
    }
    const raw = encodeDisplayHeader(SCREEN);
    expect(raw).toBe('{"width_px":466,"height_px":466,"format":"plain","scroll":true}');
    expect(decodeDisplayHeader(raw)).toEqual(SCREEN);
  });

  it.each(MALFORMED)("refuses a header whose screen has %s", (_why, display) => {
    expect(decodeDisplayHeader(JSON.stringify(display))).toBeNull();
  });

  it("refuses text that is neither a named display nor a screen", () => {
    for (const raw of ["", "{", '"phone"', "Phone", "phone, passport"]) {
      expect(decodeDisplayHeader(raw)).toBeNull();
    }
  });
});
