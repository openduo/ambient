// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/** Frame-to-event translation; state decisions remain in `step()`. */

import {
  isAmbientIngressPicture,
  type AmbientImlogEntry,
  type AmbientIngressPicture,
  type CereDownlinkFrame,
  type CereIngressPictureFrame,
  type EdgeUplinkFrame
} from "@openduo/ambient-protocol";

import type { BridgeEvent } from "./state";

/**
 * The edge frames the runtime sees. `camera_declined` is the bridge's alone (`assemble.ts`): it is
 * logged and shown as vision off, and never reaches the runtime or the cerebellum.
 */
export type RuntimeEdgeFrame = Exclude<EdgeUplinkFrame, { type: "camera_declined" }>;

/**
 * The cerebellum frames the runtime sees. The camera request and the key-frame request are relayed
 * to the capture master by the bridge (`assemble.ts`), and an ingress's picture is joined to its
 * brain hand-off there; none of them reaches the runtime.
 */
export type RuntimeCereFrame = Exclude<
  CereDownlinkFrame,
  { ev: "camera" } | { ev: "key_frame" } | { ev: "ingress_picture" }
>;

/** Join synthesis duration from the cerebellum with playback watermarks from the edge. */
export type PlayClockLedger = {
  /** Return true when an earlier watermark already satisfies the newly known duration. */
  noteAudioMs(speechId: string, audioMs: number): boolean;
  /** Return true when the watermark reaches a known duration. */
  notePlayed(speechId: string, ms: number): boolean;
  forget(speechId: string): void;
  /**
   * New cerebellum epoch ⇒ the whole ledger dies, tombstone included.
   *
   * Speech ids are a namespace of ONE cerebellum process: every restart resets its
   * counters, so `s000001` recurs. The tombstone comment's premise ("speech_ids
   * never recur in a session") is false across that boundary. Captured on a
   * probe run: the previous epoch's `s000001` tombstone silently
   * absorbed the new epoch's watermarks, G3 never fired, and the room sat in
   * permanent SPEAKING with the brain's answer queued behind a ghost.
   */
  clear(): void;
  size(): number;
};

export function createPlayClockLedger(
  onLog?: (message: string, detail: Record<string, unknown>) => void
): PlayClockLedger {
  const audioMs = new Map<string, number>();
  const playedMs = new Map<string, number>();
  /**
   * Keep one settled id so repeated watermarks cannot settle twice. The mouth is serial, so only the
   * most recently settled speech can still produce a late watermark.
   */
  let lastSettled: string | null = null;

  function reached(speechId: string): boolean {
    const target = audioMs.get(speechId);
    if (target === undefined) return false;
    const played = playedMs.get(speechId) ?? 0;
    return played >= target;
  }

  /**
   * The playback verdict is out ⇒ the numeric entries are dead weight and are
   * dropped at once (the happy path never called `forget`, so a 7×24 room
   * leaked three entries per completed speech). Only the
   * tombstone stays behind; see `lastSettled` for why one slot covers it.
   */
  function settle(speechId: string): void {
    lastSettled = speechId;
    onLog?.("playback settled", {
      speechId,
      playedMs: playedMs.get(speechId) ?? 0,
      audioMs: audioMs.get(speechId) ?? null
    });
    audioMs.delete(speechId);
    playedMs.delete(speechId);
  }

  return {
    noteAudioMs(speechId, ms) {
      if (lastSettled === speechId) return false;
      audioMs.set(speechId, ms);
      onLog?.("audio threshold", {
        speechId,
        audioMs: ms,
        playedSoFar: playedMs.get(speechId) ?? 0
      });
      if (!reached(speechId)) return false;
      settle(speechId);
      return true;
    },
    notePlayed(speechId, ms) {
      if (lastSettled === speechId) return false;
      // Watermarks are monotonic values, not increments.
      playedMs.set(speechId, Math.max(playedMs.get(speechId) ?? 0, ms));
      if (!reached(speechId)) return false;
      settle(speechId);
      return true;
    },
    forget(speechId) {
      audioMs.delete(speechId);
      playedMs.delete(speechId);
      if (lastSettled === speechId) lastSettled = null;
    },
    clear() {
      audioMs.clear();
      playedMs.clear();
      lastSettled = null;
    },
    size() {
      return audioMs.size + playedMs.size + (lastSettled === null ? 0 : 1);
    }
  };
}

export type Translated = {
  imlog?: { entries: AmbientImlogEntry[] };
  transcript?: {
    uttId: string;
    at: string;
    text: string;
    speaker: string | null;
    spkStatus: string | null;
  };
  event?: BridgeEvent;
  /** Link-layer acknowledgment; it does not change audio-plane state. */
  cancelAcked?: string;
};

