// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * ── Sight in the judge ──
 *
 * A request without a picture must be the request a judge without sight sends, byte for byte; a
 * request with one carries the frozen wording; and the fast acknowledgement speaks only for a wake
 * name said facing the device, then stands in for the interval's own filler.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AmbientIngressPicture } from "@openduo/ambient-protocol";

import type { PerceivedAction, PerceptionEvents } from "../../src/ports";
import { createSessionJudge } from "../../src/ports/session-judge";
import type { FacingResult, SightJudge } from "../../src/sight/room";
import { systemWithCamera, type RequestPicture } from "../../src/sight/wording";
import {
  createOpenAiJudge,
  type JudgeFn,
  type JudgeRequest,
  type JudgeResponse
} from "../../src/understand/session/client";
import { buildSessionSystemPrompt } from "../../src/understand/session/prompt";
import { createMemoryRecord } from "../../src/wake/memory-record";
import type { TranscriptRow } from "../../src/wake/room-record";

const AT = "2026-10-29T02:00:00.000Z";
const NOW = Date.parse(AT);
const PICTURE: RequestPicture = { at: NOW - 200, mime: "image/jpeg", base64: "/9j/AAAA" };

function row(text: string): TranscriptRow {
  return { at: AT, text, speaker: "V1", spk_status: "assigned" };
}

const decision = (args: Record<string, unknown>): JudgeResponse => ({
  calls: [{ id: "c1", name: "decision", argumentsJson: JSON.stringify(args) }],
  content: ""
});
const NONE = decision({ rows: [{ text: "早", speaker: "V1" }], action: "none" });
const INGRESS_ARGS = {
  rows: [{ text: "多多查一下天气", speaker: "V1" }],
  action: "ingress",
  text: "查一下天气",
  why: "named",
  say: "我查下"
};

/** One streamed decision, as the OpenAI wire carries it. */
function sse(args: Record<string, unknown>): Response {
  const chunks = [
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "c1",
                function: { name: "decision", arguments: JSON.stringify(args) }
              }
            ]
          }
        }
      ]
    },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
  ];
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * The real client over a captured wire: every body it would have sent, as bytes. `refuse` answers
 * a body that carries a picture with that response instead.
 */
function wireJudge(refuse?: () => Response | Promise<Response>): {
  judge: JudgeFn;
  bodies: string[];
} {
  const bodies: string[] = [];
  const judge = createOpenAiJudge({
    url: "http://judge.test/v1/chat/completions",
    model: "m",
    fetchImpl: (async (_url: string, init: RequestInit) => {
      const body = String(init.body);
      bodies.push(body);
      if (refuse && body.includes('"image_url"')) return refuse();
      return sse({ rows: [], action: "none" });
    }) as unknown as typeof fetch
  });
  return { judge, bodies };
}

function fakeSight(opts: {
  picture?: RequestPicture | (() => Promise<RequestPicture | undefined>);
  facing?: () => Promise<FacingResult> | FacingResult;
  /** The brain's copy, by the request's carrier; absent: faces are off. */
  brain?: (carrier: string) => AmbientIngressPicture | undefined;
}) {
  const notes: Array<Record<string, unknown>> = [];
  const requested: string[] = [];
  const faced: string[] = [];
  const sight: SightJudge = {
    ackPhrase: "嗯？",
    facingThreshold: 0.5,
    request(carrier) {
      requested.push(carrier);
      const { picture, brain } = opts;
      if (!picture) return { turnId: `turn-${carrier}` };
      return {
        turnId: `turn-${carrier}`,
        picture: typeof picture === "function" ? picture() : Promise.resolve(picture),
        ...(brain ? { brain: Promise.resolve(brain(carrier)) } : {})
      };
    },
    async facing(uttId) {
      faced.push(uttId);
      return (await opts.facing?.()) ?? { kind: "no_picture", reason: "no fresh picture" };
    },
    note: (event) => void notes.push(event)
  };
  return { sight, notes, requested, faced };
}

