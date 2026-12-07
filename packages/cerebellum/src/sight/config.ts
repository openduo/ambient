// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * Sight configuration: camera pictures for the rooms named in `CEREBELLUM_SIGHT_ROOMS`.
 *
 * **Optional as a whole.** Without `CEREBELLUM_SIGHT_ROOMS` no room has sight, no camera is asked
 * for, and every request is what a cerebellum without this module sends. With it, every other key
 * is required and none has a default: each is a rate, a size, a time or a path whose value belongs
 * to a deployment, and a number written here would be a guess about someone else's room. A key set
 * without the rooms is refused too: the deployer would believe sight is on, and it would be off.
 *
 * **Faces are optional within sight.** `CEREBELLUM_SIGHT_FACE_URL` turns them on, and then every
 * face key is required: the thresholds are calibrated on the deployment's own pictures and the
 * timeout is the face service's measured latency on its host, so none has a default. A face key
 * set without the URL is refused, for the same reason as a sight key set without the rooms.
 *
 * **Video is how sight sees.** The capture master sends H.264 video, so every video key is required
 * with the rooms: the bitrate is measured and approved for the deployment, and the key-frame
 * interval trades the time to recover from a loss against bitrate, so none has a default. The one
 * exception is the frame-rate floor, `CEREBELLUM_SIGHT_VIDEO_MIN_FPS`: 2 by default, the rate the
 * judge worked with in production; a deployment may raise it, never lower it below 2.
 *
 * The still pictures' keys (`CEREBELLUM_SIGHT_FPS`, `CEREBELLUM_SIGHT_JPEG_QUALITY`) are retired:
 * set, they turn sight off at start, as a failed vision part does (`RETIRED_SIGHT_KEYS` in
 * `main.ts`).
 *
 * The values and the reason for each live in the deployment's env file (`sight.env.example`).
 */

import {
  H264_CODEC,
  VIDEO_DIMENSION_MAX,
  type AmbientCameraCapture
} from "@openduo/ambient-protocol";

import type { FaceQualityGate } from "./faces";
import type { PictureSize } from "./scale";

/** Anonymous face numbers drawn on the judge's picture (`faces.ts`, `face-library.ts`). */
export type SightFaceConfig = {
  /** The face service's base URL; `/healthz`, `/faces` and `/draw` are appended to it. */
  url: string;
  /** Longest the overlay (detection, numbers, drawing) may hold a judge request. */
  timeoutMs: number;
  /** The served model the floor, margin and gate were calibrated on. */
  calibratedModel: string;
  floor: number;
  margin: number;
  gate: FaceQualityGate;
  /** The largest annotated picture an ingress carries to the brain. */
  brain: PictureSize;
};

export type SightConfig = {
  rooms: ReadonlySet<string>;
  /** The camera request: H.264 video at `width` x `height`, within its rate floor and ceilings. */
  capture: AmbientCameraCapture;
  /**
   * The largest picture the judge and the facing check see. A larger capture is scaled down to fit
   * for them (`scale.ts`); the clip keeps the captured size.
   */
  decision: PictureSize;
  /** A picture older than this at the utterance's end is not the room at that moment. */
  freshMs: number;
  /** The clip runs from the utterance's start minus `clipPreMs` to its end plus `clipPostMs`. */
  clipPreMs: number;
  clipPostMs: number;
  /** Stored clips, pictures and request dumps are deleted this many days after they were written. */
  retentionDays: number;
  /** How often the store is swept for files past retention. */
  sweepMs: number;
  /** Written under `<storeDir>/<YYYY-MM-DD>/<room>/`. */
  storeDir: string;
  ffmpegPath: string;
  /** The fast acknowledgement: spoken when the current speech holds the wake name and faces the device. */
  ackPhrase: string;
  /** d1's facing answer at or above this counts as facing the device. */
  facingThreshold: number;
  d1Url: string;
  d1TimeoutMs: number;
  /** Absent: no face is labelled, and no picture follows an ingress. */
  faces?: SightFaceConfig;
};

