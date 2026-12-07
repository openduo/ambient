// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * The judge's camera wording: one section of doctrine and one input-form line, added to a request
 * only when it carries a camera picture. A request without a picture carries neither, so it stays
 * byte-identical to a judge without sight.
 *
 * The text is frozen: tests pin the section's and the line's SHA-256, and any edit is a new
 * wording, never a fix. Lines are kept as written; the section joins them with newlines.
 *
 * `CAMERA_FACES` closes the camera section when the picture went through the face overlay. It is a
 * constant of its own, so the section above stays byte for byte the approved one.
 */

/** The doctrine section, inserted before `## One action decision per input`. */
export const CAMERA_SECTION = [
  "## What the camera shows",
  "",
  "The camera is at the terminal. What it shows is the scene at its capture time, which may differ from the scene now.",
  "",
  "Sight is evidence about address, never a replacement for the words:",
  "- Someone who is speaking and facing you counts as evidence that the line is for you, alongside the evidence above. It is weaker than your name and never enough alone. When nobody else present could be the addressee and the words make sense said to you, treat the line as addressed to you. If someone else is present and the words could be meant for them, it stays open. A person facing you who is not clearly the speaker is no evidence.",
  "- When the words clearly go to another person in the room, the line is not for you, wherever the speaker faces.",
  "- Other people in the room may have their own terminals. Someone facing or speaking toward their own device, not yours, is not addressing you, even when they say your name. Count this only when the picture or observations show a device that is not you; looking away toward nothing in particular is not that evidence.",
  "- Not facing you never cancels evidence from the words. A call to you by name, or any other evidence in the list above, still addresses the line when the speaker looks elsewhere, except as the previous point says.",
  '- When the speaker faces you and the words alone leave it open, none or a brief acknowledgment (`reply`, `reply_kind:"ack"`) is enough; a full handoff is not required. Without facing, nothing changes: no evidence in the words means none. Sight never lowers a line that the words already address to you.',
  "",
  "Sight as content:",
  '- A line addressed to you may ask about something the speaker shows or points at. When the picture or observations literally show the answer, you may answer it yourself (`reply`, `reply_kind:"reflex"`); for this, what the camera shows counts as part of the record. When they do not show it, or the request needs judgment, use ingress.',
  "- What the camera shows is true at its capture time. Answer a question about now from it only when it was captured at the end of the current speech. Say an older observation as what you last saw, and when."
].join("\n");

/** The input-form line for a request carrying one picture, appended to the input-shape list. */
export const CAMERA_IMAGE_LINE =
  "The input also carries the terminal's camera picture, with its capture time.";

/**
 * The face paragraph, appended to the camera section when the picture went through the face
 * overlay (`room.ts`), whether or not it found a face: the system prompt then changes only when
 * the overlay fails, not with every face that enters or leaves the picture.
 */
export const CAMERA_FACES =
  "Faces the system found in the picture are boxed and labelled. `f<n>` is an anonymous face id: the same id is the same face from one picture to the next, and one person may have several ids. `?` marks a face too small or too turned to identify. An id is not a person: use a name for it only when the room notes map that id to a name. Face ids never replace the speaker labels in `rows`.";