function harness(opts: {
  judge: JudgeFn;
  sight?: SightJudge;
  mouthBusy?: () => boolean;
  onReaction?: PerceptionEvents["onReaction"];
}) {
  const actions: PerceivedAction[] = [];
  const logs: Array<{ message: string; detail?: Record<string, unknown> }> = [];
  const judge = createSessionJudge({
    judge: opts.judge,
    now: () => NOW,
    timeoutMs: 15000,
    ...(opts.sight ? { sight: opts.sight } : {}),
    onLog: (message, detail) => void logs.push({ message, ...(detail ? { detail } : {}) })
  });
  judge.open(
    {
      onSpeechStart: () => {},
      onSpeechEnd: () => {},
      onTranscript: () => {},
      onAction: (action) => void actions.push(action),
      onImlog: () => {},
      ...(opts.onReaction ? { onReaction: opts.onReaction } : {})
    },
    { mouthBusy: opts.mouthBusy ?? (() => false), mind: () => ({ working: false }) }
  );
  const memory = createMemoryRecord({ maxRows: 100 });
  let seq = 0;
  return {
    actions,
    logs,
    submit(text: string): string {
      seq += 1;
      const uttId = `u${seq}`;
      const transcript = row(text);
      memory.append(transcript);
      judge.submit({ rows: [{ uttId, row: transcript }], record: memory, knowledge: {} });
      return uttId;
    },
    /** One segment split into rows, as the ear returns several speakers' rows. */
    submitSplit(texts: string[]): string[] {
      seq += 1;
      const rows = texts.map((text, i) => ({ uttId: `u${seq}.${i + 1}`, row: row(text) }));
      for (const r of rows) memory.append(r.row);
      judge.submit({ rows, record: memory, knowledge: {} });
      return rows.map((r) => r.uttId);
    },
    reopen(events: Partial<PerceptionEvents> = {}) {
      judge.noteMouthGone();
      judge.open(
        {
          onSpeechStart: () => {},
          onSpeechEnd: () => {},
          onTranscript: () => {},
          onAction: (action) => void actions.push(action),
          onImlog: () => {},
          ...events
        },
        { mouthBusy: () => false, mind: () => ({ working: false }) }
      );
    },
    waitForActions: (n: number) =>
      vi.waitFor(() => expect(actions.length).toBeGreaterThanOrEqual(n))
  };
}

const noteOf = (action: PerceivedAction | undefined) =>
  action?.kind === "ingress" ? (action.note ?? "") : "";

