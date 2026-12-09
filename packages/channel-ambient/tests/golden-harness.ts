// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * Scripted sessions through the real bridge (hub, runtime, reducer, room store), recorded as one
 * transcript: every frame to the cerebellum, every frame to each edge, every row written, every
 * brain call and every skip account. The transcripts of the base build are committed under
 * `tests/golden/`; a room without the mouth switch must reproduce them exactly.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ChannelCommandParams, ChannelIngressParams } from "@openduo/protocol";

import { createAmbientBridge, type AmbientBridge, type BridgeDeps } from "../src/bridge/assemble";
import type { CereSocket } from "../src/bridge/cere-client";
import { createBridgeRoomStore } from "../src/bridge/room-store";
import type { BridgeTuning } from "../src/bridge/tuning";
import { createAmbientStore } from "../src/server/store";

export const GOLDEN_TUNING: BridgeTuning = {
  turnThinkingIntervalMs: 2_000,
  heartbeatMs: 15_000,
  backoff: { initialMs: 500, maxMs: 8_000, factor: 2 },
  uplink: { maxInflightBytes: 64_000, maxQueuedPackets: 100, packetMs: 20 },
  downlink: { maxQueuedPackets: 100, maxInflightMs: 100 },
  audioParams: { rate: 16_000, frameMs: 120 },
  seat: { starveMs: 15_000, checkMs: 5_000 }
};

/** One Opus packet whose TOC decodes to 20 ms. */
export const PACKET = new Uint8Array([1]);

type Frame = Record<string, unknown>;

/** One line of the transcript, in the order it happened. */
export type GoldenEntry =
  | { to: "cerebellum"; frame: Frame }
  | { to: "cerebellum"; audio: number }
  | { to: "edge"; edge: string; frame: Frame }
  | { to: "edge"; edge: string; audio: number }
  | { to: "brain"; text: string; key: string }
  | { to: "brain"; command: string }
  | { to: "row"; row: Frame }
  | { to: "event"; event: Frame };

export type GoldenHarness = ReturnType<typeof buildGolden>;

const open: Array<{ bridge: AmbientBridge; dir: string }> = [];

/** Close every bridge the harness built and remove its directory. */
export async function closeGoldens(): Promise<void> {
  for (const { bridge, dir } of open.splice(0)) {
    bridge.close();
    await new Promise((r) => setTimeout(r, 0));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Let promise chains (row appends, brain hand-offs) run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0));
}

/**
 * Build one room. `heard` answers each `cancel` the bridge sends with this heard text, as the
 * cerebellum's receipt does. `extra` adds bridge dependencies (the mouth switch).
 */
