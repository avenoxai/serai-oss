# Serai Hub Protocol

Use the hub as the trust boundary. The agent can reason and plan, but context, credentials, policy, approvals, receipts, and skill promotion are owned by Serai.

## Session

| Intent | CLI | MCP |
| --- | --- | --- |
| **One-call bootstrap (preferred)** — contract + identity + frame + SessionStart decision | `hub session-start --json` | `hub_session_start` |
| Read agent-first contract (fallback) | `hub agent-first --json` | `hub_get_agent_first_contract` |
| Identify agent (fallback) | `hub identify-agent --json` | `hub_identify_agent` |
| Fetch context frame (refresh / fallback) | `hub context-frame --json` | `hub_get_context_frame` |
| Start session hook (fallback) | `hub hook-start --json` | `hub_hook_event` with `SessionStart` |
| Prompt hook | `hub hook-prompt --json` | `hub_hook_event` with `UserPromptSubmit` |
| Stop hook | `hub hook-stop --json` | `hub_hook_event` with `Stop` |

`session-start` replaces the four fallback rows for bootstrap — use them individually only on an older hub build, or when you need a single piece mid-session (e.g. a fresh `context-frame` after durable state changed). `context` / `hub_get_context` remain compatibility aliases for older clients.

## Tools

| Intent | CLI | MCP |
| --- | --- | --- |
| **Invoke a governed tool (the single call)** — policy + approval consumption + attempt & final receipts + output | `hub invoke-tool --tool <name> --input '<json>' --json` | `hub_invoke_tool` |
| List scoped tools | `hub tools --limit 100 --json` | `hub_list_tools` |
| Pre-flight many planned calls (dry-run) | — | `hub_simulate_policy` |
| Reason-ahead policy check (advisory; also gates agent-native local tools) | `hub hook-pretool --tool <name> --json` | `hub_hook_event` with `PreToolUse` |
| Request approval | `hub approval --tool <name> --risk write --json` | `hub_request_approval` |
| Receipt for work done OUTSIDE invoke-tool | `hub hook-posttool --tool <name> --json` | `hub_hook_event` with `PostToolUse` |
| Manual receipt | `hub receipt --tool <name> --json` | `hub_record_receipt` |

Do not wrap `invoke-tool` in explicit pre/post hook calls — the binding wire-level PreToolUse hook fires automatically and the invoke path writes its own attempt + final receipts; the explicit calls just audit the same action twice.

## Knowledge

| Intent | CLI | MCP |
| --- | --- | --- |
| Record memory candidate | `hub memory --json` | `hub_record_memory` |
| Inspect memory provider | `hub mem0-status --json` | `hub_get_memory_provider` |
| Bootstrap mem0 agent account | `mem0 init --agent --agent-caller <agent> --json > <captured-output-json-file>` then `hub mem0-bootstrap --mem0OutputPath <captured-output-json-file> --json` | `hub_bootstrap_mem0_agent` |
| Plan first-run offload | `hub mem0-offload-plan --json` | `hub_plan_memory_offload` |
| Offload memory to mem0 | `hub mem0-offload --namespace <namespace> --subject "<subject>" --content "<fact>" --sourceReceipt <receipt-id> --json` | `hub_record_memory_offload_candidate` |
| Get Soul persona context | `hub souls --json` | `hub_get_soul_context` |
| Create Soul profile candidate | `hub soul --json` | `hub_create_soul_profile` |
| Record Soul evolution event | `hub soul-event --json` | `hub_record_soul_event` |
| Propose skill candidate | `hub add-skill --name "<name>" --description "<description>" --triggerReason "<reason>" --json` | `hub_skill_save` with explicit metadata and no body (compatibility path) |
| Save a skill body | `hub skill save <slug> --contentFile - --json` | `hub_skill_save` |
| Correct an observed closeout | `hub skill rate <slug> misled` | `hub_skill_rate` |
| Register context source | Not yet a dedicated CLI command in the skeleton | `hub_register_context_source` |

Soul is optional persona continuity. It is not factual memory, procedural skill content, workflow state, or credential storage. Use it only when `soul.injection.enabled` is true for the session lifecycle.

mem0 is the MVP external memory provider. Agents should bootstrap it at session start when missing, then offload seed memories before normal work. Raw mem0 keys must become vault references, not agent-visible text. On CLI surfaces, pass captured mem0 output by file path instead of putting key material in shell arguments.

## Encryption

| Intent | CLI | MCP |
| --- | --- | --- |
| Inspect posture | `hub encryption --json` | `hub_get_encryption_posture` |
| Encrypt payload | `hub encrypt --content "<text>" --json` | `hub_encrypt_payload` |
| Decrypt scoped excerpt | `hub decrypt --content '<sealedPayloadJson>' --json` | `hub_decrypt_payload` |

Agents may see scoped plaintext returned by policy. Agents must not receive raw durable keys.
