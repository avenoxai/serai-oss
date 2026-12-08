import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { nearMissToolNames, rankToolCandidates, type ToolSearchCandidate } from "../src/tools/tool-search.js";
import { inventoryActionVerbs, toolQueryIntent } from "../src/tools/tool-search-relevance.js";

const candidates: ToolSearchCandidate[] = [
  { name: "git.fetch", kind: "catalog", namespace: "git", description: "Fetch remote refs." },
  { name: "hub_agent_heartbeat", kind: "hub", domain: "agents", description: "Record an agent heartbeat." },
  { name: "hub.plan_memory_offload", kind: "catalog", description: "Plan a memory offload." },
  { name: "hub_acp_descriptor", kind: "hub", domain: "tools", description: "Render an ACP descriptor." }
];

describe("SP-06 discovery relevance", () => {
  for (const query of ["git.worktree", "git.push", "collaboration.spawn_agent", "web search", "image_gen", "search_memories", "unrepresented_quasar", "!!! ???", "́̂̃", "😀", "", "  "]) {
    it(`does not substitute unrelated candidates for ${JSON.stringify(query)}`, () => {
      assert.deepEqual(rankToolCandidates(candidates, query, { relevantOnly: true }), []);
    });
  }

  it("keeps raw analytical ranking backward compatible, including zero-score diagnostics", () => {
    const raw = rankToolCandidates(candidates, "unrepresented_quasar");
    assert.equal(raw.length, candidates.length);
    assert.ok(raw.every((hit) => hit.score === 0 && hit.basis.length === 0));
  });

  it("returns only the real match rather than padding the limit with zero-score entries", () => {
    const hits = rankToolCandidates(candidates, "git.fetch", { relevantOnly: true, limit: 50 });
    assert.deepEqual(hits.map((hit) => hit.name), ["git.fetch"]);
    assert.ok(hits[0]!.score > 0);
  });

  it("puts a literal identifier ahead of its normalized sibling before applying the limit", () => {
    const twins: ToolSearchCandidate[] = [
      { name: "hub.get_context", kind: "catalog", description: "Get context." },
      { name: "hub_get_context", kind: "hub", description: "Get context." }
    ];
    for (const candidate of twins) {
      assert.equal(rankToolCandidates(twins, candidate.name, { relevantOnly: true, limit: 1 })[0]?.name, candidate.name);
    }
  });

  it("retains ambiguous prefix results, ordered deterministically and never mutated", () => {
    const tools: ToolSearchCandidate[] = [
      { name: "git.fetch_tags", kind: "catalog" },
      { name: "git.fetch_refs", kind: "catalog" }
    ];
    const before = structuredClone(tools);
    const forward = rankToolCandidates(tools, "git.fetch", { relevantOnly: true });
    assert.equal(forward.length, 2);
    assert.deepEqual(forward, rankToolCandidates([...tools].reverse(), "git.fetch", { relevantOnly: true }));
    assert.deepEqual(tools, before);
  });

  it("accepts full word evidence across name and description, not just a shared domain", () => {
    const tools: ToolSearchCandidate[] = [
      { name: "git.fetch", kind: "catalog", description: "Fetch remote refs." },
      { name: "git.inspect_tree", kind: "catalog", description: "Inspect worktree metadata." }
    ];
    assert.deepEqual(rankToolCandidates(tools, "git worktree", { relevantOnly: true }).map((hit) => hit.name), ["git.inspect_tree"]);
  });

  it("does not treat gen inside agent as word evidence", () => {
    assert.deepEqual(rankToolCandidates([candidates[1]!], "gen", { relevantOnly: true }), []);
  });

  it("does not lose capability nouns removed by the legacy score stoplist", () => {
    const tools: ToolSearchCandidate[] = [
      { name: "hub_delete_memory", kind: "hub", description: "Delete a memory." },
      { name: "hub_search_documents", kind: "hub", description: "Search documents." }
    ];
    assert.deepEqual(rankToolCandidates(tools, "delete project", { relevantOnly: true }), []);
    assert.deepEqual(rankToolCandidates(tools, "search skill", { relevantOnly: true }), []);
  });

  it("preserves Unicode words and composed/decomposed equivalence without identifier mutation", () => {
    const tools: ToolSearchCandidate[] = [
      { name: "iş", kind: "catalog" },
      { name: "github_issue_create", kind: "catalog" },
      { name: "cafe\u0301_ara", kind: "catalog" }
    ];
    assert.deepEqual(rankToolCandidates(tools, "iş", { relevantOnly: true }).map((hit) => hit.name), ["iş"]);
    assert.equal(rankToolCandidates(tools, "café ara", { relevantOnly: true })[0]?.name, "cafe\u0301_ara");
  });

  it("applies limits after relevance and preserves the 50-hit ceiling", () => {
    const many: ToolSearchCandidate[] = Array.from({ length: 80 }, (_, i) => ({ name: `git.fetch_${i}`, kind: "catalog" }));
    assert.equal(rankToolCandidates(many, "git.fetch", { relevantOnly: true, limit: 1 }).length, 1);
    assert.equal(rankToolCandidates(many, "git.fetch", { relevantOnly: true, limit: 500 }).length, 50);
    for (const limit of [0, -1, NaN, Infinity]) {
      assert.deepEqual(rankToolCandidates(many, "git.fetch", { relevantOnly: true, limit }), []);
    }
    assert.deepEqual(rankToolCandidates([], "git.fetch", { relevantOnly: true }), []);
  });
});

/**
 * Round-1 review B1: the gate shipped with `words.every(...)` over EVERY canonical segment and no
 * function-word list, so one article vetoed the exact tool the query named — `get the context
 * frame` returned `[]` against a catalog that contains `hub_get_context_frame`. Natural language
 * is the dominant shape of a `hub_find_tools` query, and none of the suites above contained one.
 */
describe("SP-06 relevance on natural-language queries", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_get_context_frame", kind: "hub", domain: "context", description: "Compile a lean context-frame.v1 response with include[] hydration and contract-hash warm-call support." },
    { name: "hub_list_pending_approvals", kind: "hub", domain: "approvals", description: "List approval requests still awaiting a verdict." },
    { name: "hub_append_worklog", kind: "hub", domain: "worklog", description: "Append a worklog entry for the active session." },
    { name: "hub_find_receipt", kind: "hub", domain: "approvals", description: "Receipt lookup by hash: turn the audit ledger into recoverable working memory." },
    { name: "hub_delete_memory", kind: "hub", domain: "memory", description: "Delete a memory." }
  ];

  it.each([
    ["get the context frame", "hub_get_context_frame"],
    ["show me pending approvals", "hub_list_pending_approvals"],
    ["write a worklog entry", "hub_append_worklog"],
    ["what is in the worklog", "hub_append_worklog"]
  ])("returns the exact-capability tool for %j", (query, expected) => {
    const hits = rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);
    assert.ok(hits.includes(expected), `expected ${expected} in ${JSON.stringify(hits)}`);
    assert.equal(hits[0], expected);
  });

  it("matches a plural query word against its singular evidence", () => {
    const hits = rankToolCandidates(catalog, "look up receipts by hash", { relevantOnly: true }).map((hit) => hit.name);
    assert.ok(hits.includes("hub_find_receipt"), JSON.stringify(hits));
  });

  it("still rejects a query whose head noun has no evidence anywhere", () => {
    // Half the words matching is not enough at two words: `delete project` must not become an
    // offer to delete a memory, and `git.worktree` must not resolve to `git.fetch`.
    assert.deepEqual(rankToolCandidates(catalog, "delete project", { relevantOnly: true }), []);
    assert.deepEqual(rankToolCandidates(catalog, "approve the deployment", { relevantOnly: true }), []);
  });

  it("falls back to the raw segments when the query is nothing but function words", () => {
    assert.deepEqual(rankToolCandidates(catalog, "what is it", { relevantOnly: true }), []);
  });
});

