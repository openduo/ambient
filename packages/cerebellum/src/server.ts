// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * WebSocket transport for the cerebellum boundary. Each connection owns one room
 * session; perception and synthesis stay behind injected ports.
 */

import {
  createServer as createHttpServer,
  type RequestListener,
  type Server as HttpServer
} from "node:http";
import { createServer as createHttpsServer, Server as HttpsServer } from "node:https";

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { WebSocketServer, type WebSocket } from "ws";

import {
  BINARY_DROP_LOG_EVERY,
  CERE_CLOSE,
  CERE_PROTOCOL_MAJOR,
  JSON_BODY_MAX_BYTES,
  MEDIA_KIND_VIDEO,
  SPEECH_CONTENT_TYPE,
  SYNTHESIZE_PATH,
  cereRecordValidationError,
  decodeCereMediaFrame,
  encodeVoiceNoteBody,
  isCereUplinkFrame,
  isSynthesizeRequestBody
} from "@openduo/ambient-protocol";

import { CerebellumSession, type BinaryDropRule, type SessionSink } from "./session";
import type { Perception, Synthesis } from "./ports";
import type { VoiceNoteTranscriber } from "./voice-note";
import type { SightConnection } from "./sight/room";

export type CerebellumServerOptions = {
  port: number;
  /** Required because Node otherwise binds the whole-room audio socket on all interfaces. */
  host: string;
  /** Bearer token. Mandatory even on a private network: the payload is whole-room audio. */
  token: string;
  /**
   * TLS PEM contents. Keeping cert and key in one optional object makes partial
   * TLS configuration unrepresentable; file I/O remains at the assembly point.
   */
  tls?: { cert: string; key: string };
  /** Required deployment knob for detecting half-open connections. */
  heartbeatMs: number;
  /**
   * Create fresh mutable detector state for each connection. `tenant` is the `open` frame's: rooms
   * of one tenant share face numbers; absent, the room is its own tenant.
   */
  createPorts: (
    room: string,
    tenant?: string
  ) => {
    perception: Perception;
    synthesis: Synthesis;
    transcribeVoiceNote: VoiceNoteTranscriber;
    /** This connection's sight, for a room that has it. */
    sight?: SightConnection;
  };
  createSpeechIdFactory: (room: string) => () => string;
  /**
   * The synthesis behind `POST /synthesize` (reads aloud), for the room the read names: metered in
   * that room's usage. It opens a provider session per call and touches no room session.
   */
  readAloud: (room: string) => Synthesis;
  onLog?: (message: string, detail?: Record<string, unknown>) => void;
};

export type RunningServer = {
  /** Actual bound address, exposed for verification. */
  port: number;
  host: string;
  /** Actual transport mode, derived from the running server rather than configuration. */
  tls: boolean;
  /** Replace the live TLS context without disconnecting room sessions. */
  reloadTls: (material: { cert: string; key: string }) => void;
  close: () => Promise<void>;
};

/**
 * Whether the `count`th drop on a connection is logged, for both binary drop logs, "binary before
 * open, dropped" and "bad binary frame": the first, then every `BINARY_DROP_LOG_EVERY`th.
 */
function binaryDropLogDue(count: number): boolean {
  return count === 1 || count % BINARY_DROP_LOG_EVERY === 0;
}

/** A dropped binary frame: the rule it broke and byte 0 as received (absent for an empty frame). */
type BinaryDrop = { rule: BinaryDropRule; kind?: number };

/**
 * Dispatch one uplink binary frame of an open connection by byte 0, the kind byte. The WebSocket's
 * binary flag has already told it from text; the kind byte only separates audio from video.
 * `0x01`: byte 0 is stripped and the Opus packet behind it goes to the room's audio stream
 * unchanged. `0x02`: a video part, for the session's video path. Any other byte 0, an empty frame
 * and a one-byte audio frame (no Opus packet) are drops. Returns the drop, or null when taken.
 */
function dispatchBinary(session: CerebellumSession, bytes: Uint8Array): BinaryDrop | null {
  if (bytes[0] === MEDIA_KIND_VIDEO) {
    const rule = session.handleVideoPart(bytes);
    return rule === null ? null : { rule, kind: MEDIA_KIND_VIDEO };
  }
  const frame = decodeCereMediaFrame(bytes);
  if (!frame.ok) return { rule: frame.error, kind: frame.kindByte };
  // Byte 0 is not the video kind, so a decoded frame that is not a failure is audio.
  if (frame.kind === "audio") session.handleAudio(frame.opus);
  return null;
}

