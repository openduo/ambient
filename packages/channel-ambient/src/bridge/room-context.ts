// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

import type {
  AmbientAttachment,
  AmbientAttachmentName,
  AmbientNamedDisplay,
  AmbientPlace,
  AmbientScreen,
  AmbientSurface,
  AmbientVoiceSource
} from "@openduo/ambient-protocol";
/** Build the room context prefix from channel-owned records and ingress watermarks. */

export type RoomContextRow = {
  at?: string | null;
  speaker?: string | null;
  kind?: string;
  text?: string;
  truncated?: boolean;
  /** Never spoken in the room: not part of what was said. */
  unspoken?: boolean;
  attachments?: AmbientAttachmentName[];
  voice_source?: AmbientVoiceSource;
};

export type RoomContextInput = {
  file: string;
  /** Absolute path to the raw transcript; never inlined. */
  raw: string;
  rows: readonly RoomContextRow[];
  /** Previous ingress time; null falls back to the most recent non-human row. */
  since: string | null;
};

// Keep the same inline gate as Feishu group context.
const INLINE_MAX_ROWS = 8;
const INLINE_MAX_CHARS = 5_000;
const INLINE_MAX_SPAN_MS = 3 * 60 * 60 * 1_000;

/**
 * Format an epoch timestamp as ISO-8601 in the host's local timezone (`YYYY-MM-DDTHH:MM:SS.sss±HH:MM`,
 * or `Z` when the local offset is UTC). Keeps standard ISO-8601 parsing while letting the brain
 * read wall-clock local time directly without converting from UTC.
 */