const KEYS = {
  CEREBELLUM_SIGHT_WIDTH: "Video width in pixels, landscape (1 to 65535).",
  CEREBELLUM_SIGHT_HEIGHT: "Video height in pixels, landscape (1 to 65535).",
  CEREBELLUM_SIGHT_DECISION_WIDTH:
    "Largest picture width the judge and the facing check see; a larger capture is scaled down.",
  CEREBELLUM_SIGHT_DECISION_HEIGHT:
    "Largest picture height the judge and the facing check see; a larger capture is scaled down.",
  CEREBELLUM_SIGHT_FRESH_MS:
    "Oldest a frame may be, at the utterance's end, to go to the judge or to the facing check; " +
    "at least one frame interval at the rate floor.",
  CEREBELLUM_SIGHT_CLIP_PRE_MS: "Clip time kept before the utterance's start, ms.",
  CEREBELLUM_SIGHT_CLIP_POST_MS: "Clip time kept after the utterance's end, ms.",
  CEREBELLUM_SIGHT_RETENTION_DAYS: "Days a stored clip, picture or request dump is kept.",
  CEREBELLUM_SIGHT_SWEEP_MS: "How often the store is swept for files past retention, ms.",
  CEREBELLUM_SIGHT_STORE_DIR:
    "Directory clips, pictures and the per-room event log are written to.",
  CEREBELLUM_SIGHT_FFMPEG: "Path to the ffmpeg binary that writes clips.",
  CEREBELLUM_SIGHT_ACK_PHRASE: "The fast acknowledgement's words.",
  CEREBELLUM_SIGHT_FACING_THRESHOLD:
    "d1's facing answer at or above this counts as facing the device (0 to 1).",
  CEREBELLUM_SIGHT_D1_URL: "d1's system_one endpoint.",
  CEREBELLUM_SIGHT_D1_TIMEOUT_MS:
    "Longest the facing check may take; a late answer acknowledges nothing.",
  CEREBELLUM_SIGHT_VIDEO_CODEC:
    "The H.264 profile, constraint and level the capture master encodes (avc1. and six hex digits).",
  CEREBELLUM_SIGHT_VIDEO_FPS:
    "Video frames per second the capture master may encode at most: the rate ceiling (an integer).",
  CEREBELLUM_SIGHT_VIDEO_BITRATE:
    "The video encoder's largest target bitrate, bits per second, set from a measurement of the uplink.",
  CEREBELLUM_SIGHT_VIDEO_KEY_INTERVAL_MS:
    "Longest time from one key frame to the next, ms: the wait to recover from a lost chunk when " +
    "no key frame is asked for, against the bitrate key frames cost."
} as const;

/**
 * The frame-rate floor the camera request carries (`min_fps`): a device that cannot hold it
 * declines. Default 2 fps, the still rate the judge worked with in production; a deployment may
 * raise it up to the video rate, never set it below 2.
 */
const VIDEO_MIN_FPS = "CEREBELLUM_SIGHT_VIDEO_MIN_FPS";
export const SIGHT_VIDEO_MIN_FPS_DEFAULT = 2;

const FACE_URL = "CEREBELLUM_SIGHT_FACE_URL";

const FACE_KEYS = {
  CEREBELLUM_SIGHT_FACE_TIMEOUT_MS:
    "Longest the face overlay (detection, numbers, drawing) may hold a judge request, ms.",
  CEREBELLUM_SIGHT_FACE_MODEL:
    "The face service model (its /healthz model) the floor, margin and gate were calibrated on.",
  CEREBELLUM_SIGHT_FACE_MATCH_FLOOR: "Lowest centroid cosine at which a face binds (-1 to 1).",
  CEREBELLUM_SIGHT_FACE_MATCH_MARGIN:
    "Least lead of the best face number over the runner-up for a face to bind (0 to 2).",
  CEREBELLUM_SIGHT_FACE_MIN_EYE_PX:
    "Least distance between the eye landmarks, in captured pixels, for the quality gate.",
  CEREBELLUM_SIGHT_FACE_MIN_DET_SCORE: "Least detection score for the quality gate (0 to 1).",
  CEREBELLUM_SIGHT_FACE_MAX_NOSE_OFFSET:
    "Largest nose-tip offset from the eyes' midpoint, along the eye line, per eye distance, for the quality gate.",
  CEREBELLUM_SIGHT_BRAIN_WIDTH: "Largest width of the annotated picture an ingress carries.",
  CEREBELLUM_SIGHT_BRAIN_HEIGHT: "Largest height of the annotated picture an ingress carries."
} as const;

const ROOM = /^[A-Za-z0-9._-]+$/;

