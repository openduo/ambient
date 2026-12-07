// Copyright 2026 openduo
// SPDX-License-Identifier: FSL-1.1-Apache-2.0

/**
 * State and port wiring for one channel-to-cerebellum WebSocket connection.
 * A later `open` advances the epoch and invalidates connection-local work.
 */

import type {
  AmbientVoiceSource,
  CereActionFrame,
  CereDownlinkFrame,
  CereOpenFrame,
  CereUplinkFrame,
  CereVoiceMessageFrame,
  VideoPartError
} from "@openduo/ambient-protocol";

import {
  createSpeechMarkupFilter,
  stripSpeechMarkup,
  type SpeechMarkupFilter
} from "@openduo/ambient-protocol";
import { DUODUO_LABEL, ECHO_TEXT_TAIL_MS } from "./perception-defaults";
import { createPlaybackClock } from "./playback";
import { SerialSynthesizer, type SynthEffect, type SynthRequest } from "./synth";
import type { SpokenKind } from "./ports";
import type { ImlogEntry } from "./wake/room-record";
import type { VoiceNoteTranscriber } from "./voice-note";
import type { SightConnection } from "./sight/room";
import type {
  InjectedKnowledge,
  PerceivedAction,
  Perception,
  Synthesis,
  SynthHandle
} from "./ports";

/**
 * Why a binary frame of the uplink was dropped: a rule of the frame itself or of the video parts
 * between them (sight's reassembly), or `no_sight`, a video part that reached a cerebellum or a
 * room with no sight to take it.
 */
export type BinaryDropRule = VideoPartError | "no_sight";

export type SessionSink = {
  sendFrame(frame: CereDownlinkFrame): void;
  sendAudio(packet: Uint8Array): void;
};

export type SessionDeps = {
  perception: Perception;
  synthesis: Synthesis;
  sink: SessionSink;
  nextSpeechId: () => string;
  /** Voice-note clips; independent of the room's live audio, perception and judge. */
  transcribeVoiceNote: VoiceNoteTranscriber;
  /** Injected because the echo-tail window is duration-sensitive and tests must not sleep. */
  now: () => number;
  /** Lifecycle diagnostics for the serial synthesis chain. */
  onLog?: (message: string, detail?: Record<string, unknown>) => void;
  /**
   * Sight, for a room that has it: asks the channel for the camera's video after `open`, receives
   * its binary parts, sends its own key frame requests, and observes every frame both ways for its
   * event log. Absent: no camera frame is ever sent and a video part is a drop (`no_sight`).
   */
  sight?: SightConnection;
};

/** Queued speeches retain text and flush boundaries until a synthesis handle exists. */
type QueuedText = { chunks: Array<{ t: string } | { flush: true }>; ended: boolean };

/** Speech metadata stamped at declaration so settlement latency cannot reorder the room log. */
/** `uttId`: the utterance a brain answer replies to, copied onto its spoken row when known. */
type SpeechLedger = {
  kind: SpokenKind;
  at: string;
  /** The text as written, markup included: the room record keeps how it was meant to sound. */
  text: string;
  uttId?: string;
  /** Removes speech markup from the text on its way to echo comparison, which hears only words. */
  heard: SpeechMarkupFilter;
};

export class CerebellumSession {
  private readonly synth = new SerialSynthesizer();
  /**
   * Edge playback state. It cannot be merged with synthesis state: generation may
   * finish while buffered audio remains audible.
   */
  private readonly playback = createPlaybackClock();
  private readonly handles = new Map<string, SynthHandle>();
  private readonly queuedText = new Map<string, QueuedText>();
  /** The ledger entry itself is the exactly-once guard for a spoken room-log row. */
  private readonly speeches = new Map<string, SpeechLedger>();
  /**
   * Early fillers whose utterance has not received its action yet, by utterance id. The filler's
   * spoken row waits here when its playback settles first, so the room log keeps its order: the
   * interval's rows, the action, then the filler.
   */
  private readonly earlyReactions = new Map<string, { speechId: string; row?: ImlogEntry }>();
  private opened = false;
  /** Fence asynchronous perception callbacks to the connection epoch that created them. */
  private epoch = 0;
  /**
   * Echo-comparison text of each speech inside the window, by speech id, in speaking order. Kept
   * apart so short heard text can be scored against one speech at a time.
   */
  private readonly spokenTexts = new Map<string, string>();
  /**
   * Last sampled audible time, from which the reverberation tail is measured. Sampled on every
   * `played` frame and every read of the spoken text, so the tail starts at the last watermark.
   */
  private lastAudibleAt = 0;
  /**
   * Voice-note clips still receiving parts, by request id. Connection-scoped, not epoch-scoped: a
   * re-sent `open` (seat change) does not touch a clip, only closing the connection drops it.
   */
  private readonly clips = new Map<
    string,
    { packets: Uint8Array[]; next: number; head?: { at: string; source: AmbientVoiceSource } }
  >();

