#!/usr/bin/env python3
# Copyright 2026 openduo
# SPDX-License-Identifier: FSL-1.1-Apache-2.0

"""Speech gateway: the cerebellum's mouth protocol in front of a self-hosted drama-3 or Audio8.

The cerebellum already speaks one mouth protocol, the realtime task protocol of
`docs/service-contracts.md` ("Mouth: realtime speech synthesis"). This server answers that
protocol in front of one upstream, chosen by TTSGW_UPSTREAM: an SGLang-Omni server's
`/v1/audio/speech/stream` (`drama3`, the default, `services/drama3`) or Audio8's SGLang-Omni
build's `POST /v1/audio/speech` (`audio8`, `services/audio8`). It does the work the upstream
leaves undone, so the cerebellum changes nothing but its endpoint:

  * resamples the upstream's PCM (44.1 kHz for both, not an Opus rate) to the requested rate
    and encodes it into the Opus the device accepts, in Ogg, one stream per task;
  * feeds the upstream text a sentence at a time, the pace it accepts.

Only the subset the cerebellum sends is implemented:

  WS  /api-ws/v1/inference   client -> text {"header":{"action","task_id"},"payload"}
                               run-task       payload.parameters
                                              {voice, format:"opus", sample_rate, bit_rate}
                               continue-task  payload.input.text
                               finish-task
                             server -> text   task-started | sentence-end | task-finished
                                              | task-failed
                             server -> binary Ogg/Opus pages of the active task
  GET /healthz               -> {"status","upstream","tasks"}

`parameters.voice` is the name of a voice uploaded to drama-3, or for Audio8 of a voice in
TTSGW_VOICES_DIR. `payload.model` is not sent: the upstream serves one model.
`parameters.instruction` has no upstream equivalent and is ignored.
"""
import asyncio
import base64
import ctypes
import ctypes.util
import hashlib
import json
import math
import os
import platform
import random
import re
import struct
import sys
import time
import urllib.parse
from http import HTTPStatus

import numpy
import soxr
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

BIND = os.environ.get("TTSGW_BIND", "127.0.0.1")
PORT = int(os.environ.get("TTSGW_PORT", "30190"))
UPSTREAM = os.environ.get("TTSGW_UPSTREAM", "drama3")
UPSTREAM_URL = os.environ.get("TTSGW_UPSTREAM_URL", {
    "drama3": "ws://127.0.0.1:30191/v1/audio/speech/stream",
    "audio8": "http://127.0.0.1:30193/v1/audio/speech",
}[UPSTREAM])
# drama-3: the most text one message may carry once JSON-escaped, the server's limit on a text
# message (SGLang-Omni serve/speech_limits.py MAX_SPEECH_WS_TEXT_MESSAGE_BYTES, 128 KiB) less the
# message's own JSON around the text.
UPSTREAM_MESSAGE_TEXT_BYTES = 128 * 1024 - len('{"type": "input.text", "text": ""}')
# drama-3 only: where `<voice>.wav` (the reference clip uploaded to drama-3) and `<voice>.bound.json`
# (its over-long piece bound) live: the install's voices/ directory.
PIECE_BOUND_DIR = os.environ.get("TTSGW_PIECE_BOUND_DIR") or os.path.join(
    os.environ.get("TTSGW_ROOT") or os.path.dirname(os.path.abspath(__file__)), "voices")
# The over-long piece cut: `on` (cut), `observe` (log what would be cut, cut nothing) or `off`
# (also `0`, `false`, `no`). Unset is `off`: the cut is opt-in. Any other value, empty included,
# stops the gateway at start, so a misspelt mode never runs as another one.
CUT_MODES = {"off": "off", "0": "off", "false": "off", "no": "off", "observe": "observe", "on": "on"}


def cut_mode(value):
    """TTSGW_PIECE_CUT as a mode; None (unset) is `off`. Raises ValueError on any other value."""
    if value is None:
        return "off"
    mode = CUT_MODES.get(value.strip().lower())
    if mode is None:
        raise ValueError(f"TTSGW_PIECE_CUT={value!r} is not one of {', '.join(CUT_MODES)} "
                         "(case and surrounding whitespace ignored; unset means off)")
    return mode


try:
    PIECE_CUT = cut_mode(os.environ.get("TTSGW_PIECE_CUT"))
except ValueError as exc:
    sys.exit(f"tts-gateway: {exc}")
# drama-3 only. `on`: pieces after the first are synthesised with the voice's clip and an anchor
# piece of the same task as references, and a paired tag open at a piece end is carried into the next piece
# (`ContextUpstream`). `off` (also `0`, `false`, `no`; unset is off): one upstream session per task,
# every piece conditioned on the clip alone (`Upstream`). Any other value stops the gateway at start.
CONTEXT_MODES = {"off": "off", "0": "off", "false": "off", "no": "off", "on": "on"}


def context_mode(value):
    """TTSGW_PIECE_CONTEXT as a mode; None (unset) is `off`. Raises ValueError on any other value."""
    if value is None:
        return "off"
    mode = CONTEXT_MODES.get(value.strip().lower())
    if mode is None:
        raise ValueError(f"TTSGW_PIECE_CONTEXT={value!r} is not one of {', '.join(CONTEXT_MODES)} "
                         "(case and surrounding whitespace ignored; unset means off)")
    return mode


try:
    PIECE_CONTEXT = context_mode(os.environ.get("TTSGW_PIECE_CONTEXT"))
except ValueError as exc:
    sys.exit(f"tts-gateway: {exc}")


# drama-3 with piece context and the cut on only. A piece of at most this many speakable chars is
# held until it ends instead of streamed, so a read-out (audio past the piece's bound) is never
# played: it is dropped and the piece goes again (TTSGW_PIECE_HOLD_RETRIES); a read-out on every
# take drops the piece, and the room hears nothing of it rather than the wrong words. A dropped
# piece's text is still reported as heard when a later piece's mark covers it (marks are
# cumulative), and a task whose every piece was dropped ends as one frame of silence. Unset or
# `off`: nothing is held (every piece streams as before). An operational knob: holding costs a
# held piece its generation time (about 1/7 of its audio length on drama-3) before its first
# audio. Any other value stops the gateway at start.
def hold_chars(value):
    """TTSGW_PIECE_HOLD_CHARS as a positive int, or None (unset or `off`): nothing is held."""
    if value is None or value.strip().lower() == "off":
        return None
    try:
        n = int(value.strip())
    except ValueError:
        n = 0
    if n <= 0:
        raise ValueError(f"TTSGW_PIECE_HOLD_CHARS={value!r} is not a positive integer or `off`")
    return n


try:
    PIECE_HOLD_CHARS = hold_chars(os.environ.get("TTSGW_PIECE_HOLD_CHARS"))
except ValueError as exc:
    sys.exit(f"tts-gateway: {exc}")


# How many more takes a held piece gets after one passed its bound (TTSGW_PIECE_HOLD_CHARS). An
# operational knob: each extra take costs the room up to one more read-out's generation time of
# silence, and a read-out of a given text is often near-certain (one 9-char progress line read the
# clip on 10 of 10 takes). Unset: 1, as every other retry here. 0: the first read-out drops the
# piece. Any other value than a non-negative integer stops the gateway at start.
def hold_retries(value):
    """TTSGW_PIECE_HOLD_RETRIES as a non-negative int; None (unset) is 1."""
    if value is None:
        return 1
    try:
        n = int(value.strip())
    except ValueError:
        n = -1
    if n < 0:
        raise ValueError(f"TTSGW_PIECE_HOLD_RETRIES={value!r} is not a non-negative integer")
    return n


try:
    PIECE_HOLD_RETRIES = hold_retries(os.environ.get("TTSGW_PIECE_HOLD_RETRIES"))
except ValueError as exc:
    sys.exit(f"tts-gateway: {exc}")


def hold_state(chars, upstream, cut, context):
    """The hold as the listening line shows it: `off` (not set), `on`, or `inactive` (set, but it
    acts only on drama-3's piece-context path with the cut on). A voice without a bound file is
    still not held; its own `piece bound off` line says so."""
    if chars is None:
        return "off"
    return "on" if upstream != "audio8" and cut == "on" and context == "on" else "inactive"


PIECE_HOLD = hold_state(PIECE_HOLD_CHARS, UPSTREAM, PIECE_CUT, PIECE_CONTEXT)
# Audio8 only: <voice>.codes.json and <voice>.txt per voice (services/audio8).
VOICES_DIR = os.environ.get("TTSGW_VOICES_DIR", "/opt/ambient/audio8/voices")

# Opus packet duration. 60 ms is what the cerebellum's previous provider delivered, so the
# device decoders are known to take it; Opus allows 2.5-120 ms.
FRAME_MS = 60
# Rates Opus can encode at (RFC 6716 section 2); the device contract asks for 16000.
OPUS_RATES = (8000, 12000, 16000, 24000, 48000)
# Granule positions of an Ogg Opus stream always count 48 kHz samples (RFC 7845 section 4).
GRANULE_RATE = 48000


def log(message, **fields):
    print(json.dumps({"t": round(time.time(), 3), "msg": message, **fields}, ensure_ascii=False),
          file=sys.stderr, flush=True)


