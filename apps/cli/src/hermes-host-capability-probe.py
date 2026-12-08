#!/usr/bin/env python3
"""Bounded, non-executing attestation of a reviewed Hermes seam.

The checkout is untrusted input. This entrypoint reads the exact reviewed
sources plus their bounded checkout-local import closure, rejects symlinks and
oversized inputs, parses them with ``ast``, and never imports, compiles for
execution, or calls host code. Compatibility is pinned to the normalized
four-module seam reviewed at commit 666ba0ccf.
"""

from __future__ import annotations

import ast
import importlib.machinery
import json
import os
import re
import stat
import sys
from pathlib import Path


ASSET_ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ASSET_ROOT))

from hermes_host_capability_attestation import (
    ProbeAssertionError,
    REVIEWED_HERMES_COMMIT,
    attest_reviewed_hermes_seam,
    require,
)


PROBE_KIND = "hermes-host-capabilities.v1"
CAPABILITIES = (
    "pending-origin-replay",
    "curator-transition-hooks",
    "required-lifecycle-governor",
)
REQUIRED_FILES = {
    "manager": ("tools.skill_manager_tool", ("tools", "skill_manager_tool.py")),
    "provenance": ("tools.skill_provenance", ("tools", "skill_provenance.py")),
    "plugins": ("hermes_cli.plugins", ("hermes_cli", "plugins.py")),
    "curator": ("agent.curator", ("agent", "curator.py")),
}
LOCAL_NAMESPACE_ROOTS = frozenset(
    {"agent", "tools", "hermes_cli", "hermes_constants", "utils"}
)
CAPABILITY_FUNCTIONS = {
    "tools.skill_manager_tool": frozenset(
        {
            "_capture_skill_write_precondition",
            "_pending_precondition_error",
            "apply_skill_pending",
            "skill_manage",
        }
    ),
    "tools.skill_provenance": frozenset(
        {
            "set_current_write_origin",
            "reset_current_write_origin",
            "get_current_write_origin",
        }
    ),
    "hermes_cli.plugins": frozenset(
        {"invoke_hook", "invoke_hook_strict", "has_hook"}
    ),
    "agent.curator": frozenset(
        {
            "_lifecycle_governor_required",
            "_pre_curator_transition",
            "_post_curator_transition",
            "_apply_governed_transition",
            "apply_automatic_transitions",
        }
    ),
}
MAX_ROOT_BYTES = 4 * 1024
MAX_FILE_BYTES = 512 * 1024
MAX_TOTAL_BYTES = 2 * 1024 * 1024
MAX_CLOSURE_FILES = 128
MAX_CLOSURE_BYTES = 8 * 1024 * 1024
MAX_EXTERNAL_SEARCH_PATHS = 16


def _diagnostic(capability: str, error: BaseException) -> str:
    detail = (
        " ".join(str(error).split())[:200]
        if isinstance(error, (ProbeAssertionError, SyntaxError, UnicodeError))
        else ""
    )
    label = error.__class__.__name__
    return f"{capability}: {label}{f': {detail}' if detail else ''}"


def _path_within(root: Path, candidate: Path) -> bool:
    try:
        return os.path.commonpath((str(root), str(candidate))) == str(root)
    except ValueError:
        return False


