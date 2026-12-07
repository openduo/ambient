// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── The camera wording in a judge request ──
 *
 * The wording is frozen text placed in one fixed way, so that judge evaluations using it stay
 * comparable. These cells pin both: the text by its digest, and the placement by an independent
 * port of the reference renderer and by the digest of the system prompt it produced.
 */
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  CAMERA_FACES,
  CAMERA_IMAGE_LINE,
  CAMERA_SECTION,
  cameraClock,
  systemWithCamera,
  withCamera
} from "../../src/sight/wording";
import { buildCarrier } from "../../src/understand/session/carrier";
import { buildSessionSystemPrompt } from "../../src/understand/session/prompt";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** `visual-wording.frozen.json` (frozen 2026-10-28). */
const SECTION_SHA256 = "3e9d36b8d326c4583c7a29e17bc50394bd892824fd46bed3fa380dac2188c16d";
const IMAGE_LINE_SHA256 = "abe30cf8c2292432a7a387b4f1db8d69f920d222058f5870b09a424cae50bdbe";
/** The judge's system prompt the wording was frozen against, and that prompt with the wording. */
const REFERENCE_SYSTEM_SHA256 = "393f7022aa24d7fd31b47b303b2d28340b997fd5141f8754d7a948e07497faa4";
const REFERENCE_WITH_CAMERA_SHA256 =
  "cc5ead8ecdfe7c872bd64e923cd9255008c1e7710386b94e43b429c2f92ade29";
/** The face paragraph, frozen like the wording above: an edit is a new wording. */
const FACES_SHA256 = "bf7fefc4e7327ff29737502c95c3ae08ee34d88557721f3a5945e786c0de011a";

/** The reference renderer's `system_with`, ported line for line as an oracle. */
function referenceSystemWith(system: string, line: string, section: string): string {
  const who = "\n\n## Who is this utterance addressed to\n";
  const next = "\n\n## One action decision per input\n";
  const [head, rest] = [
    system.slice(0, system.indexOf(who)),
    system.slice(system.indexOf(who) + who.length)
  ];
  const withLine = head + "\n- " + line + who + rest;
  const at = withLine.indexOf(next);
  return withLine.slice(0, at) + "\n\n" + section + next + withLine.slice(at + next.length);
}

describe("the frozen text", () => {
  it("is the approved section and image input line, byte for byte", () => {
    expect(sha(CAMERA_SECTION)).toBe(SECTION_SHA256);
    expect(sha(CAMERA_IMAGE_LINE)).toBe(IMAGE_LINE_SHA256);
  });
});

describe("placing it in the system prompt", () => {
  const prompt = buildSessionSystemPrompt();

  it("matches the reference renderer", () => {
    expect(systemWithCamera(prompt)).toBe(
      referenceSystemWith(prompt, CAMERA_IMAGE_LINE, CAMERA_SECTION)
    );
  });

  it("sends exactly the reference system prompt, while the judge's prompt is the reference one", () => {
    if (sha(prompt) !== REFERENCE_SYSTEM_SHA256) return;
    expect(sha(systemWithCamera(prompt))).toBe(REFERENCE_WITH_CAMERA_SHA256);
  });

  it("adds the two pieces and nothing else", () => {
    const placed = systemWithCamera(prompt);
    expect(placed.length).toBe(
      prompt.length +
        "\n- ".length +
        CAMERA_IMAGE_LINE.length +
        "\n\n".length +
        CAMERA_SECTION.length
    );
    expect(placed).toContain(`\n- ${CAMERA_IMAGE_LINE}\n\n## Who is this utterance addressed to\n`);
    expect(placed).toContain(`${CAMERA_SECTION}\n\n## One action decision per input\n`);
  });

  it("refuses a prompt without its headings rather than guessing a place", () => {
    expect(() => systemWithCamera("a prompt without the headings")).toThrow("headings");
  });
});

describe("the face paragraph", () => {
  const prompt = buildSessionSystemPrompt();

  it("is its own text, pinned, and leaves the approved section byte for byte", () => {
    expect(sha(CAMERA_FACES)).toBe(FACES_SHA256);
    expect(sha(CAMERA_SECTION)).toBe(SECTION_SHA256);
    expect(CAMERA_FACES).toContain("`f<n>`");
    expect(CAMERA_FACES).toContain("`?`");
    expect(CAMERA_FACES).toContain("room notes");
  });

  it("closes the camera section only for a picture that went through the face overlay", () => {
    expect(systemWithCamera(prompt, false)).toBe(systemWithCamera(prompt));
    const placed = systemWithCamera(prompt, true);
    expect(placed).toBe(
      systemWithCamera(prompt).replace(CAMERA_SECTION, `${CAMERA_SECTION}\n\n${CAMERA_FACES}`)
    );
    expect(placed.length).toBe(
      systemWithCamera(prompt).length + "\n\n".length + CAMERA_FACES.length
    );
    expect(placed).toContain(
      `${CAMERA_SECTION}\n\n${CAMERA_FACES}\n\n## One action decision per input\n`
    );
  });

  it("rides the request's system prompt when the picture says so", () => {
    const messages = buildCarrier({
      systemPrompt: prompt,
      knowledge: "[NOTES]\n(none)",
      narrative: "[HISTORY]\n[10:00:00] V1: 早",
      current: "[10:00:05] V1: 多多"
    });
    const picture = { at: 0, mime: "image/jpeg", base64: "AAAA" };
    expect(withCamera(messages, picture)[0]).toEqual({
      role: "system",
      content: systemWithCamera(prompt)
    });
    expect(withCamera(messages, { ...picture, faces: true })[0]).toEqual({
      role: "system",
      content: systemWithCamera(prompt, true)
    });
  });
});

describe("the camera message", () => {
  const messages = buildCarrier({
    systemPrompt: buildSessionSystemPrompt(),
    knowledge: "[NOTES]\n(none)",
    narrative: "[HISTORY]\n[10:00:00] V1: 早",
    current: "[10:00:05] V1: 多多"
  });
  const picture = {
    at: Date.parse("2026-10-29T02:03:04.567Z"),
    mime: "image/jpeg",
    base64: "AAAA"
  };

  it("goes right before the current input, with the capture time and the picture", () => {
    const out = withCamera(messages, picture);
    expect(out).toHaveLength(messages.length + 1);
    expect(out.slice(1, -2)).toEqual(messages.slice(1, -1));
    expect(out.at(-1)).toEqual(messages.at(-1));
    expect(out.at(-2)).toEqual({
      role: "user",
      content: [
        { type: "text", text: `[CAMERA]\n[${cameraClock(picture.at)}]` },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } }
      ]
    });
    expect(out[0]).toEqual({
      role: "system",
      content: systemWithCamera(buildSessionSystemPrompt())
    });
  });

  it("leaves the request it was given unchanged", () => {
    const before = JSON.stringify(messages);
    withCamera(messages, picture);
    expect(JSON.stringify(messages)).toBe(before);
  });

  it("reads the capture time on the room clock to a tenth of a second", () => {
    const ms = Date.parse("2026-10-29T02:03:04.567Z");
    expect(cameraClock(ms)).toBe(`${new Date(ms).toTimeString().slice(0, 8)}.5`);
    expect(cameraClock(ms)).toMatch(/^\d\d:\d\d:\d\d\.\d$/);
  });
});
