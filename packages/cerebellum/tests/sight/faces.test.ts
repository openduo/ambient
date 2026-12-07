// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── Anonymous face numbers ──
 *
 * A face binds to the number it matches clearly, gets a new number when it matches none and is
 * good enough to keep, and is `?` otherwise; two faces of one picture never share a number; the
 * numbers outlive the process and are voided by a model change. The judge's copy of the picture
 * carries them, the stored frame never does, and a face service that fails or is late leaves the
 * request as it is without faces. A frame decoded from the room's video is labelled the same way.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CereDownlinkFrame } from "@openduo/ambient-protocol";

import { readSightConfig, type SightConfig, type SightFaceConfig } from "../../src/sight/config";
import { createFaceLibraryFactory, type FaceLibrary } from "../../src/sight/face-library";
import {
  createFaceService,
  faceMeasures,
  passesGate,
  type DetectedFace,
  type FaceService
} from "../../src/sight/faces";
import { createSightRoom } from "../../src/sight/room";
import { createSightStore } from "../../src/sight/store";
import { roomKey } from "../../src/speaker/voice-library";
import { annexB, decodedJpeg, sendChunk } from "./feed";

const MODEL = "scrfd10g-arcface-r50";

/** A unit vector along axis `i`, tilted toward axis `j` by `t`: cosines are easy to read. */
function vec(i: number, j = i, t = 0): number[] {
  const v = new Array<number>(8).fill(0);
  v[i] = Math.cos(t);
  v[j] = (v[j] ?? 0) + Math.sin(t);
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}

let dataDir = "";
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "face-library-"));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function library(over: { floor?: number; margin?: number; writeFile?: () => void } = {}) {
  const logs: string[] = [];
  const open = createFaceLibraryFactory({
    dataDir,
    calibratedModel: MODEL,
    floor: over.floor ?? 0.5,
    margin: over.margin ?? 0.1,
    onLog: (m) => void logs.push(m),
    ...(over.writeFile ? { writeFile: over.writeFile } : {})
  });
  return { open, logs };
}

const good = (embedding: number[]) => ({ embedding, quality: true });
const poor = (embedding: number[]) => ({ embedding, quality: false });
const labels = (lib: FaceLibrary, faces: Parameters<FaceLibrary["assign"]>[0]) =>
  lib.assign(faces)?.map((d) => d.label);
const fileOf = (room: string) => path.join(dataDir, "face-library", `${roomKey(room)}.json`);

