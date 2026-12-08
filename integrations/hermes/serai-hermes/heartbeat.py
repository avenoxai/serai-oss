"""Daemon heartbeat lifecycle for the Serai Hermes plugin."""

from __future__ import annotations

import threading
from collections.abc import Callable
from dataclasses import dataclass


@dataclass
class _Heartbeat:
    stop_event: threading.Event
    thread: threading.Thread


class HeartbeatManager:
    """Run one best-effort daemon heartbeat per active Hermes session."""

    def __init__(
        self,
        interval_seconds: float,
        callback: Callable[[str, str, threading.Event], None],
        command_timeout_seconds: float,
    ) -> None:
        self._interval_seconds = max(float(interval_seconds), 0.001)
        self._command_timeout_seconds = max(float(command_timeout_seconds), 0.001)
        self._callback = callback
        self._lock = threading.RLock()
        self._heartbeats: dict[str, _Heartbeat] = {}

    def start(self, session_id: str, cwd: str) -> None:
        key = session_id or "unknown"
        with self._lock:
            current = self._heartbeats.get(key)
            if current is not None and current.thread.is_alive():
                return
            stop_event = threading.Event()
            thread = threading.Thread(
                target=self._run,
                args=(key, cwd, stop_event),
                name=f"serai-heartbeat-{key[:24]}",
                daemon=True,
            )
            self._heartbeats[key] = _Heartbeat(stop_event=stop_event, thread=thread)
            thread.start()

    def stop(self, session_id: str) -> None:
        key = session_id or "unknown"
        with self._lock:
            heartbeat = self._heartbeats.pop(key, None)
        if heartbeat is None:
            return
        heartbeat.stop_event.set()
        if heartbeat.thread is not threading.current_thread():
            heartbeat.thread.join(timeout=self._command_timeout_seconds + 0.5)

    def stop_all(self) -> None:
        with self._lock:
            keys = list(self._heartbeats)
        for key in keys:
            self.stop(key)

    def is_running(self, session_id: str) -> bool:
        key = session_id or "unknown"
        with self._lock:
            heartbeat = self._heartbeats.get(key)
            return bool(heartbeat and heartbeat.thread.is_alive())

    def _run(self, session_id: str, cwd: str, stop_event: threading.Event) -> None:
        try:
            while not stop_event.wait(self._interval_seconds):
                try:
                    self._callback(session_id, cwd, stop_event)
                except Exception:
                    # Hermes must never inherit a heartbeat failure.
                    continue
        finally:
            with self._lock:
                heartbeat = self._heartbeats.get(session_id)
                if heartbeat is not None and heartbeat.stop_event is stop_event:
                    self._heartbeats.pop(session_id, None)