/**
 * Round-1 review M1: `didYouMean` runs the gate too, and a prefix-only gate cannot see a typo that
 * is not at the tail — `hub_apend_worklog` and `hub_append_wroklog` both went to `[]`. The
 * surviving MCP assertion only exercised a truncation, which still prefix-matches.
 */
describe("SP-06 relevance tolerates a bounded name typo", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_append_worklog", kind: "hub", domain: "worklog", description: "Append a worklog entry." },
    { name: "hub_append_run_event", kind: "hub", domain: "runs", description: "Append a run event." },
    { name: "hub_get_worklog", kind: "hub", domain: "worklog", description: "Read the worklog." },
    { name: "git.fetch", kind: "catalog", namespace: "git", description: "Fetch remote refs." }
  ];

  it.each(["hub_apend_worklog", "hub_append_wroklog", "hub_append_worklogg"])("suggests the canonical name for %j", (query) => {
    // `hub_append_run_event` is here on purpose: the SCORER cannot tell the two apart (neither
    // contributes the misspelt segment, both contribute `hub` and `append`), so before the
    // near-name float the alphabetical tiebreak put the wrong one first.
    const hits = rankToolCandidates(catalog, query, { relevantOnly: true, limit: 3 }).map((hit) => hit.name);
    assert.equal(hits[0], "hub_append_worklog");
  });

  it("does not let the typo budget reach an unrelated name", () => {
    assert.deepEqual(rankToolCandidates(catalog, "git.push", { relevantOnly: true }), []);
    assert.deepEqual(rankToolCandidates(catalog, "hub_delete_snapshot", { relevantOnly: true }), []);
  });

  it("gives a short query no typo budget at all", () => {
    // At five characters an edit budget of one turns every sibling into a "match".
    assert.deepEqual(rankToolCandidates([{ name: "fetch", kind: "catalog" }], "fitch", { relevantOnly: true }), []);
  });

  it("still requires a positive lexical score, so a typo must leave surviving token evidence", () => {
    // The relevance gate admits a bounded whole-name typo, but the score>0 filter is the second
    // half of the contract: a single-segment query whose only token is misspelled by a letter
    // SUBSTITUTION has nothing left to score and is not presented as a hit. A multi-segment name
    // keeps its other segments.
    assert.deepEqual(rankToolCandidates([{ name: "worklog", kind: "catalog" }], "worklug", { relevantOnly: true }), []);
    assert.equal(
      rankToolCandidates([{ name: "hub_append_worklog", kind: "hub" }], "hub_append_wroklog", { relevantOnly: true })[0]?.name,
      "hub_append_worklog"
    );
    // Round 3: a one-keystroke slip (adjacent transposition, one dropped or doubled letter) is
    // word evidence in its own right — `wroklog` is `worklog` — and carries the word-evidence floor.
    const [slip] = rankToolCandidates([{ name: "worklog", kind: "catalog" }], "wroklog", { relevantOnly: true });
    assert.ok(slip?.name === "worklog" && slip.basis.includes("word_evidence"), JSON.stringify(slip));
  });
});

/**
 * prland-0923 L5 review: the majority rule let ONE shared word carry a three-segment identifier,
 * and `hub` is that word for every registered hub tool. On the live inventory `hub_delete_project`
 * answered with `hub_apply_checkpoint_rollback`, `hub_grant_owner_elevation` and
 * `hub_patch_document_lines` — each handed an invocation route — and `hub_image_gen` resurrected
 * the unrelated-hit shape SP-06 exists to remove.
 */
describe("SP-06 relevance does not let a namespace word carry an identifier", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_delete_memory", kind: "hub", domain: "memory", description: "Delete a memory." },
    { name: "hub_apply_checkpoint_rollback", kind: "hub", domain: "versions", description: "Roll the project back to a checkpoint." },
    { name: "hub_compile_context_source", kind: "hub", domain: "context", description: "Compile a general context source." },
    { name: "hub_create_project", kind: "hub", domain: "projects", description: "Create a project in the workspace." }
  ];

  it.each([
    "hub_delete_project",
    "hub_image_gen",
    "hub delete project",
    "delete a project in the hub"
  ])("returns no substitute for %j", (query) => {
    assert.deepEqual(rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name), []);
  });

  it("still requires every word of an identifier even past two segments", () => {
    // Majority would admit `hub_apply_checkpoint_rollback` on `project` + `rollback` alone.
    assert.deepEqual(rankToolCandidates(catalog, "workspace.project_rollback", { relevantOnly: true }), []);
  });

  it("keeps exact names, namespace-only prefixes and ordinary phrasing working", () => {
    assert.equal(rankToolCandidates(catalog, "hub_create_project", { relevantOnly: true })[0]?.name, "hub_create_project");
    assert.equal(rankToolCandidates(catalog, "create a project", { relevantOnly: true })[0]?.name, "hub_create_project");
    assert.equal(rankToolCandidates(catalog, "hub", { relevantOnly: true }).length, catalog.length);
    assert.deepEqual(rankToolCandidates(catalog, "hub_memory", { relevantOnly: true }).map((hit) => hit.name), ["hub_delete_memory"]);
  });
});

/**
 * prland-0923 L5 review: the function-word list reused from skill hints was tuned for prose task
 * text, and it carries the open-class verbs `add`, `get`, `set` and `run`. Those are the
 * capability segment of real tool names (`hub_get_*` x27, `hub_set_mode`,
 * `hub_add_resource_crew_member`), so dropping them turned `add memory` into "any memory tool" —
 * hub_delete_memory included — and `get mode` into an offer to SET or CLEAR the mode.
 */
