// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * The face service: a stateless HTTP service on this host that reads pictures by path, as d1 does.
 *
 * Routes are appended to the configured base URL, path prefix included.
 *
 *   GET  /healthz  → `{ok, model}`; `model` names the detector and recognizer pair and keys the
 *                    room's face library.
 *   POST /faces    `{path}` → `{faces: [{box, kps, det_score, embedding, norm}], ms}`, in the
 *                    captured picture's pixels; `kps` are the five landmarks (the eye on the
 *                    picture's left, the other eye, the nose tip, the two mouth corners) and
 *                    `embedding` is L2-normalised.
 *   POST /draw     `{path, marks: [{box, label}], out: [{path, width, height}]}` → `{ms}`; writes
 *                    one annotated JPEG per `out` entry.
 *
 * Drawing lives in the service, so the cerebellum needs no image library. The service writes into
 * the sight store, so it runs on this host as the user the cerebellum runs as.
 *
 * Every call takes the caller's abort signal: one deadline bounds the whole overlay, not each call.
 */

export type FaceBox = [number, number, number, number];
export type FacePoint = [number, number];

export type DetectedFace = {
  box: FaceBox;
  kps: FacePoint[];
  detScore: number;
  embedding: number[];
  norm: number;
};

export type FaceMark = { box: FaceBox; label: string };
export type DrawTarget = { path: string; width: number; height: number };

export type FaceService = {
  /** The served model, or null when the service does not name one. Throws when it cannot be asked. */
  model(signal: AbortSignal): Promise<string | null>;
  /** The faces of the JPEG at `picturePath`. Throws on a failed call or an answer of another shape. */
  faces(picturePath: string, signal: AbortSignal): Promise<{ faces: DetectedFace[]; ms: number }>;
  /** Draw `marks` on the JPEG at `picturePath` into every `out` file. Throws on a failed call. */
  draw(
    input: { path: string; marks: FaceMark[]; out: DrawTarget[] },
    signal: AbortSignal
  ): Promise<{ ms: number }>;
};

/**
 * The quality gate a face must pass to be given a new number, and to write its embedding into a
 * number it binds to. Each value is calibrated on the deployment's own pictures; none has a default.
 */
export type FaceQualityGate = {
  /** Least distance between the two eye landmarks, in captured-picture pixels. */
  minEyePx: number;
  /** Least detection score. */
  minDetScore: number;
  /**
   * Largest offset of the nose tip from the midpoint between the eyes, measured along the line
   * through the eyes and divided by the distance between them: 0 is a frontal face, and the offset
   * grows as the head turns.
   */
  maxNoseOffset: number;
};

/** The gate's three measures for one face; null measures when its landmarks are degenerate. */
export function faceMeasures(face: DetectedFace): {
  eyePx: number;
  noseOffset: number | null;
} {
  const [left, right, nose] = face.kps;
  if (!left || !right || !nose) return { eyePx: 0, noseOffset: null };
  const ex = right[0] - left[0];
  const ey = right[1] - left[1];
  const eyePx = Math.hypot(ex, ey);
  if (!(eyePx > 0)) return { eyePx: 0, noseOffset: null };
  const mx = (left[0] + right[0]) / 2;
  const my = (left[1] + right[1]) / 2;
  const along = ((nose[0] - mx) * ex + (nose[1] - my) * ey) / eyePx;
  return { eyePx, noseOffset: Math.abs(along) / eyePx };
}

export function passesGate(face: DetectedFace, gate: FaceQualityGate): boolean {
  const { eyePx, noseOffset } = faceMeasures(face);
  return (
    eyePx >= gate.minEyePx &&
    face.detScore >= gate.minDetScore &&
    noseOffset !== null &&
    noseOffset <= gate.maxNoseOffset
  );
}

function isNumberList(value: unknown, length?: number): value is number[] {
  return (
    Array.isArray(value) &&
    (length === undefined ? value.length > 0 : value.length === length) &&
    value.every((v) => typeof v === "number" && Number.isFinite(v))
  );
}

function parseFace(value: unknown): DetectedFace | null {
  if (typeof value !== "object" || value === null) return null;
  const f = value as Record<string, unknown>;
  if (!isNumberList(f.box, 4)) return null;
  if (!Array.isArray(f.kps) || f.kps.length !== 5 || !f.kps.every((p) => isNumberList(p, 2))) {
    return null;
  }
  if (typeof f.det_score !== "number" || !Number.isFinite(f.det_score)) return null;
  if (!isNumberList(f.embedding)) return null;
  if (typeof f.norm !== "number" || !Number.isFinite(f.norm)) return null;
  return {
    box: f.box as FaceBox,
    kps: (f.kps as number[][]).map((p) => [p[0]!, p[1]!] as FacePoint),
    detScore: f.det_score,
    embedding: f.embedding,
    norm: f.norm
  };
}

export function createFaceService(opts: { url: string; fetchImpl?: typeof fetch }): FaceService {
  const doFetch = opts.fetchImpl ?? fetch;
  // Joined as text, so a base URL with a path prefix keeps it (`new URL` would drop it).
  const base = opts.url.replace(/\/+$/, "");
  const at = (route: string): string => `${base}${route}`;

  async function post(route: string, body: unknown, signal: AbortSignal): Promise<unknown> {
    const res = await doFetch(at(route), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal
    });
    if (!res.ok) throw new Error(`face service ${route} HTTP ${res.status}`);
    return res.json();
  }

  return {
    async model(signal) {
      const res = await doFetch(at("/healthz"), { method: "GET", signal });
      if (!res.ok) throw new Error(`face service /healthz HTTP ${res.status}`);
      const body = (await res.json()) as { model?: unknown };
      return typeof body.model === "string" && body.model.trim() ? body.model.trim() : null;
    },

    async faces(picturePath, signal) {
      const body = (await post("/faces", { path: picturePath }, signal)) as {
        faces?: unknown;
        ms?: unknown;
      };
      if (!Array.isArray(body.faces)) throw new Error("face service /faces answer has no faces");
      const faces: DetectedFace[] = [];
      for (const raw of body.faces) {
        const face = parseFace(raw);
        if (!face) throw new Error("face service /faces answer holds a face of another shape");
        faces.push(face);
      }
      return { faces, ms: typeof body.ms === "number" ? body.ms : NaN };
    },

    async draw(input, signal) {
      const body = (await post("/draw", input, signal)) as { ms?: unknown };
      return { ms: typeof body.ms === "number" ? body.ms : NaN };
    }
  };
}