export function readSightConfig(env: Record<string, string | undefined>): SightConfig | undefined {
  const roomList = env.CEREBELLUM_SIGHT_ROOMS?.trim();
  const keys = Object.keys(KEYS) as (keyof typeof KEYS)[];
  const faceKeys = Object.keys(FACE_KEYS) as (keyof typeof FACE_KEYS)[];
  if (!roomList) {
    const stray = [...keys, FACE_URL, ...faceKeys, VIDEO_MIN_FPS].filter((k) => env[k]?.trim());
    if (stray.length > 0) {
      throw new Error(
        `${stray.join(", ")} set without CEREBELLUM_SIGHT_ROOMS: sight would be believed on and ` +
          `be off. Name the rooms, or remove these keys.`
      );
    }
    return undefined;
  }
  const missing = keys.filter((k) => !env[k]?.trim()).map((k) => `  ${k}: ${KEYS[k]}`);
  if (missing.length > 0) {
    throw new Error(
      `CEREBELLUM_SIGHT_ROOMS is set, so these are required and none has a default ` +
        `(sight.env.example gives each a proposal and its reason):\n${missing.join("\n")}`
    );
  }
  const rooms = roomList
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  const badRoom = rooms.find((r) => !ROOM.test(r));
  if (badRoom !== undefined) {
    throw new Error(
      `CEREBELLUM_SIGHT_ROOMS: "${badRoom}" is not a plain room name (it names a directory)`
    );
  }

  const num = (
    key: keyof typeof KEYS | keyof typeof FACE_KEYS | typeof VIDEO_MIN_FPS,
    ok: (v: number) => boolean,
    rule: string
  ): number => {
    const v = Number(env[key]);
    if (!Number.isFinite(v) || !ok(v)) {
      throw new Error(`${key} must be ${rule}: ${String(env[key])}`);
    }
    return v;
  };
  const positive = (v: number) => v > 0;
  const positiveInt = (v: number) => Number.isSafeInteger(v) && v > 0;
  const nonNegative = (v: number) => v >= 0;
  // The decoder config's range: the size is written into IVF headers, whose sides are u16.
  const side = (v: number) => Number.isSafeInteger(v) && v >= 1 && v <= VIDEO_DIMENSION_MAX;

  const capture: AmbientCameraCapture = {
    width: num("CEREBELLUM_SIGHT_WIDTH", side, `an integer from 1 to ${VIDEO_DIMENSION_MAX}`),
    height: num("CEREBELLUM_SIGHT_HEIGHT", side, `an integer from 1 to ${VIDEO_DIMENSION_MAX}`),
    video: readVideo()
  };
  const freshMs = num("CEREBELLUM_SIGHT_FRESH_MS", positive, "above 0");
  // The floor's frame interval is the longest a conforming device may leave between frames, so a
  // shorter freshness bound could find no frame for an utterance that ended between two of them.
  const floorIntervalMs = 1000 / capture.video.min_fps;
  if (freshMs < floorIntervalMs) {
    throw new Error(
      `CEREBELLUM_SIGHT_FRESH_MS must be at least one frame interval at the rate floor ` +
        `(1000 / ${VIDEO_MIN_FPS} = ${floorIntervalMs} ms): ${freshMs}`
    );
  }

  return {
    rooms: new Set(rooms),
    capture,
    decision: {
      width: num("CEREBELLUM_SIGHT_DECISION_WIDTH", positiveInt, "a positive integer"),
      height: num("CEREBELLUM_SIGHT_DECISION_HEIGHT", positiveInt, "a positive integer")
    },
    freshMs,
    clipPreMs: num("CEREBELLUM_SIGHT_CLIP_PRE_MS", nonNegative, "0 or more"),
    clipPostMs: num("CEREBELLUM_SIGHT_CLIP_POST_MS", nonNegative, "0 or more"),
    retentionDays: num("CEREBELLUM_SIGHT_RETENTION_DAYS", positive, "above 0"),
    sweepMs: num("CEREBELLUM_SIGHT_SWEEP_MS", positive, "above 0"),
    storeDir: env.CEREBELLUM_SIGHT_STORE_DIR!.trim(),
    ffmpegPath: env.CEREBELLUM_SIGHT_FFMPEG!.trim(),
    // Sent untrimmed: the words are spoken as written.
    ackPhrase: env.CEREBELLUM_SIGHT_ACK_PHRASE!,
    facingThreshold: num(
      "CEREBELLUM_SIGHT_FACING_THRESHOLD",
      (v) => v >= 0 && v <= 1,
      "between 0 and 1"
    ),
    d1Url: env.CEREBELLUM_SIGHT_D1_URL!.trim(),
    d1TimeoutMs: num("CEREBELLUM_SIGHT_D1_TIMEOUT_MS", positive, "above 0"),
    ...readFaces()
  };

  function readVideo(): AmbientCameraCapture["video"] {
    const codec = env.CEREBELLUM_SIGHT_VIDEO_CODEC!.trim();
    if (!H264_CODEC.test(codec)) {
      throw new Error(
        `CEREBELLUM_SIGHT_VIDEO_CODEC must be an H.264 codec string, avc1. and six hex digits: ${codec}`
      );
    }
    const fps = num("CEREBELLUM_SIGHT_VIDEO_FPS", positiveInt, "a positive integer");
    const minFps = env[VIDEO_MIN_FPS]?.trim()
      ? num(
          VIDEO_MIN_FPS,
          (v) => Number.isSafeInteger(v) && v >= SIGHT_VIDEO_MIN_FPS_DEFAULT,
          `an integer, at least ${SIGHT_VIDEO_MIN_FPS_DEFAULT}`
        )
      : SIGHT_VIDEO_MIN_FPS_DEFAULT;
    // The default too: a ceiling below the floor would ask a device for a range that is empty.
    if (minFps > fps) {
      throw new Error(
        `${VIDEO_MIN_FPS} (${minFps}) must be at most CEREBELLUM_SIGHT_VIDEO_FPS (${fps})`
      );
    }
    return {
      codec,
      fps,
      min_fps: minFps,
      bitrate: num("CEREBELLUM_SIGHT_VIDEO_BITRATE", positiveInt, "a positive integer"),
      key_interval_ms: num("CEREBELLUM_SIGHT_VIDEO_KEY_INTERVAL_MS", positive, "above 0")
    };
  }

  function readFaces(): { faces?: SightFaceConfig } {
    const url = env[FACE_URL]?.trim();
    if (!url) {
      const stray = faceKeys.filter((k) => env[k]?.trim());
      if (stray.length > 0) {
        throw new Error(
          `${stray.join(", ")} set without ${FACE_URL}: faces would be believed on and be off. ` +
            `Name the face service, or remove these keys.`
        );
      }
      return {};
    }
    const absent = faceKeys.filter((k) => !env[k]?.trim()).map((k) => `  ${k}: ${FACE_KEYS[k]}`);
    if (absent.length > 0) {
      throw new Error(
        `${FACE_URL} is set, so these are required and none has a default (the thresholds are ` +
          `calibrated on this deployment's pictures; sight.env.example says how):\n${absent.join("\n")}`
      );
    }
    const cosine = (v: number) => v >= -1 && v <= 1;
    return {
      faces: {
        url,
        timeoutMs: num("CEREBELLUM_SIGHT_FACE_TIMEOUT_MS", positive, "above 0"),
        calibratedModel: env.CEREBELLUM_SIGHT_FACE_MODEL!.trim(),
        floor: num("CEREBELLUM_SIGHT_FACE_MATCH_FLOOR", cosine, "a cosine, between -1 and 1"),
        margin: num(
          "CEREBELLUM_SIGHT_FACE_MATCH_MARGIN",
          (v) => v >= 0 && v <= 2,
          "a cosine difference, between 0 and 2"
        ),
        gate: {
          minEyePx: num("CEREBELLUM_SIGHT_FACE_MIN_EYE_PX", nonNegative, "0 or more"),
          minDetScore: num(
            "CEREBELLUM_SIGHT_FACE_MIN_DET_SCORE",
            (v) => v >= 0 && v <= 1,
            "between 0 and 1"
          ),
          maxNoseOffset: num("CEREBELLUM_SIGHT_FACE_MAX_NOSE_OFFSET", nonNegative, "0 or more")
        },
        brain: {
          width: num("CEREBELLUM_SIGHT_BRAIN_WIDTH", positiveInt, "a positive integer"),
          height: num("CEREBELLUM_SIGHT_BRAIN_HEIGHT", positiveInt, "a positive integer")
        }
      }
    };
  }
}
