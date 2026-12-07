// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * A tenant's anonymous faces: `f<n>` numbers from f1 on, persisted per tenant under
 * `<dataDir>/face-library/<sha256(tenant)[:16]>.json`, the stem the voice library uses. A room
 * without a tenant is its own tenant, so its key is the room and its file is the room's. The
 * file's `room` field holds that key. Like voice numbers, face numbers are monotonic and never
 * reused, never expire and are never merged: who a number is lives in the tenant notes, and only
 * the brain writes those.
 *
 * **Scored by the centroid.** A face's score for an embedding is the cosine to the normalised sum
 * of the embeddings written into it. A sample is written only from a face that passes the quality
 * gate, when it binds or is issued; a face that binds below the gate gets the label and writes
 * nothing, so a blurred or turned face never moves a centroid. The sum is cumulative: every written
 * embedding keeps its share, so the file holds one vector per number however long the room lives.
 *
 * **The decision for each face of one picture:**
 *
 *   - best face (by centroid) at or above the match floor and ahead of the runner-up by at least
 *     the match margin: that number;
 *   - no face at or above the floor (or none yet), and the face passes the quality gate: the next
 *     number, persisted before it is returned;
 *   - otherwise `?`: a face below the gate that matches nothing, or one that resembles two numbers
 *     without separating them.
 *
 * Two faces of one picture never share a number: faces are decided in order of their best score,
 * highest first, and each one ranks only the numbers still free.
 *
 * **The `model` string keys the library.** Embeddings from two recognizers are not comparable. A
 * served model that differs from the library's archives the file and starts numbering over; a
 * served model other than the one the thresholds were calibrated on leaves the library unready,
 * so nothing is matched or issued.
 *
 * **The embedding size is recorded with the first face.** A served model that keeps its name and
 * changes its output size would otherwise be scored against centroids of another size; an
 * embedding of another size fails the picture instead.
 *
 * Format version 2. A file of an older version (version 1 had no embedding size) is archived next
 * to itself before the first write, and numbering starts at f1, as the voice library does with its
 * own older files. A file that is not JSON, or claims version 2 and fails validation, is damage: the
 * room is refused, not renumbered.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

import { dot, normalize } from "../speaker/embed";
import { roomKey } from "../speaker/voice-library";

const FORMAT_VERSION = 2;

/** The label of a face that got no number. */
export const UNKNOWN_FACE = "?";

export type StoredFace = { id: string; sum: number[]; count: number };
export type StoredLibrary = {
  version: number;
  model: string;
  room: string;
  /** The embedding size, known from the first face; null while there is none. */
  dim: number | null;
  nextN: number;
  faces: StoredFace[];
};

/** One detected face as the library sees it: its embedding and whether it passed the gate. */
export type FaceCandidate = { embedding: readonly number[]; quality: boolean };

/** What the library decided for one face, with the numbers behind it for the log. */
export type FaceDecision = {
  label: string;
  /** A number issued for this face just now. */
  issued: boolean;
  best: string | null;
  bestScore: number | null;
  secondScore: number | null;
};

export type FaceLibrary = {
  /**
   * Take the served model (`/healthz`), or null when the face service did not name one. False =
   * nothing is matched or issued until a later call succeeds.
   */
  prepare(servedModel: string | null): boolean;
  /**
   * Decide every face of one picture, in the input order. Null when the library is not ready.
   * Throws when an embedding's size is not the library's, and when a new number could not be
   * persisted: a number the judge sees must be on disk.
   */
  assign(faces: readonly FaceCandidate[]): FaceDecision[] | null;
  /** The served model the library is ready for, or null while it is not ready. */
  model(): string | null;
};

export type FaceLibraryFactoryOptions = {
  dataDir: string;
  /** The served model the floor, margin and gate were calibrated on (`CEREBELLUM_SIGHT_FACE_MODEL`). */
  calibratedModel: string;
  /** Lowest centroid cosine that can bind (`CEREBELLUM_SIGHT_FACE_MATCH_FLOOR`). */
  floor: number;
  /** Least lead of the best face over the runner-up (`CEREBELLUM_SIGHT_FACE_MATCH_MARGIN`). */
  margin: number;
  onLog?: (message: string, detail?: Record<string, unknown>) => void;
  readFile?: (file: string) => string;
  /** Atomic whole-file replace. Production uses a same-directory temporary and rename. */
  writeFile?: (file: string, text: string) => void;
};