describe("the face library", () => {
  it("issues f1, f2 to new faces and binds a face that matches one clearly", () => {
    const lib = library().open("office");
    expect(lib.prepare(MODEL)).toBe(true);
    expect(labels(lib, [good(vec(0))])).toEqual(["f1"]);
    expect(labels(lib, [good(vec(1))])).toEqual(["f2"]);
    // Close to f1 (cos 0.98), far from f2.
    expect(labels(lib, [good(vec(0, 2, 0.2))])).toEqual(["f1"]);
  });

  it("gives `?` to a face too poor for a new number, and still binds one that matches", () => {
    const lib = library().open("office");
    lib.prepare(MODEL);
    expect(labels(lib, [poor(vec(0))])).toEqual(["?"]);
    expect(labels(lib, [good(vec(0))])).toEqual(["f1"]);
    expect(labels(lib, [poor(vec(0, 2, 0.1))])).toEqual(["f1"]);
  });

  it("gives `?` to a face that resembles two numbers without separating them", () => {
    const lib = library({ floor: 0.5, margin: 0.1 }).open("office");
    lib.prepare(MODEL);
    labels(lib, [good(vec(0))]);
    labels(lib, [good(vec(1))]);
    // Halfway between f1 and f2: both about 0.71, no lead.
    const between = vec(0, 1, Math.PI / 4);
    const [decision] = lib.assign([good(between)])!;
    expect(decision).toMatchObject({ label: "?", issued: false });
    expect(decision!.bestScore).toBeCloseTo(0.707, 3);
    expect(decision!.secondScore).toBeCloseTo(0.707, 3);
  });

  it("never gives one number to two faces of a picture", () => {
    const lib = library().open("office");
    lib.prepare(MODEL);
    labels(lib, [good(vec(0)), good(vec(1))]);
    // Both resemble f1 and neither f2. The closer one takes f1, decided first though listed
    // second; the other has nothing left to match and is new.
    expect(labels(lib, [good(vec(0, 2, 0.3)), good(vec(0, 2, 0.1))])).toEqual(["f3", "f1"]);
  });

  it("writes only faces that pass the gate into a number", () => {
    const lib = library({ floor: 0.5, margin: 0 }).open("office");
    lib.prepare(MODEL);
    labels(lib, [good(vec(0))]);
    const stored = () =>
      JSON.parse(readFileSync(fileOf("office"), "utf8")) as {
        faces: Array<{ id: string; count: number }>;
      };
    labels(lib, [poor(vec(0, 2, 0.5))]);
    expect(stored().faces[0]!.count).toBe(1);
    labels(lib, [good(vec(0, 2, 0.5))]);
    expect(stored().faces[0]!.count).toBe(2);
  });

  it("keeps its numbers across a restart, and never reuses one", () => {
    const first = library().open("office");
    first.prepare(MODEL);
    labels(first, [good(vec(0)), good(vec(1))]);
    const second = library().open("office");
    expect(second.prepare(MODEL)).toBe(true);
    expect(labels(second, [good(vec(1, 2, 0.1))])).toEqual(["f2"]);
    expect(labels(second, [good(vec(3))])).toEqual(["f3"]);
    // Rooms do not share numbers.
    const other = library().open("lab");
    other.prepare(MODEL);
    expect(labels(other, [good(vec(0))])).toEqual(["f1"]);
  });

  it("persists a number before returning it, and issues none it could not persist", () => {
    let fail = false;
    const lib = library({
      writeFile: () => {
        if (fail) throw new Error("disk full");
      }
    }).open("office");
    lib.prepare(MODEL);
    expect(labels(lib, [good(vec(0))])).toEqual(["f1"]);
    fail = true;
    expect(() => lib.assign([good(vec(1))])).toThrow("not persisted");
    fail = false;
    expect(labels(lib, [good(vec(1))])).toEqual(["f2"]);
  });

  it("records the embedding size and refuses a face of another size, issuing nothing", () => {
    const { open, logs } = library();
    const lib = open("office");
    lib.prepare(MODEL);
    expect(labels(lib, [good(vec(0))])).toEqual(["f1"]);
    expect((JSON.parse(readFileSync(fileOf("office"), "utf8")) as { dim: number }).dim).toBe(8);
    expect(() => lib.assign([good([0.6, 0.8])])).toThrow("2 values, not 8");
    expect(logs).toContain("face embedding size differs from the library's");
    // A picture whose faces disagree is refused whole, even on an empty library.
    const fresh = open("lab");
    fresh.prepare(MODEL);
    expect(() => fresh.assign([good(vec(0)), good([0.6, 0.8])])).toThrow("2 values, not 8");
    expect(labels(fresh, [good(vec(1))])).toEqual(["f1"]);
    expect(labels(lib, [good(vec(1))])).toEqual(["f2"]);
  });

  it("archives a file of the older format before its first write, and numbers from f1", () => {
    const file = fileOf("office");
    const older = JSON.stringify({
      version: 1,
      model: MODEL,
      room: "office",
      nextN: 3,
      faces: [
        { id: "f1", sum: vec(0), count: 1 },
        { id: "f2", sum: vec(1), count: 1 }
      ]
    });
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, older);
    const { open, logs } = library();
    const lib = open("office");
    expect(logs).toContain("face library not in the current format; numbering starts over");
    expect(lib.prepare(MODEL)).toBe(true);
    const dir = path.dirname(file);
    const archived = readdirSync(dir).filter((f) => f.includes(".bak-"));
    expect(archived).toHaveLength(1);
    expect(readFileSync(path.join(dir, archived[0]!), "utf8")).toBe(older);
    expect(labels(lib, [good(vec(1))])).toEqual(["f1"]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ version: 2, dim: 8 });
  });

  it("archives its numbers and starts over when the served model changes", () => {
    const { open } = library();
    const lib = open("office");
    lib.prepare(MODEL);
    labels(lib, [good(vec(0)), good(vec(1))]);
    const next = createFaceLibraryFactory({
      dataDir,
      calibratedModel: "scrfd10g-arcface-r100",
      floor: 0.5,
      margin: 0.1
    })("office");
    expect(next.prepare("scrfd10g-arcface-r100")).toBe(true);
    expect(labels(next, [good(vec(0))])).toEqual(["f1"]);
    const dir = path.join(dataDir, "face-library");
    expect(readdirSync(dir).filter((f) => f.includes(".bak-"))).toHaveLength(1);
  });

  it("labels nothing under a served model the thresholds were not calibrated on", () => {
    const { open, logs } = library();
    const lib = open("office");
    expect(lib.prepare("another-model")).toBe(false);
    expect(lib.prepare(null)).toBe(false);
    expect(lib.assign([good(vec(0))])).toBeNull();
    expect(lib.model()).toBeNull();
    expect(logs).toContain("face served model is not the calibrated one, faces unlabelled");
  });

  it("refuses a damaged file rather than numbering over it", () => {
    const file = fileOf("office");
    const stored = (over: Record<string, unknown>) =>
      JSON.stringify({
        version: 2,
        model: MODEL,
        room: "office",
        dim: 8,
        nextN: 2,
        faces: [{ id: "f1", sum: vec(0), count: 1 }],
        ...over
      });
    expect(() => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, stored({}));
      library().open("office");
    }).not.toThrow();
    for (const text of [
      "{not json",
      JSON.stringify({ version: 2, model: MODEL, room: "office" }),
      stored({ version: undefined }),
      stored({ version: 3 }),
      stored({ dim: 4 }),
      stored({ dim: null }),
      stored({ dim: undefined })
    ]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      expect(() => library().open("office"), text).toThrow("malformed");
    }
  });
});