  constructor(private readonly deps: SessionDeps) {
    const sight = deps.sight;
    if (sight) {
      const sink = deps.sink;
      this.deps = {
        ...deps,
        sink: {
          sendFrame: (frame) => {
            this.observe(() => sight.down(frame));
            sink.sendFrame(frame);
          },
          sendAudio: (packet) => {
            this.observe(() => sight.audio());
            sink.sendAudio(packet);
          }
        }
      };
      // Sight's own frames (a key frame request) leave through the same sink, observed like any.
      this.observe(() => sight.bind((frame) => this.deps.sink.sendFrame(frame)));
    }
  }

  /** Sight only observes: an error in it is logged and never stops a frame or a packet. */
  private observe(action: () => void): void {
    try {
      action();
    } catch (error) {
      this.deps.onLog?.("sight observer failed", { error: String(error) });
    }
  }

  handleFrame(frame: CereUplinkFrame): void {
    const sight = this.deps.sight;
    if (sight) this.observe(() => sight.up(frame));
    switch (frame.ev) {
      case "open":
        this.onOpen(frame);
        break;
      case "text":
        // Judge context only: the channel writes the typed row itself.
        if (!this.opened) throw new Error("Typed record requires an open room session");
        this.deps.perception.noteTyped(frame);
        break;
      case "knowledge":
        this.deps.perception.updateKnowledge(toKnowledge(frame));
        break;
      case "mind":
        this.deps.perception.updateMind({
          working: frame.working,
          ...(frame.step !== undefined ? { step: frame.step } : {})
        });
        break;
      case "speak":
        this.deps.onLog?.("speak frame", {
          speechId: frame.speech_id,
          inflight: this.synth.currentSpeechId(),
          pending: this.synth.pendingCount()
        });
        this.openSpeech(frame.speech_id, "answer", frame.utt_id);
        this.applySynth(this.synth.request({ speechId: frame.speech_id, text: "" }));
        break;
      /**
       * Queued speeches have no handle yet, so retain text only for recognized
       * pending ids and replay it when their turn begins.
       */
      case "speak_text": {
        const handle = this.handles.get(frame.speech_id);
        if (handle) this.pushText(frame.speech_id, handle, frame.t);
        else if (this.synth.isPending(frame.speech_id))
          this.queuedFor(frame.speech_id).chunks.push({ t: frame.t });
        break;
      }
      /**
       * Preserve flush boundaries for queued speeches. Unknown ids are ignored
       * because execution hints can outlive a cancelled speech.
       */
      case "speak_flush": {
        const handle = this.handles.get(frame.speech_id);
        if (handle) handle.flush();
        else if (this.synth.isPending(frame.speech_id))
          this.queuedFor(frame.speech_id).chunks.push({ flush: true });
        break;
      }
      case "speak_end": {
        this.deps.onLog?.("speak_end frame", {
          speechId: frame.speech_id,
          hasHandle: this.handles.has(frame.speech_id)
        });
        const handle = this.handles.get(frame.speech_id);
        if (handle) this.endText(frame.speech_id, handle);
        else if (this.synth.isPending(frame.speech_id))
          this.queuedFor(frame.speech_id).ended = true;
        break;
      }
      /**
       * Always acknowledge after stopping generation. Synthesis may already be done
       * while its buffered audio is still playing, making cancellation itself a no-op.
       */
      case "cancel": {
        const snapshot = this.playback.snapshot(frame.speech_id);
        // A cut at a sentence end the speech reported: the room hears exactly the words through it.
        const exact =
          frame.text_end !== undefined
            ? this.heardThrough(frame.speech_id, frame.text_end)
            : undefined;
        const heardText =
          exact ??
          (snapshot?.audioMs === null || snapshot === null
            ? undefined
            : this.heardPrefix(frame.speech_id, snapshot.playedMs, snapshot.audioMs));
        this.interruptPlayback(frame.speech_id, exact);
        this.applySynth(this.synth.cancel(frame.speech_id, frame.reason ?? "cancelled"));
        this.forget(frame.speech_id);
        this.deps.sink.sendFrame({
          ev: "cancel_ack",
          speech_id: frame.speech_id,
          ...(snapshot ? { played_ms: snapshot.playedMs } : {}),
          ...(snapshot?.audioMs !== null && snapshot?.audioMs !== undefined
            ? { audio_ms: snapshot.audioMs }
            : {}),
          ...(heardText !== undefined ? { heard_text: heardText } : {})
        });
        break;
      }
      case "mute":
        this.deps.perception.setMuted(frame.on);
        break;
      case "played": {
        const before = this.playback.snapshot(frame.speech_id);
        const ledger = this.speeches.get(frame.speech_id);
        if (!before || !ledger) break;
        // Read before the watermark lands: the last frame ends audibility, and the echo tail is
        // measured from it.
        this.refreshSpokenWindow();
        this.playback.notePlayed(frame.speech_id, frame.ms);
        const after = this.playback.snapshot(frame.speech_id);
        this.deps.perception.notePlayed(
          frame.speech_id,
          Math.max(before.playedMs, frame.ms),
          ledger.text,
          ledger.kind,
          after === null
        );
        if (after === null) {
          this.settleSpokenRow(frame.speech_id);
          this.forget(frame.speech_id);
        }
        break;
      }
      case "gap":
        this.deps.perception.feedGap(frame.ms);
        break;
      case "stream_reset":
        this.deps.perception.resetStream();
        break;
      case "voice_message":
        this.onVoiceMessagePart(frame);
        break;
    }
  }

