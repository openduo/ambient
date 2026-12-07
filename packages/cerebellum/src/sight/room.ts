// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * One room's sight: the video its capture master sends, the decision picture for each judged
 * utterance, the facing check behind the fast acknowledgement, one clip per utterance, and an event
 * log that joins them by id.
 *
 * Room-scoped like the judge: video and utterances outlive a reconnect. The chunk being assembled
 * from its parts, and the video decoder with the frames it decoded, belong to a connection.
 *
 * **Utterance times come from the wire.** The `speech_start` and `speech_end` frames this room's
 * session sends carry the segmenter's onset and end; reading them here keeps the perception port
 * unchanged. A split row's id (`u000012.2`) belongs to its segment's id (`u000012`).
 *
 * **One horizon bounds memory.** Video, audio and utterance times are kept for `horizonMs`, derived
 * below from the clip window, the segment cap and the longest a judged utterance can wait for its
 * request. Nothing older is ever needed, and nothing is kept longer.
 *
 * **Faces, when configured, are labelled on the judge's copy only.** At the utterance's end, so
 * that it overlaps the transcription, the decision picture is made and the face service finds the
 * faces of the captured picture; the room's face library numbers them, and the service draws boxes
 * and numbers on two copies: the judge's, at the decision size, and the brain's, which follows its
 * ingress to the channel in its own frame. The stored frame keeps the picture as it was (d1 reads
 * it); both copies are stored beside it, so the record shows what the judge and the brain saw. One
 * deadline bounds the whole overlay; when it fails or is late, the judge gets the plain picture and
 * the brain none, as without faces.
 *
 * **The room's video.** The capture master sends H.264 chunks, which arrive as binary parts
 * (kind `0x02`) the protocol's `VideoPartReassembler` joins; the room keeps the chunks encoded in a
 * ring, and each connection's decoder (`video.ts`) turns every chunk into a JPEG as it arrives. The
 * frame taken nearest the utterance's end, within the freshness bound, is the decision picture
 * (scaled for the judge when larger, stored, read by d1 and the face service). Clips are the video
 * itself at its full frame rate, remuxed.
 *
 * **Parts.** A malformed part drops the chunk in progress (and the parts after it until the next
 * part 0); the session logs it as a bad binary frame. A part 0 that interrupts an incomplete chunk
 * is a chunk the channel cut (mute, a seat change, camera off, link loss): not an error and not
 * logged; its `seq` is lost, so the gap rule below asks for a key frame when one is due.
 *
 * **The chain is the connection's to keep whole.** A frame decodes only from every chunk since its
 * key frame. A gap in the chunks' sequence numbers (continuity is `seq === lastSeq + 1` modulo
 * 2^32, so a wrap is not a gap), a delta frame with no chain before it, or one whose chain the
 * horizon has pruned away, ends the chain: the connection drops what follows until the next key
 * frame and asks the channel for one, once per wait; it also stops the connection's decoder, and the
 * next key frame starts a new one of the new size. `stream_reset` (a new capture master, with its
 * own `seq`) ends the chain and stops the decoder too, without asking: the new master's camera
 * starts with a key frame. A frame not decoded here is logged; it says nothing about the stream.
 *
 * **The rate record.** A rate segment runs from a chunk that carries a rate config to the next one
 * that does; deltas without one keep the latest rate. Each segment ends with one `video_rate`
 * event: its first `at`, the declared `fps`, the frames accepted into the chain, their time span and
 * the measured rate. A segment also ends with its chain (a gap, a pruned chain, `stream_reset`) and
 * with the connection. Numbers only, no judgement: consumers define their own rules.
 *
 * The event log carries ids, times and numbers only, never words or embeddings: transcripts stay in
 * the room record they already live in.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  LIVE_MAX_FRAME_BYTES,
  VideoPartReassembler,
  isNextVideoSeq,
  type AmbientCameraCapture,
  type AmbientIngressPicture,
  type AmbientVideoConfig,
  type CereDownlinkFrame,
  type CereUplinkFrame,
  type VideoChunk as WireChunk,
  type VideoPartError
} from "@openduo/ambient-protocol";