describe("SP-06 relevance keeps capability verbs as evidence", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_delete_memory", kind: "hub", domain: "memory", description: "Delete a memory." },
    { name: "hub_record_memory", kind: "hub", domain: "memory", description: "Record a memory." },
    { name: "hub_set_mode", kind: "hub", domain: "modes", description: "Switch the active mode." },
    { name: "hub_clear_mode", kind: "hub", domain: "modes", description: "Clear the active mode." },
    { name: "hub_get_active_mode", kind: "hub", domain: "modes", description: "Read the active mode." },
    { name: "hub_run_workflow", kind: "hub", domain: "workflows", description: "Start a workflow." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  // prland-0923 round 2 (R30-1): the first cut of this suite pinned `add memory` -> [] while the
  // catalog held hub_record_memory, i.e. it pinned "no memory-recording tool exists" as correct.
  // The invariant is the opposite: the recording tool leads and no delete ever does.
  it.each(["add memory", "add a memory", "hub_add_memory", "save memory", "store a memory"])(
    "answers %j with the recording tool and never with a delete",
    (query) => {
      const hits = names(query);
      assert.equal(hits[0], "hub_record_memory", JSON.stringify(hits));
      assert.ok(!hits.includes("hub_delete_memory"), JSON.stringify(hits));
    }
  );

  it("does not answer a read with a mutation that merely shares the noun", () => {
    assert.deepEqual(names("get mode"), ["hub_get_active_mode"]);
    assert.deepEqual(names("set mode"), ["hub_set_mode"]);
  });

  it("still lets a verb and its noun find the tool", () => {
    assert.deepEqual(names("run workflow"), ["hub_run_workflow"]);
    assert.equal(names("get the active mode")[0], "hub_get_active_mode");
  });

  it("maps a verb no tool name carries onto its synonym instead of dropping the tool", () => {
    const withCheckpoint = [...catalog, { name: "hub_create_checkpoint", kind: "hub" as const, description: "Create a checkpoint." }];
    assert.deepEqual(rankToolCandidates(withCheckpoint, "make a checkpoint", { relevantOnly: true }).map((hit) => hit.name), ["hub_create_checkpoint"]);
  });
});

/**
 * prland-0923 L5 review: the whole-name edit budget (2 at >=12 characters) could spend its edits
 * anywhere, so `hub_get_mode` reached `hub_set_mode` in ONE edit and the typo tier floated that
 * mutation ahead of the read the caller named; `hub_read_config` reached `hub_load_config` in
 * two. A typo lives inside a segment long enough to misspell, not in a three-letter verb.
 */
describe("SP-06 typo tolerance stays inside a segment", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_set_mode", kind: "hub", domain: "modes", description: "Switch the active mode." },
    { name: "hub_get_active_mode", kind: "hub", domain: "modes", description: "Read the active mode." },
    { name: "hub_load_config", kind: "hub", domain: "admin", description: "Load the config." },
    { name: "hub_list_tools", kind: "hub", domain: "tools", description: "List tools." },
    { name: "hub_append_worklog", kind: "hub", domain: "worklog", description: "Append a worklog entry." },
    { name: "hub_append_run_event", kind: "hub", domain: "runs", description: "Append a run event." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it("does not turn a short verb into its one-edit neighbour", () => {
    assert.deepEqual(names("hub_get_mode"), ["hub_get_active_mode"]);
  });

  it("does not spend the budget rewriting a whole short segment", () => {
    assert.deepEqual(names("hub_read_config"), []);
  });

  it.each([
    ["hub_set_mdoe", "hub_set_mode"],
    ["hub_lsit_tools", "hub_list_tools"],
    ["hub_apend_worklog", "hub_append_worklog"],
    ["hub_append_wroklog", "hub_append_worklog"],
    ["hub_append_worklogg", "hub_append_worklog"]
  ])("still floats the misspelt name %j to %j", (query, expected) => {
    assert.equal(names(query)[0], expected);
  });
});

/**
 * prland-0923 L5 review: the empty-page disclosure took its `nearest` names straight from the raw
 * scorer, whose containment test is a substring match. `image_gen` therefore disclosed
 * `hub_agent_heartbeat` ("gen" inside "agent") — the exact false positive of observation 5ee91675,
 * moved from `hits` into `relevance.nearest`. A near miss still needs one real word of evidence.
 */
describe("SP-06 near-miss names carry word evidence", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_agent_heartbeat", kind: "hub", domain: "agents", description: "Record an agent heartbeat." },
    { name: "hub_list_tools", kind: "hub", domain: "tools", description: "List tools." },
    { name: "hub_load_tools", kind: "hub", domain: "tools", description: "Load tools." },
    { name: "hub_search_memories", kind: "hub", domain: "memory", description: "Search memories." }
  ];

  it("discloses nothing for an infix-only overlap", () => {
    assert.ok(rankToolCandidates(catalog, "image_gen").some((hit) => hit.name === "hub_agent_heartbeat" && hit.score > 0));
    assert.deepEqual(nearMissToolNames(catalog, "image_gen"), []);
  });

  it("names candidates that evidence at least one query word, best first and bounded", () => {
    assert.deepEqual(nearMissToolNames(catalog, "what tools are available").sort(), ["hub_list_tools", "hub_load_tools"]);
    // Verb-only overlap is not a near miss (observation 50d3db47 expected no match for web search).
    assert.deepEqual(nearMissToolNames(catalog, "web search"), []);
    assert.deepEqual(nearMissToolNames(catalog, "memories web"), ["hub_search_memories"]);
    assert.equal(nearMissToolNames(catalog, "tools", { limit: 1 }).length, 1);
  });

  it.each(["", "   ", "sp06_absent_quasar"])("discloses nothing for %j", (query) => {
    assert.deepEqual(nearMissToolNames(catalog, query), []);
  });
});

/**
 * prland-0923 round 2 (R30-1, R30-6): a query verb is evidenced by its capability synonyms, so the
 * user's word choice cannot veto the tool, and a tool whose NAME carries every query word floats
 * ahead of tools that only share words through their description.
 */
describe("SP-06 relevance reads verbs through their capability synonyms", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_record_memory", kind: "hub", domain: "memory", description: "Record a memory." },
    { name: "hub_confirm_memory_offload", kind: "hub", domain: "memory", description: "Confirm a memory offload and record the provider receipt." },
    { name: "hub_get_document_content", kind: "hub", domain: "documents", description: "Return a document's content." },
    { name: "hub_archive_document", kind: "hub", domain: "documents", description: "Archive a document." },
    { name: "hub_patch_document_lines", kind: "hub", domain: "documents", description: "Replace or delete document lines." },
    { name: "hub_disable_member", kind: "hub", domain: "members", description: "Disable a workspace member." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it.each([
    ["read document", "hub_get_document_content"],
    ["hub_read_document", "hub_get_document_content"],
    ["delete document", "hub_archive_document"],
    ["remove member", "hub_disable_member"]
  ])("%j leads with %j", (query, expected) => {
    assert.equal(names(query)[0], expected, JSON.stringify(names(query)));
  });

  it("floats a name that carries every word ahead of one that only shares them in its description", () => {
    // Both carry `record`+`memory` evidence; only one carries both in its NAME.
    assert.equal(names("record memory")[0], "hub_record_memory");
  });

  it("takes a capability verb from the tool's name, never from description prose", () => {
    const prose: ToolSearchCandidate[] = [
      { name: "hub_create_project", kind: "hub", description: "Create a project. Archived projects stay hidden; delete is owner-only." },
      { name: "hub_set_mode", kind: "hub", description: "Switch the mode; read it back with hub_get_active_mode." }
    ];
    assert.deepEqual(rankToolCandidates(prose, "delete project", { relevantOnly: true }), []);
    assert.deepEqual(rankToolCandidates(prose, "get mode", { relevantOnly: true }), []);
  });

  it("matches a short verb only in its own inflections, never as a prefix of another word", () => {
    const tricky: ToolSearchCandidate[] = [
      { name: "hub_address_book", kind: "hub", description: "Address book entries." },
      { name: "hub_settings_panel", kind: "hub", description: "Settings." }
    ];
    assert.deepEqual(rankToolCandidates(tricky, "add book", { relevantOnly: true }), []);
    assert.deepEqual(rankToolCandidates(tricky, "set panel", { relevantOnly: true }), []);
  });
});

