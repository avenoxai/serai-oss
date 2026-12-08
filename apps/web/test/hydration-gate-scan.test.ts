import { describe, expect, it } from "vitest";
import { scanHydrationGates, type ScanSourceFile } from "./helpers/hydration-gate-scan";

// Unit coverage for the WEB-1 scanner used by access-gate-public-api.test.ts. Each case is a tiny
// synthetic web tree, so a scanner regression shows up here instead of as a silently green
// invariant over the real routes.

const SEEDS = {
  loaders: ["lib/runtime-store#loadRuntimeStore"],
  gates: ["lib/scope-resolver#requireWebScope", "lib/actor-auth#authorizeWebSession"]
};

const RUNTIME = {
  path: "lib/runtime-store.ts",
  source: "export async function loadRuntimeStore(scope: unknown) { return scope; }"
};
const RESOLVER = {
  path: "lib/scope-resolver.ts",
  source: "export async function requireWebScope(db: unknown, input: unknown) { return input; }"
};
const ACTOR_AUTH = {
  path: "lib/actor-auth.ts",
  source: [
    "export async function authorizeWebSession(db: unknown) { return db; }",
    // Session check happens inside, but it runs on an already-hydrated dataset.
    "export async function authorizeWebViewer(db: unknown, dataset: unknown) { await authorizeWebSession(db); return dataset; }"
  ].join("\n")
};

function scan(...files: ScanSourceFile[]) {
  return scanHydrationGates([RUNTIME, RESOLVER, ACTOR_AUTH, ...files], SEEDS);
}

function route(path: string, body: string, imports: string): ScanSourceFile {
  return { path, source: `${imports}\nexport async function POST(request: Request) {\n${body}\n}` };
}

