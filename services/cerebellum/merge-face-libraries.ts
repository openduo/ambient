// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * One-off, offline merge of two rooms' face libraries into the library of their tenant, in two
 * runs: the libraries live on the cerebellum host and the notes on the channel host. Run both with
 * the channel and the cerebellum stopped (docs/deploy.md 9b).
 *
 * **Library run**, on the cerebellum host:
 *
 *   tsx merge-face-libraries.ts --keep <file> --other <file> --tenant <name> [--drop <id,...>]
 *     [--merge <file>] [--merge-other <file>] --mapping-out <file> [--apply]
 *
 * `--keep` is the library whose numbers stay; `--other` is the one folded into it. `--tenant`
 * differs from both rooms' names, so the tenant library is always a new file and neither room's
 * library is ever rewritten.
 *
 * 0. `--drop <id,...>` removes faces and their samples from the kept library, before anything
 *    else: a face that mixes people the model cannot separate. Each id must be in the kept library
 *    and in no `--merge` pair. The next number stays, so a dropped number is never reused, and the
 *    notes run leaves its lines for the brain to fix, printing only how many tokens they hold.
 * 1. `--merge` names manual merges inside the kept library, a JSON object from a source id to a
 *    target id (`{"f12":"f15","f11":"f15"}`). Each source's sum and count add into its target and
 *    the source is removed. Both ids must be in the kept library, and no target may be a source.
 * 2. `--merge-other` names manual merges inside the other library, by the same rules. A merged
 *    face then binds or gets a new number as one face, and the other room's notes map each
 *    merged-away id where its target went.
 * 3. Each face of the other library then binds to the kept face (after step 1) whose centroid
 *    clears the match floor and leads the runner-up by the margin, read as the service reads them
 *    (`readSightConfig`), else it gets the next new number; sums and counts add. Faces are compared
 *    with the kept library as step 1 left it, so their order changes nothing.
 *
 * The next free number never goes down: numbers are never reused. Without `--apply` nothing is
 * written and the mappings are printed (ids, counts and cosines only). With `--apply` it writes the
 * tenant library `<dir of --keep>/<sha256(tenant)[:16]>.json` and the mappings as JSON to
 * `--mapping-out`; it refuses when either already exists, so a second apply cannot add twice.
 *
 * **Notes run**, on the channel host, with the mapping file copied over:
 *
 *   tsx merge-face-libraries.ts --mapping-in <file> [--keep-notes <file>]...
 *     [--other-notes <file>]... [--apply]
 *
 * The two rooms' numbers are two namespaces, so each notes file names its room: `--keep-notes`
 * files are rewritten by the manual merges, `--other-notes` files by the other room's mapping
 * (which already lands on the merged numbers). Only `f<n>` tokens with no letter or digit on
 * either side are rewritten. Without `--apply` it prints how many face numbers each file holds;
 * with `--apply` it backs up each file first (`<file>.bak-<sha256 of the content, 16 hex>`, as the
 * library does). Notes content is never printed.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { readSightConfig } from "../../packages/cerebellum/src/sight/config";
import { parseLibrary, type StoredLibrary } from "../../packages/cerebellum/src/sight/face-library";
import { dot, normalize } from "../../packages/cerebellum/src/speaker/embed";
import { roomKey } from "../../packages/cerebellum/src/speaker/voice-library";
import { isValidAmbientRoomId } from "../../packages/channel-ambient/src/daemon/session-key";

export type MergeStep = {
  from: string;
  to: string;
  bound: boolean;
  count: number;
  best: string | null;
  bestScore: number | null;
  secondScore: number | null;
};

export type ManualStep = { from: string; to: string; count: number };

/** What the notes run needs from the library run: each room's numbers to the tenant's. */
export type MappingFile = {
  tenant: string;
  /** `dropped`: kept-room ids removed by `--drop`; their notes lines are left for the brain. */
  keep: { room: string; mapping: Record<string, string>; dropped: string[] };
  other: { room: string; mapping: Record<string, string> };
};