/**
 * prland-0923 round 2 (R30-3): `find memory` returned hub_find_receipt — a receipt-by-hash lookup
 * whose DESCRIPTION says "working memory" — as its only hit, with an invocation route, while every
 * memory tool was excluded. Description prose may corroborate a match; it cannot carry the head
 * noun. At least one query noun must be evidenced in the candidate's NAME.
 */
describe("SP-06 relevance anchors the head noun in the tool name", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_find_receipt", kind: "hub", domain: "approvals", description: "Receipt lookup by hash: turn the audit ledger into recoverable working memory." },
    { name: "hub_search_external_memory", kind: "hub", domain: "memory", description: "Search the external memory provider." },
    { name: "hub_grant_owner_elevation", kind: "hub", domain: "elevation", description: "Grant elevation; destructive capabilities (workspace/project delete) still need approval." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it.each(["find memory", "hub_find_memory", "look up a memory"])("%j never offers the receipt lookup", (query) => {
    const hits = names(query);
    assert.ok(!hits.includes("hub_find_receipt"), JSON.stringify(hits));
    assert.equal(hits[0], "hub_search_external_memory", JSON.stringify(hits));
  });

  it("does not let a description that merely mentions the words carry a mutating tool", () => {
    assert.deepEqual(names("delete a project"), []);
    assert.deepEqual(names("hub_delete_project"), []);
  });

  it("still admits a noun that the name carries even when the verb is in the name too", () => {
    assert.equal(names("find receipt")[0], "hub_find_receipt");
  });
});

/**
 * prland-0923 round 2 (R30-2), observations 5e1a0048-0000-4000-8000-000000000048 and
 * 5e1a004e-0000-4000-8000-00000000004e: clients display a hub tool as `mcp__serai__hub_find_tools`,
 * and agents search and probe schemas by that name. Under the strict identifier rule `mcp` and
 * `serai` became required words no candidate carries, so the named tool vanished from both the
 * hits and didYouMean.
 */
describe("SP-06 relevance resolves client-displayed tool names", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_find_tools", kind: "hub", domain: "tools", description: "Find hub and governed catalog tools with deterministic lexical ranking." },
    { name: "hub_get_tool_schema", kind: "hub", domain: "tools", description: "Return one hub or governed catalog tool schema." },
    { name: "hub_list_tools", kind: "hub", domain: "tools", description: "List scoped tools." },
    { name: "hub_session_start", kind: "hub", domain: "session", description: "Start a session." }
  ];
  const first = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true })[0]?.name;

  it.each([
    ["mcp__serai__hub_find_tools", "hub_find_tools"],
    ["mcp__serai__hub_get_tool_schema", "hub_get_tool_schema"],
    ["mcp__serai__hub_session_start", "hub_session_start"],
    ["MCP__serai-local__hub_find_tools", "hub_find_tools"],
    ["serai.hub_find_tools", "hub_find_tools"]
  ])("%j leads with %j", (query, expected) => {
    assert.equal(first(query), expected);
  });

  it("keeps an unqualified name that merely starts with mcp untouched", () => {
    const mcpTool: ToolSearchCandidate[] = [{ name: "mcp_connection_status", kind: "catalog", description: "Report MCP connection status." }];
    assert.equal(rankToolCandidates(mcpTool, "mcp_connection_status", { relevantOnly: true })[0]?.name, "mcp_connection_status");
  });
});

/**
 * prland-0923 round 2 (R30-4): the contract promises that a plural query word matches its singular
 * evidence (`receipts` -> `receipt`), but the gate's admission died at the `score > 0` filter —
 * the lexical scorer has no stemming — so a bare plural answered "nothing is close". The `-ies`
 * plural (`memories`) was not recognised at all.
 */
describe("SP-06 relevance keeps its plural promise", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_find_receipt", kind: "hub", domain: "approvals", description: "Receipt lookup by hash." },
    { name: "hub_record_receipt", kind: "hub", domain: "approvals", description: "Record a receipt." },
    // Domain deliberately NOT `members`: the scorer would see that token and never need the floor.
    { name: "hub_invite_member", kind: "hub", domain: "workspace", description: "Invite a member." },
    { name: "hub_search_memories", kind: "hub", domain: "memory", description: "Search stored notes." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it("answers a bare plural with the tools that carry its singular", () => {
    // Round 3 (R2-2): assert the ORDER instead of sorting it away. The read lookup leads the
    // mutating recorder; before, an alphabetical floor tie decided it.
    assert.deepEqual(names("receipts"), ["hub_find_receipt", "hub_record_receipt"]);
    assert.deepEqual(names("members"), ["hub_invite_member"]);
  });

  it("marks a hit admitted on word evidence the scorer could not see", () => {
    const [hit] = rankToolCandidates(catalog, "members", { relevantOnly: true });
    assert.ok(hit && hit.score > 0 && hit.basis.includes("word_evidence"), JSON.stringify(hit));
  });

  it("recognises the -ies plural in both directions", () => {
    assert.equal(names("memories")[0], "hub_search_memories");
    assert.equal(names("find memory")[0], "hub_search_memories");
  });

  it("gives no floor to a typo-only admission", () => {
    // A substitution is admitted by the whole-name typo leg only, which carries no floor. (A
    // transposition such as `worklgo` is a keystroke slip, which is word evidence; see above.)
    assert.deepEqual(rankToolCandidates([{ name: "worklog", kind: "catalog" }], "worklug", { relevantOnly: true }), []);
  });
});

/**
 * prland-0923 round 2 (R30-1): the empty-page disclosure ordered its names by the raw scorer, whose
 * description containment favours long prose. `what tools are available` named
 * hub_install_extension ahead of hub_list_tools, and a name-free description mention was enough to
 * be disclosed at all. A near miss must share a query word in its NAME, and the names that share
 * the most lead.
 */
describe("SP-06 near misses are ranked by name evidence", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_install_extension", kind: "hub", domain: "extensions", description: "Install an extension so more tools are available; available tools list tools available now." },
    { name: "hub_list_tools", kind: "hub", domain: "tools", description: "List scoped tools." },
    { name: "hub_load_tools", kind: "hub", domain: "tools", description: "Activate a tool domain." }
  ];

  it("leads with names that carry the query words and drops description-only mentions", () => {
    const nearest = nearMissToolNames(catalog, "what tools are available");
    assert.ok(!nearest.includes("hub_install_extension"), JSON.stringify(nearest));
    assert.deepEqual(nearest.sort(), ["hub_list_tools", "hub_load_tools"]);
  });

  it("orders by how many query words the name carries", () => {
    // The raw scorer prefers the first (its description repeats the words); the second's NAME
    // carries three of the four query words to the first's two.
    const tools: ToolSearchCandidate[] = [
      { name: "hub_list_documents", kind: "hub", description: "List documents in the project archive." },
      { name: "hub_archive_document_list", kind: "hub", description: "Archived." }
    ];
    const raw = rankToolCandidates(tools, "list document archive quasar").map((hit) => hit.name);
    assert.deepEqual(raw, ["hub_list_documents", "hub_archive_document_list"]);
    assert.deepEqual(nearMissToolNames(tools, "list document archive quasar"), ["hub_archive_document_list", "hub_list_documents"]);
  });
});

