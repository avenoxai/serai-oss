"""Hermes plugin entry point for Serai governance."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

if __package__:
    from .serai_bridge import SeraiBridge, load_contract, log_dormant, resolve_hermes_home
else:
    # Pytest collects a plugin directory named ``serai-hermes`` as a standalone
    # ``__init__`` module. Hermes itself supplies a generated package namespace.
    # Supporting both keeps the copied directory independently testable.
    _PLUGIN_DIR = str(Path(__file__).resolve().parent)
    if _PLUGIN_DIR not in sys.path:
        sys.path.insert(0, _PLUGIN_DIR)
    from serai_bridge import SeraiBridge, load_contract, log_dormant, resolve_hermes_home

_ACTIVE_BRIDGES: list[SeraiBridge] = []


def register(ctx: Any) -> None:
    """Register supported Hermes hooks, remaining fully dormant without a contract."""
    home = None
    try:
        home = resolve_hermes_home()
        contract, reason = load_contract(home)
        if contract is None:
            log_dormant(home, reason)
            return
        bridge = SeraiBridge(contract)
        ctx.register_hook("on_session_start", bridge.on_session_start)
        # Hermes 0.18.2 has no transform_user_message hook. pre_llm_call is the
        # supported injection seam and keeps returned context ephemeral.
        ctx.register_hook("pre_llm_call", bridge.pre_llm_call)
        ctx.register_hook("pre_tool_call", bridge.pre_tool_call)
        ctx.register_hook("post_tool_call", bridge.post_tool_call)
        ctx.register_hook("pre_curator_transition", bridge.pre_curator_transition)
        ctx.register_hook("post_curator_transition", bridge.post_curator_transition)
        ctx.register_hook("on_session_finalize", bridge.on_session_finalize)
        _ACTIVE_BRIDGES.append(bridge)
        bridge.log.write("registered", enforcement=contract.enforcement)
    except Exception as exc:
        # Hermes swallows hook exceptions; registration must be independently safe.
        try:
            if home is not None:
                log_dormant(home, f"register-error:{type(exc).__name__}")
        except Exception:
            pass