def _read_required_source(root: Path, parts: tuple[str, ...]) -> str:
    label = "/".join(parts)
    candidate = root
    for part in parts:
        candidate = candidate / part
        try:
            metadata = os.lstat(candidate)
        except FileNotFoundError as error:
            raise ProbeAssertionError(f"required file is missing: {label}") from error
        require(not stat.S_ISLNK(metadata.st_mode), f"required path is a symlink: {label}")

    resolved = candidate.resolve(strict=True)
    require(_path_within(root, resolved), f"required path escapes Hermes root: {label}")
    flags = os.O_RDONLY
    if hasattr(os, "O_CLOEXEC"):
        flags |= os.O_CLOEXEC
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    descriptor = os.open(resolved, flags)
    try:
        metadata = os.fstat(descriptor)
        require(stat.S_ISREG(metadata.st_mode), f"required path is not a regular file: {label}")
        require(metadata.st_size <= MAX_FILE_BYTES, f"required file exceeds size ceiling: {label}")
        chunks: list[bytes] = []
        remaining = MAX_FILE_BYTES + 1
        while remaining > 0:
            chunk = os.read(descriptor, min(64 * 1024, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b"".join(chunks)
        require(len(data) <= MAX_FILE_BYTES, f"required file exceeded size ceiling while reading: {label}")
    finally:
        os.close(descriptor)
    return data.decode("utf-8")


def _module_candidates(module_name: str) -> tuple[tuple[str, ...], tuple[str, ...]]:
    parts = tuple(module_name.split("."))
    return ((*parts[:-1], f"{parts[-1]}.py"), (*parts, "__init__.py"))


def _path_kind(root: Path, parts: tuple[str, ...]) -> str:
    candidate = root
    for part in parts:
        candidate = candidate / part
        try:
            metadata = os.lstat(candidate)
        except FileNotFoundError:
            return "missing"
        if stat.S_ISLNK(metadata.st_mode):
            return "symlink"
    return "present"


def _resolve_local_module(
    root: Path,
    module_name: str,
) -> tuple[tuple[str, ...], bool] | None:
    source_parts, package_parts = _module_candidates(module_name)
    source_kind = _path_kind(root, source_parts)
    package_kind = _path_kind(root, package_parts)
    require(source_kind != "symlink", f"local import path is a symlink: {module_name}")
    require(package_kind != "symlink", f"local import path is a symlink: {module_name}")
    matches = [
        (parts, is_package)
        for parts, is_package, kind in (
            (source_parts, False, source_kind),
            (package_parts, True, package_kind),
        )
        if kind == "present"
    ]
    require(len(matches) <= 1, f"local import is ambiguous: {module_name}")
    return matches[0] if matches else None


def _bound_names(module: ast.Module) -> set[str]:
    names: set[str] = set()

    def bind(target: ast.AST) -> None:
        if isinstance(target, ast.Name):
            names.add(target.id)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for element in target.elts:
                bind(element)

    for statement in module.body:
        if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(statement.name)
        elif isinstance(statement, ast.Assign):
            for target in statement.targets:
                bind(target)
        elif isinstance(statement, (ast.AnnAssign, ast.AugAssign)):
            bind(statement.target)
        elif isinstance(statement, (ast.Import, ast.ImportFrom)):
            for alias in statement.names:
                if alias.name != "*":
                    names.add(alias.asname or alias.name.split(".", 1)[0])
    return names


def _absolute_import_base(
    current_module: str,
    current_is_package: bool,
    imported_module: str | None,
    level: int,
) -> str:
    if level == 0:
        return imported_module or ""
    package_parts = current_module.split(".")
    if not current_is_package:
        package_parts = package_parts[:-1]
    ascend = level - 1
    require(ascend < len(package_parts), f"relative import escapes package: {current_module}")
    if ascend:
        package_parts = package_parts[:-ascend]
    if imported_module:
        package_parts.extend(imported_module.split("."))
    return ".".join(package_parts)


def _required_imports(
    module_name: str,
    module: ast.Module,
) -> list[tuple[ast.Import | ast.ImportFrom, bool]]:
    imports: list[tuple[ast.Import | ast.ImportFrom, bool]] = []

    def catches_import_failure(handlers: list[ast.ExceptHandler]) -> bool:
        for handler in handlers:
            if handler.type is None:
                return True
            names: list[str] = []
            if isinstance(handler.type, ast.Name):
                names.append(handler.type.id)
            elif isinstance(handler.type, ast.Tuple):
                names.extend(
                    element.id
                    for element in handler.type.elts
                    if isinstance(element, ast.Name)
                )
            if {"ImportError", "ModuleNotFoundError", "Exception", "BaseException"} & set(names):
                return True
        return False

    def visit_statements(
        statements: list[ast.stmt],
        optional_external: bool = False,
    ) -> None:
        for statement in statements:
            if isinstance(statement, (ast.Import, ast.ImportFrom)):
                imports.append((statement, optional_external))
            elif isinstance(statement, ast.Try):
                guarded = optional_external or catches_import_failure(statement.handlers)
                visit_statements(statement.body, guarded)
                for handler in statement.handlers:
                    visit_statements(handler.body, True)
                visit_statements(statement.orelse, optional_external)
                visit_statements(statement.finalbody, optional_external)
            elif isinstance(statement, ast.ClassDef):
                # A class body executes while its containing module imports.
                visit_statements(statement.body, optional_external)
            elif (
                isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef))
                and statement.name in CAPABILITY_FUNCTIONS.get(module_name, ())
            ):
                # These exact reviewed function bodies implement the accepted
                # capability seam. Their lazy imports must resolve before the
                # seam can be advertised as usable.
                visit_statements(statement.body, optional_external)
            elif isinstance(statement, (ast.If, ast.For, ast.AsyncFor, ast.While)):
                visit_statements(statement.body, optional_external)
                visit_statements(statement.orelse, optional_external)
            elif isinstance(statement, (ast.With, ast.AsyncWith)):
                visit_statements(statement.body, optional_external)
            elif hasattr(ast, "Match") and isinstance(statement, ast.Match):
                for case in statement.cases:
                    visit_statements(case.body, optional_external)
            # Other function and lambda bodies do not execute merely because
            # the containing module imports and are outside the exact
            # capability-function closure named above.

    visit_statements(module.body)
    return imports


