"""Regression: VAD silence/speech + OrderedEmitBuffer from main.py."""
from __future__ import annotations

import array
import asyncio
import math
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from order_buffer import OrderedEmitBuffer
from vad import END_SILENCE_FRAMES, FRAME_SAMPLES, START_TRIGGER_FRAMES, EnergyVAD


def _tone(amp=8000, freq=440.0):
    samples = array.array("h")
    for i in range(FRAME_SAMPLES):
        val = int(amp * math.sin(2 * math.pi * freq * i / 16000))
        samples.append(max(-32767, min(32767, val)))
    return samples.tobytes()


def _silence():
    return b"\x00\x00" * FRAME_SAMPLES


def test_silence_no_segment():
    vad = EnergyVAD()
    events = []
    for _ in range(50):
        events.extend(vad.push_audio(_silence()))
    assert events == []
    assert vad.flush() is None


def test_speech_then_silence_creates_segment():
    vad = EnergyVAD()
    events = []
    for _ in range(30):
        events.extend(vad.push_audio(_silence()))
    for _ in range(START_TRIGGER_FRAMES + 15):
        events.extend(vad.push_audio(_tone()))
    for _ in range(END_SILENCE_FRAMES + 2):
        events.extend(vad.push_audio(_silence()))
    assert len(events) == 1
    assert events[0].kind == "segment_ready"


def test_ordered_emit_buffer():
    """Uses the real OrderedEmitBuffer from main.py (not a reimplementation)."""
    buf = OrderedEmitBuffer()
    emitted = []

    emitted += buf.accept({"type": "transcript", "text": "b", "chunk": 2})
    assert emitted == []

    emitted += buf.accept({"type": "transcript", "text": "c", "chunk": 3})
    assert emitted == []

    emitted += buf.accept({"type": "transcript", "text": "a", "chunk": 1})
    assert [m["chunk"] for m in emitted] == [1, 2, 3]
    assert [m["text"] for m in emitted] == ["a", "b", "c"]


def test_ordered_emit_buffer_interleaved_gap():
    """Insert order 3,1,5,2,4 → final drain must be 1,2,3,4,5."""
    buf = OrderedEmitBuffer()
    emitted = []
    for cid in (3, 1, 5, 2, 4):
        emitted += buf.accept({"type": "transcript", "text": str(cid), "chunk": cid})
    assert [m["chunk"] for m in emitted] == [1, 2, 3, 4, 5]
    assert buf.flush_remaining() == []


def test_ordered_emit_stress_random_latency():
    """Simulate concurrent workers: random finish order for chunks 1..8."""
    buf = OrderedEmitBuffer()
    emitted = []
    order = list(range(1, 9))
    random.seed(42)
    random.shuffle(order)

    async def worker(cid: int):
        await asyncio.sleep(random.uniform(0.001, 0.02))
        return {"type": "transcript", "text": f"t{cid}", "chunk": cid}

    async def run():
        nonlocal emitted
        tasks = [asyncio.create_task(worker(c)) for c in order]
        for coro in asyncio.as_completed(tasks):
            item = await coro
            emitted += buf.accept(item)

    asyncio.run(run())
    assert [m["chunk"] for m in emitted] == list(range(1, 9))
    assert buf.flush_remaining() == []
