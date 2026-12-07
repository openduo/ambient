// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAmbientDaemonClient } from "./daemon/client";
import { resolveChannelDaemonTransport, describeChannelTransport } from "./daemon/transport";
import { loadKnowledgeNotes } from "./room-notes";
import { createAmbientGateway, type RoomEvent } from "./server/gateway";
import { createAmbientHttpServer } from "./server/http";
import { AMBIENT_SOURCE_KIND } from "./daemon/ingress";
import { createAmbientBridge } from "./bridge/assemble";
import { assertEncryptedUrl } from "./bridge/cere-client";
import { createCerebellumChoice } from "./bridge/cerebellum-choice";
import { createBridgeRoomStore } from "./bridge/room-store";
import { createSightCache, readSightCacheConfig } from "./bridge/sight-cache";
import { readBridgeTuning } from "./bridge/tuning";
import { checkFrameDecoder, createFrameDecoder, type FrameDecoder } from "./bridge/video-frame";
import { sharedIngressBuilder } from "./server/ingress-singleton";
import { log, setLogLevel } from "./log";
import { runRoomVerb } from "./verbs/room";
import { runDeviceVerb } from "./verbs/device";
import { createDeviceStore } from "./server/devices";
import { adminSocketPath, startAdminServer, type AdminServer } from "./server/admin";
import { createSessionViewer } from "./server/sessions";
import { readSurfaceConfig } from "./server/surface-config";
import { createPushSender, type PushSender } from "./server/push";

const TAG = "ambient";

/** src/main.ts and dist/plugin.js both sit one level below the package root. */
const PACKAGE_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function die(message: string): never {
  console.error(`[ambient] ${message}`);
  process.exit(1);
}