/**
 * prland-0923 round 2: a near miss that shares only the VERB (through its group) is not a retry
 * hint for the capability asked about. On the real inventory `hub_delete_project` disclosed
 * hub_disable_extension_install and hub_archive_document. Near misses are anchored on the query's
 * noun the same way hits are.
 */
describe("SP-06 near misses share the query's head noun", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_disable_extension_install", kind: "hub", description: "Disable an extension install." },
    { name: "hub_archive_document", kind: "hub", description: "Archive a document." },
    { name: "hub_create_project", kind: "hub", description: "Create a project." }
  ];

  it("drops verb-only near misses when the query names a noun", () => {
    assert.deepEqual(nearMissToolNames(catalog, "hub_delete_project"), ["hub_create_project"]);
    assert.deepEqual(nearMissToolNames(catalog, "web search"), []);
  });

  it("anchors on the verb when the query has no noun", () => {
    assert.deepEqual(nearMissToolNames(catalog, "remove").sort(), ["hub_archive_document", "hub_disable_extension_install"]);
  });
});

/**
 * prland-0923 round 3 (re-review R2-3). The name anchor answered "nothing is close" for a noun
 * that only a description carries (`vault`, `decision`) and for a four-letter plural (`runs`,
 * whose plural leg needed more than four letters).
 */
describe("SP-06 short plurals and description-only nouns are not 'nothing is close'", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_list_run_events", kind: "hub", effect: "read", description: "List the events of one run." },
    { name: "hub_rune_catalog", kind: "hub", effect: "read", description: "Catalog of runes." },
    { name: "hub_register_context_source", kind: "hub", effect: "mutate", description: "Register a vault, markdown folder, repo or URL as a context source." },
    { name: "hub_append_worklog", kind: "hub", effect: "mutate", description: "Append a worklog entry for a decision or a finding." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it("reads a four-letter plural against its singular as a whole segment", () => {
    assert.deepEqual(names("runs"), ["hub_list_run_events"]);
    assert.deepEqual(names("list runs"), ["hub_list_run_events"]);
    assert.deepEqual(names("hub_list_runs"), ["hub_list_run_events"]);
  });

  it("discloses a description-only noun as a near miss, never as a hit", () => {
    assert.deepEqual(names("vault"), []);
    assert.deepEqual(nearMissToolNames(catalog, "vault"), ["hub_register_context_source"]);
    assert.deepEqual(nearMissToolNames(catalog, "log a decision"), ["hub_append_worklog"]);
  });

  it("needs the noun as a whole word in the description, not a prefix", () => {
    // "mark" starts "markdown" in the description: not the word the caller typed.
    assert.deepEqual(nearMissToolNames(catalog, "mark"), []);
  });

  it("prefers a name that carries the noun over any description mention", () => {
    const withName: ToolSearchCandidate[] = [...catalog, { name: "hub_vault_status", kind: "hub", effect: "read", description: "Report vault status." }];
    assert.deepEqual(nearMissToolNames(withName, "vault"), ["hub_vault_status"]);
  });
});

/**
 * prland-0923 round 3 corpus: an ordinary typo or an ask word gave an empty page while the tool
 * the agent wanted was registered (`serach memory`, `lsit members`, `wroklog`, `what tools are
 * available`, `what mode am i in`).
 */
describe("SP-06 keystroke slips and ask words", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_search_memories", kind: "hub", effect: "read", description: "Search stored notes." },
    { name: "hub_list_members", kind: "hub", effect: "read", description: "List workspace members." },
    { name: "hub_append_worklog", kind: "hub", effect: "mutate", description: "Append a worklog entry." },
    { name: "hub_request_approval", kind: "hub", effect: "mutate", description: "Request an approval." },
    { name: "hub_list_tools", kind: "hub", effect: "read", description: "List tools." },
    { name: "hub_get_active_mode", kind: "hub", effect: "read", description: "Report the active mode." },
    { name: "hub_set_mode", kind: "hub", effect: "mutate", description: "Set the mode." },
    { name: "hub_clear_mode", kind: "hub", effect: "mutate", description: "Clear the mode." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it.each([
    ["serach memory", "hub_search_memories"],
    ["serch memory", "hub_search_memories"],
    ["lsit members", "hub_list_members"],
    ["wroklog", "hub_append_worklog"],
    ["aproval request", "hub_request_approval"],
    ["what tools are available", "hub_list_tools"],
    ["what mode am i in", "hub_get_active_mode"]
  ])("%j leads with %j", (query, expected) => {
    const hits = names(query);
    assert.equal(hits[0], expected, JSON.stringify(hits));
  });

  it.each([
    // A substituted letter makes another real word, a different capability: never a slip.
    ["clean mode", []],
    // Three-letter verbs have no slips: `gte` is not safely `get` rather than `set`.
    ["gte mode", []],
    // A noun slip is name evidence too.
    ["memebrs", ["hub_list_members"]]
  ] as const)("%j stays within slip bounds", (query, expected) => {
    assert.deepEqual(names(query), expected);
  });

  it("reads a verb slip as the verb, but never a verb's own inflection or an ambiguous slip", () => {
    assert.equal(toolQueryIntent("lsit members"), "read");
    assert.equal(toolQueryIntent("craete project"), "act");
    // `records` is the plural noun, not a slip of the verb `record`.
    assert.equal(toolQueryIntent("records"), "none");
  });

  it("never reads a slip as a mutation for a read ask", () => {
    // `lsit` is `list`, a read verb, so the read-only tool leads and no mutation is reached by it.
    assert.deepEqual(names("lsit mode"), ["hub_get_active_mode"]);
  });
});

/**
 * prland-0923 round 3 (re-review R2-1, R2-4). Synonym expansion must NEVER escalate risk:
 *  - the read verbs are ONE family (get/read/view/show/list/find/search/…), so `read memories`
 *    reaches hub_list_memories instead of the mutate-effect hub_get_memory_provider, and a read
 *    verb is satisfied by a read-effect tool whose name carries no verb (`health check`);
 *  - a reversible verb (archive/disable) never reaches a destructive tool (delete/remove), while
 *    delete/remove may still be served by the reversible archive/disable.
 */