describe("the quality gate", () => {
  const face = (kps: Array<[number, number]>, detScore = 0.9): DetectedFace => ({
    box: [0, 0, 100, 100],
    kps,
    detScore,
    embedding: vec(0),
    norm: 20
  });
  const FRONTAL: Array<[number, number]> = [
    [40, 50],
    [60, 50],
    [50, 60],
    [42, 70],
    [58, 70]
  ];
  const gate = { minEyePx: 12, minDetScore: 0.5, maxNoseOffset: 0.25 };

  it("measures the eye distance and the nose offset along the eye line", () => {
    expect(faceMeasures(face(FRONTAL))).toEqual({ eyePx: 20, noseOffset: 0 });
    const turned = face([
      [40, 50],
      [60, 50],
      [56, 60],
      [42, 70],
      [58, 70]
    ]);
    expect(faceMeasures(turned).noseOffset).toBeCloseTo(0.3, 6);
    // Rolled 90 degrees: the offset is still measured along the eye line.
    const rolled = face([
      [50, 40],
      [50, 60],
      [60, 56],
      [70, 42],
      [70, 58]
    ]);
    expect(faceMeasures(rolled).noseOffset).toBeCloseTo(0.3, 6);
  });

  it("passes a face only when all three measures do", () => {
    expect(passesGate(face(FRONTAL), gate)).toBe(true);
    expect(passesGate(face(FRONTAL, 0.4), gate)).toBe(false);
    expect(
      passesGate(
        face([
          [45, 50],
          [55, 50],
          [50, 60],
          [46, 70],
          [54, 70]
        ]),
        gate
      )
    ).toBe(false);
    expect(
      passesGate(
        face([
          [40, 50],
          [60, 50],
          [56, 60],
          [42, 70],
          [58, 70]
        ]),
        gate
      )
    ).toBe(false);
    expect(
      passesGate(
        face([
          [50, 50],
          [50, 50],
          [50, 60],
          [42, 70],
          [58, 70]
        ]),
        gate
      )
    ).toBe(false);
  });
});

describe("the face service client", () => {
  const WIRE_FACE = {
    box: [1, 2, 3, 4],
    kps: [
      [1, 1],
      [2, 1],
      [1.5, 2],
      [1, 3],
      [2, 3]
    ],
    det_score: 0.8,
    embedding: [0.6, 0.8],
    norm: 21.5
  };

  function serviceWith(answer: (url: string, init: RequestInit) => Response) {
    const calls: Array<{ url: string; body: unknown }> = [];
    const service = createFaceService({
      url: "http://127.0.0.1:31300",
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
        return answer(url, init);
      }) as unknown as typeof fetch
    });
    return { service, calls };
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const signal = new AbortController().signal;

  it("asks /healthz for the model and /faces for the faces of a path", async () => {
    const { service, calls } = serviceWith((url) =>
      url.endsWith("/healthz")
        ? json({ ok: true, model: ` ${MODEL} ` })
        : json({ faces: [WIRE_FACE], ms: 7 })
    );
    expect(await service.model(signal)).toBe(MODEL);
    expect(await service.faces("/store/frames/1.jpg", signal)).toEqual({
      faces: [
        {
          box: [1, 2, 3, 4],
          kps: WIRE_FACE.kps,
          detScore: 0.8,
          embedding: [0.6, 0.8],
          norm: 21.5
        }
      ],
      ms: 7
    });
    expect(calls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:31300/healthz",
      "http://127.0.0.1:31300/faces"
    ]);
    expect(calls[1]!.body).toEqual({ path: "/store/frames/1.jpg" });
  });

  it("keeps a path prefix of the base URL", async () => {
    for (const url of ["http://127.0.0.1:31300/face", "http://127.0.0.1:31300/face/"]) {
      const calls: string[] = [];
      const service = createFaceService({
        url,
        fetchImpl: (async (to: string) => {
          calls.push(to);
          return to.endsWith("/healthz")
            ? json({ ok: true, model: MODEL })
            : to.endsWith("/faces")
              ? json({ faces: [], ms: 1 })
              : json({ ms: 1 });
        }) as unknown as typeof fetch
      });
      await service.model(signal);
      await service.faces("/p.jpg", signal);
      await service.draw({ path: "/p.jpg", marks: [], out: [] }, signal);
      expect(calls, url).toEqual([
        "http://127.0.0.1:31300/face/healthz",
        "http://127.0.0.1:31300/face/faces",
        "http://127.0.0.1:31300/face/draw"
      ]);
    }
  });

  it("refuses an answer of another shape or a failed call", async () => {
    for (const bad of [
      { faces: [{ ...WIRE_FACE, kps: [[1, 1]] }] },
      { faces: [{ ...WIRE_FACE, embedding: [] }] },
      { faces: [{ ...WIRE_FACE, det_score: "high" }] },
      { faces: "none" }
    ]) {
      const { service } = serviceWith(() => json(bad));
      await expect(service.faces("/p.jpg", signal), JSON.stringify(bad)).rejects.toThrow();
    }
    const { service } = serviceWith(() => json({}, 500));
    await expect(service.draw({ path: "/p.jpg", marks: [], out: [] }, signal)).rejects.toThrow(
      "HTTP 500"
    );
    await expect(service.model(signal)).rejects.toThrow("HTTP 500");
  });
});