function faceNumber(id: string): number | null {
  const match = /^f(\d+)$/.exec(id);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function validVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every(Number.isFinite);
}

/**
 * A valid current-format library for `room`, or null for anything else. Exported for the offline
 * merge (`services/cerebellum/merge-face-libraries.ts`), which must read the files as the service
 * does.
 */
export function parseLibrary(value: unknown, room: string): StoredLibrary | null {
  const input = value as Partial<StoredLibrary> | null;
  if (
    !input ||
    input.version !== FORMAT_VERSION ||
    typeof input.model !== "string" ||
    !input.model ||
    input.room !== room ||
    !Number.isSafeInteger(input.nextN) ||
    Number(input.nextN) <= 0 ||
    !Array.isArray(input.faces) ||
    !(input.dim === null || (Number.isSafeInteger(input.dim) && Number(input.dim) > 0)) ||
    (input.dim === null && input.faces.length > 0)
  ) {
    return null;
  }
  const dim = input.dim === null ? null : Number(input.dim);
  const faces: StoredFace[] = [];
  const ids = new Set<string>();
  let highest = 0;
  for (const raw of input.faces) {
    const f = raw as Partial<StoredFace> | null;
    if (!f || typeof f.id !== "string" || ids.has(f.id)) return null;
    const n = faceNumber(f.id);
    if (n === null || !validVector(f.sum) || f.sum.length !== dim) return null;
    if (!Number.isSafeInteger(f.count) || Number(f.count) <= 0) return null;
    ids.add(f.id);
    highest = Math.max(highest, n);
    faces.push({ id: f.id, sum: [...f.sum], count: Number(f.count) });
  }
  return {
    version: FORMAT_VERSION,
    model: input.model,
    room,
    dim,
    nextN: Math.max(Number(input.nextN), highest + 1),
    faces
  };
}