import {
  ASR_TIMEOUT_MS,
  VAD_HANGOVER_MS,
  VAD_MAX_SEGMENT_MS,
  VAD_PREROLL_MS
} from "../perception-defaults";
import type { ClipWriter } from "./clip";
import type { SightConfig, SightFaceConfig } from "./config";
import type { FaceDecision, FaceLibrary } from "./face-library";
import { faceMeasures, passesGate, type DetectedFace, type FaceService } from "./faces";
import type { FacingCheck } from "./facing";
import { createAudioRing, createVideoRing, type Picture, type VideoChunk } from "./ring";
import { fitWithin, type DecisionPicture, type PictureScaler } from "./scale";
import type { SightStore } from "./store";
import { createVideoFrames, type FrameDecoderStart, type VideoFrames } from "./video";
import type { RequestPicture } from "./wording";

export type FacingResult =
  | { kind: "ok"; p: number; pictureAt: number; frame: string; ms: number }
  | { kind: "no_picture"; reason: string }
  | { kind: "failed"; error: string; ms: number };

/** What the judge reads from sight. */
export type SightJudge = {
  ackPhrase: string;
  facingThreshold: number;
  /**
   * The request for the interval whose last utterance is `carrierUttId`: an id that names the
   * request's dump and its event line, and, when a fresh picture exists, the decision picture. The
   * id is synchronous: the judge loop builds its request before its first await. The picture may
   * still be scaling to the decision size, and resolves to undefined if scaling fails.
   */
  request(carrierUttId: string): {
    turnId: string;
    picture?: Promise<RequestPicture | undefined>;
    /**
     * The brain's annotated copy of the same picture, for the ingress this request may decide.
     * Present only when faces are on; resolves no later than `picture`, and to undefined when the
     * overlay failed.
     */
    brain?: Promise<AmbientIngressPicture | undefined>;
  };
  /** Whether the person in the picture at `uttId`'s end faces the device. Never throws. */
  facing(uttId: string): Promise<FacingResult>;
  note(event: { type: string } & Record<string, unknown>): void;
};

/** What one connection's session reads and reports. */
export type SightConnection = {
  capture: AmbientCameraCapture;
  /** How sight sends its own frames to the channel (a key frame request): the session's sink. */
  bind(send: (frame: CereDownlinkFrame) => void): void;
  /**
   * One binary video part of the uplink (byte 0 is the video kind). Returns why the part dropped
   * a chunk, for the session's bad-frame log, or null when it was taken, completed a chunk, or
   * ended a chunk the channel cut.
   */
  videoPart(frame: Uint8Array): VideoPartError | null;
  /** Frames from the channel, observed before the session handles them. */
  up(frame: CereUplinkFrame): void;
  /** Frames to the channel, observed as they are sent. */
  down(frame: CereDownlinkFrame): void;
  /** A synthesized audio packet sent to the channel. */
  audio(): void;
  close(): void;
};

export type SightRoom = {
  room: string;
  judge: SightJudge;
  connect(): SightConnection;
  /** One decoded uplink packet (16 kHz mono s16le). */
  pcm(pcm: Buffer): void;
  /** How long video, audio and utterance times are kept, ms. */
  horizonMs: number;
};

type Utterance = { start?: number; end?: number };

