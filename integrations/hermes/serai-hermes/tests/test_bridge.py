from __future__ import annotations

import hashlib
import hmac
import json
import os
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from conftest import fake_command, write_contract


def make_bridge(plugin_module: Any, home: Path) -> Any:
    contract, reason = plugin_module.serai_bridge.load_contract(home)
    assert reason == "active"
    assert contract is not None
    return plugin_module.serai_bridge.SeraiBridge(contract)


@pytest.mark.parametrize(
    ("enforcement", "mode", "expected_action"),
    [
        ("binding", "allow", None),
        ("binding", "deny", "block"),
        ("binding", "ask", "approve"),
        ("advisory", "deny", None),
        ("advisory", "ask", None),
    ],
)
def test_pretool_decision_mapping(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    enforcement: str,
    mode: str,
    expected_action: str | None,
) -> None:
    write_contract(
        hermes_home,
        {"preToolUse": fake_command(fake_hub, mode)},
        enforcement=enforcement,
    )
    bridge = make_bridge(plugin_module, hermes_home)

    result = bridge.pre_tool_call(session_id="session-1", tool_name="write_file", args={"path": "x"})

    assert (result or {}).get("action") == expected_action
    if expected_action == "block":
        assert result["message"] == "policy denied"
    if expected_action == "approve":
        assert result["message"] == "approval needed"


@pytest.mark.parametrize(
    ("enforcement", "expected_action"),
    [("binding", "block"), ("advisory", None)],
)
def test_yolo_approval_degrades_by_posture(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    monkeypatch: pytest.MonkeyPatch,
    enforcement: str,
    expected_action: str | None,
) -> None:
    monkeypatch.setenv("HERMES_YOLO_MODE", "1")
    write_contract(
        hermes_home,
        {"preToolUse": fake_command(fake_hub, "ask")},
        enforcement=enforcement,
    )
    bridge = make_bridge(plugin_module, hermes_home)

    result = bridge.pre_tool_call(session_id="session-yolo", tool_name="shell_exec", args={})

    assert (result or {}).get("action") == expected_action
    if expected_action == "block":
        assert result["message"] == "approval-unavailable-yolo"


@pytest.mark.parametrize(
    ("enforcement", "mode", "expected_action"),
    [
        ("binding", "sleep:0.2", "block"),
        ("advisory", "sleep:0.2", None),
        ("binding", "malformed", "block"),
        ("advisory", "malformed", None),
    ],
)
def test_pretool_internal_failures_follow_posture(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    enforcement: str,
    mode: str,
    expected_action: str | None,
) -> None:
    write_contract(
        hermes_home,
        {"preToolUse": fake_command(fake_hub, mode)},
        enforcement=enforcement,
        timeouts={"preToolUse": 0.03},
    )
    bridge = make_bridge(plugin_module, hermes_home)

    result = bridge.pre_tool_call(session_id="session-2", tool_name="shell_exec", args={})

    assert (result or {}).get("action") == expected_action
    if expected_action == "block":
        assert result["message"] == "serai-hub-unreachable"


@pytest.mark.parametrize(
    ("mode", "expected_action"),
    [("allow", "allow"), ("ask", "defer"), ("deny", "deny")],
)
def test_curator_transition_maps_the_binding_harness_decision_even_in_advisory_mode(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    tmp_path: Path,
    mode: str,
    expected_action: str,
) -> None:
    capture = tmp_path / f"curator-{mode}.jsonl"
    write_contract(
        hermes_home,
        {"preToolUse": fake_command(fake_hub, mode, capture)},
        enforcement="advisory",
    )
    bridge = make_bridge(plugin_module, hermes_home)
    transition = {
        "transition_id": "curator-transition-1",
        "skill_name": "ancient",
        "action": "archive",
        "from_state": "active",
        "to_state": "archived",
    }

    result = bridge.pre_curator_transition(transition=transition, cwd=str(tmp_path))

    assert result["action"] == expected_action
    recorded = json.loads(capture.read_text(encoding="utf-8").splitlines()[0])["payload"]
    assert recorded["hook_event_name"] == "PreToolUse"
    assert recorded["tool_name"] == "hermes.curator.transition"
    assert recorded["tool_input"] == transition


def test_curator_transition_fails_closed_when_the_governor_is_unreachable(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
) -> None:
    write_contract(
        hermes_home,
        {"preToolUse": fake_command(fake_hub, "sleep:0.2")},
        enforcement="advisory",
        timeouts={"preToolUse": 0.03},
    )
    bridge = make_bridge(plugin_module, hermes_home)

    result = bridge.pre_curator_transition(
        transition={"transition_id": "t", "skill_name": "ancient", "action": "archive"}
    )

    assert result == {"action": "defer", "reason": "serai-hub-unreachable"}