/** One library object per tenant for the life of the factory: rooms of a tenant share it. */
export function createFaceLibraryFactory(
  options: FaceLibraryFactoryOptions
): (tenant: string) => FaceLibrary {
  const readFile = options.readFile ?? ((file: string) => readFileSync(file, "utf8"));
  const writeFile =
    options.writeFile ??
    ((file: string, text: string): void => {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.tmp-${process.pid}`;
      writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, file);
    });
  const dir = path.join(options.dataDir, "face-library");
  const log = (message: string, detail?: Record<string, unknown>): void =>
    options.onLog?.(message, detail);
  const libraries = new Map<string, FaceLibrary>();
  const round = (x: number): number => Number(x.toFixed(3));

  function open(room: string): FaceLibrary {
    const file = path.join(dir, `${roomKey(room)}.json`);
    let lib: StoredLibrary = {
      version: FORMAT_VERSION,
      model: "",
      room,
      dim: null,
      nextN: 1,
      faces: []
    };
    /** A file of an older format, as read, archived before the first write that would replace it. */
    let unread: string | null = null;
    let raw: string | null = null;
    try {
      raw = readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        log("face library unreadable", { room, file, error: String(error) });
        throw new Error(`face library unreadable: ${file}`, { cause: error });
      }
    }
    if (raw !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        log("face library malformed", { room, file, error: String(error) });
        throw new Error(`face library malformed: ${file}`, { cause: error });
      }
      const loaded = parseLibrary(parsed, room);
      const version =
        parsed && typeof parsed === "object" && "version" in parsed
          ? (parsed as { version: unknown }).version
          : undefined;
      const older =
        typeof version === "number" && Number.isSafeInteger(version) && version < FORMAT_VERSION;
      if (loaded) lib = loaded;
      else if (!older) {
        // Starting the numbering over would hide the damage and reuse numbers the notes may map.
        log("face library malformed", { room, file });
        throw new Error(`face library malformed: ${file}`);
      } else {
        unread = raw;
        log("face library not in the current format; numbering starts over", { room, file });
      }
    }
    let ready: string | null = null;
    let uncalibratedLogged: string | null = null;

    function persist(): boolean {
      try {
        if (unread !== null) {
          writeFile(`${file}.bak-${hashOf(unread)}`, unread);
          unread = null;
        }
        writeFile(file, JSON.stringify(lib));
        return true;
      } catch (error) {
        log("face library persist failed", { room, file, error: String(error) });
        return false;
      }
    }

    function rank(vector: readonly number[], taken: ReadonlySet<string>) {
      const out: { id: string; score: number }[] = [];
      for (const face of lib.faces) {
        if (!taken.has(face.id)) out.push({ id: face.id, score: dot(vector, normalize(face.sum)) });
      }
      return out.sort((a, b) => b.score - a.score);
    }

    function addSample(id: string, vector: readonly number[]): void {
      const face = lib.faces.find((f) => f.id === id);
      if (!face) return;
      for (let i = 0; i < face.sum.length; i += 1) face.sum[i]! += vector[i] ?? 0;
      face.count += 1;
    }

    function issue(vector: readonly number[]): string {
      const id = `f${lib.nextN}`;
      const face: StoredFace = { id, sum: [...vector], count: 1 };
      lib.nextN += 1;
      lib.faces.push(face);
      // Persist before the number is drawn: a number the judge sees must already be on disk, or a
      // crash re-issues it to another face.
      if (!persist()) {
        lib.nextN -= 1;
        lib.faces = lib.faces.filter((f) => f !== face);
        throw new Error("face number issuance failed: the face was not persisted");
      }
      log("face number issued", { room, id });
      return id;
    }

    return {
      prepare(servedModel) {
        if (!servedModel) {
          ready = null;
          return false;
        }
        if (servedModel !== options.calibratedModel) {
          if (uncalibratedLogged !== servedModel) {
            uncalibratedLogged = servedModel;
            log("face served model is not the calibrated one, faces unlabelled", {
              room,
              served_model: servedModel,
              calibrated_model: options.calibratedModel
            });
          }
          ready = null;
          return false;
        }
        if (ready === servedModel) return true;
        if (lib.model && lib.model !== servedModel) {
          try {
            writeFile(`${file}.bak-${hashOf(JSON.stringify(lib))}`, JSON.stringify(lib));
          } catch (error) {
            log("face library archive failed", { room, file, error: String(error) });
            return false;
          }
          log("face library archived for model change", {
            room,
            library_model: lib.model,
            served_model: servedModel
          });
          lib = {
            version: FORMAT_VERSION,
            model: servedModel,
            room,
            dim: null,
            nextN: 1,
            faces: []
          };
        }
        lib.model = servedModel;
        if (!persist()) return false;
        ready = servedModel;
        return true;
      },

      assign(faces) {
        if (!ready) return null;
        // The first face of an empty library sets the size; it is persisted with that face.
        const expected = lib.dim ?? faces[0]?.embedding.length ?? null;
        const odd = faces.find((f) => f.embedding.length !== expected);
        if (odd) {
          log("face embedding size differs from the library's", {
            room,
            size: odd.embedding.length,
            library_size: expected
          });
          throw new Error(`face embedding has ${odd.embedding.length} values, not ${expected}`);
        }
        lib.dim = expected;
        const vectors = faces.map((f) => normalize(f.embedding));
        const none = new Set<string>();
        const order = faces
          .map((_, i) => ({ i, best: rank(vectors[i]!, none)[0]?.score ?? -Infinity }))
          .sort((a, b) => b.best - a.best || a.i - b.i)
          .map((x) => x.i);
        const taken = new Set<string>();
        const out: FaceDecision[] = new Array<FaceDecision>(faces.length);
        let dirty = false;
        for (const i of order) {
          const vector = vectors[i]!;
          const quality = faces[i]!.quality;
          const ranked = rank(vector, taken);
          const best = ranked[0];
          const second = ranked[1]?.score ?? -Infinity;
          const detail = {
            best: best?.id ?? null,
            bestScore: best ? round(best.score) : null,
            secondScore: Number.isFinite(second) ? round(second) : null
          };
          if (best && best.score >= options.floor && best.score - second >= options.margin) {
            taken.add(best.id);
            if (quality) {
              addSample(best.id, vector);
              dirty = true;
            }
            out[i] = { label: best.id, issued: false, ...detail };
          } else if ((!best || best.score < options.floor) && quality) {
            const id = issue(vector);
            // The issue just persisted every sample written before it.
            dirty = false;
            taken.add(id);
            out[i] = { label: id, issued: true, ...detail };
          } else {
            out[i] = { label: UNKNOWN_FACE, issued: false, ...detail };
          }
        }
        // A sample that did not reach disk costs that picture's share of a centroid, not a number.
        if (dirty) persist();
        return out;
      },

      model: () => ready
    };
  }

  return (tenant) => {
    const existing = libraries.get(tenant);
    if (existing) return existing;
    const made = open(tenant);
    libraries.set(tenant, made);
    return made;
  };
}

function hashOf(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
