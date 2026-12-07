#!/usr/bin/env python3
# Copyright 2026 openduo
# SPDX-License-Identifier: FSL-1.1-Apache-2.0

"""Tests of the gateway's text path: `python3 -m unittest test_server` in this directory.

server.py imports numpy, soxr, websockets and libopus when it loads. The tests drive Upstream,
Audio8Upstream and Task.text against a fake upstream socket and touch none of them, so all four
are stubbed during the import and the tests run without the gateway's venv.
"""
import asyncio
import importlib.util
import json
import os
import random
import re
import sys
import types
import unittest
from unittest import mock


def load_server():
    """Imports server.py with its audio and network libraries replaced by stubs."""

    class Samples:
        def __init__(self, data):
            self.data = data

        def tobytes(self):
            return self.data

    class ResampleStream:
        """Hands PCM through: the fake upstream speaks at the task's rate."""

        def __init__(self, in_rate, out_rate, channels, dtype=None):
            assert in_rate == out_rate

        def resample_chunk(self, samples, last=False):
            return samples

    def module(name, **attrs):
        mod = types.ModuleType(name)
        vars(mod).update(attrs)
        return mod

    stubs = {
        "numpy": module("numpy", int16="int16", frombuffer=lambda data, dtype=None: Samples(data)),
        "soxr": module("soxr", ResampleStream=ResampleStream),
        "websockets": module("websockets"),
        "websockets.asyncio": module("websockets.asyncio"),
        "websockets.asyncio.client": module("websockets.asyncio.client", connect=None),
        "websockets.asyncio.server": module("websockets.asyncio.server", serve=None),
        # Its own class, as in websockets: an `except ConnectionClosed` must not catch other errors.
        "websockets.exceptions": module("websockets.exceptions",
                                        ConnectionClosed=type("ConnectionClosed", (Exception,), {})),
    }
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "server.py")
    spec = importlib.util.spec_from_file_location("tts_gateway_server", path)
    server = importlib.util.module_from_spec(spec)
    saved = {name: sys.modules[name] for name in stubs if name in sys.modules}
    sys.modules.update(stubs)
    try:
        # libopus is loaded at import: a mock stands in for the library.
        with mock.patch("ctypes.util.find_library", return_value="opus"), \
                mock.patch("ctypes.CDLL"):
            spec.loader.exec_module(server)
    finally:
        for name in stubs:
            sys.modules.pop(name, None)
        sys.modules.update(saved)
    return server


server = load_server()

RATE = 16000


def omni_pieces(text):
    """The pieces drama3-omni makes of a session's text (serve/speech_ws.py
    pop_complete_segments with services/drama3 patch 0001, then the flush at input.done): a cut
    after every one of `!?。！？` and after a "." that whitespace follows, each piece stripped, the
    empty ones skipped."""
    pieces, start = [], 0
    for i, ch in enumerate(text):
        if ch in "!?。！？" or (ch == "." and text[i + 1:i + 2].isspace()):
            pieces.append(text[start:i + 1].strip())
            start = i + 1
    pieces.append(text[start:].strip())
    return [p for p in pieces if p]


class FakeUpstreamSocket:
    """Stands in for the drama-3 stream socket.

    It records the client's messages. Once `input.done` is in, it answers as the real server
    does: each sentence of the text it received (stripped of surrounding whitespace) is an
    `audio.start` with that text, binary PCM and an `audio.done`; then `session.done`. A sentence
    i has 100 * (i + 1) samples, so every sentence ends at a different sample.
    """

    def __init__(self):
        self.sent = []

    async def send(self, raw):
        self.sent.append(json.loads(raw))

    async def recv(self):
        return json.dumps({"type": "session.configured"})

    async def close(self):
        pass

    def received_text(self):
        return "".join(m["text"] for m in self.sent if m["type"] == "input.text")

    def __aiter__(self):
        return self._events()

    async def _events(self):
        assert self.sent and self.sent[-1]["type"] == "input.done"
        for i, sentence in enumerate(omni_pieces(self.received_text())):
            yield json.dumps({"type": "audio.start", "sentence_text": sentence,
                              "sample_rate": RATE})
            yield b"\0\0" * 100 * (i + 1)
            yield json.dumps({"type": "audio.done"})
        yield json.dumps({"type": "session.done"})


def chunked(text, size):
    """`text` in pieces of `size` characters, as the cerebellum streams it; one piece if None."""
    size = size or len(text)
    return [text[i:i + size] for i in range(0, len(text), size)]


class UpstreamTestCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        async def connect(url, **kwargs):
            return self.ws

        patch = mock.patch.object(server, "connect", connect)
        patch.start()
        self.addCleanup(patch.stop)

    async def open(self):
        """A task whose drama-3 upstream is opened on a fresh fake socket."""
        self.ws = FakeUpstreamSocket()
        self.task = server.Task(None, "task-1", None, {"sample_rate": RATE})
        self.task.upstream = server.Upstream(self.task)
        await self.task.upstream.open()
        return self.task

    async def speak(self, pieces):
        """Sends `pieces` as continue-task texts and ends the task; returns the texts that
        reached the upstream, in order."""
        task = await self.open()
        for piece in pieces:
            await task.text(piece)
        await task.upstream.end()
        assert self.ws.sent[-1] == {"type": "input.done"}
        return [m["text"] for m in self.ws.sent if m["type"] == "input.text"]

    async def marks(self, pieces):
        """The sentence marks the task's text gets: (end_sample, text_end) per sentence."""
        await self.speak(pieces)
        return [item async for item in self.task.upstream.pcm() if isinstance(item, tuple)]


class ColonRewriteTest(UpstreamTestCase):
    async def test_full_width_label_becomes_a_full_width_comma(self):
        self.assertEqual(await self.speak(["标题：内容。"]), ["标题，内容。"])

    async def test_ascii_label_becomes_an_ascii_comma(self):
        self.assertEqual(await self.speak(["Note: the door is closed!"]),
                         ["Note, the door is closed!"])

    async def test_colon_between_digits_stays(self):
        for text in ("会议在10:30开始。", "比分是1:1！", "10:30:15 开始。", "3：2 获胜！"):
            with self.subTest(text=text):
                self.assertEqual(await self.speak([text]), [text])

    async def test_full_width_digits_count_as_digits(self):
        for text in ("会议在１０：３０开始。", "会议在１０:３０开始。", "会议在10：３０开始。"):
            with self.subTest(text=text):
                self.assertEqual(await self.speak([text]), [text])

    async def test_digit_on_one_side_only_is_rewritten(self):
        for text, want in (("第1：内容。", "第1，内容。"),
                           ("内容：2号。", "内容，2号。"),
                           ("A1: go!", "A1, go!"),
                           ("a: 1!", "a, 1!"),
                           ("1::2。", "1,,2。")):
            with self.subTest(text=text):
                self.assertEqual(await self.speak([text]), [want])

    async def test_colon_in_a_direction_is_rewritten(self):
        # Accepted on purpose: a direction's colon means the same as a comma, and one rule
        # without a markup exception is simpler.
        self.assertEqual(await self.speak(["[轻声：慢慢说]好的。"]), ["[轻声，慢慢说]好的。"])

    async def test_a_colon_ending_a_text_is_decided_by_the_next_text(self):
        for pieces, want in ((["会议在10:", "30开始。"], "会议在10:30开始。"),
                             (["会议在10", ":", "30开始。"], "会议在10:30开始。"),
                             (["会议在１０：", "３０开始。"], "会议在１０：３０开始。"),
                             (["提示:", "请稍等。"], "提示,请稍等。"),
                             (["第1:", "内容。"], "第1,内容。"),
                             (["内容", "：", "2号。"], "内容，2号。"),
                             (["a:", ":", "b!"], "a,,b!")):
            with self.subTest(pieces=pieces):
                self.assertEqual(await self.speak(pieces), [want])

    async def test_text_after_the_last_sentence_end_goes_out_with_the_end(self):
        task = await self.open()
        await task.text("会议在10:")
        await task.text("30开始。再")
        await task.text("见：")
        self.assertEqual([m["text"] for m in self.ws.sent if m["type"] == "input.text"],
                         ["会议在10:30开始。"])
        await task.upstream.end()
        self.assertEqual([m["text"] for m in self.ws.sent if m["type"] == "input.text"],
                         ["会议在10:30开始。", "再见，"])

    async def test_a_colon_starting_a_piece_has_the_sentence_end_before_it(self):
        # The piece before it was sent already, and ended at a sentence end or whitespace.
        for pieces, want in ((["好的。", ":3好。"], ["好的。", ",3好。"]),
                             (["好的！", "：3好。"], ["好的！", "，3好。"]),
                             (["好的。\n", ":3好。"], ["好的。\n", ",3好。"]),
                             (["好的。", ":", "3好。"], ["好的。", ",3好。"]),
                             (["好的。", "：好。"], ["好的。", "，好。"])):
            with self.subTest(pieces=pieces):
                self.assertEqual(await self.speak(pieces), want)

    async def test_final_colon_is_rewritten_at_the_end(self):
        for pieces, want in ((["请稍等："], ["请稍等，"]),
                             (["Wait:"], ["Wait,"]),
                             (["好的。", "稍等："], ["好的。", "稍等，"]),
                             (["时间是10:"], ["时间是10,"]),
                             (["10", ":"], ["10,"])):
            with self.subTest(pieces=pieces):
                self.assertEqual(await self.speak(pieces), want)

    async def test_the_same_text_comes_out_however_it_is_cut(self):
        # (text, what the upstream must receive). The fixtures all have words after their
        # last sentence end, so nothing is dropped at the end.
        cases = (
            ("标题：内容。", "标题，内容。"),
            ("会议在10:30开始！", "会议在10:30开始！"),
            ("第1：内容。2:3 比分：5:2！", "第1，内容。2:3 比分，5:2！"),
            ("Note: 3:2 [soft: yes]!", "Note, 3:2 [soft, yes]!"),
            ("好：：好", "好，，好"),
            (":10", ",10"),
            ("请稍等：", "请稍等，"),
            ("好的。稍等：", "好的。稍等，"),
        )
        for text, want in cases:
            for size in (1, 2, 3, 5, None):
                with self.subTest(text=text, size=size):
                    sent = await self.speak(chunked(text, size))
                    self.assertEqual("".join(sent), want)
                    self.assertEqual(self.task.upstream.text_in, want)

    async def test_emoji_before_a_colon_is_its_left_neighbour(self):
        # The pair is split over two texts; the colon after it has a non-digit on its left.
        self.assertEqual(await self.speak(["\ud83d", "\ude00：好。"]), ["😀，好。"])


class MarkTest(UpstreamTestCase):
    async def test_marks_and_text_end_are_the_same_with_and_without_colons(self):
        with_colons = "标题：内容。第二句：更多！会议在10:30。Note: ok!"
        with_commas = "标题，内容。第二句，更多！会议在10:30。Note, ok!"
        # Every sentence finds its place in the text; the last mark ends where all the text does.
        want = [(100, 6), (300, 13), (600, 22), (1000, len(with_colons))]
        self.assertEqual(len(with_colons), len(with_commas))
        for size in (1, 2, 3, None):
            with self.subTest(size=size):
                self.assertEqual(await self.marks(chunked(with_colons, size)), want)
                self.assertEqual(self.ws.received_text(), with_commas)
                self.assertEqual(await self.marks(chunked(with_commas, size)), want)

    async def test_a_colon_free_text_has_the_marks_it_had(self):
        text = "你好，世界。再见！还有一句"
        self.assertEqual(await self.marks(chunked(text, 2)),
                         [(100, 6), (300, 9), (600, len(text))])

    async def test_text_end_counts_a_final_colon(self):
        self.assertEqual(await self.marks(["好的。", "稍等："]), [(100, 3), (300, 6)])

    async def test_the_last_mark_covers_a_word_free_tail_that_is_not_sent(self):
        self.assertEqual(await self.speak(["好的。", "」"]), ["好的。"])
        self.assertEqual(await self.marks(["好的。", "」"]), [(100, 4)])
        self.assertEqual(await self.marks(["好：", "的。", "」"]), [(100, 5)])


