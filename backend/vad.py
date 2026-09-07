"""Lightweight energy-based Voice Activity Detection (no heavy deps)."""
from __future__ import annotations

import array
from collections import deque
from dataclasses import dataclass, field
from typing import Optional

SAMPLE_RATE = 16000
FRAME_MS = 20
FRAME_SAMPLES = SAMPLE_RATE * FRAME_MS // 1000  # 320
FRAME_BYTES = FRAME_SAMPLES * 2  # 640

ENERGY_RATIO = 2.2
ENERGY_MARGIN = 90
NOISE_FLOOR_ALPHA = 0.05
MIN_FLOOR = 40
MAX_FLOOR = 4000
START_TRIGGER_FRAMES = 3
END_SILENCE_FRAMES = 28
PRE_ROLL_FRAMES = 6
MIN_SEGMENT_FRAMES = 8
MAX_SEGMENT_FRAMES = 1500


def _rms(frame: bytes) -> float:
    samples = array.array("h")
    samples.frombytes(frame)
    if not samples:
        return 0.0
    total = sum(s * s for s in samples)
    return (total / len(samples)) ** 0.5


@dataclass
class VADEvent:
    kind: str
    audio: bytes = b""


@dataclass
class EnergyVAD:
    _leftover: bytearray = field(default_factory=bytearray)
    _noise_floor: float = 200.0
    _in_speech: bool = False
    _speech_run: int = 0
    _silence_run: int = 0
    _pre_roll: deque = field(default_factory=lambda: deque(maxlen=PRE_ROLL_FRAMES))
    _segment: bytearray = field(default_factory=bytearray)

    def push_audio(self, chunk: bytes) -> list[VADEvent]:
        events: list[VADEvent] = []
        self._leftover.extend(chunk)
        while len(self._leftover) >= FRAME_BYTES:
            frame = bytes(self._leftover[:FRAME_BYTES])
            del self._leftover[:FRAME_BYTES]
            ev = self._process_frame(frame)
            if ev is not None:
                events.append(ev)
        return events

    def flush(self) -> Optional[VADEvent]:
        if self._in_speech and len(self._segment) >= MIN_SEGMENT_FRAMES * FRAME_BYTES:
            audio = bytes(self._segment)
            self._reset()
            return VADEvent(kind="segment_ready", audio=audio)
        self._reset()
        return None

    def _reset(self) -> None:
        self._in_speech = False
        self._speech_run = 0
        self._silence_run = 0
        self._segment = bytearray()
        self._pre_roll.clear()

    def _process_frame(self, frame: bytes) -> Optional[VADEvent]:
        energy = _rms(frame)
        threshold = self._noise_floor * ENERGY_RATIO + ENERGY_MARGIN
        is_speech = energy > threshold

        if not self._in_speech:
            self._noise_floor = (1 - NOISE_FLOOR_ALPHA) * self._noise_floor + NOISE_FLOOR_ALPHA * energy
            self._noise_floor = max(MIN_FLOOR, min(MAX_FLOOR, self._noise_floor))
            self._pre_roll.append(frame)
            self._speech_run = self._speech_run + 1 if is_speech else 0
            if self._speech_run >= START_TRIGGER_FRAMES:
                self._in_speech = True
                self._silence_run = 0
                self._segment = bytearray()
                for f in self._pre_roll:
                    self._segment.extend(f)
                self._pre_roll.clear()
            return None

        self._segment.extend(frame)
        self._silence_run = 0 if is_speech else self._silence_run + 1
        too_long = len(self._segment) // FRAME_BYTES >= MAX_SEGMENT_FRAMES
        if self._silence_run >= END_SILENCE_FRAMES or too_long:
            audio = bytes(self._segment)
            self._reset()
            if len(audio) >= MIN_SEGMENT_FRAMES * FRAME_BYTES:
                return VADEvent(kind="segment_ready", audio=audio)
        return None