def _external_search_paths(root: Path) -> list[str]:
    paths: list[str] = []
    for path in sys.path:
        if not path or not os.path.isabs(path):
            continue
        try:
            resolved = Path(path).resolve(strict=True)
        except (OSError, RuntimeError):
            continue
        if _path_within(root, resolved) or _path_within(ASSET_ROOT, resolved):
            continue
        paths.append(str(resolved))
    for environment_name in (".venv", "venv"):
        lib_parts = (environment_name, "lib")
        lib = root.joinpath(*lib_parts)
        kind = _path_kind(root, lib_parts)
        require(kind != "symlink", f"external environment path is a symlink: {environment_name}/lib")
        if kind == "missing":
            continue
        entries: list[str] = []
        try:
            with os.scandir(lib) as scanner:
                for entry in scanner:
                    require(
                        len(entries) < MAX_EXTERNAL_SEARCH_PATHS,
                        f"external environment search exceeds path ceiling: {environment_name}/lib",
                    )
                    entries.append(entry.name)
        except ProbeAssertionError:
            raise
        except OSError as error:
            raise ProbeAssertionError(
                f"external environment path is unreadable: {environment_name}/lib"
            ) from error
        entries.sort()
        for entry in entries:
            if not re.fullmatch(r"python[0-9]+(?:\.[0-9]+)*", entry):
                continue
            site_parts = (*lib_parts, entry, "site-packages")
            site_kind = _path_kind(root, site_parts)
            require(
                site_kind != "symlink",
                f"external environment path is a symlink: {'/'.join(site_parts)}",
            )
            if site_kind != "present":
                continue
            resolved = root.joinpath(*site_parts).resolve(strict=True)
            require(
                _path_within(root, resolved) and resolved.is_dir(),
                f"external environment path is invalid: {'/'.join(site_parts)}",
            )
            paths.append(str(resolved))
    unique_paths = list(dict.fromkeys(paths))
    require(
        len(unique_paths) <= MAX_EXTERNAL_SEARCH_PATHS,
        "external environment search exceeds total path ceiling",
    )
    return unique_paths


def _external_module_discoverable(module_name: str, search_paths: list[str]) -> bool:
    if module_name in sys.builtin_module_names:
        return True
    if importlib.machinery.FrozenImporter.find_spec(module_name) is not None:
        return True
    return importlib.machinery.PathFinder.find_spec(module_name, search_paths) is not None