class UnchangedBehaviourTest(UpstreamTestCase):
    async def test_colon_free_text_is_sent_as_it_was(self):
        self.assertEqual(await self.speak(["你好，", "世界。再", "见！还", "有", "一句"]),
                         ["你好，世界。", "再见！", "还有一句"])
        # A direction alone after a piece already sent is not sent (drama-3 reads it out).
        self.assertEqual(await self.speak(["[笑]好的。", "[笑]"]), ["[笑]好的。"])
        self.assertEqual(await self.speak(["a,b.c ", "d。"]), ["a,b.c d。"])

    async def test_messages_are_the_session_config_the_texts_and_done(self):
        await self.speak(["好。"])
        self.assertEqual([m["type"] for m in self.ws.sent],
                         ["session.config", "input.text", "input.done"])

    async def test_a_word_free_last_piece_is_dropped(self):
        self.assertEqual(await self.speak(["你好。", "」\n"]), ["你好。"])
        self.assertEqual(await self.speak(["好的。", "</soft>"]), ["好的。"])
        self.assertEqual(await self.speak(["好的。\n", "”"]), ["好的。\n"])

    async def test_a_word_free_piece_between_sentences_is_not_dropped(self):
        self.assertEqual(await self.speak(["好的。", "」\n", "再见。"]), ["好的。", "」\n再见。"])

    async def test_a_split_surrogate_pair_is_joined_and_counted_once(self):
        sent = await self.speak(["\ud83d", "\ude00好。"])
        self.assertEqual(sent, ["😀好。"])
        self.assertEqual(self.task.chars, 3)

    async def test_a_lone_surrogate_becomes_one_replacement_character(self):
        sent = await self.speak(["\ude00好。"])
        self.assertEqual(sent, ["\ufffd好。"])
        self.assertEqual(self.task.chars, 3)


class Audio8UpstreamTest(unittest.IsolatedAsyncioTestCase):
    async def test_colons_are_left_alone(self):
        task = server.Task(None, "task-1", None, {"sample_rate": RATE})
        upstream = server.Audio8Upstream(task)
        for piece in ("标题：内", "容。Note:", " 10:30 ok！", "末尾："):
            await upstream.text(piece)
        await upstream.end()
        queued = []
        while (item := upstream.sentences.get_nowait()) is not None:
            queued.append(item)
        self.assertEqual(queued, [("标题：内容。", 6), ("Note: 10:30 ok！", 21), ("末尾：", 24)])


class SoftenColonsTest(unittest.TestCase):
    def test_length_never_changes(self):
        for text in ("", "：", ":", "a：b:c", "1:2", "１：２", "：：:", "[x：y]"):
            with self.subTest(text=text):
                self.assertEqual(len(server.soften_colons(text)), len(text))

    def test_digits_decide_both_colons(self):
        self.assertEqual(server.soften_colons("1:2 1：2 a:2 1:a a:a"), "1:2 1：2 a,2 1,a a,a")
        self.assertEqual(server.soften_colons("1：2 1:2 a：2 1：a a：a"), "1：2 1:2 a，2 1，a a，a")


def all_chunkings(text):
    """`text` cut every way the tests stream it: one piece, then fixed sizes 1, 2, 3 and 5."""
    return [chunked(text, size) for size in (None, 1, 2, 3, 5)]


def plan_stream(chunks):
    """What reaches drama-3 when `chunks` arrive one after another and the task then ends: the
    text sent after each chunk, and at the end."""
    held, continued, sent = "", False, []
    for chunk in chunks:
        send, _, settled, continued = server.plan_text(held + chunk, False, continued)
        held = (held + chunk)[settled:]
        sent.append(send)
    send, _, settled, _ = server.plan_text(held, True, continued)
    assert settled == len(held)
    return sent + [send]


# ── an independent model of what drama-3 gets, for the property tests ──

def oracle_covered(text):
    """Characters inside a paired tag, a direction or a parenthetical, found the slow way: in
    each family in turn (directions, then `(..)`/`（..）`, then `【..】`), an opener and the next
    closer of its family with no other of its family's brackets between them are covered, with
    everything between, until no such pair is left. Covered characters take no further part."""
    covered = [False] * len(text)
    for m in re.finditer(r"</?(?:whisper|emphasis|soft|fast|slow|stress|forceful)>", text):
        for i in range(m.start(), m.end()):
            covered[i] = True
    for opens, closes in (("[", "]"), ("(（", ")）"), ("【", "】")):
        while True:
            seen = [i for i, ch in enumerate(text) if not covered[i] and (ch in opens or ch in closes)]
            pair = next(((j, i) for j, i in zip(seen, seen[1:])
                         if text[j] in opens and text[i] in closes), None)
            if pair is None:
                break
            for k in range(pair[0], pair[1] + 1):
                covered[k] = True
    return covered


def oracle_speaks(piece):
    covered = oracle_covered(piece)
    return any(ch.isalnum() and not covered[i] for i, ch in enumerate(piece))


def oracle_words(text):
    """The spoken letters and digits of `text`, piece by piece as drama-3 cuts it."""
    return "".join(ch for piece in omni_pieces(text) for i, ch in enumerate(piece)
                   if ch.isalnum() and not oracle_covered(piece)[i])


class OracleTest(unittest.TestCase):
    def test_oracle_and_scan_agree(self):
        rng = random.Random(5)
        alphabet = list("好a1 [](（)）【】<>/。.!") + ["<soft>", "</slow>", "[笑]", "(停顿)"]
        for _ in range(3000):
            text = "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 12)))
            covered, _ = server.scan(text)
            self.assertEqual([bool(c) for c in covered], oracle_covered(text), text)


class HasSpeechTest(unittest.TestCase):
    def test_words_of_any_script_and_digits_count(self):
        for text in ("好", "a", "Ж", "3", "٣", "好的。", "<soft>好</soft>", "（开玩笑的。"):
            with self.subTest(text=text):
                self.assertTrue(server.has_speech(text))

    def test_directions_tags_and_parentheticals_do_not(self):
        for text in ("[笑]", "[laughs]。", "</soft>", "<slow></slow>", "(nothing)", "(silence)",
                     "（沉默）", "【旁白】", "(沉默）", "[笑](nothing)。", "[a[b]c]", "」", "”",
                     "！", "😀。", "", "  \n", "（开玩笑的[笑]）。"):
            with self.subTest(text=text):
                self.assertFalse(server.has_speech(text))

    def test_an_open_span_hides_what_follows_only_while_more_may_come(self):
        for text in ("[笑", "(noth", "（沉", "【旁", "</so", "<", "[笑]。<sl"):
            with self.subTest(text=text):
                self.assertFalse(server.has_speech(text, closed=False))
        self.assertTrue(server.has_speech("[笑", closed=True))
        self.assertTrue(server.has_speech("好[笑", closed=False))


class PlanTextTest(unittest.TestCase):
    """plan_text on whole texts: what drama-3 receives, before colons are rewritten."""

    def plan(self, text):
        return "".join(plan_stream([text]))

    def test_every_form(self):
        cases = (
            # A direction after the final sentence end moves before it.
            ("好的。[笑]", "好的[笑]。"),
            ("好的！[叹气]", "好的[叹气]！"),
            ("Okay. [laughs]", "Okay[laughs]."),
            ("好的。[笑][叹气]", "好的[笑][叹气]。"),
            ("好的。[笑]。", "好的[笑]。"),
            ("好的。[笑]。[叹气]", "好的[笑][叹气]。"),
            ("好的。\n[笑]", "好的[笑]。"),
            ("<soft>好的。</soft>", "<soft>好的</soft>。"),
            # Only directions and tags move; the rest of a word-free piece is dropped.
            ("他说：“好的。”", "他说：“好的。"),
            ("好的？...(停顿) [笑]", "好的[笑]？"),
            ("（开玩笑的。[笑]）", "（开玩笑的[笑]。"),
            ("好的。」[笑]", "好的[笑]。"),
            # A word-free piece before words joins them.
            ("[笑]。好的。", "[笑]好的。"),
            ("[笑]！[叹气]。好的。", "[笑][叹气]好的。"),
            ("好的。[笑]。再见。", "好的。[笑]再见。"),
            ("...(停顿) ……。好的。", "好的。"),
            ("[笑]...(小声)。 (停顿) ~。好的。", "[笑]好的。"),
            # Safe forms are left as written.
            ("[笑]好的。", "[笑]好的。"),
            ("好的[笑]，没问题。", "好的[笑]，没问题。"),
            ("好的。[笑]再见。", "好的。[笑]再见。"),
            ("等我<slow>想一想</slow>。", "等我<slow>想一想</slow>。"),
            ("哈哈。", "哈哈。"),
            ("我（笑着）说好的。", "我（笑着）说好的。"),
            ("苹果（n.）", "苹果（n.）"),
            # A word-free parenthetical is never sent.
            ("(nothing)", ""),
            ("（沉默）", ""),
            ("【旁白】", ""),
            ("好的。(laughs)", "好的。"),
            ("（沉默）。好的。", "好的。"),
            ("好的。[笑](nothing)", "好的[笑]。"),
            ("（好的，我知道了）。", ""),
            # Nothing to say at all.
            ("[笑]", ""),
            ("[笑]。", ""),
            ("</soft>", ""),
            ("😀。", ""),
            ("」\n", ""),
            # Runs of sentence ends.
            ("真的吗？！", "真的吗？"),
            ("好吗？！再见。", "好吗？再见。"),
            ("What?!", "What?"),
            # Normal text is untouched.
            ("温度是2.5度。", "温度是2.5度。"),
            ("打开 main.py 看看。Okay. Bye.", "打开 main.py 看看。Okay. Bye."),
            ("你好，世界。再见！还有一句", "你好，世界。再见！还有一句"),
            ("第一项\n第二项\n第三项", "第一项\n第二项\n第三项"),
        )
        for text, want in cases:
            with self.subTest(text=text):
                got = self.plan(text)
                self.assertEqual(got, want)
                for piece in omni_pieces(got):
                    self.assertTrue(oracle_speaks(piece), piece)