/**
 * Remove faces and their samples from a library. The next number stays, so a dropped number is
 * never reused. Throws on an id that is not in the library, or one listed twice.
 */
export function applyDrops(lib: StoredLibrary, drops: readonly string[]): StoredLibrary {
  const ids = new Set(lib.faces.map((f) => f.id));
  for (const [i, id] of drops.entries()) {
    if (!ids.has(id)) throw new Error(`drop ${id}: ${id} is not in ${lib.room}`);
    if (drops.indexOf(id) !== i) throw new Error(`drop ${id}: ${id} is listed twice`);
  }
  return { ...lib, faces: lib.faces.filter((f) => !drops.includes(f.id)) };
}

/** Fold each source face into its target, inside one library. Throws on a missing id or a chain. */
export function applyManualMerges(
  lib: StoredLibrary,
  merges: ReadonlyMap<string, string>
): { library: StoredLibrary; steps: ManualStep[] } {
  const ids = new Set(lib.faces.map((f) => f.id));
  for (const [from, to] of merges) {
    if (!ids.has(from)) throw new Error(`merge ${from} -> ${to}: ${from} is not in ${lib.room}`);
    if (!ids.has(to)) throw new Error(`merge ${from} -> ${to}: ${to} is not in ${lib.room}`);
    if (from === to) throw new Error(`merge ${from} -> ${to}: ${from} maps to itself`);
    if (merges.has(to)) throw new Error(`merge ${from} -> ${to}: ${to} is itself merged away`);
  }
  const faces = lib.faces.map((f) => ({ id: f.id, sum: [...f.sum], count: f.count }));
  const steps: ManualStep[] = [];
  for (const [from, to] of merges) {
    const source = faces.find((f) => f.id === from)!;
    const target = faces.find((f) => f.id === to)!;
    for (let i = 0; i < target.sum.length; i += 1) target.sum[i]! += source.sum[i] ?? 0;
    target.count += source.count;
    steps.push({ from, to, count: source.count });
  }
  return {
    library: { ...lib, faces: faces.filter((f) => !merges.has(f.id)) },
    steps
  };
}

function isIdMap(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === "string")
  );
}

function readMerges(file: string): Map<string, string> {
  const raw = readFileSync(file, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!isIdMap(parsed)) throw new Error(`${file}: not a JSON object of face ids to face ids`);
  // JSON.parse keeps the last of two equal keys; in a flat object of strings every `"...":` is a key.
  const keys = [...raw.matchAll(/"((?:[^"\\]|\\.)*)"\s*:/g)].map((m) => JSON.parse(`"${m[1]}"`));
  const twice = keys.find((k, i) => keys.indexOf(k) !== i);
  if (twice !== undefined) throw new Error(`${file}: ${twice} is merged twice`);
  return new Map(Object.entries(parsed));
}

function readMapping(file: string): MappingFile {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<MappingFile> | null;
  const side = (s: unknown): boolean =>
    !!s &&
    typeof (s as { room?: unknown }).room === "string" &&
    isIdMap((s as { mapping?: unknown }).mapping);
  const dropped = (parsed?.keep as { dropped?: unknown } | undefined)?.dropped;
  if (
    !parsed ||
    typeof parsed.tenant !== "string" ||
    !side(parsed.keep) ||
    !side(parsed.other) ||
    !Array.isArray(dropped) ||
    !dropped.every((id) => typeof id === "string")
  ) {
    throw new Error(`${file}: not a mapping file written by --mapping-out`);
  }
  return parsed as MappingFile;
}

export function readLibrary(file: string): StoredLibrary {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { room?: unknown };
  const lib = typeof parsed?.room === "string" ? parseLibrary(parsed, parsed.room) : null;
  if (!lib) throw new Error(`${file}: not a face library of the current format`);
  return lib;
}