export function buildGolden(
  input: { heard?: (speechId: string) => string; extra?: Partial<BridgeDeps> } = {}
) {
  const dir = mkdtempSync(path.join(tmpdir(), "ambient-golden-"));
  const store = createAmbientStore({ dir });
  const log: GoldenEntry[] = [];
  const handlers = new Map<string, (a?: unknown, b?: unknown) => void>();
  let rowsSeen = 0;
  let eventsSeen = 0;
  let calls = 0;

  const socket: CereSocket = {
    send: (data, binary) => {
      if (binary) {
        log.push({ to: "cerebellum", audio: (data as Uint8Array).length });
        return;
      }
      const frame = JSON.parse(String(data)) as Frame;
      log.push({ to: "cerebellum", frame });
      if (frame.ev !== "cancel" || typeof frame.speech_id !== "string") return;
      const heard = input.heard?.(frame.speech_id) ?? "";
      handlers.get("message")?.(
        JSON.stringify({ ev: "cancel_ack", speech_id: frame.speech_id, heard_text: heard }),
        false
      );
    },
    close: () => handlers.get("close")?.(),
    ping: () => {},
    bufferedAmount: () => 0,
    on: (event, fn) => {
      handlers.set(event, fn);
    }
  };

  // Store writes are file appends: a transcript waits for every one in flight, so where a row
  // lands in it does not depend on how fast the disk is.
  const roomStore = createBridgeRoomStore({ store });
  const inflight = new Set<Promise<unknown>>();
  const track = <T>(write: Promise<T>): Promise<T> => {
    inflight.add(write);
    void write.then(
      () => inflight.delete(write),
      () => inflight.delete(write)
    );
    return write;
  };
  const bridge = createAmbientBridge({
    room: { roomId: "office", sessionKey: "ambient:office:0123456789ab", cwdAbs: dir },
    store: {
      ...roomStore,
      appendImlog: (entries) => track(roomStore.appendImlog(entries)),
      persistUtterance: (item) => track(roomStore.persistUtterance(item)),
      appendTranscript: (row) => track(roomStore.appendTranscript(row))
    },
    inboxDir: path.join(dir, "inbox"),
    ingress: async (params: ChannelIngressParams) => {
      calls += 1;
      log.push({
        to: "brain",
        text: params.text ?? "",
        key: params.idempotency_key ?? ""
      });
      return { event_id: `evt-${calls}` };
    },
    command: async (params: ChannelCommandParams) => {
      log.push({ to: "brain", command: params.command });
      /**
       * A real cancel is a daemon round trip, which the record writes in flight beat. Here it
       * returns at once, so a report sent after it could read the record before a cut row lands.
       */
      while (inflight.size) await Promise.allSettled([...inflight]);
      return {};
    },
    buildIngressParams: (i) => ({
      session_key: i.sessionKey,
      cwd_abs: i.cwdAbs,
      text: i.text || undefined,
      idempotency_key: i.messageId ? `m:${i.messageId}` : i.reportId ? `r:${i.reportId}` : "",
      source_kind: "ambient",
      channel_id: "ambient-office"
    }),
    roomKnowledge: () => ({}),
    tenantNotesPath: path.join(dir, "people.md"),
    cerebellum: { url: "wss://cere.test/", token: "t", connect: () => socket },
    tuning: GOLDEN_TUNING,
    explainCamera: false,
    now: () => 0,
    scheduler: { after: () => () => {} },
    ...input.extra
  });
  open.push({ bridge, dir });
  bridge.start();

  /** Rows and skip accounts written since the last look, appended to the transcript. */
  const collect = (): void => {
    // Every day's file, in date order: a run across midnight writes into two.
    const dayFiles = (prefix: string): string[] =>
      readdirSync(dir)
        .filter((name) => name.startsWith(prefix) && name.endsWith(".jsonl"))
        .sort()
        .map((name) => path.join(dir, name));
    const rows = dayFiles("imlog-").flatMap(readLines);
    for (const row of rows.slice(rowsSeen)) log.push({ to: "row", row });
    rowsSeen = rows.length;
    const events = dayFiles("events-").flatMap(readLines);
    for (const event of events.slice(eventsSeen)) log.push({ to: "event", event });
    eventsSeen = events.length;
  };

  const edge = (id: string, options: { audio?: boolean } = {}) => {
    const port = bridge.attachEdge(
      {
        id,
        send: (frame) => log.push({ to: "edge", edge: id, frame }),
        sendAudio: (p) => log.push({ to: "edge", edge: id, audio: p.length })
      },
      options
    );
    return {
      port,
      send: (frame: Frame) => port.text(JSON.stringify(frame))
    };
  };

  /** Let promise chains run and every store write in flight land. */
  const quiesce = async (): Promise<void> => {
    for (;;) {
      await settle();
      if (!inflight.size) return;
      await Promise.allSettled([...inflight]);
    }
  };

  return {
    bridge,
    dir,
    settle: quiesce,
    /** The cerebellum link opens. */
    connect: () => handlers.get("open")?.(),
    /** The cerebellum link closes. */
    disconnect: () => handlers.get("close")?.(1006, Buffer.from("")),
    say: (frame: Frame) => handlers.get("message")?.(JSON.stringify(frame), false),
    audio: (n: number) => {
      for (let i = 0; i < n; i += 1) handlers.get("message")?.(PACKET, true);
    },
    /** A capture device: attaches and claims the seat with `hello`. */
    capture: (id: string, audio?: boolean) => {
      const e = edge(id, audio === undefined ? {} : { audio });
      e.send({ type: "hello", edge: "device", aec: true });
      return e;
    },
    /** A room utterance the judge hands to the brain. */
    ingress: (uttId: string, text: string, extra: Frame = {}) => {
      handlers.get("message")?.(
        JSON.stringify({
          ev: "transcript",
          utt_id: uttId,
          at: "2026-01-01T00:00:00.000Z",
          text,
          speaker: "V1",
          spk_status: null
        }),
        false
      );
      handlers.get("message")?.(
        JSON.stringify({
          ev: "action",
          action: "ingress",
          utt_id: uttId,
          text,
          why: "addressed to the terminal",
          ...extra
        }),
        false
      );
    },
    record: (id: string, replyTo: string | undefined, text: string) =>
      bridge.onBrainOutput({
        id,
        ...(replyTo ? { in_reply_to_event_id: replyTo } : {}),
        payload: { text }
      } as never),
    stream: (replyTo: string, chunk: string) =>
      bridge.onBrainStream({ chunk, inReplyToEventId: replyTo }),
    /** Everything recorded so far, normalized so it does not depend on the date or directory. */
    async transcript(): Promise<GoldenEntry[]> {
      await quiesce();
      collect();
      return normalize(log, dir) as GoldenEntry[];
    }
  };
}

function readLines(file: string): Frame[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Frame);
}

/** Replace what differs between runs (the directory, the date, wall-clock times) with markers. */
function normalize(value: unknown, dir: string): unknown {
  if (typeof value === "string") {
    return value
      .split(dir)
      .join("<dir>")
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, "<time>")
      .replace(/\d{4}-\d{2}-\d{2}/g, "<date>")
      .replace(/\b\d{2}:\d{2}:\d{2}\b/g, "<clock>")
      .replace(/time_span="[^"]*"/g, 'time_span="<span>"');
  }
  if (Array.isArray(value)) return value.map((v) => normalize(v, dir));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // Wall-clock fields and cursors that come from it.
      if (k === "at" && typeof v === "string") out[k] = "<time>";
      else if (k === "seq" || k === "ts") out[k] = typeof v;
      else out[k] = normalize(v, dir);
    }
    return out;
  }
  return value;
}