# ── Opus through the system libopus ──

_OPUS_APPLICATION_AUDIO = 2049
_OPUS_SET_BITRATE = 4002
_OPUS_GET_LOOKAHEAD = 4027


def _load_libopus():
    path = os.environ.get("TTSGW_LIBOPUS") or ctypes.util.find_library("opus")
    if not path:
        raise SystemExit("libopus not found; install the system package or set TTSGW_LIBOPUS")
    lib = ctypes.CDLL(path)
    lib.opus_encoder_create.restype = ctypes.c_void_p
    lib.opus_encoder_create.argtypes = [ctypes.c_int32, ctypes.c_int, ctypes.c_int,
                                        ctypes.POINTER(ctypes.c_int)]
    lib.opus_encode.restype = ctypes.c_int32
    lib.opus_encode.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int,
                                ctypes.c_char_p, ctypes.c_int32]
    lib.opus_encoder_destroy.argtypes = [ctypes.c_void_p]
    return lib


OPUS = _load_libopus()
# ctypes has no variadic calls, and opus_encoder_ctl is variadic. On x86-64 a variadic argument
# travels like a fixed one; on Apple arm64 every variadic argument goes on the stack, which
# six filler arguments after the two fixed ones reproduce (the first eight fill x0-x7).
_VARIADIC_FILLER = ([ctypes.c_int64(0)] * 6
                    if sys.platform == "darwin" and platform.machine() == "arm64" else [])


class OpusEncoder:
    def __init__(self, rate, bitrate):
        err = ctypes.c_int()
        self.st = OPUS.opus_encoder_create(rate, 1, _OPUS_APPLICATION_AUDIO, ctypes.byref(err))
        if err.value != 0 or not self.st:
            raise RuntimeError(f"opus_encoder_create failed: {err.value}")
        self._ctl(_OPUS_SET_BITRATE, ctypes.c_int(bitrate))
        lookahead = ctypes.c_int()
        self._ctl(_OPUS_GET_LOOKAHEAD, ctypes.byref(lookahead))
        self.rate = rate
        self.lookahead = lookahead.value
        self.frame = rate * FRAME_MS // 1000
        self.pending = b""
        self.out = ctypes.create_string_buffer(4000)

    def _ctl(self, request, arg):
        rc = OPUS.opus_encoder_ctl(ctypes.c_void_p(self.st), ctypes.c_int(request),
                                   *_VARIADIC_FILLER, arg)
        if rc != 0:
            raise RuntimeError(f"opus_encoder_ctl({request}) failed: {rc}")

    def encode(self, pcm, final=False):
        """Encode whole frames of s16le PCM; `final` pads the last partial frame with silence."""
        data = self.pending + pcm
        step = self.frame * 2
        if final and len(data) % step:
            data += b"\0" * (step - len(data) % step)
        packets = []
        whole = len(data) - len(data) % step
        for i in range(0, whole, step):
            n = OPUS.opus_encode(self.st, data[i:i + step], self.frame, self.out, len(self.out))
            if n < 0:
                raise RuntimeError(f"opus_encode failed: {n}")
            packets.append(self.out.raw[:n])
        self.pending = data[whole:]
        return packets

    def close(self):
        if self.st:
            OPUS.opus_encoder_destroy(self.st)
            self.st = None


# ── Ogg (RFC 3533) carrying Opus (RFC 7845) ──

def _crc_table():
    table = []
    for i in range(256):
        r = i << 24
        for _ in range(8):
            r = ((r << 1) ^ 0x04C11DB7) & 0xFFFFFFFF if r & 0x80000000 else (r << 1) & 0xFFFFFFFF
        table.append(r)
    return table


_CRC = _crc_table()


def _ogg_crc(data):
    crc = 0
    for b in data:
        crc = ((crc << 8) & 0xFFFFFFFF) ^ _CRC[((crc >> 24) & 0xFF) ^ b]
    return crc