/** The tenant library and how each face of the other library got its number. */
export function planMerge(
  keep: StoredLibrary,
  other: StoredLibrary,
  tenant: string,
  match: { floor: number; margin: number }
): { library: StoredLibrary; steps: MergeStep[] } {
  // One model means one embedding size, which each library already checks.
  if (keep.model !== other.model) {
    throw new Error(`the libraries are of two models (${keep.model}, ${other.model})`);
  }
  const centroids = keep.faces.map((f) => ({ id: f.id, c: normalize(f.sum) }));
  const faces = keep.faces.map((f) => ({ id: f.id, sum: [...f.sum], count: f.count }));
  let nextN = keep.nextN;
  const steps: MergeStep[] = [];
  const byNumber = [...other.faces].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  for (const face of byNumber) {
    const v = normalize(face.sum);
    const ranked = centroids
      .map(({ id, c }) => ({ id, score: dot(v, c) }))
      .sort((a, b) => b.score - a.score);
    const best = ranked[0];
    const second = ranked[1]?.score ?? -Infinity;
    const bound = !!best && best.score >= match.floor && best.score - second >= match.margin;
    let to: string;
    if (bound) {
      to = best.id;
      const target = faces.find((f) => f.id === to)!;
      for (let i = 0; i < target.sum.length; i += 1) target.sum[i]! += face.sum[i] ?? 0;
      target.count += face.count;
    } else {
      to = `f${nextN}`;
      nextN += 1;
      faces.push({ id: to, sum: [...face.sum], count: face.count });
    }
    steps.push({
      from: face.id,
      to,
      bound,
      count: face.count,
      best: best?.id ?? null,
      bestScore: best ? round(best.score) : null,
      secondScore: Number.isFinite(second) ? round(second) : null
    });
  }
  return {
    library: { ...keep, room: tenant, dim: keep.dim ?? other.dim, nextN, faces },
    steps
  };
}

/** An `f<n>` token: no ASCII letter or digit on either side. */
const FACE_TOKEN = /(?<![A-Za-z0-9])f\d+(?![A-Za-z0-9])/g;

/** How many tokens of the text are one of `ids`. */
export function countFaceNumbers(text: string, ids: ReadonlySet<string>): number {
  return (text.match(FACE_TOKEN) ?? []).filter((token) => ids.has(token)).length;
}

/**
 * Rewrite `f<n>` tokens by the mapping, all at once, so f2->f5 and f5->f9 never chain. A token has
 * no ASCII letter or digit on either side; `_` and punctuation bound it (`_f2_`, `f2_x`).
 */
export function rewriteFaceNumbers(
  text: string,
  mapping: ReadonlyMap<string, string>
): { text: string; tokens: number; rewritten: number; unmapped: string[] } {
  let tokens = 0;
  let rewritten = 0;
  const unmapped = new Set<string>();
  const out = text.replace(FACE_TOKEN, (token) => {
    tokens += 1;
    const to = mapping.get(token);
    if (to === undefined) {
      unmapped.add(token);
      return token;
    }
    if (to !== token) rewritten += 1;
    return to;
  });
  return { text: out, tokens, rewritten, unmapped: [...unmapped].sort() };
}

function round(x: number): number {
  return Number(x.toFixed(3));
}

function backup(file: string): string {
  const content = readFileSync(file, "utf8");
  const out = `${file}.bak-${createHash("sha256").update(content).digest("hex").slice(0, 16)}`;
  writeFileSync(out, content, { encoding: "utf8", mode: 0o600 });
  return out;
}

function replace(file: string, text: string, mode: number): void {
  const temporary = `${file}.tmp-${process.pid}`;
  writeFileSync(temporary, text, { encoding: "utf8", mode });
  renameSync(temporary, file);
}

function exists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}

/** The floor and margin as the service reads them: the whole sight configuration must hold. */
function readMatch(env: NodeJS.ProcessEnv): { floor: number; margin: number } {
  const sight = readSightConfig(env);
  if (!sight) throw new Error("CEREBELLUM_SIGHT_ROOMS is unset: sight is off in this environment");
  const faces = sight.faces;
  if (!faces)
    throw new Error("CEREBELLUM_SIGHT_FACE_URL is unset: faces are off in this environment");
  return { floor: faces.floor, margin: faces.margin };
}

