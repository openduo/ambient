// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * Put one camera picture into a judge request.
 *
 * Three edits, nothing else:
 * 1. the image input-form line becomes the last bullet of the input-shape list, right before
 *    `## Who is this utterance addressed to`;
 * 2. the camera section goes right before `## One action decision per input`, closed by the face
 *    paragraph when the picture went through the face overlay;
 * 3. one user message, `[CAMERA]` and the capture time followed by the picture, goes right before
 *    the `[CURRENT INPUT]` message.
 *
 * A request without a picture is never passed through here, so it stays byte-identical to a judge
 * without sight.
 */

import type {
  JudgeMessage,
  JudgePictureMessage,
  JudgeRequestMessage
} from "../understand/session/client";
import { CAMERA_FACES, CAMERA_IMAGE_LINE, CAMERA_SECTION } from "./wording-text";

export { CAMERA_FACES, CAMERA_IMAGE_LINE, CAMERA_SECTION };

const ADDRESS_HEADING = "\n\n## Who is this utterance addressed to\n";
const DECISION_HEADING = "\n\n## One action decision per input\n";

/**
 * A picture as the request carries it. `at` is its capture time, ms since the epoch. `faces`: the
 * picture went through the face overlay, so its faces carry labels and the face paragraph applies.
 */
export type RequestPicture = { at: number; mime: string; base64: string; faces?: true };

/**
 * The capture time as the judge reads it: the room clock (this host's local time) to a tenth of a
 * second, `HH:MM:SS.d`. Row times in the request use the same clock to the second.
 */
export function cameraClock(ms: number): string {
  const d = new Date(ms);
  const tenth = Math.floor((((ms % 1000) + 1000) % 1000) / 100);
  return `${d.toTimeString().slice(0, 8)}.${tenth}`;
}

/**
 * The system prompt with the image input line and the camera section, closed by the face paragraph
 * when `faces`. Throws on a foreign prompt.
 */
export function systemWithCamera(system: string, faces = false): string {
  if (count(system, ADDRESS_HEADING) !== 1 || count(system, DECISION_HEADING) !== 1) {
    throw new Error("judge system prompt lacks the headings the camera wording is placed by");
  }
  const [head, rest] = split(system, ADDRESS_HEADING);
  // The input-shape list must end right before the address section, or the line would land in prose.
  if (!head.split("\n").at(-1)!.startsWith("- ")) {
    throw new Error(
      "judge system prompt: the input-shape list does not end before the address section"
    );
  }
  const withLine = `${head}\n- ${CAMERA_IMAGE_LINE}${ADDRESS_HEADING}${rest}`;
  const [before, after] = split(withLine, DECISION_HEADING);
  const section = faces ? `${CAMERA_SECTION}\n\n${CAMERA_FACES}` : CAMERA_SECTION;
  return `${before}\n\n${section}${DECISION_HEADING}${after}`;
}

/** The request's messages with one camera picture added. The input array is not changed. */
export function withCamera(
  messages: readonly JudgeMessage[],
  picture: RequestPicture
): JudgeRequestMessage[] {
  const system = messages[0];
  const current = messages.at(-1);
  if (system?.role !== "system" || typeof system.content !== "string") {
    throw new Error("judge request does not start with a system message");
  }
  if (current?.role !== "user" || typeof current.content !== "string") {
    throw new Error("judge request does not end with the current input");
  }
  const camera: JudgePictureMessage = {
    role: "user",
    content: [
      { type: "text", text: `[CAMERA]\n[${cameraClock(picture.at)}]` },
      {
        type: "image_url",
        image_url: { url: `data:${picture.mime};base64,${picture.base64}` }
      }
    ]
  };
  return [
    { role: "system", content: systemWithCamera(system.content, picture.faces === true) },
    ...messages.slice(1, -1),
    camera,
    current
  ];
}

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

function split(text: string, part: string): [string, string] {
  const at = text.indexOf(part);
  return [text.slice(0, at), text.slice(at + part.length)];
}