  /**
   * Collect one voice message's parts and transcribe it after the last. Parts arrive in order on
   * one socket, so a part out of sequence means the request is malformed; it is answered as a
   * failure rather than transcribed with a hole in it.
   *
   * The recognition goes back as `voice_transcribed`; the channel delivers it to the brain. A
   * non-empty one also enters this room's record and the judge's history, as typed text does.
   */
  private onVoiceMessagePart(frame: CereVoiceMessageFrame): void {
    const fail = (reason: string): void =>
      this.deps.sink.sendFrame({ ev: "voice_transcribed", id: frame.id, ok: false, reason });
    const clip = this.clips.get(frame.id) ?? { packets: [], next: 0 };
    if (frame.part !== clip.next) {
      this.clips.delete(frame.id);
      fail(`part ${frame.part} arrived where part ${clip.next} was expected`);
      return;
    }
    if (frame.part === 0) clip.head = { at: frame.at!, source: frame.source! };
    for (const packet of frame.packets) clip.packets.push(Buffer.from(packet, "base64"));
    clip.next += 1;
    if (!frame.last) {
      this.clips.set(frame.id, clip);
      return;
    }
    this.clips.delete(frame.id);
    const head = clip.head!;
    void this.deps.transcribeVoiceNote(clip.packets).then(
      (outcome) => {
        this.deps.sink.sendFrame({ ev: "voice_transcribed", id: frame.id, ...outcome });
        const text = outcome.ok ? outcome.text.trim() : "";
        if (!text || !this.opened) return;
        this.deps.perception.noteMessage({
          id: frame.id,
          at: head.at,
          source: head.source,
          text
        });
      },
      (error: unknown) => fail(String(error))
    );
  }

  /** Forward one Opus packet, the audio frame without its kind byte, unchanged to perception. */
  handleAudio(packet: Uint8Array): void {
    if (!this.opened) return;
    this.deps.perception.feedAudio(packet);
  }

  /**
   * The video path, called once per binary frame whose byte 0 is the video kind. A room with sight
   * hands the part to its reassembly; a room without it never asks for a camera, so no video part
   * should arrive and none is kept: the frame is not read. Returns the rule that dropped the frame,
   * or null when the frame was taken; the server logs a drop.
   */
  handleVideoPart(frame: Uint8Array): BinaryDropRule | null {
    const sight = this.deps.sight;
    if (!sight) return "no_sight";
    let dropped: BinaryDropRule | null = null;
    this.observe(() => {
      dropped = sight.videoPart(frame);
    });
    return dropped;
  }