function parseArgs(argv: readonly string[]) {
  const single = new Map<string, string>();
  const keepNotes: string[] = [];
  const otherNotes: string[] = [];
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    if (flag === "--apply") apply = true;
    else if (
      [
        "--keep",
        "--other",
        "--tenant",
        "--merge",
        "--merge-other",
        "--drop",
        "--mapping-out",
        "--mapping-in"
      ].includes(flag) &&
      value
    ) {
      single.set(flag, value);
      i += 1;
    } else if (flag === "--keep-notes" && value) {
      keepNotes.push(value);
      i += 1;
    } else if (flag === "--other-notes" && value) {
      otherNotes.push(value);
      i += 1;
    } else throw new Error(`unknown or incomplete argument: ${flag}`);
  }
  return { single, keepNotes, otherNotes, apply };
}

function libraryRun(
  args: ReturnType<typeof parseArgs>,
  env: NodeJS.ProcessEnv,
  print: (line: string) => void
): void {
  const keepFile = args.single.get("--keep");
  const otherFile = args.single.get("--other");
  const tenant = args.single.get("--tenant");
  const mergeFile = args.single.get("--merge");
  const mergeOtherFile = args.single.get("--merge-other");
  const drops =
    args.single
      .get("--drop")
      ?.split(",")
      .map((id) => id.trim()) ?? [];
  const mappingOut = args.single.get("--mapping-out");
  if (
    !keepFile ||
    !otherFile ||
    !tenant ||
    !mappingOut ||
    args.keepNotes.length + args.otherNotes.length
  ) {
    throw new Error(
      "usage: merge-face-libraries --keep <file> --other <file> --tenant <name> " +
        "[--drop <id,...>] [--merge <file>] [--merge-other <file>] --mapping-out <file> [--apply]"
    );
  }
  // The channel names the tenant notes directory after it, so the channel's rule holds here too.
  if (!isValidAmbientRoomId(tenant)) {
    throw new Error(
      `--tenant ${JSON.stringify(tenant)} is not a plain name ([A-Za-z0-9_-], like a room id)`
    );
  }
  const match = readMatch(env);
  const keep = readLibrary(keepFile);
  const other = readLibrary(otherFile);
  if (tenant === keep.room || tenant === other.room) {
    throw new Error(`--tenant ${tenant} is a room's name: name the tenant apart from both rooms`);
  }
  const merges = mergeFile ? readMerges(mergeFile) : new Map<string, string>();
  for (const id of drops) {
    if (merges.has(id) || [...merges.values()].includes(id)) {
      throw new Error(`drop ${id}: ${id} is also in --merge; drop it or merge it, not both`);
    }
  }
  // Drops come first: a dropped face's samples reach no other face.
  const manual = applyManualMerges(applyDrops(keep, drops), merges);
  // The other room's own merges come before the binding, so a merged face binds as one face.
  const otherManual = applyManualMerges(
    other,
    mergeOtherFile ? readMerges(mergeOtherFile) : new Map()
  );
  const { library, steps } = planMerge(manual.library, otherManual.library, tenant, match);
  // The other room's notes name merged-away ids too: they go where their target went.
  const otherMapping = new Map(steps.map((s) => [s.from, s.to]));
  for (const s of otherManual.steps) otherMapping.set(s.from, otherMapping.get(s.to)!);
  const target = path.resolve(path.dirname(keepFile), `${roomKey(tenant)}.json`);
  // Either file existing means a merge already ran: a second would add twice.
  for (const file of [target, mappingOut]) {
    if (exists(file)) throw new Error(`${file} already exists: the merge was already applied`);
  }

  print(`model ${keep.model}; floor ${match.floor}, margin ${match.margin}`);
  print(`keep  ${keep.room}: ${keep.faces.length} faces, next f${keep.nextN}`);
  print(`other ${other.room}: ${other.faces.length} faces`);
  print(`${keep.room} dropped: ${drops.join(", ") || "none"}`);
  print(`${keep.room} mapping (manual merges):${manual.steps.length ? "" : " none"}`);
  for (const s of manual.steps) print(`  ${s.from} -> ${s.to} merged (count ${s.count})`);
  print(`${other.room} mapping (manual merges):${otherManual.steps.length ? "" : " none"}`);
  for (const s of otherManual.steps) {
    print(`  ${s.from} -> ${s.to} merged (count ${s.count}) -> ${otherMapping.get(s.from)}`);
  }
  print(`${other.room} mapping:`);
  for (const s of steps) {
    const second = s.secondScore === null ? "-" : String(s.secondScore);
    print(
      `  ${s.from} -> ${s.to} ${s.bound ? "bound" : "new"} (count ${s.count}; ` +
        `best ${s.best ?? "-"} ${s.bestScore ?? "-"}, second ${second})`
    );
  }
  // The absolute file and the next number are what the start checks compare against (9b).
  print(`tenant ${tenant}: ${library.faces.length} faces, next f${library.nextN}, file ${target}`);
  if (!args.apply) {
    print("dry run: nothing written; --apply writes it");
    return;
  }
  const mapping: MappingFile = {
    tenant,
    keep: {
      room: keep.room,
      mapping: Object.fromEntries(manual.steps.map((s) => [s.from, s.to])),
      dropped: drops
    },
    other: { room: other.room, mapping: Object.fromEntries(otherMapping) }
  };
  replace(target, JSON.stringify(library), 0o600);
  print(`wrote ${target} (next f${library.nextN})`);
  replace(mappingOut, `${JSON.stringify(mapping, null, 2)}\n`, 0o600);
  print(`wrote ${mappingOut}`);
}

