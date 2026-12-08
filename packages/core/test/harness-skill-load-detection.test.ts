import { describe, expect, it } from "vitest";

import { authoredSkillNamesFromToolCall, loadedSkillSourcesFromToolCall } from "../src/harness.js";
import { collectSessionLoadedSkillSlugs } from "../src/skill-attribution.js";
import {
  resolveSessionCloseoutEligibility,
  sessionAuthoredSkillSlugs,
  sessionAuthoringOnlySkillSlugs
} from "../src/skill-closeout-enforcement.js";
import type { HookEventRecord } from "../src/types.js";

// LOADREG-F8 (B-LOAD-DETECT-CODEX-HERMES): the PostToolUse load capture recognised only Claude
// Code's `Skill` tool and file-tool reads of a SKILL.md, so the skill evidence chain was dark on
// Hermes (`skill_view`) and Codex (shell reads). These matrices pin both detectors and, just as
// hard, the reads and writes that must NOT count: a false load inflates attention and repair-ask
// eligibility, while a missed one is only quiet.

/** The slugs and source kinds a call yields, in a stable order for exact matching. */
function detected(toolName: string, toolInput: unknown): Array<[string, string]> {
  return loadedSkillSourcesFromToolCall(toolName, toolInput)
    .map((source): [string, string] => [source.slug, source.sourceKind])
    .sort((left, right) => left[0].localeCompare(right[0]) || left[1].localeCompare(right[1]));
}

describe("loadedSkillSourcesFromToolCall — Hermes skill_view", () => {
  it.each([
    ["a bare name loads SKILL.md", { name: "serai-memory" }, "serai-memory"],
    ["an explicit SKILL.md file_path", { name: "serai-memory", file_path: "SKILL.md" }, "serai-memory"],
    ["a lowercase skill.md file_path", { name: "serai-memory", file_path: "./skill.md" }, "serai-memory"],
    ["a plugin-qualified name loads its skill part", { name: "superpowers:writing-plans" }, "writing-plans"],
    ["a category path loads its leaf", { name: "03-fine-tuning/axolotl" }, "axolotl"],
    ["a camelCase filePath naming SKILL.md", { name: "serai-memory", filePath: "SKILL.md" }, "serai-memory"]
  ])("%s", (_label, toolInput, slug) => {
    expect(detected("skill_view", toolInput)).toEqual([[slug, "native_skill_tool"]]);
  });

  it("matches the tool name case-insensitively and records the tool it came from", () => {
    const [source] = loadedSkillSourcesFromToolCall("Skill_View", { name: "serai-memory" });
    expect(source).toMatchObject({ name: "serai-memory", slug: "serai-memory", sourceKind: "native_skill_tool", toolName: "Skill_View" });
  });

  it.each([
    ["a linked reference", { name: "serai-memory", file_path: "references/x.md" }],
    ["a linked template", { name: "serai-memory", file_path: "templates/SKILL.md.tmpl" }],
    ["a linked script", { name: "serai-memory", file_path: "scripts/validate.py" }],
    ["an empty name", { name: "   " }],
    ["a missing name", { file_path: "SKILL.md" }],
    ["a non-string name", { name: 42 }],
    ["a plugin prefix with no skill part", { name: "superpowers:" }]
  ])("is not a load for %s", (_label, toolInput) => {
    expect(detected("skill_view", toolInput)).toEqual([]);
  });

  it("does not treat skills_list as a load", () => {
    expect(detected("skills_list", { category: "mlops" })).toEqual([]);
  });
});