/** Every validated cerebellum frame variant must have an explicit branch. */
export function translateCerebellumFrame(
  frame: RuntimeCereFrame,
  ledger: PlayClockLedger
): Translated {
  switch (frame.ev) {
    case "speech_start":
      return { event: { t: "speech_start", uttId: frame.utt_id } };

    case "speech_end":
      return { event: { t: "speech_end", uttId: frame.utt_id } };

    case "action": {
      if (frame.action === "ignore") {
        return { event: { t: "action_ignore", uttId: frame.utt_id } };
      }
      if (frame.action === "stop") {
        // Voice stop reuses the same full-stop state transition as the button.
        return { event: { t: "hush" } };
      }
      if (frame.action === "ack") {
        return {
          event: { t: "action_ack", uttId: frame.utt_id, speechId: frame.speech_id }
        };
      }
      return {
        event: {
          t: "action_ingress",
          uttId: frame.utt_id,
          // The judge authors the trigger text directly. It may duplicate a room-record row; the
          // channel cannot recover row-level binding from imlog and must not infer or deduplicate it.
          text: frame.text,
          // `note` is the assembled reminder, which goes after the input. Required `why` remains the
          // fallback so the reason never disappears when an older producer omits the rendering; bare
          // and untagged, it stays in the prefix, where it cannot read as the person's words.
          ...(frame.note !== undefined ? { note: frame.note } : { why: frame.why }),
          // The reducer needs only the synthesized speech id; spoken text is owned upstream.
          reaction: frame.reaction ? { speechId: frame.reaction.speech_id } : undefined,
          ...(frame.fast === true ? { fast: true as const } : {})
        }
      };
    }

    case "reaction":
      // An early filler settles nothing, so the delivery FIFO and the utterance's action are untouched.
      return {
        event: { t: "early_reaction", uttId: frame.utt_id, speechId: frame.reaction.speech_id }
      };

    case "speak_begin":
      // Runtime consumes this declaration for downlink ownership; the reducer learns only whether
      // the speech reports sentence ends.
      return frame.marks ? { event: { t: "speech_marks", speechId: frame.speech_id } } : {};

    case "speak_mark":
      // The runtime keeps the speech's sentence ends for its feed stop (`runtime.ts`); no room event.
      return {};

    case "speak_done":
      // Synthesis completion supplies the duration threshold; an earlier watermark may settle now.
      return ledger.noteAudioMs(frame.speech_id, frame.audio_ms)
        ? { event: { t: "playback_done", speechId: frame.speech_id } }
        : {};

    case "speak_error":
      ledger.forget(frame.speech_id);
      return { event: { t: "speak_error", speechId: frame.speech_id } };

    case "cancel_ack":
      // Generation acknowledgment is link bookkeeping; `speak_error` terminates audio state.
      return { cancelAcked: frame.speech_id };

    case "transcript":
      return {
        transcript: {
          uttId: frame.utt_id,
          at: frame.at,
          text: frame.text,
          speaker: frame.speaker,
          spkStatus: frame.spk_status
        }
      };

    case "imlog":
      // The channel authors typed, voice and answer rows itself; only room speech and fillers
      // come from the cerebellum. The filter guards against a sender that still copies the rest.
      return { imlog: { entries: frame.entries.filter(isCerebellumAuthored) } };

    case "voice_transcribed":
      // A voice-message request/response consumed by the transport (`cere-client.ts`); no room event.
      return {};

    case "mouth_ready":
    case "speak_words":
    case "cut":
    case "said":
    case "verdict":
      // Mouth mode: the runtime's mouth link reads these; the audio plane has no event for them.
      return {};
  }
}

/**
 * The picture an `ingress_picture` frame carries, or null when it is not one: the frame's guard
 * leaves the picture to this check, so a damaged picture is dropped alone and its ingress goes to
 * the brain without it.
 */
export function ingressPictureOf(frame: CereIngressPictureFrame): AmbientIngressPicture | null {
  const picture: unknown = frame.picture;
  return isAmbientIngressPicture(picture) ? picture : null;
}

/**
 * Rows the channel keeps from the cerebellum: cleaned room speech, and filler speech (`ack`,
 * `reflex`), whose text only the cerebellum knows (an `ack` action carries no text).
 */
function isCerebellumAuthored(entry: AmbientImlogEntry): boolean {
  return entry.kind !== "typed" && entry.kind !== "answer";
}

/** Edge playback watermarks are the only uplink frames needing cross-frame accounting. */
export function translateEdgeFrame(frame: RuntimeEdgeFrame, ledger: PlayClockLedger): Translated {
  switch (frame.type) {
    case "played":
      return ledger.notePlayed(frame.speech_id, frame.ms)
        ? { event: { t: "playback_done", speechId: frame.speech_id } }
        : {};

    case "interrupted":
      return { event: { t: "edge_interrupted", speechId: frame.speech_id } };

    case "hush":
      return { event: { t: "hush" } };

    case "mute":
      return { event: { t: "mute", on: frame.on } };

    case "hello":
    case "surface":
      // Connection management does not enter the audio-plane state machine.
      return {};
  }
}