function notesRun(args: ReturnType<typeof parseArgs>, print: (line: string) => void): void {
  const mappingIn = args.single.get("--mapping-in")!;
  if (args.single.size !== 1) {
    throw new Error(
      "usage: merge-face-libraries --mapping-in <file> [--keep-notes <file>]... " +
        "[--other-notes <file>]... [--apply]"
    );
  }
  const mapping = readMapping(mappingIn);
  const rewrites: Array<{ file: string; text: string; mode: number }> = [];
  for (const [files, side, unmappedMatters] of [
    [args.keepNotes, mapping.keep, false],
    [args.otherNotes, mapping.other, true]
  ] as const) {
    const map = new Map(Object.entries(side.mapping));
    for (const file of files) {
      const result = rewriteFaceNumbers(readFileSync(file, "utf8"), map);
      // In the kept room's notes every number not merged away keeps its meaning, but a dropped
      // number's lines are the brain's to fix: only how many there are is shown.
      const unmapped = unmappedMatters
        ? `, not in ${side.room}: ${result.unmapped.join(", ") || "none"}`
        : `, dropped ids: ${countFaceNumbers(result.text, new Set(mapping.keep.dropped))} tokens`;
      print(
        `notes ${file} (${side.room}): ${result.tokens} face numbers, ` +
          `${result.rewritten} rewritten${unmapped}`
      );
      rewrites.push({ file, text: result.text, mode: statSync(file).mode & 0o777 });
    }
  }
  if (!args.apply) {
    print("dry run: nothing written; --apply writes it");
    return;
  }
  // A backup beside a notes file means its notes were already rewritten: a second pass would map
  // numbers that are already the tenant's.
  for (const r of rewrites) {
    const name = path.basename(r.file);
    const earlier = readdirSync(path.dirname(r.file)).find((f) => f.startsWith(`${name}.bak-`));
    if (earlier)
      throw new Error(`${r.file}: ${earlier} exists beside it, so it was already rewritten`);
  }
  for (const r of rewrites) print(`backup ${backup(r.file)}`);
  for (const r of rewrites) {
    replace(r.file, r.text, r.mode);
    print(`rewrote ${r.file}`);
  }
}

export function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  print: (line: string) => void = (line) => console.log(line)
): void {
  const args = parseArgs(argv);
  if (args.single.has("--mapping-in")) notesRun(args, print);
  else libraryRun(args, env, print);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(String(error instanceof Error ? error.message : error));
    process.exit(1);
  }
}