export function formatLocalIso(ms: number): string {
  const d = new Date(ms);
  const offsetMin = -d.getTimezoneOffset();
  if (offsetMin === 0) return d.toISOString();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/**
 * Channel-injected `<ambient-*>` block at line start: if the brain misses EOS and hallucinates a
 * next-turn protocol block in its reply, truncate cleanly before it so internal XML never reaches
 * TTS or the room transcript. Inline mentions such as `` `<ambient-camera>` `` are unaffected.
 */
const LEAKED_PROTOCOL_TAG = /(?:^|\n)[ \t]*(<ambient-[a-z-]+)(?:\s|\/?>)/;
const LEAKED_PROTOCOL_TAIL =
  /(?:^|\n)[ \t]*<(?:$|a(?:m(?:b(?:i(?:e(?:n(?:t(?:-[a-z-]*)?)?)?)?)?)?)?$)/;

export type SanitizedBrainText = {
  text: string;
  truncated: boolean;
  tag: string | null;
};

/** Cut any missed-EOS `<ambient-*>` protocol block starting on its own line. */
export function stripLeakedProtocolTags(text: string): SanitizedBrainText {
  const m = LEAKED_PROTOCOL_TAG.exec(text);
  if (!m) return { text, truncated: false, tag: null };
  return {
    text: text.slice(0, m.index).trimEnd(),
    truncated: true,
    tag: m[1] ?? null
  };
}

/**
 * Streaming-safe prefix of `raw`: truncates at a complete leaked `<ambient-*>` block, and holds
 * back only an incomplete line-start `<ambient...` prefix at the very tail until the next chunk
 * confirms whether it is a leaked protocol tag.
 */
export function safeStreamingBrainPrefix(raw: string): SanitizedBrainText {
  const cut = stripLeakedProtocolTags(raw);
  if (cut.truncated) return cut;
  const tail = LEAKED_PROTOCOL_TAIL.exec(raw);
  if (!tail) return cut;
  return { text: raw.slice(0, tail.index), truncated: false, tag: null };
}

/** Shared XML attribute escaper for every ingress block. */
export function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Break every occurrence of a block's closing sequence inside untrusted text, so the text cannot end
 * the block it sits in. The sequence's first character becomes its numeric character reference;
 * text without the sequence comes back unchanged, byte for byte. Matching ignores case.
 */
export function neutralizeClosing(text: string, closing: string): string {
  // A tag closer also matches with whitespace before its `>`, which parsers and models accept.
  const tag = closing.endsWith(">");
  const head = tag ? closing.slice(0, -1) : closing;
  const pattern = new RegExp(
    head.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + (tag ? "\\s*>" : ""),
    "gi"
  );
  const reference = `&#${closing.codePointAt(0)};`;
  return text.replace(pattern, (found) => reference + found.slice(1));
}

const ROOM_CONTEXT_CLOSE = "</ambient-room-context>";

export function buildRoomNotesBlock(notesPath: string): string {
  return [
    `<ambient-room-notes path="${escapeXmlAttribute(notesPath)}">`,
    "This room's long-term knowledge is the file at path; write and edit it there.",
    "The file may not exist yet: that only means the room has no long-term knowledge yet, not an error.",
    "</ambient-room-notes>"
  ].join("\n");
}

export function buildTenantNotesBlock(notesPath: string): string {
  return [
    `<ambient-tenant-notes path="${escapeXmlAttribute(notesPath)}">`,
    "Who a face number is, shared by every room of this tenant, is the file at path; write and edit it there.",
    "Voice numbers do not go there: they belong to the room notes.",
    "The file may not exist yet: that only means nobody has been recognised yet, not an error.",
    "</ambient-tenant-notes>"
  ].join("\n");
}

function ms(at?: string | null): number | null {
  if (!at) return null;
  const t = Date.parse(at);
  return Number.isNaN(t) ? null : t;
}

/** `45s` / `4m` / `3h12m` — coarse on purpose: the brain reads it to judge scale, not to compute. */
function span(fromMs: number, toMs: number): string {
  const total = Math.max(0, Math.round((toMs - fromMs) / 1_000));
  if (total < 60) return `${total}s`;
  const minutes = Math.round(total / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/**
 * Without an ingress watermark, use the latest non-human row so restart does not inline the whole
 * day by default. Rows never spoken (an answer shown on screens only, or dropped before it played)
 * are not what was said in the room: they set the watermark but are left out.
 */
function unseen(input: RoomContextInput): RoomContextRow[] {
  const rows = input.rows.filter(
    // Files Duoduo sent are a row with no text; the brain already knows what it sent.
    (row) =>
      (row.text ?? "").trim() || row.truncated || (row.kind === "typed" && row.attachments?.length)
  );
  const watermark =
    ms(input.since) ??
    rows.reduce<number | null>(
      (latest, row) => (row.kind && row.kind !== "human" ? (ms(row.at) ?? latest) : latest),
      null
    );
  return rows.filter((row) => {
    if (row.unspoken) return false;
    if (watermark === null) return true;
    const at = ms(row.at);
    return at === null || at > watermark;
  });
}

export function buildRoomContext(input: RoomContextInput): string {
  const rows = unseen(input);
  const stamps = rows.map((row) => ms(row.at)).filter((t): t is number => t !== null);
  const first = stamps.length ? Math.min(...stamps) : null;
  const last = stamps.length ? Math.max(...stamps) : null;
  const body = rows
    .map((row) => {
      const text = neutralizeClosing((row.text ?? "").trim(), ROOM_CONTEXT_CLOSE);
      const content = row.truncated
        ? text
          ? `[playback interrupted; the text below is the estimated played part] ${text}`
          : "[playback interrupted; played text unknown]"
        : text;
      if (row.kind === "typed") {
        const files = row.attachments?.map((a) => a.name).join(", ") ?? "";
        const voice = row.voice_source ? ` voice="${escapeXmlAttribute(row.voice_source)}"` : "";
        return `<typed${voice}${files ? ` files="${escapeXmlAttribute(files)}"` : ""}>${neutralizeClosing(content, "</typed>")}</typed>`;
      }
      return `${neutralizeClosing(row.speaker ?? "?", ROOM_CONTEXT_CLOSE)}: ${content}`;
    })
    .join("\n");

  const inline =
    rows.length > 0 &&
    rows.length <= INLINE_MAX_ROWS &&
    body.length <= INLINE_MAX_CHARS &&
    (first === null || last === null || last - first <= INLINE_MAX_SPAN_MS);

  const attrs = [
    `file="${escapeXmlAttribute(input.file)}"`,
    `raw="${escapeXmlAttribute(input.raw)}"`,
    `rows="${rows.length}"`,
    ...(first !== null && last !== null
      ? [
          `time_span="${span(first, last)}"`,
          `first_at="${escapeXmlAttribute(formatLocalIso(first))}"`,
          `last_at="${escapeXmlAttribute(formatLocalIso(last))}"`
        ]
      : []),
    'order="chronological"'
  ];

  // The kind doctrine explains the block, so it carries no legend. Nothing new: the tag alone
  // still names the record.
  const open = `<ambient-room-context ${attrs.join(" ")}`;
  if (!rows.length) return `${open}/>`;
  return [
    `${open}>`,
    inline
      ? body
      : `The room said ${rows.length} lines, too many to include here; if the background may matter, read the tail of file before answering.`,
    "</ambient-room-context>"
  ].join("\n");
}

const VOICE_SOURCE_PHRASE: Record<AmbientVoiceSource, string> = {
  passport: "on the pocket device, by holding its talk button",
  phone: "into the phone app",
  device: "on a standalone device, by pressing its talk button"
};

/**
 * A voice note: speech a person addressed to the brain by a deliberate press, transcribed by the
 * room's ear. It took the typed path, so the judge never ran; the address is a fact, and the only
 * uncertainty left is the recognition itself.
 */
export function buildVoiceNoteBlock(at: string, text: string, source: AmbientVoiceSource): string {
  return [
    `<ambient-voice-note at="${escapeXmlAttribute(at)}" source="${escapeXmlAttribute(source)}">`,
    `Spoken to you ${VOICE_SOURCE_PHRASE[source]}, not overheard in the room; it is addressed to you.`,
    "The text is speech recognition output and may contain misheard words: if the request is unclear, ask.",
    "",
    neutralizeClosing(text, "</ambient-voice-note>"),
    "</ambient-voice-note>"
  ].join("\n");
}

const SURFACE_DISPLAY_LINE: Record<AmbientNamedDisplay, string> = {
  phone_awake:
    "The user is looking at the phone app with the screen kept on. Markdown renders fully: headings, lists, tables, code.",
  phone:
    "The phone app is open. Markdown renders fully; the screen may lock soon, so put the key point first.",
  passport:
    "The user will read this reply on the pocket device's small screen (240x320, about 7 lines visible, scrolled with buttons). It shows plain text only: markdown symbols appear literally. Keep it short.",
  later:
    "The user is not looking at a screen now and will read this in the phone app later, starting from a notification preview. Markdown renders; put the key point in the first sentence."
};

/** A screen by what it can show; no product name, so a new device needs no new branch. */
function screenLine(screen: AmbientScreen): string {
  return [
    `The user will read this reply on a screen of ${screen.width_px}x${screen.height_px} pixels.`,
    screen.format === "markdown"
      ? "Markdown renders: headings, lists, tables, code."
      : "It shows plain text only: markdown symbols appear literally.",
    screen.scroll
      ? "Longer text scrolls; put the key point first."
      : "It does not scroll: text beyond one screen is not seen, so keep it short."
  ].join(" ");
}

/** Where the reply will be read and whether it will be heard, as the sending edge reported it. */
export function buildSurfaceBlock(surface: AmbientSurface): string {
  const { display } = surface;
  const named = typeof display === "string";
  return [
    `<ambient-surface display="${named ? display : "screen"}" spoken="${surface.spoken}">`,
    named ? SURFACE_DISPLAY_LINE[display] : screenLine(display),
    ...(surface.spoken
      ? ["The reply is also read aloud, so write sentences that still make sense when heard."]
      : []),
    "</ambient-surface>"
  ].join("\n");
}

/** One answer in a playback report, as `<ambient-playback>` lists it. */
export type PlaybackLine =
  | {
      kind: "interrupted";
      /** The answer's words. */
      text: string;
      /** What was heard of them; absent when nothing is known about it. */
      heard?: string;
      /** The boundary is one the speech reported, not an estimate from playback progress. */
      exact?: boolean;
      /** Still being written when it stopped: the text is its words so far. */
      partial?: boolean;
    }
  | { kind: "skipped"; text: string; partial?: boolean };

/**
 * What a barge_in asks of the brain, for a room whose doctrine predates the block; the doctrine's
 * playback item says the same.
 */
const BARGE_IN_LINE =
  'With no input after this report, call Skip: words meant for you come as the next input, and the person may still be talking. When the input with this report is for you, answer it. When it is room talk not meant for you, do not answer the talk, but say the unheard part once, worded to be understood after the pause, so the room hears your whole answer. Do not call Skip in that turn: a Skip takes back what the turn wrote. The reminder\'s "end the turn with Skip and say nothing" is about the talk, not about your stopped answer. Do this once: when the stopped answer was itself such a resumption, or the unheard part adds nothing the room needs, call Skip as your first action.';

/**
 * A playback report: the room did not hear what the brain wrote, and why. The kind doctrine
 * explains the block; a room whose doctrine predates it (`explain`) gets the explanation in the
 * block itself.
 */
export function buildPlaybackBlock(input: {
  reason: string;
  lines: readonly PlaybackLine[];
  explain: boolean;
}): string {
  const lines = input.lines.map((line) => {
    const partial = line.partial ? ` partial="true"` : "";
    if (line.kind === "skipped")
      return `<tts_skipped unheard="${escapeXmlAttribute(line.text)}"${partial}/>`;
    if (line.heard === undefined)
      return `<tts_interrupted text="${escapeXmlAttribute(line.text)}"${partial}/>`;
    const rest = line.text.startsWith(line.heard)
      ? ` unheard="${escapeXmlAttribute(line.text.slice(line.heard.length))}"`
      : ` text="${escapeXmlAttribute(line.text)}"`;
    const estimated = line.exact ? "" : ` estimated="true"`;
    return `<tts_interrupted heard="${escapeXmlAttribute(line.heard)}"${rest}${estimated}${partial}/>`;
  });
  const open = `<ambient-playback reason="${escapeXmlAttribute(input.reason)}"`;
  const explanation = input.explain
    ? [
        "Your speech stopped before the room heard all of it, and reason says why: hush, someone told you to stop; barge_in, someone spoke over you; newer_answer, your own newer answer took its place; speech_failed, speech synthesis failed, so do not try to speak it again; device_lost, the device playing you went away; cerebellum_lost, the link to speech dropped.",
        'tts_interrupted is an answer cut while it played: heard is what was played and unheard the rest; estimated="true" marks a boundary estimated from playback progress; text alone means nothing is known about what was heard; partial="true" marks an answer still being written when it stopped, so its text ends there. tts_skipped is an answer that was never played.',
        "This is a playback report, not a request. With no input after it, nobody asked anything new, and you may call Skip.",
        ...(lines.length
          ? [
              "Some answers were not played: judge from the context whether they should still be said. Say what still matters now, or let them go. Never repeat what was heard."
            ]
          : []),
        ...(input.reason === "barge_in" ? [BARGE_IN_LINE] : [])
      ]
    : [];
  if (!lines.length && !explanation.length) return `${open}/>`;
  return [`${open}>`, ...lines, ...explanation, "</ambient-playback>"].join("\n");
}

const PLACE_CLOSE = "</ambient-place>";

/**
 * Where the user's phone says they arrived, as the edge reported it. The time is the wall-clock
 * time in the timestamp's own offset, which is the phone's local time; the names stay as sent.
 */
export function buildPlaceBlock(place: AmbientPlace): string {
  const name = (value: string): string => neutralizeClosing(value, PLACE_CLOSE);
  // The protocol admits only `YYYY-MM-DDTHH:MM…` with an offset, so this always matches there.
  const clock = /T(\d{2}:\d{2})/.exec(place.arrived)?.[1] ?? place.arrived;
  return [
    `<ambient-place arrived="${escapeXmlAttribute(place.arrived)}">`,
    `The user's phone reports they arrived near ${name(place.name)} (${name(place.area)}) at ${clock} and stayed there.`,
    ...(place.previous
      ? [`Before that they were near ${name(place.previous.name)} (${name(place.previous.area)}).`]
      : []),
    "The position is approximate and the name comes from the phone's map service. Use it when the request depends on where the user is; do not comment on it otherwise.",
    PLACE_CLOSE
  ].join("\n");
}

export function buildTypedBlock(
  at: string,
  text: string,
  attachments: readonly AmbientAttachment[] = []
): string {
  return [
    `<ambient-typed at="${escapeXmlAttribute(at)}" attachments="${attachments.length}">`,
    "Typed, not spoken.",
    ...(attachments.length
      ? [
          'Any path="..." line below is a local file you can read directly with your Read tool.',
          "attachments:",
          ...attachments.map(
            (a) =>
              `- path="${escapeXmlAttribute(a.path)}" mime="${escapeXmlAttribute(a.mime)}" name="${escapeXmlAttribute(a.name)}"`
          )
        ]
      : []),
    "",
    neutralizeClosing(text, "</ambient-typed>"),
    "</ambient-typed>"
  ].join("\n");
}

/**
 * The camera picture of this turn: attached, labelled with face ids, and the raw picture's path for
 * detail. The kind doctrine explains the block; a room whose doctrine predates it (`explain`) gets
 * the explanation in the block itself.
 */
export function buildCameraBlock(input: {
  /** Capture time, ms since the epoch. */
  at: number;
  /** The same moment at full resolution, unlabelled; null when the channel did not keep it. */
  raw: string | null;
  /** Neither the kind doctrine nor the room's descriptor mentions `<ambient-camera>`. */
  explain: boolean;
}): string {
  const attrs = [
    `at="${escapeXmlAttribute(formatLocalIso(input.at))}"`,
    ...(input.raw ? [`raw="${escapeXmlAttribute(input.raw)}"`] : [])
  ];
  if (!input.explain) return `<ambient-camera ${attrs.join(" ")}/>`;
  return [
    `<ambient-camera ${attrs.join(" ")}>`,
    "The attached picture is the room camera at that time, scaled down.",
    "Faces the cerebellum found are boxed and labelled: f<n> is an anonymous face id, and ? is a face too small or too turned to identify.",
    ...(input.raw
      ? [
          "raw is the same moment at full resolution, without labels: read it with your Read tool when you need detail."
        ]
      : []),
    "</ambient-camera>"
  ].join("\n");
}

/**
 * Facts about one input that only mouth mode gives: what the brain could not know from the input
 * alone. Each fact is one sentence; times are UTC.
 */
export const inputFact = {
  whileWorking: (since: number): string =>
    `This input arrived while you were working on an earlier input (since ${clockOf(since)} UTC).`,
  reportOnly: "This is only a playback report; nobody spoke.",
  fast: "This was handed to you before the room judge ruled whether it was for you.",
  ruledOut: (handedAt: number): string =>
    `The room judge ruled that the room talk handed to you at ${clockOf(handedAt)} UTC was not for you. ` +
    "If you have not written anything for it yet, end your turn with Skip. " +
    "If you already wrote something, it is said: do nothing more about it."
};

/** HH:MM:SS of a time, UTC. */
function clockOf(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}

/** The facts of one input, in the prefix before it. */
export function buildInputFactsBlock(facts: readonly string[]): string {
  return ["<ambient-input-facts>", ...facts, "</ambient-input-facts>"].join("\n");
}