export async function main(): Promise<void> {
  const level = process.env.ALADUO_LOG_LEVEL?.trim();
  if (level === "debug" || level === "info" || level === "warn" || level === "error") {
    setLogLevel(level);
  }

  const portRaw = process.env.AMBIENT_HTTP_PORT?.trim();
  const port = Number(portRaw);
  if (!portRaw || !Number.isInteger(port) || port < 0 || port > 65535) {
    die(
      "AMBIENT_HTTP_PORT must be a port number; the capture page listens on it. " +
        "Having no default is deliberate: a default lets two instances collide on one port silently."
    );
  }

  const transport = resolveChannelDaemonTransport(process.env);
  log.info(TAG, "daemon transport", { transport: describeChannelTransport(transport) });
  const client = createAmbientDaemonClient(transport);

  // Startup handshake (HTTP, before any session). Reject a malformed shape at startup — downstream,
  // it becomes `work_dir === undefined`, followed by a silently wrong cwd_abs.
  const runtimeInfo = await client.runtimeInfo(AMBIENT_SOURCE_KIND);
  log.info(TAG, "daemon handshake", {
    version: runtimeInfo.version,
    runtime_dir: runtimeInfo.runtime_dir,
    kernel_dir: runtimeInfo.kernel_dir,
    // Keep absence visible because cwd then falls back to work_dir.
    channel_defaults: runtimeInfo.channel_defaults ?? null
  });

  /**
   * The default cerebellum. Required only by a room that uses it (`cerebellumFor` refuses such a
   * room without it); a channel whose rooms all say `cerebellum: none` needs neither value.
   */
  const cerebellumUrl = process.env.AMBIENT_CEREBELLUM_URL?.trim() || "";
  const cerebellumToken = process.env.AMBIENT_CEREBELLUM_TOKEN?.trim() || "";
  if (cerebellumUrl && !cerebellumToken) {
    die(
      "AMBIENT_CEREBELLUM_TOKEN is not set; the cerebellum connection must carry a Bearer token."
    );
  }
  if (cerebellumToken && !cerebellumUrl) {
    die("AMBIENT_CEREBELLUM_TOKEN is set without AMBIENT_CEREBELLUM_URL; they go together.");
  }
  if (cerebellumUrl) log.info(TAG, "cerebellum", { host: new URL(cerebellumUrl).host });

  /** The alternate cerebellum, for rooms whose descriptor says `cerebellum: alt` (see the module). */
  const cerebellumFor = createCerebellumChoice({
    main: cerebellumUrl ? { url: cerebellumUrl, token: cerebellumToken } : null,
    altUrl: process.env.AMBIENT_CEREBELLUM_ALT_URL?.trim() || "",
    altToken: process.env.AMBIENT_CEREBELLUM_ALT_TOKEN?.trim() || "",
    warn: (message, detail) => log.warn(TAG, message, detail),
    info: (message, detail) => log.info(TAG, message, detail)
  });

  // Optional: an OpenAI-compatible endpoint that transcribes every voice message instead of the cerebellum.
  const asrUrl = process.env.AMBIENT_TRANSCRIBE_URL?.trim() || "";
  const asrModel = process.env.AMBIENT_TRANSCRIBE_MODEL?.trim() || "";
  const asrToken = process.env.AMBIENT_TRANSCRIBE_TOKEN?.trim() || "";
  if (Boolean(asrUrl) !== Boolean(asrModel)) {
    die("AMBIENT_TRANSCRIBE_URL and AMBIENT_TRANSCRIBE_MODEL are set together or not at all.");
  }
  if (asrUrl) {
    // The endpoint receives room audio and the token: the same rule as the cerebellum URL.
    try {
      assertEncryptedUrl(asrUrl, "AMBIENT_TRANSCRIBE_URL", { secure: "https:", plain: "http:" });
    } catch (error) {
      die(error instanceof Error ? error.message : String(error));
    }
  }
  const transcription = asrUrl
    ? { url: asrUrl, model: asrModel, ...(asrToken ? { token: asrToken } : {}) }
    : undefined;
  if (transcription) log.info(TAG, "transcription endpoint", { host: new URL(asrUrl).host });

  /**
   * Optional: the ffmpeg that decodes the raw picture of an ingress's turn from the room's video.
   * Unset, a turn names no raw picture. Checked now: an ffmpeg that fails the check is treated as
   * unset, with one warning naming it and what is lost. It serves only the brain's raw pictures,
   * so the start is not refused, and the camera relay, the cache and the cerebellum's labelled
   * picture stay as they are with none set.
   */
  const sightFfmpeg = process.env.AMBIENT_SIGHT_FFMPEG?.trim() || "";
  let decodeFrame: FrameDecoder | undefined;
  if (sightFfmpeg) {
    try {
      checkFrameDecoder(sightFfmpeg);
      decodeFrame = createFrameDecoder(sightFfmpeg);
      log.info(TAG, "sight frame decoder", { ffmpeg: sightFfmpeg });
    } catch (error) {
      log.warn(TAG, "AMBIENT_SIGHT_FFMPEG failed its start check: the brain gets no raw pictures", {
        part: "AMBIENT_SIGHT_FFMPEG",
        ffmpeg: sightFfmpeg,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  // The output exists before the gateway for a reason, not style: `createAmbientGateway` can emit
  // events while constructing rooms, before `httpServer` exists. Closing over it directly hits
  // the TDZ and crashes during startup. The no-op covers room construction; real broadcast replaces
  // it after listen.
  let broadcast: (roomId: string, ev: RoomEvent) => void = () => {};
  // Set after the HTTP server exists, for the same reason: it needs the server's connection view.
  let pusher: PushSender | undefined;

  const gateway = createAmbientGateway({
    runtimeInfo,
    client,
    seams: {
      onRoomEvent: (roomId, ev) => broadcast(roomId, ev),
      makeBridge: ({
        roomId,
        sessionKey,
        cwdAbs,
        instanceDir,
        cerebellum,
        mouth,
        tenant,
        tenantNotesPath,
        explainPlayback,
        explainCamera,
        store,
        kindFrontmatter,
        onTranscript
      }) => {
        const tuning = readBridgeTuning(kindFrontmatter);
        if (!tuning.ok && tuning.missing.length === 0) {
          die(
            `ambient bridge: the bridge: block of the kind config config/ambient.md has values ` +
              `out of range — ${tuning.invalid.join("; ")}.`
          );
        }
        if (!tuning.ok) {
          die(
            `ambient bridge: the bridge: block of the kind config config/ambient.md is missing ` +
              `these keys — ${tuning.missing.join(", ")}. ` +
              `They are operational parameters and **having no default is deliberate**: ` +
              `uplink_max_queued_packets × 20 ms decides how late audio reaches the cerebellum ` +
              `(speech_start is delayed by the same amount, which eats straight into the budget ` +
              `for reacting to an interruption), and downlink_max_inflight_ms is the interruption ` +
              `latency itself. Every value needs a stated basis; config/ambient.md records the ` +
              `basis for the ones already derived, so copy those.`
          );
        }
        let sightCache;
        try {
          sightCache = readSightCacheConfig(kindFrontmatter);
        } catch (error) {
          die((error as Error).message);
        }
        let link;
        try {
          link = cerebellumFor(roomId, cerebellum);
        } catch (error) {
          die((error as Error).message);
        }
        const roomStore = createBridgeRoomStore({ store });
        roomStore.onPersisted((rows) => pusher?.onRows(roomId, rows));
        return createAmbientBridge({
          room: { roomId, sessionKey, cwdAbs, ...(tenant !== undefined ? { tenant } : {}) },
          inboxDir: path.join(runtimeInfo.work_dir, "inbox"),
          store: roomStore,
          ingress: (params) => client.ingress(params),
          command: (params) => client.command(params),
          buildIngressParams: (i) => sharedIngressBuilder().build(i),
          roomKnowledge: () => ({
            // Re-read so agent edits take effect without a restart. The judge sees who people are
            // (tenant notes) and the room's own notes in one text.
            notes: loadKnowledgeNotes(instanceDir, tenantNotesPath)
          }),
          tenantNotesPath,
          explainPlayback,
          // No link: the room takes text only.
          ...(link ? { cerebellum: link } : {}),
          ...(mouth ? { mouth } : {}),
          ...(transcription ? { transcription } : {}),
          tuning: tuning.tuning,
          // Only a room whose cerebellum asks for the camera ever receives video to keep.
          sight: createSightCache({
            dir: path.join(instanceDir, "sight"),
            config: sightCache,
            ...(decodeFrame ? { decodeFrame } : {}),
            onLog: (message, detail) => log.info("ambient-sight", message, detail)
          }),
          explainCamera,
          onTranscript,
          onLog: (message, detail) => log.info("ambient-bridge", message, detail),
          onError: (message, detail) => log.error("ambient-bridge", message, detail)
        });
      }
    }
  });

  let surface;
  try {
    surface = readSurfaceConfig(gateway.config.kindFrontmatter);
  } catch (error) {
    die((error as Error).message);
  }
  const socketPath = adminSocketPath(gateway.config.runtimeDir);
  const devices = surface.auth
    ? createDeviceStore({
        file: path.join(path.dirname(socketPath), "devices.json"),
        codeTtlMs: surface.pairingCodeTtlMs
      })
    : undefined;
  if (!devices) {
    log.warn(
      TAG,
      "auth is off (kind config auth: off): every client that reaches this port is trusted"
    );
  }
  const sessions = createSessionViewer({
    client,
    pollMs: surface.sessionsPollMs,
    onError: (message, detail) => log.warn("ambient-sessions", message, detail)
  });

  const webDir = path.join(PACKAGE_ROOT, "web");
  const httpServer = createAmbientHttpServer({
    gateway,
    webDir,
    kindFrontmatter: gateway.config.kindFrontmatter,
    // Reverse proxies need explicit Origin and Host entries for their public hostname.
    extraOrigins: (process.env.AMBIENT_HTTP_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    extraHosts: (process.env.AMBIENT_HTTP_HOSTS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    // Report the requested room's connection, not a process-wide aggregate.
    daemonOk: (sessionKey) => client.connected(sessionKey),
    ...(devices ? { devices } : {}),
    sessions,
    push: Boolean(devices && surface.pushRelay)
  });
  broadcast = (roomId, ev) => httpServer.broadcast(roomId, ev);
  if (devices && surface.pushRelay) {
    pusher = createPushSender({
      relay: surface.pushRelay,
      devices,
      connected: (id) => httpServer.deviceConnected(id),
      onLog: (message, detail) => log.info("ambient-push", message, detail)
    });
    log.info(TAG, "push", { relay: new URL(surface.pushRelay).host });
  }
  const { host } = await httpServer.listen(port);

  let admin: AdminServer | undefined;
  if (devices) {
    admin = await startAdminServer({
      socketPath,
      store: devices,
      roomName: (roomId) => {
        const room = gateway.room(roomId);
        return room ? room.displayName || room.roomId : undefined;
      },
      onRevoked: (ids) => httpServer.disconnectDevices(ids),
      onError: (message, detail) => log.error(TAG, message, detail)
    });
    log.info(TAG, "admin socket", { path: socketPath });
    if (devices.list().devices.length === 0) {
      // After an upgrade from a channel without tokens every client is refused until one pairs.
      log.warn(
        TAG,
        "no device is paired: every client is refused. Pair one with " +
          "`duoduo channel ambient device add <name> --room <room_id>` (deploy.md 5b)"
      );
    }
  }

  // Either value changing silently creates a different durable room session.
  log.info(TAG, "ready", {
    rooms: gateway.rooms.map((r) => ({
      room: r.roomId,
      cwd_abs: r.cwdAbs,
      session_key: r.sessionKey
    })),
    url: `http://${host}:${port}/`
  });

  // Ignore later signals while the first close chain runs. Stop rooms before transports,
  // and force process exit even if a close step rejects.
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      gateway.close();
      sessions.close();
      await admin?.close();
      await httpServer.close();
      await client.close();
    })()
      .catch((err: unknown) => {
        log.warn(TAG, "shutdown error (exiting anyway)", {
          error: String((err as Error)?.message || err)
        });
      })
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/**
 * `duoduo channel ambient <verb> …` runs this entry with the verb as the first argument (the
 * manifest's `verbs`). Anything else starts the channel, as before verbs existed.
 */
const [verb, ...verbArgs] = process.argv.slice(2);
if (verb === "device") {
  runDeviceVerb(verbArgs, {
    env: process.env,
    openClient: () => ({
      client: createAmbientDaemonClient(resolveChannelDaemonTransport(process.env))
    }),
    out: (text) => console.log(text),
    err: (text) => console.error(text)
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => die(String((err as Error)?.stack || (err as Error)?.message || err))
  );
} else if (verb === "room") {
  runRoomVerb(verbArgs, {
    env: process.env,
    openClient: () => {
      const transport = resolveChannelDaemonTransport(process.env);
      return { client: createAmbientDaemonClient(transport), transport };
    },
    pocketTemplatePath: path.join(PACKAGE_ROOT, "templates", "pocket-room.md"),
    out: (text) => console.log(text),
    err: (text) => console.error(text)
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => die(String((err as Error)?.stack || (err as Error)?.message || err))
  );
} else {
  main().catch((err: unknown) => {
    die(String((err as Error)?.stack || (err as Error)?.message || err));
  });
}