describe("a request without a picture", () => {
  it("is byte-identical to the request a judge without sight sends", async () => {
    const plain = wireJudge();
    const seeing = wireJudge();
    const a = harness({ judge: plain.judge });
    const { sight, requested } = fakeSight({});
    const b = harness({ judge: seeing.judge, sight });
    for (const [i, text] of ["早", "多多查一下天气", "好的"].entries()) {
      a.submit(text);
      b.submit(text);
      await a.waitForActions(i + 1);
      await b.waitForActions(i + 1);
    }
    expect(plain.bodies).toHaveLength(3);
    expect(seeing.bodies).toEqual(plain.bodies);
    expect(requested).toEqual(["u1", "u2", "u3"]);
  });

  it("is the request without sight when the picture cannot be made", async () => {
    const plain = wireJudge();
    const failed = wireJudge();
    const a = harness({ judge: plain.judge });
    const { sight } = fakeSight({ picture: async () => undefined });
    const b = harness({ judge: failed.judge, sight });
    const broken = wireJudge();
    const c = harness({
      judge: broken.judge,
      sight: fakeSight({ picture: () => Promise.reject(new Error("scale failed")) }).sight
    });
    for (const h of [a, b, c]) h.submit("多多查一下天气");
    for (const h of [a, b, c]) await h.waitForActions(1);
    expect(failed.bodies).toEqual(plain.bodies);
    expect(broken.bodies).toEqual(plain.bodies);
    expect(c.logs.map((l) => l.message)).toContain("sight picture failed, sent without sight");
  });

  it("is sent, as the request without sight, when the judge refuses the request with its picture", async () => {
    const plain = wireJudge();
    const refusing = wireJudge(() => new Response("cannot decode image", { status: 400 }));
    const a = harness({ judge: plain.judge });
    const { sight, notes } = fakeSight({ picture: PICTURE });
    const b = harness({ judge: refusing.judge, sight });
    a.submit("多多查一下天气");
    b.submit("多多查一下天气");
    await a.waitForActions(1);
    await b.waitForActions(1);
    expect(refusing.bodies).toHaveLength(2);
    expect(refusing.bodies[0]).toContain('"image_url"');
    expect(refusing.bodies[1]).toBe(plain.bodies[0]);
    expect(b.actions[0]).toEqual(a.actions[0]);
    expect(b.logs.map((l) => l.message)).toContain(
      "sight picture refused by the judge, judged blind"
    );
    expect(notes).toContainEqual({ type: "judge_blind_retry", turnId: "turn-u1", status: 400 });
  });

  it("is retried blind on a refusal, never on an overloaded judge", async () => {
    for (const [status, retried] of [
      [400, true],
      [500, true],
      [429, false],
      [503, false]
    ] as const) {
      const wire = wireJudge(() => new Response("no", { status }));
      const { sight, notes } = fakeSight({ picture: PICTURE });
      const h = harness({ judge: wire.judge, sight });
      h.submit("多多查一下天气");
      await h.waitForActions(1);
      expect(wire.bodies, String(status)).toHaveLength(retried ? 2 : 1);
      expect(
        notes.some((n) => n.type === "judge_blind_retry"),
        String(status)
      ).toBe(retried);
    }
  });

  it("is not retried when the judge fails without refusing", async () => {
    const failing = wireJudge(() => Promise.reject(new Error("socket hang up")));
    const { sight, notes } = fakeSight({ picture: PICTURE });
    const h = harness({ judge: failing.judge, sight });
    h.submit("多多查一下天气");
    await h.waitForActions(1);
    expect(failing.bodies).toHaveLength(1);
    expect(notes.map((n) => n.type)).not.toContain("judge_blind_retry");
  });

  it("is the client's body with no field added", async () => {
    const { judge, bodies } = wireJudge();
    const messages = [
      { role: "system" as const, content: buildSessionSystemPrompt() },
      { role: "user" as const, content: "[CURRENT INPUT]\n[10:00:00] V1: 早" }
    ];
    await judge({ messages, tools: [], timeoutMs: 1000 });
    await judge({ messages, tools: [], timeoutMs: 1000, dumpStamp: "stamp-1" });
    expect(bodies[1]).toBe(bodies[0]);
    expect(Object.keys(JSON.parse(bodies[0]!) as object)).not.toContain("camera");
  });
});