export async function startCerebellumServer(
  options: CerebellumServerOptions
): Promise<RunningServer> {
  const log = options.onLog ?? (() => {});
  const handleRequest: RequestListener = (req, res) => {
    if (req.url?.startsWith("/health")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (
      req.method === "POST" &&
      new URL(req.url ?? "/", "http://localhost").pathname === SYNTHESIZE_PATH
    ) {
      void synthesizeRoute(req, res, options.token, options.readAloud, log);
      return;
    }
    res.writeHead(404);
    res.end();
  };

  /** Plaintext and TLS modes share all WebSocket behavior after server creation. */
  const server: HttpServer | HttpsServer = options.tls
    ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, handleRequest)
    : createHttpServer(handleRequest);

  /** Derive transport mode from the running server so verification cannot mirror bad configuration. */
  const tls = server instanceof HttpsServer;

  const wss = new WebSocketServer({ noServer: true });

  /**
   * The one live connection per room. Room state (judge, voices, ids) is room-scoped and shared,
   * but the mouth and the judge's event sink are not: two live connections would send one link's
   * judgments to the other and let the older link's late close settle the newer link's speech.
   */
  const live = new Map<string, { ws: WebSocket; finish: () => void }>();

  server.on("upgrade", (req, socket, head) => {
    const auth = req.headers.authorization ?? "";
    if (auth !== `Bearer ${options.token}`) {
      // Do not explain why — information about authentication failure is itself
      // an attack surface.
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws: WebSocket) => {
    /**
     * `open.room` owns room identity, and the session cannot exist before that
     * frame. Pre-open control and audio therefore have no owner and are dropped.
     */
    let room = "";
    let session: CerebellumSession | null = null;
    let finished = false;

    const sink: SessionSink = {
      sendFrame: (frame) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
      },
      sendAudio: (packet) => {
        if (ws.readyState === ws.OPEN) ws.send(packet, { binary: true });
      }
    };

    /**
     * Discriminate by `isBinary`, **not content sniffing**.
     * Opus packets contain arbitrary bytes and have a nonzero chance of forming
     * valid UTF-8/JSON by coincidence — once mis-sniffed, an audio packet enters
     * the state machine as a control frame. Within the binary lane the kind byte
     * (`dispatchBinary`) separates audio from video; it is a field of the frame, not a guess.
     */
    let binaryBeforeOpen = 0;
    let badBinary = 0;
    ws.on("message", (data: Buffer, isBinary: boolean) => {
      // A superseded or closing connection no longer owns its room.
      if (finished) return;
      if (isBinary) {
        if (session) {
          const drop = dispatchBinary(session, data);
          if (drop && binaryDropLogDue(++badBinary)) {
            log("bad binary frame", { room, kind: drop.kind, rule: drop.rule, count: badBinary });
          }
        } else if (binaryDropLogDue(++binaryBeforeOpen)) {
          /* The drop must be loud. Audio arriving before `open` used to vanish
           * here without a trace, which made "audio never arrived" and "audio
           * arrived but was dropped" indistinguishable while a room sat deaf for
           * an hour. Rate-limited: first frame, then every 500th (~30 s of 60 ms
           * packets). Every binary frame is counted here, video included: with no
           * session there is no room to give its kind a meaning. */
          log("binary before open, dropped", { count: binaryBeforeOpen });
        }
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString("utf8"));
      } catch {
        log("bad frame: not json", { room });
        return;
      }
      if (!isCereUplinkFrame(parsed)) {
        log("bad frame: not an uplink frame", { room, error: cereRecordValidationError(parsed) });
        return;
      }
      if (!session) {
        if (parsed.ev !== "open") {
          log("frame before open", { ev: parsed.ev });
          return;
        }
        /** Refuse before touching any room state: a mismatched channel would misread the wire. */
        const major = parsed.protocol ?? 1;
        if (major !== CERE_PROTOCOL_MAJOR) {
          log("unsupported protocol", { room: parsed.room, protocol: major });
          finish();
          ws.close(
            CERE_CLOSE.unsupportedProtocol,
            `unsupported protocol; serves ${CERE_PROTOCOL_MAJOR}`
          );
          return;
        }
        room = parsed.room;
        /**
         * Close the older connection synchronously, before this one builds its session: its
         * close must settle its own speech, not the one this connection is about to start.
         */
        const prior = live.get(room);
        if (prior) {
          log("connection superseded", { room });
          prior.finish();
          // close, not terminate: the code must reach a live peer or it would redial and loop. A
          // dead peer is reaped by ws's close timeout; its room state is already released.
          prior.ws.close(CERE_CLOSE.superseded, "superseded");
        }
        live.set(room, { ws, finish });
        /** Log port construction here because this is the cerebellum's reconnect seam. */
        options.onLog?.("connection opened", {
          room,
          ...(parsed.tenant !== undefined ? { tenant: parsed.tenant } : {}),
          edge: parsed.edge,
          contextRows: parsed.context?.length ?? 0
        });
        const { perception, synthesis, transcribeVoiceNote, sight } = options.createPorts(
          room,
          parsed.tenant
        );
        session = new CerebellumSession({
          perception,
          synthesis,
          transcribeVoiceNote,
          ...(sight ? { sight } : {}),
          sink,
          nextSpeechId: options.createSpeechIdFactory(room),
          // The echo gate's reverberation window uses this (`MouthState.spokenText`).
          // Production uses wall-clock time.
          now: () => Date.now(),
          onLog: (m, d) => options.onLog?.(m, { room, ...d })
        });
      }
      session.handleFrame(parsed);
    });

    // Heartbeat: a half-open TCP connection is invisible without one.
    let alive = true;
    ws.on("pong", () => {
      alive = true;
    });
    const beat = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, options.heartbeatMs);

    /** Runs once: `error` and `close` both fire, and a superseded connection is finished early. */
    function finish(): void {
      if (finished) return;
      finished = true;
      clearInterval(beat);
      if (live.get(room)?.ws === ws) live.delete(room);
      // Close all in-flight and queued synthesis, or the channel side retains
      // permanent SPEAKING.
      // A connection that never reached `open` has no session and nothing to close.
      session?.close();
    }
    ws.on("close", finish);
    ws.on("error", (err) => {
      log("socket error", { room, error: String(err) });
      finish();
    });
  });

  await new Promise<void>((resolve) => server.listen(options.port, options.host, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  const boundHost = typeof address === "object" && address ? address.address : options.host;
  /** Log actual transport state rather than echoing configuration. */
  log("cerebellum listening", { host: boundHost, port, tls });

  return {
    port,
    host: boundHost,
    tls,
    reloadTls: (material) => {
      /** Preserve certificate chains; plaintext servers have no secure context to replace. */
      if (server instanceof HttpsServer) server.setSecureContext(material);
    },
    close: async () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

/**
 * `POST /synthesize`: synthesize one text and stream its Opus packets back in the voice message
 * framing. The token is checked before the body is read. Before the first packet a failure is a
 * 502; after it the response is destroyed, so the caller never mistakes a cut read for a whole one.
 * A request that closes early aborts the synthesis.
 */
async function synthesizeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  synthesisFor: (room: string) => Synthesis,
  log: (message: string, detail?: Record<string, unknown>) => void
): Promise<void> {
  if ((req.headers.authorization ?? "") !== `Bearer ${token}`) {
    res.once("finish", () => req.destroy());
    res.writeHead(401);
    res.end();
    return;
  }
  const fail = (code: number, error: string): void => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify({ error }));
  };
  let body: unknown;
  try {
    const parts: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      total += (chunk as Buffer).length;
      if (total > JSON_BODY_MAX_BYTES) {
        res.once("finish", () => req.destroy());
        fail(413, "body_too_large");
        return;
      }
      parts.push(chunk as Buffer);
    }
    body = JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    // A request that broke mid-body has no one to answer; `fail` writes into a closed response.
    if (!res.destroyed) fail(400, "bad_body");
    return;
  }
  if (!isSynthesizeRequestBody(body)) {
    fail(400, "bad_body");
    return;
  }
  const id = `read-${randomUUID()}`;
  let started = false;
  let settled = false;
  const handle = synthesisFor(body.room).begin(
    id,
    {
      // A read-aloud response is a plain audio body: no declaration to send.
      onReady() {},
      onChunk(packet) {
        if (settled) return;
        if (!started) {
          started = true;
          res.writeHead(200, { "content-type": SPEECH_CONTENT_TYPE });
        }
        res.write(encodeVoiceNoteBody([packet]));
      },
      onDone() {
        if (settled) return;
        settled = true;
        if (!started) {
          // Synthesis that produced no audio cannot be read.
          log("read aloud produced no audio", { id });
          fail(502, "synthesis_failed");
          return;
        }
        res.end();
      },
      onError(message) {
        if (settled) return;
        settled = true;
        log("read aloud failed", { id, started, error: message });
        if (started) res.destroy();
        else fail(502, "synthesis_failed");
      }
    },
    "answer"
  );
  res.on("close", () => {
    if (settled) return;
    settled = true;
    handle.abort();
  });
  handle.push(body.text);
  handle.end();
}