describe("SP-06 synonym expansion never escalates risk", () => {
  const hubCatalog: ToolSearchCandidate[] = [
    { name: "hub_list_memories", kind: "hub", effect: "read", description: "List memories." },
    { name: "hub_search_memories", kind: "hub", effect: "read", description: "Search memories." },
    { name: "hub_get_memory_provider", kind: "hub", effect: "mutate", description: "Return (and bootstrap) the memory provider." },
    { name: "hub_list_pending_approvals", kind: "hub", effect: "read", description: "List approval requests awaiting a verdict." },
    { name: "hub_health", kind: "hub", effect: "read", description: "Return hub health axes." },
    { name: "hub_clear_mode", kind: "hub", effect: "mutate", description: "Clear the active mode." }
  ];
  const first = (catalog: ToolSearchCandidate[], query: string) => rankToolCandidates(catalog, query, { relevantOnly: true })[0]?.name;

  it.each(["read memories", "get memories", "view memories", "retrieve memories", "show my memories"])(
    "%j leads with a read memory tool, never the mutate-effect provider",
    (query) => {
      assert.match(first(hubCatalog, query) ?? "", /^hub_(list|search)_memories$/);
    }
  );

  it.each([["get approvals", "hub_list_pending_approvals"], ["see approvals", "hub_list_pending_approvals"], ["health check", "hub_health"]])(
    "%j reaches the read tool %j",
    (query, expected) => {
      assert.equal(first(hubCatalog, query), expected);
    }
  );

  it("reset reads as clear", () => {
    assert.equal(first(hubCatalog, "reset mode"), "hub_clear_mode");
  });

  const connector: ToolSearchCandidate[] = [
    { name: "github.delete_repository", kind: "catalog", namespace: "github", riskLevel: "destructive", description: "Delete a repository." },
    { name: "github.delete_webhook", kind: "catalog", namespace: "github", riskLevel: "destructive", description: "Delete a webhook." },
    { name: "gmail.delete_message", kind: "catalog", namespace: "gmail", riskLevel: "destructive", description: "Delete a message." },
    { name: "github.archive_repository", kind: "catalog", namespace: "github", riskLevel: "write", description: "Archive a repository." }
  ];

  it.each(["archive webhook", "disable repository", "disable webhook", "archive message"])(
    "%j never reaches a destructive tool",
    (query) => {
      const hits = rankToolCandidates(connector, query, { relevantOnly: true });
      assert.deepEqual(hits.filter((hit) => hit.riskLevel === "destructive").map((hit) => hit.name), []);
    }
  );

  it("still lets a delete ask be served by the reversible archive, and a delete by delete", () => {
    assert.equal(first(connector, "archive repository"), "github.archive_repository");
    assert.deepEqual(rankToolCandidates(connector, "delete repository", { relevantOnly: true }).map((hit) => hit.name).sort(), ["github.archive_repository", "github.delete_repository"]);
    assert.equal(first(connector, "remove webhook"), "github.delete_webhook");
  });

  it("does not let starting one workflow reach the run-every-due-schedule batch", () => {
    const workflows: ToolSearchCandidate[] = [
      { name: "hub_run_due_workflow_schedules", kind: "hub", effect: "mutate", description: "Run every due workflow schedule." },
      { name: "hub_session_start", kind: "hub", effect: "mutate", description: "Start a session." }
    ];
    assert.deepEqual(rankToolCandidates(workflows, "start workflow", { relevantOnly: true }), []);
    assert.deepEqual(rankToolCandidates(workflows, "launch workflow", { relevantOnly: true }), []);
    assert.equal(first(workflows, "start session"), "hub_session_start");
  });
});

/**
 * prland-0923 round 3 (re-review R2-2). Word-evidence admissions share one floor score, and ties
 * used to sort alphabetically, so a bare `checkpoints` led with hub_apply_checkpoint_rollback and
 * `extensions` with an activation. A read ask or a bare noun now puts read-only tools first, then
 * the name the query explains best; an action ask keeps coverage and score ahead of risk.
 */
describe("SP-06 ordering never leads a read or a bare noun with a mutation", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_apply_checkpoint_rollback", kind: "hub", effect: "mutate", description: "Apply a checkpoint rollback." },
    { name: "hub_create_checkpoint", kind: "hub", effect: "mutate", description: "Create a checkpoint." },
    { name: "hub_plan_checkpoint_rollback", kind: "hub", effect: "read", description: "Plan a checkpoint rollback without applying it." },
    { name: "hub_activate_session_extension", kind: "hub", effect: "mutate", description: "Activate an extension for this session." },
    { name: "hub_list_extension_catalog", kind: "hub", effect: "read", description: "List the extension catalog." },
    { name: "hub_get_memory_provider", kind: "hub", effect: "mutate", description: "Return (and bootstrap) the memory provider." },
    { name: "hub.get_memory_provider", kind: "catalog", riskLevel: "read", description: "Return the memory provider." },
    { name: "hub_list_memories", kind: "hub", effect: "read", description: "List stored notes." },
    { name: "hub_clear_mode", kind: "hub", effect: "mutate", description: "Clear the active mode." },
    { name: "hub_get_active_mode", kind: "hub", effect: "read", description: "Report the active mode." },
    { name: "hub_scratchpad_get", kind: "hub", effect: "read", description: "Read one scratchpad note." },
    { name: "hub_scratchpad_write", kind: "hub", effect: "mutate", description: "Write a scratchpad entry." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it.each([
    ["checkpoints", "hub_plan_checkpoint_rollback"],
    ["extensions", "hub_list_extension_catalog"],
    ["mode", "hub_get_active_mode"],
    ["fetch memory", "hub_list_memories"],
    ["get memory", "hub_list_memories"],
    ["read memory", "hub_list_memories"]
  ])("%j leads with the read-only %j", (query, expected) => {
    const hits = names(query);
    assert.equal(hits[0], expected, JSON.stringify(hits));
  });

  it("still offers the mutations, just not first", () => {
    assert.deepEqual(names("checkpoints").slice(1).sort(), ["hub_apply_checkpoint_rollback", "hub_create_checkpoint"]);
  });

  it("orders an action ask by how much of the name it explains", () => {
    assert.equal(names("add scratchpad note")[0], "hub_scratchpad_write");
  });

  it("gives canonical twins the more conservative risk, so a catalog read twin cannot float a mutate tool", () => {
    const twins: ToolSearchCandidate[] = [
      { name: "hub_list_memories", kind: "hub", effect: "read", description: "List stored notes." },
      { name: "hub.get_memory_provider", kind: "catalog", riskLevel: "read", description: "Return the memory provider." },
      { name: "hub_get_memory_provider", kind: "hub", effect: "mutate", description: "Return (and bootstrap) the memory provider." }
    ];
    const hits = rankToolCandidates(twins, "get memory", { relevantOnly: true }).map((hit) => hit.name);
    assert.equal(hits[0], "hub_list_memories", JSON.stringify(hits));
    assert.deepEqual(hits.slice(1).sort(), ["hub.get_memory_provider", "hub_get_memory_provider"]);
    // `read` reaches `get` only through the read family, which never reaches a mutation — and the
    // catalog twin's `read` declaration does not reopen that door.
    assert.deepEqual(rankToolCandidates(twins, "read memories", { relevantOnly: true }).map((hit) => hit.name), ["hub_list_memories"]);
  });

  it("lets a hub tool keep its own read declaration against a catalog twin that says write", () => {
    // Round-3 audit R3-1: the twin rule made hub_plan_recipe_run (declared read by the hub) a
    // mutation because its demo-catalog twin says `write`, and `view recipe plan` ranked it #9.
    const recipes: ToolSearchCandidate[] = [
      { name: "hub_list_recipes", kind: "hub", effect: "read", description: "List recipes." },
      { name: "hub_export_recipe", kind: "hub", effect: "read", description: "Export a recipe." },
      { name: "hub_plan_recipe_run", kind: "hub", effect: "read", description: "Create a governed recipe run plan." },
      { name: "hub.plan_recipe_run", kind: "catalog", riskLevel: "write", description: "Plan a recipe run through the governed tool router." },
      { name: "hub_acp_descriptor", kind: "hub", effect: "read", description: "Render a Serai ACP descriptor." },
      { name: "hub.acp_descriptor", kind: "catalog", riskLevel: "write", description: "Create an ACP descriptor capability snapshot." }
    ];
    const names = (query: string) => rankToolCandidates(recipes, query, { relevantOnly: true }).map((hit) => hit.name);
    assert.equal(names("view recipe plan")[0], "hub_plan_recipe_run");
    assert.equal(names("get recipe plan")[0], "hub_plan_recipe_run");
    // The catalog twin keeps its own `write`, so a read verb still does not reach it.
    assert.deepEqual(names("show descriptor"), ["hub_acp_descriptor"]);
  });

  it("lets a read verb reach a mutate-declared tool only as the literal verb in its name", () => {
    const skills: ToolSearchCandidate[] = [
      { name: "hub_skill_get", kind: "hub", effect: "mutate", description: "Load one skill body." },
      { name: "hub_skill_list", kind: "hub", effect: "read", description: "List skills." }
    ];
    const names = (query: string) => rankToolCandidates(skills, query, { relevantOnly: true }).map((hit) => hit.name);
    assert.deepEqual(names("get skill"), ["hub_skill_get", "hub_skill_list"]);
    assert.deepEqual(names("view skill"), ["hub_skill_list"]);
    assert.deepEqual(names("fetch skill"), ["hub_skill_list"]);
  });
});

