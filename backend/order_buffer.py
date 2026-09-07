"""Chunk-order buffer for concurrent Whisper workers."""
from __future__ import annotations

class OrderedEmitBuffer:
    """Hold finished transcript messages and release them in chunk-id order.

    Workers may complete out of order; this buffer ensures the browser only
    receives strictly increasing chunk ids (1, then 2, then 3, ...).
    """

    def __init__(self, start: int = 1):
        self._pending: dict[int, dict] = {}
        self._next = start

    def accept(self, item: dict) -> list[dict]:
        """Insert one finished item; return any messages now ready to send."""
        chunk = int(item["chunk"])
        self._pending[chunk] = item
        ready: list[dict] = []
        while self._next in self._pending:
            ready.append(self._pending.pop(self._next))
            self._next += 1
        return ready

    def flush_remaining(self) -> list[dict]:
        """Drain any leftover (should be empty on a clean shutdown)."""
        ready: list[dict] = []
        while self._next in self._pending:
            ready.append(self._pending.pop(self._next))
            self._next += 1
        return ready