export function createSightRoom(deps: {
  room: string;
  /** The room's tenant, which keys its face library. Absent: the room is its own tenant. */
  tenant?: string;
  config: SightConfig;
  /** The judge's deadline (`AMBIENT_UNDERSTAND_TIMEOUT_MS`): part of how late a request can come. */
  understandTimeoutMs: number;
  store: SightStore;
  facingCheck: FacingCheck;
  writeClip: ClipWriter;
  /** Scales a picture larger than the decision size down to it. */
  scalePicture: PictureScaler;
  /** Starts a connection's video decoder. */
  startDecoder: FrameDecoderStart;
  /** Face labels on the judge's picture. Absent: the judge gets the picture as it was taken. */
  faces?: {
    config: SightFaceConfig;
    service: FaceService;
    /**
     * The face library of a tenant (the room, for a room without one). Opening it throws on a
     * damaged file, which fails the overlay.
     */
    library: (tenant: string) => FaceLibrary;
  };
  now?: () => number;
  onLog?: (message: string, detail?: Record<string, unknown>) => void;
}): SightRoom {
  const { room, config, store } = deps;
  const now = deps.now ?? Date.now;
  /**
   * The longest a conforming device leaves between frames: one interval at the rate floor
   * (`min_fps`). A device may adapt its rate anywhere down to the floor, so no shorter interval is
   * safe.
   */
  const frameMs = 1000 / config.capture.video.min_fps;
  /**
   * A clip is cut at its end plus `clipPostMs` plus one frame interval at the floor (the last frame
   * may still be on its way); its window reaches back over the segment, its preroll and
   * `clipPreMs`. A request comes after the segment's hangover, its transcription and at most one
   * judge call ahead of it; its picture may be `freshMs` older than the utterance's end. The video
   * ring also keeps the head of each chain it holds, at most one key-frame interval more
   * (`ring.ts`).
   */
  const horizonMs = Math.max(
    config.clipPreMs +
      VAD_PREROLL_MS +
      VAD_MAX_SEGMENT_MS +
      VAD_HANGOVER_MS +
      config.clipPostMs +
      frameMs,
    config.freshMs + VAD_HANGOVER_MS + ASR_TIMEOUT_MS + deps.understandTimeoutMs
  );
  const video = createVideoRing();
  const audio = createAudioRing();
  const utterances = new Map<string, Utterance>();
  const frames = new WeakMap<Picture, Promise<string>>();
  const captures = new WeakMap<Picture, Promise<string>>();
  const decisions = new WeakMap<Picture, Promise<DecisionPicture>>();
  const overlays = new WeakMap<Picture, Promise<Overlay>>();
  /**
   * A video frame picked for a decision, kept with its chunk however many decisions use it, after
   * its decoder has let it go; a failure is kept too.
   */
  const decoded = new WeakMap<VideoChunk, Promise<Picture>>();
  /** The connection each chunk came on: its decoder, and how it ends its chain. */
  const decoderOf = new WeakMap<
    VideoChunk,
    { frames: VideoFrames; resync: (reason: string) => void }
  >();

  const note = (event: { type: string } & Record<string, unknown>): void =>
    store.event(room, { t: now(), ...event });

  function prune(): void {
    const before = now() - horizonMs;
    video.prune(before);
    audio.prune(before);
    for (const [id, utt] of utterances) {
      if ((utt.end ?? utt.start ?? 0) < before) utterances.delete(id);
    }
  }

  function utterance(uttId: string): Utterance {
    const id = parentOf(uttId);
    const found = utterances.get(id);
    if (found) return found;
    const made: Utterance = {};
    utterances.set(id, made);
    return made;
  }

  /**
   * What the judge and the facing check see of a picture: the picture itself when it fits the
   * decision size, else the picture scaled down to fit. Made once however many decisions use it.
   */
  function decisionOf(picture: Picture): Promise<DecisionPicture> {
    const known = decisions.get(picture);
    if (known) return known;
    const size = fitWithin(picture, config.decision);
    const made: Promise<DecisionPicture> = size
      ? deps
          .scalePicture(picture.bytes, size)
          .then((bytes) => ({ mime: "image/png" as const, ...size, bytes }))
      : Promise.resolve({
          mime: picture.mime,
          width: picture.width,
          height: picture.height,
          bytes: picture.bytes
        });
    decisions.set(picture, made);
    made.catch(() => decisions.delete(picture));
    return made;
  }

  /**
   * Where a picture's decision form is stored, relative to the store's root as the event log names
   * files: the frame each decision used. The clip keeps the captured picture.
   */
  function framePath(picture: Picture): string {
    const ext = fitWithin(picture, config.decision) ? "png" : "jpg";
    return path.join(store.roomPath(room, picture.at), "frames", `${picture.at}.${ext}`);
  }

  /** The decision picture's absolute file, written once however many decisions use it. */
  function frameFile(picture: Picture): Promise<string> {
    const known = frames.get(picture);
    if (known) return known;
    const file = path.join(store.root, framePath(picture));
    const written = decisionOf(picture)
      .then((decision) => store.write(file, decision.bytes))
      .then(() => file);
    frames.set(picture, written);
    written.catch(() => frames.delete(picture));
    return written;
  }

  /**
   * The captured picture's absolute file, which the face service reads at its native size: the
   * stored frame itself when the picture was not scaled, else the captured JPEG beside the scaled
   * frame.
   */
  function captureFile(picture: Picture): Promise<string> {
    if (!fitWithin(picture, config.decision)) return frameFile(picture);
    const known = captures.get(picture);
    if (known) return known;
    const relative = path.join(store.roomPath(room, picture.at), "frames", `${picture.at}.jpg`);
    const file = path.join(store.root, relative);
    const written = store.write(file, picture.bytes).then(() => file);
    captures.set(picture, written);
    written.catch(() => captures.delete(picture));
    return written;
  }

  /**
   * The face overlay of a picture, made once however many requests use it: a picture is numbered
   * once, so two requests never issue two numbers for one face. Never throws.
   */
  function overlayOf(picture: Picture, decision: DecisionPicture): Promise<Overlay> {
    const known = overlays.get(picture);
    if (known) return known;
    const made = runOverlay(deps.faces!, picture, decision);
    overlays.set(picture, made);
    return made;
  }

  async function runOverlay(
    faces: NonNullable<typeof deps.faces>,
    picture: Picture,
    decision: DecisionPicture
  ): Promise<Overlay> {
    const started = performance.now();
    const ms = (): number => Math.round(performance.now() - started);
    const ctl = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(new Error(`face overlay took longer than ${faces.config.timeoutMs} ms`));
      }, faces.config.timeoutMs);
    });
    /** The numbers decided before a failure: a number issued then is on disk, and the record says so. */
    const decided: { ids?: string[]; issued?: string[] } = {};
    try {
      const made = await Promise.race([
        overlay(faces, picture, decision, ctl.signal, decided),
        late
      ]);
      return { ...made, ms: ms() };
    } catch (error) {
      return { ok: false, ms: ms(), reason: String(error), ...decided };
    } finally {
      clearTimeout(timer);
    }
  }

  async function overlay(
    faces: NonNullable<typeof deps.faces>,
    picture: Picture,
    decision: DecisionPicture,
    signal: AbortSignal,
    progress: { ids?: string[]; issued?: string[] }
  ): Promise<Omit<Extract<Overlay, { ok: true }>, "ms">> {
    const library = faces.library(deps.tenant ?? room);
    const capture = await captureFile(picture);
    const [served, found] = await Promise.all([
      faces.service.model(signal),
      faces.service.faces(capture, signal)
    ]);
    if (!library.prepare(served)) {
      throw new Error(
        served
          ? `face library not ready for the served model ${served}`
          : "face service names no model"
      );
    }
    // A late overlay must not number faces nobody will see labelled.
    if (signal.aborted) throw new Error("face overlay aborted");
    const gate = faces.config.gate;
    const quality = found.faces.map((f) => passesGate(f, gate));
    const decided = library.assign(
      found.faces.map((f, i) => ({ embedding: f.embedding, quality: quality[i]! }))
    );
    if (!decided) throw new Error("face library not ready");
    progress.ids = decided.map((d) => d.label);
    progress.issued = decided.filter((d) => d.issued).map((d) => d.label);
    const dir = path.join(store.roomPath(room, picture.at), "frames");
    const judgeFrame = found.faces.length ? path.join(dir, `${picture.at}.faces.jpg`) : null;
    const brainFrame = path.join(dir, `${picture.at}.brain.jpg`);
    const brainSize = fitWithin(picture, faces.config.brain) ?? {
      width: picture.width,
      height: picture.height
    };
    await faces.service.draw(
      {
        path: capture,
        marks: found.faces.map((f, i) => ({ box: f.box, label: decided[i]!.label })),
        out: [
          ...(judgeFrame
            ? [
                {
                  path: path.join(store.root, judgeFrame),
                  width: decision.width,
                  height: decision.height
                }
              ]
            : []),
          { path: path.join(store.root, brainFrame), ...brainSize }
        ]
      },
      signal
    );
    const [judge, brain] = await Promise.all([
      judgeFrame ? readFile(path.join(store.root, judgeFrame), { signal }) : null,
      readFile(path.join(store.root, brainFrame), { signal })
    ]);
    if ((judge && !isJpeg(judge)) || !isJpeg(brain)) {
      throw new Error("face service did not draw a whole JPEG");
    }
    return {
      ok: true,
      faces: found.faces.map((f, i) => faceRecord(f, decided[i]!, quality[i]!)),
      judge: judge ? { bytes: judge, width: decision.width, height: decision.height } : null,
      judgeFrame,
      brain,
      brainFrame
    };
  }

  /**
   * A video frame as a picture, once its decoder has made it. The wait is bounded by the judge's
   * deadline, as the judge's other waits on ffmpeg are: nothing the judge waits on may take longer
   * than the judge itself is allowed to. A decoder that misses it is taken as stuck: its
   * connection resyncs, which stops it and asks for a key frame to start another, so a hung
   * ffmpeg costs one turn, not every turn until the next gap.
   */
  function frameOf(chunk: VideoChunk): Promise<Picture> {
    const known = decoded.get(chunk);
    if (known) return known;
    // Every chunk the ring holds went to its connection's decoder.
    const owner = decoderOf.get(chunk)!;
    const made = new Promise<Picture>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `frame not decoded within the judge's deadline (${deps.understandTimeoutMs} ms)`
          )
        );
        owner.resync("frame not decoded in time");
      }, deps.understandTimeoutMs);
      timer.unref?.();
      owner.frames.frameOf(chunk).then(
        (picture) => {
          clearTimeout(timer);
          resolve(picture);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
    decoded.set(chunk, made);
    made.catch((error: unknown) => {
      deps.onLog?.("sight video frame not decoded", { room, seq: chunk.seq, error: String(error) });
    });
    return made;
  }

  /**
   * The picture of the room at `ms`: the video frame taken nearest it, within the freshness bound.
   * It may still be decoding.
   */
  function pictureAt(ms: number): Found | null {
    const chunk = video.nearest(ms, config.freshMs);
    return chunk ? { frame: frameOf(chunk), seq: chunk.seq } : null;
  }

  /**
   * A found frame with its decision form, once its decoder has made it. Rejects with the reason a
   * request goes without it.
   */
  function decide(found: Found): Promise<{ picture: Picture; decision: DecisionPicture }> {
    const go = (picture: Picture) =>
      decisionOf(picture).then(
        (decision) => ({ picture, decision }),
        (error: unknown) => Promise.reject(new Unprepared("picture not scaled", error))
      );
    return found.frame.then(go, (error: unknown) =>
      Promise.reject(new Unprepared("frame not decoded", error))
    );
  }

  function pictureAtEnd(uttId: string): Found | { reason: string } {
    const end = utterances.get(parentOf(uttId))?.end;
    if (end === undefined) return { reason: "utterance end unknown" };
    return pictureAt(end) ?? { reason: "no fresh picture" };
  }

  function scheduleClip(uttId: string, utt: Utterance): void {
    const { start, end } = utt;
    if (start === undefined || end === undefined) {
      note({ type: "clip_skipped", uttId, reason: "utterance start unknown" });
      return;
    }
    const from = start - config.clipPreMs;
    const to = end + config.clipPostMs;
    const delay = Math.max(0, to + frameMs - now());
    const timer = setTimeout(() => {
      const filmed = video.between(from, to);
      const heard = audio.between(from, to);
      if (!filmed.length) {
        note({ type: "clip_skipped", uttId, reason: "no pictures" });
        return;
      }
      const file = path.join(store.roomPath(room, start), "clips", `${start}-${uttId}.mp4`);
      deps.writeClip({ video: filmed, audio: heard, to, out: path.join(store.root, file) }).then(
        () =>
          note({
            type: "clip",
            uttId,
            file,
            from,
            to,
            source: "video",
            frames: filmed.length,
            audioMs: heard ? Math.round(heard.pcm.length / 32) : 0
          }),
        (error: unknown) => {
          deps.onLog?.("sight clip failed", { room, uttId, error: String(error) });
          note({ type: "clip_skipped", uttId, reason: "encoder failed" });
        }
      );
    }, delay);
    timer.unref();
  }

  const judge: SightJudge = {
    ackPhrase: config.ackPhrase,
    facingThreshold: config.facingThreshold,
    request(carrierUttId) {
      const turnId = `${now()}-${room}-${carrierUttId}`;
      const found = pictureAtEnd(carrierUttId);
      if ("reason" in found) {
        note({
          type: "judge_request",
          turnId,
          carrier: carrierUttId,
          picture: null,
          reason: found.reason
        });
        return { turnId };
      }
      const prepared = decide(found).then(
        async ({ picture, decision }) => {
          const labelled = deps.faces ? await overlayOf(picture, decision) : null;
          note({
            type: "judge_request",
            turnId,
            carrier: carrierUttId,
            picture: {
              at: picture.at,
              recvAt: picture.recvAt,
              skewMs: picture.recvAt - picture.at,
              source: "video",
              seq: found.seq,
              frame: framePath(picture),
              bytes: decision.bytes.length,
              width: decision.width,
              height: decision.height,
              scaled: decision.bytes !== picture.bytes
            },
            ...(labelled ? { faces: facesEvent(labelled) } : {})
          });
          if (labelled && !labelled.ok) {
            deps.onLog?.("sight faces failed, judged without them", {
              room,
              error: labelled.reason,
              ms: labelled.ms
            });
          }
          frameFile(picture).catch((error: unknown) =>
            deps.onLog?.("sight frame not written", { room, error: String(error) })
          );
          const ok = labelled?.ok ? labelled : null;
          const judge: RequestPicture = ok?.judge
            ? { at: picture.at, mime: "image/jpeg", base64: ok.judge.bytes.toString("base64") }
            : {
                at: picture.at,
                mime: decision.mime,
                base64: decision.bytes.toString("base64")
              };
          return {
            judge: ok ? { ...judge, faces: true as const } : judge,
            brain: ok
              ? {
                  at: picture.at,
                  mime: "image/jpeg" as const,
                  data: ok.brain.toString("base64")
                }
              : undefined
          };
        },
        (error: unknown) => {
          const reason = error instanceof Unprepared ? error.reason : "picture not prepared";
          const cause = error instanceof Unprepared ? error.cause : error;
          deps.onLog?.(`sight ${reason}, request sent without it`, { room, error: String(cause) });
          note({ type: "judge_request", turnId, carrier: carrierUttId, picture: null, reason });
          return undefined;
        }
      );
      // The brain's copy settles first: whoever awaits the judge's picture finds it settled.
      const brain = deps.faces ? prepared.then((p) => p?.brain) : undefined;
      return {
        turnId,
        picture: prepared.then((p) => p?.judge),
        ...(brain ? { brain } : {})
      };
    },
    async facing(uttId) {
      const found = pictureAtEnd(uttId);
      if ("reason" in found) return { kind: "no_picture", reason: found.reason };
      const started = performance.now();
      try {
        const picture = await found.frame;
        const file = await frameFile(picture);
        const p = await deps.facingCheck(file);
        return {
          kind: "ok",
          p,
          pictureAt: picture.at,
          frame: framePath(picture),
          ms: Math.round(performance.now() - started)
        };
      } catch (error) {
        return {
          kind: "failed",
          error: String(error),
          ms: Math.round(performance.now() - started)
        };
      }
    },
    note
  };

  function connect(): SightConnection {
    /** Joins this connection's binary video parts into chunks, bounded per part. */
    const parts = new VideoPartReassembler(LIVE_MAX_FRAME_BYTES);
    /** The chain the next chunk must continue; null while waiting for a key frame. */
    let chain: { lastSeq: number; config: AmbientVideoConfig } | null = null;
    /**
     * The open rate segment: the latest rate config, from the chunk that carried it, and the
     * frames accepted under it. Null with no chain.
     */
    let segment: { firstAt: number; lastAt: number; fps: number; frames: number } | null = null;
    /** A key frame was asked for since the chain ended. */
    let keyAsked = false;
    let filmed = false;
    /** This connection's decoder: every chunk the ring takes goes to it. */
    const decoder = createVideoFrames({
      start: deps.startDecoder,
      keepMs: config.freshMs + VAD_HANGOVER_MS,
      onLog: (m, d) => deps.onLog?.(m, { room, ...d })
    });
    const owner = { frames: decoder, resync };
    let send: ((frame: CereDownlinkFrame) => void) | null = null;
    /** The speech whose packets are being sent, and the last speech whose first packet or first
     * watermark was logged. The mouth speaks one speech at a time, so one id each suffices. */
    let speaking: string | null = null;
    let audioLogged: string | null = null;
    let playedLogged: string | null = null;
    note({ type: "connection_open" });

    /**
     * Frames carry the edge's clock and utterances this host's. Both keep NTP time; when they
     * disagree by more than the freshness bound, no frame is ever fresh and every request goes
     * without one, so say so where an operator looks.
     */
    function noteFirst(at: number): void {
      const skewMs = now() - at;
      note({ type: "first_video", at, skewMs });
      if (Math.abs(skewMs) > config.freshMs) {
        deps.onLog?.("sight edge clock differs from this host by more than the freshness bound", {
          room,
          skewMs
        });
      }
    }

    /** Close the open rate segment with its `video_rate` event. */
    function endSegment(): void {
      const ended = segment;
      segment = null;
      if (!ended) return;
      const spanMs = ended.lastAt - ended.firstAt;
      note({
        type: "video_rate",
        first_at: ended.firstAt,
        declared_fps: ended.fps,
        frames: ended.frames,
        span_ms: spanMs,
        ...(ended.frames > 1 && spanMs > 0
          ? { measured_fps: ((ended.frames - 1) * 1000) / spanMs }
          : {})
      });
    }

    /** End the chain: its rate segment closes, the decoder stops, nothing follows until a key frame. */
    function endChain(): void {
      chain = null;
      endSegment();
      decoder.stop();
    }

    /** End the chain and ask for a key frame, once per wait. */
    function resync(reason: string): void {
      endChain();
      if (keyAsked) return;
      keyAsked = true;
      note({ type: "key_frame_asked", reason });
      send?.({ ev: "key_frame" });
    }

    function videoPart(frame: Uint8Array): VideoPartError | null {
      const step = parts.push(frame);
      if (step.chunk) chunk(step.chunk);
      return step.dropped ?? null;
    }

    function chunk(wire: WireChunk): void {
      const { seq, at } = wire;
      if (wire.key) {
        // A key frame always starts a chain and carries both configs (the reassembler checked).
        // The decoder goes on: it restarts only for a new size (`video.ts`).
        chain = { lastSeq: seq, config: wire.config! };
        keyAsked = false;
      } else {
        // A delta continues only a chain the ring still holds. The ring starts at a key frame;
        // once a stall longer than the horizon has emptied it, the chain's key frame is gone, and
        // a delta taken in would head the ring with nothing to decode it from.
        if (!chain || video.size() === 0 || !isNextVideoSeq(chain.lastSeq, seq)) {
          resync(!chain ? "waiting for a key frame" : video.size() === 0 ? "chain pruned" : "gap");
          return;
        }
        chain.lastSeq = seq;
      }
      // A rate config starts a new rate segment; a delta without one stays in the open segment.
      if (wire.rate) {
        endSegment();
        segment = { firstAt: at, lastAt: at, fps: wire.rate.fps, frames: 1 };
      } else if (segment) {
        segment.lastAt = at;
        segment.frames += 1;
      }
      const taken: VideoChunk = {
        seq,
        at,
        recvAt: now(),
        key: wire.key,
        data: Buffer.from(wire.payload.buffer, wire.payload.byteOffset, wire.payload.byteLength),
        config: chain.config
      };
      video.add(taken);
      decoderOf.set(taken, owner);
      decoder.add(taken);
      prune();
      if (!filmed) {
        filmed = true;
        noteFirst(at);
      }
    }

    return {
      capture: config.capture,
      bind(sender) {
        send = sender;
      },
      videoPart,
      up(frame) {
        switch (frame.ev) {
          case "stream_reset":
            // A new capture master, with its own `seq`: its camera starts with a key frame, so the
            // chain ends here without asking for one. A chunk the channel cut ends with it. An ask
            // made of the old master went to its connection: the new master has not been asked.
            parts.reset();
            endChain();
            keyAsked = false;
            break;
          case "speak":
            note({ type: "speak", speechId: frame.speech_id, uttId: frame.utt_id ?? null });
            break;
          case "played":
            if (playedLogged !== frame.speech_id) {
              playedLogged = frame.speech_id;
              note({ type: "first_played", speechId: frame.speech_id, ms: frame.ms });
            }
            break;
          case "cancel":
            note({ type: "cancel", speechId: frame.speech_id });
            break;
          case "mute":
            note({ type: "mute", on: frame.on });
            break;
          default:
            break;
        }
      },
      down(frame) {
        switch (frame.ev) {
          case "speech_start":
            utterance(frame.utt_id).start = frame.at_ms;
            break;
          case "speech_end": {
            const utt = utterance(frame.utt_id);
            utt.end = frame.at_ms;
            note({
              type: "utterance",
              uttId: frame.utt_id,
              start: utt.start ?? null,
              end: frame.at_ms
            });
            scheduleClip(frame.utt_id, utt);
            // Start the decision picture and its face overlay now: the facing check and the
            // request come after the segment's transcription, and find them made. Both are made
            // once per picture, and the overlay never throws.
            const atEnd = pictureAt(frame.at_ms);
            if (atEnd) {
              decide(atEnd)
                .then(({ picture, decision }) =>
                  deps.faces ? overlayOf(picture, decision) : undefined
                )
                .catch(() => {});
            }
            prune();
            break;
          }
          case "reaction":
            note({ type: "reaction", uttId: frame.utt_id, speechId: frame.reaction.speech_id });
            break;
          case "action":
            note({
              type: "action",
              uttId: frame.utt_id,
              action: frame.action,
              speechId:
                frame.action === "ack"
                  ? frame.speech_id
                  : frame.action === "ingress"
                    ? (frame.reaction?.speech_id ?? null)
                    : null
            });
            break;
          case "speak_begin":
            speaking = frame.speech_id;
            note({ type: "speak_begin", speechId: frame.speech_id });
            break;
          case "speak_done":
          case "speak_error":
            if (speaking === frame.speech_id) speaking = null;
            break;
          default:
            break;
        }
      },
      audio() {
        if (speaking === null || audioLogged === speaking) return;
        audioLogged = speaking;
        note({ type: "first_audio", speechId: speaking });
      },
      close() {
        parts.reset();
        endSegment();
        decoder.close();
        note({ type: "connection_close" });
      }
    };
  }

  return {
    room,
    judge,
    connect,
    pcm(pcm) {
      audio.add(pcm, now());
      // Audio flows whether or not pictures do; pruning here keeps it bounded by the horizon.
      prune();
    },
    horizonMs
  };
}