class OggOpusWriter:
    """One logical stream: two header pages, then audio pages, the last one flagged EOS."""

    def __init__(self, rate, lookahead):
        self.serial = random.getrandbits(32)
        self.seq = 0
        self.scale = GRANULE_RATE // rate
        self.frame_granule = GRANULE_RATE * FRAME_MS // 1000
        self.pre_skip = lookahead * self.scale
        self.granule = 0
        self.rate = rate

    def _page(self, packets, granule, flags=0):
        lacing = bytearray()
        for p in packets:
            lacing += b"\xff" * (len(p) // 255) + bytes([len(p) % 255])
        header = struct.pack("<4sBBqIIIB", b"OggS", 0, flags, granule, self.serial, self.seq, 0,
                             len(lacing))
        page = bytearray(header + lacing + b"".join(packets))
        struct.pack_into("<I", page, 22, _ogg_crc(page))
        self.seq += 1
        return bytes(page)

    def headers(self):
        head = struct.pack("<8sBBHIhB", b"OpusHead", 1, 1, self.pre_skip, self.rate, 0, 0)
        vendor = b"ambient tts-gateway"
        tags = b"OpusTags" + struct.pack("<I", len(vendor)) + vendor + struct.pack("<I", 0)
        return self._page([head], 0, flags=0x02) + self._page([tags], 0)

    def audio(self, packets, last=False):
        """Pages for `packets`; a page holds at most 255 lacing values."""
        out = []
        flags_last = 0x04 if last else 0
        if not packets:
            return self._page([], self.granule, flags_last) if last else b""
        batch, laces = [], 0
        for i, p in enumerate(packets):
            need = len(p) // 255 + 1
            if batch and laces + need > 255:
                out.append(self._page(batch, self.granule))
                batch, laces = [], 0
            batch.append(p)
            laces += need
            self.granule += self.frame_granule
        out.append(self._page(batch, self.granule, flags_last))
        return b"".join(out)


STATE = {"tasks": 0, "warned_instruction": False}


class Task:
    def __init__(self, client, task_id, model, params):
        self.client = client
        self.id = task_id
        self.model = model
        self.rate = int(params.get("sample_rate") or 16000)
        self.bitrate = int(params.get("bit_rate") or 0) * 1000
        self.voice = params.get("voice")
        self.upstream = None
        self.pump = None
        self.started_at = time.monotonic()
        self.first_audio = None
        self.audio_ms = 0
        # Characters of all the task's text: the last sentence mark's text_end.
        self.chars = 0
        # A high surrogate that ended the last text, waiting for its low half.
        self.high = ""
        # Sentence ends waiting for their audio to go out: (end_sample, text_end).
        self.marks = []
        self.marks_sent = 0
        self.failed = None
        self.cancelled = False
        self.finished_at = None

    async def event(self, name, payload=None, **header):
        await self.client.send(json.dumps(
            {"header": {"task_id": self.id, "event": name, **header}, "payload": payload or {}}))

    async def fail_event(self, message):
        await self.event("task-failed", error_code="Gateway", error_message=message)

    async def start(self):
        if self.rate not in OPUS_RATES:
            raise ValueError(f"sample_rate {self.rate} is not an Opus rate {OPUS_RATES}")
        if self.bitrate <= 0:
            raise ValueError("bit_rate (kbps) is required for opus")
        self.encoder = OpusEncoder(self.rate, self.bitrate)
        self.ogg = OggOpusWriter(self.rate, self.encoder.lookahead)
        self.upstream = (Audio8Upstream(self) if UPSTREAM == "audio8"
                         else ContextUpstream(self) if PIECE_CONTEXT == "on" else Upstream(self))
        await self.upstream.open()
        self.pump = asyncio.ensure_future(self._pump())
        await self.event("task-started", {"sentence_marks": True})

    async def text(self, text):
        # JSON can split an emoji's UTF-16 pair over two texts, and json.loads leaves each half a
        # lone surrogate that never merges: the pair would count 2 and never match the emoji the
        # upstream reports. A trailing high half waits for the next text and pairs join. A half
        # left unpaired becomes U+FFFD, one code point as JavaScript counts it: JSON-escaped, the
        # surrogate would reach the upstream's tokenizer, which cannot encode it.
        text = self.high + text
        self.high = ""
        if "\ud800" <= text[-1:] <= "\udbff":
            text, self.high = text[:-1], text[-1]
        text = text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")
        self.chars += len(text)
        if text and not self.failed:
            await self.upstream.text(text)

    async def finish(self):
        self.finished_at = time.monotonic()
        # A high half still waiting is unpaired: it counts as the U+FFFD it would be, but goes
        # nowhere, so the last mark still ends where the task's text does.
        self.chars += len(self.high)
        self.high = ""
        if not self.failed:
            await self.upstream.end()
        await self.pump
        if self.failed:
            raise self.failed

    async def _pump(self):
        """Upstream PCM -> Opus -> Ogg -> client, until the upstream ends the task.

        The upstream also yields a sentence's (end_sample, text_end) when the next sentence starts
        or the task ends; the last one carries the whole text. Opus holds a partial frame and the
        resampler lags, so a mark waits for the packet that reaches its end_sample; the rest go
        after the last, padded pages, and all before task-finished.
        """
        try:
            async for pcm in self.upstream.pcm():
                if pcm is None:
                    packets = self.encoder.encode(b"", final=True)
                    dropped = getattr(self.upstream, "dropped_pieces", 0)
                    if self.first_audio is None and not packets and dropped:
                        # Every piece was dropped (TTSGW_PIECE_HOLD_CHARS): the cerebellum fails a
                        # task that had text and ends with no audio, which would fail its whole
                        # speech. One frame of silence makes it a normal, silent task. Known cost:
                        # the channel records the dropped text as spoken.
                        packets = self.encoder.encode(b"\0" * (2 * self.encoder.frame), final=True)
                        self.audio_ms += FRAME_MS
                    await self._send(packets, last=True)
                    await self._send_marks(final=True)
                    await self.event("task-finished")
                    return
                if isinstance(pcm, tuple):
                    self.marks.append(pcm)
                    await self._send_marks()
                    continue
                self.audio_ms += len(pcm) * 1000 // (2 * self.rate)
                await self._send(self.encoder.encode(pcm))
            raise RuntimeError("upstream closed before finish")
        except Exception as exc:
            # An interruption closes the client socket, and then the upstream, on purpose; neither
            # is a failure.
            if self.cancelled or self.client.state.name != "OPEN":
                return
            # Fail the task now rather than at finish-task: the client is still streaming text
            # and would otherwise wait out its finish deadline in silence.
            self.failed = exc if not isinstance(exc, ConnectionClosed) else RuntimeError(
                f"upstream closed: {exc}")
            log("task failed", task=self.id, error=str(self.failed))
            try:
                await self.fail_event(str(self.failed))
            except ConnectionClosed:
                pass
        finally:
            await self.upstream.close()
            self.encoder.close()

    async def _send(self, packets, last=False):
        """Sends packets in Ogg pages. A page ends at the packet that reaches the next waiting
        mark's end_sample, and the mark follows it; with `last` the final page is flagged EOS."""
        while True:
            cut = len(packets)
            if self.marks:
                # A waiting mark lies past the packets sent; cut after the one that reaches it.
                ahead = self.marks[0][0] - self.ogg.granule // self.ogg.scale
                cut = min(cut, -(-ahead // self.encoder.frame))
            page = self.ogg.audio(packets[:cut], last=last and cut == len(packets))
            if cut and self.first_audio is None:
                page = self.ogg.headers() + page
                self.first_audio = time.monotonic()
            if page:
                await self.client.send(page)
            packets = packets[cut:]
            await self._send_marks()
            if not packets:
                return

    async def _send_marks(self, final=False):
        sent = self.ogg.granule // self.ogg.scale
        while self.marks and (final or self.marks[0][0] <= sent):
            end_sample, text_end = self.marks.pop(0)
            await self.event("sentence-end", {"output": {"sentence": {
                "index": self.marks_sent, "end_sample": end_sample, "text_end": text_end}}})
            self.marks_sent += 1

    async def cancel(self):
        self.cancelled = True
        if self.pump and not self.pump.done():
            self.pump.cancel()
        if self.upstream:
            await self.upstream.close()


# Where a sentence may end, for Audio8: each sentence is one request.
SENTENCE_ENDS = "。！？；…!?;\n"
# The paired tags of @openduo/ambient-protocol speech-markup.ts PAIRED_TAGS.
PAIRED_TAG = re.compile(r"</?(?:whisper|emphasis|soft|fast|slow|stress|forceful)>")


def has_words(text):
    """Audio8: whether text has something to say once paired tags are removed; `[笑]` does."""
    return re.search(r"\w", PAIRED_TAG.sub("", text)) is not None


# ── drama-3 pieces ──
#
# drama3-omni cuts a session's text into pieces and synthesises each alone, with no neighbours.
# Given a piece with no word to say, drama-3 speaks its voice reference's transcript instead
# (26-32 s): a direction alone (`[笑]`), a direction after the final sentence end (`好的。[笑]`
# makes the piece `[笑]`), a closing tag or quote after it, a parenthetical alone (`(nothing)`).
# So no such piece is sent. Of a word-free piece only its directions and paired tags are kept:
# before words they join the next piece, at the end of the task they join the piece before it,
# ahead of its final sentence end; everything else in it (punctuation, quotes, emoji, whitespace,
# parentheticals, which drama-3 would read aloud) is dropped, and with no piece to join nothing
# of it is sent. A piece with words is sent as written.
#
# Text is planned from what the cerebellum sent, never from text already rewritten, and every
# character sent remembers where it came from, so sentence marks report the task's own offsets.
# Each group of text is cut again exactly as drama-3 will cut it and checked before it goes; a
# group that fails keeps its words and drops its word-free pieces whole, which leaves only
# original pieces with words, so no word-free piece is ever sent.
#
# Every scan here is one pass over the text (no nested span removal), so a pathological text
# costs time in proportion to its length.

# The server's cut (SGLang-Omni serve/speech_ws.py SENTENCE_BOUNDARIES with services/drama3 patch
# 0001): after each of these, and after a "." that whitespace follows. A run (`？！`) cuts after
# every character, so its later characters are pieces of their own.
UPSTREAM_SENTENCE_ENDS = "!?。！？"
# Where text short of a piece end may go ahead (the points the gateway always fed at): the server
# holds it until the piece ends, but it keeps the session from its idle timeout (30 s between
# client messages, speech_ws.py IDLE_TIMEOUT_S) and messages small.
FEED_POINTS = "；;…\n"
# Paired brackets: directions, matched first, then parentheticals among what directions leave;
# `(` and `（` close with either `)` or `）`.
BRACKETS = (("[", "]"), ("(（", ")）"), ("【", "】"))
# What may start a direction or a paired tag still arriving.
PARTIAL_TAG = re.compile(r"</?[a-z]*\Z")


def _match(text, covered, opens, closes):
    """Marks the spans of one bracket family in `covered` (characters not yet covered only):
    each closer pairs with the nearest open opener before it. Returns the unmatched openers."""
    stack, depth = [], [0] * (len(text) + 1)
    for i, ch in enumerate(text):
        if covered[i]:
            continue
        if ch in opens:
            stack.append(i)
        elif ch in closes and stack:
            j = stack.pop()
            depth[j] += 1
            depth[i + 1] -= 1
    run = 0
    for i in range(len(text)):
        run += depth[i]
        if run:
            covered[i] = 1
    return stack


def scan(text):
    """(covered, first_open): covered[i] is 1 where text[i] is inside a paired tag, a direction
    or a parenthetical; first_open is the index of the first opener left unmatched, or None."""
    covered = bytearray(len(text))
    for m in PAIRED_TAG.finditer(text):
        covered[m.start():m.end()] = b"\1" * (m.end() - m.start())
    unmatched = _match(text, covered, *BRACKETS[0])
    for opens, closes in BRACKETS[1:]:
        unmatched += _match(text, covered, opens, closes)
    return covered, min(unmatched) if unmatched else None


def has_speech(text, closed=True):
    """Whether `text` has a word outside directions, paired tags and parentheticals: a letter of
    any script or a digit. `closed=False` is for text that more may follow: nothing after an
    opener not yet closed, or in a paired tag still arriving, counts yet."""
    covered, first_open = scan(text)
    end = len(text)
    if not closed:
        if first_open is not None:
            end = first_open
        partial = PARTIAL_TAG.search(text, 0, end)
        if partial and partial.end() == end:
            end = partial.start()
    return any(not covered[i] and text[i].isalnum() for i in range(end))


def upstream_cuts(text, final):
    """Where drama3-omni ends pieces in `text`: the index after each piece's last character. A
    "." at the end of `text` ends a piece only when `final` (the server waits for what follows)."""
    cuts = []
    for i, ch in enumerate(text):
        if ch in UPSTREAM_SENTENCE_ENDS or (ch == "." and (text[i + 1:i + 2].isspace()
                                                         or final and i == len(text) - 1)):
            cuts.append(i + 1)
    return cuts


def upstream_pieces(text):
    """`text` cut where drama3-omni cuts it: the pieces that end at a sentence end, then the rest."""
    cuts = upstream_cuts(text, final=False)
    starts = [0] + cuts
    return [text[a:b] for a, b in zip(starts, cuts)], text[starts[-1]:]


def _kept(text, start, end):
    """Of held[start:end], a word-free piece, what joins another piece: the positions of its
    complete directions and paired tags, in order."""
    piece = text[start:end]
    keep = []
    for m in PAIRED_TAG.finditer(piece):
        keep.extend(range(start + m.start(), start + m.end()))
    covered = bytearray(len(piece))
    for m in PAIRED_TAG.finditer(piece):
        covered[m.start():m.end()] = b"\1" * (m.end() - m.start())
    before = bytes(covered)
    _match(piece, covered, *BRACKETS[0])
    keep.extend(start + i for i in range(len(piece)) if covered[i] and not before[i])
    return sorted(keep)


def _open_direction(text):
    """Whether a direction (an unmatched `[`) or a paired tag (`<sl` at the end) may still be
    arriving in `text`."""
    covered = bytearray(len(text))
    for m in PAIRED_TAG.finditer(text):
        covered[m.start():m.end()] = b"\1" * (m.end() - m.start())
    return bool(_match(text, covered, *BRACKETS[0])) or PARTIAL_TAG.search(text) is not None


def _check(text, continued, open_end):
    """Whether every piece drama-3 makes of `text` has a word: cut as the server cuts; the first
    piece may continue one already sent with words (`continued`), and with `open_end` the last
    piece is not complete yet."""
    cuts = upstream_cuts(text, final=False) if open_end else upstream_cuts(text, final=True)
    starts = [0] + cuts
    ends = cuts + ([len(text)] if (len(text) > starts[-1]) else [])
    for k, (a, b) in enumerate(zip(starts, ends)):
        if k == 0 and continued:
            continue
        piece = text[a:b]
        if not piece.strip():
            continue
        if not has_speech(piece, closed=not (open_end and b == len(text) and b not in cuts)):
            return False
    return True


def plan_text(held, final, continued=False):
    """What of held text goes to drama-3 now: (send, origin, settled, continued).

    `send` is the text for drama-3, `origin[i]` the index in `held` of the character send[i]
    came from, `settled` how many characters of `held` are decided (sent or dropped); the rest
    stays held. `continued`: held starts inside a piece already sent with words (returned for
    what stays held). `final` is finish-task: everything is settled.

    A piece with words goes as soon as it is complete, and the text of an incomplete one up to
    its last FEED_POINTS character once that text has a word nothing later can hide. A complete
    piece waits only while a direction or paired tag follows it with no word yet (one that
    arrived, or an unmatched `[` or a tag still arriving): if the task ends there, that direction
    joins it. Normal text never waits.
    """
    cuts = upstream_cuts(held, final)
    bounds = list(zip([0] + cuts, cuts))
    if final and (not cuts or cuts[-1] < len(held)):
        bounds.append((cuts[-1] if cuts else 0, len(held)))
    rest_start = cuts[-1] if cuts else 0
    rest = "" if final else held[rest_start:]
    # Units: complete pieces (all of them when final). Speech per unit.
    speaks = [continued and i == 0 or has_speech(held[a:b]) for i, (a, b) in enumerate(bounds)]
    rest_speaks = bool(rest) and ((continued and not bounds) or has_speech(rest, closed=False))
    # Groups: (word-free units before, unit with words, word-free units after).
    groups, waiting = [], []
    for i, (a, b) in enumerate(bounds):
        if speaks[i]:
            groups.append([waiting, (a, b), []])
            waiting = []
        else:
            waiting.append((a, b))
    # waiting: word-free complete units after the last unit with words.
    tail_kept = [p for a, b in waiting for p in _kept(held, a, b)]
    out_groups = groups
    open_group = None          # (word-free units before, rest) when the rest has words
    settled_groups = len(groups)
    if final:
        if waiting:
            if groups:
                groups[-1][2] = waiting
            # else: nothing with words in held: nothing is sent.
    elif rest_speaks:
        open_group = (waiting, (rest_start, len(held)))
    else:
        if groups and (tail_kept or (rest and (_open_direction(rest)
                                               or _kept(held, rest_start, len(held))))):
            settled_groups -= 1
    send, origin = [], []
    for k in range(settled_groups):
        before, (a, b), after = out_groups[k]
        text, src = _render(held, before, (a, b), after)
        if not _check(text, continued and k == 0 and not before and a == 0, False):
            text, src = _render(held, before, (a, b), after, keep_moves=False)
        send.append(text)
        origin.extend(src)
    settled = out_groups[settled_groups - 1][1][1] if settled_groups else 0
    inside = continued and not settled
    if final:
        settled = len(held)
    elif open_group and settled_groups == len(groups):
        before, (a, b) = open_group
        feed = max(held.rfind(c, a, b) for c in FEED_POINTS) + 1
        if feed > a:
            first = continued and not groups and not before
            text, src = _render(held, before, (a, feed), [])
            if first or has_speech(held[a:feed], closed=False):
                if not _check(text, first, True):
                    text, src = _render(held, before, (a, feed), [], keep_moves=False)
                send.append(text)
                origin.extend(src)
                settled, inside = feed, True
    # Whitespace right after the last piece sent goes with it: the server ends a "." piece only
    # once whitespace follows.
    if send and not final:
        while settled < len(held) and held[settled].isspace():
            send.append(held[settled])
            origin.append(settled)
            settled += 1
    return "".join(send), origin, settled, inside and not final


def _render(held, before, unit, after, keep_moves=True):
    """One group's text and the origin of each character. `before`/`after`: word-free units;
    their kept directions and tags go to the start of `unit` (after its leading whitespace) or
    ahead of its final sentence end."""
    a, b = unit
    start = before[0][0] if before else a
    lead = start
    while lead < b and held[lead].isspace():
        lead += 1
    src = list(range(start, lead))
    if keep_moves:
        for x, y in before:
            src.extend(_kept(held, x, y))
    body = lead if not before else a
    while body < b and held[body].isspace() and before:
        body += 1
    end = b
    while end > body and held[end - 1] in UPSTREAM_SENTENCE_ENDS + ".":
        end -= 1
    src.extend(range(body, end))
    if keep_moves:
        for x, y in after:
            src.extend(_kept(held, x, y))
    src.extend(range(end, b))
    return "".join(held[i] for i in src), src


# ── drama-3 over-long pieces ──
#
# drama-3 sometimes speaks its voice reference's transcript instead of a piece (26-32 s), or runs
# on far past it. A piece whose audio passes `rate x S + residual` (S: speakable_chars) is cut
# there: its audio up to the bound goes out as it arrives, nothing is held, and the rest of that
# piece is dropped as it arrives (drama-3 cannot stop one piece of a session); the task goes on
# with the next piece and ends as usual. With PIECE_CUT `observe` nothing is cut and each piece
# past its bound is logged. Both constants are measured properties of the voice, so they live
# beside its clip in `<voice>.bound.json` with their grounds and the clip's sha256:
#   {"rate_ms_per_char": ..., "residual_ms": ..., "reference_sha256": ..., "grounds": {...}}
# With no such file, a file that is not exactly that, or a clip that is no longer the one
# measured, nothing is cut.

# Symbols spoken as words (`%` is 百分之), and those spoken only between two digits (`2.5`, `10:30`).
SPOKEN_SYMBOLS = frozenset("%％℃°+＋×÷=＝~～@#&$¥€£/")
DIGIT_JOINERS = ".:-"


def speakable_chars(text):
    """S, the size of a piece: its letters (any script) and digits, its spoken symbols, and a
    `.` `:` `-` between two digits, each counting one, outside directions and paired tags (the
    residual covers what they add). A parenthetical in a piece with words is read aloud, so it
    counts."""
    covered = bytearray(len(text))
    for m in PAIRED_TAG.finditer(text):
        covered[m.start():m.end()] = b"\1" * (m.end() - m.start())
    _match(text, covered, *BRACKETS[0])
    n = 0
    for i, ch in enumerate(text):
        if covered[i]:
            continue
        if ch.isalpha() or ch.isdigit() or ch in SPOKEN_SYMBOLS:
            n += 1
        elif (ch in DIGIT_JOINERS and 0 < i < len(text) - 1 and text[i - 1].isdigit()
              and text[i + 1].isdigit()):
            n += 1
    return n


def bound_ms(bound, chars):
    """The longest audio a piece of `chars` speakable characters may have, in ms."""
    rate, residual = bound
    return rate * chars + residual


def bound_bytes(bound, chars, rate):
    """The upstream bytes (16-bit mono at `rate` Hz) a piece of `chars` speakable characters may
    have, or None when that is not a finite number (a bound file with huge values)."""
    try:
        return int(bound_ms(bound, chars) * rate / 1000) * 2
    except (ArithmeticError, ValueError):
        return None


# Per voice: (the files' stat, the bound or None), so a voice's clip is hashed once per change.
_BOUNDS = {}


def _file_key(path):
    try:
        st = os.stat(path)
    except OSError:
        return None
    return st.st_mtime_ns, st.st_size


def _positive(value):
    """`value` as a float if it is a finite number above zero, else None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    value = float(value)
    return value if math.isfinite(value) and value > 0 else None


def _read_bound(clip, spec):
    """((rate, residual) or None, why) for one voice's files."""
    try:
        with open(spec) as f:
            conf = json.load(f)
    except FileNotFoundError:
        return None, "no bound file"
    except (OSError, ValueError) as exc:
        return None, f"bound file unreadable: {exc}"
    if not isinstance(conf, dict):
        return None, "bound file is not an object"
    rate, residual = _positive(conf.get("rate_ms_per_char")), _positive(conf.get("residual_ms"))
    if rate is None or residual is None:
        return None, "rate_ms_per_char and residual_ms must be finite numbers above zero"
    want = conf.get("reference_sha256")
    if not isinstance(want, str):
        return None, "bound file has no reference_sha256"
    try:
        with open(clip, "rb") as f:
            have = hashlib.sha256(f.read()).hexdigest()
    except OSError as exc:
        return None, f"voice clip unreadable: {exc}"
    if have != want.lower():
        return None, "voice clip is not the one the bound was measured on"
    return (rate, residual), "ok"


def piece_bound(voice):
    """(rate ms per char, residual ms) for `voice`, or None: its pieces are not bounded. A change
    of state is logged once per voice."""
    if PIECE_CUT == "off" or not isinstance(voice, str) or not VOICE_NAME.fullmatch(voice):
        return None
    clip = os.path.join(PIECE_BOUND_DIR, voice + ".wav")
    spec = os.path.join(PIECE_BOUND_DIR, voice + ".bound.json")
    key = (_file_key(clip), _file_key(spec))
    cached = _BOUNDS.get(voice)
    if cached and cached[0] == key:
        return cached[1]
    try:
        bound, why = _read_bound(clip, spec)
    except Exception as exc:  # any file content (deep nesting, huge integers): no bound
        bound, why = None, f"bound file invalid: {type(exc).__name__}: {exc}"
    _BOUNDS[voice] = (key, bound)
    if bound:
        log("piece bound", voice=voice, mode=PIECE_CUT, rate_ms_per_char=bound[0], residual_ms=bound[1])
    else:
        log("piece bound off", voice=voice, reason=why)
    return bound


# drama-3 often speaks its voice reference's transcript, not the text it was given, for a piece
# shaped `label：text`; with a comma for the colon it does not. So a colon goes out as a comma, one
# character for one: lengths and sentence marks keep their offsets. A colon with a decimal digit
# on both sides (`10:30`, `3：2`) is no label and stays. One inside a `[...]` direction is
# rewritten too: the meaning is the same and the rule stays simple.
COLONS = ":："
LABEL_COLON = re.compile(rf"(?<!\d)[{COLONS}]|[{COLONS}](?!\d)")
COLON_TO_COMMA = str.maketrans(COLONS, ",，")


def soften_colons(text):
    """`text` with its label colons as commas."""
    return LABEL_COLON.sub(lambda m: m.group().translate(COLON_TO_COMMA), text)


class Upstream:
    """One task on the upstream's /v1/audio/speech/stream: JSON control, binary PCM.

    The server synthesises each complete sentence as it arrives, but while a sentence generates
    it holds at most 16 further client messages and then drops the connection (SGLang-Omni's
    MAX_BUFFERED_RECEIVE_MESSAGES_DURING_GENERATION). The cerebellum streams an answer in pieces
    of a few characters, so text is held here and sent a whole piece at a time (`plan_text`):
    one message per sentence or so. Audio arrives at the model's rate and is resampled here.
    """

    def __init__(self, task):
        self.task = task
        self.ws = None
        self.resampler = None
        self.odd = b""
        # Text not settled yet, as the cerebellum sent it; where it starts in the task's text;
        # whether it starts inside a piece already sent with words.
        self.held = ""
        self.base = 0
        self.continued = False
        # The text sent to the server, where sentence marks find the sentences it reports, and
        # for each character sent the end of the task's text it covers (an offset in the task's
        # text): a mark reports that, since what is sent may move or drop characters.
        self.text_in = ""
        self.covers = []
        # The voice's over-long piece bound, or None; pieces the server has started.
        self.bound = None
        self.pieces = 0

    async def open(self):
        self.bound = piece_bound(self.task.voice)
        self.ws = await connect(UPSTREAM_URL, max_size=None)
        # Sentence, not clause: a clause split would also cut inside a `[...]` direction at its
        # commas.
        session = {"voice": self.task.voice or "default", "response_format": "pcm",
                   "stream_audio": True, "split_granularity": "sentence"}
        await self.ws.send(json.dumps({"type": "session.config", "session": session}))
        reply = json.loads(await self.ws.recv())
        if reply.get("type") != "session.configured":
            raise RuntimeError(f"upstream refused session: {reply.get('message') or reply}")

    async def _send_text(self, text, origin):
        # Colons are rewritten here, on what goes out, and text_in keeps what went out: the server
        # reports sentences from what it received. Text goes out to the end of a piece, to the
        # whitespace after one, or to a FEED_POINTS character, never to a digit or a colon. So
        # each colon sent has both neighbours, and one at its start has a non-digit before it.
        # Only a final colon, sent by end(), has no right neighbour: a label's.
        text = soften_colons(text)
        self.text_in += text
        reach = self.covers[-1] if self.covers else 0
        for i in origin:
            reach = max(reach, self.base + i + 1)
            self.covers.append(reach)
        # One message stays within the server's limit (speech_limits.py
        # MAX_SPEECH_WS_TEXT_MESSAGE_BYTES); a piece split over messages joins in its buffer.
        start, size = 0, 0
        for i, ch in enumerate(text):
            weight = len(json.dumps(ch)) - 2
            if size + weight > UPSTREAM_MESSAGE_TEXT_BYTES:
                await self.ws.send(json.dumps({"type": "input.text", "text": text[start:i]}))
                start, size = i, 0
            size += weight
        if start < len(text):
            await self.ws.send(json.dumps({"type": "input.text", "text": text[start:]}))

    async def _plan(self, final):
        send, origin, settled, self.continued = plan_text(self.held, final, self.continued)
        if send:
            await self._send_text(send, origin)
        self.held = self.held[settled:]
        self.base += settled

    async def text(self, text):
        self.held += text
        await self._plan(final=False)

    async def end(self):
        await self._plan(final=True)
        await self.ws.send(json.dumps({"type": "input.done"}))

    def _resample(self, data, last=False):
        data = self.odd + data
        cut = len(data) - len(data) % 2
        self.odd = data[cut:]
        out = self.resampler.resample_chunk(numpy.frombuffer(data[:cut], dtype=numpy.int16), last=last)
        return out.tobytes()

    async def pcm(self):
        # How far into the task's text the sentences so far reach, the sentence being spoken, the
        # upstream bytes received at the upstream rate, and the newest sentence's mark, held until
        # it is known whether another sentence follows.
        text_end, sentence, in_rate, in_bytes, mark = 0, None, None, 0, None
        # The sentence being spoken: upstream bytes received, and the bytes it may have (None: no
        # bound).
        piece_bytes, limit, chars = 0, None, 0
        cut = PIECE_CUT == "on"
        async for message in self.ws:
            if isinstance(message, bytes):
                if self.resampler is None:
                    raise RuntimeError("upstream audio before audio.start")
                piece_bytes += len(message)
                if cut and limit is not None and piece_bytes > limit:
                    # Past the bound: only the part up to it goes on.
                    message = message[:max(0, len(message) - (piece_bytes - limit))]
                    if not message:
                        continue
                in_bytes += len(message)
                pcm = self._resample(message)
                if pcm:
                    yield pcm
                continue
            ev = json.loads(message)
            kind = ev.get("type")
            if kind == "audio.start":
                # Another sentence follows, so the one held keeps its own end.
                if mark and mark[1] is not None:
                    yield mark
                mark = None
                sentence = ev.get("sentence_text")
                if self.resampler is None:
                    rate = int(ev.get("sample_rate") or 0)
                    if rate <= 0:
                        raise RuntimeError("upstream audio.start without a sample rate")
                    in_rate = rate
                    self.resampler = soxr.ResampleStream(rate, self.task.rate, 1, dtype="int16")
                self.pieces += 1
                piece_bytes, limit = 0, None
                if self.bound and sentence is not None:
                    chars = speakable_chars(sentence)
                    limit = bound_bytes(self.bound, chars, in_rate)
                    if limit is None:
                        log("piece not bounded", task=self.task.id, piece=self.pieces - 1, chars=chars,
                            reason="bound is not a finite number of bytes")
            elif kind == "audio.done":
                if limit is not None and piece_bytes > limit:
                    log("piece cut" if cut else "piece over bound", task=self.task.id,
                        piece=self.pieces - 1, chars=chars, bound_ms=round(bound_ms(self.bound, chars)),
                        generated_ms=piece_bytes // 2 * 1000 // in_rate,
                        **({"released_ms": limit // 2 * 1000 // in_rate} if cut else {}))
                # The server reports a sentence stripped of surrounding whitespace; it is found in
                # the task's text from where the one before ended. A sentence not found there gets
                # no mark rather than a wrong one, unless it is the last. Nor does one before any
                # audio.
                at = self.text_in.find(sentence, text_end)
                if at >= 0:
                    text_end = at + len(sentence)
                mark = (in_bytes // 2 * self.task.rate // in_rate,
                        self.covers[text_end - 1] if at >= 0 and text_end else None
                        ) if in_bytes else None
            elif kind == "session.done":
                # The last sentence ends where the task's text does, word-free tail included.
                if mark:
                    yield mark[0], self.task.chars
                if self.resampler is not None:
                    tail = self._resample(b"", last=True)
                    if tail:
                        yield tail
                yield None
                return
            elif kind == "error":
                raise RuntimeError(f"upstream error: {ev.get('message') or ev}")

    async def close(self):
        if self.ws:
            await self.ws.close()


# ── drama-3 piece context (TTSGW_PIECE_CONTEXT=on) ──
#
# drama3-omni synthesises each piece of a session alone, conditioned on the voice's clip only, so
# every piece is a fresh draw of timbre and loudness. With piece context the gateway cuts the
# pieces itself (the server's own rule, `upstream_cuts`) and opens one upstream session per piece:
# the first exactly as `Upstream` does (the uploaded voice), every later one, once there is an
# anchor, with two references: the voice's clip and transcript, and the anchor's audio as received.
# The anchor is a clean piece of the task synthesised from the uploaded voice alone, normally the
# first piece; every later piece copies its voice, so the pieces of one reply match each other. The
# anchor is never a piece that itself had a piece reference: chaining each piece to the one before
# it carried each copy's deviations into the next, and the voice drifted further from the clip
# with every piece of a long reply. The anchor goes without its words: with its text as transcript
# drama-3 often spoke that text again in place of the new piece, the same failure as reading out
# the clip's transcript. Its transcript is the bare speaker tag the prompt builder puts before
# untagged text (`<|speaker:0|>`), because the server refuses an empty one. A piece that failed,
# had no audio or passed the voice's over-long bound does not become the anchor, so a read-out is
# not copied forward. A session carrying the anchor that is refused or fails before audio drops
# the anchor: the piece then goes with the uploaded voice alone and, clean, becomes the new anchor. Without a bound or a clip no piece is carried.
#
# Paired tags: a tag still open at a piece end is closed ahead of the piece's final sentence end
# and opened again at the start of the next piece (see carry_tags). Directions in brackets are
# sent as written: the markup spec does not say how far one reaches.

TAG = re.compile(r"<(/?)(whisper|emphasis|soft|fast|slow|stress|forceful)>")
# Transcript of the anchor reference: the speaker tag alone, no words (see above). Id 0
# is the one drama3-omni's prompt builder gives every untagged reference transcript and the target
# text (`with_speaker_tag(..., 0)` in prompt.py), so the clip, this piece and the new piece are one
# speaker as long as the voice's transcript has no tag of its own.
CONTEXT_TRANSCRIPT = "<|speaker:0|>"
# How long a task may wait for client text, with nothing left to synthesise, before it fails.
# Without piece context the one upstream session enforces this: drama3-omni waits at most
# IDLE_TIMEOUT_S = 30.0 s (SGLang-Omni serve/speech_ws.py message_loop) for the next message
# when it is not generating and has none buffered, and ends the session before input.done, so
# the task fails; the clock runs from the later of the last message and the end of generation.
# With piece context no session stays open between pieces, so the gateway keeps the same limit
# the same way. It mirrors that server setting, which the gateway cannot read; change both together.
CLIENT_IDLE_S = 30.0


def carry_tags(piece, open_tags):
    """(text to send for `piece`, tags open after it). Tags left open by the pieces before reopen
    at its start; a closer of such a tag at the very start of the piece is removed with it. Tags
    open at its end close ahead of its final sentence end; an opener standing right before that
    end is moved to the next piece (on the last piece it is dropped: nothing follows it).
    Nothing else in the piece changes."""
    reopen = list(open_tags)
    body = piece
    while reopen:
        m = TAG.match(body)
        if not (m and m.group(1) and m.group(2) == reopen[-1]):
            break
        body = body[m.end():]
        reopen.pop()
    text = "".join(f"<{t}>" for t in reopen) + body
    stack = list(reopen)
    for m in TAG.finditer(body):
        if not m.group(1):
            stack.append(m.group(2))
        elif m.group(2) in stack:
            # The innermost open tag of that name closes; a closer with no opener stays as written.
            del stack[len(stack) - 1 - stack[::-1].index(m.group(2))]
    carried = list(stack)
    end = len(text)
    while end > 0 and text[end - 1] in UPSTREAM_SENTENCE_ENDS + ".":
        end -= 1
    while stack and text[:end].endswith(f"<{stack[-1]}>"):
        cut = len(stack.pop()) + 2
        text, end = text[:end - cut] + text[end:], end - cut
    return text[:end] + "".join(f"</{t}>" for t in reversed(stack)) + text[end:], carried


def wav_bytes(pcm, rate):
    """16-bit mono PCM as a WAV file."""
    return (struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + len(pcm), b"WAVE", b"fmt ", 16, 1, 1,
                        rate, rate * 2, 2, 16, b"data", len(pcm)) + pcm)


# Per voice: (the files' stat, (clip as base64, transcript) or None).
_CLIPS = {}


def voice_clip(voice):
    """(clip WAV as base64, transcript) of `voice` from the voices directory, or None: its pieces
    get no context. A change of state is logged once per voice."""
    if not isinstance(voice, str) or not VOICE_NAME.fullmatch(voice):
        return None
    clip = os.path.join(PIECE_BOUND_DIR, voice + ".wav")
    script = os.path.join(PIECE_BOUND_DIR, voice + ".txt")
    key = (_file_key(clip), _file_key(script))
    cached = _CLIPS.get(voice)
    if cached and cached[0] == key:
        return cached[1]
    try:
        with open(clip, "rb") as f:
            audio = base64.b64encode(f.read()).decode()
        with open(script, encoding="utf-8") as f:
            transcript = f.read().strip()
        value = (audio, transcript) if transcript else None
        why = "ok" if value else "empty transcript"
    except Exception as exc:  # unreadable, missing or not UTF-8: no context, once per change
        value, why = None, f"voice files unreadable: {type(exc).__name__}: {exc}"
    _CLIPS[voice] = (key, value)
    log("piece context voice" if value else "piece context voice off", voice=voice, reason=why)
    return value


class ContextUpstream(Upstream):
    """Upstream with piece context: one upstream session per piece (see the section comment)."""

    def __init__(self, task):
        super().__init__(task)
        # Text sent (as text_in) not yet cut into pieces, and where it starts in text_in.
        self.buf = ""
        self.buf_start = 0
        # Complete pieces waiting for synthesis: (piece text, its end in text_in); None ends the task.
        self.queue = asyncio.Queue()
        self.open_tags = []
        self.clip = None
        # Pieces synthesised with the anchor as a reference.
        self.context_pieces = 0
        # Pieces dropped unheard: over the bound on every take (TTSGW_PIECE_HOLD_CHARS).
        self.dropped_pieces = 0
        # Finished sessions still closing.
        self.closing = set()
        # When client text last arrived (monotonic), and whether the client has finished.
        self.heard = None
        self.ended = False

    async def _next_piece(self):
        """The next queued piece, or None at the end. Called when everything before it is
        synthesised; as the one upstream session would, it fails the task when, from then or
        from the last client text, whichever is later, CLIENT_IDLE_S pass with no piece and no
        finish. A queued piece is taken at once, however late."""
        idle_from = time.monotonic()
        while True:
            if self.ended or not self.queue.empty():
                return await self.queue.get()
            left = max(self.heard, idle_from) + CLIENT_IDLE_S - time.monotonic()
            if left <= 0:
                raise RuntimeError(f"client idle timeout: no text for {CLIENT_IDLE_S:g} s")
            try:
                return await asyncio.wait_for(self.queue.get(), left)
            except asyncio.TimeoutError:
                pass

    async def text(self, text):
        self.heard = time.monotonic()
        await super().text(text)

    async def _session(self, anchor=None):
        """(a new upstream session, whether it carries the anchor): the uploaded voice, or
        with `anchor` (the anchor's WAV, base64) the clip and that audio as references. A refused
        reference session falls back to the uploaded voice."""
        ws = await connect(UPSTREAM_URL, max_size=None)
        try:
            return await self._configure(ws, anchor)
        except BaseException:
            await ws.close()
            raise

    async def _configure(self, ws, anchor):
        session = {"voice": self.task.voice or "default", "response_format": "pcm",
                   "stream_audio": True, "split_granularity": "sentence"}
        if anchor is not None:
            session = {"response_format": "pcm", "stream_audio": True, "split_granularity": "sentence",
                       "references": [
                           {"data": self.clip[0], "media_type": "audio/wav", "text": self.clip[1]},
                           {"data": anchor, "media_type": "audio/wav", "text": CONTEXT_TRANSCRIPT}]}
        try:
            await ws.send(json.dumps({"type": "session.config", "session": session}))
            reply = json.loads(await ws.recv())
        except ConnectionClosed as exc:
            if anchor is None:
                raise
            reply = {"type": "closed", "message": str(exc)}
        if reply.get("type") != "session.configured":
            await ws.close()
            if anchor is not None:
                log("piece context refused", task=self.task.id, piece=self.pieces,
                    error=str(reply.get("message") or reply.get("type")))
                ws, _ = await self._session(None)
                return ws, False
            raise RuntimeError(f"upstream refused session: {reply.get('message') or reply}")
        return ws, anchor is not None

    async def open(self):
        # The idle limit counts from task start, as the first upstream session's would.
        self.heard = time.monotonic()
        self.bound = piece_bound(self.task.voice)
        self.clip = voice_clip(self.task.voice)
        if not self.bound:
            # Without a bound a read-out cannot be told apart, so no piece is carried.
            log("piece context without references: no over-long bound", task=self.task.id,
                voice=self.task.voice)
        # The first piece's session opens now, as Upstream's does, so an unknown voice fails here.
        self.ws, _ = await self._session()

    async def _send_text(self, text, origin):
        # Bookkeeping as Upstream._send_text; the text is cut into pieces here instead of sent.
        text = soften_colons(text)
        self.text_in += text
        reach = self.covers[-1] if self.covers else 0
        for i in origin:
            reach = max(reach, self.base + i + 1)
            self.covers.append(reach)
        self.buf += text
        self._cut(final=False)

    def _cut(self, final):
        """Queues the complete pieces of buf, cut where the server cuts (stripped, empty ones
        skipped, as speech_ws.py pop_complete_segments and flush_buffer do)."""
        cuts = upstream_cuts(self.buf, final)
        if final:
            cuts.append(len(self.buf))
        start = 0
        for cut in cuts:
            raw = self.buf[start:cut]
            if raw.strip():
                end = self.buf_start + start + len(raw.rstrip())
                self.queue.put_nowait((raw.strip(), end))
            start = cut
        self.buf_start += start
        self.buf = self.buf[start:]

    async def end(self):
        self.ended = True
        await self._plan(final=True)
        self._cut(final=True)
        self.queue.put_nowait(None)

    async def _send_piece(self, ws, text):
        # One message stays within the server's text limit, as in Upstream._send_text.
        start, size = 0, 0
        for i, ch in enumerate(text):
            weight = len(json.dumps(ch)) - 2
            if size + weight > UPSTREAM_MESSAGE_TEXT_BYTES:
                await ws.send(json.dumps({"type": "input.text", "text": text[start:i]}))
                start, size = i, 0
            size += weight
        if start < len(text):
            await ws.send(json.dumps({"type": "input.text", "text": text[start:]}))
        await ws.send(json.dumps({"type": "input.done"}))

    def _close_later(self, ws):
        """Closes a finished session off the path to the next piece."""
        closing = asyncio.ensure_future(ws.close())
        self.closing.add(closing)
        closing.add_done_callback(self.closing.discard)

    async def _send_piece_or_reopen(self, text, first):
        """Sends a piece. The first piece's session opened at task start and may have passed the
        server's idle timeout (speech_ws.py IDLE_TIMEOUT_S) while the text arrived; then a fresh
        session with the same config takes the piece."""
        if first:
            # The server closes an idle session after sending its error; a closed one is replaced.
            if getattr(getattr(self.ws, "state", None), "name", "OPEN") == "OPEN":
                try:
                    await self._send_piece(self.ws, text)
                    return
                except ConnectionClosed:
                    pass
            await self.ws.close()
            self.ws, _ = await self._session()
        await self._send_piece(self.ws, text)

    async def pcm(self):
        # As Upstream.pcm, over one session per piece. mark: the last piece's (end_sample,
        # text_end), held until it is known whether another piece follows.
        in_rate, in_bytes, mark = None, 0, None
        cut = PIECE_CUT == "on"
        anchor = None  # the anchor's WAV, base64; None until a clean voice-only piece
        keep = self.clip is not None and bool(self.bound)  # whether any piece can be carried
        first = True
        while True:
            item = await self._next_piece()
            if item is None:
                break
            piece, end = item
            send, self.open_tags = carry_tags(piece, self.open_tags)
            carried = False
            if not first:
                if anchor is not None:
                    self.ws, carried = await self._session(anchor)
                    self.context_pieces += carried
                    if not carried:
                        anchor = None  # refused: this piece goes with the voice and may anchor anew
                else:
                    self.ws, _ = await self._session()
            await self._send_piece_or_reopen(send, first)
            # A piece is retried once, before any of its audio, with the uploaded voice alone: when
            # its session carried the anchor and failed (reference encode, prompt length,
            # no audio), or when it is the first piece and its session, opened at task start, was
            # closed by the server's idle timeout. Any other failure fails the task, as in Upstream.
            first_piece, first = first, False
            piece_pcm, piece_bytes, limit, chars, started, failed = bytearray(), 0, None, 0, False, False
            # A short piece is held until it ends (PIECE_HOLD_CHARS): its audio, as received, and
            # how many of its takes have passed the bound so far.
            hold = cut and bool(self.bound) and PIECE_HOLD_CHARS is not None and \
                speakable_chars(piece) <= PIECE_HOLD_CHARS
            held, read_outs, dropped = [], 0, False
            while True:
                error, over = None, False
                try:
                    async for message in self.ws:
                        if isinstance(message, bytes):
                            if self.resampler is None:
                                raise RuntimeError("upstream audio before audio.start")
                            piece_bytes += len(message)
                            if keep and anchor is None:
                                piece_pcm += message
                            if hold:
                                if limit is not None and piece_bytes > limit:
                                    over = True  # none of this take was played
                                    break
                                held.append(message)
                                continue
                            if cut and limit is not None and piece_bytes > limit:
                                message = message[:max(0, len(message) - (piece_bytes - limit))]
                                if not message:
                                    continue
                            in_bytes += len(message)
                            pcm = self._resample(message)
                            if pcm:
                                yield pcm
                            continue
                        ev = json.loads(message)
                        kind = ev.get("type")
                        if kind == "audio.start":
                            if mark and mark[1] is not None:
                                yield mark
                            mark = None
                            started = True
                            rate = int(ev.get("sample_rate") or 0)
                            if self.resampler is None:
                                if rate <= 0:
                                    raise RuntimeError("upstream audio.start without a sample rate")
                                in_rate = rate
                                self.resampler = soxr.ResampleStream(rate, self.task.rate, 1, dtype="int16")
                            elif rate and rate != in_rate:
                                raise RuntimeError(f"upstream sample rate changed from {in_rate} to {rate}")
                            self.pieces += 1
                            piece_bytes, limit = 0, None
                            if self.bound:
                                chars = speakable_chars(piece)
                                limit = bound_bytes(self.bound, chars, in_rate)
                                if limit is None:
                                    log("piece not bounded", task=self.task.id, piece=self.pieces - 1, chars=chars,
                                        reason="bound is not a finite number of bytes")
                        elif kind == "audio.done":
                            failed = failed or bool(ev.get("error"))
                            # A held piece ended within its bound: it goes out now, whole.
                            for data in held:
                                in_bytes += len(data)
                                pcm = self._resample(data)
                                if pcm:
                                    yield pcm
                            held = []
                            if limit is not None and piece_bytes > limit:
                                failed = True
                                log("piece cut" if cut else "piece over bound", task=self.task.id,
                                    piece=self.pieces - 1, chars=chars, bound_ms=round(bound_ms(self.bound, chars)),
                                    generated_ms=piece_bytes // 2 * 1000 // in_rate,
                                    **({"released_ms": limit // 2 * 1000 // in_rate} if cut else {}))
                            mark = ((in_bytes // 2 * self.task.rate // in_rate, self.covers[end - 1] if end else None)
                                    if in_bytes else None)
                        elif kind == "session.done":
                            break
                        elif kind == "error":
                            error = f"upstream error: {ev.get('message') or ev}"
                            break
                    else:
                        error = "upstream closed before session.done"
                except ConnectionClosed as exc:
                    # An abnormal close is the same failure as a normal one before session.done.
                    error = f"upstream closed before session.done: {exc}"
                if over:
                    # A held take passed the bound: drop it unheard. The piece goes once more as
                    # the same request (PIECE_HOLD_RETRIES more takes); then a read-out drops the piece.
                    self._close_later(self.ws)
                    self.pieces -= 1
                    read_outs += 1
                    log("piece held over bound", task=self.task.id, piece=self.pieces, chars=chars,
                        bound_ms=round(bound_ms(self.bound, chars)), take=read_outs, context=carried)
                    held, failed = [], True
                    if read_outs > PIECE_HOLD_RETRIES:
                        log("piece dropped: over bound on every take", task=self.task.id, piece=self.pieces,
                            chars=chars, takes=read_outs)
                        dropped = True
                        break
                    was = carried
                    self.ws, carried = await self._session(anchor if carried else None)
                    if was and not carried:
                        self.context_pieces -= 1
                        anchor = None  # refused: this piece goes with the voice and may anchor anew
                    await self._send_piece(self.ws, send)
                    piece_pcm, piece_bytes, limit, started, failed = bytearray(), 0, None, False, False
                    continue
                if error is None:
                    break
                idle = "idle timeout" in error or error.startswith("upstream closed")
                if started or not (carried or (first_piece and idle)):
                    raise RuntimeError(error)
                first_piece = False
                log("piece retried with the voice", task=self.task.id, piece=self.pieces,
                    context=carried, error=error[:200])
                if carried:
                    self.context_pieces -= 1
                    carried = False
                    anchor = None  # the retry goes with the voice and may anchor anew
                self._close_later(self.ws)
                self.ws, _ = await self._session()
                await self._send_piece(self.ws, send)
            if dropped:
                # Nothing of it was played and it never anchors; its session is already closing.
                # It gets no mark of its own: the previous piece's mark went out at this piece's
                # audio.start, and marks are cumulative, so the next piece's mark covers its text
                # too (reported as heard). Only a trailing dropped piece is left out of the marks.
                self.dropped_pieces += 1
                if carried:
                    self.context_pieces -= 1  # it carried the anchor, but no audio of it went out
                continue
            self._close_later(self.ws)
            # Every piece sent has words (the planner sends no word-free piece), so audio is enough.
            # Only while there is no anchor is a piece synthesised from the voice alone (see above).
            # Only with a bound is a read-out known and kept out of the anchor.
            if (anchor is None and keep and started and piece_pcm and not failed
                    and (limit is None or piece_bytes <= limit)):
                anchor = base64.b64encode(wav_bytes(bytes(piece_pcm), in_rate)).decode()
        # The last piece ends where the task's text does, word-free tail included.
        if mark:
            yield mark[0], self.task.chars
        if self.resampler is not None:
            tail = self._resample(b"", last=True)
            if tail:
                yield tail
        yield None


# Splits where a sentence end is followed by something else, so a run of ends (`……`, `！？`)
# stays with its sentence even when it arrives a character at a time, and after a "." that
# whitespace follows, so `2.5` and `main.py` stay whole.
VOICE_NAME = re.compile(r"[A-Za-z0-9_-]+")
SENTENCE_SPLIT = re.compile(f"(?<=[{SENTENCE_ENDS}])(?=[^{SENTENCE_ENDS}])" + r"|(?<=\.)(?=\s)")
# Audio8's own sampling defaults (model card, deployment guide, adapter). Sent explicitly: the
# server's generic speech API otherwise substitutes another model's (0.8 / 0.8 / 30).
AUDIO8_SAMPLING = {"temperature": 0.8, "top_p": 0.95, "top_k": 50}


class Audio8Upstream:
    """One task on Audio8's POST /v1/audio/speech: one streamed request per sentence.

    That server takes a request's whole text and streams its audio back as server-sent events of
    base64 PCM; it has no text streaming and no uploaded voices. Text is held and cut at sentence
    ends, and the sentences are requested one after another. The voice is its reference clip,
    pre-encoded to codec codes, with the clip's transcript.
    """

    def __init__(self, task):
        self.task = task
        self.reference = None
        self.sentences = asyncio.Queue()
        self.held = ""
        # Characters of the task's text before `held`.
        self.text_end = 0
        self.writer = None
        self.resampler = None

    async def open(self):
        # The voice names two files in VOICES_DIR: a plain name only, never a path.
        if not isinstance(self.task.voice, str) or not VOICE_NAME.fullmatch(self.task.voice):
            raise ValueError(f"voice {self.task.voice!r} is not a plain name ([A-Za-z0-9_-]+)")
        voice = os.path.join(VOICES_DIR, self.task.voice)
        with open(voice + ".codes.json") as f:
            codes = json.load(f)
        with open(voice + ".txt") as f:
            self.reference = {"text": f.read().strip(), "vq_codes": codes}

    def _add(self, sentence):
        self.text_end += len(sentence)
        # A piece with nothing to say (a closing quote after a sentence end) is no request.
        if has_words(sentence):
            self.sentences.put_nowait((sentence, self.text_end))

    async def text(self, text):
        *sentences, self.held = SENTENCE_SPLIT.split(self.held + text)
        for sentence in sentences:
            self._add(sentence)

    async def end(self):
        self._add(self.held)
        self.held = ""
        self.sentences.put_nowait(None)

    async def _speak(self, sentence):
        """Yields (sample rate, s16le PCM) per streamed event of one sentence's request."""
        body = json.dumps({"input": sentence, "response_format": "pcm", "stream": True,
                           **AUDIO8_SAMPLING, "references": [self.reference]}).encode()
        url = urllib.parse.urlsplit(UPSTREAM_URL)
        reader, self.writer = await asyncio.open_connection(url.hostname, url.port)
        try:
            self.writer.write(
                f"POST {url.path} HTTP/1.1\r\nHost: {url.netloc}\r\n"
                f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n"
                "Connection: close\r\n\r\n".encode() + body)
            status = (await reader.readline()).split(b" ", 2)
            while (await reader.readline()) not in (b"\r\n", b""):
                pass
            if status[1:2] != [b"200"]:
                raise RuntimeError(f"upstream answered {b' '.join(status[1:]).decode().strip()}")
            # A streamed body is chunked; its events are `data: <json>` lines, a blank line after
            # each, the last `data: [DONE]`.
            buf = b""
            while True:
                line = await reader.readline()
                if not line:
                    raise RuntimeError("upstream closed mid-sentence")
                try:
                    size = int(line, 16)
                except ValueError:
                    raise RuntimeError("upstream sent a malformed chunk size") from None
                buf += (await reader.readexactly(size + 2))[:size]
                *events, buf = buf.split(b"\n\n")
                for event in events:
                    data = event.removeprefix(b"data: ")
                    if data == b"[DONE]":
                        return
                    payload = json.loads(data)
                    if "audio" not in payload:
                        raise RuntimeError("upstream event without an audio field")
                    audio = payload["audio"]
                    if audio:
                        yield int(audio["sample_rate"]), base64.b64decode(audio["data"])
        finally:
            self.writer.close()

    def _resample(self, data, last=False):
        pcm = numpy.frombuffer(data, dtype=numpy.int16)
        return self.resampler.resample_chunk(pcm, last=last).tobytes()

    async def pcm(self):
        # Upstream samples received, at the upstream rate, and the newest sentence's mark, held
        # until it is known whether another sentence follows.
        in_rate, in_samples, mark = None, 0, None
        while (item := await self.sentences.get()) is not None:
            # Another sentence follows, so the one held keeps its own end.
            if mark:
                yield mark
            sentence, text_end = item
            async for rate, data in self._speak(sentence):
                if self.resampler is None:
                    in_rate = rate
                    self.resampler = soxr.ResampleStream(rate, self.task.rate, 1, dtype="int16")
                in_samples += len(data) // 2
                pcm = self._resample(data)
                if pcm:
                    yield pcm
            # A sentence before any audio gets no mark.
            mark = (in_samples * self.task.rate // in_rate, text_end) if in_samples else None
        # The last sentence ends where the task's text does, word-free tail included.
        if mark:
            yield mark[0], self.task.chars
        if self.resampler is not None:
            tail = self._resample(b"", last=True)
            if tail:
                yield tail
        yield None

    async def close(self):
        # Closing the connection drops the request in flight.
        if self.writer:
            self.writer.close()


async def handle(client):
    task = None
    try:
        async for raw in client:
            if isinstance(raw, bytes):
                continue
            msg = json.loads(raw)
            header, payload = msg.get("header", {}), msg.get("payload", {})
            action, task_id = header.get("action"), header.get("task_id")
            try:
                if action == "run-task":
                    params = payload.get("parameters", {})
                    if params.get("format") != "opus":
                        raise ValueError(f"format {params.get('format')!r}: only opus is served")
                    if params.get("instruction") and not STATE["warned_instruction"]:
                        STATE["warned_instruction"] = True
                        log("instruction ignored: the upstream has no instruction field")
                    task = Task(client, task_id, payload.get("model"), params)
                    STATE["tasks"] += 1
                    await task.start()
                elif action == "continue-task" and task and task.id == task_id:
                    await task.text((payload.get("input") or {}).get("text", ""))
                elif action == "finish-task" and task and task.id == task_id:
                    await task.finish()
                    log("task done", task=task.id, model=task.model, voice=task.voice,
                        first_audio_ms=round((task.first_audio - task.started_at) * 1000)
                        if task.first_audio else None,
                        # Negative when audio began before the last text arrived.
                        first_audio_after_finish_ms=round((task.first_audio - task.finished_at) * 1000)
                        if task.first_audio else None, audio_ms=task.audio_ms, chars=task.chars,
                        pieces=getattr(task.upstream, "pieces", None),
                        **({"context_pieces": task.upstream.context_pieces}
                           if isinstance(task.upstream, ContextUpstream) else {}))
                    STATE["tasks"] -= 1
                    task = None
            except Exception as exc:
                reported = task is not None and task.failed is not None
                if task:
                    await task.cancel()
                    STATE["tasks"] -= 1
                    task = None
                # A failure the pump already reported is not reported twice.
                if not reported:
                    log("task failed", task=task_id, action=action, error=str(exc))
                    await client.send(json.dumps({"header": {
                        "task_id": task_id, "event": "task-failed", "error_code": "Gateway",
                        "error_message": str(exc)}, "payload": {}}))
    except ConnectionClosed:
        pass
    finally:
        # The client closing mid-task is an interruption: drop the upstream with it.
        if task:
            await task.cancel()
            STATE["tasks"] -= 1


def health(connection, request):
    if request.path == "/healthz":
        body = {"status": "ok", "upstream": UPSTREAM_URL, "tasks": STATE["tasks"]}
        return connection.respond(HTTPStatus.OK, json.dumps(body) + "\n")
    if request.path != "/api-ws/v1/inference":
        return connection.respond(HTTPStatus.NOT_FOUND, "not found\n")
    return None


async def main():
    async with serve(handle, BIND, PORT, process_request=health, max_size=None):
        log("listening", bind=BIND, port=PORT, upstream=UPSTREAM_URL, piece_cut=PIECE_CUT,
            **({"piece_context": PIECE_CONTEXT} if PIECE_CONTEXT != "off" else {}),
            **({"piece_hold": PIECE_HOLD, "piece_hold_chars": PIECE_HOLD_CHARS,
                "piece_hold_retries": PIECE_HOLD_RETRIES} if PIECE_HOLD_CHARS is not None else {}))
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
