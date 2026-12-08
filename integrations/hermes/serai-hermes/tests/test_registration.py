from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from conftest import FakeContext, fake_command, write_contract


@pytest.mark.parametrize(
    "contents",
    [None, "{not-json", json.dumps({"hooks": {}}), json.dumps({"enforcement": "disabled", "hooks": {}})],
)
def test_missing_malformed_or_disabled_contract_is_dormant(
    plugin_module: Any,
    hermes_home: Path,
    contents: str | None,
) -> None:
    if contents is not None:
        (hermes_home / "serai.json").write_text(contents, encoding="utf-8")
    ctx = FakeContext()

    plugin_module.register(ctx)

    assert ctx.hooks == {}
    records = [json.loads(line) for line in (hermes_home / "serai-plugin.log").read_text().splitlines()]
    assert len(records) == 1
    assert records[0]["event"] == "dormant"


def test_runtime_attestation_key_is_required_for_activation(
    plugin_module: Any,
    hermes_home: Path,
) -> None:
    write_contract(hermes_home, {}, runtime_attestation_key="caller-forgeable")

    contract, reason = plugin_module.serai_bridge.load_contract(hermes_home)

    assert contract is None
    assert reason == "missing-or-invalid-runtime-attestation-key"


def test_register_uses_only_supported_runtime_hooks(
    plugin_module: Any,
    hermes_home: Path,
    fake_hub: Path,
) -> None:
    write_contract(
        hermes_home,
        {
            "sessionStart": fake_command(fake_hub, "allow"),
            "userPromptSubmit": fake_command(fake_hub, "allow"),
            "preToolUse": fake_command(fake_hub, "allow"),
            "postToolUse": fake_command(fake_hub, "allow"),
            "stop": fake_command(fake_hub, "allow"),
        },
    )
    ctx = FakeContext()

    plugin_module.register(ctx)

    assert set(ctx.hooks) == {
        "on_session_start",
        "pre_llm_call",
        "pre_tool_call",
        "post_tool_call",
        "pre_curator_transition",
        "post_curator_transition",
        "on_session_finalize",
    }


def test_register_never_raises_when_host_registration_fails(
    plugin_module: Any,
    hermes_home: Path,
) -> None:
    write_contract(hermes_home, {})
    ctx = FakeContext(fail=True)

    plugin_module.register(ctx)

    records = [json.loads(line) for line in (hermes_home / "serai-plugin.log").read_text().splitlines()]
    assert records[-1]["event"] == "dormant"
    assert records[-1]["reason"] == "register-error:RuntimeError"