describe("scanHydrationGates", () => {
  it("flags a route whose DAO hydrates before its viewer check, with the full call chain", () => {
    const dao = {
      path: "lib/dao/reports.ts",
      source: [
        'import { loadRuntimeStore } from "../runtime-store";',
        'import { authorizeWebViewer } from "../actor-auth";',
        "async function loadStore(scope: unknown) { return loadRuntimeStore(scope); }",
        "export async function ingest(input: { scope: unknown }) {",
        "  const store = await loadStore(input.scope);",
        "  await authorizeWebViewer({}, store);",
        "}"
      ].join("\n")
    };
    const result = scan(dao, route("app/api/reports/route.ts", "  return ingest({ scope: 1 });", 'import { ingest } from "../../../lib/dao/reports";'));

    expect(result.offenders).toEqual([{
      route: "app/api/reports/route.ts",
      handler: "POST",
      line: 2,
      chain: ["app/api/reports/route#POST", "lib/dao/reports#ingest", "lib/dao/reports#loadStore", "lib/runtime-store#loadRuntimeStore"]
    }]);
    expect(result.handlersWithoutGate).toEqual(["app/api/reports/route.ts#POST"]);
  });

  it("accepts a DAO that resolves scope through a local gate wrapper before hydrating", () => {
    const dao = {
      path: "lib/dao/reports.ts",
      source: [
        'import { loadRuntimeStore } from "../runtime-store";',
        'import { requireWebScope as resolveWall } from "../scope-resolver";',
        "async function resolveScope(input: unknown) { return resolveWall({}, input); }",
        "export async function ingest(input: unknown) {",
        "  const scope = await resolveScope(input);",
        "  return loadRuntimeStore(scope);",
        "}"
      ].join("\n")
    };
    const result = scan(dao, route("app/api/reports/route.ts", "  return ingest({});", 'import { ingest } from "@/lib/dao/reports";'));

    expect(result.offenders).toEqual([]);
    expect(result.gatedHydratingHandlers).toEqual(["app/api/reports/route.ts#POST"]);
    expect(result.handlersWithoutGate).toEqual([]);
  });

  it("accepts a route-level gate ahead of an ungated DAO helper that takes a resolved scope", () => {
    const dao = {
      path: "lib/dao/board.ts",
      source: [
        'import * as runtime from "../runtime-store";',
        "export async function loadBoard(scope: unknown) { return runtime.loadRuntimeStore(scope); }"
      ].join("\n")
    };
    const gated = scan(dao, route(
      "app/api/board/route.ts",
      "  const scope = await requireWebScope({}, {});\n  return loadBoard(scope);",
      'import { loadBoard } from "../../../lib/dao/board";\nimport { requireWebScope } from "../../../lib/scope-resolver";'
    ));
    expect(gated.offenders).toEqual([]);

    const ungated = scan(dao, route(
      "app/api/board/route.ts",
      "  const store = await loadBoard({});\n  await requireWebScope({}, {});\n  return store;",
      'import { loadBoard } from "../../../lib/dao/board";\nimport { requireWebScope } from "../../../lib/scope-resolver";'
    ));
    expect(ungated.offenders.map((offender) => offender.chain)).toEqual([
      ["app/api/board/route#POST", "lib/dao/board#loadBoard", "lib/runtime-store#loadRuntimeStore"]
    ]);
  });

  it("follows a gate chosen through a nullish fallback, as dependency-injected DAOs do", () => {
    const dao = {
      path: "lib/dao/templates.ts",
      source: [
        'import { loadRuntimeStore } from "../runtime-store";',
        'import { requireWebScope } from "../scope-resolver";',
        "export async function readContext(deps: { requireScope?: typeof requireWebScope }) {",
        "  const scope = await (deps.requireScope ?? requireWebScope)({}, {});",
        "  return loadRuntimeStore(scope);",
        "}"
      ].join("\n")
    };
    const result = scan(dao, route("app/api/templates/route.ts", "  return readContext({});", 'import { readContext } from "../../../lib/dao/templates";'));

    expect(result.offenders).toEqual([]);
  });

  it("does not let a function that loads first and checks second act as a gate for its callers", () => {
    const dao = {
      path: "lib/dao/mixed.ts",
      source: [
        'import { loadRuntimeStore } from "../runtime-store";',
        'import { requireWebScope } from "../scope-resolver";',
        "export async function loadThenCheck() { const store = await loadRuntimeStore({}); await requireWebScope({}, {}); return store; }",
        "export async function wrapper() { await loadThenCheck(); return loadRuntimeStore({}); }"
      ].join("\n")
    };
    const result = scan(dao, route("app/api/mixed/route.ts", "  return wrapper();", 'import { wrapper } from "../../../lib/dao/mixed";'));

    expect(result.offenders.map((offender) => offender.chain)).toEqual([
      ["app/api/mixed/route#POST", "lib/dao/mixed#wrapper", "lib/dao/mixed#loadThenCheck", "lib/runtime-store#loadRuntimeStore"]
    ]);
    expect(result.gateKeys.has("lib/dao/mixed#loadThenCheck")).toBe(false);
  });

  it("lists a compute-only handler that reaches no gate, and clears it once a session gate is added", () => {
    const open = scan(route("app/api/policy/validate/route.ts", "  return request.json();", ""));
    expect(open.handlersWithoutGate).toEqual(["app/api/policy/validate/route.ts#POST"]);
    expect(open.offenders).toEqual([]);

    const closed = scan(route(
      "app/api/policy/validate/route.ts",
      "  await authorizeWebSession({});\n  return request.json();",
      'import { authorizeWebSession } from "../../../../lib/actor-auth";'
    ));
    expect(closed.handlersWithoutGate).toEqual([]);
  });

  // Review F1: handlers that are not written as `export async function GET` must still be seen.
  it.each([
    [
      "export { handler as GET, handler as POST }",
      'import { loadRuntimeStore } from "../../../lib/runtime-store";\nasync function handler() { return loadRuntimeStore({}); }\nexport { handler as GET, handler as POST };',
      ["GET", "POST"],
      ["app/api/aliased/route#handler", "lib/runtime-store#loadRuntimeStore"]
    ],
    [
      "export const GET = handler",
      'import { loadRuntimeStore } from "../../../lib/runtime-store";\nconst handler = async () => loadRuntimeStore({});\nexport const GET = handler;',
      ["GET"],
      ["app/api/aliased/route#handler", "lib/runtime-store#loadRuntimeStore"]
    ],
    [
      'export { POST } from "…"',
      'export { POST } from "../../../lib/probe-impl";',
      ["POST"],
      ["lib/probe-impl#POST", "lib/runtime-store#loadRuntimeStore"]
    ]
  ])("catches an ungated handler exported as %s", (_label, source, methods, tail) => {
    const impl = {
      path: "lib/probe-impl.ts",
      source: 'import { loadRuntimeStore } from "./runtime-store";\nexport async function POST() { return loadRuntimeStore({}); }'
    };
    const result = scan(impl, { path: "app/api/aliased/route.ts", source });

    expect(result.offenders.map((offender) => [offender.handler, offender.chain])).toEqual(
      methods.map((method) => [method, [`app/api/aliased/route#${method}`, ...tail]])
    );
    expect(result.handlersWithoutGate).toEqual(methods.map((method) => `app/api/aliased/route.ts#${method}`));
    expect(result.handlers).toEqual(methods.map((method) => `app/api/aliased/route.ts#${method}`));
  });

  it("accepts a gated handler exported by alias, and still lists an ungated compute-only alias", () => {
    const route = {
      path: "app/api/aliased/route.ts",
      source: [
        'import { loadRuntimeStore } from "../../../lib/runtime-store";',
        'import { requireWebScope } from "../../../lib/scope-resolver";',
        "async function read() { const scope = await requireWebScope({}, {}); return loadRuntimeStore(scope); }",
        "function compute() { return 1; }",
        "export { read as GET, compute as POST };"
      ].join("\n")
    };
    const result = scan(route);

    expect(result.offenders).toEqual([]);
    expect(result.gatedHydratingHandlers).toEqual(["app/api/aliased/route.ts#GET"]);
    expect(result.handlersWithoutGate).toEqual(["app/api/aliased/route.ts#POST"]);
  });

  it("ignores non-route modules and non-HTTP exports when reporting handlers", () => {
    const helper = {
      path: "app/api/dashboards/_lib/envelope.ts",
      source: 'import { loadRuntimeStore } from "../../../../lib/runtime-store";\nexport async function POST() { return loadRuntimeStore({}); }'
    };
    const nonMethod = {
      path: "app/api/things/route.ts",
      source: 'import { loadRuntimeStore } from "../../../lib/runtime-store";\nexport async function helper() { return loadRuntimeStore({}); }\nexport const dynamic = "force-dynamic";'
    };
    const result = scan(helper, nonMethod);

    expect(result.offenders).toEqual([]);
    expect(result.handlersWithoutGate).toEqual([]);
  });

  // A DAO split into modules behind a re-export surface: callers still import the surface, so the
  // scan has to follow `export { x } from` to the module that defines x. Without that, the surface
  // is a dead end and both the gate and the load behind it vanish from every caller.
  describe("re-export surfaces", () => {
    const UNGATED_IMPL = {
      path: "lib/dao/board/read.ts",
      source: [
        'import { loadRuntimeStore } from "../../runtime-store";',
        'import { authorizeWebViewer } from "../../actor-auth";',
        "export async function loadBoard() { const store = await loadRuntimeStore({}); await authorizeWebViewer({}, store); return store; }"
      ].join("\n")
    };
    const GATED_IMPL = {
      path: "lib/dao/board/read.ts",
      source: [
        'import { loadRuntimeStore } from "../../runtime-store";',
        'import { requireWebScope } from "../../scope-resolver";',
        "export async function loadBoard() { const scope = await requireWebScope({}, {}); return loadRuntimeStore(scope); }"
      ].join("\n")
    };
    const SURFACE = { path: "lib/dao/board.ts", source: 'export { loadBoard, type Board } from "./board/read";' };
    const boardRoute = route("app/api/board/route.ts", "  return loadBoard();", 'import { loadBoard } from "../../../lib/dao/board";');

    it("flags a route whose DAO hydrates before its gate behind a re-export surface", () => {
      const result = scan(UNGATED_IMPL, SURFACE, boardRoute);

      expect(result.offenders.map((offender) => offender.chain)).toEqual([
        ["app/api/board/route#POST", "lib/dao/board/read#loadBoard", "lib/runtime-store#loadRuntimeStore"]
      ]);
      expect(result.handlersWithoutGate).toEqual(["app/api/board/route.ts#POST"]);
    });

    it("counts the gate and the gated load behind a re-export surface", () => {
      const result = scan(GATED_IMPL, SURFACE, boardRoute);

      expect(result.offenders).toEqual([]);
      expect(result.handlersWithoutGate).toEqual([]);
      expect(result.gatedHydratingHandlers).toEqual(["app/api/board/route.ts#POST"]);
      expect(result.gateKeys.has("lib/dao/board/read#loadBoard")).toBe(true);
    });

    it.each([
      [
        "a renamed re-export",
        [{ path: "lib/dao/board.ts", source: 'export { loadBoard as readBoard } from "./board/read";' }],
        'import { readBoard } from "../../../lib/dao/board";',
        "  return readBoard();"
      ],
      [
        "two re-export hops",
        [
          { path: "lib/dao/board.ts", source: 'export { loadBoard } from "./board/index-a";' },
          { path: "lib/dao/board/index-a.ts", source: 'export { loadBoard } from "./read";' }
        ],
        'import { loadBoard } from "../../../lib/dao/board";',
        "  return loadBoard();"
      ],
      [
        "an import re-exported by name",
        [{ path: "lib/dao/board.ts", source: 'import { loadBoard } from "./board/read";\nexport { loadBoard as readBoard };' }],
        'import { readBoard } from "../../../lib/dao/board";',
        "  return readBoard();"
      ],
      [
        "a namespace import of the surface",
        [SURFACE],
        'import * as board from "../../../lib/dao/board";',
        "  return board.loadBoard();"
      ],
      [
        "a route that re-exports its handler from a surface",
        [
          { path: "lib/dao/board.ts", source: 'export { POST } from "./board/handler";' },
          { path: "lib/dao/board/handler.ts", source: 'import { loadBoard } from "./read";\nexport async function POST() { return loadBoard(); }' }
        ],
        "",
        ""
      ]
    ] as const)("follows %s to the hydrating function", (label, surface, imports, body) => {
      const handler = label === "a route that re-exports its handler from a surface"
        ? { path: "app/api/board/route.ts", source: 'export { POST } from "../../../lib/dao/board";' }
        : route("app/api/board/route.ts", body, imports);
      const ungated = scan(UNGATED_IMPL, ...surface, handler);
      expect(ungated.offenders.map((offender) => `${offender.route}#${offender.handler}`)).toEqual(["app/api/board/route.ts#POST"]);
      expect(ungated.offenders[0]!.chain.slice(-2)).toEqual(["lib/dao/board/read#loadBoard", "lib/runtime-store#loadRuntimeStore"]);

      const gated = scan(GATED_IMPL, ...surface, handler);
      expect(gated.offenders).toEqual([]);
      expect(gated.handlersWithoutGate).toEqual([]);
      expect(gated.gatedHydratingHandlers).toEqual(["app/api/board/route.ts#POST"]);
    });

    it("keeps a local function distinct from a same-named re-export of another module", () => {
      // `lib/dao/mixed#load` is two things: a private local helper that is gated, and an exported
      // alias of the ungated loader next door. Local calls must keep meaning the local helper.
      const mixed = {
        path: "lib/dao/mixed.ts",
        source: [
          'import { loadRuntimeStore } from "../runtime-store";',
          'import { requireWebScope } from "../scope-resolver";',
          'import { loadBoard } from "./board/read";',
          "async function load() { const scope = await requireWebScope({}, {}); return loadRuntimeStore(scope); }",
          "export async function readLocal() { return load(); }",
          "export { loadBoard as loadElsewhere };"
        ].join("\n")
      };
      const local = scan(UNGATED_IMPL, mixed, route("app/api/mixed/route.ts", "  return readLocal();", 'import { readLocal } from "../../../lib/dao/mixed";'));
      expect(local.offenders).toEqual([]);
      expect(local.gatedHydratingHandlers).toEqual(["app/api/mixed/route.ts#POST"]);

      const elsewhere = scan(UNGATED_IMPL, mixed, route("app/api/mixed/route.ts", "  return loadElsewhere();", 'import { loadElsewhere } from "../../../lib/dao/mixed";'));
      expect(elsewhere.offenders.map((offender) => offender.chain)).toEqual([
        ["app/api/mixed/route#POST", "lib/dao/board/read#loadBoard", "lib/runtime-store#loadRuntimeStore"]
      ]);
    });

    it("never treats a re-export of a seed gate's name as replacing the seed", () => {
      // A module that re-exports under a seed key must not redirect the primitive gate elsewhere.
      const shadow = { path: "lib/scope-resolver-shadow.ts", source: "export async function requireWebScope() { return 1; }" };
      const result = scanHydrationGates(
        [RUNTIME, { path: "lib/scope-resolver.ts", source: 'export { requireWebScope } from "./scope-resolver-shadow";' }, shadow, ACTOR_AUTH,
          route("app/api/x/route.ts", "  const scope = await requireWebScope({}, {});\n  return loadRuntimeStore(scope);",
            'import { requireWebScope } from "../../../lib/scope-resolver";\nimport { loadRuntimeStore } from "../../../lib/runtime-store";')],
        SEEDS
      );

      expect(result.offenders).toEqual([]);
      expect(result.handlersWithoutGate).toEqual([]);
    });

    // The verdict must not depend on the order the files are listed in. A DAO module that calls a
    // gate wrapper kept in a sibling file is read before that sibling in one order and after it in
    // the other; a scan that settles "hydrating" before it knows the wrapper is a gate would report
    // a correctly gated handler in exactly one of the two.
    describe("a gate wrapper defined in a sibling module", () => {
      const scopeModule = {
        path: "lib/dao/board/scope.ts",
        source: 'import { requireWebScope } from "../../scope-resolver";\nexport async function resolveScope(input: unknown) { return requireWebScope({}, input); }'
      };
      const gatedReader = {
        path: "lib/dao/board/read.ts",
        source: [
          'import { loadRuntimeStore } from "../../runtime-store";',
          'import { resolveScope } from "./scope";',
          "async function loadStore(scope: unknown) { return loadRuntimeStore(scope); }",
          "export async function loadBoard() { const scope = await resolveScope({}); return loadStore(scope); }"
        ].join("\n")
      };
      const loadFirstReader = {
        path: "lib/dao/board/read.ts",
        source: [
          'import { loadRuntimeStore } from "../../runtime-store";',
          'import { resolveScope } from "./scope";',
          "export async function loadBoard() { const store = await loadRuntimeStore({}); await resolveScope({}); return store; }"
        ].join("\n")
      };
      const orders: Array<[string, (files: ScanSourceFile[]) => ScanSourceFile[]]> = [
        ["callers listed first", (files) => files],
        ["callers listed last", (files) => [...files].reverse()]
      ];

      it.each(orders)("accepts the gated reader with %s", (_label, order) => {
        const result = scanHydrationGates(order([boardRoute, SURFACE, gatedReader, scopeModule, RUNTIME, RESOLVER, ACTOR_AUTH]), SEEDS);

        expect(result.offenders).toEqual([]);
        expect(result.handlersWithoutGate).toEqual([]);
        expect(result.gatedHydratingHandlers).toEqual(["app/api/board/route.ts#POST"]);
        expect(result.gateKeys.has("lib/dao/board/scope#resolveScope")).toBe(true);
        expect(result.hydratingKeys.has("lib/dao/board/read#loadBoard")).toBe(false);
      });

      it.each(orders)("still flags a reader that loads before calling the wrapper with %s", (_label, order) => {
        const result = scanHydrationGates(order([boardRoute, SURFACE, loadFirstReader, scopeModule, RUNTIME, RESOLVER, ACTOR_AUTH]), SEEDS);

        expect(result.offenders.map((offender) => offender.chain)).toEqual([
          ["app/api/board/route#POST", "lib/dao/board/read#loadBoard", "lib/runtime-store#loadRuntimeStore"]
        ]);
        expect(result.gateKeys.has("lib/dao/board/read#loadBoard")).toBe(false);
      });

      it.each(orders)("withdraws a wrapper that itself loads before its gate with %s", (_label, order) => {
        const loadFirstScope = {
          path: "lib/dao/board/scope.ts",
          source: [
            'import { loadRuntimeStore } from "../../runtime-store";',
            'import { requireWebScope } from "../../scope-resolver";',
            "export async function resolveScope(input: unknown) { await loadRuntimeStore({}); return requireWebScope({}, input); }"
          ].join("\n")
        };
        const result = scanHydrationGates(order([boardRoute, SURFACE, gatedReader, loadFirstScope, RUNTIME, RESOLVER, ACTOR_AUTH]), SEEDS);

        // Which of the two loads the chain names depends on the visit order; that the handler is an
        // offender, and that the wrapper is a load rather than a gate, does not.
        expect(result.offenders.map((offender) => `${offender.route}#${offender.handler}`)).toEqual(["app/api/board/route.ts#POST"]);
        expect(result.offenders[0]!.chain.slice(0, 2)).toEqual(["app/api/board/route#POST", "lib/dao/board/read#loadBoard"]);
        expect(result.offenders[0]!.chain.at(-1)).toBe("lib/runtime-store#loadRuntimeStore");
        expect(result.hydratingKeys.has("lib/dao/board/scope#resolveScope")).toBe(true);
        expect(result.gateKeys.has("lib/dao/board/scope#resolveScope")).toBe(false);
        expect(result.handlersWithoutGate).toEqual(["app/api/board/route.ts#POST"]);
      });
    });

    it("terminates on a re-export cycle and leaves the call unknown rather than gated", () => {
      const a = { path: "lib/dao/a.ts", source: 'export { load } from "./b";' };
      const b = { path: "lib/dao/b.ts", source: 'export { load } from "./a";' };
      const result = scan(a, b, route("app/api/cycle/route.ts", "  return load();", 'import { load } from "../../../lib/dao/a";'));

      expect(result.offenders).toEqual([]);
      expect(result.handlersWithoutGate).toEqual(["app/api/cycle/route.ts#POST"]);
      expect(result.gatedHydratingHandlers).toEqual([]);
    });
  });
});