@pytest.mark.parametrize("mode", ["empty", "context:telemetry-only"])
def test_curator_transition_requires_an_explicit_hub_decision(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    mode: str,
) -> None:
    write_contract(
        hermes_home,
        {"preToolUse": fake_command(fake_hub, mode)},
        enforcement="advisory",
    )
    bridge = make_bridge(plugin_module, hermes_home)

    result = bridge.pre_curator_transition(
        transition={"transition_id": "t-explicit", "skill_name": "ancient", "action": "archive"}
    )

    assert result == {"action": "defer", "reason": "serai-hub-unreachable"}


def test_post_curator_transition_reports_the_exact_native_result_synchronously(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    tmp_path: Path,
) -> None:
    capture = tmp_path / "curator-post.jsonl"
    write_contract(
        hermes_home,
        {"postToolUse": fake_command(fake_hub, "allow", capture)},
    )
    bridge = make_bridge(plugin_module, hermes_home)
    transition = {"transition_id": "t-post", "skill_name": "ancient", "action": "archive"}
    result = {"applied": True, "to_state": "archived"}

    bridge.post_curator_transition(
        transition=transition,
        result=result,
        cwd=str(tmp_path),
    )

    recorded = json.loads(capture.read_text(encoding="utf-8").splitlines()[0])["payload"]
    assert recorded["hook_event_name"] == "PostToolUse"
    assert recorded["tool_name"] == "hermes.curator.transition"
    assert recorded["tool_input"] == transition
    assert recorded["tool_response"] == result


def test_payload_uses_harness_fields_stdin_and_session_cwd(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    tmp_path: Path,
) -> None:
    capture = tmp_path / "pretool.jsonl"
    session_cwd = tmp_path / "session"
    session_cwd.mkdir()
    write_contract(
        hermes_home,
        {"preToolUse": fake_command(fake_hub, "allow", capture)},
    )
    bridge = make_bridge(plugin_module, hermes_home)

    result = bridge.pre_tool_call(
        session_id="session-payload",
        tool_name="write_file",
        args={"path": "notes.txt", "content": "hello"},
        cwd=str(session_cwd),
        task_id="task-1",
        tool_call_id="call-1",
        turn_id="turn-1",
        api_request_id="request-1",
    )

    assert result is None
    recorded = json.loads(capture.read_text(encoding="utf-8").splitlines()[0])
    assert recorded["cwd"] == str(session_cwd)
    attested = "\0".join((
        "PreToolUse",
        "session-payload",
        str(session_cwd),
        plugin_module.serai_bridge.NATIVE_PLUGIN_PROVENANCE,
        "",
    )).encode("utf-8")
    assert recorded["payload"] == {
        "cwd": str(session_cwd),
        "hermes": {
            "api_request_id": "request-1",
            "task_id": "task-1",
            "tool_call_id": "call-1",
            "turn_id": "turn-1",
        },
        "hook_event_name": "PreToolUse",
        "native_attestation": hmac.new(bytes.fromhex("a" * 64), attested, hashlib.sha256).hexdigest(),
        "platform": "hermes",
        "session_id": "session-payload",
        "source": "serai-hermes-plugin",
        "trigger": plugin_module.serai_bridge.NATIVE_PLUGIN_PROVENANCE,
        "tool_input": {"content": "hello", "path": "notes.txt"},
        "tool_name": "write_file",
        "tool_use_id": "call-1",
        "turn_id": "turn-1",
    }


def test_posttool_is_async_bounded_and_includes_skill_telemetry(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    tmp_path: Path,
) -> None:
    capture = tmp_path / "posttool.jsonl"
    write_contract(
        hermes_home,
        {"postToolUse": fake_command(fake_hub, "allow", capture)},
    )
    bridge = make_bridge(plugin_module, hermes_home)

    bridge.post_tool_call(
        session_id="session-skill",
        tool_name="skill_manage",
        args={"action": "create", "name": "demo"},
        result={"ok": True, "staged": True, "pending_id": "a1b2c3d4", "large": "x" * 40_000},
        status="ok",
    )
    bridge.wait_for_background()

    recorded = json.loads(capture.read_text(encoding="utf-8").splitlines()[0])["payload"]
    assert recorded["hook_event_name"] == "PostToolUse"
    assert recorded["tool_response"]["large"].endswith("...[truncated]")
    assert recorded["hermes_skill_pending_id"] == "a1b2c3d4"
    assert recorded["hermes"]["skill_telemetry"] == {
        "operation": "create",
        "skill": "demo",
        "status": "ok",
        "tool": "skill_manage",
    }


@pytest.mark.parametrize(
    "result",
    [
        {"staged": False, "pending_id": "a1b2c3d4"},
        {"staged": True, "pending_id": "../../escape"},
        {"staged": True, "pending_id": "ABCDEF12"},
        {"staged": True, "pending_id": 1234},
        "not-json",
    ],
)
def test_posttool_emits_only_valid_staged_skill_pending_ids(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    tmp_path: Path,
    result: Any,
) -> None:
    capture = tmp_path / "posttool-invalid.jsonl"
    write_contract(
        hermes_home,
        {"postToolUse": fake_command(fake_hub, "allow", capture)},
    )
    bridge = make_bridge(plugin_module, hermes_home)

    bridge.post_tool_call(
        session_id="session-skill",
        tool_name="skill_manage",
        args={"action": "create", "name": "demo"},
        result=result,
        status="ok",
    )
    bridge.wait_for_background()

    recorded = json.loads(capture.read_text(encoding="utf-8").splitlines()[0])["payload"]
    assert "hermes_skill_pending_id" not in recorded