describe("loadedSkillSourcesFromToolCall — shell reads of a skill body", () => {
  it.each([
    ["Codex shell argv through bash -lc", "shell", { command: ["bash", "-lc", "cat ~/.codex/skills/serai-memory/SKILL.md"] }, ["serai-memory"]],
    ["Codex shell argv without a wrapper", "shell", { command: ["cat", ".agents/skills/x/SKILL.md"] }, ["x"]],
    ["exec_command cmd string", "exec_command", { cmd: "cat ~/.codex/skills/serai-memory/SKILL.md" }, ["serai-memory"]],
    ["a quoted bash -lc sed -n print", "exec_command", { cmd: "bash -lc \"sed -n 1,80p .agents/skills/x/SKILL.md\"" }, ["x"]],
    ["exec_command argv wrapper", "exec_command", { cmd: ["zsh", "-lc", "sed -n '1,200p' .agents/skills/x/SKILL.md"] }, ["x"]],
    ["local_shell action argv", "local_shell", { action: { type: "exec", command: ["sed", "-n", "1,80p", ".agents/skills/x/SKILL.md"] } }, ["x"]],
    ["Bash head with a numeric flag", "Bash", { command: "head -n 40 .claude/skills/x/SKILL.md" }, ["x"]],
    ["a functions-namespaced carrier", "functions.exec_command", { cmd: "tail -20 .agents/skills/x/SKILL.md" }, ["x"]],
    ["a functions-namespaced shell", "functions.shell", { command: ["less", ".agents/skills/x/SKILL.md"] }, ["x"]],
    ["a read after cd and before a pipe", "exec_command", { cmd: "cd /repo && cat .agents/skills/x/SKILL.md | head -5" }, ["x"]],
    ["nl, bat and more", "exec_command", { cmd: "nl -ba .agents/skills/a/SKILL.md; bat .agents/skills/b/SKILL.md; more .agents/skills/c/SKILL.md" }, ["a", "b", "c"]],
    ["two bodies in one cat", "exec_command", { cmd: "cat .agents/skills/a/SKILL.md .agents/skills/b/SKILL.md" }, ["a", "b"]],
    ["an absolute reader path", "exec_command", { cmd: "/bin/cat .agents/skills/x/SKILL.md" }, ["x"]],
    ["a nested category root", "exec_command", { cmd: "cat ~/.codex/skills/public/audit/SKILL.md" }, ["audit"]],
    ["a twice-nested wrapper", "exec_command", { cmd: "bash -lc \"sh -c 'cat .agents/skills/x/SKILL.md'\"" }, ["x"]],
    ["a bare string tool input", "shell", "cat .agents/skills/x/SKILL.md", ["x"]],
    ["Hermes terminal command", "terminal", { command: "cat .agents/skills/hermes/SKILL.md" }, ["hermes"]],
    ["qualified Hermes terminal", "functions__terminal", { command: "head -n 40 .agents/skills/hermes/SKILL.md" }, ["hermes"]],
    ["Gemini shell carrier", "run_shell_command", { command: "cat .agents/skills/gemini/SKILL.md" }, ["gemini"]],
    ["namespaced Gemini shell carrier", "functions.run_shell_command", { command: "cat .agents/skills/gemini/SKILL.md" }, ["gemini"]],
    ["container argv carrier", "container.exec", { cmd: ["cat", ".agents/skills/container/SKILL.md"] }, ["container"]],
    ["literal stderr suppression", "exec_command", { cmd: "cat .agents/skills/x/SKILL.md 2>/dev/null" }, ["x"]],
    ["head stderr suppression", "exec_command", { cmd: "head -n 40 .agents/skills/x/SKILL.md 2>/dev/null" }, ["x"]],
    ["bounded sed stderr suppression", "exec_command", { cmd: "sed -n '1,80p' .agents/skills/x/SKILL.md 2>/dev/null" }, ["x"]],
    ["spaced literal stderr suppression", "exec_command", { cmd: "cat .agents/skills/x/SKILL.md 2> /dev/null" }, ["x"]]
  ])("%s is one skill_body_read per skill", (_label, toolName, toolInput, slugs) => {
    expect(detected(toolName, toolInput)).toEqual(slugs.map((slug) => [slug, "skill_body_read"]));
  });

  it("records the tool and the path, never the command text", () => {
    const [source] = loadedSkillSourcesFromToolCall("exec_command", { cmd: "cat .agents/skills/x/SKILL.md" });
    expect(source).toEqual({
      name: "x",
      slug: "x",
      sourceKind: "skill_body_read",
      toolName: "exec_command",
      path: ".agents/skills/x/SKILL.md"
    });
  });

  it.each([
    ["a redirect-and-heredoc write", { cmd: "cat > .agents/skills/x/SKILL.md <<EOF\n---\nname: x\nEOF" }],
    ["an append redirect", { cmd: "cat .agents/skills/x/SKILL.md >> /tmp/notes.md" }],
    ["a stdout redirect", { cmd: "cat .agents/skills/x/SKILL.md 1>/dev/null" }],
    ["a non-null stderr redirect", { cmd: "cat .agents/skills/x/SKILL.md 2>/tmp/errors" }],
    ["a variable stderr target", { cmd: "cat .agents/skills/x/SKILL.md 2>$sink" }],
    ["stderr suppression with a stdout write", { cmd: "cat .agents/skills/x/SKILL.md 2>/dev/null > /tmp/copy" }],
    ["quoted reader text", { cmd: "printf '%s' 'cat .agents/skills/x/SKILL.md 2>/dev/null'" }],
    ["stderr suppression with an input redirect", { cmd: "cat .agents/skills/x/SKILL.md 2>/dev/null < /tmp/input" }],
    ["a read piped into tee", { cmd: "cat .agents/skills/x/SKILL.md | tee .agents/skills/x/SKILL.md" }],
    ["a bare tee", { cmd: "tee .agents/skills/x/SKILL.md" }],
    ["an in-place sed", { cmd: "sed -i 's/a/b/' .agents/skills/x/SKILL.md" }],
    ["an in-place sed with a backup suffix", { cmd: "sed -i.bak 's/a/b/' .agents/skills/x/SKILL.md" }],
    ["a long-form in-place sed", { cmd: "sed --in-place 's/a/b/' .agents/skills/x/SKILL.md" }],
    ["a read followed by an in-place sed", { cmd: "sed -n 1,80p .agents/skills/x/SKILL.md && sed -i 's/a/b/' .agents/skills/x/SKILL.md" }],
    ["an in-place perl", { cmd: "perl -pi -e 's/a/b/' .agents/skills/x/SKILL.md" }],
    ["a copy onto the body, then a read", { cmd: "cp /tmp/new.md .agents/skills/x/SKILL.md && cat .agents/skills/x/SKILL.md" }],
    ["a move onto the body", { cmd: "mv /tmp/new.md .agents/skills/x/SKILL.md; head .agents/skills/x/SKILL.md" }],
    ["an install onto the body", { cmd: "install -m 644 /tmp/new.md .agents/skills/x/SKILL.md && cat .agents/skills/x/SKILL.md" }],
    ["a wrapped heredoc write", { command: ["bash", "-lc", "cat > .agents/skills/x/SKILL.md <<'EOF'\nbody\nEOF"] }],
    ["a wrapped tee", { command: ["bash", "-lc", "cat .agents/skills/x/SKILL.md | tee /tmp/copy"] }],
    ["a grep of a bare SKILL.md", { cmd: "grep foo SKILL.md" }],
    ["a grep of a skill body", { cmd: "grep -n foo .agents/skills/x/SKILL.md" }],
    ["a sed print without -n", { cmd: "sed 's/a/b/' .agents/skills/x/SKILL.md" }],
    ["a sed -n substitution", { cmd: "sed -n 's/a/b/p' .agents/skills/x/SKILL.md" }],
    ["a linked reference read", { cmd: "cat .agents/skills/x/references/api.md" }],
    ["a command substitution", { cmd: "echo \"$(cat .agents/skills/x/SKILL.md)\"" }],
    ["a script run through bash", { cmd: "bash ./show-skill.sh .agents/skills/x/SKILL.md" }],
    ["a wrapper nested past the bound", { cmd: "bash -lc \"bash -lc 'bash -lc \\\"cat .agents/skills/x/SKILL.md\\\"'\"" }],
    ["an unterminated quote", { cmd: "cat '.agents/skills/x/SKILL.md" }],
    ["no command at all", { workdir: "/repo" }]
  ])("is not a load for %s", (_label, toolInput) => {
    expect(detected("exec_command", toolInput)).toEqual([]);
  });

  it.each([
    { command: "cat > .agents/skills/hermes/SKILL.md <<EOF\nbody\nEOF" },
    { command: "cat .agents/skills/hermes/references/example.md" },
    { command: "echo $(cat .agents/skills/hermes/SKILL.md)" },
    { script: "cat .agents/skills/hermes/SKILL.md" }
  ])("rejects uncertain terminal reads: %j", (input) => {
    expect(detected("terminal", input)).toEqual([]);
  });

  it.each([
    ["write_stdin", { chars: "cat .agents/skills/x/SKILL.md\n" }],
    ["node_repl", { code: "require('fs').readFileSync('.agents/skills/x/SKILL.md')" }],
    ["powershell command payload", { command: "Get-Content .agents/skills/x/SKILL.md" }],
    ["powershell script payload", { script: "Get-Content .agents/skills/x/SKILL.md" }]
  ])("does not read a %s call as a shell load", (toolName, toolInput) => {
    expect(detected(toolName, toolInput)).toEqual([]);
  });

  it("keeps the existing file-tool and Skill-tool detection unchanged", () => {
    expect(detected("Read", { file_path: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" }))
      .toEqual([["serai-agent-bootstrap", "skill_body_read"]]);
    expect(detected("Skill", { skill: "audit" })).toEqual([["audit", "native_skill_tool"]]);
    expect(detected("Edit", { file_path: "/repo/.agents/skills/x/SKILL.md", old_string: "a", new_string: "b" })).toEqual([]);
  });

  it.each([
    "touch .agents/skills/x/SKILL.md && cat .agents/skills/x/SKILL.md",
    "rm .agents/skills/x/SKILL.md; cat .agents/skills/x/SKILL.md",
    "truncate -s 0 .agents/skills/x/SKILL.md && cat .agents/skills/x/SKILL.md",
    "ln -sf /tmp/new .agents/skills/x/SKILL.md && cat .agents/skills/x/SKILL.md",
    "rsync /tmp/new .agents/skills/x/SKILL.md && cat .agents/skills/x/SKILL.md",
    "dd if=/tmp/new of=.agents/skills/x/SKILL.md && cat .agents/skills/x/SKILL.md",
    "patch .agents/skills/x/SKILL.md /tmp/change.diff && cat .agents/skills/x/SKILL.md",
    "git mv /tmp/new .agents/skills/x/SKILL.md && cat .agents/skills/x/SKILL.md"
  ])("does not record a read when a direct writer authors the same skill: %s", (command) => {
    expect(detected("exec_command", { cmd: command })).toEqual([]);
  });

  it.each([
    "touch /tmp/other && cat .agents/skills/x/SKILL.md",
    "dd if=.agents/skills/x/SKILL.md of=/tmp/copy && cat .agents/skills/x/SKILL.md",
    "git status --short .agents/skills/x/SKILL.md && cat .agents/skills/x/SKILL.md"
  ])("keeps a genuine read when the direct writer does not target a skill body: %s", (command) => {
    expect(detected("exec_command", { cmd: command })).toEqual([["x", "skill_body_read"]]);
  });
});

describe("resolveSessionCloseoutEligibility — a skill_view is not work", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", sessionId: "sess_hermes", actorId: "agent_hermes", surface: "hermes" as const };

  function postToolUse(id: string, createdAt: string, toolName: string, loaded: string[]): HookEventRecord {
    return {
      id,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      actorId: scope.actorId,
      surface: scope.surface,
      sessionId: scope.sessionId,
      eventName: "PostToolUse",
      decision: "record",
      reason: "recorded",
      toolName,
      receiptId: `receipt_${id}`,
      createdAt,
      metadata: loaded.length ? { loadedSkillNames: loaded } : {}
    };
  }

  it("does not count loading a second skill as work done with the first", () => {
    const facts = resolveSessionCloseoutEligibility({
      dataset: {
        hookEvents: [
          postToolUse("he_view_a", "2026-10-03T08:00:00.000Z", "skill_view", ["skill-a"]),
          postToolUse("he_view_b", "2026-10-03T08:01:00.000Z", "skill_view", ["skill-b"])
        ],
        skillForgeObservations: [],
        receipts: []
      },
      scope
    });
    expect(facts.eligible).toBe(false);
    expect(facts.facts.find((fact) => fact.slug === "skill-a")?.workAfterLoadCount).toBe(0);
  });

  it("still counts a later ordinary tool call as work", () => {
    const facts = resolveSessionCloseoutEligibility({
      dataset: {
        hookEvents: [
          postToolUse("he_view_a", "2026-10-03T08:00:00.000Z", "skill_view", ["skill-a"]),
          postToolUse("he_terminal", "2026-10-03T08:02:00.000Z", "terminal", [])
        ],
        skillForgeObservations: [],
        receipts: []
      },
      scope
    });
    expect(facts.eligible).toBe(true);
    expect(facts.facts.find((fact) => fact.slug === "skill-a")?.workAfterLoadCount).toBe(1);
  });
});

// LOADREG-F7 (B-LOAD-READ-BEFORE-EDIT): a call that WRITES a skill body names the skill it authored,
// so a session's read-before-edit of the same body stops counting as a load.
describe("authoredSkillNamesFromToolCall", () => {
  const BODY = ".agents/skills/x/SKILL.md";

  it.each([
    ["argv redirect data", { command: ["printf", "%s", `> ${BODY}`] }],
    ["heredoc redirect data", { cmd: `cat > /tmp/notes <<'EOF'\n> ${BODY}\nEOF` }],
    ["heredoc writer data", { cmd: `cat <<EOF\ntee ${BODY}\nEOF` }],
    ["patch-looking heredoc data beside a real patch", { cmd: `apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: /tmp/real\n*** End Patch\nPATCH\ncat <<'DATA'\n*** Update File: ${BODY}\nDATA` }],
    ["quoted patch data beside a patch command", { cmd: `apply_patch '*** Begin Patch\n*** Update File: /tmp/real\n*** End Patch'; printf '%s' '*** Update File: ${BODY}'` }],
    ["malformed quote", { cmd: `echo > '${BODY}` }],
    ["sed program data", { command: ["sed", "-i", BODY, "/tmp/real"] }],
    ["perl program data", { command: ["perl", "-pi", "-e", BODY, "/tmp/real"] }]
  ])("does not author a skill from %s", (_label, input) => {
    expect(authoredSkillNamesFromToolCall("exec_command", input)).toEqual([]);
  });

  it.each([
    { cmd: `cat > '${BODY}' <<'EOF'\n> .agents/skills/other/SKILL.md\nEOF` },
    { command: ["bash", "-lc", `cat > '${BODY}' <<EOF\nbody\nEOF`] },
    { command: ["tee", BODY] }
  ])("keeps genuine targets while ignoring their data: %j", (input) => {
    expect(authoredSkillNamesFromToolCall("exec_command", input)).toEqual(["x"]);
  });

  it.each([
    ["Edit", { file_path: `/repo/${BODY}`, old_string: "a", new_string: "b" }, ["x"]],
    ["Write", { file_path: `/home/u/.claude/skills/y/SKILL.md`, content: "---" }, ["y"]],
    ["MultiEdit", { file_path: `C:\\repo\\.codex\\skills\\z\\SKILL.md`, edits: [] }, ["z"]],
    ["mcp__filesystem__write_file", { path: `/repo/${BODY}`, content: "" }, ["x"]],
    ["apply_patch", { input: `*** Begin Patch\n*** Update File: ${BODY}\n@@\n-a\n+b\n*** End Patch` }, ["x"]],
    ["functions.apply_patch", { input: `*** Begin Patch\n*** Update File: ${BODY}\n@@\n-a\n+b\n*** End Patch` }, ["x"]],
    ["apply_patch", { command: ["apply_patch", `*** Begin Patch\n*** Add File: .agents/skills/new-skill/SKILL.md\n+---\n*** End Patch`] }, ["new-skill"]],
    ["apply_patch", { input: `*** Begin Patch\n*** Update File: .agents/skills/old/SKILL.md\n*** Move to: .agents/skills/renamed/SKILL.md\n*** End Patch` }, ["old", "renamed"]],
    ["exec_command", { cmd: `cat > ${BODY} <<EOF\nbody\nEOF` }, ["x"]],
    ["exec_command", { cmd: `echo hi >> ${BODY}` }, ["x"]],
    ["exec_command", { cmd: `cat /tmp/draft | tee ${BODY}` }, ["x"]],
    ["exec_command", { cmd: `tee -a ${BODY} <<'EOF'\nmore\nEOF` }, ["x"]],
    ["exec_command", { cmd: `sed -i 's/a/b/' ${BODY}` }, ["x"]],
    ["exec_command", { cmd: `perl -pi -e 's/a/b/' ${BODY}` }, ["x"]],
    ["exec_command", { cmd: `cp /tmp/new.md ${BODY}` }, ["x"]],
    ["exec_command", { cmd: `install -m 644 /tmp/new.md ${BODY}` }, ["x"]],
    ["shell", { command: ["bash", "-lc", `mv .agents/skills/a/SKILL.md .agents/skills/b/SKILL.md`] }, ["a", "b"]],
    ["exec_command", { cmd: `apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: ${BODY}\n@@\n-a\n+b\n*** End Patch\nEOF` }, ["x"]]
  ])("%s %j authors %j", (toolName, toolInput, slugs) => {
    expect(authoredSkillNamesFromToolCall(toolName, toolInput)).toEqual(slugs);
  });

  it.each([
    ["Read", { file_path: `/repo/${BODY}` }],
    ["Edit", { file_path: "/repo/.agents/skills/x/references/api.md", old_string: "a", new_string: "b" }],
    ["Write", { file_path: "/repo/src/index.ts", content: "" }],
    ["exec_command", { cmd: `cat ${BODY}` }],
    ["exec_command", { cmd: `cat ${BODY} 2>/dev/null` }],
    ["exec_command", { cmd: `cat ${BODY} > /tmp/copy.md` }],
    ["exec_command", { cmd: `cp ${BODY} /tmp/backup.md` }],
    ["exec_command", { cmd: `sed -n 1,80p ${BODY}` }],
    ["exec_command", { cmd: `cat ${BODY} | tee /tmp/copy` }],
    ["write_stdin", { chars: `cat > ${BODY}` }],
    ["skill_view", { name: "x" }]
  ])("%s %j authors nothing", (toolName, toolInput) => {
    expect(authoredSkillNamesFromToolCall(toolName, toolInput)).toEqual([]);
  });

  // B-C3-SKILL-AUTHOR-LEXING: a missed authoring turns the read before it into a phantom load, so a
  // lexically proven write target survives whatever else the script holds.
  it.each([
    ["heredoc write followed by an fd duplication and a pipe", "Bash", { command: `cat > ${BODY} <<'EOF'\n---\nname: x\n---\nEOF\ngit status 2>&1 | tail -5` }],
    ["heredoc write followed by a command substitution", "Bash", { command: `cat > ${BODY} <<'EOF'\nbody\nEOF\necho "wrote $(wc -l < ${BODY}) lines"` }],
    ["heredoc write under a comment line", "Bash", { command: `# update the skill\ncat > ${BODY} <<'EOF'\nbody\nEOF` }],
    ["mkdir with a substitution, then a heredoc write", "exec_command", { cmd: `mkdir -p "$(dirname ${BODY})" && cat > ${BODY} <<'EOF'\nbody\nEOF` }],
    ["the Codex bash -lc argv shape", "shell", { command: ["bash", "-lc", `cat > ${BODY} <<'EOF'\nbody\nEOF\nls -la 2>&1`] }],
    ["a redirect after a quoted substitution", "Bash", { command: `echo "$(date)" > ${BODY}` }],
    ["a redirect with a trailing comment", "Bash", { command: `echo hi > ${BODY} # save` }],
    ["a redirect inside a subshell", "Bash", { command: `(cd /r && echo hi > ${BODY})` }],
    ["a redirect after an unquoted substitution", "Bash", { command: `ls $(pwd); echo hi > ${BODY}` }],
    ["a redirect after a backtick substitution", "Bash", { command: "echo `date`; echo hi > " + BODY }],
    ["a redirect after process substitutions", "Bash", { command: `diff <(cat a) <(cat b) > ${BODY}` }],
    ["a here-string write", "Bash", { command: `cat > ${BODY} <<< "body"` }],
    ["a heredoc whose delimiter line has trailing blanks", "Bash", { command: `cat > ${BODY} <<EOF\nbody\nEOF  ` }],
    ["a CRLF heredoc", "Bash", { command: `cat > ${BODY} <<EOF\r\nbody\r\nEOF\r\n` }],
    ["an unterminated heredoc", "Bash", { command: `cat > ${BODY} <<EOF\nbody` }],
    ["tee with an fd duplication", "Bash", { command: `echo hi | tee ${BODY} 2>&1` }],
    ["tee with redirections and a heredoc", "Bash", { command: `tee ${BODY} >/dev/null 2>&1 <<'EOF'\nb\nEOF` }],
    ["sudo tee", "Bash", { command: `echo hi | sudo tee ${BODY}` }],
    ["tee under an assignment prefix", "Bash", { command: `FOO=1 tee ${BODY}` }],
    ["time tee", "Bash", { command: `time tee ${BODY}` }],
    ["xargs tee", "Bash", { command: `echo a | xargs tee ${BODY}` }],
    ["env-prefixed sed -i", "Bash", { command: `env LC_ALL=C sed -i 's/a/b/' ${BODY}` }],
    ["sed -i followed by an fd duplication", "Bash", { command: `sed -i '' 's/a/b/' ${BODY} && git diff --stat 2>&1` }],
    ["cp onto the body with silenced output", "Bash", { command: `cp /tmp/a ${BODY} >/dev/null 2>&1` }],
    ["a noclobber-override redirect", "Bash", { command: `echo hi >| ${BODY}` }],
    ["a combined stdout/stderr redirect", "Bash", { command: `echo hi &> ${BODY}` }],
    ["an fd-numbered redirect", "Bash", { command: `echo hi 1>> ${BODY}` }],
    ["a redirect after a line continuation", "Bash", { command: `echo hi \\\n  > ${BODY}` }],
    ["a redirect on a brace group", "Bash", { command: `{ echo a; echo b; } > ${BODY}` }],
    ["a redirect inside an if block", "Bash", { command: `if [ -f a ]; then echo hi > ${BODY}; fi` }],
    ["tee inside an if block", "Bash", { command: `if [ -f a ]; then tee ${BODY} < /tmp/a; fi` }],
    ["a heredoc on the stdin of a redirected interpreter", "Bash", { command: `python3 - <<'PY' > ${BODY}\nprint(1)\nPY` }],
    ["a target under a variable root", "Bash", { command: `echo hi > "$ROOT/${BODY}"` }],
    ["a script fed to bash on stdin", "Bash", { command: `bash <<'EOF'\necho hi > ${BODY}\nEOF` }],
    ["tee fed by a heredoc on an earlier pipeline stage", "Bash", { command: `cat <<EOF | tee ${BODY}\nbody\nEOF` }],
    ["apply_patch with a patchText carrier", "apply_patch", { patchText: `*** Begin Patch\n*** Update File: ${BODY}\n*** End Patch` }],
    ["apply_patch given the patch as a bare string", "apply_patch", `*** Begin Patch\n*** Add File: ${BODY}\n+b\n*** End Patch`],
    ["a Hermes patch tool call", "patch", { mode: "patch", patch: `*** Begin Patch\n*** Update File: ${BODY}\n*** End Patch` }]
  ] as const)("counts %s as authoring x", (_label, toolName, toolInput) => {
    expect(authoredSkillNamesFromToolCall(toolName, toolInput)).toEqual(["x"]);
  });

  // The other direction: data that merely looks like a write is never one.
  it.each([
    ["a double-quoted redirect", "exec_command", { cmd: `echo "wrote > ${BODY}"` }],
    ["a single-quoted redirect", "Bash", { command: `echo 'see > ${BODY}'` }],
    ["a quoted redirect after an escaped quote", "Bash", { command: `echo "a \\" > ${BODY}"` }],
    ["an escaped redirect character", "Bash", { command: `echo a \\> ${BODY}` }],
    ["a commented-out redirect", "Bash", { command: `ls # > ${BODY}` }],
    ["a commented-out writer on its own line", "Bash", { command: `# tee ${BODY}\nls` }],
    ["a heredoc body holding a redirect and a writer", "Bash", { command: `cat > /tmp/n <<EOF\n> ${BODY}\ntee ${BODY}\nEOF` }],
    ["a tab-stripped heredoc body", "Bash", { command: `cat > /tmp/n <<-EOF\n\t> ${BODY}\n\tEOF` }],
    ["a heredoc body holding a substitution", "Bash", { command: `cat > /tmp/n <<EOF\n$(cat ${BODY})\nEOF` }],
    ["an unterminated heredoc body", "Bash", { command: `cat > /tmp/n <<EOF\n> ${BODY}` }],
    ["a heredoc fed to an interpreter", "Bash", { command: `python3 - <<'PY'\nprint("> ${BODY}")\nPY` }],
    ["a heredoc fed to a script file", "Bash", { command: `bash run.sh <<'EOF'\necho hi > ${BODY}\nEOF` }],
    ["a here-string holding a redirect", "Bash", { command: `cat <<< "> ${BODY}"` }],
    ["tee to another file with heredoc data", "Bash", { command: `tee /tmp/a <<'EOF'\n${BODY}\nEOF` }],
    ["a path piped into tee of another file", "Bash", { command: `echo ${BODY} | tee /tmp/list` }],
    ["a read with an fd duplication", "Bash", { command: `cat ${BODY} 2>&1` }],
    ["a read with silenced output", "Bash", { command: `cat ${BODY} >/dev/null 2>&1` }],
    ["an input redirect", "Bash", { command: `wc -l < ${BODY}` }],
    ["a read inside a substitution", "Bash", { command: `echo "$(cat ${BODY})" > /tmp/copy` }],
    ["a [[ ]] comparison", "Bash", { command: `[[ a > ${BODY} ]]` }],
    ["a sed -i program that mentions the body", "Bash", { command: `sed -i 's#${BODY}#y#' /tmp/real` }],
    ["a BSD sed -i program that mentions the body", "Bash", { command: `sed -i '' -e 's#${BODY}#y#' /tmp/real` }],
    ["a perl -i program that mentions the body", "Bash", { command: `perl -i -pe 's#${BODY}#y#' /tmp/real` }],
    ["patch text in a commit message", "Bash", { command: `git commit -m "*** Update File: ${BODY}"` }],
    ["a shell apply_patch of another file that mentions the body", "Bash", { command: `apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: /tmp/a\n@@\n+see ${BODY}\n*** End Patch\nEOF` }],
    ["an apply_patch context line that quotes a header", "apply_patch", { input: `*** Begin Patch\n*** Update File: /tmp/a\n@@\n+*** Update File: ${BODY}\n*** End Patch` }],
    ["a Hermes patch replace whose new text quotes a header", "patch", { mode: "replace", path: "/tmp/a", old_string: "a", new_string: `*** Update File: ${BODY}` }],
    ["an argv echo of a redirect", "shell", { command: ["echo", `> ${BODY}`] }],
    ["an argv bash -lc echo of a quoted redirect", "shell", { command: ["bash", "-lc", `echo '> ${BODY}'`] }],
    ["a for loop over the body with an indirect target", "Bash", { command: `for f in ${BODY}; do sed -i 's/a/b/' "$f"; done` }],
    ["a redirect whose slug is an expansion", "Bash", { command: `echo hi > .agents/skills/$name/SKILL.md` }],
    ["a terminal echo of a quoted redirect", "terminal", { command: `echo "> ${BODY}"` }]
  ] as const)("does not count %s as authoring", (_label, toolName, toolInput) => {
    expect(authoredSkillNamesFromToolCall(toolName, toolInput)).toEqual([]);
  });

  // B-AUTHOR-LEXER-PREFIX-VALUES: real writes that sit behind a prefix command whose option takes a
  // value, a shell wrapper with set-options before `-c`, an ANSI-C quote, or an arithmetic shift.
  it.each([
    ["nice with an adjustment value", `nice -n 10 tee ${BODY}`],
    ["timeout with a duration", `timeout 5 tee ${BODY}`],
    ["timeout with a kill-after value and a duration", `timeout -k 1 5 tee ${BODY}`],
    ["timeout with a signal value and a duration", `timeout -s KILL 5 tee ${BODY}`],
    ["xargs with a max-args value", `echo a | xargs -n 1 tee ${BODY}`],
    ["xargs with a replace string and cp", `ls /tmp/a | xargs -I {} cp {} ${BODY}`],
    ["sudo with a user value", `echo hi | sudo -u root tee ${BODY}`],
    ["sudo with a clustered user value", `echo hi | sudo -Eu root tee ${BODY}`],
    ["sudo with a long user value", `echo hi | sudo --user root tee ${BODY}`],
    ["sudo with a user value around a shell wrapper", `sudo -u root sh -c 'echo hi > ${BODY}'`],
    ["stdbuf with a glued mode", `stdbuf -oL tee ${BODY}`],
    ["stdbuf with a separate mode", `stdbuf -o L tee ${BODY}`],
    ["env with an unset value", `env -u FOO tee ${BODY}`],
    ["command with an option terminator", `command -- tee ${BODY}`],
    ["command with its execution-path option", `command -p tee ${BODY}`],
    ["command with both, in order", `command -p -- tee ${BODY}`],
    ["command running a writer that takes -v", `command tee -v ${BODY}`],
    ["a command -v name query redirected into the body", `command -v tee > ${BODY}`],
    ["a command -v name query followed by a real write", `command -v tee && tee ${BODY}`],
    ["an env split-string", `env -S "tee ${BODY}"`],
    ["an env split-string followed by the operand", `env -i -S "FOO=1 tee -a" ${BODY}`],
    ["ionice with class values", `ionice -c 2 -n 7 tee ${BODY}`],
    ["chrt with a priority", `chrt -f 10 tee ${BODY}`],
    ["stacked value-taking prefixes", `sudo -u root nice -n 5 timeout 10 tee ${BODY}`],
    ["bash with a set-option cluster before -c", `bash -euo pipefail -c 'echo hi > ${BODY}'`],
    ["bash with separate set-options before -c", `bash -e -o pipefail -c 'echo hi > ${BODY}'`],
    ["bash with set-options reading a heredoc script", `bash -eo pipefail <<'EOF'\necho hi > ${BODY}\nEOF`],
    ["bash -s reading a heredoc script with arguments", `bash -s -- a b <<'EOF'\necho hi > ${BODY}\nEOF`],
    ["an ANSI-C quote with an escaped apostrophe", `echo $'it\\'s' > ${BODY}`],
    ["an ANSI-C quote with an escaped apostrophe on an earlier line", `printf '%s' $'it\\'s'\necho hi > ${BODY}`],
    ["an ANSI-C quoted target", `echo hi > $'${BODY}'`],
    ["an arithmetic shift in an assignment on an earlier line", `x=$((1<<2))\necho hi > ${BODY}`],
    ["an arithmetic shift command on an earlier line", `(( y = x << 1 ))\necho $y > ${BODY}`],
    ["an arithmetic shift in an if condition", `if (( x << 1 )); then echo hi > ${BODY}; fi`],
    ["an arithmetic shift in an argument", `echo $(( 1 << 2 )) > ${BODY}`],
    ["a C-style for loop with a shift", `for ((i=1; i<8; i<<=1)); do echo $i >> ${BODY}; done`],
    ["nested subshells that look like arithmetic", `((echo hi > ${BODY}); (echo b))`],
    ["cp into the skill directory with -t", `cp -t .agents/skills/x /tmp/new/SKILL.md`]
  ])("counts a write behind %s as authoring x", (_label, command) => {
    expect(authoredSkillNamesFromToolCall("Bash", { command })).toEqual(["x"]);
  });

  it.each([
    ["nice with an adjustment value running a reader", `nice -n 10 cat ${BODY}`],
    ["timeout with a duration running a reader", `timeout 5 cat ${BODY}`],
    ["timeout whose duration slot holds a writer name", `timeout tee cat ${BODY}`],
    ["xargs with a max-args value running a reader", `echo ${BODY} | xargs -n 1 cat`],
    ["xargs with a max-args value reading the body as its list", `xargs -n 1 cat < ${BODY}`],
    ["a prefix option value named like a writer", `sudo -u tee cat ${BODY}`],
    ["an env split-string running a reader", `env -S "cat ${BODY}"`],
    ["a command -v name query", `command -v tee ${BODY}`],
    ["a command -V name query behind -p", `command -pV tee ${BODY}`],
    ["a command -v query with multiple names", `command -v tee cp ${BODY}`],
    ["a command -v name query behind another prefix", `sudo command -v tee ${BODY}`],
    ["a word named -v after the option terminator", `command -- -v ${BODY}`],
    ["a prefix command echoed as data", `echo nice -n 10 tee ${BODY}`],
    ["a double-quoted arithmetic shift beside a redirect text", `echo "$((1<<2)) > ${BODY}"`],
    ["a heredoc body holding a redirect", `cat <<EOF\n> ${BODY}\nEOF`],
    ["a heredoc body after an arithmetic shift", `x=$((1<<2))\ncat <<EOF\n> ${BODY}\ntee ${BODY}\nEOF`],
    ["an arithmetic shift before a read", `(( y = x << 1 ))\ncat ${BODY}`],
    ["a script file given a -c argument", `bash script.sh -c 'echo hi > ${BODY}' > /dev/null`],
    ["a script file after set-options, fed a heredoc", `bash -eo pipefail run.sh <<'EOF'\necho hi > ${BODY}\nEOF`],
    ["an ANSI-C quote holding a redirect", `echo $'it\\'s > ${BODY}'`],
    ["an ANSI-C quote holding a writer", `echo $'a\\\\' 'tee ${BODY}'`],
    ["cp of the body into another directory with -t", `cp -t /tmp/dir ${BODY}`],
    ["install of the body into another directory with a long target option", `install --target-directory=/tmp/dir ${BODY}`]
  ])("does not count %s as authoring", (_label, command) => {
    expect(authoredSkillNamesFromToolCall("Bash", { command })).toEqual([]);
  });

  it("does not fabricate authored skills from editor content or quoted shell text", () => {
    expect(authoredSkillNamesFromToolCall("Edit", {
      file_path: "/repo/src/example.ts",
      old_string: "old",
      new_string: `*** Update File: ${BODY}`
    })).toEqual([]);
    expect(authoredSkillNamesFromToolCall("Write", {
      file_path: "/repo/src/example.ts",
      content: `message: wrote > ${BODY}`
    })).toEqual([]);
    expect(authoredSkillNamesFromToolCall("exec_command", {
      cmd: `printf '%s\\n' '> ${BODY}'`
    })).toEqual([]);
    expect(authoredSkillNamesFromToolCall("exec_command", {
      cmd: `printf '%s\\n' '*** Update File: ${BODY}'`
    })).toEqual([]);
  });
});

describe("sessionAuthoringOnlySkillSlugs", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", sessionId: "sess_f7", actorId: "agent_codex", surface: "claude-code" };

  function event(id: string, metadata: Record<string, unknown>, overrides: Partial<HookEventRecord> = {}): HookEventRecord {
    return {
      id,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      actorId: scope.actorId,
      surface: "claude-code",
      sessionId: scope.sessionId,
      eventName: "PostToolUse",
      decision: "record",
      reason: "recorded",
      createdAt: "2026-10-03T08:00:00.000Z",
      metadata,
      ...overrides
    };
  }
  const bodyRead = (slug: string) => ({ loadedSkillNames: [slug], loadedSkillSources: [{ name: slug, slug, sourceKind: "skill_body_read" }] });
  const nativeLoad = (slug: string) => ({ loadedSkillNames: [slug], loadedSkillSources: [{ name: slug, slug, sourceKind: "native_skill_tool" }] });
  const authored = (slug: string) => ({ authoredSkillNames: [slug] });

  it.each([
    ["read then edit", [bodyRead("x"), authored("x")], ["x"]],
    ["edit then read", [authored("x"), bodyRead("x")], ["x"]],
    ["edited, never read", [authored("x")], ["x"]],
    ["native load, read and edit", [nativeLoad("x"), bodyRead("x"), authored("x")], []],
    ["a name with no source (legacy or explicit report)", [{ loadedSkillNames: ["x"] }, authored("x")], []],
    ["an explicit_report source", [{ loadedSkillNames: ["x"], loadedSkillSources: [{ name: "x", sourceKind: "explicit_report" }] }, authored("x")], []],
    ["read only, no edit", [bodyRead("x")], []],
    ["a different skill edited", [bodyRead("x"), authored("y")], ["y"]]
  ])("%s", (_label, metadatas, expected) => {
    const events = metadatas.map((metadata, index) => event(`he_${index}`, metadata));
    expect([...sessionAuthoringOnlySkillSlugs({ hookEvents: events, scope })].sort()).toEqual(expected);
  });

  it("counts the caller's current report as a load", () => {
    const events = [event("he_read", bodyRead("x")), event("he_edit", authored("x"))];
    expect([...sessionAuthoringOnlySkillSlugs({ hookEvents: events, scope, currentLoadedNames: ["x"] })]).toEqual([]);
    expect([...sessionAuthoringOnlySkillSlugs({
      hookEvents: events,
      scope,
      currentLoadedNames: ["x"],
      currentLoadedSources: [{ name: "x", slug: "x", sourceKind: "skill_body_read" }]
    })]).toEqual(["x"]);
  });

  it("ignores another actor's or surface's authoring under the same session id", () => {
    const events = [
      event("he_read", bodyRead("x")),
      event("he_edit_other_actor", authored("x"), { actorId: "agent_readonly" }),
      event("he_edit_other_surface", authored("x"), { surface: "codex" })
    ];
    expect(sessionAuthoredSkillSlugs(events, scope).size).toBe(0);
    expect(sessionAuthoringOnlySkillSlugs({ hookEvents: events, scope }).size).toBe(0);
  });

  it("drops the authored-only slug from collectSessionLoadedSkillSlugs but keeps the report license", () => {
    const events = [event("he_read", bodyRead("x")), event("he_read_y", bodyRead("y")), event("he_edit", authored("x"))];
    const collected = collectSessionLoadedSkillSlugs({ hookEvents: events, ...scope });
    expect([...collected.slugs]).toEqual(["y"]);
    expect(collected.reported).toBe(true);
  });
});
