# Serai local quickstart

Start with a local SQLite store — or the JSONL alternative — without Supabase, an embedding key, or an LLM key. The connected agent does the reasoning; Serai supplies context, policy, and receipts. The examples use Codex throughout.


## 1. Install and build

You need Git, Node.js 22 or newer, and the repository-pinned pnpm version (`corepack enable` if pnpm is unavailable). From the Serai checkout:

```bash
pnpm install
pnpm --filter @serai/core build
pnpm --filter @serai/bench build
pnpm --filter @serai/mcp-server build
pnpm --filter @serai/cli build
export SERAI_CHECKOUT="$PWD"
```

Use the built entrypoint for this walkthrough. It does not automatically load a checkout `.env` file:

```bash
hub() { node "$SERAI_CHECKOUT/apps/cli/dist/index.js" "$@"; }
```

## 2. Configure durable local storage

In a shell without Supabase credentials or other Serai runtime overrides, select SQLite explicitly, give it its own file, and allow the initial creation:

```bash
mkdir -p "$HOME/.serai"
export SERAI_STORE_MODE=sqlite
export SERAI_STORE_PATH="$HOME/.serai/store.sqlite"
export SERAI_SQLITE_CREATE_IF_MISSING=1
```

Nothing here is automatic. `SERAI_STORE_MODE=sqlite` is what selects the SQLite backend and it requires `SERAI_STORE_PATH`; a bare `SERAI_STORE_PATH` still selects JSONL (`packages/core/src/store/runtime.ts`).

After the first successful connect, unset `SERAI_SQLITE_CREATE_IF_MISSING` so a missing file fails closed instead of creating a replacement ledger. Keep the mode and path consistent across terminals and MCP clients.

For the append-only JSONL store instead, choose its own file:

```bash
export SERAI_STORE_MODE=jsonl
export SERAI_STORE_PATH="$HOME/.serai/store.jsonl"
```

Keep whichever store file you chose: it contains the local workspace, enrollment, memories, and receipts. An unset store path selects transient memory and enrollment refuses with `no_durable_backend`. Do not set `SERAI_RUNTIME_MODE=demo` for this real enrollment; demo mode loads fixture identities.

Repeat those exports in each terminal, or add them to your shell startup file. GUI MCP clients need the same absolute `SERAI_STORE_PATH` in their server environment; they may not inherit your shell's environment. A hub URL alone is not a remote backend or a way to upload a local enrollment. Hosted/team setup is a separate Supabase-backed installation.

## 3. Enroll and bind a clean repository

Use your own unbound Git repository. To try a disposable example without inheriting a binding from the Serai checkout:

```bash
SERAI_PROJECT_DIR="$(mktemp -d)"
cd "$SERAI_PROJECT_DIR"
git init -q
hub connect --surfaces codex --json
```

Connect saves an enrollment under `~/.serai/agent.codex.json` (legacy installs may use `agent.json`), writes `.serai/config.json` in this repository, and installs the surface wiring. The local enrollment remains `pending`; output identifies the local backend and store path and omits a hosted claim URL. The local owner manages approvals in this store. Keep running the local commands below without a hosted signup.

Restart the agent client after wiring changes. For MCP, use the same HOME, store mode and store path and set `SERAI_MCP_SURFACE=codex`. Credential-free MCP startup resolves the saved enrollment token against that store to infer the actor. The server revalidates that enrollment before each scoped call, so revocation takes effect without a restart. The repository's binding still selects the project.

## 4. Start a bounded context session

Stay in the repository connected above:

```bash
hub session-start --surface codex --task "Complete the Serai quickstart" --json
```

The response includes:

```json
{
  "identity": { "actor": { "id": "...", "surface": "codex" } },
  "frame": { "version": "context-frame.v1", "contextSnapshotId": "..." },
  "sessionStart": { "decision": "record" }
}
```

For another bounded context read, use `hub context-frame --surface codex --json`. The legacy `context` command returns the full bundle and is unnecessary for this walkthrough. Without an embedding key, local retrieval falls back to lexical matching.

## 5. Governed read and receipt reload

The first governed read is the small execution-contract endpoint:

```bash
hub invoke-tool --surface codex --tool hub.get_agent_first_contract --input '{}' --json
hub receipts --surface codex --json
```

Check `decision: "executed"`, `output.primaryDriver: "connected-agent"`, and `receipt.status: "executed"`. The second command starts a new process; its receipt list must contain the invocation's receipt ID. `hub invoke-tool` exits 0 only for `executed` (or a `host_execution_ticket` handed to the host with `--hostTransport`) and 1 for every other decision — `needs_approval`, `blocked`, `failed`, or one it does not recognise — while still printing the full result JSON. A zero exit alone is still not evidence that the side effect is durable; verify the decision and receipt status. Keep that `receipt.id`: step 6 cites it as the memory write's evidence.

The invocation records its own policy decision, attempt, and final receipt. Do not add separate pre-tool and post-tool calls around it.

## 6. Memory and session closeout

Fresh and upgraded local stores include the native memory route with write approval required. Every memory proposal cites receipt evidence (`--sourceReceipt`) and carries an idempotency key (`--idempotencyKey`), so a retry replays the same proposal instead of creating a second one. First request the write, citing the governed read from step 5:

```bash
SERAI_SOURCE_RECEIPT="<receipt.id from the step 5 invoke-tool response>"
hub memory record --surface codex --namespace quickstart --subject "Project convention" --content "Quickstart project uses a durable local store." --sourceReceipt "$SERAI_SOURCE_RECEIPT" --idempotencyKey quickstart-project-convention --json
```

Expect `decision: "needs_approval"` and exit status 1: the write has not run yet, and `hub memory record` follows the same exit rule as `hub invoke-tool` (0 only when the tool actually ran). The full result JSON still prints; copy `approval.id` into `SERAI_APPROVAL_ID`. As the local owner, approve the exact request and retry the same input, with the same evidence and key, using `--approvalId`:

```bash
SERAI_APPROVAL_ID="<approval.id from the previous response>"
hub approval decide --surface codex --approval "$SERAI_APPROVAL_ID" --decision approve --ownerOverride --reason "Local owner approves the quickstart memory" --json
hub memory record --surface codex --namespace quickstart --subject "Project convention" --content "Quickstart project uses a durable local store." --sourceReceipt "$SERAI_SOURCE_RECEIPT" --idempotencyKey quickstart-project-convention --approvalId "$SERAI_APPROVAL_ID" --json
hub memory search --surface codex --query "Quickstart project" --json
```

`--ownerOverride` explicitly records the single-owner exception to separation of duties; it does not disable write approvals. A distinct authorized owner/admin can decide without that flag. Verify `decision: "executed"` and the matching approval ID on the write receipt. The final command starts another process and returns the authored text as `snippet`, its memory ID, and owner provenance. Never treat an approval request as a successful memory write.

For a session that completed its work:

```bash
hub hook-stop --surface codex --json
hub skill-forge --surface codex --task "Complete the Serai quickstart" --loadedSkill "serai-agent-bootstrap,serai-skill-forge" --noSkillReason "One-time onboarding run; no repeated reusable workflow yet." --json
```

## Optional web demo

The credential-free web demo uses fixture data, separate from the durable local enrollment above:

```bash
cd "$SERAI_CHECKOUT"
SERAI_RUNTIME_MODE=demo SERAI_ACCESS_MODE=open pnpm dev:web
```

Open `http://app.localhost:3000` for the hub and `http://localhost:3000` for the marketing site. The open-access switch is for this local fixture demo.

See [`CLI_REFERENCE.md`](CLI_REFERENCE.md) for the complete command inventory.
