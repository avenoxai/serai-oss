from __future__ import annotations

import importlib.util
import json
import shlex
import sys
from pathlib import Path
from typing import Any

import pytest


PLUGIN_ROOT = Path(__file__).resolve().parents[1]
PACKAGE_NAME = "serai_hermes_testplugin"


def _load_plugin() -> Any:
    existing = sys.modules.get(PACKAGE_NAME)
    if existing is not None:
        return existing
    spec = importlib.util.spec_from_file_location(
        PACKAGE_NAME,
        PLUGIN_ROOT / "__init__.py",
        submodule_search_locations=[str(PLUGIN_ROOT)],
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[PACKAGE_NAME] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="session")
def plugin_module() -> Any:
    return _load_plugin()


@pytest.fixture
def hermes_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp_path / "hermes-home"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.delenv("HERMES_YOLO_MODE", raising=False)
    return home


@pytest.fixture
def fake_hub(tmp_path: Path) -> Path:
    script = tmp_path / "fake_hub.py"
    script.write_text(
        """#!/usr/bin/env python3
import json
import os
import pathlib
import sys
import time

mode = sys.argv[1]
capture = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] != "-" else None
payload = json.load(sys.stdin)
if capture is not None:
    with capture.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps({"payload": payload, "cwd": os.getcwd()}, sort_keys=True) + "\\n")

if mode.startswith("sleep:"):
    time.sleep(float(mode.split(":", 1)[1]))
elif mode == "malformed":
    print("not-json")
elif mode == "allow":
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "allow",
        "permissionDecisionReason": "policy allowed",
        "requiredAction": "none",
        "category": "governed-allow"
    }}))
elif mode == "deny":
    # Exact renderHermesPreTool shape from harness-enforcement.ts:1574-1604.
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": "policy denied",
        "requiredAction": "none",
        "category": "governed-block"
    }}))
    raise SystemExit(2)
elif mode == "ask":
    # Exact renderHermesPreTool shape from harness-enforcement.ts:1574-1604.
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "ask",
        "permissionDecisionReason": "approval needed",
        "requiredAction": "request_approval",
        "category": "needs-approval",
        "recovery": {"command": "hub approval-request", "retryCommand": "hub invoke-tool"}
    }}))
elif mode.startswith("context:"):
    value = mode.split(":", 1)[1]
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": payload.get("hook_event_name", "SessionStart"),
        "additionalContext": value
    }}))
elif mode == "empty":
    pass
""",
        encoding="utf-8",
    )
    script.chmod(0o755)
    return script


def fake_command(fake_hub: Path, mode: str, capture: Path | None = None) -> str:
    parts = [sys.executable, str(fake_hub), mode, str(capture) if capture else "-"]
    return " ".join(shlex.quote(part) for part in parts)


def write_contract(
    home: Path,
    hooks: dict[str, str],
    *,
    enforcement: str = "binding",
    timeouts: dict[str, float] | None = None,
    heartbeat: dict[str, Any] | None = None,
    runtime_attestation_key: str = "a" * 64,
) -> None:
    complete_hooks = {
        "sessionStart": hooks.get("sessionStart", fake_command_placeholder()),
        "userPromptSubmit": hooks.get("userPromptSubmit", fake_command_placeholder()),
        "preToolUse": hooks.get("preToolUse", fake_command_placeholder()),
        "postToolUse": hooks.get("postToolUse", fake_command_placeholder()),
        "stop": hooks.get("stop", fake_command_placeholder()),
        **hooks,
    }
    body = {
        "surface": "hermes",
        "enforcement": enforcement,
        "hooks": complete_hooks,
        "heartbeat": heartbeat if heartbeat is not None else {"enabled": False, "intervalSeconds": 60},
        "runtimeAttestationKey": runtime_attestation_key,
    }
    if timeouts is not None:
        body["timeouts"] = timeouts
    (home / "serai.json").write_text(json.dumps(body), encoding="utf-8")


def fake_command_placeholder() -> str:
    """Valid command shape for hooks a focused unit test never invokes."""
    return f"{shlex.quote(sys.executable)} -c {shlex.quote('import sys; sys.stdin.read()')}"


class FakeContext:
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.hooks: dict[str, Any] = {}

    def register_hook(self, name: str, callback: Any) -> None:
        if self.fail:
            raise RuntimeError("registration failed")
        self.hooks[name] = callback