  /** Close queued work and invalidate callbacks before releasing connection-local state. */
  close(): void {
    this.epoch += 1;
    this.clips.clear();
    this.applySynth(this.synth.reset("reconnect"));
    /** No later edge watermark can settle playback owned by the closed connection. */
    this.resetSpeechState();
    this.resetSpokenText();
    /** The room-scoped judge outlives this connection and must settle the same partial play. */
    this.deps.perception.noteMouthGone();
    this.deps.perception.close();
    const sight = this.deps.sight;
    if (sight) this.observe(() => sight.close());
    this.opened = false;
  }

  /** Discard echo-comparison text when its owning connection ends. */
  private resetSpokenText(): void {
    this.spokenTexts.clear();
    this.lastAudibleAt = 0;
  }

  private onOpen(frame: CereOpenFrame): void {
    this.applySynth(this.synth.reset("reconnect"));
    this.resetSpeechState();
    this.resetSpokenText();
    const epoch = (this.epoch += 1);
    this.opened = true;

    const knowledge = toKnowledge(frame);

    /**
     * Asynchronous perception may complete after another `open`; fence every
     * callback to the epoch that submitted it.
     */
    const live = (): boolean => epoch === this.epoch;

    this.deps.perception.open(
      knowledge,
      {
        onSpeechStart: (uttId, atMs) => {
          if (live()) this.deps.sink.sendFrame({ ev: "speech_start", utt_id: uttId, at_ms: atMs });
        },
        onSpeechEnd: (uttId, atMs) => {
          if (live()) this.deps.sink.sendFrame({ ev: "speech_end", utt_id: uttId, at_ms: atMs });
        },
        onTranscript: ({ uttId, at, text, speaker, spkStatus }) => {
          if (live()) {
            this.deps.sink.sendFrame({
              ev: "transcript",
              utt_id: uttId,
              at,
              text,
              speaker,
              spk_status: spkStatus
            });
          }
        },
        onAction: (action) => {
          if (live()) this.emitAction(action);
        },
        onReaction: (input) => live() && this.emitReaction(input),
        /**
         * Do not replay a disconnected cooked batch: interval boundaries may
         * differ, and imlog has no raw-row key that would make replay idempotent.
         */
        onImlog: (entries) => {
          if (live()) this.deps.sink.sendFrame({ ev: "imlog", entries });
        }
      },
      /**
       * `busy` follows edge playback, not synthesis, because buffered audio remains
       * audible after generation completes. All closures read current state.
       */
      {
        busy: () => this.playback.audible(),
        /** Echo comparison uses the same playback-owned source as `busy()`. */
        spokenText: () => this.currentSpokenText()
      }
    );
    // The brain's state rides `open` so a reconnect restores it without a separate frame.
    if (frame.mind) {
      this.deps.perception.updateMind({
        working: frame.mind.working,
        ...(frame.mind.step !== undefined ? { step: frame.mind.step } : {})
      });
    }
    if (this.deps.sight)
      this.deps.sink.sendFrame({ ev: "camera", capture: this.deps.sight.capture });
  }

  /**
   * A new declaration cannot overtake binary packets still owned by the current
   * speech, or the channel will attribute its tail to the new id.
   */
  private canDeclareNow(): boolean {
    return this.synth.currentSpeechId() === null;
  }

  /**
   * Start an ingress filler before its utterance's action. Declared under the same rule as the
   * action's own reaction; at most one per utterance.
   */
  private emitReaction(input: { uttId: string; text: string }): boolean {
    if (this.earlyReactions.has(input.uttId) || !this.canDeclareNow()) return false;
    const speechId = this.deps.nextSpeechId();
    this.earlyReactions.set(input.uttId, { speechId });
    this.deps.sink.sendFrame({
      ev: "reaction",
      utt_id: input.uttId,
      reaction: { text: input.text, speech_id: speechId }
    });
    // Ingress reactions are filler and use ack delivery.
    this.openSpeech(speechId, "ack");
    this.applySynth(this.synth.request({ speechId, text: input.text }));
    return true;
  }

