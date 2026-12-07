// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/** Read the shipped kind configuration in place: once installed it is the room's own file, edited by its owner and never overwritten. */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readSightCacheConfig, SIGHT_CACHE_DEFAULTS } from "../src/bridge/sight-cache";
import { parseFrontmatter } from "../src/server/config-load";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MD = readFileSync(path.join(PKG_ROOT, "config", "ambient.md"), "utf8");

function splitFrontmatter(raw: string): { frontmatter: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m)
    throw new Error("config/ambient.md has no frontmatter, so the whole kind config is inert");
  return { frontmatter: m[1], body: m[2] };
}

/** The daemon strips HTML comments out of the body before using it as the kind prompt. */
function promptText(body: string): string {
  return body.replace(/<!--[\s\S]*?-->/g, "").trim();
}

const { frontmatter, body } = splitFrontmatter(MD);
const PROMPT = promptText(body);

describe("kind prompt body", () => {
  it("carries real content rather than comments alone, since an empty body drops the kind prompt", () => {
    expect(PROMPT.length).toBeGreaterThan(200);
  });

  /** The ingress blocks carry no legend; this body is where the brain learns where its input is. */
  it("says the reminder follows the input, and where the input is", () => {
    const flat = PROMPT.replace(/\s+/g, " ");
    expect(flat).toContain(
      "Each time you are called, the person's input is preceded by blocks, and `<ambient-reminder>`, when present, follows it as the last block."
    );
    expect(flat).toContain(
      "The input of this turn is the text between the blocks before it and `<ambient-reminder>`."
    );
  });

  /** The room-context block carries no legend, so its raw attribute is explained here. */
  it("says what the room context's raw transcription is and when to open it", () => {
    expect(PROMPT.replace(/\s+/g, " ")).toContain(
      "`raw` is the same day's raw transcription, not cleaned: open it only when you suspect a line was cleaned wrongly, or need the exact words that were heard."
    );
  });

  /** On a judge failure the input is the raw interval; where it sits is said once, above. */
  it("says what the input is on a judge failure without naming a position", () => {
    const flat = PROMPT.replace(/\s+/g, " ");
    expect(flat).toContain(
      "if the reminder says the cerebellum's judgement failed, the input is then the full raw utterance with its speaker labels."
    );
    expect(flat).not.toContain("follows instead");
  });

  /** Face numbers are the tenant's and voice numbers the room's, so their notes differ. */
  it("puts who a face number is in the tenant notes and keeps voice numbers in the room notes", () => {
    const flat = PROMPT.replace(/\s+/g, " ");
    expect(flat).toContain("`<ambient-tenant-notes>`: which file holds the tenant notes");
    expect(flat).toContain(
      "When you recognise who a face number is, write one line in the tenant notes, not the room notes."
    );
    expect(flat).toContain("voice numbers belong to this room alone");
    expect(flat).toContain("Belongs there: who a face number `f<n>` is.");
    expect(flat).toContain(
      "Keep it short: the whole file is sent every time, so each extra line costs money and dilutes the real knowledge."
    );
  });

  /** A body that mentions the camera block is what keeps a fresh install's camera block bare. */
  it("explains the camera block, without a labelled file", () => {
    expect(PROMPT).toContain("<ambient-camera>");
    expect(PROMPT).not.toContain("`labelled`");
  });
});

describe("hard prohibitions", () => {
  /**
   * The rejected form of address was written into the prompt here first; the model only copied it
   * back. The check therefore covers the whole file, comments included: a comment saying "never
   * call the user this" is enough for the next editor to copy it back into the prompt.
   */
  it("never uses the rejected form of address anywhere in the file", () => {
    expect(MD).not.toMatch(/主人/);
  });

  /** Guard the whole file because retired identity grammar in operator comments can be copied back into the prompt. */
  it("⛔ keeps the retired V/S roster design out of this file", () => {
    expect(MD).not.toContain("S ids are durable identities");
    expect(MD).not.toMatch(/V<n> = S<m>/);
    expect(MD).not.toMatch(/V<n> = 新人/);
    expect(MD).not.toContain("window-scoped unmatched voices");
  });

  /** Keep installed configuration free of repository history and paths because upgrades never overwrite the user's copy. */
  it("⛔ keeps repository internals out of a config file installed on a user machine", () => {
    const comments = MD.split("\n").filter((l) => l.trimStart().startsWith("#"));
    for (const line of comments) {
      expect(line).not.toMatch(/\bsrc\/|\.ts\b|docs\/design|\b[0-9a-f]{8}\b/);
      expect(line).not.toMatch(/20[0-9]{2}-[0-9]{2}-[0-9]{2}/);
    }
    expect(MD).not.toContain("<!--");
  });
});

describe("frontmatter never drifts away from the code", () => {
  /** Room behaviour is not configured on the channel, so the template carries no block for it. */
  it("🔴 ships no `ambient:` block", () => {
    expect(frontmatter).not.toMatch(/^ambient:/m);
  });

  /** The shipped template must contain every required bridge knob because code provides no defaults. */
  it("ships a bridge: block filled with every key tuning.ts requires", () => {
    for (const key of [
      "turn_thinking_interval_ms",
      "heartbeat_ms",
      "backoff_initial_ms",
      "backoff_max_ms",
      "backoff_factor",
      "uplink_max_inflight_bytes",
      "uplink_max_queued_packets",
      "downlink_max_queued_packets",
      "downlink_max_inflight_ms",
      "seat_starve_ms",
      "seat_check_ms"
    ]) {
      expect(frontmatter, key).toMatch(new RegExp(`^ {2}${key}: `, "m"));
    }
  });
});

describe("the sight: block", () => {
  /** An installed copy without the block reads the code's defaults, so both must say the same. */
  it("ships every key at the value the code falls back to", () => {
    const fm = parseFrontmatter(MD) ?? {};
    const sight = fm.sight as Record<string, unknown>;
    expect(Object.keys(sight).sort()).toEqual(Object.keys(SIGHT_CACHE_DEFAULTS).sort());
    expect(readSightCacheConfig(fm)).toEqual(readSightCacheConfig(undefined));
    expect(sight.collect === false || sight.collect === "off").toBe(true);
  });
});

describe("the shipped kind config travels with the package", () => {
  it("publishes the config/ directory with the package, carried by package.json files", () => {
    const pkg = JSON.parse(readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")) as {
      files?: string[];
    };
    expect(pkg.files).toContain("config/");
  });
});