/** The picture of a moment: a video frame its decoder may still be making, and its chunk's `seq`. */
type Found = { frame: Promise<Picture>; seq: number };

/** Why a request goes without its picture, and what failed. */
class Unprepared extends Error {
  constructor(
    readonly reason: string,
    readonly cause: unknown
  ) {
    super(reason);
  }
}

/** One labelled face in the event log: numbers only, never the embedding. */
type FaceRecord = {
  id: string;
  issued: boolean;
  quality: boolean;
  det: number;
  eyePx: number;
  nose: number | null;
  best: string | null;
  bestScore: number | null;
  secondScore: number | null;
};

type Overlay =
  | {
      ok: true;
      ms: number;
      faces: FaceRecord[];
      /** The judge's annotated copy; null without a face, when the decision picture goes as it is. */
      judge: { bytes: Buffer; width: number; height: number } | null;
      judgeFrame: string | null;
      brain: Buffer;
      brainFrame: string;
    }
  | { ok: false; ms: number; reason: string; ids?: string[]; issued?: string[] };

const round3 = (x: number): number => Number(x.toFixed(3));

function faceRecord(face: DetectedFace, decided: FaceDecision, quality: boolean): FaceRecord {
  const { eyePx, noseOffset } = faceMeasures(face);
  return {
    id: decided.label,
    issued: decided.issued,
    quality,
    det: round3(face.detScore),
    eyePx: round3(eyePx),
    nose: noseOffset === null ? null : round3(noseOffset),
    best: decided.best,
    bestScore: decided.bestScore,
    secondScore: decided.secondScore
  };
}

/** The overlay as the `judge_request` event records it. */
function facesEvent(overlay: Overlay): Record<string, unknown> {
  if (!overlay.ok) {
    return {
      error: overlay.reason,
      ms: overlay.ms,
      ...(overlay.ids ? { ids: overlay.ids, issued: overlay.issued ?? [] } : {})
    };
  }
  return {
    count: overlay.faces.length,
    ids: overlay.faces.map((f) => f.id),
    issued: overlay.faces.filter((f) => f.issued).map((f) => f.id),
    ms: overlay.ms,
    frame: overlay.judgeFrame,
    brainFrame: overlay.brainFrame,
    faces: overlay.faces
  };
}

/** Starts with the JPEG start-of-image marker and ends with its end-of-image marker. */
export function isJpeg(bytes: Buffer): boolean {
  const n = bytes.length;
  return (
    n >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[n - 2] === 0xff &&
    bytes[n - 1] === 0xd9
  );
}

/** A split row's id belongs to its segment: `u000012.2` → `u000012`. */
export function parentOf(uttId: string): string {
  const dot = uttId.lastIndexOf(".");
  return dot > 0 && /^\d+$/.test(uttId.slice(dot + 1)) ? uttId.slice(0, dot) : uttId;
}
