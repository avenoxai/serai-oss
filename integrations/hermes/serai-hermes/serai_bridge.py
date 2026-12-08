"""Stdlib-only bridge from Hermes plugin hooks to the Serai harness contract."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import shlex
import subprocess
import threading
import time
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

if __package__:
    from .heartbeat import HeartbeatManager
else:
    from heartbeat import HeartbeatManager

MAX_JSON_DEPTH = 6
MAX_JSON_ITEMS = 64
MAX_JSON_NODES = 768
MAX_JSON_STRING = 16_384
MAX_HUB_OUTPUT = 1_048_576
MAX_LOG_BYTES = 1_048_576
MAX_LOG_LINE = 32_768
TRUNCATED = "...[truncated]"
TRUTHY = {"1", "true", "yes", "on"}
NATIVE_PLUGIN_PROVENANCE = "serai.plugin.native/serai-hermes@1"

DEFAULT_TIMEOUTS = {
    "sessionStart": 10.0,
    "userPromptSubmit": 10.0,
    "postToolUse": 10.0,
    "stop": 10.0,
    "heartbeat": 30.0,
}

TIMEOUT_ALIASES = {
    "sessionStart": ("sessionStart", "session_start"),
    "userPromptSubmit": ("userPromptSubmit", "prompt", "user_prompt_submit"),
    "preToolUse": ("preToolUse", "preTool", "pre_tool_use"),
    "postToolUse": ("postToolUse", "postTool", "post_tool_use"),
    "stop": ("stop",),
    "heartbeat": ("heartbeat",),
}


def _bounded(value: Any, depth: int = 0, budget: list[int] | None = None) -> Any:
    """Convert arbitrary hook values to bounded JSON-safe data."""
    if budget is None:
        budget = [MAX_JSON_NODES]
    if budget[0] <= 0:
        return TRUNCATED
    budget[0] -= 1
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value if len(value) <= MAX_JSON_STRING else value[:MAX_JSON_STRING] + TRUNCATED
    if depth >= MAX_JSON_DEPTH:
        try:
            rendered = repr(value)
        except Exception:
            rendered = "<unrepresentable>"
        return _bounded(rendered, depth + 1, budget)
    if isinstance(value, Mapping):
        result: dict[str, Any] = {}
        for index, (key, item) in enumerate(value.items()):
            if index >= MAX_JSON_ITEMS:
                result[TRUNCATED] = True
                break
            result[str(key)[:256]] = _bounded(item, depth + 1, budget)
        return result
    if isinstance(value, (list, tuple, set)):
        result = []
        for index, item in enumerate(value):
            if index >= MAX_JSON_ITEMS:
                result.append(TRUNCATED)
                break
            result.append(_bounded(item, depth + 1, budget))
        return result
    try:
        rendered = repr(value)
    except Exception:
        rendered = "<unrepresentable>"
    return _bounded(rendered, depth + 1, budget)


def _safe_text(value: Any, limit: int = 4096) -> str:
    try:
        text = value if isinstance(value, str) else str(value or "")
    except Exception:
        text = "<unrepresentable>"
    text = text.replace("\x00", "").strip()
    return text if len(text) <= limit else text[:limit] + TRUNCATED


def _staged_skill_pending_id(result: Any) -> str:
    body = result
    if isinstance(body, str):
        try:
            body = json.loads(body)
        except json.JSONDecodeError:
            return ""
    if not isinstance(body, Mapping) or body.get("staged") is not True:
        return ""
    pending_id = body.get("pending_id")
    if not isinstance(pending_id, str) or len(pending_id) != 8:
        return ""
    return pending_id if all(char in "0123456789abcdef" for char in pending_id) else ""


def resolve_hermes_home() -> Path:
    configured = os.environ.get("HERMES_HOME")
    if configured:
        return Path(configured).expanduser()
    return Path.home() / ".hermes"


class RotatingJsonlLog:
    """Append-only JSONL diagnostics with a single 1 MB rotation."""

    def __init__(self, path: Path, max_bytes: int = MAX_LOG_BYTES) -> None:
        self.path = path
        self.max_bytes = max(256, int(max_bytes))
        self._lock = threading.RLock()

    def write(self, event: str, **fields: Any) -> None:
        record = {
            "ts": round(time.time(), 3),
            "event": _safe_text(event, 128),
            **{key: _bounded(value) for key, value in fields.items()},
        }
        line = json.dumps(record, ensure_ascii=True, separators=(",", ":"))
        if len(line) > MAX_LOG_LINE:
            line = json.dumps(
                {"ts": record["ts"], "event": record["event"], "detail": TRUNCATED},
                separators=(",", ":"),
            )
        data = (line + "\n").encode("utf-8")
        try:
            with self._lock:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                current_size = self.path.stat().st_size if self.path.exists() else 0
                if current_size + len(data) > self.max_bytes:
                    rotated = self.path.with_name(self.path.name + ".1")
                    if rotated.exists():
                        rotated.unlink()
                    if self.path.exists():
                        os.replace(self.path, rotated)
                with self.path.open("ab") as handle:
                    handle.write(data)
        except OSError:
            # Diagnostics must never break a Hermes hook.
            return


@dataclass(frozen=True)
class Contract:
    home: Path
    enforcement: str
    hooks: dict[str, str]
    timeouts: dict[str, float]
    heartbeat_enabled: bool
    heartbeat_interval: float
    runtime_attestation_key: bytes

    def timeout_for(self, hook_key: str) -> float:
        if hook_key == "preToolUse":
            default = 15.0 if self.enforcement == "binding" else 5.0
        else:
            default = DEFAULT_TIMEOUTS.get(hook_key, 10.0)
        for alias in TIMEOUT_ALIASES.get(hook_key, (hook_key,)):
            value = self.timeouts.get(alias)
            if value is not None:
                return value
        return default


@dataclass(frozen=True)
class Execution:
    returncode: int
    stdout: str
    stderr: str


class BridgeError(RuntimeError):
    pass


def load_contract(home: Path) -> tuple[Contract | None, str]:
    path = home / "serai.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None, "missing-config"
    except (OSError, UnicodeError, json.JSONDecodeError):
        return None, "malformed-config"
    if not isinstance(raw, dict):
        return None, "malformed-config"
    enforcement = raw.get("enforcement")
    if enforcement == "disabled":
        return None, "disabled"
    if enforcement not in {"advisory", "binding"}:
        return None, "missing-or-invalid-enforcement"
    hooks_raw = raw.get("hooks")
    if not isinstance(hooks_raw, dict):
        return None, "missing-or-invalid-hooks"
    hooks = {
        key: value.strip()
        for key, value in hooks_raw.items()
        if isinstance(key, str) and isinstance(value, str) and value.strip()
    }
    required_hooks = {"sessionStart", "userPromptSubmit", "preToolUse", "postToolUse", "stop"}
    if not required_hooks.issubset(hooks):
        return None, "missing-required-hooks"
    timeouts_raw = raw.get("timeouts", {})
    if not isinstance(timeouts_raw, dict):
        return None, "malformed-timeouts"
    timeouts: dict[str, float] = {}
    for key, value in timeouts_raw.items():
        if isinstance(key, str) and isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            timeouts[key] = float(value)
    heartbeat_raw = raw.get("heartbeat", {})
    if heartbeat_raw is None:
        heartbeat_raw = {}
    if not isinstance(heartbeat_raw, dict):
        return None, "malformed-heartbeat"
    heartbeat_enabled_raw = heartbeat_raw.get("enabled", True)
    if not isinstance(heartbeat_enabled_raw, bool):
        return None, "malformed-heartbeat"
    heartbeat_enabled = heartbeat_enabled_raw
    interval = heartbeat_raw.get("intervalSeconds", 60)
    if not isinstance(interval, (int, float)) or isinstance(interval, bool) or interval <= 0:
        return None, "malformed-heartbeat"
    if heartbeat_enabled and "heartbeat" not in hooks:
        return None, "missing-heartbeat-hook"
    runtime_attestation_key = raw.get("runtimeAttestationKey")
    if (
        not isinstance(runtime_attestation_key, str)
        or len(runtime_attestation_key) != 64
        or any(char not in "0123456789abcdef" for char in runtime_attestation_key)
    ):
        return None, "missing-or-invalid-runtime-attestation-key"
    return (
        Contract(
            home=home,
            enforcement=enforcement,
            hooks=hooks,
            timeouts=timeouts,
            heartbeat_enabled=heartbeat_enabled,
            heartbeat_interval=float(interval),
            runtime_attestation_key=bytes.fromhex(runtime_attestation_key),
        ),
        "active",
    )


def log_dormant(home: Path, reason: str) -> None:
    RotatingJsonlLog(home / "serai-plugin.log").write("dormant", reason=reason)


class SeraiBridge:
    """Thread-safe implementation of the Hermes-to-Serai hook mapping."""

    def __init__(self, contract: Contract) -> None:
        self.contract = contract
        self.log = RotatingJsonlLog(contract.home / "serai-plugin.log")
        self._lock = threading.RLock()
        self._pending_context: dict[str, list[str]] = {}
        self._background: set[threading.Thread] = set()
        self.heartbeat = HeartbeatManager(
            contract.heartbeat_interval,
            self._heartbeat,
            contract.timeout_for("heartbeat"),
        )

    def on_session_start(self, **kwargs: Any) -> None:
        session_id = _safe_text(kwargs.get("session_id"), 256)
        cwd = ""
        try:
            cwd = self._cwd(kwargs)
            payload = self._payload("SessionStart", kwargs, cwd=cwd)
            execution = self._execute("sessionStart", payload, cwd)
            context = self._context_from_output(execution.stdout)
            if context:
                self._queue_context(session_id, context)
            self.log.write("session-start", session_id=session_id, status="ok")
        except Exception as exc:
            self.log.write("session-start-degraded", session_id=session_id, error=type(exc).__name__)
        if self.contract.heartbeat_enabled and self.contract.hooks.get("heartbeat") and cwd:
            try:
                self.heartbeat.start(session_id, cwd)
            except Exception as exc:
                self.log.write("heartbeat-start-degraded", session_id=session_id, error=type(exc).__name__)

    def pre_llm_call(self, **kwargs: Any) -> dict[str, str] | None:
        session_id = _safe_text(kwargs.get("session_id"), 256)
        contexts = self._take_context(session_id)
        if self.contract.hooks.get("userPromptSubmit"):
            try:
                cwd = self._cwd(kwargs)
                payload = self._payload("UserPromptSubmit", kwargs, cwd=cwd)
                execution = self._execute("userPromptSubmit", payload, cwd)
                context = self._context_from_output(execution.stdout)
                if context:
                    contexts.append(context)
                self.log.write("prompt", session_id=session_id, status="ok", injectable=bool(context))
            except Exception as exc:
                self.log.write("prompt-degraded", session_id=session_id, error=type(exc).__name__)
        if not contexts:
            return None
        return {"context": "\n\n".join(contexts)}

    def pre_tool_call(self, **kwargs: Any) -> dict[str, str] | None:
        session_id = _safe_text(kwargs.get("session_id"), 256)
        tool_name = _safe_text(kwargs.get("tool_name"), 256)
        try:
            cwd = self._cwd(kwargs)
            payload = self._payload("PreToolUse", kwargs, cwd=cwd)
            execution = self._execute("preToolUse", payload, cwd, allow_exit_two=True)
            parsed = self._parse_pretool(execution)
            context = parsed.get("context")
            if isinstance(context, str) and context:
                self._queue_context(session_id, context)
            permission = parsed["permission"]
            reason = _safe_text(parsed.get("reason") or "Serai policy decision", 4096)
            if permission == "allow":
                self.log.write("pretool-decision", session_id=session_id, tool=tool_name, decision="allow")
                return None
            if self.contract.enforcement == "advisory":
                self.log.write(
                    "pretool-decision",
                    session_id=session_id,
                    tool=tool_name,
                    decision=f"{permission}-record-only",
                )
                return None
            if permission == "ask":
                if self._yolo_active():
                    self.log.write(
                        "pretool-decision",
                        session_id=session_id,
                        tool=tool_name,
                        decision="block",
                        reason="approval-unavailable-yolo",
                    )
                    return self._block("approval-unavailable-yolo")
                self.log.write("pretool-decision", session_id=session_id, tool=tool_name, decision="approve")
                return {"action": "approve", "message": reason, "reason": reason}
            self.log.write("pretool-decision", session_id=session_id, tool=tool_name, decision="block")
            return self._block(reason)
        except Exception as exc:
            self.log.write(
                "pretool-degraded",
                session_id=session_id,
                tool=tool_name,
                enforcement=self.contract.enforcement,
                error=type(exc).__name__,
            )
            if self.contract.enforcement == "binding":
                return self._block("serai-hub-unreachable")
            return None

    def post_tool_call(self, **kwargs: Any) -> None:
        session_id = _safe_text(kwargs.get("session_id"), 256)
        try:
            cwd = self._cwd(kwargs)
            payload = self._payload("PostToolUse", kwargs, cwd=cwd)
            self._launch_background("postToolUse", payload, cwd)
        except Exception as exc:
            self.log.write("posttool-degraded", session_id=session_id, error=type(exc).__name__)

    def pre_curator_transition(self, **kwargs: Any) -> dict[str, str]:
        """Synchronously govern a native Curator transition through PreToolUse.

        Lifecycle authority is binding even when ordinary tool enforcement is
        advisory: an archive cannot silently fail open because the Hub is down.
        Hermes remains both scheduler and mutator; this callback only returns a
        decision over the proposed transition.
        """
        transition = kwargs.get("transition")
        if not isinstance(transition, Mapping):
            return {"action": "deny", "reason": "malformed curator transition"}
        transition_id = _safe_text(transition.get("transition_id"), 256)
        request = {
            **kwargs,
            "session_id": _safe_text(kwargs.get("session_id") or f"curator:{transition_id}", 256),
            "tool_name": "hermes.curator.transition",
            "args": dict(transition),
            "tool_call_id": transition_id,
        }
        try:
            cwd = self._cwd(request)
            payload = self._payload("PreToolUse", request, cwd=cwd)
            parsed = self._parse_pretool(
                self._execute("preToolUse", payload, cwd, allow_exit_two=True),
                require_explicit_decision=True,
            )
            permission = parsed["permission"]
            reason = _safe_text(parsed.get("reason") or "Serai lifecycle decision", 4096)
            action = {"allow": "allow", "ask": "defer", "deny": "deny"}[permission]
            self.log.write(
                "curator-transition-decision",
                transition_id=transition_id,
                skill=_safe_text(transition.get("skill_name"), 256),
                decision=action,
            )
            return {"action": action, "reason": reason}
        except Exception as exc:
            self.log.write(
                "curator-transition-degraded",
                transition_id=transition_id,
                error=type(exc).__name__,
            )
            return {"action": "defer", "reason": "serai-hub-unreachable"}

    def post_curator_transition(self, **kwargs: Any) -> None:
        """Persist the exact native result before the Curator run moves on."""
        transition = kwargs.get("transition")
        result = kwargs.get("result")
        if not isinstance(transition, Mapping) or not isinstance(result, Mapping):
            return
        transition_id = _safe_text(transition.get("transition_id"), 256)
        request = {
            **kwargs,
            "session_id": _safe_text(kwargs.get("session_id") or f"curator:{transition_id}", 256),
            "tool_name": "hermes.curator.transition",
            "args": dict(transition),
            "result": dict(result),
            "status": "ok" if result.get("applied") is True else "error",
            "tool_call_id": transition_id,
        }
        try:
            cwd = self._cwd(request)
            self._execute("postToolUse", self._payload("PostToolUse", request, cwd=cwd), cwd)
            self.log.write("curator-transition-result", transition_id=transition_id, status="ok")
        except Exception as exc:
            self.log.write(
                "curator-transition-result-degraded",
                transition_id=transition_id,
                error=type(exc).__name__,
            )

    def on_session_finalize(self, **kwargs: Any) -> None:
        session_id = _safe_text(kwargs.get("session_id"), 256)
        try:
            self.heartbeat.stop(session_id)
        except Exception as exc:
            self.log.write("heartbeat-stop-degraded", session_id=session_id, error=type(exc).__name__)
        with self._lock:
            self._pending_context.pop(session_id, None)
        try:
            cwd = self._cwd(kwargs)
            payload = self._payload("Stop", kwargs, cwd=cwd)
            self._execute("stop", payload, cwd)
            self.log.write("session-finalize", session_id=session_id, status="ok")
        except Exception as exc:
            self.log.write("session-finalize-degraded", session_id=session_id, error=type(exc).__name__)

    def wait_for_background(self, timeout: float = 2.0) -> None:
        deadline = time.monotonic() + max(timeout, 0)
        while True:
            with self._lock:
                threads = list(self._background)
            if not threads or time.monotonic() >= deadline:
                return
            for thread in threads:
                thread.join(timeout=min(0.05, max(0.0, deadline - time.monotonic())))

    def _heartbeat(self, session_id: str, cwd: str, stop_event: threading.Event) -> None:
        payload = self._payload(
            "Heartbeat",
            {"session_id": session_id, "platform": "hermes"},
            cwd=cwd,
        )
        try:
            self._execute("heartbeat", payload, cwd, cancel_event=stop_event)
            self.log.write("heartbeat", session_id=session_id, status="ok")
        except Exception as exc:
            self.log.write("heartbeat-degraded", session_id=session_id, error=type(exc).__name__)

    def _execute(
        self,
        hook_key: str,
        payload: dict[str, Any],
        cwd: str,
        *,
        allow_exit_two: bool = False,
        cancel_event: threading.Event | None = None,
    ) -> Execution:
        command = self.contract.hooks.get(hook_key)
        if not command:
            raise BridgeError(f"missing command for {hook_key}")
        try:
            argv = shlex.split(command)
        except ValueError as exc:
            raise BridgeError("malformed command") from exc
        if not argv:
            raise BridgeError("empty command")
        encoded_payload = json.dumps(payload, ensure_ascii=True, separators=(",", ":"))
        timeout = self.contract.timeout_for(hook_key)
        try:
            if cancel_event is None:
                completed = subprocess.run(
                    argv,
                    input=encoded_payload,
                    text=True,
                    capture_output=True,
                    cwd=cwd,
                    timeout=timeout,
                    check=False,
                    shell=False,
                )
            else:
                completed = self._run_cancellable(argv, encoded_payload, cwd, timeout, cancel_event)
        except (OSError, subprocess.SubprocessError) as exc:
            raise BridgeError("hub execution failed") from exc
        stdout = completed.stdout or ""
        stderr = completed.stderr or ""
        if len(stdout) > MAX_HUB_OUTPUT or len(stderr) > MAX_HUB_OUTPUT:
            raise BridgeError("hub output exceeded limit")
        if completed.returncode not in {0, 2}:
            raise BridgeError(f"hub exited {completed.returncode}")
        if completed.returncode == 2 and not allow_exit_two:
            raise BridgeError("hub observer command denied")
        return Execution(completed.returncode, stdout, stderr)

    @staticmethod
    def _run_cancellable(
        argv: list[str],
        encoded_payload: str,
        cwd: str,
        timeout: float,
        cancel_event: threading.Event,
    ) -> subprocess.CompletedProcess[str]:
        process = subprocess.Popen(
            argv,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=cwd,
            shell=False,
        )
        deadline = time.monotonic() + timeout
        pending_input: str | None = encoded_payload
        while True:
            if cancel_event.is_set():
                process.terminate()
                try:
                    process.communicate(timeout=0.25)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.communicate()
                raise BridgeError("hub execution cancelled")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                process.kill()
                process.communicate()
                raise subprocess.TimeoutExpired(argv, timeout)
            try:
                stdout, stderr = process.communicate(
                    input=pending_input,
                    timeout=min(0.05, remaining),
                )
                return subprocess.CompletedProcess(argv, process.returncode, stdout, stderr)
            except subprocess.TimeoutExpired:
                pending_input = None

    def _launch_background(self, hook_key: str, payload: dict[str, Any], cwd: str) -> None:
        def run() -> None:
            try:
                self._execute(hook_key, payload, cwd)
                self.log.write("posttool", session_id=payload.get("session_id", ""), status="ok")
            except Exception as exc:
                self.log.write(
                    "posttool-degraded",
                    session_id=payload.get("session_id", ""),
                    error=type(exc).__name__,
                )
            finally:
                with self._lock:
                    self._background.discard(threading.current_thread())

        thread = threading.Thread(target=run, name="serai-post-tool", daemon=True)
        with self._lock:
            self._background.add(thread)
        thread.start()

    def _parse_pretool(
        self,
        execution: Execution,
        *,
        require_explicit_decision: bool = False,
    ) -> dict[str, str]:
        raw = execution.stdout.strip()
        if not raw:
            if execution.returncode == 2:
                return {"permission": "deny", "reason": _safe_text(execution.stderr) or "Serai denied tool call"}
            if require_explicit_decision:
                raise BridgeError("missing explicit hub decision")
            return {"permission": "allow"}
        try:
            body = json.loads(raw)
        except json.JSONDecodeError as exc:
            if execution.returncode == 2:
                return {"permission": "deny", "reason": _safe_text(execution.stderr) or "Serai denied tool call"}
            raise BridgeError("malformed hub output") from exc
        if not isinstance(body, dict):
            raise BridgeError("malformed hub output")
        specific = body.get("hookSpecificOutput")
        if not isinstance(specific, dict):
            raise BridgeError("missing Hermes decision envelope")
        permission = specific.get("permissionDecision")
        context = specific.get("additionalContext")
        if permission not in {"allow", "deny", "ask", None}:
            raise BridgeError("unknown hub decision")
        if execution.returncode == 2:
            permission = "deny"
        elif permission is None:
            if require_explicit_decision:
                raise BridgeError("missing explicit hub decision")
            permission = "allow" if context else None
        if permission is None:
            raise BridgeError("missing hub decision")
        result = {
            "permission": permission,
            "reason": _safe_text(specific.get("permissionDecisionReason") or execution.stderr),
        }
        if isinstance(context, str) and context.strip():
            result["context"] = _safe_text(context, MAX_JSON_STRING)
        return result

    @staticmethod
    def _context_from_output(stdout: str) -> str:
        raw = stdout.strip()
        if not raw:
            return ""
        if len(raw) > MAX_HUB_OUTPUT:
            raise BridgeError("hub output exceeded limit")
        try:
            body = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise BridgeError("malformed hub output") from exc
        if not isinstance(body, dict):
            return ""
        specific = body.get("hookSpecificOutput")
        if isinstance(specific, dict) and isinstance(specific.get("additionalContext"), str):
            return _safe_text(specific["additionalContext"], MAX_JSON_STRING)
        if isinstance(body.get("additionalContext"), str):
            return _safe_text(body["additionalContext"], MAX_JSON_STRING)
        if isinstance(body.get("context"), str):
            return _safe_text(body["context"], MAX_JSON_STRING)
        return ""

    @staticmethod
    def _yolo_active() -> bool:
        if os.environ.get("HERMES_YOLO_MODE", "").strip().lower() in TRUTHY:
            return True
        try:
            from tools.approval import is_current_session_yolo_enabled

            return bool(is_current_session_yolo_enabled())
        except Exception:
            return False

    @staticmethod
    def _block(reason: str) -> dict[str, str]:
        # Hermes 0.18.2 consumes `message`; `reason` preserves the Serai envelope
        # vocabulary for diagnostics and forward-compatible hosts.
        return {"action": "block", "message": reason, "reason": reason}

    def _queue_context(self, session_id: str, context: str) -> None:
        if not context:
            return
        with self._lock:
            self._pending_context.setdefault(session_id, []).append(context)

    def _take_context(self, session_id: str) -> list[str]:
        with self._lock:
            return self._pending_context.pop(session_id, [])

    @staticmethod
    def _cwd(kwargs: Mapping[str, Any]) -> str:
        candidate = kwargs.get("cwd")
        if isinstance(candidate, str) and candidate and os.path.isdir(candidate):
            return candidate
        return os.getcwd()

    def _payload(self, event_name: str, kwargs: Mapping[str, Any], *, cwd: str) -> dict[str, Any]:
        session_id = _safe_text(kwargs.get("session_id"), 256)
        tool_name = _safe_text(kwargs.get("tool_name"), 256)
        tool_input = kwargs.get("args") if isinstance(kwargs.get("args"), Mapping) else kwargs.get("tool_input", {})
        result = kwargs.get("result")
        payload: dict[str, Any] = {
            "hook_event_name": event_name,
            "session_id": session_id,
            "cwd": cwd,
            "platform": _safe_text(kwargs.get("platform") or "hermes", 512),
            "source": "serai-hermes-plugin",
            "trigger": NATIVE_PLUGIN_PROVENANCE,
        }
        probe_nonce = _safe_text(os.environ.get("SERAI_PROBE_NONCE"), 256)
        attested = "\0".join((event_name, session_id, cwd, NATIVE_PLUGIN_PROVENANCE, probe_nonce)).encode("utf-8")
        payload["native_attestation"] = hmac.new(
            self.contract.runtime_attestation_key,
            attested,
            hashlib.sha256,
        ).hexdigest()
        if tool_name:
            payload["tool_name"] = tool_name
            payload["tool_input"] = _bounded(tool_input)
        if result is not None:
            bounded_result = _bounded(result)
            payload["tool_response"] = bounded_result
            payload["result"] = bounded_result
        prompt = kwargs.get("user_message")
        if isinstance(prompt, str):
            payload["prompt"] = _safe_text(prompt, MAX_JSON_STRING)
        for source, target in (
            ("turn_id", "turn_id"),
            ("tool_call_id", "tool_use_id"),
            ("model", "model"),
        ):
            value = kwargs.get(source)
            if isinstance(value, str) and value:
                payload[target] = _safe_text(value, 512)
        extras = {
            key: kwargs[key]
            for key in (
                "task_id",
                "tool_call_id",
                "turn_id",
                "api_request_id",
                "duration_ms",
                "status",
                "error_type",
                "error_message",
                "middleware_trace",
                "is_first_turn",
                "sender_id",
                "reason",
            )
            if key in kwargs
        }
        if tool_name in {"skill_view", "skill_manage"}:
            args = tool_input if isinstance(tool_input, Mapping) else {}
            extras["skill_telemetry"] = {
                "tool": tool_name,
                "operation": args.get("action") or args.get("operation") or tool_name,
                "skill": args.get("name") or args.get("skill") or args.get("skill_name"),
                "status": kwargs.get("status"),
            }
        if event_name == "PostToolUse" and tool_name == "skill_manage":
            pending_id = _staged_skill_pending_id(result)
            if pending_id:
                payload["hermes_skill_pending_id"] = pending_id
        payload["hermes"] = _bounded(extras)
        return payload