describe("a request with a picture", () => {
  let dumpDir = "";
  const before = process.env.CEREBELLUM_DUMP_UNDERSTAND_DIR;
  afterEach(() => {
    if (before === undefined) delete process.env.CEREBELLUM_DUMP_UNDERSTAND_DIR;
    else process.env.CEREBELLUM_DUMP_UNDERSTAND_DIR = before;
    if (dumpDir) rmSync(dumpDir, { recursive: true, force: true });
  });

  it("carries the wording and the picture, and its dump is named by the request id", async () => {
    dumpDir = mkdtempSync(path.join(tmpdir(), "sight-dump-"));
    process.env.CEREBELLUM_DUMP_UNDERSTAND_DIR = dumpDir;
    const { judge, bodies } = wireJudge();
    const { sight } = fakeSight({ picture: PICTURE });
    const h = harness({ judge, sight });
    h.submit("多多查一下天气");
    await h.waitForActions(1);

    const body = JSON.parse(bodies[0]!) as { messages: Array<{ role: string; content: unknown }> };
    expect(body.messages[0]).toEqual({
      role: "system",
      content: systemWithCamera(buildSessionSystemPrompt())
    });
    const camera = body.messages.at(-2)!;
    expect(camera.role).toBe("user");
    expect(camera.content).toEqual([
      { type: "text", text: expect.stringMatching(/^\[CAMERA\]\n\[\d\d:\d\d:\d\d\.\d\]$/) },
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,${PICTURE.base64}` } }
    ]);
    expect(String(body.messages.at(-1)!.content)).toMatch(/^\[CURRENT INPUT\]\n/);
    await vi.waitFor(() =>
      expect(readdirSync(dumpDir).sort()).toEqual([
        "turn-u1-understand-response.json",
        "turn-u1-understand.json"
      ])
    );
  });

  it("records the decision against its request", async () => {
    const { sight, notes } = fakeSight({ picture: PICTURE });
    const h = harness({ judge: async () => NONE, sight });
    h.submit("早");
    await h.waitForActions(1);
    expect(notes).toContainEqual({
      type: "decision",
      turnId: "turn-u1",
      carrier: "u1",
      uttIds: ["u1"],
      kind: "ignore",
      degraded: false,
      fastAck: null
    });
  });
});

describe("the brain's copy of the picture", () => {
  const BRAIN = (carrier: string): AmbientIngressPicture => ({
    at: NOW - 200,
    mime: "image/jpeg",
    data: Buffer.from(`brain copy for ${carrier}`).toString("base64")
  });
  const LABELLED: RequestPicture = { ...PICTURE, faces: true };

  it("rides the ingress its turn decides, and the request carries the face paragraph", async () => {
    const { judge, bodies } = wireJudge();
    const wire = harness({
      judge,
      sight: fakeSight({ picture: LABELLED, brain: BRAIN }).sight
    });
    wire.submit("多多查一下天气");
    await wire.waitForActions(1);
    const body = JSON.parse(bodies[0]!) as { messages: Array<{ content: unknown }> };
    expect(body.messages[0]!.content).toBe(systemWithCamera(buildSessionSystemPrompt(), true));

    const h = harness({
      judge: async () => decision(INGRESS_ARGS),
      sight: fakeSight({ picture: LABELLED, brain: BRAIN }).sight
    });
    h.submit("多多查一下天气");
    await h.waitForActions(1);
    expect(h.actions[0]).toMatchObject({ kind: "ingress", uttId: "u1", picture: BRAIN("u1") });
  });

  it("rides no other decision, and never a later turn's ingress", async () => {
    let turn = 0;
    const h = harness({
      judge: async () => (++turn === 1 ? NONE : decision(INGRESS_ARGS)),
      sight: fakeSight({
        picture: LABELLED,
        brain: (carrier) => (carrier === "u1" ? BRAIN(carrier) : undefined)
      }).sight
    });
    h.submit("早");
    await h.waitForActions(1);
    h.submit("多多查一下天气");
    await h.waitForActions(2);
    expect(h.actions[0]).not.toHaveProperty("picture");
    expect(h.actions[1]).toMatchObject({ kind: "ingress" });
    expect(h.actions[1]).not.toHaveProperty("picture");
  });

  it("is absent when faces are off", async () => {
    const h = harness({
      judge: async () => decision(INGRESS_ARGS),
      sight: fakeSight({ picture: PICTURE }).sight
    });
    h.submit("多多查一下天气");
    await h.waitForActions(1);
    expect(h.actions[0]).toMatchObject({ kind: "ingress" });
    expect(h.actions[0]).not.toHaveProperty("picture");
  });
});

describe("the fast acknowledgement", () => {
  const facing = (p: number) => (): FacingResult => ({
    kind: "ok",
    p,
    pictureAt: NOW - 200,
    frame: "2026-10-29/office/frames/1.jpg",
    ms: 60
  });

  /**
   * A judge whose reply streams the ingress filler, released only after the fast acknowledgement
   * had its chance, which is the order the latencies give (about 65 ms against about 2 s).
   */
  function streamingIngress(gate: Promise<void>, final: JudgeResponse = decision(INGRESS_ARGS)) {
    return async (req: JudgeRequest): Promise<JudgeResponse> => {
      await gate;
      req.onCalls?.([
        {
          id: "c1",
          name: "decision",
          argumentsJson: '{"action": "ingress", "say": "我查下", "rows": []'
        }
      ]);
      return final;
    };
  }

  it("says the phrase at once for the wake name said facing the device, as the interval's filler", async () => {
    const reactions: Array<{ uttId: string; text: string }> = [];
    let acked: () => void = () => {};
    const ackedP = new Promise<void>((resolve) => (acked = resolve));
    const { sight, notes, faced } = fakeSight({ picture: PICTURE, facing: facing(0.9) });
    const h = harness({
      judge: streamingIngress(ackedP),
      sight,
      onReaction: (input) => {
        reactions.push(input);
        acked();
        return true;
      }
    });
    h.submit("多多查一下天气");
    await h.waitForActions(1);

    expect(faced).toEqual(["u1"]);
    expect(reactions).toEqual([{ uttId: "u1", text: "嗯？" }]);
    expect(h.actions[0]).toMatchObject({ kind: "ingress", uttId: "u1" });
    expect(h.actions[0]).not.toHaveProperty("speechText");
    expect(noteOf(h.actions[0])).toContain('you_already_said="嗯？"');
    expect(h.logs.map((l) => l.message)).toContain("early filler declined, fast ack already said");
    expect(h.logs.find((l) => l.message === "sight fast ack outcome")?.detail).toEqual({
      utt: "u1",
      carrier: "u1",
      kind: "ingress",
      mouthBusy: false
    });
    expect(notes).toContainEqual(
      expect.objectContaining({ type: "fast_ack", uttId: "u1", outcome: "said", p: 0.9 })
    );
  });

  it("counts an acknowledgement whose interval was not for the device", async () => {
    let acked: () => void = () => {};
    const ackedP = new Promise<void>((resolve) => (acked = resolve));
    const { sight, notes } = fakeSight({ picture: PICTURE, facing: facing(0.9) });
    const h = harness({
      judge: async () => {
        await ackedP;
        return NONE;
      },
      sight,
      onReaction: () => (acked(), true)
    });
    h.submit("多多真好用");
    await h.waitForActions(1);

    expect(h.actions[0]).toEqual({ kind: "ignore", uttId: "u1" });
    expect(h.logs.find((l) => l.message === "sight fast ack outcome")?.detail).toEqual({
      utt: "u1",
      carrier: "u1",
      kind: "ignore",
      mouthBusy: false
    });
    expect(notes).toContainEqual(expect.objectContaining({ type: "decision", fastAck: "u1" }));
  });

  it.each([
    ["not facing", { facing: facing(0.2) }, {}],
    [
      "no fresh picture",
      { facing: (): FacingResult => ({ kind: "no_picture", reason: "no fresh picture" }) },
      {}
    ],
    [
      "facing check failed",
      { facing: (): FacingResult => ({ kind: "failed", error: "Error: d1 HTTP 500", ms: 3 }) },
      {}
    ],
    ["mouth busy", { facing: facing(0.9) }, { mouthBusy: () => true }],
    ["synthesis busy", { facing: facing(0.9) }, { refuse: true }]
  ] as const)(
    "says nothing when %s, and the judge's own filler stays",
    async (reason, sightOpts, opts) => {
      const reactions: Array<{ uttId: string; text: string }> = [];
      let skipped: () => void = () => {};
      const skippedP = new Promise<void>((resolve) => (skipped = resolve));
      const { sight } = fakeSight({ picture: PICTURE, ...sightOpts });
      const h = harness({
        judge: streamingIngress(skippedP),
        sight,
        ...("mouthBusy" in opts ? { mouthBusy: opts.mouthBusy } : {}),
        onReaction: (input) => {
          if ("refuse" in opts) return false;
          reactions.push(input);
          return true;
        }
      });
      const logs = h.logs;
      const watch = setInterval(() => {
        if (logs.some((l) => l.message === "sight fast ack skipped")) skipped();
      }, 1);
      h.submit("多多查一下天气");
      await h.waitForActions(1);
      clearInterval(watch);

      expect(logs.find((l) => l.message === "sight fast ack skipped")?.detail).toMatchObject({
        utt: "u1",
        reason
      });
      expect(reactions.some((r) => r.text === "嗯？")).toBe(false);
      if (reason !== "mouth busy" && reason !== "synthesis busy") {
        expect(reactions).toEqual([{ uttId: "u1", text: "我查下" }]);
      }
    }
  );

  it("carries the decision on the acknowledged utterance, so the channel keeps it as the filler", async () => {
    const reactions: Array<{ uttId: string; text: string }> = [];
    let acked: () => void = () => {};
    const ackedP = new Promise<void>((resolve) => (acked = resolve));
    const { sight, notes } = fakeSight({ picture: PICTURE, facing: facing(0.9) });
    const h = harness({
      judge: streamingIngress(ackedP),
      sight,
      onReaction: (input) => {
        reactions.push(input);
        acked();
        return true;
      }
    });
    h.submitSplit(["多多", "查一下天气"]);
    await h.waitForActions(2);

    expect(reactions).toEqual([{ uttId: "u1.1", text: "嗯？" }]);
    expect(h.actions.map((a) => [a.uttId, a.kind])).toEqual([
      ["u1.1", "ingress"],
      ["u1.2", "ignore"]
    ]);
    expect(h.actions[0]).not.toHaveProperty("speechText");
    expect(noteOf(h.actions[0])).toContain('you_already_said="嗯？"');
    expect(notes).toContainEqual(
      expect.objectContaining({ type: "decision", turnId: "turn-u1.2", carrier: "u1.1" })
    );
  });

  it("still records the outcome of an acknowledgement said before a reconnect", async () => {
    let acked: () => void = () => {};
    const ackedP = new Promise<void>((resolve) => (acked = resolve));
    let reopen: () => void = () => {};
    const { sight } = fakeSight({ picture: PICTURE, facing: facing(0.9) });
    const h = harness({
      judge: async (req) => {
        await ackedP;
        reopen();
        return streamingIngress(Promise.resolve())(req);
      },
      sight,
      onReaction: () => (acked(), true)
    });
    const second: Array<{ uttId: string; text: string }> = [];
    reopen = () => h.reopen({ onReaction: (input) => (second.push(input), true) });
    h.submit("多多查一下天气");
    await h.waitForActions(1);

    // The new connection never heard it, so the judge's own filler plays there.
    expect(second).toEqual([{ uttId: "u1", text: "我查下" }]);
    expect(noteOf(h.actions[0])).toContain('you_already_said="我查下"');
    expect(h.logs.find((l) => l.message === "sight fast ack outcome")?.detail).toMatchObject({
      utt: "u1",
      kind: "ingress"
    });
  });

  it("never asks about a row without the wake name", async () => {
    const { sight, faced } = fakeSight({ picture: PICTURE, facing: facing(0.9) });
    const h = harness({ judge: async () => NONE, sight, onReaction: () => true });
    h.submit("早上好");
    await h.waitForActions(1);
    expect(faced).toEqual([]);
  });

  it("never follows a decision already made", async () => {
    let answer: (r: FacingResult) => void = () => {};
    const late = new Promise<FacingResult>((resolve) => (answer = resolve));
    const reactions: unknown[] = [];
    const { sight } = fakeSight({ picture: PICTURE, facing: () => late });
    const h = harness({
      judge: async () => NONE,
      sight,
      onReaction: (input) => (reactions.push(input), true)
    });
    h.submit("多多真好用");
    await h.waitForActions(1);
    answer(facing(0.9)());
    await vi.waitFor(() =>
      expect(h.logs.find((l) => l.message === "sight fast ack skipped")?.detail).toMatchObject({
        reason: "already settled"
      })
    );
    expect(reactions).toEqual([]);
  });
});