class PlanStreamTest(unittest.TestCase):
    NORMAL = ("你好，世界。再见！还有一句", "好的。", "真的？好！", "打开 main.py 看看。Okay. Bye.",
              "温度是2.5度。明天18.5度。", "他说，好的。然后走了。", "一；二；三。四…五\n六。")

    def test_normal_text_goes_as_soon_as_its_piece_is_complete(self):
        for text in self.NORMAL:
            for chunks in all_chunkings(text):
                with self.subTest(chunks=chunks):
                    held, continued, sent, received = "", False, "", ""
                    for chunk in chunks:
                        received += chunk
                        send, _, settled, continued = server.plan_text(held + chunk, False, continued)
                        held = (held + chunk)[settled:]
                        sent += send
                        pieces, _ = server.upstream_pieces(received)
                        self.assertGreaterEqual(len(sent), len("".join(pieces)))
                    send, _, _, _ = server.plan_text(held, True, continued)
                    self.assertEqual(sent + send, text)

    def test_text_short_of_a_piece_end_goes_at_feed_points(self):
        # A list with no sentence end goes line by line, as the gateway always fed it.
        self.assertEqual(plan_stream(["第一项\n", "第二项\n", "第三项"]),
                         ["第一项\n", "第二项\n", "", "第三项"])
        self.assertEqual(plan_stream(["一；二；", "三"]), ["一；二；", "", "三"])
        # Not before a word that nothing later can hide.
        self.assertEqual(plan_stream(["（我想想；", "其实可以）好的。"]), ["", "（我想想；其实可以）好的。", ""])
        self.assertEqual(plan_stream(["[笑]；", "好的。"]), ["", "[笑]；好的。", ""])

    def test_a_direction_that_gets_words_later_is_kept(self):
        for text in ("好的。[笑]再见。", "好的。[笑]。再见。", "[笑]。好的。", "好的。[笑]！[叹气]再见。",
                     "好的。<soft>再见。</soft>好。"):
            for chunks in all_chunkings(text):
                with self.subTest(chunks=chunks):
                    self.assertEqual(oracle_words("".join(plan_stream(chunks))), oracle_words(text))
                    self.assertIn("[笑]" if "[笑]" in text else "<soft>", "".join(plan_stream(chunks)))

    def test_a_direction_at_the_end_moves_when_its_piece_still_waits(self):
        for chunks in (["好的。[笑]"], ["好的。[", "笑]"], ["好的。[笑", "]"], ["好", "的。[", "笑", "]"],
                       ["好的。」[", "笑]"], ["<soft>好的。</", "soft>"]):
            with self.subTest(chunks=chunks):
                self.assertIn("".join(plan_stream(chunks)), ("好的[笑]。", "<soft>好的</soft>。"))

    def test_a_direction_at_the_end_after_its_piece_went_out_is_dropped(self):
        for chunks in (["好的。", "[笑]"], ["好的。", "[笑]", "。"], ["好的。", "</soft>"],
                       ["好的。", "（沉默）"]):
            with self.subTest(chunks=chunks):
                self.assertEqual(plan_stream(chunks)[0], "好的。")
                self.assertEqual("".join(plan_stream(chunks)), "好的。")

    def test_only_a_direction_or_tag_holds_a_complete_piece(self):
        # What holds: a direction or tag that arrived, or one that may still be arriving.
        for chunks, first in ((["好的。」"], "好的。"), (["好的。（沉"], "好的。"), (["好的。！"], "好的。"),
                              (["好的。\n"], "好的。\n"), (["好的。😀"], "好的。"),
                              (["好的。[笑"], ""), (["好的。<"], ""), (["好的。」[笑]"], ""),
                              (["好的。</so"], ""), (["好的。[笑]再"], "好的。"),
                              (["你好。好的。[笑]"], "你好。"), (["好的。[1]"], "")):
            with self.subTest(chunks=chunks):
                self.assertEqual(plan_stream(chunks)[0], first)


class PartialTagTest(unittest.TestCase):
    def test_a_partial_tag_is_only_one_at_the_very_end(self):
        self.assertTrue(server._open_direction("好的。<"))
        self.assertTrue(server._open_direction("好的。</so"))
        # `<` and then a newline: no tag is arriving, so the piece does not wait.
        self.assertFalse(server._open_direction("好的。<\n"))
        self.assertFalse(server._open_direction("好的。</so\n"))
        # The piece before it goes as soon as the newline arrives.
        self.assertEqual(plan_stream(["好的。<"])[0], "")
        self.assertTrue(plan_stream(["好的。<\n"])[0].startswith("好的。"))
        self.assertTrue(plan_stream(["好的。<", "\n"])[1].startswith("好的。"))


WORDS = ["好的", "今天", "嗯", "ok", "Hello", "main.py", "2.5", "10:30", "Ж", "한국", "e.g", "x"]
ENDS = ["。", "！", "？", "!", "?", ".", ". ", ".\n", "。。。", "？！", "...", "…", "；", "\n"]
OTHER = ["，", "」", "”", "：", ":", "-", " ", "\n", "　", "😀", "♪"]
BRACKET_CHARS = ["[", "]", "(", ")", "（", "）", "【", "】", "<", ">", "</", "<so"]
SPANS = ["[笑]", "[laughs]", "(nothing)", "（沉默）", "【旁白】", "(停顿)", "[ ]", "[1]", "<soft>",
         "</soft>", "<slow>", "</slow>", "[e.g. x]", "[[笑]]", "((好))"]


def random_text(rng):
    pools = [WORDS] * 5 + [ENDS] * 5 + [OTHER] * 2 + [BRACKET_CHARS] * 3 + [SPANS] * 4
    return "".join(rng.choice(rng.choice(pools)) for _ in range(rng.randint(0, rng.choice([4, 10, 25]))))


def random_chunks(rng, text):
    mode = rng.randint(0, 2)
    if mode == 0 or not text:
        return [text]
    if mode == 1:
        return list(text)
    cuts = sorted(set(rng.randint(0, len(text)) for _ in range(rng.randint(1, 6))))
    return [c for c in (text[a:b] for a, b in zip([0] + cuts, cuts + [len(text)])) if c]


class GuardPropertyTest(unittest.TestCase):
    """Random texts (unbalanced and nested brackets included), cut every random way: what
    drama-3 gets is checked with the oracle above, not with the code under test."""

    def test_invariants(self):
        rng = random.Random(11)
        for _ in range(4000):
            text = random_text(rng)
            chunks = random_chunks(rng, text)
            sent = "".join(plan_stream(chunks))
            with self.subTest(text=text, chunks=chunks):
                for piece in omni_pieces(sent):
                    self.assertTrue(oracle_speaks(piece), piece)
                self.assertEqual(oracle_words(sent), oracle_words(text))


class LinearTimeTest(unittest.TestCase):
    """Work per call grows with the text, not with its square: lines run in plan_text and the
    functions it calls, counted for a text and for one four times as long."""

    def lines(self, text, final):
        count = [0]

        def tracer(frame, event, arg):
            if event == "line" and frame.f_globals is vars(server):
                count[0] += 1
            return tracer

        sys.settrace(tracer)
        try:
            server.plan_text(text, final)
        finally:
            sys.settrace(None)
        return count[0]

    def test_pathological_texts(self):
        for make in (lambda n: "(" * n + ")" * n, lambda n: "好。" + "(" * n + ")" * n,
                     lambda n: "[" * n + "]" * n, lambda n: "。" * n, lambda n: "好的。" * n,
                     lambda n: "好。" + "[笑]。" * n, lambda n: "第一项，很长的一行\n" * n):
            for final in (False, True):
                with self.subTest(text=make(3), final=final):
                    small, large = self.lines(make(500), final), self.lines(make(2000), final)
                    self.assertLess(large, 5 * small)


class GuardThroughUpstreamTest(UpstreamTestCase):
    """The guard through Upstream and the fake drama-3 socket, which cuts as the server does."""

    async def test_drama3_gets_no_word_free_piece(self):
        for text in ("好的。[笑]", "好的。（沉默）", "[笑]。好的。", "真的吗？！", "好吗？！再见。",
                     "（开玩笑的。[笑]）", "好的？...(停顿) [笑]"):
            for chunks in all_chunkings(text):
                with self.subTest(chunks=chunks):
                    await self.speak(chunks)
                    for piece in omni_pieces(self.ws.received_text()):
                        self.assertTrue(oracle_speaks(piece), piece)

    async def test_a_word_free_task_sends_nothing_and_finishes(self):
        for text in ("(nothing)", "（沉默）", "[笑]", "</soft>"):
            with self.subTest(text=text):
                self.assertEqual(await self.speak(chunked(text, 2)), [])
                self.assertEqual([m["type"] for m in self.ws.sent],
                                 ["session.config", "input.done"])
                self.assertEqual(await self.marks(chunked(text, 2)), [])

    async def test_marks_report_the_task_text_offsets(self):
        # `好的[笑]。` covers the task's 6 characters; dropped text before words is covered by them.
        self.assertEqual(await self.marks(["好的。[笑]"]), [(100, 6)])
        self.assertEqual(await self.marks(["[笑]。好的。再见。"]), [(100, 7), (300, 10)])
        self.assertEqual(await self.marks(["真的吗？！再见。"]), [(100, 4), (300, 8)])
        self.assertEqual(await self.marks(["（沉默）。好的。再见。"]), [(100, 8), (300, 11)])
        self.assertEqual(await self.marks(["他说：“好的。”"]), [(100, 8)])
        self.assertEqual(self.ws.received_text(), "他说，“好的。")

    async def test_marks_rise_and_end_at_the_task_text(self):
        rng = random.Random(3)
        for _ in range(300):
            text = random_text(rng)
            chunks = random_chunks(rng, text)
            marks = await self.marks(chunks)
            ends = [m[1] for m in marks]
            with self.subTest(chunks=chunks):
                self.assertNotIn(None, ends)
                self.assertEqual(ends, sorted(ends))
                if marks:
                    self.assertEqual(ends[-1], self.task.chars)

    async def test_a_long_text_goes_in_messages_within_the_server_limit(self):
        text = "好" * 30000 + "。"
        await self.speak([text])
        sizes = [len(json.dumps(m)) for m in self.ws.sent if m["type"] == "input.text"]
        self.assertGreater(len(sizes), 1)
        self.assertLessEqual(max(sizes), 128 * 1024)
        self.assertEqual(self.ws.received_text(), text)