def test_session_context_is_injected_once_through_pre_llm(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
) -> None:
    write_contract(
        hermes_home,
        {
            "sessionStart": fake_command(fake_hub, "context:bootstrap context"),
            "userPromptSubmit": fake_command(fake_hub, "context:prompt context"),
        },
    )
    bridge = make_bridge(plugin_module, hermes_home)
    bridge.on_session_start(session_id="session-context", model="model", platform="cli")

    first = bridge.pre_llm_call(session_id="session-context", user_message="hello")
    second = bridge.pre_llm_call(session_id="session-context", user_message="again")

    assert first == {"context": "bootstrap context\n\nprompt context"}
    assert second == {"context": "prompt context"}


def test_finalize_stops_session_heartbeat(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    tmp_path: Path,
) -> None:
    heartbeat_capture = tmp_path / "heartbeat.jsonl"
    stop_capture = tmp_path / "stop.jsonl"
    write_contract(
        hermes_home,
        {
            "sessionStart": fake_command(fake_hub, "allow"),
            "heartbeat": fake_command(fake_hub, "allow", heartbeat_capture),
            "stop": fake_command(fake_hub, "allow", stop_capture),
        },
        heartbeat={"enabled": True, "intervalSeconds": 0.02},
    )
    bridge = make_bridge(plugin_module, hermes_home)
    bridge.on_session_start(session_id="session-heartbeat")

    deadline = time.monotonic() + 1.5
    while time.monotonic() < deadline:
        if heartbeat_capture.exists() and len(heartbeat_capture.read_text().splitlines()) >= 2:
            break
        time.sleep(0.01)
    assert heartbeat_capture.exists()
    before = len(heartbeat_capture.read_text(encoding="utf-8").splitlines())
    assert before >= 2

    bridge.on_session_finalize(session_id="session-heartbeat", reason="shutdown")
    time.sleep(0.08)

    after = len(heartbeat_capture.read_text(encoding="utf-8").splitlines())
    assert after == before
    assert not bridge.heartbeat.is_running("session-heartbeat")
    stopped = json.loads(stop_capture.read_text(encoding="utf-8").splitlines()[0])["payload"]
    assert stopped["hook_event_name"] == "Stop"
    assert stopped["hermes"]["reason"] == "shutdown"


def test_finalize_terminates_an_inflight_slow_heartbeat_before_returning(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
    tmp_path: Path,
) -> None:
    heartbeat_capture = tmp_path / "slow-heartbeat.jsonl"
    write_contract(
        hermes_home,
        {
            "sessionStart": fake_command(fake_hub, "allow"),
            "heartbeat": fake_command(fake_hub, "sleep:5", heartbeat_capture),
            "stop": fake_command(fake_hub, "allow"),
        },
        heartbeat={"enabled": True, "intervalSeconds": 0.01},
        timeouts={"heartbeat": 2.0},
    )
    bridge = make_bridge(plugin_module, hermes_home)
    bridge.on_session_start(session_id="session-slow-heartbeat")

    deadline = time.monotonic() + 1.5
    while time.monotonic() < deadline and not heartbeat_capture.exists():
        time.sleep(0.01)
    assert heartbeat_capture.exists(), "slow fake hub never received the heartbeat"

    started = time.monotonic()
    bridge.on_session_finalize(session_id="session-slow-heartbeat", reason="shutdown")
    elapsed = time.monotonic() - started
    count_at_finalize = len(heartbeat_capture.read_text(encoding="utf-8").splitlines())
    time.sleep(0.08)

    assert elapsed < 1.0
    assert len(heartbeat_capture.read_text(encoding="utf-8").splitlines()) == count_at_finalize
    assert not any(
        thread.is_alive() and thread.name.startswith("serai-heartbeat-session-slow-heartbeat")
        for thread in threading.enumerate()
    )
    assert not bridge.heartbeat.is_running("session-slow-heartbeat")


def test_jsonl_log_rotates_once(plugin_module: Any, tmp_path: Path) -> None:
    path = tmp_path / "serai-plugin.log"
    log = plugin_module.serai_bridge.RotatingJsonlLog(path, max_bytes=300)

    for index in range(20):
        log.write("decision", index=index, detail="x" * 60)

    assert path.exists()
    assert path.with_name("serai-plugin.log.1").exists()
    assert path.stat().st_size <= 300
    assert path.with_name("serai-plugin.log.1").stat().st_size <= 300


def test_cwd_falls_back_to_process_cwd(plugin_module: Any) -> None:
    assert plugin_module.serai_bridge.SeraiBridge._cwd({"cwd": "/definitely/missing"}) == os.getcwd()