def _load_import_closure(
    root: Path,
    seeds: dict[str, tuple[str, ...]],
) -> tuple[dict[str, ast.Module], list[str], int, list[str]]:
    parsed: dict[str, ast.Module] = {}
    source_parts_by_module: dict[str, tuple[str, ...]] = {}
    pending: list[tuple[str, tuple[str, ...], bool]] = []
    binding_requirements: list[tuple[str, str]] = []
    external_modules: set[str] = set()
    external_search_paths = _external_search_paths(root)
    total_bytes = 0

    def queue_module(module_name: str, required: bool) -> bool:
        if module_name in parsed or any(name == module_name for name, _, _ in pending):
            return True
        resolved = _resolve_local_module(root, module_name)
        if resolved is None:
            require(
                not required,
                f"required local import is missing: {module_name}",
            )
            return False
        parts, is_package = resolved
        pending.append((module_name, parts, is_package))
        parent_parts = module_name.split(".")[:-1]
        for index in range(1, len(parent_parts) + 1):
            parent_name = ".".join(parent_parts[:index])
            parent = _resolve_local_module(root, parent_name)
            require(parent is not None and parent[1], f"local import package is missing: {parent_name}")
            if parent_name not in parsed and not any(name == parent_name for name, _, _ in pending):
                pending.append((parent_name, parent[0], True))
        return True

    for seed_module, seed_parts in seeds.items():
        resolved_seed = _resolve_local_module(root, seed_module)
        require(
            resolved_seed is not None and resolved_seed[0] == seed_parts and not resolved_seed[1],
            f"reviewed Hermes module is missing: {seed_module}",
        )
        queue_module(seed_module, required=True)

    while pending:
        require(
            len(parsed) + len(pending) <= MAX_CLOSURE_FILES,
            "Hermes local import closure exceeds file-count ceiling",
        )
        module_name, parts, is_package = pending.pop(0)
        if module_name in parsed:
            continue
        source = _read_required_source(root, parts)
        source_bytes = len(source.encode("utf-8"))
        total_bytes += source_bytes
        require(
            total_bytes <= MAX_CLOSURE_BYTES,
            "Hermes local import closure exceeds total input ceiling",
        )
        module = ast.parse(source, filename="/".join(parts), mode="exec")
        parsed[module_name] = module
        source_parts_by_module[module_name] = parts

        for node, optional_external in _required_imports(module_name, module):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    top_level = alias.name.split(".", 1)[0]
                    if top_level in LOCAL_NAMESPACE_ROOTS:
                        resolved = _resolve_local_module(root, alias.name)
                        if resolved is None and optional_external:
                            continue
                        queue_module(alias.name, required=True)
                    elif not optional_external:
                        require(
                            _external_module_discoverable(top_level, external_search_paths),
                            f"required external import is not discoverable: {top_level}",
                        )
                        external_modules.add(top_level)
            elif isinstance(node, ast.ImportFrom):
                if node.module == "__future__":
                    continue
                base = _absolute_import_base(
                    module_name,
                    is_package,
                    node.module,
                    node.level,
                )
                top_level = base.split(".", 1)[0] if base else ""
                base_local = _resolve_local_module(root, base) if base else None
                is_local = top_level in LOCAL_NAMESPACE_ROOTS
                if not is_local:
                    if not optional_external and top_level:
                        require(
                            _external_module_discoverable(top_level, external_search_paths),
                            f"required external import is not discoverable: {top_level}",
                        )
                        external_modules.add(top_level)
                    continue
                require(base, f"local relative import has no package base: {module_name}")
                if base_local is None and optional_external:
                    continue
                queue_module(base, required=True)

                base_parts, base_is_package = _resolve_local_module(root, base) or ((), False)
                require(base_parts, f"required local import is missing: {base}")
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    submodule = f"{base}.{alias.name}"
                    submodule_local = _resolve_local_module(root, submodule) if base_is_package else None
                    if submodule_local is not None:
                        queue_module(submodule, required=True)
                    else:
                        binding_requirements.append((base, alias.name))

    for base, imported_name in binding_requirements:
        require(base in parsed, f"required local import is missing: {base}")
        require(
            imported_name in _bound_names(parsed[base]),
            f"required local import binding is missing: {base}.{imported_name}",
        )

    return parsed, sorted(source_parts_by_module), total_bytes, sorted(external_modules)


def _load_modules(
    root: Path,
) -> tuple[dict[str, ast.Module], list[str], int, list[str]]:
    seed_modules = {
        module_name: parts
        for module_name, parts in REQUIRED_FILES.values()
    }
    closure, closure_modules, closure_bytes, external_modules = _load_import_closure(
        root,
        seed_modules,
    )
    sources = {
        name: _read_required_source(root, parts)
        for name, (_, parts) in REQUIRED_FILES.items()
    }
    require(
        sum(len(source.encode("utf-8")) for source in sources.values()) <= MAX_TOTAL_BYTES,
        "required Hermes sources exceed total input ceiling",
    )
    modules = {
        name: closure[module_name]
        for name, (module_name, _) in REQUIRED_FILES.items()
    }
    return modules, closure_modules, closure_bytes, external_modules


def main() -> int:
    result = {
        "kind": PROBE_KIND,
        "reviewedCommit": REVIEWED_HERMES_COMMIT,
        "capabilities": {name: 0 for name in CAPABILITIES},
        "failures": [],
    }
    if len(sys.argv) != 2:
        result["failures"].append("probe: expected one Hermes agent root")
        print(json.dumps(result, separators=(",", ":")))
        return 0

    root_text = sys.argv[1]
    if "\0" in root_text or len(root_text.encode("utf-8")) > MAX_ROOT_BYTES:
        result["failures"].append("probe: Hermes agent root exceeds input ceiling")
        print(json.dumps(result, separators=(",", ":")))
        return 0

    try:
        root = Path(root_text).resolve(strict=True)
        require(root.is_dir(), "Hermes agent root is not a directory")
        modules, closure_modules, closure_bytes, external_modules = _load_modules(root)
    except BaseException as error:
        result["failures"].append(_diagnostic("probe", error))
        print(json.dumps(result, separators=(",", ":")))
        return 0

    try:
        fingerprints = attest_reviewed_hermes_seam(modules)
        result["moduleFingerprints"] = fingerprints
        result["importClosure"] = {
            "modules": closure_modules,
            "files": len(closure_modules),
            "bytes": closure_bytes,
            "externalTopLevels": external_modules,
        }
        for capability in CAPABILITIES:
            result["capabilities"][capability] = 1
    except BaseException as error:
        result["failures"].append(_diagnostic("reviewed-seam", error))

    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
