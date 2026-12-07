// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * A room that asks for mouth mode (`mouth: cerebellum`) whose cerebellum never answers
 * `mouth_ready` stays in today's mode for the whole connection: its transcripts equal the golden
 * ones, apart from the `mouth: 1` its `open` frames carry.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { closeGoldens, type GoldenEntry } from "./golden-harness";
import { GOLDEN_SCRIPTS } from "./golden-scripts";

afterEach(closeGoldens);

function golden(name: string): unknown {
  return JSON.parse(readFileSync(path.join(__dirname, "golden", `${name}.json`), "utf8"));
}

describe("a mouth room whose cerebellum does not answer mouth_ready", () => {
  for (const [name, script] of Object.entries(GOLDEN_SCRIPTS)) {
    it(name, async () => {
      const transcript = await script({ mouth: "cerebellum" });
      const opens = transcript.filter(
        (e): e is Extract<GoldenEntry, { frame: object }> & { to: "cerebellum" } =>
          e.to === "cerebellum" && "frame" in e && e.frame.ev === "open"
      );
      expect(opens.length).toBeGreaterThan(0);
      for (const e of opens) {
        expect(e.frame.mouth).toBe(1);
        delete e.frame.mouth;
      }
      expect(transcript).toEqual(golden(name));
    });
  }
});
