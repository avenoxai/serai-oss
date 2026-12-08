import { AGENT_BOOTSTRAP_SKILL } from "@/content/agent-bootstrap-skill";

// Public, read-only endpoint so a human can point a fresh agent at a URL
// ("read serai.run/skill and follow it") instead of pasting a file path. Serves
// the canonical serai-agent-bootstrap router skill as raw markdown.
//
// The body is a bundled constant (not a runtime file read): the standalone
// runtime image ships only .next/standalone + static + public, not the .agents
// tree, so a request-time fs read would 404 in prod. A drift test keeps the
// bundled copy identical to .agents/skills/serai-agent-bootstrap/SKILL.md.
export const dynamic = "force-static";

export function GET() {
  return new Response(AGENT_BOOTSTRAP_SKILL, {
    status: 200,
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      // Long-lived but revalidatable: the skill changes rarely and a stale copy
      // is harmless onboarding text, so let the edge cache it aggressively.
      "cache-control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"
    }
  });
}
