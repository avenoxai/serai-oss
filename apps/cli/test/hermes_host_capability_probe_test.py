import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


TEST_ROOT = Path(__file__).resolve().parent
PROBE = TEST_ROOT.parent / "src" / "hermes-host-capability-probe.py"
REVIEWED_FIXTURE = TEST_ROOT / "fixtures" / "hermes-host-compatible"
REVIEWED_COMMIT = "666ba0ccfde769dffbf32a2cd0980e8d29d640f0"
PINNED_UPSTREAM_COMMIT = "d355e0e71dc22cfd6d2eed9184b2897124101d47"
LOCAL_HERMES_GIT = Path.home() / ".hermes" / "hermes-agent"
PROBE_PYTHON = Path("/usr/bin/python3") if Path("/usr/bin/python3").exists() else Path(sys.executable)
REQUIRED_FILES = {
    "agent/__init__.py",
    "tools/skill_manager_tool.py",
    "tools/skill_provenance.py",
    "hermes_cli/plugins.py",
    "agent/curator.py",
    "agent/jiter_preload.py",
    "agent/prompt_builder.py",
    "agent/runtime_cwd.py",
    "agent/skill_utils.py",
    "hermes_cli/__init__.py",
    "hermes_cli/colors.py",
    "hermes_cli/config.py",
    "hermes_cli/default_soul.py",
    "hermes_cli/middleware.py",
    "hermes_cli/secret_prompt.py",
    "hermes_constants.py",
    "tools/__init__.py",
    "tools/registry.py",
    "tools/skill_usage.py",
    "tools/threat_patterns.py",
    "utils.py",
}
CAPABILITIES = {
    "pending-origin-replay",
    "curator-transition-hooks",
    "required-lifecycle-governor",
}


def write(root: Path, relative_path: str, content: str) -> None:
    path = root / relative_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def snapshot(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file()
    }


def run_probe(root: Path) -> dict:
    completed = subprocess.run(
        [str(PROBE_PYTHON), "-I", "-B", str(PROBE), str(root)],
        cwd=root,
        check=True,
        capture_output=True,
        env=dict(os.environ),
        text=True,
        timeout=5,
    )
    return json.loads(completed.stdout)


def replace_once(source: str, old: str, new: str) -> str:
    if source.count(old) != 1:
        raise AssertionError(f"expected one mutation target, found {source.count(old)}")
    return source.replace(old, new, 1)


def replace_function(source: str, name: str, next_name: str, replacement: str) -> str:
    start = source.index(f"def {name}(")
    end = source.index(f"\ndef {next_name}(", start)
    return f"{source[:start]}{replacement.rstrip()}\n\n{source[end + 1:]}"


def assert_rejected(test: unittest.TestCase, result: dict) -> None:
    test.assertTrue(result["failures"])
    test.assertEqual(set(result["capabilities"]), CAPABILITIES)
    test.assertTrue(all(result["capabilities"][name] == 0 for name in CAPABILITIES))


def git_has_object(repository: Path, revision: str) -> bool:
    if not (repository / ".git").exists():
        return False
    result = subprocess.run(
        ["git", "-C", str(repository), "cat-file", "-e", f"{revision}^{{commit}}"],
        capture_output=True,
        check=False,
    )
    return result.returncode == 0


def materialize_git_revision(repository: Path, revision: str, root: Path) -> None:
    for relative_path in REQUIRED_FILES:
        completed = subprocess.run(
            ["git", "-C", str(repository), "show", f"{revision}:{relative_path}"],
            capture_output=True,
            check=True,
        )
        path = root / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(completed.stdout)
    yaml_marker = root / ".venv" / "lib" / "python3.11" / "site-packages" / "yaml" / "__init__.py"
    yaml_marker.parent.mkdir(parents=True, exist_ok=True)
    yaml_marker.write_text("def safe_load(value):\n    return {}\n", encoding="utf-8")