class HandleTest(unittest.IsolatedAsyncioTestCase):
    """handle(): the WebSocket protocol, two tasks one after another on one connection."""

    async def test_two_tasks_on_one_connection(self):
        sockets = []

        async def connect(url, **kwargs):
            sockets.append(FakeUpstreamSocket())
            return sockets[-1]

        class Encoder:
            def __init__(self, rate, bitrate):
                self.lookahead, self.frame = 0, rate * server.FRAME_MS // 1000

            def encode(self, pcm, final=False):
                return [b"p"] * (len(pcm) // (2 * self.frame) + (1 if final else 0))

            def close(self):
                pass

        class Client:
            def __init__(self, messages):
                self.incoming, self.events = messages, []
                self.state = types.SimpleNamespace(name="OPEN")

            def __aiter__(self):
                return self._messages()

            async def _messages(self):
                for m in self.incoming:
                    yield json.dumps(m)

            async def send(self, data):
                if isinstance(data, str):
                    self.events.append(json.loads(data)["header"])

        def msg(action, task, payload=None):
            return {"header": {"action": action, "task_id": task}, "payload": payload or {}}

        params = {"parameters": {"format": "opus", "sample_rate": RATE, "bit_rate": 32,
                                 "voice": "duoduo"}}
        client = Client([msg("run-task", "a", params), msg("continue-task", "a", {"input": {"text": "好的。[笑]"}}),
                         msg("finish-task", "a"),
                         msg("run-task", "b", params), msg("continue-task", "b", {"input": {"text": "(nothing)"}}),
                         msg("finish-task", "b")])
        with mock.patch.object(server, "connect", connect), \
                mock.patch.object(server, "OpusEncoder", Encoder), \
                mock.patch.object(server, "piece_bound", lambda voice: None, create=True), \
                mock.patch.object(server, "log", lambda *a, **k: None):
            await server.handle(client)
        events = [(e["task_id"], e["event"]) for e in client.events]
        self.assertEqual(events, [("a", "task-started"), ("a", "sentence-end"), ("a", "task-finished"),
                                  ("b", "task-started"), ("b", "task-finished")])
        self.assertEqual(sockets[0].received_text(), "好的[笑]。")
        self.assertEqual(sockets[1].received_text(), "")
        self.assertEqual(server.STATE["tasks"], 0)



# ── over-long piece cut ──

def reference_units(text):
    """S the slow way: letters, digits, spoken symbols and `.:-` between digits, outside paired
    tags and directions (found by repeated innermost removal), parentheticals counted."""
    import unicodedata
    spoken = re.sub(r"</?(?:whisper|emphasis|soft|fast|slow|stress|forceful)>", "\0" * 0, text)
    covered = [False] * len(text)
    for m in re.finditer(r"</?(?:whisper|emphasis|soft|fast|slow|stress|forceful)>", text):
        for i in range(m.start(), m.end()):
            covered[i] = True
    while True:
        seen = [i for i, ch in enumerate(text) if not covered[i] and ch in "[]"]
        pair = next(((j, i) for j, i in zip(seen, seen[1:]) if text[j] == "[" and text[i] == "]"), None)
        if pair is None:
            break
        for k in range(pair[0], pair[1] + 1):
            covered[k] = True
    n = 0
    for i, ch in enumerate(text):
        if covered[i]:
            continue
        if ch.isalpha() or ch.isdigit() or ch in "%％℃°+＋×÷=＝~～@#&$¥€£/":
            n += 1
        elif ch in ".:-" and 0 < i < len(text) - 1 and text[i - 1].isdigit() and text[i + 1].isdigit():
            n += 1
    return n


class SpeakableCharsTest(unittest.TestCase):
    def test_every_class(self):
        cases = (("你好", 2), ("GPU", 3), ("Ｇｐｕ", 3), ("Ж", 1), ("かな", 2), ("한국", 2),
                 ("2026", 4), ("２０２６", 4), ("2.5", 3), ("10:30", 5), ("1-2", 3), ("a.b", 2),
                 ("a-b", 2), ("5.", 1), ("50%", 3), ("25℃", 3), ("$5", 2), ("a+b=c", 5), ("~", 1),
                 ("好。！，、；…", 1), ("“好”", 1), ("😀好", 1), ("  好 ", 1))
        for text, want in cases:
            with self.subTest(text=text):
                self.assertEqual(server.speakable_chars(text), want)

    def test_markup_counts_nothing(self):
        for text, want in (("[笑]好", 1), ("[小声嘀咕]", 0), ("<slow>想一想</slow>。", 3),
                           ("[a[b]c]好", 1), ("[[笑]好", 1), ("<soft>[笑]</soft>好", 1)):
            with self.subTest(text=text):
                self.assertEqual(server.speakable_chars(text), want)

    def test_a_parenthetical_counts(self):
        # drama-3 reads it aloud in a piece with words.
        for text, want in (("（沉默）好", 3), ("(nothing)", 7), ("【旁白】好的", 4), ("我（笑着）说", 4),
                           ("苹果（n.）", 3)):
            with self.subTest(text=text):
                self.assertEqual(server.speakable_chars(text), want)

    def test_random_texts_match_the_slow_definition(self):
        rng = random.Random(9)
        alphabet = list("好ＧpU１2.:-%℃+ [](（)）【】<>/Жか😀。") + ["<slow>", "</soft>", "[笑]", "2.5"]
        for _ in range(3000):
            text = "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 14)))
            self.assertEqual(server.speakable_chars(text), reference_units(text), text)

    def test_matches_the_slow_definition(self):
        texts = ("嗯。", "好嘞。", "[轻声] 嗯，好。", "等我<slow>想一想</slow>。", "哎呀，好可惜[叹气]。",
                 "温度是2.5度，湿度80%。", "打开 main.py 看看。", "GPU 占用 13,312 MiB。",
                 "价格是$5.99～€6。", "电话 138-0000-0000。", "１０：３０开会。", "3×4＝12。",
                 "苹果（n.）", "今天25℃。", "A1: go!", "Ⅷ½²")
        for text in texts:
            with self.subTest(text=text):
                self.assertEqual(server.speakable_chars(text), reference_units(text))


class BoundTest(unittest.TestCase):
    def test_arithmetic(self):
        bound = (278.6, 7500.0)
        for chars, want in ((0, 7500.0), (1, 7778.6), (5, 8893.0), (20, 13072.0), (60, 24216.0)):
            with self.subTest(chars=chars):
                self.assertAlmostEqual(server.bound_ms(bound, chars), want)


class PieceBoundFileTest(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.dir = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, self.dir)
        for name, value in (("PIECE_BOUND_DIR", self.dir), ("PIECE_CUT", "on"), ("_BOUNDS", {})):
            patch = mock.patch.object(server, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.logged = []
        patch = mock.patch.object(server, "log", lambda msg, **f: self.logged.append((msg, f)))
        patch.start()
        self.addCleanup(patch.stop)

    def write(self, clip=b"RIFF clip", sha=None, **conf):
        import hashlib
        with open(os.path.join(self.dir, "duoduo.wav"), "wb") as f:
            f.write(clip)
        conf = {"rate_ms_per_char": 278.6, "residual_ms": 7500,
                "reference_sha256": sha or hashlib.sha256(clip).hexdigest(),
                "grounds": {"data": "test"}, **conf}
        with open(os.path.join(self.dir, "duoduo.bound.json"), "w") as f:
            json.dump(conf, f)

    def test_a_matching_file_turns_the_cut_on_and_logs_once(self):
        self.write()
        self.assertEqual(server.piece_bound("duoduo"), (278.6, 7500.0))
        self.assertEqual(server.piece_bound("duoduo"), (278.6, 7500.0))
        self.assertEqual([m for m, _ in self.logged], ["piece bound"])

    def test_no_file_is_no_cut_and_one_log_line(self):
        self.assertIsNone(server.piece_bound("duoduo"))
        self.assertIsNone(server.piece_bound("duoduo"))
        self.assertEqual(self.logged, [("piece bound off", {"voice": "duoduo", "reason": "no bound file"})])

    def test_another_clip_is_no_cut_and_one_log_line(self):
        self.write(sha="0" * 64)
        self.assertIsNone(server.piece_bound("duoduo"))
        self.assertIsNone(server.piece_bound("duoduo"))
        self.assertEqual(len(self.logged), 1)
        self.assertEqual(self.logged[0][0], "piece bound off")
        self.assertIn("not the one", self.logged[0][1]["reason"])

    def test_a_clip_replaced_later_turns_the_cut_off(self):
        self.write()
        self.assertIsNotNone(server.piece_bound("duoduo"))
        with open(os.path.join(self.dir, "duoduo.wav"), "wb") as f:
            f.write(b"RIFF another clip")
        self.assertIsNone(server.piece_bound("duoduo"))
        self.assertEqual([m for m, _ in self.logged], ["piece bound", "piece bound off"])

    def test_an_incomplete_file_is_no_cut(self):
        self.write()
        with open(os.path.join(self.dir, "duoduo.bound.json"), "w") as f:
            json.dump({"rate_ms_per_char": 278.6}, f)
        self.assertIsNone(server.piece_bound("duoduo"))

    def test_kill_switch(self):
        self.write()
        with mock.patch.object(server, "PIECE_CUT", "off"):
            self.assertIsNone(server.piece_bound("duoduo"))
        self.assertEqual(self.logged, [])

    def test_kill_switch_spellings(self):
        for value, want in (("off", "off"), ("OFF", "off"), (" 0 ", "off"), ("false", "off"), ("no", "off"),
                            ("observe", "observe"), ("Observe", "observe"), ("on", "on"), (" ON\n", "on"),
                            (None, "off")):
            with self.subTest(value=value):
                self.assertEqual(server.cut_mode(value), want)

    def test_an_unknown_or_empty_mode_is_refused(self):
        for value in ("observ", "dry-run", "disabled", "1", "true", "yes", "", "   ", "on off"):
            with self.subTest(value=value):
                with self.assertRaises(ValueError) as caught:
                    server.cut_mode(value)
                self.assertIn("off, 0, false, no, observe, on", str(caught.exception))

    def test_the_gateway_refuses_to_start_on_an_unknown_or_empty_mode(self):
        for value in ("observ", "dry-run", "disabled", ""):
            with self.subTest(value=value), mock.patch.dict(os.environ, {"TTSGW_PIECE_CUT": value}):
                with self.assertRaises(SystemExit) as caught:
                    load_server()
                self.assertIn("TTSGW_PIECE_CUT", str(caught.exception.code))
                self.assertIn("observe", str(caught.exception.code))

    def test_the_gateway_starts_with_the_mode_set_or_off_when_unset(self):
        env = {k: v for k, v in os.environ.items() if k != "TTSGW_PIECE_CUT"}
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(load_server().PIECE_CUT, "off")
        for value, want in (("observe", "observe"), ("on", "on"), ("no", "off")):
            with self.subTest(value=value), mock.patch.dict(os.environ, {"TTSGW_PIECE_CUT": value}):
                self.assertEqual(load_server().PIECE_CUT, want)

    def test_bound_files_that_raised_are_no_cut_and_one_log_line(self):
        import hashlib
        clip = b"RIFF clip"
        sha = hashlib.sha256(clip).hexdigest()
        tail = ', "reference_sha256": "' + sha + '"}'
        raws = {"huge integer": '{"rate_ms_per_char": ' + "9" * 400 + ', "residual_ms": 7500' + tail,
                "deep nesting": "[" * 100000 + "]" * 100000}
        stamp = 2 * 10 ** 18
        for mode in ("observe", "on"):
            for name, raw in raws.items():
                with self.subTest(mode=mode, file=name), mock.patch.object(server, "PIECE_CUT", mode):
                    self.write(clip=clip)
                    with open(os.path.join(self.dir, "duoduo.bound.json"), "w") as f:
                        f.write(raw)
                    stamp += 10 ** 9
                    os.utime(os.path.join(self.dir, "duoduo.bound.json"), ns=(stamp, stamp))
                    self.logged.clear()
                    self.assertIsNone(server.piece_bound("duoduo"))
                    self.assertIsNone(server.piece_bound("duoduo"))
                    self.assertEqual([m for m, _ in self.logged], ["piece bound off"])
                    self.assertIn("bound file invalid", self.logged[0][1]["reason"])

    def test_a_huge_finite_bound_is_loaded(self):
        # 1e308 is a valid number; the piece limit, not the file check, handles its overflow.
        self.write(**{"rate_ms_per_char": 1e308, "residual_ms": 1e308})
        self.assertEqual(server.piece_bound("duoduo"), (1e308, 1e308))

    def test_every_invalid_file_is_no_cut_and_one_log_line(self):
        import hashlib
        clip = b"RIFF clip"
        sha = hashlib.sha256(clip).hexdigest()
        good = '{"rate_ms_per_char": %s, "residual_ms": %s, "reference_sha256": "' + sha + '"}'
        bad = (good % ("NaN", "7500"), good % ("278.6", "Infinity"), good % ("1e999", "7500"),
               good % ("0", "0"), good % ("0", "7500"), good % ("278.6", "0"), good % ("-1", "7500"),
               good % ('"278.6"', '"7500"'), good % ("true", "7500"), good % ("null", "7500"),
               '{"rate_ms_per_char": 278.6, ', "", "[1, 2]", "null", "\x00\x01",
               '{"rate_ms_per_char": 278.6, "residual_ms": 7500}')
        stamp = 10 ** 18
        for raw in bad:
            with self.subTest(raw=raw):
                self.write(clip=clip)
                with open(os.path.join(self.dir, "duoduo.bound.json"), "w") as f:
                    f.write(raw)
                stamp += 10 ** 9
                os.utime(os.path.join(self.dir, "duoduo.bound.json"), ns=(stamp, stamp))
                self.logged.clear()
                self.assertIsNone(server.piece_bound("duoduo"))
                self.assertIsNone(server.piece_bound("duoduo"))
                self.assertEqual([m for m, _ in self.logged], ["piece bound off"])
        self.write(clip=clip, **{"rate_ms_per_char": 278.6, "residual_ms": 7500})
        self.assertEqual(server.piece_bound("duoduo"), (278.6, 7500.0))

    def test_a_directory_in_place_of_the_file_is_no_cut(self):
        os.mkdir(os.path.join(self.dir, "duoduo.bound.json"))
        with open(os.path.join(self.dir, "duoduo.wav"), "wb") as f:
            f.write(b"RIFF clip")
        self.assertIsNone(server.piece_bound("duoduo"))

    def test_a_voice_name_is_never_a_path(self):
        self.assertIsNone(server.piece_bound("../duoduo"))
        self.assertIsNone(server.piece_bound(None))


class TimedUpstreamSocket(FakeUpstreamSocket):
    """The fake drama-3 with per-sentence lengths, each sent in messages of `chunk` samples; it
    records how many messages it has handed out."""

    def __init__(self, samples, chunk):
        super().__init__()
        self.samples, self.chunk, self.handed = samples, chunk, 0

    async def _events(self):
        for i, sentence in enumerate(omni_pieces(self.received_text())):
            yield self._hand(json.dumps({"type": "audio.start", "sentence_text": sentence,
                                         "sample_rate": RATE}))
            n = self.samples[i]
            for start in range(0, n, self.chunk):
                yield self._hand(b"\1\0" * min(self.chunk, n - start))
            yield self._hand(json.dumps({"type": "audio.done"}))
        yield self._hand(json.dumps({"type": "session.done"}))

    def _hand(self, message):
        self.handed += 1
        return message


class PieceCutTest(UpstreamTestCase):
    # 1 ms per char + 10 ms: a 2-char piece may have 12 ms = 192 samples at 16 kHz.
    BOUND = (1.0, 10.0)

    def setUp(self):
        super().setUp()
        patch = mock.patch.object(server, "PIECE_CUT", "on")
        patch.start()
        self.addCleanup(patch.stop)

    async def run_task(self, text, samples, chunk, bound):
        self.ws = TimedUpstreamSocket(samples, chunk)
        task = server.Task(None, "task-1", None, {"sample_rate": RATE})
        task.upstream = server.Upstream(task)
        with mock.patch.object(server, "connect", lambda url, **kw: self._ws()):
            await task.upstream.open()
        task.upstream.bound = bound
        await task.text(text)
        await task.upstream.end()
        self.logged = []
        items = []
        with mock.patch.object(server, "log", lambda msg, **f: self.logged.append((msg, f))):
            async for item in task.upstream.pcm():
                items.append((self.ws.handed, item))
        return items

    async def _ws(self):
        return self.ws

    @staticmethod
    def audio(items):
        return [len(item) // 2 for _, item in items if isinstance(item, bytes)]

    @staticmethod
    def marks(items):
        return [item for _, item in items if isinstance(item, tuple)]

    async def test_below_the_bound_nothing_changes_and_nothing_waits(self):
        free = await self.run_task("好的。再见。", [150, 100], 50, None)
        bounded = await self.run_task("好的。再见。", [150, 100], 50, self.BOUND)
        self.assertEqual([i for _, i in bounded], [i for _, i in free])
        self.assertEqual(self.logged, [])
        # Each message's audio is out before the next message is read: no hold. Messages: 1 start,
        # 2-4 audio, 5 done, 6 start, 7-8 audio.
        handed = [h for h, item in bounded if isinstance(item, bytes)]
        self.assertEqual(handed, [2, 3, 4, 7, 8])

    async def test_a_piece_exactly_at_the_bound_is_not_cut(self):
        items = await self.run_task("好的。", [192], 64, self.BOUND)
        self.assertEqual(sum(self.audio(items)), 192)
        self.assertEqual(self.logged, [])

    async def test_a_cut_piece_stops_at_the_bound_and_the_task_goes_on(self):
        items = await self.run_task("好的。再见。", [1000, 100], 250, self.BOUND)
        # Piece 0: 192 of 1000 samples, the rest dropped; piece 1 whole.
        self.assertEqual(self.audio(items), [192, 100])
        # Marks at the end of the audio sent: 192, then 292 at the task's end.
        self.assertEqual(self.marks(items), [(192, 3), (292, 6)])
        self.assertIsNone(items[-1][1])
        self.assertEqual(self.logged, [("piece cut", {
            "task": "task-1", "piece": 0, "chars": 2, "bound_ms": 12, "released_ms": 12,
            "generated_ms": 62})])

    async def test_a_cut_last_piece_ends_the_task_as_usual(self):
        items = await self.run_task("好的。再见。", [100, 1000], 300, self.BOUND)
        self.assertEqual(self.audio(items), [100, 192])
        self.assertEqual(self.marks(items), [(100, 3), (292, 6)])
        self.assertIsNone(items[-1][1])
        self.assertEqual([m for m, _ in self.logged], ["piece cut"])

    async def test_a_cut_inside_one_message_keeps_the_part_before_it(self):
        items = await self.run_task("好的。", [1000], 1000, self.BOUND)
        self.assertEqual(self.audio(items), [192])

    async def test_the_bound_grows_with_the_piece(self):
        # 6 speakable chars: 16 ms = 256 samples.
        items = await self.run_task("今天2.5度。", [1000], 100, self.BOUND)
        self.assertEqual(sum(self.audio(items)), 256)
        self.assertEqual(self.logged[0][1]["chars"], 6)

    async def test_observe_logs_and_cuts_nothing(self):
        with mock.patch.object(server, "PIECE_CUT", "observe"):
            items = await self.run_task("好的。再见。", [1000, 100], 250, self.BOUND)
        self.assertEqual(self.audio(items), [250, 250, 250, 250, 100])
        self.assertEqual(self.marks(items), [(1000, 3), (1100, 6)])
        self.assertEqual(self.logged, [("piece over bound", {
            "task": "task-1", "piece": 0, "chars": 2, "bound_ms": 12, "generated_ms": 62})])

    async def test_a_bound_too_large_for_bytes_cuts_nothing_and_logs(self):
        # 1e308 as rate or residual: the limit overflows; the piece plays whole, one line per piece.
        for mode in ("observe", "on"):
            for bound in ((1e308, 10.0), (1.0, 1e308), (1e308, 1e308)):
                with self.subTest(mode=mode, bound=bound), mock.patch.object(server, "PIECE_CUT", mode):
                    items = await self.run_task("好的。再见。", [1000, 100], 250, bound)
                    self.assertEqual(self.audio(items), [250, 250, 250, 250, 100])
                    self.assertEqual(self.marks(items), [(1000, 3), (1100, 6)])
                    self.assertIsNone(items[-1][1])
                    self.assertEqual([m for m, _ in self.logged], ["piece not bounded"] * 2)
                    self.assertEqual(self.logged[0][1]["chars"], 2)

    async def test_a_large_finite_bound_cuts_nothing(self):
        items = await self.run_task("好的。", [1000], 250, (1e300, 10.0))
        self.assertEqual(sum(self.audio(items)), 1000)
        self.assertEqual(self.logged, [])

    async def test_without_a_bound_nothing_is_cut(self):
        items = await self.run_task("好的。", [1000], 250, None)
        self.assertEqual(sum(self.audio(items)), 1000)
        self.assertEqual(self.logged, [])



# ── piece context (TTSGW_PIECE_CONTEXT=on) ──


class LengthSocket(FakeUpstreamSocket):
    """The fake drama-3 where a sentence's audio length depends on its text only (10 samples per
    character), so one session per piece and one session per task give the same audio. Records
    the session config it got."""

    def __init__(self, sessions, refuse_references=False):
        super().__init__()
        self.config = None
        self.refuse = refuse_references
        sessions.append(self)

    async def send(self, raw):
        msg = json.loads(raw)
        if msg["type"] == "session.config":
            self.config = msg["session"]
        self.sent.append(msg)

    async def recv(self):
        if self.refuse and "references" in (self.config or {}):
            return json.dumps({"type": "error", "message": "bad reference"})
        return json.dumps({"type": "session.configured"})

    async def _events(self):
        assert self.sent and self.sent[-1]["type"] == "input.done"
        for sentence in omni_pieces(self.received_text()):
            yield json.dumps({"type": "audio.start", "sentence_text": sentence, "sample_rate": RATE})
            yield b"\1\0" * 10 * len(sentence)
            yield json.dumps({"type": "audio.done"})
        yield json.dumps({"type": "session.done"})


class ContextTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.sessions = []
        self.refuse = False
        patches = [mock.patch.object(server, "connect", self._connect),
                   mock.patch.object(server, "voice_clip", lambda voice: ("CLIP", "参考文本")),
                   mock.patch.object(server, "log", lambda msg, **f: None)]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    async def _connect(self, url, **kwargs):
        return LengthSocket(self.sessions, self.refuse)

    async def go(self, cls, pieces, bound=(1000.0, 1000.0)):
        self.sessions = []
        task = server.Task(None, "task-1", None, {"sample_rate": RATE, "voice": "duoduo"})
        task.upstream = cls(task)
        await task.upstream.open()
        task.upstream.bound = bound
        out = []

        async def consume():
            async for item in task.upstream.pcm():
                out.append(item)

        pump = asyncio.ensure_future(consume())
        for piece in pieces:
            await task.text(piece)
        await task.upstream.end()
        await pump
        return out, task

    @staticmethod
    def texts(sessions):
        return [s.received_text() for s in sessions]

    async def test_one_session_per_piece_first_as_today_later_with_references(self):
        out, task = await self.go(server.ContextUpstream, ["你好，", "世界。再", "见！还", "有", "一句"])
        self.assertEqual(self.texts(self.sessions), ["你好，世界。", "再见！", "还有一句"])
        first = self.sessions[0].config
        self.assertEqual(first, {"voice": "duoduo", "response_format": "pcm", "stream_audio": True,
                                 "split_granularity": "sentence"})
        for s in self.sessions[1:]:
            refs = s.config["references"]
            self.assertNotIn("voice", s.config)
            self.assertEqual(refs[0], {"data": "CLIP", "media_type": "audio/wav", "text": "参考文本"})
            # The anchor goes as audio only: its transcript is the bare speaker tag.
            self.assertEqual(refs[1]["text"], "<|speaker:0|>")
            wav = __import__("base64").b64decode(refs[1]["data"])
            self.assertEqual(wav[:4], b"RIFF")
            # Every later piece gets the first piece's audio, whole, never the piece before it:
            # 10 samples per char, 16-bit, behind a 44-byte header.
            self.assertEqual(len(wav) - 44, 2 * 10 * len("你好，世界。"))
        self.assertEqual(task.upstream.context_pieces, 2)
        self.assertEqual(task.upstream.pieces, 3)

    async def test_audio_and_marks_equal_the_one_session_path(self):
        cases = [["你好，", "世界。再", "见！还", "有", "一句"], ["标题：内容。第二句：更多！会议在10:30。Note: ok!"],
                 ["好的。", "」"], ["好：", "的。", "」"], ["[笑]好的。", "[笑]"], ["a,b.c ", "d。"],
                 ["好的。", "」\n", "再见。"], ["\ud83d", "\ude00好。"], ["好的。。。真的？！"], ["。。。"]]
        for pieces in cases:
            for size in (1, 3, None):
                chunks = [c for p in pieces for c in chunked(p, size)]
                with self.subTest(pieces=pieces, size=size):
                    base, _ = await self.go(server.Upstream, chunks)
                    base_texts = omni_pieces(self.sessions[0].received_text()) if self.sessions else []
                    ctx, _ = await self.go(server.ContextUpstream, chunks)
                    self.assertEqual(self.texts(self.sessions[:len(base_texts)]) if base_texts else [], base_texts)
                    self.assertEqual(ctx, base)

    async def test_a_piece_over_the_bound_is_not_carried(self):
        # Bound 1 ms per char + 1 ms: a 3-char piece may have 64 samples; it has 30 per char... make
        # the first piece exceed it: 10 samples per char = 0.625 ms per char at 16 kHz, so use 0.1.
        out, task = await self.go(server.ContextUpstream, ["好的。再见。还有。"], bound=(0.1, 0.1))
        self.assertTrue(all("references" not in s.config for s in self.sessions))
        self.assertEqual(task.upstream.context_pieces, 0)
        out, task = await self.go(server.ContextUpstream, ["好的。再见。还有。"], bound=(100.0, 100.0))
        self.assertEqual(task.upstream.context_pieces, 2)

    async def test_a_refused_reference_session_falls_back_to_the_voice(self):
        self.refuse = True
        out, task = await self.go(server.ContextUpstream, ["好的。再见。"])
        self.assertEqual(task.upstream.context_pieces, 0)
        self.assertEqual(self.texts([s for s in self.sessions if s.received_text()]), ["好的。", "再见。"])
        self.assertEqual(self.sessions[-1].config["voice"], "duoduo")

    async def test_no_bound_means_no_references(self):
        out, task = await self.go(server.ContextUpstream, ["好的。再见。"], bound=None)
        self.assertTrue(all("references" not in s.config for s in self.sessions))

    async def test_a_failing_reference_session_retries_the_piece_with_the_voice(self):
        class FailOnRefs(LengthSocket):
            async def _events(self):
                if "references" in (self.config or {}):
                    yield json.dumps({"type": "error", "message": "prompt too long"})
                    return
                async for e in LengthSocket._events(self):
                    yield e
        test = self

        async def connect(url, **kw):
            return FailOnRefs(test.sessions)
        with mock.patch.object(server, "connect", connect):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。还有。"])
        base, _ = await self.go(server.Upstream, ["好的。再见。还有。"])
        self.assertEqual(out, base)
        self.assertEqual(task.upstream.context_pieces, 0)

    async def test_an_error_in_a_voice_session_fails_the_task_as_before(self):
        class FailSecond(LengthSocket):
            async def _events(self):
                if "再见" in self.received_text():
                    yield json.dumps({"type": "error", "message": "no audio frames"})
                    return
                async for e in LengthSocket._events(self):
                    yield e
        test = self

        async def connect(url, **kw):
            return FailSecond(test.sessions)
        with mock.patch.object(server, "connect", connect):
            with self.assertRaises(RuntimeError):
                await self.go(server.ContextUpstream, ["好的。再见。"], bound=None)

    async def test_no_clip_means_no_references(self):
        with mock.patch.object(server, "voice_clip", lambda voice: None):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。"])
        self.assertTrue(all("references" not in s.config for s in self.sessions))

    async def test_the_anchor_reference_carries_no_words(self):
        out, task = await self.go(server.ContextUpstream, ["好的。再见。还有。"])
        for s in self.sessions[1:]:
            self.assertNotIn("好的", json.dumps(s.config, ensure_ascii=False))
        self.assertEqual(task.upstream.context_pieces, 2)

    async def test_a_carried_piece_never_becomes_the_anchor(self):
        # Pieces of different lengths: each reference must be the first piece's audio.
        out, task = await self.go(server.ContextUpstream, ["好。再见吧。还有很多话。最后一句话说完了。"])
        lengths = [len(__import__("base64").b64decode(s.config["references"][1]["data"])) - 44
                   for s in self.sessions[1:]]
        self.assertEqual(lengths, [2 * 10 * len("好。")] * 3)
        self.assertEqual(task.upstream.context_pieces, 3)

    async def test_the_first_clean_piece_is_the_anchor_when_the_first_is_over_the_bound(self):
        # The first piece passes the bound (long), so the second goes with the voice alone and,
        # clean, becomes the anchor of the third and fourth.
        class LongFirst(LengthSocket):
            async def _events(self):
                assert self.sent and self.sent[-1]["type"] == "input.done"
                for sentence in omni_pieces(self.received_text()):
                    n = 10000 if sentence.startswith("好") else 10
                    yield json.dumps({"type": "audio.start", "sentence_text": sentence, "sample_rate": RATE})
                    yield b"\1\0" * n * len(sentence)
                    yield json.dumps({"type": "audio.done"})
                yield json.dumps({"type": "session.done"})
        test = self

        async def connect(url, **kw):
            return LongFirst(test.sessions)
        with mock.patch.object(server, "connect", connect):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。还有很多。最后。"], bound=(100.0, 100.0))
        self.assertNotIn("references", self.sessions[1].config)
        for s in self.sessions[2:]:
            wav = __import__("base64").b64decode(s.config["references"][1]["data"])
            self.assertEqual(len(wav) - 44, 2 * 10 * len("再见。"))
        self.assertEqual(task.upstream.context_pieces, 2)

    async def test_a_refused_anchor_session_makes_its_piece_the_new_anchor(self):
        # The second piece's reference session is refused: it goes with the voice alone, clean, and
        # the third piece then references it, not the first piece.
        test = self

        class RefuseSecond(LengthSocket):
            async def recv(self):
                if "references" in (self.config or {}) and \
                        len([s for s in test.sessions if "references" in (s.config or {})]) == 1:
                    return json.dumps({"type": "error", "message": "bad reference"})
                return json.dumps({"type": "session.configured"})

        async def connect(url, **kw):
            return RefuseSecond(test.sessions)
        with mock.patch.object(server, "connect", connect):
            out, task = await self.go(server.ContextUpstream, ["好。再见吧。还有很多话。"])
        refs = [s for s in self.sessions if "references" in (s.config or {})]
        self.assertEqual(len(refs), 2)
        wav = __import__("base64").b64decode(refs[-1].config["references"][1]["data"])
        self.assertEqual(len(wav) - 44, 2 * 10 * len("再见吧。"))
        self.assertEqual(task.upstream.context_pieces, 1)

    async def test_a_failed_anchor_session_makes_the_retried_piece_the_new_anchor(self):
        # The second piece's carried session fails before audio; its retry with the voice alone is
        # clean and becomes the anchor of the third.
        test = self

        class FailSecondRefs(LengthSocket):
            async def _events(self):
                if "references" in (self.config or {}) and "再见吧" in self.received_text():
                    yield json.dumps({"type": "error", "message": "prompt too long"})
                    return
                async for e in LengthSocket._events(self):
                    yield e

        async def connect(url, **kw):
            return FailSecondRefs(test.sessions)
        with mock.patch.object(server, "connect", connect):
            out, task = await self.go(server.ContextUpstream, ["好。再见吧。还有很多话。"])
        last = self.sessions[-1]
        self.assertIn("还有很多话", last.received_text())
        wav = __import__("base64").b64decode(last.config["references"][1]["data"])
        self.assertEqual(len(wav) - 44, 2 * 10 * len("再见吧。"))
        self.assertEqual(task.upstream.context_pieces, 1)

    async def test_a_first_piece_with_an_audio_error_is_not_the_anchor(self):
        test = self

        class ErrFirst(LengthSocket):
            async def _events(self):
                for sentence in omni_pieces(self.received_text()):
                    yield json.dumps({"type": "audio.start", "sentence_text": sentence, "sample_rate": RATE})
                    yield b"\1\0" * 10 * len(sentence)
                    yield json.dumps({"type": "audio.done", **({"error": "x"} if sentence.startswith("好") else {})})
                yield json.dumps({"type": "session.done"})

        async def connect(url, **kw):
            return ErrFirst(test.sessions)
        with mock.patch.object(server, "connect", connect):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。还有很多。"])
        self.assertNotIn("references", self.sessions[1].config)
        wav = __import__("base64").b64decode(self.sessions[2].config["references"][1]["data"])
        self.assertEqual(len(wav) - 44, 2 * 10 * len("再见。"))

    async def test_a_piece_past_the_bound_without_audio_done_is_not_the_anchor(self):
        # The first piece's audio passes the bound and its session ends without audio.done: it is
        # not marked failed there, but it must not become the anchor either.
        test = self

        class NoDoneLongFirst(LengthSocket):
            async def _events(self):
                for sentence in omni_pieces(self.received_text()):
                    long = sentence.startswith("好")
                    yield json.dumps({"type": "audio.start", "sentence_text": sentence, "sample_rate": RATE})
                    yield b"\1\0" * (10000 if long else 10) * len(sentence)
                    if not long:
                        yield json.dumps({"type": "audio.done"})
                yield json.dumps({"type": "session.done"})

        async def connect(url, **kw):
            return NoDoneLongFirst(test.sessions)
        with mock.patch.object(server, "connect", connect):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。还有很多。"], bound=(100.0, 100.0))
        self.assertNotIn("references", self.sessions[1].config)
        wav = __import__("base64").b64decode(self.sessions[2].config["references"][1]["data"])
        self.assertEqual(len(wav) - 44, 2 * 10 * len("再见。"))

    async def test_a_piece_exactly_at_the_bound_can_be_the_anchor(self):
        # Bound 0 ms per char + 1.25 ms at 16 kHz = 20 samples = 40 bytes: a first piece of
        # 10 samples per text char (2 chars, 1 speakable) is exactly at it, so it anchors the next piece.
        out, task = await self.go(server.ContextUpstream, ["好。再见。"], bound=(0.0, 1000 * 20 / RATE))
        wav = __import__("base64").b64decode(self.sessions[1].config["references"][1]["data"])
        self.assertEqual(len(wav) - 44, 2 * 10 * len("好。"))

    async def _stall(self, pieces, idle_s):
        """Sends pieces, then nothing; returns the pcm items and the error pcm() ended with."""
        self.sessions = []
        task = server.Task(None, "task-1", None, {"sample_rate": RATE, "voice": "duoduo"})
        task.upstream = server.ContextUpstream(task)
        out = []
        with mock.patch.object(server, "CLIENT_IDLE_S", idle_s):
            await task.upstream.open()
            task.upstream.bound = (1000.0, 1000.0)
            for piece in pieces:
                await task.text(piece)
            with self.assertRaises(RuntimeError) as caught:
                async for item in task.upstream.pcm():
                    out.append(item)
        return out, caught.exception, task

    async def test_a_stalled_client_fails_after_the_idle_limit(self):
        out, exc, task = await self._stall(["好的。再"], 0.05)
        self.assertIn("client idle timeout", str(exc))
        # The complete piece was synthesised before the limit ran out.
        self.assertEqual(task.upstream.pieces, 1)
        self.assertTrue(any(isinstance(x, bytes) for x in out))

    async def test_a_client_that_never_sends_text_fails_too(self):
        out, exc, task = await self._stall([], 0.05)
        self.assertIn("client idle timeout", str(exc))
        self.assertEqual(task.upstream.pieces, 0)

    async def test_no_idle_limit_while_a_piece_is_synthesised(self):
        # drama-3 runs its idle clock only when it is not generating: a synthesis longer than the
        # limit does not fail the task; the clock starts when the queue is empty, then fails it.
        class Slow(LengthSocket):
            async def _events(self):
                async for e in LengthSocket._events(self):
                    await asyncio.sleep(0.03)
                    yield e
        test = self

        async def connect(url, **kw):
            return Slow(test.sessions)
        with mock.patch.object(server, "connect", connect):
            start = asyncio.get_running_loop().time()
            out, exc, task = await self._stall(["好的。这是第二句。还有第三句。再"], 0.05)
            took = asyncio.get_running_loop().time() - start
        self.assertIn("client idle timeout", str(exc))
        self.assertEqual(task.upstream.pieces, 3)
        # Three pieces at 4 events x 30 ms each, then the limit: well past the limit from the text.
        self.assertGreater(took, 0.05 + 3 * 4 * 0.03 * 0.9)

    async def test_an_abnormal_close_before_audio_retries_a_carried_piece(self):
        closes = []

        class CloseCarried(LengthSocket):
            async def _events(self):
                if "references" in (self.config or {}) and not closes:
                    closes.append(1)
                    raise server.ConnectionClosed("abnormal")
                async for e in LengthSocket._events(self):
                    yield e
        test = self

        async def connect(url, **kw):
            return CloseCarried(test.sessions)
        with mock.patch.object(server, "connect", connect):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。"])
        self.assertEqual(closes, [1])
        self.assertEqual(task.upstream.pieces, 2)
        self.assertEqual(task.upstream.context_pieces, 0)

    async def test_an_error_after_audio_in_a_carried_piece_fails_the_task(self):
        class ErrAfterAudio(LengthSocket):
            async def _events(self):
                if "references" in (self.config or {}):
                    yield json.dumps({"type": "audio.start", "sample_rate": RATE})
                    yield b"\1\0" * 10
                    yield json.dumps({"type": "error", "message": "boom"})
                    return
                async for e in LengthSocket._events(self):
                    yield e
        test = self

        async def connect(url, **kw):
            return ErrAfterAudio(test.sessions)
        with mock.patch.object(server, "connect", connect):
            with self.assertRaises(RuntimeError) as caught:
                await self.go(server.ContextUpstream, ["好的。再见。"])
        self.assertIn("boom", str(caught.exception))
        # No retry: the second piece had one session only.
        self.assertEqual(len(self.sessions), 2)

    async def test_a_first_session_closed_while_text_arrived_is_reopened(self):
        # drama-3 closed the session opened at task start (its idle timeout) before the first piece.
        class ClosedFirst(LengthSocket):
            def __init__(self, sessions, *a):
                super().__init__(sessions, *a)
                self.state = types.SimpleNamespace(name="CLOSED" if len(sessions) == 1 else "OPEN")
        test = self

        async def connect(url, **kw):
            return ClosedFirst(test.sessions)
        with mock.patch.object(server, "connect", connect):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。"])
        self.assertEqual(self.texts(self.sessions), ["", "好的。", "再见。"])
        self.assertEqual(task.upstream.pieces, 2)
        self.assertEqual(task.upstream.context_pieces, 1)

    async def test_a_first_session_idle_error_before_audio_is_retried(self):
        class IdleFirst(LengthSocket):
            async def _events(self):
                if len(test.sessions) == 1:
                    yield json.dumps({"type": "error", "message": "speech WebSocket idle timeout"})
                    return
                async for e in LengthSocket._events(self):
                    yield e
        test = self

        async def connect(url, **kw):
            return IdleFirst(test.sessions)
        with mock.patch.object(server, "connect", connect):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。"])
        self.assertEqual(self.texts(self.sessions), ["好的。", "好的。", "再见。"])
        self.assertEqual(task.upstream.pieces, 2)

    async def test_text_inside_the_limit_keeps_the_task(self):
        task = server.Task(None, "task-1", None, {"sample_rate": RATE, "voice": "duoduo"})
        task.upstream = server.ContextUpstream(task)
        out = []
        with mock.patch.object(server, "CLIENT_IDLE_S", 0.2):
            await task.upstream.open()
            task.upstream.bound = (1000.0, 1000.0)

            async def consume():
                async for item in task.upstream.pcm():
                    out.append(item)
            pump = asyncio.ensure_future(consume())
            for piece in ["好的。", "再", "见。", "还有", "一句。"]:
                await task.text(piece)
                await asyncio.sleep(0.08)
            await task.upstream.end()
            await pump
        self.assertEqual(task.upstream.pieces, 3)
        self.assertEqual(out[-1], None)

    async def test_no_idle_limit_after_the_client_finished(self):
        with mock.patch.object(server, "CLIENT_IDLE_S", 0.0):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。还有。"])
        self.assertEqual(task.upstream.pieces, 3)
        self.assertEqual(task.upstream.context_pieces, 2)

    def test_client_idle_limit_mirrors_drama3s_session_idle_timeout(self):
        # SGLang-Omni serve/speech_ws.py IDLE_TIMEOUT_S.
        self.assertEqual(server.CLIENT_IDLE_S, 30.0)

    def test_context_transcript_passes_the_servers_caller_text_rules(self):
        # drama3-omni prompt.py: not empty after white space, a speaker tag <|speaker:N|> with N in
        # 0..15 and no leading zero, no structural token.
        t = server.CONTEXT_TRANSCRIPT
        self.assertTrue(t.strip())
        m = re.fullmatch(r"<\|speaker:(0|[1-9][0-9]?)\|>", t)
        self.assertIsNotNone(m)
        self.assertLessEqual(int(m.group(1)), 15)
        for token in ("<|im_start|>", "<|im_end|>", "<|voice|>", "<|text|>", "<|interleave|>", "<|semantic:"):
            self.assertNotIn(token, t)

    async def test_a_tag_open_at_a_piece_end_is_closed_and_reopened(self):
        out, task = await self.go(server.ContextUpstream,
                                   ["<soft>没关系的，慢慢来就好。今天已经做得很好了。</soft>早点休息吧。"])
        self.assertEqual(self.texts(self.sessions),
                         ["<soft>没关系的，慢慢来就好</soft>。", "<soft>今天已经做得很好了</soft>。", "早点休息吧。"])

    async def test_an_empty_task_sends_nothing(self):
        out, task = await self.go(server.ContextUpstream, ["</soft>"])
        self.assertEqual(out, [None])


class ReadOutHoldTest(unittest.IsolatedAsyncioTestCase):
    """TTSGW_PIECE_HOLD_CHARS: a short piece is held until it ends; a take past its bound is
    dropped unheard and the piece goes once more; a second such take drops the piece."""
    # 1 ms per char + 10 ms: a 2-char piece may have 12 ms = 192 samples; it has 30.
    BOUND = (1.0, 10.0)
    # ContextTest's fixtures, without its tests.
    _connect, go, texts = ContextTest._connect, ContextTest.go, staticmethod(ContextTest.texts)

    def setUp(self):
        ContextTest.setUp(self)
        self.logged = []
        for patch in (mock.patch.object(server, "PIECE_CUT", "on"),
                      mock.patch.object(server, "PIECE_HOLD_CHARS", 3),
                      mock.patch.object(server, "log", lambda msg, **f: self.logged.append((msg, f)))):
            patch.start()
            self.addCleanup(patch.stop)

    def reading(self, word, takes):
        """A fake drama-3 that reads out (10,000 samples per char) the first `takes` sessions
        whose text contains `word`; every other sentence is 10 samples per char."""
        test, seen = self, []

        class ReadOut(LengthSocket):
            async def _events(self):
                assert self.sent and self.sent[-1]["type"] == "input.done"
                for sentence in omni_pieces(self.received_text()):
                    long = word in sentence and len(seen) < takes
                    if word in sentence:
                        seen.append(1)
                    yield json.dumps({"type": "audio.start", "sentence_text": sentence, "sample_rate": RATE})
                    yield b"\1\0" * (10000 if long else 10) * len(sentence)
                    yield json.dumps({"type": "audio.done"})
                yield json.dumps({"type": "session.done"})

        async def connect(url, **kw):
            return ReadOut(test.sessions)
        return mock.patch.object(server, "connect", connect)

    def scripted(self, plan):
        """A fake drama-3 whose n-th session (in connect order, from the task's open) behaves as
        plan[n]: "readout" (10,000 samples per char), "error" (an error event before audio),
        "hang" (audio.start and a little audio, then nothing), "hang-open" (connect never
        returns); any other session is 10 samples per char. Sets self.hanging when it hangs."""
        test = self
        self.hanging = asyncio.Event()

        class Script(LengthSocket):
            def __init__(self, sessions):
                self.mode, self.closed = plan.get(len(sessions)), False
                super().__init__(sessions)

            async def close(self):
                self.closed = True

            async def _events(self):
                assert self.sent and self.sent[-1]["type"] == "input.done"
                if self.mode == "error":
                    yield json.dumps({"type": "error", "message": "boom"})
                    return
                for sentence in omni_pieces(self.received_text()):
                    yield json.dumps({"type": "audio.start", "sentence_text": sentence, "sample_rate": RATE})
                    if self.mode == "hang":
                        yield b"\1\0" * 5
                        test.hanging.set()
                        await asyncio.Event().wait()
                    yield b"\1\0" * (10000 if self.mode == "readout" else 10) * len(sentence)
                    yield json.dumps({"type": "audio.done"})
                yield json.dumps({"type": "session.done"})

        async def connect(url, **kw):
            if plan.get(len(test.sessions)) == "hang-open":
                test.hanging.set()
                await asyncio.Event().wait()
            return Script(test.sessions)
        return mock.patch.object(server, "connect", connect)

    async def started(self, text):
        """A task whose upstream is consuming `text` (ended) in the background: (task, out, pump)."""
        self.sessions = []
        task = server.Task(None, "task-1", None, {"sample_rate": RATE, "voice": "duoduo"})
        task.upstream = server.ContextUpstream(task)
        await task.upstream.open()
        task.upstream.bound = self.BOUND
        out = []

        async def consume():
            async for item in task.upstream.pcm():
                out.append(item)

        pump = asyncio.ensure_future(consume())
        await task.text(text)
        await task.upstream.end()
        return task, out, pump

    async def served(self, tasks):
        """Runs handle() over one connection with the tasks [(task id, text)], piece context and
        the cut on, the real Ogg writer and a stand-in encoder (one 3-byte packet per whole 60 ms
        frame; `final` pads a partial frame as Opus does). Returns [(task id, event or b"audio")]."""

        class Encoder:
            def __init__(self, rate, bitrate):
                self.lookahead, self.frame, self.pending = 0, rate * server.FRAME_MS // 1000, b""

            def encode(self, pcm, final=False):
                data, step = self.pending + pcm, 2 * self.frame
                if final and len(data) % step:
                    data += b"\0" * (step - len(data) % step)
                n = len(data) // step
                self.pending = data[n * step:]
                return [b"\xfc\0\0"] * n

            def close(self):
                pass

        class Client:
            def __init__(self, messages):
                self.incoming, self.out = messages, []
                self.state = types.SimpleNamespace(name="OPEN")

            def __aiter__(self):
                return self._messages()

            async def _messages(self):
                for m in self.incoming:
                    yield json.dumps(m)

            async def send(self, data):
                if isinstance(data, str):
                    h = json.loads(data)["header"]
                    self.out.append((h["task_id"], h["event"]))
                else:
                    self.out.append((self.out[-1][0], data))

        def msg(action, task, payload=None):
            return {"header": {"action": action, "task_id": task}, "payload": payload or {}}

        params = {"parameters": {"format": "opus", "sample_rate": RATE, "bit_rate": 32, "voice": "duoduo"}}
        messages = []
        for tid, text in tasks:
            messages += [msg("run-task", tid, params), msg("continue-task", tid, {"input": {"text": text}}),
                         msg("finish-task", tid)]
        client = Client(messages)
        with mock.patch.object(server, "PIECE_CONTEXT", "on"), \
                mock.patch.object(server, "OpusEncoder", Encoder), \
                mock.patch.object(server, "piece_bound", lambda voice: self.BOUND):
            await server.handle(client)
        return client.out

    @staticmethod
    def ogg(data):
        """(flags, packets) per Ogg page of `data`."""
        pages, i = [], 0
        while i < len(data):
            assert data[i:i + 4] == b"OggS"
            flags, n = data[i + 5], data[i + 26]
            lacing, at, size, packets = data[i + 27:i + 27 + n], i + 27 + n, 0, []
            for lace in lacing:
                size += lace
                if lace < 255:
                    packets.append(data[at:at + size])
                    at, size = at + size, 0
            pages.append((flags, packets))
            i = i + 27 + n + sum(lacing)
        return pages

    @staticmethod
    def audio(out):
        return sum(len(i) // 2 for i in out if isinstance(i, bytes))

    @staticmethod
    def marks(out):
        return [i for i in out if isinstance(i, tuple)]

    def msgs(self):
        return [m for m, _ in self.logged if m in ("piece held over bound", "piece cut", "piece over bound",
                                                   "piece dropped: over bound on every take")]

    async def test_a_task_whose_every_piece_is_dropped_ends_as_one_silent_frame(self):
        with self.reading("再见", 4):
            out = await self.served([("a", "再见。再见。")])
        self.assertEqual([e for _, e in out if isinstance(e, str)], ["task-started", "task-finished"])
        pages = self.ogg(b"".join(e for _, e in out if isinstance(e, bytes)))
        self.assertTrue(pages[0][1][0].startswith(b"OpusHead"))
        self.assertTrue(pages[1][1][0].startswith(b"OpusTags"))
        self.assertEqual(sum(len(p) for _, p in pages[2:]), 1)  # one 60 ms frame of silence
        self.assertTrue(pages[-1][0] & 0x04)  # EOS
        self.assertEqual(self.msgs().count("piece dropped: over bound on every take"), 2)
        done = [f for m, f in self.logged if m == "task done"]
        self.assertEqual(done[0]["audio_ms"], server.FRAME_MS)

    async def test_a_dropped_only_piece_then_a_later_task_on_the_same_connection(self):
        with self.reading("再见", 2):
            out = await self.served([("a", "再见。"), ("b", "好的。")])
        events = [(t, e) for t, e in out if isinstance(e, str)]
        self.assertEqual(events, [("a", "task-started"), ("a", "task-finished"),
                                  ("b", "task-started"), ("b", "sentence-end"), ("b", "task-finished")])
        for tid in ("a", "b"):
            pages = self.ogg(b"".join(e for t, e in out if t == tid and isinstance(e, bytes)))
            self.assertTrue(pages[0][1][0].startswith(b"OpusHead"), tid)
            self.assertTrue(pages[-1][0] & 0x04, tid)
        self.assertEqual(sum(len(p) for _, p in self.ogg(b"".join(
            e for t, e in out if t == "a" and isinstance(e, bytes)))[2:]), 1)
        self.assertEqual(server.STATE["tasks"], 0)

    async def test_a_task_with_audio_and_a_dropped_piece_gets_no_extra_frame(self):
        with self.reading("再见", 2):
            out = await self.served([("a", "好的。再见。")])
        self.assertNotIn("task-failed", [e for _, e in out])
        done = [f for m, f in self.logged if m == "task done"]
        # 3 chars x 10 samples at 16 kHz is under one frame: final pads it to one packet, no more.
        self.assertEqual(done[0]["audio_ms"], 1)
        pages = self.ogg(b"".join(e for _, e in out if isinstance(e, bytes)))
        self.assertEqual(sum(len(p) for _, p in pages[2:]), 1)

    async def test_a_dropped_middle_piece_is_inside_the_next_cumulative_mark(self):
        with self.reading("再见", 2):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。还有。"], bound=self.BOUND)
        self.assertEqual(self.audio(out), 10 * len("好的。") + 10 * len("还有。"))
        # The second mark ends at the end of 还有, text_end 9: it covers 再见。, which was not heard.
        self.assertEqual(self.marks(out), [(30, 3), (60, 9)])
        self.assertEqual(task.upstream.dropped_pieces, 1)
        self.assertEqual(task.upstream.pieces, 2)
        # 再见 carried the anchor on both takes, but none of it went out; 还有 carried it.
        self.assertEqual(task.upstream.context_pieces, 1)

    async def test_a_trailing_dropped_piece_is_left_out_of_the_marks(self):
        with self.reading("再见", 2):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。"], bound=self.BOUND)
        self.assertEqual(self.marks(out), [(30, 3)])
        self.assertEqual(task.chars, 6)

    async def test_cancel_while_a_piece_is_held(self):
        with self.scripted({1: "hang"}):
            task, out, pump = await self.started("好的。再见。")
            await asyncio.wait_for(self.hanging.wait(), 5)
            pump.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await pump
            await task.upstream.close()
        # The held audio of 再见 never went out; its session is closed.
        self.assertEqual(self.audio(out), 10 * len("好的。"))
        self.assertTrue(self.sessions[1].closed)

    async def test_cancel_while_the_retry_session_opens(self):
        with self.scripted({1: "readout", 2: "hang-open"}):
            task, out, pump = await self.started("好的。再见。")
            await asyncio.wait_for(self.hanging.wait(), 5)
            pump.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await pump
            await task.upstream.close()
        self.assertEqual(self.audio(out), 10 * len("好的。"))
        self.assertEqual(self.msgs(), ["piece held over bound"])

    async def test_an_error_on_the_retry_of_a_carried_piece_goes_again_with_the_voice(self):
        with self.scripted({1: "readout", 2: "error"}):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。"], bound=self.BOUND)
        self.assertEqual(self.audio(out), 10 * len("好的。") + 10 * len("再见。"))
        self.assertEqual(self.texts(self.sessions), ["好的。", "再见。", "再见。", "再见。"])
        self.assertIn("references", self.sessions[2].config)
        self.assertNotIn("references", self.sessions[3].config)
        self.assertIn("piece retried with the voice", [m for m, _ in self.logged])
        self.assertEqual(task.upstream.context_pieces, 0)

    async def test_an_error_on_the_retry_of_the_first_piece_fails_the_task(self):
        with self.scripted({0: "readout", 1: "error"}):
            with self.assertRaisesRegex(RuntimeError, "upstream error"):
                await self.go(server.ContextUpstream, ["再见。"], bound=self.BOUND)

    async def test_a_clean_short_piece_plays_whole_and_unchanged(self):
        out, _ = await self.go(server.ContextUpstream, ["好的。再见。"], bound=self.BOUND)
        with mock.patch.object(server, "PIECE_HOLD_CHARS", None):
            free, _ = await self.go(server.ContextUpstream, ["好的。再见。"], bound=self.BOUND)
        self.assertEqual(out, free)
        self.assertEqual(self.msgs(), [])

    async def test_a_read_out_is_never_played_and_the_piece_goes_once_more(self):
        with self.reading("再见", 1):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。"], bound=self.BOUND)
        self.assertEqual(self.audio(out), 10 * len("好的。") + 10 * len("再见。"))
        self.assertEqual(self.texts(self.sessions), ["好的。", "再见。", "再见。"])
        self.assertEqual(self.msgs(), ["piece held over bound"])
        self.assertEqual(task.upstream.pieces, 2)
        # The retry carried the anchor as the first take did.
        self.assertEqual(task.upstream.context_pieces, 1)
        self.assertIn("references", self.sessions[2].config)
        self.assertEqual(self.marks(out)[-1][1], task.chars)

    async def test_a_piece_read_out_on_every_take_is_dropped_unheard(self):
        with self.reading("再见", 2):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。"], bound=self.BOUND)
        self.assertEqual(self.audio(out), 10 * len("好的。"))
        self.assertEqual(self.msgs(), ["piece held over bound", "piece held over bound",
                                       "piece dropped: over bound on every take"])
        # The last mark is the first piece's end: the dropped words are not reported as spoken.
        self.assertEqual(self.marks(out), [(10 * len("好的。"), len("好的。"))])
        self.assertEqual(out[-1], None)

    async def test_a_dropped_first_piece_never_anchors(self):
        with self.reading("好的", 2):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。还有。"], bound=self.BOUND)
        self.assertEqual(self.audio(out), 10 * len("再见。") + 10 * len("还有。"))
        # 再见 goes with the voice alone and anchors 还有.
        self.assertNotIn("references", self.sessions[2].config)
        wav = __import__("base64").b64decode(self.sessions[3].config["references"][1]["data"])
        self.assertEqual(len(wav) - 44, 2 * 10 * len("再见。"))

    async def test_no_retries_drops_the_piece_at_the_first_read_out(self):
        with mock.patch.object(server, "PIECE_HOLD_RETRIES", 0), self.reading("再见", 1):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。"], bound=self.BOUND)
        self.assertEqual(self.audio(out), 10 * len("好的。"))
        self.assertEqual(self.texts(self.sessions), ["好的。", "再见。"])
        self.assertEqual(self.msgs(), ["piece held over bound", "piece dropped: over bound on every take"])

    async def test_two_retries_give_a_third_take(self):
        with mock.patch.object(server, "PIECE_HOLD_RETRIES", 2), self.reading("再见", 2):
            out, task = await self.go(server.ContextUpstream, ["好的。再见。"], bound=self.BOUND)
        self.assertEqual(self.audio(out), 10 * len("好的。") + 10 * len("再见。"))
        self.assertEqual(self.texts(self.sessions), ["好的。", "再见。", "再见。", "再见。"])
        self.assertEqual(self.msgs(), ["piece held over bound", "piece held over bound"])

    async def test_a_longer_piece_is_not_held_and_is_cut_as_before(self):
        with self.reading("还有很多", 1):
            out, task = await self.go(server.ContextUpstream, ["还有很多。"], bound=self.BOUND)
        # 4 speakable chars > 3: streamed, cut at its bound (14 ms = 224 samples at 16 kHz).
        self.assertEqual(self.audio(out), 224)
        self.assertEqual(self.msgs(), ["piece cut"])
        self.assertEqual(len(self.sessions), 1)

    async def test_nothing_is_held_with_the_cut_off(self):
        with mock.patch.object(server, "PIECE_CUT", "observe"), self.reading("再见", 1):
            out, task = await self.go(server.ContextUpstream, ["再见。"], bound=self.BOUND)
        self.assertEqual(self.audio(out), 10000 * len("再见。"))
        self.assertEqual(self.msgs(), ["piece over bound"])


class HoldCharsTest(unittest.TestCase):
    def test_values(self):
        self.assertIsNone(server.hold_chars(None))
        self.assertIsNone(server.hold_chars(" Off "))
        self.assertEqual(server.hold_chars(" 12 "), 12)
        for bad in ("", "0", "-3", "x", "1.5"):
            with self.assertRaises(ValueError):
                server.hold_chars(bad)


class HoldStateTest(unittest.TestCase):
    def test_values(self):
        self.assertEqual(server.hold_state(None, "drama3", "on", "on"), "off")
        self.assertEqual(server.hold_state(12, "drama3", "on", "on"), "on")
        for args in (("drama3", "observe", "on"), ("drama3", "off", "on"), ("drama3", "on", "off"),
                     ("audio8", "on", "on")):
            self.assertEqual(server.hold_state(12, *args), "inactive", args)


class HoldRetriesTest(unittest.TestCase):
    def test_values(self):
        self.assertEqual(server.hold_retries(None), 1)
        self.assertEqual(server.hold_retries(" 0 "), 0)
        self.assertEqual(server.hold_retries("1"), 1)
        self.assertEqual(server.hold_retries("3"), 3)
        for bad in ("", "-1", "x", "1.5", "off"):
            with self.assertRaises(ValueError):
                server.hold_retries(bad)


class CarryTagsTest(unittest.TestCase):
    def test_cases(self):
        c = server.carry_tags
        self.assertEqual(c("你好。", []), ("你好。", []))
        self.assertEqual(c("<soft>你好。", []), ("<soft>你好</soft>。", ["soft"]))
        self.assertEqual(c("再见。", ["soft"]), ("<soft>再见</soft>。", ["soft"]))
        self.assertEqual(c("再见。</soft>", ["soft"]), ("<soft>再见。</soft>", []))
        self.assertEqual(c("</soft>早点。", ["soft"]), ("早点。", []))
        # The piece's own text is never rewritten: an empty pair it contains stays.
        self.assertEqual(c("a.<soft> </soft>b。", []), ("a.<soft> </soft>b。", []))
        # A tag opened right before the sentence end waits for the next piece.
        self.assertEqual(c("你好<soft>。", []), ("你好。", ["soft"]))
        self.assertEqual(c("<fast>a<soft>b。", []), ("<fast>a<soft>b</soft></fast>。", ["fast", "soft"]))
        self.assertEqual(c("x</slow>。", []), ("x</slow>。", []))
        self.assertEqual(c("好的？！", ["soft"]), ("<soft>好的</soft>？！", ["soft"]))
        self.assertEqual(c("[轻声]好的。", []), ("[轻声]好的。", []))


class VoiceClipTest(unittest.TestCase):
    def test_bad_or_missing_files_give_no_context_and_are_cached(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(server, "PIECE_BOUND_DIR", d), \
                mock.patch.object(server, "log", lambda *a, **k: None):
            server._CLIPS.clear()
            self.assertIsNone(server.voice_clip("v"))
            open(os.path.join(d, "v.wav"), "wb").write(b"RIFF")
            open(os.path.join(d, "v.txt"), "wb").write(b"\xff\xfe\xfa")
            self.assertIsNone(server.voice_clip("v"))
            open(os.path.join(d, "v.txt"), "w", encoding="utf-8").write("参考。")
            self.assertEqual(server.voice_clip("v"), ("UklGRg==", "参考。"))
            self.assertIsNone(server.voice_clip("../v"))


class ContextModeTest(unittest.TestCase):
    def test_modes(self):
        self.assertEqual(server.context_mode(None), "off")
        for v in ("on", " ON "):
            self.assertEqual(server.context_mode(v), "on")
        for v in ("off", "0", "false", "no"):
            self.assertEqual(server.context_mode(v), "off")
        for v in ("", "yes", "1", "observe"):
            with self.assertRaises(ValueError):
                server.context_mode(v)

if __name__ == "__main__":
    unittest.main()
