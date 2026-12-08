"""Fail-closed attestation for the reviewed Hermes governance seam.

Compatibility is intentionally narrow: the four parsed modules must be
AST-equivalent to the reviewed tree at ``666ba0ccf``.  Canonicalization removes
only source locations, comments, formatting, and empty parser-version fields;
bindings, call targets, literals, predicates, and control flow remain hashed.
The inspected checkout is never imported or executed.
"""

from __future__ import annotations

import ast
import hashlib
import json
from typing import Any


REVIEWED_HERMES_COMMIT = "666ba0ccfde769dffbf32a2cd0980e8d29d640f0"
REVIEWED_MODULE_AST_SHA256 = {
    "manager": "a0f3e491e590f05a2a5137a4efde4d4faea98b8078b60dea33448bff70993792",
    "provenance": "1ab3ea36bb1b70c0e3a1b38ef227646978790d1875b21eb51e31384ae07b67a0",
    "plugins": "8854082c203b7872ff021fbae5e9acd05f6d0f9d0a066d705ea8d4b4d4fe189f",
    "curator": "99b44b4b89af1acbbfe7eaff282d92dceede709d0a31b7a457f2c0cd869cf3a8",
}

PROTECTED_BINDINGS = {
    "manager": {
        "_skill_gate_bypass": "assignment",
        "_capture_skill_write_precondition": "function",
        "_pending_precondition_error": "function",
        "apply_skill_pending": "function",
        "skill_manage": "function",
    },
    "provenance": {
        "_write_origin": "assignment",
        "set_current_write_origin": "function",
        "reset_current_write_origin": "function",
        "get_current_write_origin": "function",
    },
    "plugins": {
        "VALID_HOOKS": "assignment",
        "PluginManager": "class",
        "invoke_hook": "function",
        "invoke_hook_strict": "function",
        "has_hook": "function",
    },
    "curator": {
        "_lifecycle_governor_required": "function",
        "_pre_curator_transition": "function",
        "_post_curator_transition": "function",
        "_apply_governed_transition": "function",
        "apply_automatic_transitions": "function",
    },
}


class ProbeAssertionError(AssertionError):
    """Expected incompatibility with a concise, source-free diagnostic."""


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ProbeAssertionError(message)


def _canonical(value: Any) -> Any:
    if isinstance(value, ast.AST):
        fields: list[list[Any]] = []
        for name, child in ast.iter_fields(value):
            # Python 3.12 added empty type_params to several nodes.  Omitting
            # only the empty compatibility field keeps 3.9+ fingerprints stable
            # while rejecting any source that actually declares type params.
            if name == "type_params" and child == []:
                continue
            fields.append([name, _canonical(child)])
        return ["ast", value.__class__.__name__, fields]
    if isinstance(value, list):
        return ["list", [_canonical(item) for item in value]]
    if isinstance(value, tuple):
        return ["tuple", [_canonical(item) for item in value]]
    if isinstance(value, bytes):
        return ["bytes", value.hex()]
    if isinstance(value, complex):
        return ["complex", repr(value)]
    if value is Ellipsis:
        return ["ellipsis"]
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    raise ProbeAssertionError(f"unsupported AST value type: {type(value).__name__}")


def normalized_ast_sha256(module: ast.Module) -> str:
    encoded = json.dumps(
        _canonical(module),
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _bound_names(statement: ast.stmt) -> set[str]:
    names: set[str] = set()

    def collect(target: ast.AST) -> None:
        if isinstance(target, ast.Name):
            names.add(target.id)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for element in target.elts:
                collect(element)

    if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        names.add(statement.name)
    elif isinstance(statement, ast.Assign):
        for target in statement.targets:
            collect(target)
    elif isinstance(statement, (ast.AnnAssign, ast.AugAssign)):
        collect(statement.target)
    elif isinstance(statement, (ast.Import, ast.ImportFrom)):
        for alias in statement.names:
            names.add(alias.asname or alias.name.split(".", 1)[0])
    return names


def _binding_kind(statement: ast.stmt, name: str) -> str | None:
    if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)) and statement.name == name:
        return "function"
    if isinstance(statement, ast.ClassDef) and statement.name == name:
        return "class"
    if name in _bound_names(statement):
        return "assignment"
    return None


def _verify_protected_bindings(module_name: str, module: ast.Module) -> None:
    for name, expected_kind in PROTECTED_BINDINGS[module_name].items():
        bindings = [
            kind
            for statement in module.body
            for kind in [_binding_kind(statement, name)]
            if kind is not None
        ]
        require(
            bindings == [expected_kind],
            f"{module_name}.{name} must have one unrebound {expected_kind} binding",
        )


def _reject_obvious_top_level_failure(module_name: str, module: ast.Module) -> None:
    for statement in module.body:
        require(
            not isinstance(statement, (ast.Raise, ast.Assert)),
            f"{module_name} contains a guaranteed top-level failure",
        )
        if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call):
            function = statement.value.func
            require(
                not (isinstance(function, ast.Name) and function.id in {"eval", "exec", "__import__"}),
                f"{module_name} contains dynamic top-level execution",
            )


def attest_reviewed_hermes_seam(modules: dict[str, ast.Module]) -> dict[str, str]:
    require(
        set(modules) == set(REVIEWED_MODULE_AST_SHA256),
        "reviewed Hermes seam module set is incomplete",
    )
    observed: dict[str, str] = {}
    for module_name, expected in REVIEWED_MODULE_AST_SHA256.items():
        module = modules[module_name]
        _reject_obvious_top_level_failure(module_name, module)
        _verify_protected_bindings(module_name, module)
        fingerprint = normalized_ast_sha256(module)
        require(
            fingerprint == expected,
            f"{module_name} is not AST-equivalent to reviewed Hermes {REVIEWED_HERMES_COMMIT[:9]}",
        )
        observed[module_name] = fingerprint
    return observed