// ── The overlay, through one room's sight ──

const T0 = Date.parse("2026-10-29T12:00:00.000Z");
const FACES: SightFaceConfig = {
  url: "http://127.0.0.1:31300",
  timeoutMs: 200,
  calibratedModel: MODEL,
  floor: 0.5,
  margin: 0.1,
  gate: { minEyePx: 12, minDetScore: 0.5, maxNoseOffset: 0.25 },
  brain: { width: 640, height: 360 }
};
const PLAIN: SightConfig = {
  rooms: new Set(["office"]),
  capture: {
    width: 1280,
    height: 720,
    video: { codec: "avc1.42E01F", fps: 25, min_fps: 2, bitrate: 1_000_000, key_interval_ms: 2000 }
  },
  decision: { width: 1280, height: 720 },
  freshMs: 1000,
  clipPreMs: 1000,
  clipPostMs: 1000,
  retentionDays: 30,
  sweepMs: 3_600_000,
  storeDir: "",
  ffmpegPath: "/usr/bin/false",
  ackPhrase: "嗯？",
  facingThreshold: 0.5,
  d1Url: "http://d1.test/v1/system_one",
  d1TimeoutMs: 300
};
const CONFIG: SightConfig = { ...PLAIN, faces: FACES };

const jpeg = (body: string) =>
  Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(body), Buffer.from([0xff, 0xd9])]);

/** A frontal face whose eyes are `eye` pixels apart, with an embedding along `axis`. */
function wireFace(axis: number, eye = 40): DetectedFace {
  return {
    box: [100, 100, 100 + 3 * eye, 100 + 4 * eye],
    kps: [
      [100 + eye, 150],
      [100 + 2 * eye, 150],
      [100 + 1.5 * eye, 180],
      [100 + eye, 200],
      [100 + 2 * eye, 200]
    ],
    detScore: 0.9,
    embedding: vec(axis, (axis + 1) % 8, 0.123),
    norm: 20
  };
}

type Behaviour = {
  model?: () => Promise<string | null>;
  faces?: (p: string, signal: AbortSignal) => Promise<{ faces: DetectedFace[]; ms: number }>;
  draw?: () => Promise<void>;
};

let root = "";
let clock = T0;

