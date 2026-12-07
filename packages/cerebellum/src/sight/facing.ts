// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * Whether the person in a picture faces the device, asked of d1 (`system_one`, one `noul`
 * question). d1 reads the picture from a file on its own host, so the caller writes it first.
 *
 * The question is fixed, word for word: a reworded question is a different detector, and the
 * threshold it is read at was measured for this one.
 */

const QUESTIONS = {
  facing_device: { type: "noul", instructions: "Is a person facing the camera?" }
} as const;

export type FacingCheck = (picturePath: string) => Promise<number>;

/**
 * The facing probability, 0 to 1. Throws when d1 fails, is late, or answers in another shape; the
 * caller treats that as "not facing", so a broken d1 can never make the device speak.
 */
export function createFacingCheck(opts: {
  url: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): FacingCheck {
  const doFetch = opts.fetchImpl ?? fetch;
  return async (picturePath) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts.timeoutMs);
    try {
      const res = await doFetch(opts.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: ctl.signal,
        body: JSON.stringify({
          state: null,
          questions: QUESTIONS,
          media: [{ type: "image", path: picturePath }]
        })
      });
      if (!res.ok) throw new Error(`d1 HTTP ${res.status}`);
      const body = (await res.json()) as { answers?: { facing_device?: { noul?: unknown } } };
      const p = body.answers?.facing_device?.noul;
      if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) {
        throw new Error("d1 answer has no facing probability");
      }
      return p;
    } finally {
      clearTimeout(timer);
    }
  };
}