  private emitAction(action: PerceivedAction): void {
    const early = this.earlyReactions.get(action.uttId);
    this.earlyReactions.delete(action.uttId);
    const common = {
      ev: "action" as const,
      utt_id: action.uttId
    };

    /** Ack and ingress reactions carry their own audio to avoid another round trip. */
    let frame: CereActionFrame;
    let speech: SynthRequest | null = null;

    switch (action.kind) {
      case "ack": {
        const speechId = this.deps.nextSpeechId();
        const kind = action.speechKind ?? "ack";
        frame = { ...common, action: "ack", speech_id: speechId };
        speech = { speechId, text: action.speechText };
        this.openSpeech(speechId, kind);
        break;
      }
      case "ingress": {
        /**
         * A queued reaction cannot hide brain latency and would steal packet
         * ownership from the current speech, so emit it only when declaration is safe.
         */
        // An utterance whose filler already started gets no second one.
        if (action.speechText !== undefined && !early && this.canDeclareNow()) {
          const speechId = this.deps.nextSpeechId();
          frame = {
            ...common,
            action: "ingress",
            text: action.text,
            why: action.why,
            ...(action.note !== undefined ? { note: action.note } : {}),
            ...(action.picture ? { picture_follows: true as const } : {}),
            reaction: { text: action.speechText, speech_id: speechId }
          };
          speech = { speechId, text: action.speechText };
          // Ingress reactions are filler and use ack delivery.
          this.openSpeech(speechId, "ack");
        } else {
          frame = {
            ...common,
            action: "ingress",
            text: action.text,
            why: action.why,
            ...(action.note !== undefined ? { note: action.note } : {}),
            ...(action.picture ? { picture_follows: true as const } : {})
          };
        }
        break;
      }
      case "ignore":
        frame = { ...common, action: "ignore" };
        break;
      case "stop":
        frame = { ...common, action: "stop" };
        break;
    }

    this.deps.sink.sendFrame(frame);
    try {
      if (early?.row) this.deps.sink.sendFrame({ ev: "imlog", entries: [early.row] });
      if (speech) this.applySynth(this.synth.request(speech));
    } finally {
      // After the filler has started: a picture of tens of kilobytes ahead of it on the link
      // would delay the sound that covers the brain's latency.
      // Invariant: the picture is sent in this synchronous block, right after its action. The
      // channel holds the ingress until its picture arrives and gives up at the next action frame;
      // deferring this send would let another action overtake it and the ingress lose its picture.
      if (action.kind === "ingress" && action.picture) {
        this.deps.sink.sendFrame({
          ev: "ingress_picture",
          utt_id: action.uttId,
          picture: action.picture
        });
        this.deps.onLog?.("ingress picture sent", {
          uttId: action.uttId,
          bytes: action.picture.data.length
        });
      }
    }
  }

  /** Apply effects from the pure serial synthesizer to the injected synthesis port. */
  private applySynth(result: { effects: SynthEffect[] }): void {
    for (const effect of result.effects) {
      if (effect.e === "begin") {
        this.deps.onLog?.("synth begin", {
          speechId: effect.speechId,
          textLen: effect.text.length
        });
        /** Open playback state before synthesis can synchronously emit callbacks. */
        this.playback.begin(effect.speechId);
        /** Speech kind must reach the vendor's per-speech handshake. */
        const handle = this.deps.synthesis.begin(
          effect.speechId,
          {
            /**
             * The declaration goes out once synthesis is ready, so it can say whether the speech
             * reports sentence ends. A port signals readiness before its first packet.
             */
            onReady: ({ marks }) =>
              this.deps.sink.sendFrame({
                ev: "speak_begin",
                speech_id: effect.speechId,
                ...(marks ? { marks: true } : {})
              }),
            onChunk: (packet) => this.deps.sink.sendAudio(packet),
            onDone: (audioMs) => this.applySynth(this.synth.finish(effect.speechId, audioMs)),
            onError: (message) => this.applySynth(this.synth.fail(effect.speechId, message)),
            onMark: ({ audioMs, textEnd }) => {
              this.deps.sink.sendFrame({
                ev: "speak_mark",
                speech_id: effect.speechId,
                audio_ms: audioMs,
                text_end: textEnd
              });
            }
          },
          this.speeches.get(effect.speechId)?.kind
        );
        /**
         * A synchronous terminal callback may finish the speech before `begin`
         * returns. Do not install a handle for an already-terminated id.
         */
        if (this.synth.currentSpeechId() !== effect.speechId) {
          // No text can reach a terminated synchronous speech.
          this.forget(effect.speechId);
          continue;
        }
        this.handles.set(effect.speechId, handle);
        this.feedText(effect.speechId, effect.text, handle);
      } else if (effect.e === "abort") {
        this.handles.get(effect.speechId)?.abort();
        this.releaseSynth(effect.speechId);
      } else {
        /**
         * `speak_done` supplies the playback threshold and keeps the account open.
         * `speak_error` permits no later watermark, so it closes the account.
         */
        if (effect.frame.ev === "speak_done") {
          this.deps.onLog?.("speak_done", {
            speechId: effect.frame.speech_id,
            audioMs: effect.frame.audio_ms
          });
          this.releaseSynth(effect.frame.speech_id);
          const before = this.playback.snapshot(effect.frame.speech_id);
          const ledger = this.speeches.get(effect.frame.speech_id);
          this.playback.noteAudioMs(effect.frame.speech_id, effect.frame.audio_ms);
          // Duration may settle an account whose watermark already passed it.
          if (before && ledger && this.playback.snapshot(effect.frame.speech_id) === null) {
            this.deps.perception.notePlayed(
              effect.frame.speech_id,
              before.playedMs,
              ledger.text,
              ledger.kind,
              true
            );
            this.settleSpokenRow(effect.frame.speech_id);
            this.forget(effect.frame.speech_id);
          }
        } else {
          this.deps.onLog?.("speak_error", {
            speechId: effect.frame.speech_id,
            error: effect.frame.error
          });
          this.interruptPlayback(effect.frame.speech_id);
          this.forget(effect.frame.speech_id);
        }
        this.deps.sink.sendFrame(effect.frame);
      }
    }
  }