describe("the face overlay", () => {
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "sight-faces-"));
    clock = T0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  function build(
    behaviour: Behaviour = {},
    config: SightConfig = CONFIG,
    decodedSize?: { width: number; height: number },
    who: {
      room?: string;
      tenant?: string;
      library?: ReturnType<typeof createFaceLibraryFactory>;
    } = {}
  ) {
    const store = createSightStore({
      root,
      retentionDays: 30,
      sweepMs: 3_600_000,
      now: () => clock
    });
    const logs: string[] = [];
    const asked: string[] = [];
    const drawn: Array<Parameters<FaceService["draw"]>[0]> = [];
    const service: FaceService = {
      model: () => (behaviour.model ? behaviour.model() : Promise.resolve(MODEL)),
      faces: async (p, signal) => {
        asked.push(p);
        return behaviour.faces ? behaviour.faces(p, signal) : { faces: [], ms: 1 };
      },
      draw: async (input) => {
        await behaviour.draw?.();
        drawn.push(input);
        for (const out of input.out) {
          const labels = input.marks.map((m) => m.label).join(",");
          await writeFile(out.path, jpeg(`drawn ${out.width}x${out.height} [${labels}]`));
        }
        return { ms: 2 };
      }
    };
    const room = createSightRoom({
      room: who.room ?? "office",
      ...(who.tenant !== undefined ? { tenant: who.tenant } : {}),
      config: { ...config, storeDir: root },
      understandTimeoutMs: 15_000,
      store,
      facingCheck: async () => 0.9,
      writeClip: async () => {},
      scalePicture: async (input, size) =>
        Buffer.from(`png ${size.width}x${size.height} of ${input.subarray(2, -2).toString()}`),
      // A decoder that makes each chunk's frame at once, as a JPEG of the stream's size.
      startDecoder: (size, on) => ({
        write: (pts, data) => on.frame({ pts, jpeg: decodedJpeg(data), ...(decodedSize ?? size) }),
        stop: () => {}
      }),
      ...(config.faces
        ? {
            faces: {
              config: config.faces,
              service,
              library:
                who.library ??
                createFaceLibraryFactory({
                  dataDir,
                  calibratedModel: config.faces.calibratedModel,
                  floor: config.faces.floor,
                  margin: config.faces.margin
                })
            }
          }
        : {}),
      now: () => clock,
      onLog: (m) => void logs.push(m)
    });
    const conn = room.connect();
    return { room, conn, store, logs, asked, drawn };
  }

  /** One key frame at `at`, decoded to `jpeg(body)` at `width` x 9/16 of it; then the utterance's end. */
  const seqs = new WeakMap<object, number>();
  function show(
    conn: ReturnType<typeof build>["conn"],
    at: number,
    body: string,
    width = 1280,
    utt = "u000001"
  ) {
    const seq = seqs.get(conn) ?? 0;
    seqs.set(conn, seq + 1);
    sendChunk(conn, {
      seq,
      at,
      key: true,
      data: annexB(Buffer.from(body)),
      config: { width, height: (width * 9) / 16 }
    });
    const end: CereDownlinkFrame = { ev: "speech_end", utt_id: utt, at_ms: at + 100 };
    conn.down(end);
  }

  async function events(store: ReturnType<typeof build>["store"], room = "office") {
    for (let i = 0; i < 10; i += 1) await new Promise<void>((r) => setImmediate(r));
    await store.flush();
    const file = path.join(root, "2026-10-29", room, "events.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it("gives the judge the labelled copy and the brain a small one, and keeps the frame raw", async () => {
    const { room, conn, store, asked, drawn } = build({
      faces: async () => ({ faces: [wireFace(0), wireFace(1, 4)], ms: 5 })
    });
    show(conn, T0 + 500, "raw");
    const request = room.judge.request("u000001");
    const judge = await request.picture;
    const brain = await request.brain;

    const frames = path.join(root, "2026-10-29", "office", "frames");
    expect(asked).toEqual([path.join(frames, `${T0 + 500}.jpg`)]);
    // f1 for the clear face; the tiny one matches nothing and is too small for a number.
    expect(drawn[0]!.marks.map((m) => m.label)).toEqual(["f1", "?"]);
    expect(drawn[0]!.out).toEqual([
      { path: path.join(frames, `${T0 + 500}.faces.jpg`), width: 1280, height: 720 },
      { path: path.join(frames, `${T0 + 500}.brain.jpg`), width: 640, height: 360 }
    ]);
    expect(judge).toEqual({
      at: T0 + 500,
      mime: "image/jpeg",
      base64: jpeg("drawn 1280x720 [f1,?]").toString("base64"),
      faces: true
    });
    expect(brain).toEqual({
      at: T0 + 500,
      mime: "image/jpeg",
      data: jpeg("drawn 640x360 [f1,?]").toString("base64")
    });
    const all = await events(store);
    expect(readFileSync(path.join(frames, `${T0 + 500}.jpg`))).toEqual(jpeg("raw"));
    const logged = all.find((e) => e.type === "judge_request")!;
    expect(logged).toMatchObject({
      picture: { frame: `2026-10-29/office/frames/${T0 + 500}.jpg` },
      faces: {
        count: 2,
        ids: ["f1", "?"],
        issued: ["f1"],
        frame: `2026-10-29/office/frames/${T0 + 500}.faces.jpg`,
        brainFrame: `2026-10-29/office/frames/${T0 + 500}.brain.jpg`
      }
    });
    // Numbers only: no embedding reaches the log.
    expect(JSON.stringify(logged)).not.toContain(String(wireFace(0).embedding[0]));
  });

  it("keys a room without a tenant by the room: today's file name and contents", async () => {
    const { room, conn } = build({ faces: async () => ({ faces: [wireFace(0)], ms: 5 }) });
    show(conn, T0 + 500, "raw");
    await room.judge.request("u000001").picture;
    // sha256("office")[:16], written out so a change to the key cannot pass unnoticed.
    expect(readdirSync(path.join(dataDir, "face-library"))).toEqual(["5cc3f82838ba7260.json"]);
    const stored = JSON.parse(readFileSync(fileOf("office"), "utf8")) as Record<string, unknown>;
    expect(Object.keys(stored)).toEqual(["version", "model", "room", "dim", "nextN", "faces"]);
    expect(stored).toMatchObject({ version: 2, model: MODEL, room: "office", nextN: 2 });
  });

  it("shares one library between the rooms of a tenant: a face issued in one binds in the other", async () => {
    const library = createFaceLibraryFactory({
      dataDir,
      calibratedModel: FACES.calibratedModel,
      floor: FACES.floor,
      margin: FACES.margin
    });
    const faces = async () => ({ faces: [wireFace(0)], ms: 5 });
    const a = build({ faces }, CONFIG, undefined, { room: "office", tenant: "home", library });
    show(a.conn, T0 + 500, "raw");
    await a.room.judge.request("u000001").picture;
    const b = build({ faces }, CONFIG, undefined, { room: "den", tenant: "home", library });
    show(b.conn, T0 + 900, "raw");
    await b.room.judge.request("u000001").picture;

    expect((await events(a.store)).find((e) => e.type === "judge_request")).toMatchObject({
      faces: { ids: ["f1"], issued: ["f1"] }
    });
    expect((await events(b.store, "den")).find((e) => e.type === "judge_request")).toMatchObject({
      faces: { ids: ["f1"], issued: [] }
    });
    // One file, the tenant's; neither room has one of its own.
    expect(readdirSync(path.join(dataDir, "face-library"))).toEqual([`${roomKey("home")}.json`]);
    expect(JSON.parse(readFileSync(fileOf("home"), "utf8"))).toMatchObject({
      room: "home",
      faces: [{ id: "f1", count: 2 }]
    });
  });

  it("starts at the utterance's end, beside the decision picture, so the request finds it made", async () => {
    const { room, conn, asked, drawn } = build({
      faces: async () => ({ faces: [wireFace(0)], ms: 5 })
    });
    show(conn, T0 + 500, "raw");
    // Nothing has asked for the picture yet: the transcription is still running.
    for (let i = 0; i < 1000 && drawn.length === 0; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
    }
    expect(drawn).toHaveLength(1);
    expect(asked).toHaveLength(1);
    const judge = await room.judge.request("u000001").picture;
    expect(judge).toMatchObject({ faces: true });
    expect(drawn).toHaveLength(1);
  });

  it("numbers a picture once however many requests use it", async () => {
    const { room, conn, drawn } = build({ faces: async () => ({ faces: [wireFace(0)], ms: 5 }) });
    show(conn, T0 + 500, "raw");
    await room.judge.request("u000001").picture;
    await room.judge.request("u000001.2").picture;
    expect(drawn).toHaveLength(1);
  });

  it("sends the picture as it was when no face is found, labelled as overlaid, and draws the brain's copy", async () => {
    const { room, conn, drawn } = build();
    show(conn, T0 + 500, "empty room");
    const request = room.judge.request("u000001");
    expect(await request.picture).toEqual({
      at: T0 + 500,
      mime: "image/jpeg",
      base64: jpeg("empty room").toString("base64"),
      faces: true
    });
    expect(drawn[0]!.out.map((o) => path.basename(o.path))).toEqual([`${T0 + 500}.brain.jpg`]);
    expect((await request.brain)?.data).toBe(jpeg("drawn 640x360 []").toString("base64"));
  });

  it("reads the captured picture, not the scaled frame, when the capture is larger", async () => {
    const { room, conn, asked, drawn } = build({
      faces: async () => ({ faces: [wireFace(0)], ms: 5 })
    });
    show(conn, T0 + 500, "big", 1920);
    const judge = await room.judge.request("u000001").picture;
    const frames = path.join(root, "2026-10-29", "office", "frames");
    expect(asked).toEqual([path.join(frames, `${T0 + 500}.jpg`)]);
    expect(readFileSync(path.join(frames, `${T0 + 500}.jpg`))).toEqual(jpeg("big"));
    expect(drawn[0]!.out[0]).toMatchObject({ width: 1280, height: 720 });
    expect(judge?.mime).toBe("image/jpeg");
  });

  it("labels a frame decoded at a size larger than the decision size, reading the captured frame", async () => {
    const { room, conn, asked, drawn, store } = build(
      { faces: async () => ({ faces: [wireFace(0)], ms: 5 }) },
      CONFIG,
      { width: 1920, height: 1080 }
    );
    sendChunk(conn, {
      seq: 0,
      at: T0 + 500,
      key: true,
      data: annexB(Buffer.from("key frame")),
      config: { width: 1920, height: 1080 }
    });
    conn.down({ ev: "speech_end", utt_id: "u000001", at_ms: T0 + 600 });
    const request = room.judge.request("u000001");
    const judge = await request.picture;
    const frames = path.join(root, "2026-10-29", "office", "frames");
    expect(asked).toEqual([path.join(frames, `${T0 + 500}.jpg`)]);
    expect(readFileSync(asked[0]!)).toEqual(jpeg("key frame"));
    expect(drawn[0]!.marks.map((m) => m.label)).toEqual(["f1"]);
    expect(drawn[0]!.out).toEqual([
      { path: path.join(frames, `${T0 + 500}.faces.jpg`), width: 1280, height: 720 },
      { path: path.join(frames, `${T0 + 500}.brain.jpg`), width: 640, height: 360 }
    ]);
    expect(judge).toMatchObject({ at: T0 + 500, mime: "image/jpeg", faces: true });
    expect(await request.brain).toMatchObject({ at: T0 + 500, mime: "image/jpeg" });
    expect((await events(store)).find((e) => e.type === "judge_request")).toMatchObject({
      picture: { source: "video", seq: 0, frame: `2026-10-29/office/frames/${T0 + 500}.png` },
      faces: { ids: ["f1"] }
    });
  });

  it("goes without faces, as the request without them, when the service fails", async () => {
    const { room, conn, store, logs } = build({
      faces: async () => {
        throw new Error("face service /faces HTTP 500");
      }
    });
    show(conn, T0 + 500, "raw");
    const request = room.judge.request("u000001");
    expect(await request.picture).toEqual({
      at: T0 + 500,
      mime: "image/jpeg",
      base64: jpeg("raw").toString("base64")
    });
    expect(await request.brain).toBeUndefined();
    expect(logs).toContain("sight faces failed, judged without them");
    expect((await events(store)).find((e) => e.type === "judge_request")).toMatchObject({
      faces: { error: expect.stringContaining("HTTP 500") }
    });
  });

  it("goes without faces while the service is unreachable, and numbers faces again once it answers", async () => {
    // The unreachable service is the one a start check used to turn sight off for.
    const behaviour: Behaviour = {
      model: () => Promise.reject(new Error("connect ECONNREFUSED")),
      faces: async () => ({ faces: [wireFace(0)], ms: 5 })
    };
    const { room, conn, drawn, logs } = build(behaviour);
    show(conn, T0 + 500, "first");
    expect(await room.judge.request("u000001").picture).toEqual({
      at: T0 + 500,
      mime: "image/jpeg",
      base64: jpeg("first").toString("base64")
    });
    expect(logs).toContain("sight faces failed, judged without them");
    expect(drawn).toHaveLength(0);

    delete behaviour.model;
    show(conn, T0 + 1500, "second", 1280, "u000002");
    expect(await room.judge.request("u000002").picture).toMatchObject({
      at: T0 + 1500,
      faces: true
    });
    expect(drawn[0]!.marks.map((m) => m.label)).toEqual(["f1"]);
  });

  it("records the numbers it issued when the drawing then fails", async () => {
    const { room, conn, store } = build({
      faces: async () => ({ faces: [wireFace(0), wireFace(1, 4)], ms: 5 }),
      draw: async () => {
        throw new Error("face service /draw HTTP 500");
      }
    });
    show(conn, T0 + 500, "raw");
    expect(await room.judge.request("u000001").picture).not.toHaveProperty("faces");
    expect((await events(store)).find((e) => e.type === "judge_request")).toMatchObject({
      faces: { error: expect.stringContaining("/draw HTTP 500"), ids: ["f1", "?"], issued: ["f1"] }
    });
  });

  it("goes without faces when a face's embedding size differs from the library's", async () => {
    let size = 8;
    const { room, conn, store, drawn } = build({
      faces: async () => ({
        faces: [{ ...wireFace(0), embedding: wireFace(0).embedding.slice(0, size) }],
        ms: 5
      })
    });
    show(conn, T0 + 500, "raw");
    expect(await room.judge.request("u000001").picture).toMatchObject({ faces: true });
    size = 4;
    show(conn, T0 + 1500, "later");
    clock = T0 + 1600;
    expect(await room.judge.request("u000001").picture).not.toHaveProperty("faces");
    expect(drawn).toHaveLength(1);
    const failed = (await events(store)).filter((e) => e.type === "judge_request").at(-1);
    expect(failed).toMatchObject({ faces: { error: expect.stringContaining("4 values, not 8") } });
    expect(failed!.faces).not.toHaveProperty("ids");
  });

  it("goes without faces when the overlay is late, and numbers nothing after its deadline", async () => {
    let started = false;
    const { room, conn, drawn } = build({
      faces: (_p, signal) =>
        new Promise((_resolve, reject) => {
          started = true;
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        })
    });
    show(conn, T0 + 500, "raw");
    const request = room.judge.request("u000001");
    // Real turns, not fake time: the deadline must not move before the service is asked.
    while (!started) await new Promise<void>((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(FACES.timeoutMs);
    const judge = await request.picture;
    expect(judge).not.toHaveProperty("faces");
    expect(judge?.base64).toBe(jpeg("raw").toString("base64"));
    expect(await request.brain).toBeUndefined();
    expect(drawn).toHaveLength(0);
    expect(existsSync(path.join(dataDir, "face-library"))).toBe(false);
  });

  it("goes without faces under a model the thresholds were not calibrated on", async () => {
    const { room, conn, drawn } = build({
      model: async () => "another-model",
      faces: async () => ({ faces: [wireFace(0)], ms: 5 })
    });
    show(conn, T0 + 500, "raw");
    expect(await room.judge.request("u000001").picture).not.toHaveProperty("faces");
    expect(drawn).toHaveLength(0);
  });

  it("is absent without the face keys: no brain copy, and the judge's picture as before", async () => {
    const { room, conn } = build({}, PLAIN);
    show(conn, T0 + 500, "raw");
    const request = room.judge.request("u000001");
    expect(request.brain).toBeUndefined();
    expect(await request.picture).toEqual({
      at: T0 + 500,
      mime: "image/jpeg",
      base64: jpeg("raw").toString("base64")
    });
  });
});

