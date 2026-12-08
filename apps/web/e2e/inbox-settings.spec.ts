import { expect, test, type Page } from "@playwright/test";

const workspaceId = "ws_demo";
const projectId = "proj_serai";

async function seedScopeCookies(page: Page) {
  await page.context().addCookies([
    {
      name: "serai_workspace_id",
      value: workspaceId,
      url: "http://app.localhost:3120"
    },
    {
      name: "serai_project_id",
      value: projectId,
      url: "http://app.localhost:3120"
    },
    {
      name: "serai_env",
      value: "Demo",
      url: "http://app.localhost:3120"
    }
  ]);
}

function envelope<T>(data: T) {
  return {
    data,
    meta: {
      generatedAt: "2026-07-07T00:00:00.000Z",
      workspaceId,
      projectId
    }
  };
}

async function mockAgentsDashboard(page: Page) {
  await page.route("**/api/dashboards/agents?**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(envelope({
        overview: {
          source: "demo",
          workspaceId,
          workspaceName: "Demo Workspace",
          projectId,
          projectName: "Serai",
          agentSessions: {
            rows: [
              {
                id: "session_codex",
                agentId: "agent_codex",
                displayName: "Codex",
                surface: "codex",
                runtimeFamily: "coding-agent",
                connectionMode: "cli",
                activity: "answering delegated work",
                isLive: true,
                lastSeenMinAgo: 2
              }
            ],
            liveCount: 1,
            total: 1
          },
          contextBundle: {
            scope: "Global + Project",
            tiles: [{ id: "memory", label: "Memory", value: "3", updatedMinAgo: 4 }]
          },
          approvalQueue: { rows: [], pendingCount: 0 },
          receiptLedger: { rows: [], total: 0 },
          skillForge: { candidate: null, stats: [{ label: "Review Mode", value: "Passive" }] },
          versionControl: { stats: [], checkpoints: [], activity: [], latestHash: "" },
          integrationRouter: { rows: [], allHealthy: true, lastCheckedMinAgo: 1 }
        },
        delegationInbox: {
          pendingCount: 1,
          rows: [
            {
              id: "question_ship",
              workspaceId,
              projectId,
              taskId: "task_ship",
              runId: "run_ship",
              body: "Ship or pause this backlog lane?",
              options: ["ship", "pause"],
              proposedDefault: "ship",
              authorActorId: "agent_codex",
              authorSurface: "codex",
              askedMinAgo: 3
            }
          ]
        }
      }))
    });
  });
}

async function mockGardenerWorkspace(page: Page) {
  await page.route("**/api/workspaces/*", async (route, request) => {
    if (request.method() === "PATCH") {
      const body = request.postDataJSON() as { gardener?: unknown };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            gardener: body.gardener
          }
        })
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          id: workspaceId,
          gardener: {
            enabled: false,
            intervalHours: 168,
            maxRecommendations: 25,
            repairAdapter: "codex/gpt-6-astra/high"
          }
        }
      })
    });
  });
}

test.describe("hub product flows", () => {
  test("answers a delegate inbox question from the agents page", async ({ page }) => {
    await seedScopeCookies(page);
    await mockAgentsDashboard(page);
    await page.route("**/api/delegation-messages/question_ship/answer", async (route, request) => {
      expect(request.method()).toBe("POST");
      const body = request.postDataJSON() as Record<string, unknown>;
      expect(body).toMatchObject({
        workspaceId,
        projectId,
        answer: "ship",
        reason: "Answered from the dashboard inbox."
      });
      // An ordinary click is not an owner override: that flag is sent only after the hub refuses
      // the answer on separation of duties and the operator confirms the override explicitly.
      expect(body).not.toHaveProperty("ownerOverride");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: { id: "question_ship", status: "answered" } })
      });
    });

    await page.goto("/agents");

    await expect(page.getByRole("heading", { name: "Agent Control Plane" })).toBeVisible();
    await expect(page.getByText("Ship or pause this backlog lane?")).toBeVisible();
    await page.getByRole("button", { name: "ship (default)" }).click();
    await expect(page.getByText("Answered.")).toBeVisible();
    await expect(page.getByText("0 delegate questions waiting")).toBeVisible();
  });

  test("saves gardener settings from the settings page", async ({ page }) => {
    await seedScopeCookies(page);
    await mockGardenerWorkspace(page);

    await page.goto("/settings");

    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await expect(page.getByText("Skill gardener")).toBeVisible();
    await page.getByLabel("Enabled").check();
    await page.getByLabel("Interval hours").fill("24");
    await page.getByLabel("Max recommendations").fill("10");
    await page.getByLabel("Repair adapter").fill("codex/gpt-5.5/high");
    await page.getByRole("button", { name: "Save" }).click();

    await expect(page.getByText("Gardener settings saved.")).toBeVisible();
    await expect(page.locator("span").filter({ hasText: /^enabled$/ })).toBeVisible();
  });
});