class HermesHostCapabilityProbeTest(unittest.TestCase):
    def make_root(self) -> tuple[tempfile.TemporaryDirectory, Path]:
        temporary = tempfile.TemporaryDirectory(prefix="serai-hermes-probe-test-")
        return temporary, Path(temporary.name) / "hermes-agent"

    def install_fixture(self) -> tuple[tempfile.TemporaryDirectory, Path]:
        temporary, root = self.make_root()
        self.addCleanup(temporary.cleanup)
        shutil.copytree(REVIEWED_FIXTURE, root)
        return temporary, root

    def mutate(self, root: Path, relative_path: str, old: str, new: str) -> None:
        path = root / relative_path
        path.write_text(
            replace_once(path.read_text(encoding="utf-8"), old, new),
            encoding="utf-8",
        )

    def test_accepts_exact_reviewed_fixture_without_mutating_it(self) -> None:
        _, root = self.install_fixture()
        before = snapshot(root)

        result = run_probe(root)

        self.assertEqual(result["kind"], "hermes-host-capabilities.v1")
        self.assertEqual(result["reviewedCommit"], REVIEWED_COMMIT)
        self.assertEqual(result["failures"], [])
        self.assertEqual(set(result["capabilities"]), CAPABILITIES)
        self.assertTrue(all(revision == 1 for revision in result["capabilities"].values()))
        self.assertEqual(set(result["moduleFingerprints"]), {"manager", "provenance", "plugins", "curator"})
        self.assertTrue(all(len(value) == 64 for value in result["moduleFingerprints"].values()))
        closure = result["importClosure"]
        self.assertEqual(closure["modules"], sorted(closure["modules"]))
        self.assertEqual(closure["files"], len(closure["modules"]))
        self.assertGreater(closure["bytes"], 0)
        self.assertTrue(
            {
                "agent.curator",
                "agent.prompt_builder",
                "hermes_cli.config",
                "hermes_cli.middleware",
                "hermes_constants",
                "tools.registry",
                "tools.skill_manager_tool",
                "tools.skill_provenance",
                "tools.skill_usage",
                "utils",
            }.issubset(closure["modules"])
        )
        self.assertIn("yaml", closure["externalTopLevels"])
        self.assertEqual(snapshot(root), before)

    def test_reviewed_fixture_resolves_all_local_imports_in_an_isolated_smoke(self) -> None:
        _, root = self.install_fixture()
        environment = dict(os.environ)
        fixture_site_packages = (
            root / ".venv" / "lib" / "python3.11" / "site-packages"
        )
        environment["PYTHONPATH"] = os.pathsep.join(
            (str(root), str(fixture_site_packages))
        )

        completed = subprocess.run(
            [
                sys.executable,
                "-B",
                "-c",
                (
                    "import agent.curator, tools.skill_manager_tool, "
                    "tools.skill_provenance, hermes_cli.plugins"
                ),
            ],
            cwd=root.parent,
            capture_output=True,
            check=False,
            env=environment,
            text=True,
            timeout=5,
        )

        self.assertEqual(completed.returncode, 0, completed.stderr)

    def test_accepts_only_non_semantic_comment_changes(self) -> None:
        _, root = self.install_fixture()
        manager_path = root / "tools" / "skill_manager_tool.py"
        manager_path.write_text(
            f"{manager_path.read_text(encoding='utf-8')}\n# local packaging comment\n",
            encoding="utf-8",
        )

        result = run_probe(root)

        self.assertEqual(result["failures"], [])
        self.assertTrue(all(revision == 1 for revision in result["capabilities"].values()))

    def test_accepts_the_actual_reviewed_git_object_when_available(self) -> None:
        if not git_has_object(LOCAL_HERMES_GIT, REVIEWED_COMMIT):
            self.skipTest("local reviewed Hermes git object is unavailable")
        temporary, root = self.make_root()
        self.addCleanup(temporary.cleanup)
        materialize_git_revision(LOCAL_HERMES_GIT, REVIEWED_COMMIT, root)

        result = run_probe(root)

        self.assertEqual(result["failures"], [])
        self.assertTrue(all(revision == 1 for revision in result["capabilities"].values()))

    def test_rejects_the_pinned_upstream_git_object_when_available(self) -> None:
        if not git_has_object(LOCAL_HERMES_GIT, PINNED_UPSTREAM_COMMIT):
            self.skipTest("local upstream Hermes git object is unavailable")
        temporary, root = self.make_root()
        self.addCleanup(temporary.cleanup)
        materialize_git_revision(LOCAL_HERMES_GIT, PINNED_UPSTREAM_COMMIT, root)

        result = run_probe(root)

        assert_rejected(self, result)

    def test_never_executes_and_rejects_unknown_top_level_host_code(self) -> None:
        temporary, root = self.install_fixture()
        canary = Path(temporary.name) / "outside-hermes-home-canary"
        manager_path = root / "tools" / "skill_manager_tool.py"
        source = manager_path.read_text(encoding="utf-8")
        manager_path.write_text(
            "from pathlib import Path\n"
            f"Path({str(canary)!r}).write_text('HOST CODE EXECUTED', encoding='utf-8')\n"
            "BROKEN_IF_EXECUTED = missing_top_level_name\n"
            f"{source}",
            encoding="utf-8",
        )

        result = run_probe(root)

        assert_rejected(self, result)
        self.assertFalse(canary.exists())

    def test_rejects_a_guaranteed_top_level_import_failure_without_importing(self) -> None:
        _, root = self.install_fixture()
        manager_path = root / "tools" / "skill_manager_tool.py"
        manager_path.write_text(
            f"raise ImportError('guaranteed host import failure')\n{manager_path.read_text(encoding='utf-8')}",
            encoding="utf-8",
        )

        result = run_probe(root)

        assert_rejected(self, result)
        self.assertTrue(any("guaranteed top-level failure" in item for item in result["failures"]))

    def test_rejects_binding_polarity_control_flow_and_dispatch_mutants(self) -> None:
        mutants = {
            "current equals expected": (
                "tools/skill_manager_tool.py",
                "    if current != expected:\n",
                "    if current == expected:\n",
            ),
            "inverted pending error guard": (
                "tools/skill_manager_tool.py",
                "    if precondition_error:\n",
                "    if not precondition_error:\n",
            ),
            "swapped precondition bindings": (
                "tools/skill_manager_tool.py",
                "    precondition_error, stale_precondition = _pending_precondition_error(payload)\n",
                "    stale_precondition, precondition_error = _pending_precondition_error(payload)\n",
            ),
            "disabled bypass": (
                "tools/skill_manager_tool.py",
                "    token = _skill_gate_bypass.set(True)\n",
                "    token = _skill_gate_bypass.set(False)\n",
            ),
            "aliased replay dispatch": (
                "tools/skill_manager_tool.py",
                "        return skill_manage(\n",
                "        dispatcher = skill_manage\n        return dispatcher(\n",
            ),
            "inverted defer branch": (
                "agent/curator.py",
                '    if action == "defer":\n        return "deferred"\n',
                '    if action != "defer":\n        return "deferred"\n',
            ),
            "inverted required-governor check": (
                "agent/curator.py",
                "            if _lifecycle_governor_required():\n",
                "            if not _lifecycle_governor_required():\n",
            ),
            "dynamic strict-hook dispatch": (
                "hermes_cli/plugins.py",
                "    return get_plugin_manager().invoke_hook_strict(hook_name, **kwargs)\n",
                '    return getattr(get_plugin_manager(), "invoke_hook_strict")(hook_name, **kwargs)\n',
            ),
        }
        for label, (relative_path, old, new) in mutants.items():
            with self.subTest(label=label):
                _, root = self.install_fixture()
                self.mutate(root, relative_path, old, new)

                assert_rejected(self, run_probe(root))

    def test_rejects_protected_name_rebinding(self) -> None:
        _, root = self.install_fixture()
        manager_path = root / "tools" / "skill_manager_tool.py"
        manager_path.write_text(
            f"{manager_path.read_text(encoding='utf-8')}\napply_skill_pending = skill_manage\n",
            encoding="utf-8",
        )

        result = run_probe(root)

        assert_rejected(self, result)
        self.assertTrue(any("unrebound function binding" in item for item in result["failures"]))

    def test_rejects_noop_raising_and_unreachable_pending_preconditions(self) -> None:
        replacements = {
            "noop": "def _pending_precondition_error(payload):\n    return None, False",
            "always raises": "def _pending_precondition_error(payload):\n    raise RuntimeError('disabled')",
            "unreachable decoy": (
                "def _pending_precondition_error(payload):\n"
                "    raise RuntimeError('disabled')\n"
                "    current = _capture_skill_write_precondition('', '', None)\n"
                "    if current != payload.get('_precondition'):\n"
                "        return 'stale', True\n"
                "    return None, False"
            ),
        }
        for label, replacement in replacements.items():
            with self.subTest(label=label):
                _, root = self.install_fixture()
                path = root / "tools" / "skill_manager_tool.py"
                source = path.read_text(encoding="utf-8")
                path.write_text(
                    replace_function(source, "_pending_precondition_error", "_apply_skill_write_gate", replacement),
                    encoding="utf-8",
                )

                assert_rejected(self, run_probe(root))

    def test_rejects_noop_post_curator_dispatch(self) -> None:
        _, root = self.install_fixture()
        path = root / "agent" / "curator.py"
        source = path.read_text(encoding="utf-8")
        path.write_text(
            replace_function(
                source,
                "_post_curator_transition",
                "_apply_governed_transition",
                "def _post_curator_transition(transition, result):\n    return None",
            ),
            encoding="utf-8",
        )

        assert_rejected(self, run_probe(root))

    def test_rejects_missing_local_capability_closure_dependencies(self) -> None:
        dependencies = {
            "hermes_constants.py",
            "utils.py",
            "hermes_cli/config.py",
            "hermes_cli/middleware.py",
            "tools/skill_usage.py",
            "tools/registry.py",
        }
        for relative_path in dependencies:
            with self.subTest(relative_path=relative_path):
                _, root = self.install_fixture()
                (root / relative_path).unlink()

                result = run_probe(root)

                assert_rejected(self, result)
                self.assertNotIn("importClosure", result)
                self.assertTrue(any("missing" in item for item in result["failures"]))

    def test_rejects_a_missing_imported_local_binding(self) -> None:
        _, root = self.install_fixture()
        utils_path = root / "utils.py"
        source = utils_path.read_text(encoding="utf-8")
        utils_path.write_text(
            replace_function(
                source,
                "atomic_json_write",
                "env_var_enabled",
                "def unrelated_json_write(_path, _value):\n    return None",
            ),
            encoding="utf-8",
        )

        result = run_probe(root)

        assert_rejected(self, result)
        self.assertTrue(any("binding is missing" in item for item in result["failures"]))

    def test_rejects_a_missing_required_external_import(self) -> None:
        _, root = self.install_fixture()
        manager_path = root / "tools" / "skill_manager_tool.py"
        manager_path.write_text(
            "import serai_guaranteed_missing_external_dependency\n"
            f"{manager_path.read_text(encoding='utf-8')}",
            encoding="utf-8",
        )

        result = run_probe(root)

        assert_rejected(self, result)
        self.assertTrue(any("external import is not discoverable" in item for item in result["failures"]))

    def test_rejects_a_checkout_shadow_for_an_external_import(self) -> None:
        _, root = self.install_fixture()
        shadow_name = "serai_checkout_shadow_only_dependency"
        write(root, f"{shadow_name}.py", "AVAILABLE_ONLY_FROM_CHECKOUT = True\n")
        manager_path = root / "tools" / "skill_manager_tool.py"
        manager_path.write_text(
            f"import {shadow_name}\n{manager_path.read_text(encoding='utf-8')}",
            encoding="utf-8",
        )

        result = run_probe(root)

        assert_rejected(self, result)
        self.assertTrue(any(shadow_name in item for item in result["failures"]))

    def test_bounds_external_environment_directory_enumeration(self) -> None:
        _, root = self.install_fixture()
        environment_lib = root / ".venv" / "lib"
        # The fixture already contains python3.11. Add exactly enough entries
        # to force the scanner to observe one beyond its retained-path ceiling.
        for index in range(16):
            (environment_lib / f"untrusted-{index:02d}").mkdir()

        result = run_probe(root)

        assert_rejected(self, result)
        self.assertTrue(
            any("external environment search exceeds path ceiling" in item for item in result["failures"])
        )

    def test_rejects_an_always_disabled_lifecycle_governor(self) -> None:
        _, root = self.install_fixture()
        curator_path = root / "agent" / "curator.py"
        source = curator_path.read_text(encoding="utf-8")
        curator_path.write_text(
            replace_function(
                source,
                "_lifecycle_governor_required",
                "is_enabled",
                "def _lifecycle_governor_required():\n    return False",
            ),
            encoding="utf-8",
        )

        assert_rejected(self, run_probe(root))

    def test_rejects_descendant_symlink_escape(self) -> None:
        temporary, root = self.install_fixture()
        outside_tools = Path(temporary.name) / "outside-tools"
        shutil.copytree(root / "tools", outside_tools)
        shutil.rmtree(root / "tools")
        (root / "tools").symlink_to(outside_tools, target_is_directory=True)

        result = run_probe(root)

        assert_rejected(self, result)
        self.assertTrue(any("symlink" in item for item in result["failures"]))

    def test_rejects_oversized_required_sources(self) -> None:
        _, root = self.install_fixture()
        manager_path = root / "tools" / "skill_manager_tool.py"
        with manager_path.open("ab") as handle:
            handle.write(b"#" * (513 * 1024))

        result = run_probe(root)

        assert_rejected(self, result)
        self.assertTrue(any("size ceiling" in item for item in result["failures"]))


if __name__ == "__main__":
    unittest.main()