describe("face configuration", () => {
  const SIGHT = {
    CEREBELLUM_SIGHT_ROOMS: "office",
    CEREBELLUM_SIGHT_WIDTH: "1280",
    CEREBELLUM_SIGHT_HEIGHT: "720",
    CEREBELLUM_SIGHT_DECISION_WIDTH: "1280",
    CEREBELLUM_SIGHT_DECISION_HEIGHT: "720",
    CEREBELLUM_SIGHT_FRESH_MS: "1000",
    CEREBELLUM_SIGHT_CLIP_PRE_MS: "1000",
    CEREBELLUM_SIGHT_CLIP_POST_MS: "1000",
    CEREBELLUM_SIGHT_RETENTION_DAYS: "30",
    CEREBELLUM_SIGHT_SWEEP_MS: "3600000",
    CEREBELLUM_SIGHT_STORE_DIR: "/srv/sight/store",
    CEREBELLUM_SIGHT_FFMPEG: "/usr/bin/ffmpeg",
    CEREBELLUM_SIGHT_ACK_PHRASE: "嗯？",
    CEREBELLUM_SIGHT_FACING_THRESHOLD: "0.5",
    CEREBELLUM_SIGHT_D1_URL: "http://127.0.0.1:31211/v1/system_one",
    CEREBELLUM_SIGHT_D1_TIMEOUT_MS: "300",
    CEREBELLUM_SIGHT_VIDEO_CODEC: "avc1.42E01F",
    CEREBELLUM_SIGHT_VIDEO_FPS: "25",
    CEREBELLUM_SIGHT_VIDEO_BITRATE: "800000",
    CEREBELLUM_SIGHT_VIDEO_KEY_INTERVAL_MS: "2000"
  };
  const FACE_KEYS = {
    CEREBELLUM_SIGHT_FACE_URL: "http://127.0.0.1:31300",
    CEREBELLUM_SIGHT_FACE_TIMEOUT_MS: "200",
    CEREBELLUM_SIGHT_FACE_MODEL: MODEL,
    CEREBELLUM_SIGHT_FACE_MATCH_FLOOR: "0.5",
    CEREBELLUM_SIGHT_FACE_MATCH_MARGIN: "0.1",
    CEREBELLUM_SIGHT_FACE_MIN_EYE_PX: "12",
    CEREBELLUM_SIGHT_FACE_MIN_DET_SCORE: "0.5",
    CEREBELLUM_SIGHT_FACE_MAX_NOSE_OFFSET: "0.25",
    CEREBELLUM_SIGHT_BRAIN_WIDTH: "640",
    CEREBELLUM_SIGHT_BRAIN_HEIGHT: "360"
  };

  it("is off without the face URL, and sight is what it was", () => {
    expect(readSightConfig(SIGHT)).not.toHaveProperty("faces");
  });

  it("refuses a face key without the URL, and the URL without rooms", () => {
    expect(() => readSightConfig({ ...SIGHT, CEREBELLUM_SIGHT_FACE_MATCH_FLOOR: "0.5" })).toThrow(
      "CEREBELLUM_SIGHT_FACE_MATCH_FLOOR"
    );
    expect(() => readSightConfig({ CEREBELLUM_SIGHT_FACE_URL: "http://127.0.0.1:31300" })).toThrow(
      "CEREBELLUM_SIGHT_FACE_URL"
    );
  });

  it("names every missing face value, none of which has a default", () => {
    for (const key of Object.keys(FACE_KEYS).filter((k) => k !== "CEREBELLUM_SIGHT_FACE_URL")) {
      expect(() => readSightConfig({ ...SIGHT, ...FACE_KEYS, [key]: undefined })).toThrow(key);
    }
  });

  it("refuses values outside their range", () => {
    for (const [key, value] of [
      ["CEREBELLUM_SIGHT_FACE_MATCH_FLOOR", "1.5"],
      ["CEREBELLUM_SIGHT_FACE_MATCH_MARGIN", "-0.1"],
      ["CEREBELLUM_SIGHT_FACE_MIN_DET_SCORE", "2"],
      ["CEREBELLUM_SIGHT_FACE_TIMEOUT_MS", "0"],
      ["CEREBELLUM_SIGHT_BRAIN_WIDTH", "640.5"]
    ] as const) {
      expect(() => readSightConfig({ ...SIGHT, ...FACE_KEYS, [key]: value })).toThrow(key);
    }
  });

  it("reads every face value", () => {
    expect(readSightConfig({ ...SIGHT, ...FACE_KEYS })?.faces).toEqual(FACES);
  });
});