/**
 * Round-3 audit R3-3: the all-words-in-the-name tier sat ahead of the read-first ordering, so a
 * bare noun was led by the one mutation whose name held every word.
 */
describe("SP-06 a bare noun is not led by a mutation merely because its name is complete", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_emit_war_room_event", kind: "hub", effect: "mutate", description: "Emit an event to the war room." },
    { name: "hub_war_room_snapshot", kind: "hub", effect: "read", description: "Read the war room: recent events and lanes." },
    { name: "hub_record_seat_profile_event", kind: "hub", effect: "mutate", description: "Record a seat profile event." },
    { name: "hub_list_seat_profiles", kind: "hub", effect: "read", description: "List seat profiles." },
    { name: "hub_get_memory_provider", kind: "hub", effect: "mutate", description: "Return the memory provider." },
    { name: "hub_list_memories", kind: "hub", effect: "read", description: "List stored notes." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it.each([
    ["war room events", "hub_war_room_snapshot"],
    ["war room event", "hub_war_room_snapshot"],
    ["seat profile events", "hub_list_seat_profiles"],
    // A bare noun that NAMES a tool exactly (its only other segment is the read verb it implies)
    // still leads with that tool, whatever its declared effect.
    ["memory provider", "hub_get_memory_provider"]
  ])("%j leads with %j", (query, expected) => {
    const hits = names(query);
    assert.equal(hits[0], expected, JSON.stringify(hits));
  });

  it("keeps the all-words tier for an action ask", () => {
    assert.equal(names("record seat profile event")[0], "hub_record_seat_profile_event");
  });
});

/**
 * Round-3 audit R3-4: an action verb outside the fixed capability groups (invite, approve, claim,
 * dismiss, resolve, open, trash, post) left the ask "bare", so it was ordered read-first and the
 * tool the verb names lost to reads. The verbs the inventory's own mutating names use are derived,
 * so the list cannot go stale; connector phrasing an inventory cannot supply is a fixed list.
 */
describe("SP-06 an action verb outside the groups still makes an action ask", () => {
  const hub: ToolSearchCandidate[] = [
    { name: "hub_invite_member", kind: "hub", effect: "mutate", description: "Invite a member to the workspace." },
    { name: "hub_list_members", kind: "hub", effect: "read", description: "List workspace members." },
    { name: "hub_approve_resource_promotion", kind: "hub", effect: "mutate", description: "Approve a resource promotion request." },
    { name: "hub_read_context_resource", kind: "hub", effect: "read", description: "Read one context resource." },
    { name: "hub_claim_workflow_task", kind: "hub", effect: "mutate", description: "Claim the next workflow task." },
    { name: "hub_get_workflow_task", kind: "hub", effect: "read", description: "Read one workflow task." },
    { name: "hub_list_workflow_tasks", kind: "hub", effect: "read", description: "List workflow tasks." },
    { name: "hub_coach_dismiss", kind: "hub", effect: "mutate", description: "Dismiss a coach suggestion." },
    { name: "hub_coach_suggestions", kind: "hub", effect: "read", description: "List coach suggestions." },
    { name: "hub_agent_heartbeat", kind: "hub", effect: "mutate", description: "Record an agent heartbeat." },
    { name: "hub_get_agent_contract", kind: "hub", effect: "read", description: "Read the agent contract." }
  ];
  const c = (name: string, riskLevel: string, description: string): ToolSearchCandidate =>
    ({ name, kind: "catalog", namespace: name.split(".")[0], riskLevel, description });
  const connector: ToolSearchCandidate[] = [
    c("github.create_pull_request", "write", "Open a pull request."),
    c("github.list_pull_requests", "read", "List pull requests."),
    c("github.merge_pull_request", "external", "Merge a pull request."),
    c("gmail.get_message", "read", "Get one email message."),
    c("gmail.list_messages", "read", "List email messages."),
    c("gmail.delete_message", "destructive", "Permanently delete an email message."),
    c("gmail.move_to_trash", "write", "Move an email message to trash."),
    c("slack.send_message", "external", "Post a message to a channel."),
    c("slack.get_channel_history", "read", "Fetch channel message history.")
  ];
  const first = (catalog: ToolSearchCandidate[], query: string) =>
    rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it.each([
    ["invite a new member", "hub_invite_member"],
    ["approve resource promotion request", "hub_approve_resource_promotion"],
    ["claim the next workflow task", "hub_claim_workflow_task"],
    ["dismiss coach suggestion", "hub_coach_dismiss"]
  ])("hub: %j leads with %j", (query, expected) => {
    const hits = first(hub, query);
    assert.equal(hits[0], expected, JSON.stringify(hits));
  });

  it.each([
    ["open pull request", "github.create_pull_request"],
    ["trash email message", "gmail.move_to_trash"],
    ["post message to slack", "slack.send_message"],
    ["merge pull request", "github.merge_pull_request"]
  ])("connector: %j leads with %j", (query, expected) => {
    const hits = first(connector, query);
    assert.equal(hits[0], expected, JSON.stringify(hits));
  });

  it("keeps a bare noun read-first", () => {
    assert.equal(first(hub, "members")[0], "hub_list_members");
    assert.equal(first(hub, "workflow tasks")[0], "hub_list_workflow_tasks");
  });

  it("derives action verbs from mutating names, never from nouns or read verbs", () => {
    const verbs = inventoryActionVerbs(hub);
    for (const verb of ["invite", "approve", "claim"]) assert.ok(verbs.has(verb), verb);
    // `coach` leads a read-only name and `agent` appears after a leading verb elsewhere: nouns.
    for (const noun of ["coach", "agent", "list", "get", "read"]) assert.ok(!verbs.has(noun), noun);
    assert.deepEqual([...inventoryActionVerbs(connector)].sort(), ["create", "delete", "merge", "move", "send"]);
    assert.equal(toolQueryIntent("invite a new member", verbs), "act");
    assert.equal(toolQueryIntent("members", verbs), "none");
  });
});

