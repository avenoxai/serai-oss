import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as receipts } from "../app/api/dashboards/receipts/route";
import { GET as approvals } from "../app/api/dashboards/approvals/route";
import { GET as memory } from "../app/api/dashboards/memory/route";
import { POST as decide } from "../app/api/approvals/[id]/decision/route";
import { middleware } from "../middleware";

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("durable HTTP execution trust", () => {
  it("requires explicit opt-in before serving even in-memory fixture data", async () => {
    vi.stubEnv("SERAI_WEB_DEMO", undefined);
    const response = await receipts(new Request("http://localhost/api/dashboards/receipts"));
    expect(response.status).toBe(401);
  });
  it.each(["GET", "POST"] as const)("rejects no-session %s on receipts, approvals, and memory before HTTP dispatch", async (method) => {
    vi.stubEnv("SERAI_STORE_PATH", "/fixture/never-opened.jsonl");
    for (const name of ["receipts", "approvals", "memory"]) {
      const response = await middleware(new NextRequest("http://localhost/api/dashboards/" + name, { method }));
      expect(response.status).toBe(401);
    }
    for (const path of ["/board", "/app/board", "/api/board"]) {
      const board = await middleware(new NextRequest("http://localhost" + path));
      expect(board.status).toBe(404);
    }
    const action = await middleware(new NextRequest("http://localhost/app/approvals", {
      method: "POST", headers: { "next-action": "fixture-action" }
    }));
    expect(action.status).toBe(401);
  });

  it.each([undefined, "1"])("refuses anonymous JSONL reads and writes, including demo flag %s", async (demo) => {
    const root = mkdtempSync(join(tmpdir(), "web-trust-")); roots.push(root);
    const file = join(root, "store.jsonl"); writeFileSync(file, "");
    vi.stubEnv("SERAI_STORE_PATH", file);
    vi.stubEnv("SERAI_FORCE_DEMO", demo);
    for (const [name, route] of [["receipts", receipts], ["approvals", approvals], ["memory", memory]] as const) {
      const response = await route(new Request(`http://localhost/api/dashboards/${name}?workspaceId=ws_demo&projectId=proj_serai&actorId=agent_codex`));
      expect([401, 403], name).toContain(response.status);
    }
    const response = await decide(new NextRequest("http://localhost/api/approvals/approval_github_push/decision", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", decision: "approve", ownerOverride: true })
    }), { params: Promise.resolve({ id: "approval_github_push" }) });
    expect([401, 403]).toContain(response.status);
    expect(readFileSync(file, "utf8")).toBe("");
  });

  it.each(["open", "closed"])("keeps production %s rewrites on the internal origin without cf-ray", async (access) => {
    vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("SERAI_ACCESS_MODE", access);
    const request = new NextRequest("http://localhost:3091/", { headers: {
      host: "app.localhost:3091", "x-forwarded-host": "localhost:9999", "x-forwarded-proto": "http"
    } });
    const response = await middleware(request);
    const target = new URL(response.headers.get("x-middleware-rewrite")!);
    expect(target.origin).toBe(request.nextUrl.origin);
    expect(target.pathname).toBe(access === "open" ? "/app/command-center" : "/coming-soon");
  });
});
