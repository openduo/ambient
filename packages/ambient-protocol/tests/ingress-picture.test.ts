// Copyright 2026 openduo
// SPDX-License-Identifier: Apache-2.0

/**
 * ── The picture an ingress carries to the brain ──
 *
 * The cerebellum announces it on the ingress (`picture_follows`) and sends it in its own frame
 * right after (`ingress_picture`); the channel checks the picture by itself, so a damaged one is
 * dropped alone.
 */
import { describe, expect, it } from "vitest";

import { isAmbientIngressPicture, isCereDownlinkFrame } from "../src/index";

describe("the picture an ingress carries to the brain", () => {
  const INGRESS = {
    ev: "action",
    action: "ingress",
    utt_id: "u1",
    text: "look at this",
    why: "named"
  };
  const PICTURE = { at: 1_761_800_000_000, mime: "image/jpeg", data: "/9j/AAAA" };

  it("is announced on the ingress, which stays the ingress it always was", () => {
    expect(isCereDownlinkFrame(INGRESS)).toBe(true);
    expect(isCereDownlinkFrame({ ...INGRESS, picture_follows: true })).toBe(true);
    // Not checked here: a damaged announcement must not drop the ingress.
    expect(isCereDownlinkFrame({ ...INGRESS, picture_follows: "yes" })).toBe(true);
  });

  it("follows in its own frame, which passes on whatever the picture, so the turn is not held", () => {
    const frame = { ev: "ingress_picture", utt_id: "u1", picture: PICTURE };
    expect(isCereDownlinkFrame(frame)).toBe(true);
    expect(isCereDownlinkFrame({ ...frame, picture: "damaged" })).toBe(true);
    // The same utt_id test as the ingress it follows: any ingress that can announce one can get it.
    for (const uttId of ["", "u1"]) {
      expect(isCereDownlinkFrame({ ...INGRESS, utt_id: uttId })).toBe(true);
      expect(isCereDownlinkFrame({ ...frame, utt_id: uttId })).toBe(true);
    }
    expect(isCereDownlinkFrame({ ...frame, utt_id: 1 })).toBe(false);
    expect(isCereDownlinkFrame({ ev: "ingress_picture", picture: PICTURE })).toBe(false);
  });

  it("is a JPEG with its capture time, in base64", () => {
    expect(isAmbientIngressPicture(PICTURE)).toBe(true);
    for (const bad of [
      undefined,
      null,
      "picture",
      { ...PICTURE, at: "now" },
      { ...PICTURE, at: Number.NaN },
      { ...PICTURE, mime: "image/png" },
      { ...PICTURE, data: "" },
      { ...PICTURE, data: "not base64!" },
      { at: PICTURE.at, mime: PICTURE.mime }
    ]) {
      expect(isAmbientIngressPicture(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});