/**
 * Round-3 audit R3-2: hub_call's name is its namespace and one verb, so the noun anchor (a query
 * noun must be in the NAME) made it unreachable by its natural phrasing: `call tool`, `call hub
 * tool` and `call a tool by name` all lost it, where main and the PR head had it #1.
 */
describe("SP-06 a noun-less name is anchored by its description's object", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_call", kind: "hub", effect: "mutate", description: "Call a hub tool by exact name, activating that known built-in target if needed." },
    { name: "hub_invoke_tool", kind: "hub", effect: "mutate", description: "Invoke a governed tool through Serai." },
    { name: "hub_find_receipt", kind: "hub", effect: "read", description: "Find a receipt; working memory lookups by hash." },
    { name: "hub_search_memories", kind: "hub", effect: "read", description: "Search stored notes." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it.each(["call tool", "call hub tool", "call a tool by name"])("%j leads with hub_call", (query) => {
    const hits = names(query);
    assert.equal(hits[0], "hub_call", JSON.stringify(hits));
    assert.ok(hits.includes("hub_invoke_tool"), JSON.stringify(hits));
  });

  it("needs the noun as a whole word, and never lets a description anchor a name that has its own noun", () => {
    assert.ok(!names("call toolbox").includes("hub_call"));
    // hub_find_receipt's name carries a noun (receipt), so "memory" in its description does not anchor it.
    assert.deepEqual(names("find memory"), ["hub_search_memories"]);
  });
});

/**
 * Round-3 audit label `run history`: `run` parses as a verb, so the only near miss was
 * hub_get_document_history. A verb a name uses as a noun (after its leading verb, as in
 * hub_list_run_events) anchors a near miss, and a retry hint for anything but an action ask puts
 * reads before equally close mutations.
 */
describe("SP-06 near misses read a verb the inventory uses as a noun", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_list_run_events", kind: "hub", effect: "read", description: "List the events of one run." },
    { name: "hub_get_run_timeline", kind: "hub", effect: "read", description: "Return one run's timeline." },
    { name: "hub_append_run_event", kind: "hub", effect: "mutate", description: "Append an event to a run." },
    { name: "hub_finish_run", kind: "hub", effect: "mutate", description: "Finish a run." },
    { name: "hub_get_document_history", kind: "hub", effect: "read", description: "Return a document's change window." },
    { name: "hub_scratchpad_list", kind: "hub", effect: "read", description: "List scratchpad notes." },
    { name: "hub_create_project", kind: "hub", effect: "mutate", description: "Create a project." },
    { name: "hub_encrypt_payload", kind: "hub", effect: "mutate", description: "Encrypt a payload with the workspace key." },
    { name: "hub_get_encryption_posture", kind: "hub", effect: "read", description: "Report the encryption posture." }
  ];

  it("hints at the run tools for `run history`, reads first", () => {
    assert.deepEqual(rankToolCandidates(catalog, "run history", { relevantOnly: true }), []);
    const nearest = nearMissToolNames(catalog, "run history");
    assert.ok(nearest.includes("hub_list_run_events") && nearest.includes("hub_get_run_timeline"), JSON.stringify(nearest));
    assert.ok(!nearest.includes("hub_append_run_event") && !nearest.includes("hub_finish_run"), JSON.stringify(nearest));
  });

  it("never treats a verb that follows a leading noun as a noun", () => {
    // `list` in hub_scratchpad_list is that tool's verb.
    assert.deepEqual(nearMissToolNames(catalog, "list projects"), ["hub_create_project"]);
  });

  it("keeps an action ask's hints in score order", () => {
    assert.equal(nearMissToolNames(catalog, "encrypt quasar")[0], "hub_encrypt_payload");
  });
});

/**
 * The memory-governed-recall provider-name contract: `mem0 search memories` names the provider, and
 * only hub_search_external_memory's description does. Round 3's closeness ordering put the closer
 * NAME, hub_search_memories, first even though it ignores a word the caller typed.
 */
describe("SP-06 a tool that answers every query word beats a closer name that ignores one", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_search_memories", kind: "hub", effect: "read", description: "Recall native hub records by exact phrase or keywords." },
    { name: "hub_search_external_memory", kind: "hub", effect: "read", description: "Search the connected mem0 account live; the governed replacement for the mem0 provider tools." },
    { name: "hub_list_memories", kind: "hub", effect: "read", description: "List stored notes." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it("leads the provider-qualified ask with the provider recall tool", () => {
    assert.equal(names("mem0 search memories")[0], "hub_search_external_memory");
  });

  it("still leads the unqualified ask with the native tool", () => {
    assert.equal(names("search memories")[0], "hub_search_memories");
  });
});

describe("SP-06 ordering prefers the name closest to the query", () => {
  const catalog: ToolSearchCandidate[] = [
    { name: "hub_skill_find", kind: "hub", effect: "read", description: "Find skills by text." },
    { name: "hub_skill_get", kind: "hub", effect: "mutate", description: "Load one skill body." },
    { name: "hub_skill_list", kind: "hub", effect: "read", description: "List skills." },
    { name: "hub_list_memories", kind: "hub", effect: "read", description: "List stored notes." },
    { name: "hub_search_memories", kind: "hub", effect: "read", description: "Search stored notes." },
    { name: "hub_find_tools", kind: "hub", effect: "read", description: "Find tools for a task." },
    { name: "hub_list_tools", kind: "hub", effect: "read", description: "List tools." },
    { name: "hub_get_active_mode", kind: "hub", effect: "read", description: "Report the active mode." },
    { name: "hub_list_modes", kind: "hub", effect: "read", description: "List the modes." },
    { name: "hub_document_gardener", kind: "hub", effect: "read", description: "Report document upkeep; view stale pages." },
    { name: "hub_get_document_content", kind: "hub", effect: "read", description: "Return a document's content." },
    { name: "hub_list_documents", kind: "hub", effect: "read", description: "List documents." }
  ];
  const names = (query: string) => rankToolCandidates(catalog, query, { relevantOnly: true }).map((hit) => hit.name);

  it.each([
    // A name the query covers exactly leads, even when it is declared mutate.
    ["get skill", "hub_skill_get"],
    // Inside the read family, the verb's own sub-family is closer: find/search, get/view, list/show.
    ["find memory", "hub_search_memories"],
    ["search tools", "hub_find_tools"],
    ["show tools", "hub_list_tools"],
    ["get mode", "hub_get_active_mode"],
    ["check mode", "hub_get_active_mode"],
    // A name without the query's verb is further than one that carries it plus a qualifier.
    ["view document", "hub_get_document_content"]
  ])("%j leads with %j", (query, expected) => {
    const hits = names(query);
    assert.equal(hits[0], expected, JSON.stringify(hits));
  });

  it("keeps every read-family tool relevant; closeness only orders them", () => {
    assert.deepEqual(names("find memory").sort(), ["hub_list_memories", "hub_search_memories"]);
    assert.deepEqual(names("get mode").sort(), ["hub_get_active_mode", "hub_list_modes"]);
  });
});