  /** Feed either complete text or the ordered chunks retained while queued. */
  private feedText(speechId: string, complete: string, handle: SynthHandle): void {
    const queued = this.queuedText.get(speechId);
    this.queuedText.delete(speechId);
    if (complete) {
      this.pushText(speechId, handle, complete);
      this.endText(speechId, handle);
      return;
    }
    if (!queued) return;
    for (const chunk of queued.chunks) {
      if ("flush" in chunk) handle.flush();
      else this.pushText(speechId, handle, chunk.t);
    }
    if (queued.ended) this.endText(speechId, handle);
  }

  /**
   * End a speech's text. The markup filter holds a fragment that may still become markup (an
   * unclosed `[`, a trailing `<`); no more text will close it, so what it holds is words.
   */
  private endText(speechId: string, handle: SynthHandle): void {
    const speech = this.speeches.get(speechId);
    if (speech) this.noteSpokenText(speechId, speech.heard.flush());
    handle.end();
  }

  /**
   * Accumulate echo text when it reaches the handle, the single point traversed
   * by both live and queued text. Recording at frame arrival would count queued text twice.
   */
  private pushText(speechId: string, handle: SynthHandle, text: string): void {
    const speech = this.speeches.get(speechId);
    this.noteSpokenText(speechId, speech ? speech.heard.push(text) : stripSpeechMarkup(text));
    if (text && speech) speech.text += text;
    handle.push(text);
  }

  /** Open metadata at each declaration site, where speech kind is still known. */
  private openSpeech(speechId: string, kind: SpokenKind, uttId?: string): void {
    this.speeches.set(speechId, {
      kind,
      at: new Date(this.deps.now()).toISOString(),
      text: "",
      ...(uttId ? { uttId } : {}),
      heard: createSpeechMarkupFilter()
    });
  }

  /**
   * Emit one filler row at the first playback terminal. Deleting the ledger entry makes
   * later terminal signals no-ops; speech with no audible terminal produces no row.
   *
   * Answers are not recorded here: the channel writes every answer row from its own playback
   * facts. A filler's text is known only on this side (the `ack` action carries none), so its row
   * stays here.
   */
  private settleSpokenRow(speechId: string, heardText?: string, truncated = false): void {
    const speech = this.speeches.get(speechId);
    if (!speech || speech.kind === "answer") return;
    const text = (truncated ? (heardText ?? "") : speech.text).trim();
    if (!text && !truncated) return;
    const entry: ImlogEntry = {
      at: speech.at,
      speaker: DUODUO_LABEL,
      kind: speech.kind,
      text,
      ...(speech.uttId ? { utt_id: speech.uttId } : {}),
      ...(truncated ? { truncated: true } : {})
    };
    const early = [...this.earlyReactions.values()].find((r) => r.speechId === speechId);
    if (early) {
      early.row = entry;
      return;
    }
    this.deps.sink.sendFrame({ ev: "imlog", entries: [entry] });
  }

