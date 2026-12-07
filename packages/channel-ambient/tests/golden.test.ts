// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * The switch-off reference: scripted sessions recorded on the base build. A room without the
 * mouth switch must keep producing these transcripts byte for byte.
 */

import { afterEach, describe, expect, it } from "vitest";

import { closeGoldens } from "./golden-harness";
import { GOLDEN_SCRIPTS } from "./golden-scripts";

afterEach(closeGoldens);

describe("golden transcripts", () => {
  for (const [name, script] of Object.entries(GOLDEN_SCRIPTS)) {
    it(name, async () => {
      const transcript = await script();
      await expect(JSON.stringify(transcript, null, 2) + "\n").toMatchFileSnapshot(
        `./golden/${name}.json`
      );
    });
  }
});