  /**
   * Capture playback facts before synthesis cleanup can delete their ledger. `heard`: the words
   * the room hears, when a sentence-end cut makes them known; they will be heard even if no
   * watermark has arrived yet.
   */
  private interruptPlayback(speechId: string, heard?: string): void {
    const snapshot = this.playback.snapshot(speechId);
    const ledger = this.speeches.get(speechId);
    if (snapshot && ledger && (snapshot.playedMs > 0 || heard !== undefined)) {
      const prefix =
        heard ??
        (snapshot.audioMs === null
          ? ""
          : this.heardPrefix(speechId, snapshot.playedMs, snapshot.audioMs));
      this.settleSpokenRow(speechId, prefix, true);
      this.deps.perception.notePlayed(speechId, snapshot.playedMs, ledger.text, ledger.kind);
      this.deps.perception.noteInterrupted(speechId, prefix);
    }
    this.playback.forget(speechId);
    // Keep the handle until the synthesis abort effect has run.
    this.speeches.delete(speechId);
  }

  /** The speech's words through `textEnd`, the unit of `speak_mark`; undefined for an unknown speech. */
  private heardThrough(speechId: string, textEnd: number): string | undefined {
    const speech = this.speeches.get(speechId);
    return speech ? stripSpeechMarkup(speech.text).slice(0, textEnd) : undefined;
  }

  private heardPrefix(speechId: string, playedMs: number, audioMs: number): string {
    // Markup takes no playback time, so the estimate runs over the words alone.
    const text = stripSpeechMarkup(this.speeches.get(speechId)?.text ?? "");
    // The device watermark can lead acoustic reality; keep the estimate linear and uncorrected.
    const fraction = Math.min(1, Math.max(0, playedMs / audioMs));
    return text.slice(0, Math.floor(text.length * fraction));
  }

  /**
   * Expire old comparison text before appending a new utterance so separate
   * speeches cannot dilute each other's similarity score.
   */
  private noteSpokenText(speechId: string, text: string): void {
    this.refreshSpokenWindow();
    if (!text) return;
    this.spokenTexts.set(speechId, (this.spokenTexts.get(speechId) ?? "") + text);
  }

  /**
   * Retain comparison text while speech is synthesizing or audible, then expire
   * it after the tail window. Synthesis must count before the first packet becomes audible.
   */
  private refreshSpokenWindow(): void {
    const now = this.deps.now();
    if (this.synth.currentSpeechId() !== null || this.playback.audible()) {
      this.lastAudibleAt = now;
      return;
    }
    if (now - this.lastAudibleAt >= ECHO_TEXT_TAIL_MS) this.spokenTexts.clear();
  }

  private currentSpokenText(): string[] {
    this.refreshSpokenWindow();
    return [...this.spokenTexts.values()].map((t) => t.trim()).filter(Boolean);
  }

  private queuedFor(speechId: string): QueuedText {
    const found = this.queuedText.get(speechId);
    if (found) return found;
    const made: QueuedText = { chunks: [], ended: false };
    this.queuedText.set(speechId, made);
    return made;
  }

  private releaseSynth(speechId: string): void {
    this.handles.delete(speechId);
    this.queuedText.delete(speechId);
  }

  private forget(speechId: string): void {
    this.releaseSynth(speechId);
    this.speeches.delete(speechId);
  }

  private resetSpeechState(): void {
    for (const speechId of this.speeches.keys()) {
      this.interruptPlayback(speechId);
      this.forget(speechId);
    }
    this.playback.reset();
    // A settled filler's row is written now rather than lost; its action may never come back here.
    for (const early of this.earlyReactions.values()) {
      if (early.row) this.deps.sink.sendFrame({ ev: "imlog", entries: [early.row] });
    }
    this.earlyReactions.clear();
  }
}

function toKnowledge(
  frame: CereOpenFrame | ({ ev: "knowledge" } & Record<string, unknown>)
): InjectedKnowledge {
  const f = frame as Record<string, unknown>;
  return {
    notes: f.notes as string | undefined,
    context: f.context as InjectedKnowledge["context"]
  };
}
