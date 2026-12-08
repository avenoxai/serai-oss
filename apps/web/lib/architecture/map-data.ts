// Public architecture map content for serai.run/architecture, in English and Turkish.
//
// What this is: the plain-language "what does what" copy behind the interactive
// architecture page. Every layer, cluster, node, edge, and spine flow (A–K) says what the
// piece is for or why the wire exists. It does not describe how the piece is built.
//
// Update rule: this file mirrors the ids in docs/system-map.html (the `const DATA` blob):
// the same layer and cluster ids, the same node ids with the same layer and cluster, the
// same edges (from, to, kind, including repeated pairs), and the same flows with the same
// ordered steps. When a change adds, removes, or rewires anything there, update this file
// in the same change. test/architecture-map-drift.test.ts fails until both agree.
//
// Public-content rule: anonymous visitors read this page. Never put internals here: no
// table or column names, file paths, env var names, CLI flags or verb lists, hostnames,
// IPs, server providers or network topology, credential names, ticket or wave codes,
// internal status notes, or internal code names. Public integrations (Supabase, Composio,
// mem0, Gemini, Cloudflare, GitHub, MCP, the agents themselves) may be named.
// test/architecture-map-content.test.ts enforces length caps, bilingual completeness, and
// a denylist scan. If a legitimate sentence trips the scan, rewrite the sentence.
//
// Turkish glossary (keep it consistent; standard dev terms stay in English):
//   agent → ajan · approval → onay · audit → denetim · governed → denetimli
//   governance → yönetişim · check/gate (verb) → kontrol etmek · gate (noun) → kapı
//   checkpoint → kontrol noktası · connector → bağlayıcı · context → bağlam
//   coverage → kapsama oranı · scope → kapsam · credential → kimlik bilgisi
//   crew → ekip · curation → kürasyon · edit → düzenleme · dataset → veri seti
//   delegation → delegasyon · fleet → filo · lane → kulvar
//   conductor/orchestrator → orkestratör · handoff → devir · host (machine) → sunucu
//   memory → hafıza · operation → operasyon · cycle → döngü · policy → politika
//   promotion → yükseltme · receipt → makbuz · recipe → tarif · run → çalıştırma
//   schedule → zamanlama · seat → koltuk · session → oturum · surface → yüzey
//   sync → senkronizasyon · task → görev · template → şablon · tool → araç
//   tool router → araç yönlendirici · trigger → tetikleyici · tuning → ince ayar
//   settings → ayarlar · vault → kasa · workspace → çalışma alanı
//   append-only → yalnızca eklemeli · tamper-evident → üzerinde oynanırsa belli olan
//   (never "değiştirilemez": the receipt chain allows ownership-only re-homes).
//   Kept in English: skill, hook, token, embedding, retrieval, heartbeat, backend, MCP,
//   CLI, API, KPI, ROI, commit, deploy, branch, repo, runbook, pipeline, prompt.
//   Proper nouns stay as-is: Coach, Skill Forge, War Room, Worklog, Command Center,
//   Logic Graph, Soul, Harness, Curator.
import type { ArchitectureMap } from "./types";

export const ARCHITECTURE_MAP: ArchitectureMap = {
  layers: [
    {
      id: "agents",
      name: {
        en: "Agents",
        tr: "Ajanlar",
      },
      blurb: {
        en: "The external agents and people that plug into Serai; they do the reasoning, and Serai never replaces them.",
        tr: "Serai'ye bağlanan harici ajanlar ve insanlar; akıl yürütmeyi onlar yapar, Serai onların yerini almaz.",
      },
    },
    {
      id: "surfaces",
      name: {
        en: "Surfaces",
        tr: "Yüzeyler",
      },
      blurb: {
        en: "The entry points agents and people use to reach the hub: CLI, MCP, web app, owner API, lifecycle hooks, and installed skills.",
        tr: "Ajanların ve insanların hub'a ulaştığı giriş noktaları: CLI, MCP, web uygulaması, sahip API'si, yaşam döngüsü hook'ları ve kurulu skill'ler.",
      },
    },
    {
      id: "core",
      name: {
        en: "Core subsystems",
        tr: "Çekirdek alt sistemler",
      },
      blurb: {
        en: "The hub's logic for context, governance, delegation, knowledge, skills, and tools, written as deterministic code with no generative LLM inside.",
        tr: "Bağlam, yönetişim, delegasyon, bilgi, skill ve araçlar için hub mantığı; içinde üretken LLM bulunmayan deterministik kod.",
      },
    },
    {
      id: "data",
      name: {
        en: "Store + data",
        tr: "Depo ve veri",
      },
      blurb: {
        en: "Durable state and the store layer in front of it, with records scoped to a workspace and, where it applies, a project.",
        tr: "Kalıcı durum ve önündeki depo katmanı; kayıtlar bir çalışma alanına, gerektiğinde de bir projeye bağlıdır.",
      },
    },
    {
      id: "external",
      name: {
        en: "External + deploy",
        tr: "Harici servisler ve deploy",
      },
      blurb: {
        en: "Third-party services Serai integrates with, plus the infrastructure that runs the hub in production.",
        tr: "Serai'nin entegre olduğu üçüncü taraf servisler ve hub'ı production'da çalıştıran altyapı.",
      },
    },
  ],
  clusters: [
    {
      id: "ctx",
      name: {
        en: "Context & Retrieval",
        tr: "Bağlam ve Retrieval",
      },
      blurb: {
        en: "Builds each agent's working context from ranked, cited, budgeted knowledge across docs, memory, skills, and history.",
        tr: "Her ajanın çalışma bağlamını belgelerden, hafızadan, skill'lerden ve geçmişten gelen sıralı, kaynaklı ve bütçeli bilgiyle kurar.",
      },
    },
    {
      id: "gov",
      name: {
        en: "Governance & Audit",
        tr: "Yönetişim ve Denetim",
      },
      blurb: {
        en: "Decides what may run, asks for approval when needed, and keeps a tamper-evident record of everything that happened.",
        tr: "Neyin çalışabileceğine karar verir, gerektiğinde onay ister ve olan her şeyin, üzerinde oynanırsa belli olan bir kaydını tutar.",
      },
    },
    {
      id: "del",
      name: {
        en: "Delegation & Runs",
        tr: "Delegasyon ve Çalıştırmalar",
      },
      blurb: {
        en: "Moves work between agents and across time: runs, delegated tasks, fleets, schedules, operations, and live activity.",
        tr: "İşi ajanlar arasında ve zaman içinde taşır: çalıştırmalar, devredilen görevler, filolar, zamanlamalar, operasyonlar ve canlı etkinlik.",
      },
    },
    {
      id: "know",
      name: {
        en: "Knowledge & Memory",
        tr: "Bilgi ve Hafıza",
      },
      blurb: {
        en: "The durable knowledge agents share: memories, facts, documents, and goals.",
        tr: "Ajanların paylaştığı kalıcı bilgi: hafıza kayıtları, gerçekler, belgeler ve hedefler.",
      },
    },
    {
      id: "skill",
      name: {
        en: "Skills",
        tr: "Skill'ler",
      },
      blurb: {
        en: "Procedural memory: proven workflows captured as skills and kept in sync across every agent.",
        tr: "Prosedürel hafıza: kanıtlanmış iş akışları skill olarak yakalanır ve tüm ajanlarda senkron tutulur.",
      },
    },
    {
      id: "conn",
      name: {
        en: "Connectivity & Tools",
        tr: "Bağlantı ve Araçlar",
      },
      blurb: {
        en: "How agents and tools plug in: agent identity, connectors, templates, and the governed tool router.",
        tr: "Ajanların ve araçların nasıl bağlandığı: ajan kimliği, bağlayıcılar, şablonlar ve denetimli araç yönlendirici.",
      },
    },
    {
      id: "plat",
      name: {
        en: "Platform",
        tr: "Platform",
      },
      blurb: {
        en: "Shared machinery: the agent harness, tuning, health, storage upkeep, and collaboration.",
        tr: "Ortak altyapı: ajan harness'ı, ince ayar, sağlık, depolama bakımı ve iş birliği.",
      },
    },
  ],
  nodes: [
    // ---- Agents ----
    {
      id: "claude-code",
      layer: "agents",
      label: {
        en: "Claude Code",
        tr: "Claude Code",
      },
      purpose: {
        en: "Anthropic's terminal coding agent. It reaches Serai mainly through the hub CLI and lifecycle hooks, with MCP as a fallback.",
        tr: "Anthropic'in terminalde çalışan kodlama ajanı. Serai'ye çoğunlukla hub CLI'ı ve yaşam döngüsü hook'larıyla, yedek olarak da MCP ile bağlanır.",
      },
      does: [
        {
          en: "Runs the full hook lifecycle in connected repos",
          tr: "Bağlı repolarda tüm hook yaşam döngüsünü çalıştırır",
        },
        {
          en: "Loads installed Serai skills on demand",
          tr: "Kurulu Serai skill'lerini ihtiyaç anında yükler",
        },
        {
          en: "Does the reasoning; the hub keeps state and audit",
          tr: "Akıl yürütmeyi o yapar; durum ve denetim hub'da kalır",
        },
      ],
    },
    {
      id: "codex",
      layer: "agents",
      label: {
        en: "Codex",
        tr: "Codex",
      },
      purpose: {
        en: "OpenAI's coding agent. It uses the CLI with MCP as a fallback, and also runs as parallel delegate lanes inside fleets.",
        tr: "OpenAI'ın kodlama ajanı. CLI'ı kullanır, yedek olarak MCP'ye geçer; filolarda paralel çalışan delege kulvarları olarak da görev alır.",
      },
      does: [
        {
          en: "Connects through the CLI, with MCP as fallback",
          tr: "CLI ile bağlanır, yedeği MCP'dir",
        },
        {
          en: "Runs as delegate lanes launched by a conductor",
          tr: "Bir orkestratörün başlattığı delege kulvarları olarak çalışır",
        },
        {
          en: "Checks in with its orchestrator through the hub",
          tr: "Orkestratörüyle hub üzerinden haberleşir",
        },
      ],
    },
    {
      id: "flowly",
      layer: "agents",
      label: {
        en: "Flowly",
        tr: "Flowly",
      },
      purpose: {
        en: "A coding agent that connects through MCP and uses Serai skills installed in its active profile. It exposes no lifecycle hooks, so Serai guides it rather than blocking it.",
        tr: "MCP ile bağlanan ve etkin profilindeki Serai skill'lerini kullanan bir kodlama ajanı. Yaşam döngüsü hook'u sunmadığı için Serai onu engellemez, yönlendirir.",
      },
      does: [
        {
          en: "Registers Serai as an MCP server in its active profile",
          tr: "Serai'yi etkin profilinde MCP sunucusu olarak kaydeder",
        },
        {
          en: "Connecting keeps its other settings and MCP servers",
          tr: "Bağlanırken diğer ayarları ve MCP sunucuları korunur",
        },
        {
          en: "Uses the router skill plus on-demand domain skills",
          tr: "Yönlendirici skill'i ve gerektiğinde alan skill'lerini kullanır",
        },
      ],
    },
    {
      id: "cursor",
      layer: "agents",
      label: {
        en: "Cursor",
        tr: "Cursor",
      },
      purpose: {
        en: "The AI code editor's agent. It connects through the CLI, with MCP as a fallback.",
        tr: "Yapay zekâ destekli kod editörünün ajanı. CLI ile bağlanır, yedek olarak MCP'yi kullanır.",
      },
      does: [
        {
          en: "Uses the CLI for sessions and governed calls",
          tr: "Oturumlar ve denetimli çağrılar için CLI'ı kullanır",
        },
        {
          en: "Can fall back to MCP",
          tr: "Gerektiğinde MCP'ye geçebilir",
        },
      ],
    },
    {
      id: "desktop",
      layer: "agents",
      label: {
        en: "ChatGPT / Claude Desktop",
        tr: "ChatGPT / Claude Desktop",
      },
      purpose: {
        en: "Desktop chat apps that reach Serai mainly through MCP over local stdio, with the CLI as a fallback. They have no local hooks, so sessions and tool calls go through MCP tools.",
        tr: "Serai'ye çoğunlukla yerel stdio üzerinden MCP ile ulaşan masaüstü sohbet uygulamaları; yedek kanalları CLI. Yerel hook'ları olmadığından oturumlar ve araç çağrıları MCP araçlarıyla yürür.",
      },
      does: [
        {
          en: "Start sessions and call tools over MCP",
          tr: "Oturumu başlatır ve araçları MCP ile çağırır",
        },
        {
          en: "Use the same governed tool call as every agent",
          tr: "Her ajanla aynı denetimli araç çağrısını kullanır",
        },
      ],
    },
    {
      id: "hermes",
      layer: "agents",
      label: {
        en: "Hermes",
        tr: "Hermes",
      },
      purpose: {
        en: "An automation agent runtime governed natively: a first-party Serai plugin maps its lifecycle, skill learning, MCP, and heartbeat onto the hub.",
        tr: "Serai'nin yerel olarak denetlediği bir otomasyon ajanı çalışma ortamı: birinci taraf bir Serai eklentisi yaşam döngüsünü, skill öğrenmesini, MCP'yi ve heartbeat'i hub'a bağlar.",
      },
      does: [
        {
          en: "Plugin maps session, prompt, and tool events to hooks",
          tr: "Eklenti oturum, prompt ve araç olaylarını hook'lara eşler",
        },
        {
          en: "A policy block holds even in its permissive mode",
          tr: "Politika engeli, izin verici modunda bile geçerli kalır",
        },
        {
          en: "Its native skill learner proposes; Serai decides",
          tr: "Yerel skill öğrenicisi önerir; kararı Serai verir",
        },
      ],
    },
    {
      id: "openclaw",
      layer: "agents",
      label: {
        en: "OpenClaw",
        tr: "OpenClaw",
      },
      purpose: {
        en: "A programmable automation runtime. It connects over MCP and can report lifecycle events and heartbeats to the hub.",
        tr: "Programlanabilir bir otomasyon çalışma ortamı. MCP ile bağlanır; yaşam döngüsü olaylarını ve heartbeat'leri hub'a bildirebilir.",
      },
      does: [
        {
          en: "Calls hub tools over MCP, with the CLI as fallback",
          tr: "Hub araçlarını MCP ile çağırır, yedeği CLI'dır",
        },
        {
          en: "Can post lifecycle events to the hub's event API",
          tr: "Yaşam döngüsü olaylarını hub'ın olay API'sine gönderebilir",
        },
      ],
    },
    {
      id: "operator",
      layer: "agents",
      label: {
        en: "Human operator",
        tr: "İnsan operatör",
      },
      purpose: {
        en: "The person running the control plane: watches activity, reads receipts, decides approvals, and reviews skills and policy.",
        tr: "Kontrol düzlemini yöneten kişi: etkinliği izler, makbuzları okur, onayları karara bağlar, skill'leri ve politikaları gözden geçirir.",
      },
      does: [
        {
          en: "Approves or denies gated calls from web or CLI",
          tr: "Kapıya takılan çağrıları web'den ya da CLI'dan onaylar veya reddeder",
        },
        {
          en: "Reviews receipts, skills, and governance",
          tr: "Makbuzları, skill'leri ve yönetişimi inceler",
        },
      ],
    },
    {
      id: "managed-agent",
      layer: "agents",
      label: {
        en: "Claude Managed Agent",
        tr: "Claude Managed Agent",
      },
      purpose: {
        en: "An Anthropic-hosted agent that can reach Serai over OAuth-protected HTTP MCP. Anthropic runs its loop, so there are no local hooks or heartbeats.",
        tr: "Serai'ye OAuth korumalı HTTP MCP üzerinden ulaşabilen, Anthropic'te barındırılan ajan. Döngüsünü Anthropic yürüttüğü için yerel hook ve heartbeat yoktur.",
      },
      does: [
        {
          en: "Reaches the hub over authenticated HTTP MCP",
          tr: "Hub'a kimliği doğrulanmış HTTP MCP ile ulaşır",
        },
        {
          en: "Gets the same governed tools as local agents",
          tr: "Yerel ajanlarla aynı denetimli araçları kullanır",
        },
      ],
    },
    // ---- Surfaces ----
    {
      id: "cli",
      layer: "surfaces",
      label: {
        en: "hub CLI",
        tr: "hub CLI",
      },
      purpose: {
        en: "The hub command-line tool for sessions, governed tools, delegation, skills, memory, and explicit local data inspection and recovery.",
        tr: "Hub'ın oturum, denetimli araç, delegasyon, skill ve hafıza işleri ile yerel veriyi inceleme ve kurtarma için kullanılan komut satırı aracı.",
      },
      does: [
        {
          en: "Session start, context, and governed tool calls",
          tr: "Oturum başlatma, bağlam ve denetimli araç çağrıları",
        },
        {
          en: "Delegation, fleets, worklog, skills, and templates",
          tr: "Delegasyon, filolar, worklog, skill'ler ve şablonlar",
        },
        {
          en: "Says so when it is working from partial data",
          tr: "Eksik veriyle çalıştığında bunu açıkça belirtir",
        },
      ],
    },
    {
      id: "mcp",
      layer: "surfaces",
      label: {
        en: "MCP server",
        tr: "MCP sunucusu",
      },
      purpose: {
        en: "Serai as an MCP server, over local stdio or OAuth-protected HTTP. Clients start with a small bootstrap toolset and load more on demand.",
        tr: "MCP sunucusu olarak Serai; yerel stdio ya da OAuth korumalı HTTP üzerinden. İstemciler küçük bir başlangıç araç setiyle açılır, gerisini gerektikçe yükler.",
      },
      does: [
        {
          en: "Tool search and schemas without loading everything",
          tr: "Her şeyi yüklemeden araç arama ve şema erişimi",
        },
        {
          en: "Governed calls return resumable approvals and receipts",
          tr: "Denetimli çağrılar devam ettirilebilir onay ve makbuz döner",
        },
        {
          en: "Consistent errors with a clear recovery hint",
          tr: "Net bir kurtarma önerisi içeren tutarlı hata yanıtları",
        },
      ],
    },
    {
      id: "web",
      layer: "surfaces",
      label: {
        en: "Web control plane",
        tr: "Web kontrol düzlemi",
      },
      purpose: {
        en: "The human side of the hub at app.serai.run: watch live activity, decide approvals, audit receipts, and manage knowledge, skills, tools, and the workspace.",
        tr: "Hub'ın insanlara dönük yüzü (app.serai.run): canlı etkinlik izleme, onay verme, makbuz denetimi; bilgi, skill, araç ve çalışma alanı yönetimi.",
      },
      does: [
        {
          en: "Command Center: agents, activity, fleet, worklog",
          tr: "Command Center: ajanlar, etkinlik, filo, worklog",
        },
        {
          en: "Knowledge, capabilities, automations, governance",
          tr: "Bilgi, yetenekler, otomasyonlar, yönetişim",
        },
        {
          en: "Workspace, members, projects, and settings",
          tr: "Çalışma alanı, üyeler, projeler ve ayarlar",
        },
      ],
    },
    {
      id: "owner-api",
      layer: "surfaces",
      label: {
        en: "Owner API",
        tr: "Sahip API'si",
      },
      purpose: {
        en: "An API-key REST interface for workspace owners to automate workspaces, projects, member roles, agent enrollment, and template installs. Every change is receipted.",
        tr: "Çalışma alanı sahiplerinin çalışma alanlarını, projeleri, üye rollerini, ajan kaydını ve şablon kurulumlarını otomatikleştirdiği, API anahtarıyla çalışan REST arayüzü. Her değişiklik makbuzlanır.",
      },
      does: [
        {
          en: "Workspaces, projects, members, and agent enrollment",
          tr: "Çalışma alanları, projeler, üyeler ve ajan kaydı",
        },
        {
          en: "Template installs with the same checks as the web",
          tr: "Web'dekiyle aynı kontrollerle şablon kurulumu",
        },
        {
          en: "Receipts name credential slots, never their values",
          tr: "Makbuzlar kimlik bilgisi alanlarını adlandırır, değerlerini asla yazmaz",
        },
      ],
    },
    {
      id: "hooks",
      layer: "surfaces",
      label: {
        en: "Lifecycle hooks",
        tr: "Yaşam döngüsü hook'ları",
      },
      purpose: {
        en: "Lifecycle events (session start, each prompt, before and after each tool call, stop, compaction, subagents) that let the hub act inside the sessions of agents that support hooks.",
        tr: "Hook destekleyen ajanların oturumlarında hub'ın devreye girmesini sağlayan yaşam döngüsü olayları: oturum başı, her prompt, araç çağrısı öncesi ve sonrası, durma, sıkıştırma, alt ajanlar.",
      },
      does: [
        {
          en: "Each persisted fire leaves an event and a receipt",
          tr: "Kaydedilen her tetiklenme bir olay ve bir makbuz bırakır",
        },
        {
          en: "Unconnected repos stay silent apart from one offer",
          tr: "Bağlı olmayan repolarda tek bir teklif dışında sessiz kalır",
        },
        {
          en: "Opted-out repos are skipped entirely",
          tr: "Devre dışı bırakılan repolar tamamen atlanır",
        },
      ],
    },
    {
      id: "skills-surface",
      layer: "surfaces",
      label: {
        en: "Installed skills",
        tr: "Kurulu skill'ler",
      },
      purpose: {
        en: "Serai's skills, installed into the skill folders of agents that support them: a router skill that points to on-demand domain skills, plus a mandatory closeout skill.",
        tr: "Skill destekleyen ajanların skill klasörlerine kurulan Serai skill'leri: gerektiğinde alan skill'lerine yönlendiren bir yönlendirici skill ve zorunlu bir kapanış skill'i.",
      },
      does: [
        {
          en: "Teach agents how to use each hub capability",
          tr: "Ajanlara her hub yeteneğinin nasıl kullanılacağını öğretir",
        },
        {
          en: "Kept in sync by the skill loop",
          tr: "Skill döngüsüyle senkron tutulur",
        },
        {
          en: "Procedural memory, separate from facts and notes",
          tr: "Gerçeklerden ve notlardan ayrı prosedürel hafıza",
        },
      ],
    },
    {
      id: "fleet-programs",
      layer: "surfaces",
      label: {
        en: "Fleet programs",
        tr: "Filo programları",
      },
      purpose: {
        en: "Multi-agent campaigns written as code and committed to the repo, reviewed like any other code before a conductor runs them.",
        tr: "Kod olarak yazılıp repoya commit edilen çok ajanlı kampanyalar; bir orkestratör çalıştırmadan önce her kod gibi incelenir.",
      },
      does: [
        {
          en: "Declare lanes, gates, and integration steps",
          tr: "Kulvarları, kapıları ve entegrasyon adımlarını tanımlar",
        },
        {
          en: "Templates turn repeatable campaigns into programs",
          tr: "Şablonlar tekrarlanan kampanyaları programa dönüştürür",
        },
      ],
    },
    {
      id: "fleet-hosts",
      layer: "surfaces",
      label: {
        en: "Remote execution hosts",
        tr: "Uzak yürütme sunucuları",
      },
      purpose: {
        en: "Registered machines that run a whole fleet (conductor, lanes, logs) off the laptop, while task coordination still flows through the hub.",
        tr: "Filonun tamamını (orkestratör, kulvarlar, loglar) dizüstü bilgisayarın dışında çalıştıran kayıtlı makineler; görev koordinasyonu yine hub üzerinden akar.",
      },
      does: [
        {
          en: "Checked and brought up to date before use",
          tr: "Kullanımdan önce kontrol edilir ve güncellenir",
        },
        {
          en: "Conductor and lanes live together on one host",
          tr: "Orkestratör ve kulvarlar aynı sunucuda birlikte çalışır",
        },
        {
          en: "Finished branches are collected back for review",
          tr: "Biten branch'ler incelenmek üzere geri toplanır",
        },
      ],
    },
    {
      id: "vertical-packs",
      layer: "surfaces",
      label: {
        en: "Vertical template packs",
        tr: "Dikey şablon paketleri",
      },
      purpose: {
        en: "Ready-made agent setups for a specific job, built from template pieces. The first two are a marketing agency and a solo crypto operator.",
        tr: "Belirli bir iş için şablon parçalarından kurulmuş hazır ajan yapılandırmaları. İlk ikisi bir pazarlama ajansı ve tek kişilik bir kripto operatörü.",
      },
      does: [
        {
          en: "Each ships a manifest and a README",
          tr: "Her biri bir manifest ve README ile gelir",
        },
        {
          en: "Tested end to end through the real install path",
          tr: "Gerçek kurulum yolundan uçtan uca test edilir",
        },
        {
          en: "Risky powers can be denied outright",
          tr: "Riskli yetkiler tamamen yasaklanabilir",
        },
      ],
    },
    // ---- Core subsystems ----
    {
      id: "context",
      layer: "core",
      cluster: "ctx",
      label: {
        en: "Context compiler",
        tr: "Bağlam derleyici",
      },
      purpose: {
        en: "Compiles what an agent needs to know into a token-budgeted frame: a stable, cacheable contract plus current state, shaped for the moment it is used.",
        tr: "Ajanın bilmesi gerekenleri token bütçeli bir çerçeveye derler: sabit, önbelleklenebilir bir sözleşme ve güncel durum; kullanıldığı ana göre şekillenir.",
      },
      does: [
        {
          en: "Frames for session start, re-anchor, gates, delegation",
          tr: "Oturum başı, yeniden odaklanma, kapılar ve delegasyon için çerçeveler",
        },
        {
          en: "Same result on the CLI and over MCP",
          tr: "CLI'da ve MCP üzerinden aynı sonuç",
        },
        {
          en: "Strips secrets before measuring and sending",
          tr: "Ölçüp göndermeden önce gizli bilgileri ayıklar",
        },
      ],
    },
    {
      id: "retrieval",
      layer: "core",
      cluster: "ctx",
      label: {
        en: "Retrieval",
        tr: "Retrieval",
      },
      purpose: {
        en: "Hybrid search across docs, chats, receipts, repo code, memories, skills, and tools that returns ranked, cited items within a budget.",
        tr: "Belgeler, sohbetler, makbuzlar, repo kodu, hafıza, skill'ler ve araçlar üzerinde hibrit arama; sıralı ve kaynaklı sonuçları bütçe içinde döndürür.",
      },
      does: [
        {
          en: "Blends keyword and vector ranking",
          tr: "Anahtar kelime ve vektör sıralamasını birleştirir",
        },
        {
          en: "Ranks before trimming, so the best items survive",
          tr: "Kırpmadan önce sıralar; en iyi sonuçlar korunur",
        },
        {
          en: "Writes a receipt for every query",
          tr: "Her sorgu için makbuz yazar",
        },
      ],
    },
    {
      id: "mem0-host",
      layer: "core",
      cluster: "ctx",
      label: {
        en: "Live memory search",
        tr: "Canlı hafıza araması",
      },
      purpose: {
        en: "Fetches relevant memories from mem0 live at session start and re-anchor, and merges them into context only after access checks and ranking.",
        tr: "Oturum başında ve yeniden odaklanmada ilgili hafıza kayıtlarını mem0'dan canlı çeker; erişim kontrolü ve sıralamadan sonra bağlama ekler.",
      },
      does: [
        {
          en: "The CLI or MCP process makes the call and holds the key",
          tr: "Çağrıyı CLI ya da MCP süreci yapar, anahtarı o tutar",
        },
        {
          en: "mem0 is preferred but never required",
          tr: "mem0 tercih edilir ama asla zorunlu değildir",
        },
        {
          en: "Merged results obey the same access rules",
          tr: "Eklenen sonuçlar aynı erişim kurallarına uyar",
        },
      ],
    },
    {
      id: "embedding",
      layer: "core",
      cluster: "ctx",
      label: {
        en: "Embeddings",
        tr: "Embedding'ler",
      },
      purpose: {
        en: "Turns text into vectors for semantic search with Gemini, plus a deterministic offline provider for tests.",
        tr: "Anlamsal arama için metni Gemini ile vektöre çevirir; testler için deterministik bir çevrimdışı sağlayıcı da sunar.",
      },
      does: [
        {
          en: "Re-embeds only when the content changes",
          tr: "Yalnızca içerik değiştiğinde yeniden embedding üretir",
        },
        {
          en: "Vector size can be reduced when needed",
          tr: "Vektör boyutu gerektiğinde küçültülebilir",
        },
        {
          en: "Feeds document, memory, skill, and tool search",
          tr: "Belge, hafıza, skill ve araç aramasını besler",
        },
      ],
    },
    {
      id: "approvals-policy",
      layer: "core",
      cluster: "gov",
      label: {
        en: "Policy + approvals",
        tr: "Politika ve onaylar",
      },
      purpose: {
        en: "Decides every gated action (allow, block, or needs approval) with Cedar policies. Approvals are single-use, and policies can be written and simulated.",
        tr: "Kapılı her eylem için Cedar politikalarıyla karar verir: izin, engel ya da onay gerekli. Onaylar tek kullanımlıktır; politikalar yazılabilir ve simüle edilebilir.",
      },
      does: [
        {
          en: "Default deny; an explicit forbid always wins",
          tr: "Varsayılan ret; açık bir yasak her zaman kazanır",
        },
        {
          en: "One engine gates both tool calls and hooks",
          tr: "Tek motor hem araç çağrılarını hem hook'ları kontrol eder",
        },
        {
          en: "Trust presets compile into policy bundles",
          tr: "Güven ön ayarları politika paketlerine derlenir",
        },
      ],
    },
    {
      id: "receipts-versioning",
      layer: "core",
      cluster: "gov",
      label: {
        en: "Receipts + versioning",
        tr: "Makbuzlar ve sürümleme",
      },
      purpose: {
        en: "The audit spine: a hash-chained, append-only receipt for every governed change, version history for every resource, and checkpoints to roll back to.",
        tr: "Denetim omurgası: her denetimli değişiklik için hash zincirli, yalnızca eklemeli makbuz; her kaynak için sürüm geçmişi ve geri dönülebilecek kontrol noktaları.",
      },
      does: [
        {
          en: "Ordered, idempotent, linked to the previous receipt",
          tr: "Sıralı, idempotent ve bir önceki makbuza bağlı",
        },
        {
          en: "Rollback restores an earlier version",
          tr: "Geri alma önceki bir sürümü geri yükler",
        },
        {
          en: "Saves a snapshot before context compaction",
          tr: "Bağlam sıkıştırmasından önce anlık görüntü saklar",
        },
      ],
    },
    {
      id: "diagnostics-coach-roi",
      layer: "core",
      cluster: "gov",
      label: {
        en: "Diagnostics + ROI",
        tr: "Tanılama ve ROI",
      },
      purpose: {
        en: "Read-only reports over the audit trail: redacted support bundles, the value governance delivers, and how much agent work actually flows through the hub.",
        tr: "Denetim izi üzerinde salt okunur raporlar: maskelenmiş destek paketleri, yönetişimin sağladığı değer ve ajan işinin gerçekte ne kadarının hub'dan geçtiği.",
      },
      does: [
        {
          en: "Explains why a tool ran, was blocked, or failed",
          tr: "Bir aracın neden çalıştığını, engellendiğini ya da hata verdiğini açıklar",
        },
        {
          en: "Builds redacted support bundles",
          tr: "Maskelenmiş destek paketleri hazırlar",
        },
        {
          en: "Reports no rate when coverage is incomplete",
          tr: "Veri eksiksiz değilse oran vermez",
        },
      ],
    },
    {
      id: "governance-eligibility",
      layer: "core",
      cluster: "gov",
      label: {
        en: "Governance coverage",
        tr: "Yönetişim kapsama oranı",
      },
      purpose: {
        en: "A classifier that decides which agent actions should have gone through governance, so coverage is measured against that baseline. Today it feeds benchmark reports.",
        tr: "Hangi ajan eylemlerinin yönetişimden geçmesi gerektiğine karar veren bir sınıflandırıcı; kapsama oranı bu temele göre ölçülür. Bugün benchmark raporlarını besler.",
      },
      does: [
        {
          en: "Classifies each action: eligible, not, or unknown",
          tr: "Her eylemi sınıflar: uygun, uygun değil ya da bilinmiyor",
        },
        {
          en: "Coverage, bypass, approval, and receipt metrics",
          tr: "Kapsama oranı, atlama, onay ve makbuz metrikleri",
        },
        {
          en: "Unknown never counts as compliant",
          tr: "Bilinmeyen asla uyumlu sayılmaz",
        },
      ],
    },
    {
      id: "coach-capability-cards",
      layer: "core",
      cluster: "gov",
      label: {
        en: "Coach",
        tr: "Coach",
      },
      purpose: {
        en: "Teaches agents Serai's capabilities in the flow of work: it picks at most one relevant capability card at the right moment, with no LLM call.",
        tr: "Ajanlara Serai'nin yeteneklerini iş akışı içinde öğretir: doğru anda en fazla bir ilgili yetenek kartı seçer, hiçbir LLM çağrısı yapmaz.",
      },
      does: [
        {
          en: "Each tool domain has a card or a stated exclusion",
          tr: "Her araç alanının bir kartı ya da gerekçeli bir istisnası var",
        },
        {
          en: "Deterministic signals: unused features, timely moments",
          tr: "Deterministik sinyaller: kullanılmayan özellikler, uygun anlar",
        },
        {
          en: "Respects dismissals; tracks offered to adopted",
          tr: "Reddetmelere uyar; teklif edilenden benimsenene kadar izler",
        },
      ],
    },
    {
      id: "jev-scorer",
      layer: "core",
      cluster: "gov",
      label: {
        en: "Typed scorer (opt-in)",
        tr: "Tipli puanlayıcı (isteğe bağlı)",
      },
      purpose: {
        en: "An off-by-default scorer that records numeric judgments from an external model beside Serai's normal logic. It only observes and never changes a decision.",
        tr: "Varsayılan olarak kapalı bir puanlayıcı; harici bir modelin sayısal yargılarını Serai'nin normal mantığının yanına kaydeder. Yalnızca gözlemler, hiçbir kararı değiştirmez.",
      },
      does: [
        {
          en: "Only a workspace owner or admin can turn it on",
          tr: "Yalnızca çalışma alanı sahibi veya yöneticisi açabilir",
        },
        {
          en: "Strict daily cap; never called from a hook",
          tr: "Sıkı günlük sınır; hook'lardan asla çağrılmaz",
        },
        {
          en: "On any failure, the normal result stands",
          tr: "Herhangi bir hatada normal sonuç geçerli kalır",
        },
      ],
    },
    {
      id: "encryption-vault",
      layer: "core",
      cluster: "gov",
      label: {
        en: "Encryption + vault",
        tr: "Şifreleme ve kasa",
      },
      purpose: {
        en: "Keeps secrets out of agents' hands: credentials are stored encrypted and referenced by handle, and secrets are redacted before anything is indexed.",
        tr: "Gizli bilgileri ajanlardan uzak tutar: kimlik bilgileri şifreli saklanır ve referansla anılır; bir şey indekslenmeden önce gizli bilgiler maskelenir.",
      },
      does: [
        {
          en: "Encrypts stored secrets at the application level",
          tr: "Saklanan gizli bilgileri uygulama düzeyinde şifreler",
        },
        {
          en: "Agents get references, never raw keys",
          tr: "Ajanlar referans alır, asla ham anahtar almaz",
        },
        {
          en: "A paused call's input stays sealed until approval",
          tr: "Bekleyen bir çağrının girdisi onaya kadar mühürlü kalır",
        },
      ],
    },
    {
      id: "delegation-fleet",
      layer: "core",
      cluster: "del",
      label: {
        en: "Delegation + fleets",
        tr: "Delegasyon ve filolar",
      },
      purpose: {
        en: "Lets one agent hand work to others: runs, delegated tasks, a question-and-answer channel with delegates, and fleets of parallel lanes run by a conductor.",
        tr: "Bir ajanın işi diğerlerine devretmesini sağlar: çalıştırmalar, devredilen görevler, delegelerle soru-cevap kanalı ve bir orkestratörün yönettiği paralel kulvar filoları.",
      },
      does: [
        {
          en: "One parent run fans out into child tasks",
          tr: "Tek bir üst çalıştırma alt görevlere dağılır",
        },
        {
          en: "The conductor restarts lanes and survives crashes",
          tr: "Orkestratör kulvarları yeniden başlatır, çökmelerden sonra devam eder",
        },
        {
          en: "Stalled work is closed out, never silently lost",
          tr: "Takılan iş kapatılır, sessizce kaybolmaz",
        },
      ],
    },
    {
      id: "fleet-program-runner",
      layer: "core",
      cluster: "del",
      label: {
        en: "Fleet program runner",
        tr: "Filo programı çalıştırıcısı",
      },
      purpose: {
        en: "Executes committed fleet programs step by step on top of the conductor, so a campaign runs deterministically and resumes where it stopped.",
        tr: "Commit edilmiş filo programlarını orkestratörün üzerinde adım adım yürütür; kampanya deterministik çalışır ve kaldığı yerden devam eder.",
      },
      does: [
        {
          en: "Steps: lane, phase, parallel, pipeline, gate, integrate",
          tr: "Adımlar: kulvar, aşama, paralel, pipeline, kapı, entegrasyon",
        },
        {
          en: "Journals each step; a resume skips finished work",
          tr: "Her adımı günlüğe yazar; devam ederken biten işi atlar",
        },
        {
          en: "Escalates conflicts to a human",
          tr: "Çakışmaları bir insana iletir",
        },
      ],
    },
    {
      id: "run-events",
      layer: "core",
      cluster: "del",
      label: {
        en: "Run timeline",
        tr: "Çalıştırma zaman çizelgesi",
      },
      purpose: {
        en: "An append-only, ordered timeline of everything that happens inside a run, from start through each tool call to the finish.",
        tr: "Bir çalıştırmanın içinde olan her şeyin, başlangıçtan her araç çağrısına ve bitişe kadar, yalnızca eklemeli ve sıralı zaman çizelgesi.",
      },
      does: [
        {
          en: "Start, tool request, tool result, final state",
          tr: "Başlangıç, araç talebi, araç sonucu, son durum",
        },
        {
          en: "Browser-safe payloads by default",
          tr: "Varsayılan olarak tarayıcıda gösterilmeye uygun içerik",
        },
        {
          en: "Feeds the War Room live view",
          tr: "War Room canlı görünümünü besler",
        },
      ],
    },
    {
      id: "scheduler-triggers",
      layer: "core",
      cluster: "del",
      label: {
        en: "Schedules + triggers",
        tr: "Zamanlamalar ve tetikleyiciler",
      },
      purpose: {
        en: "Turns time and outside events into work: due schedules create tasks for their assigned agent, and webhooks or app events arrive as inbound events.",
        tr: "Zamanı ve dış olayları işe dönüştürür: vadesi gelen zamanlamalar atanmış ajana görev açar; webhook'lar ve uygulama olayları gelen olay olarak kaydedilir.",
      },
      does: [
        {
          en: "The hub has no clock; an external timer wakes it",
          tr: "Hub'ın kendi saati yoktur; onu harici bir zamanlayıcı uyandırır",
        },
        {
          en: "Every fired task names the agent that owns it",
          tr: "Tetiklenen her görev sahibi olan ajanı belirtir",
        },
        {
          en: "Operation schedules open a new cycle",
          tr: "Operasyon zamanlamaları yeni bir döngü açar",
        },
      ],
    },
    {
      id: "operations-datasets",
      layer: "core",
      cluster: "del",
      label: {
        en: "Operations + datasets",
        tr: "Operasyonlar ve veri setleri",
      },
      purpose: {
        en: "Recurring, data-driven work: typed datasets accumulate rows, and each operation cycle starts from the KPIs and notes of the cycles before it.",
        tr: "Tekrarlayan, veriye dayalı iş: tipli veri setleri satır biriktirir; her operasyon döngüsü önceki döngülerin KPI'larından ve notlarından başlar.",
      },
      does: [
        {
          en: "Typed, append-only datasets with checked ingest",
          tr: "Kontrollü alım yapılan tipli, yalnızca eklemeli veri setleri",
        },
        {
          en: "KPIs: computed, agent-reported, or marked insufficient",
          tr: "KPI'lar: hesaplanan, ajanın bildirdiği ya da yetersiz veri",
        },
        {
          en: "No flow builder, no LLM; it links existing pieces",
          tr: "Akış tasarımcısı ve LLM yok; var olan parçaları bağlar",
        },
      ],
    },
    {
      id: "agent-templates",
      layer: "core",
      cluster: "conn",
      label: {
        en: "Agent templates",
        tr: "Ajan şablonları",
      },
      purpose: {
        en: "Packages a complete agent setup (persona, goals, policy, connectors, recipes, datasets, runbooks, operations, schedules) as a versioned template.",
        tr: "Eksiksiz bir ajan kurulumunu (persona, hedefler, politika, bağlayıcılar, tarifler, veri setleri, runbook'lar, operasyonlar, zamanlamalar) sürümlü bir şablon olarak paketler.",
      },
      does: [
        {
          en: "Read-only plan: ready, needs credentials, or blocked",
          tr: "Salt okunur plan: hazır, kimlik bilgisi bekliyor ya da engelli",
        },
        {
          en: "Receipted install, upgrade, and uninstall",
          tr: "Makbuzlu kurulum, güncelleme ve kaldırma",
        },
        {
          en: "Configuration only; it never runs an agent",
          tr: "Yalnızca yapılandırma; asla ajan çalıştırmaz",
        },
      ],
    },
    {
      id: "war-room",
      layer: "core",
      cluster: "del",
      label: {
        en: "War Room",
        tr: "War Room",
      },
      purpose: {
        en: "The live activity feed for a project: runs and tool calls are broadcast in order, so people and agents can watch work as it happens.",
        tr: "Bir projenin canlı etkinlik akışı: çalıştırmalar ve araç çağrıları sırayla yayınlanır; insanlar ve ajanlar işi olduğu anda izleyebilir.",
      },
      does: [
        {
          en: "Real-time, ordered broadcast per project",
          tr: "Proje başına gerçek zamanlı, sıralı yayın",
        },
        {
          en: "Safe summaries; raw details need permission",
          tr: "Güvenli özetler; ham ayrıntılar izin gerektirir",
        },
        {
          en: "Fleet views are built on the same feed",
          tr: "Filo görünümleri aynı akışın üzerine kurulur",
        },
      ],
    },
    {
      id: "worklog",
      layer: "core",
      cluster: "del",
      label: {
        en: "Worklog",
        tr: "Worklog",
      },
      purpose: {
        en: "A shared ledger of direction across agents: decisions, milestones, and changes of course, so the next agent starts knowing where things stand.",
        tr: "Ajanlar arasında ortak bir yön defteri: kararlar, kilometre taşları ve rota değişiklikleri; sonraki ajan işlerin nerede olduğunu bilerek başlar.",
      },
      does: [
        {
          en: "Three kinds: decision, milestone, direction",
          tr: "Üç tür: karar, kilometre taşı, yön",
        },
        {
          en: "Short, capped entries; not a task log",
          tr: "Kısa ve sınırlı kayıtlar; görev günlüğü değil",
        },
        {
          en: "New sessions get a digest when recent entries exist",
          tr: "Güncel kayıt varsa yeni oturumlar bir özetle açılır",
        },
      ],
    },
    {
      id: "memory-mem0",
      layer: "core",
      cluster: "know",
      label: {
        en: "Memory",
        tr: "Hafıza",
      },
      purpose: {
        en: "Durable, scoped memory: the agent proposes add, update, or delete; the hub checks scope and evidence, keeping the records it compared against. mem0 can add optional recall.",
        tr: "Kapsama bağlı kalıcı hafıza: ajan ekleme, güncelleme ya da silme önerir; hub kapsamı ve kanıtı kontrol eder, karşılaştırdığı kayıtları korur. mem0 isteğe bağlı hatırlama ekler.",
      },
      does: [
        {
          en: "Changes commit atomically, together with receipts",
          tr: "Değişiklikler makbuzlarla birlikte atomik olarak kaydedilir",
        },
        {
          en: "Facts form a time-aware record of what is true",
          tr: "Gerçekler, neyin doğru olduğunun zamana duyarlı kaydıdır",
        },
        {
          en: "Provider suggestions are staged, never auto-accepted",
          tr: "Sağlayıcı önerileri bekletilir, asla otomatik kabul edilmez",
        },
      ],
    },
    {
      id: "documents",
      layer: "core",
      cluster: "know",
      label: {
        en: "Documents",
        tr: "Belgeler",
      },
      purpose: {
        en: "A revision-tracked store for specs, decisions, runbooks, and notes, with links between documents, line-level edits, and restore.",
        tr: "Spesifikasyonlar, kararlar, runbook'lar ve notlar için revizyon takipli depo; belgeler arası bağlantılar, satır düzeyinde düzenleme ve geri yükleme sunar.",
      },
      does: [
        {
          en: "Every save is a receipted revision",
          tr: "Her kayıt makbuzlu bir revizyondur",
        },
        {
          en: "Chunked and linked for search",
          tr: "Arama için parçalanır ve bağlanır",
        },
        {
          en: "Any earlier revision can be restored",
          tr: "Önceki herhangi bir revizyona dönülebilir",
        },
      ],
    },
    {
      id: "goals",
      layer: "core",
      cluster: "know",
      label: {
        en: "Goals",
        tr: "Hedefler",
      },
      purpose: {
        en: "Goal lenses: versioned profiles that tilt retrieval and context toward the current objective. They shape relevance, never access.",
        tr: "Hedef mercekleri: retrieval sonuçlarını ve bağlamı mevcut hedefe doğru eğen sürümlü profiller. Erişimi değil, alaka düzeyini şekillendirir.",
      },
      does: [
        {
          en: "Soft bias on ranking and context",
          tr: "Sıralama ve bağlam üzerinde yumuşak ağırlık",
        },
        {
          en: "Links goals to related resources",
          tr: "Hedefleri ilgili kaynaklara bağlar",
        },
        {
          en: "Never used as a permission check",
          tr: "Asla yetki kontrolü olarak kullanılmaz",
        },
      ],
    },
    {
      id: "skills-engine",
      layer: "core",
      cluster: "skill",
      label: {
        en: "Skill Forge + sync",
        tr: "Skill Forge ve senkronizasyon",
      },
      purpose: {
        en: "Procedural memory with a learning loop: Skill Forge turns repeated workflows into evidence-backed candidates, people approve the ones worth keeping, and sync installs them.",
        tr: "Öğrenen prosedürel hafıza: Skill Forge tekrarlanan iş akışlarını kanıta dayalı adaylara dönüştürür, insanlar saklamaya değer olanları onaylar, senkronizasyon onları kurar.",
      },
      does: [
        {
          en: "Mines session closeouts for repeated workflows",
          tr: "Oturum kapanışlarından tekrarlanan iş akışlarını çıkarır",
        },
        {
          en: "Approval is a human decision; auto-promotion is off",
          tr: "Onay bir insan kararıdır; otomatik yükseltme kapalıdır",
        },
        {
          en: "Measures which skills are offered, loaded, and rated",
          tr: "Hangi skill'lerin önerildiğini, yüklendiğini ve puanlandığını ölçer",
        },
      ],
    },
    {
      id: "tool-router",
      layer: "core",
      cluster: "conn",
      label: {
        en: "Tool router",
        tr: "Araç yönlendirici",
      },
      purpose: {
        en: "The single governed path for tool calls: inspect the call, check policy, wait for approval if needed, write receipts, then execute on the right backend.",
        tr: "Araç çağrıları için tek denetimli yol: çağrıyı incele, politikayı kontrol et, gerekirse onay bekle, makbuz yaz, ardından doğru backend'de yürüt.",
      },
      does: [
        {
          en: "Safety checks, policy, approval, receipts, in order",
          tr: "Sırasıyla güvenlik kontrolleri, politika, onay, makbuzlar",
        },
        {
          en: "Resumes an approved call exactly as requested",
          tr: "Onaylanan çağrıyı tam istendiği gibi sürdürür",
        },
        {
          en: "Backends: built-in tools, your MCP servers, or Composio",
          tr: "Backend'ler: yerleşik araçlar, MCP sunucularınız ya da Composio",
        },
      ],
    },
    {
      id: "extensions",
      layer: "core",
      cluster: "conn",
      label: {
        en: "Connectors + extensions",
        tr: "Bağlayıcılar ve eklentiler",
      },
      purpose: {
        en: "Manages the tool catalog: installing connectors and binding them to a project makes governed tools discoverable. Running a provider tool also needs a connected account.",
        tr: "Araç kataloğunu yönetir: bağlayıcıları kurup bir projeye bağlamak denetimli araçları bulunabilir kılar. Bir sağlayıcı aracını çalıştırmak ayrıca bağlı bir hesap ister.",
      },
      does: [
        {
          en: "Registers your own MCP servers and ACP clients",
          tr: "Kendi MCP sunucularınızı ve ACP istemcilerinizi kaydeder",
        },
        {
          en: "Reusable capability recipes",
          tr: "Yeniden kullanılabilir yetenek tarifleri",
        },
        {
          en: "Rejects raw credentials; vault references only",
          tr: "Ham kimlik bilgisini reddeder; yalnızca kasa referansı kabul eder",
        },
      ],
    },
    {
      id: "agent-connectivity",
      layer: "core",
      cluster: "conn",
      label: {
        en: "Agent identity + enrollment",
        tr: "Ajan kimliği ve kayıt",
      },
      purpose: {
        en: "Gives every agent a durable identity: enrollment and claim codes, heartbeats, and liveness, plus the connection contract returned at session start.",
        tr: "Her ajana kalıcı bir kimlik verir: kayıt ve sahiplenme kodları, heartbeat ve canlılık; oturum başında dönen bağlantı sözleşmesi de buradan gelir.",
      },
      does: [
        {
          en: "Enrolls agents and issues identity tokens",
          tr: "Ajanları kaydeder ve kimlik token'ları üretir",
        },
        {
          en: "Tracks heartbeats and liveness",
          tr: "Heartbeat'leri ve canlılığı izler",
        },
        {
          en: "Identity alone never grants project access",
          tr: "Kimlik tek başına proje erişimi vermez",
        },
      ],
    },
    {
      id: "harness-hooks",
      layer: "core",
      cluster: "plat",
      label: {
        en: "Harness",
        tr: "Harness",
      },
      purpose: {
        en: "Enforces the agent contract at every lifecycle event: injects context at session start, gates tool calls before they run, and runs closeout at the end.",
        tr: "Ajan sözleşmesini her yaşam döngüsü olayında uygular: oturum başında bağlam ekler, araç çağrılarını çalışmadan önce kontrol eder, sonda kapanışı yürütür.",
      },
      does: [
        {
          en: "Uses the same policy engine as the tool router",
          tr: "Araç yönlendiriciyle aynı politika motorunu kullanır",
        },
        {
          en: "Knows if a repo is connected, unconnected, or opted out",
          tr: "Reponun bağlı, bağlı değil ya da devre dışı olduğunu bilir",
        },
        {
          en: "Per-agent profiles set mode and strictness",
          tr: "Ajan bazlı profiller modu ve katılığı belirler",
        },
      ],
    },
    {
      id: "tuning",
      layer: "core",
      cluster: "plat",
      label: {
        en: "Tuning",
        tr: "İnce ayar",
      },
      purpose: {
        en: "Central knobs for every subsystem (token budgets, ranking weights, thresholds), with per-workspace overrides on top of stable defaults.",
        tr: "Tüm alt sistemler için merkezi ince ayar (token bütçeleri, sıralama ağırlıkları, eşikler); sabit varsayılanların üzerine çalışma alanı bazlı geçersiz kılmalar.",
      },
      does: [
        {
          en: "One place for budgets, weights, and thresholds",
          tr: "Bütçeler, ağırlıklar ve eşikler tek yerde",
        },
        {
          en: "Overrides apply per workspace only",
          tr: "Geçersiz kılmalar yalnızca çalışma alanı bazında geçerlidir",
        },
        {
          en: "No override means unchanged defaults",
          tr: "Geçersiz kılma yoksa varsayılanlar aynen kalır",
        },
      ],
    },
    {
      id: "hub-health",
      layer: "core",
      cluster: "plat",
      label: {
        en: "Hub health",
        tr: "Hub sağlığı",
      },
      purpose: {
        en: "Computes a health readout across retrieval, skills, governance, and reliability on demand, and powers the Command Center home.",
        tr: "Retrieval, skill'ler, yönetişim ve güvenilirlik genelinde sağlık durumunu istek anında hesaplar; Command Center ana sayfasını besler.",
      },
      does: [
        {
          en: "Computed on read from live data",
          tr: "Canlı veriden okuma anında hesaplanır",
        },
        {
          en: "Optional snapshots for trends",
          tr: "Eğilimler için isteğe bağlı anlık görüntüler",
        },
      ],
    },
    {
      id: "storage-maintenance",
      layer: "core",
      cluster: "plat",
      label: {
        en: "Storage maintenance",
        tr: "Depolama bakımı",
      },
      purpose: {
        en: "Keeps storage healthy: checks and repairs the local mirror without a network, and prunes old operational records within strict bounds.",
        tr: "Depolamayı sağlıklı tutar: yerel kopyayı ağa çıkmadan kontrol edip onarır, eski operasyonel kayıtları sıkı sınırlar içinde temizler.",
      },
      does: [
        {
          en: "Cleanup is a dry run unless explicitly applied",
          tr: "Temizlik açıkça uygulanmadıkça deneme modunda kalır",
        },
        {
          en: "Explicit recovery for stuck or failed writes",
          tr: "Takılan ya da başarısız yazmalar için açık kurtarma",
        },
        {
          en: "Never deletes receipts, versions, or run events",
          tr: "Makbuzları, sürümleri ya da çalıştırma olaylarını asla silmez",
        },
      ],
    },
    {
      id: "sharing-collab",
      layer: "core",
      cluster: "plat",
      label: {
        en: "Sharing + collaboration",
        tr: "Paylaşım ve iş birliği",
      },
      purpose: {
        en: "How work moves between people, agents, and projects: share grants, promotions, handoffs, crews, role-based seats, and Soul personas.",
        tr: "İşin insanlar, ajanlar ve projeler arasında nasıl dolaştığı: paylaşım izinleri, yükseltmeler, devirler, ekipler, rol tabanlı koltuklar ve Soul personaları.",
      },
      does: [
        {
          en: "Time-boxed share grants and gated promotions",
          tr: "Süreli paylaşım izinleri ve kapılı yükseltmeler",
        },
        {
          en: "Handoff bundles pass work between agents",
          tr: "Devir paketleri işi ajanlar arasında aktarır",
        },
        {
          en: "A persona adds context, never overrides instructions",
          tr: "Persona bağlam ekler, talimatları asla geçersiz kılmaz",
        },
      ],
    },
    // ---- Store + data ----
    {
      id: "runtimeStore",
      layer: "data",
      label: {
        en: "Runtime store",
        tr: "Çalışma zamanı deposu",
      },
      purpose: {
        en: "The store layer that hub commands, MCP tools, and hooks go through: it selects the storage backend and loads only the data each operation needs.",
        tr: "Hub komutlarının, MCP araçlarının ve hook'ların geçtiği depo katmanı: depolama backend'ini seçer ve her işlemin ihtiyaç duyduğu veriyi yükler.",
      },
      does: [
        {
          en: "Cloud database or a local store, by fixed rules",
          tr: "Sabit kurallarla bulut veritabanı ya da yerel depo",
        },
        {
          en: "Loads just what an operation needs",
          tr: "Yalnızca işlemin ihtiyacı olanı yükler",
        },
        {
          en: "Queued writes keep receipt order intact",
          tr: "Kuyruğa alınan yazmalar makbuz sırasını korur",
        },
      ],
    },
    {
      id: "local-stores",
      layer: "data",
      label: {
        en: "Local stores",
        tr: "Yerel depolar",
      },
      purpose: {
        en: "SQLite is the primary local store for single-host installs. Other options include a warm mirror, an append-only log file, and in-memory storage for tests and demos.",
        tr: "Tek sunuculu kurulumlarda birincil yerel depo SQLite'tır. Diğer seçenekler sıcak kopya, yalnızca eklemeli log dosyası, testler ve demolar için bellek içi depodur.",
      },
      does: [
        {
          en: "The warm mirror answers hooks without a round-trip",
          tr: "Sıcak kopya hook'lara ağa gitmeden yanıt verir",
        },
        {
          en: "Pending writes wait in an outbox and are retried",
          tr: "Bekleyen yazmalar bir giden kutusunda bekler ve yeniden denenir",
        },
        {
          en: "In-memory storage is only for tests and demos",
          tr: "Bellek içi depo yalnızca test ve demo içindir",
        },
      ],
    },
    {
      id: "auth-workspaces-projects",
      layer: "data",
      label: {
        en: "Workspaces + projects",
        tr: "Çalışma alanları ve projeler",
      },
      purpose: {
        en: "Tenant isolation: workspaces with their members and roles, projects, setup progress, per-workspace settings, owner API keys, and invites.",
        tr: "Kiracı yalıtımı: üyeleri ve rolleriyle çalışma alanları, projeler, kurulum ilerlemesi, çalışma alanı ayarları, sahip API anahtarları ve davetler.",
      },
      does: [
        {
          en: "Workspace membership and roles",
          tr: "Çalışma alanı üyeliği ve roller",
        },
        {
          en: "Per-resource permission overrides",
          tr: "Kaynak bazlı yetki geçersiz kılmaları",
        },
        {
          en: "Owner API keys and join invites",
          tr: "Sahip API anahtarları ve katılım davetleri",
        },
      ],
    },
    {
      id: "agents-identities-enrollment",
      layer: "data",
      label: {
        en: "Agent identities",
        tr: "Ajan kimlikleri",
      },
      purpose: {
        en: "The canonical record of every agent, which almost every other record points to: identity, enrollment claims, heartbeats, harness profiles, and scope.",
        tr: "Neredeyse tüm diğer kayıtların işaret ettiği, her ajanın asıl kaydı: kimlik, kayıt sahiplenmeleri, heartbeat'ler, harness profilleri ve kapsam.",
      },
      does: [
        {
          en: "Identities and enrollment claims",
          tr: "Kimlikler ve kayıt sahiplenmeleri",
        },
        {
          en: "Heartbeats and sessions",
          tr: "Heartbeat'ler ve oturumlar",
        },
        {
          en: "Per-agent harness profiles",
          tr: "Ajan bazlı harness profilleri",
        },
      ],
    },
    {
      id: "invocations-receipts",
      layer: "data",
      label: {
        en: "Receipts + invocations",
        tr: "Makbuzlar ve çağrılar",
      },
      purpose: {
        en: "The tamper-evident audit spine: hash-chained receipts for every governed action, the progress of each tool invocation, and retrieval receipts.",
        tr: "Hash zinciriyle korunan denetim omurgası: her denetimli eylem için bir makbuz, her araç çağrısının ilerleyişi ve retrieval makbuzları.",
      },
      does: [
        {
          en: "Hash-chained, append-only receipts",
          tr: "Hash zincirli, yalnızca eklemeli makbuzlar",
        },
        {
          en: "Each invocation tracked from attempt to result",
          tr: "Her çağrı denemeden sonuca kadar izlenir",
        },
        {
          en: "Retrieval citations and usage",
          tr: "Retrieval kaynakları ve kullanımı",
        },
      ],
    },
    {
      id: "approvals-domain",
      layer: "data",
      label: {
        en: "Approval records",
        tr: "Onay kayıtları",
      },
      purpose: {
        en: "Approval requests and their one-time use, so each approval can be spent exactly once.",
        tr: "Onay talepleri ve tek seferlik kullanımları; her onay yalnızca bir kez kullanılabilir.",
      },
      does: [
        {
          en: "Pending and decided requests",
          tr: "Bekleyen ve karara bağlanmış talepler",
        },
        {
          en: "Single use enforced atomically",
          tr: "Tek kullanım atomik olarak zorunlu tutulur",
        },
      ],
    },
    {
      id: "policy-engine",
      layer: "data",
      label: {
        en: "Policy records",
        tr: "Politika kayıtları",
      },
      purpose: {
        en: "Cedar policy bundles, rules, test cases, simulation runs, and a log of recent policy decisions.",
        tr: "Cedar politika paketleri, kurallar, test senaryoları, simülasyon çalıştırmaları ve son politika kararlarının kaydı.",
      },
      does: [
        {
          en: "Policy bundles and rules",
          tr: "Politika paketleri ve kurallar",
        },
        {
          en: "Keeps a time-bounded decision log",
          tr: "Süreli bir karar kaydı tutar",
        },
        {
          en: "Test cases and simulations",
          tr: "Test senaryoları ve simülasyonlar",
        },
      ],
    },
    {
      id: "memory-domain",
      layer: "data",
      label: {
        en: "Memory records",
        tr: "Hafıza kayıtları",
      },
      purpose: {
        en: "Stored memories and facts, memory provider connections, offload candidates, and memory embeddings.",
        tr: "Saklanan hafıza kayıtları ve gerçekler, hafıza sağlayıcı bağlantıları, dışa aktarım adayları ve hafıza embedding'leri.",
      },
      does: [
        {
          en: "Memories and facts",
          tr: "Hafıza kayıtları ve gerçekler",
        },
        {
          en: "Memory provider connections",
          tr: "Hafıza sağlayıcı bağlantıları",
        },
        {
          en: "Embeddings for memory search",
          tr: "Hafıza araması için embedding'ler",
        },
      ],
    },
    {
      id: "context-frame-domain",
      layer: "data",
      label: {
        en: "Context records",
        tr: "Bağlam kayıtları",
      },
      purpose: {
        en: "Context sources, the scratchpad of agent notes and issue reports, search-index state, and chat and code embeddings. Frames are computed, never stored.",
        tr: "Bağlam kaynakları, ajan notları ve sorun raporlarının tutulduğu not defteri, arama indeksi durumu, sohbet ve kod embedding'leri. Çerçeveler hesaplanır, saklanmaz.",
      },
      does: [
        {
          en: "Registered context sources",
          tr: "Kayıtlı bağlam kaynakları",
        },
        {
          en: "The scratchpad lists open items; history is kept",
          tr: "Not defteri açık kayıtları listeler; geçmiş korunur",
        },
        {
          en: "Chat and code embeddings",
          tr: "Sohbet ve kod embedding'leri",
        },
      ],
    },
    {
      id: "documents-domain",
      layer: "data",
      label: {
        en: "Document records",
        tr: "Belge kayıtları",
      },
      purpose: {
        en: "Documents, their revisions and chunks, indexing jobs, and document embeddings.",
        tr: "Belgeler, revizyonları ve parçaları, indeksleme işleri ve belge embedding'leri.",
      },
      does: [
        {
          en: "Documents and revisions",
          tr: "Belgeler ve revizyonlar",
        },
        {
          en: "Chunks and indexing jobs",
          tr: "Parçalar ve indeksleme işleri",
        },
        {
          en: "Embeddings for document search",
          tr: "Belge araması için embedding'ler",
        },
      ],
    },
    {
      id: "skills-forge-domain",
      layer: "data",
      label: {
        en: "Skill records",
        tr: "Skill kayıtları",
      },
      purpose: {
        en: "The evidence behind the skill loop: candidates, packages, observations, clusters, usage, outcomes, improvements, and adoption.",
        tr: "Skill döngüsünün arkasındaki kanıt: adaylar, paketler, gözlemler, kümeler, kullanım, sonuçlar, iyileştirmeler ve benimseme.",
      },
      does: [
        {
          en: "Candidates, packages, and retired skills",
          tr: "Adaylar, paketler ve emekliye ayrılan skill'ler",
        },
        {
          en: "Observations, clusters, and feedback",
          tr: "Gözlemler, kümeler ve geri bildirim",
        },
        {
          en: "Usage, outcomes, attribution, and adoption",
          tr: "Kullanım, sonuçlar, katkı payı ve benimseme",
        },
      ],
    },
    {
      id: "souls-domain",
      layer: "data",
      label: {
        en: "Persona records",
        tr: "Persona kayıtları",
      },
      purpose: {
        en: "Soul persona profiles and the history of changes to them.",
        tr: "Soul persona profilleri ve bunlarda yapılan değişikliklerin geçmişi.",
      },
      does: [
        {
          en: "Persona profiles",
          tr: "Persona profilleri",
        },
        {
          en: "Persona change events",
          tr: "Persona değişiklik olayları",
        },
      ],
    },
    {
      id: "crew-seats-members",
      layer: "data",
      label: {
        en: "Seats + crews",
        tr: "Koltuklar ve ekipler",
      },
      purpose: {
        en: "Seat profiles and seat templates for each person, plus crews: named groups of seats that can share resources.",
        tr: "Her kişi için koltuk profilleri ve koltuk şablonları; ayrıca kaynak paylaşabilen, adı konmuş koltuk grupları olan ekipler.",
      },
      does: [
        {
          en: "Seat profiles and their change history",
          tr: "Koltuk profilleri ve değişiklik geçmişi",
        },
        {
          en: "Seat templates for new members",
          tr: "Yeni üyeler için koltuk şablonları",
        },
        {
          en: "Crews and crew members",
          tr: "Ekipler ve ekip üyeleri",
        },
      ],
    },
    {
      id: "goals-domain",
      layer: "data",
      label: {
        en: "Goal records",
        tr: "Hedef kayıtları",
      },
      purpose: {
        en: "Goal profiles and the links between goals and the resources they concern.",
        tr: "Hedef profilleri ve hedeflerle ilgili kaynaklar arasındaki bağlantılar.",
      },
      does: [
        {
          en: "Versioned goal profiles",
          tr: "Sürümlü hedef profilleri",
        },
        {
          en: "Goal-to-resource links",
          tr: "Hedef-kaynak bağlantıları",
        },
      ],
    },
    {
      id: "workflows-runs",
      layer: "data",
      label: {
        en: "Runs + tasks",
        tr: "Çalıştırmalar ve görevler",
      },
      purpose: {
        en: "Runs, workflow tasks, schedules, delegation records and messages, and agent-client sessions.",
        tr: "Çalıştırmalar, iş akışı görevleri, zamanlamalar, delegasyon kayıtları ve mesajları, ajan istemci oturumları.",
      },
      does: [
        {
          en: "Runs, tasks, and schedules",
          tr: "Çalıştırmalar, görevler ve zamanlamalar",
        },
        {
          en: "Delegation records and messages",
          tr: "Delegasyon kayıtları ve mesajları",
        },
        {
          en: "Snapshots saved at context compaction",
          tr: "Bağlam sıkıştırmasında saklanan anlık görüntüler",
        },
      ],
    },
    {
      id: "run-events-domain",
      layer: "data",
      label: {
        en: "Run event log",
        tr: "Çalıştırma olay kaydı",
      },
      purpose: {
        en: "The append-only, ordered event log behind every run's timeline, linked to the records each event concerns.",
        tr: "Her çalıştırmanın zaman çizelgesinin arkasındaki yalnızca eklemeli, sıralı olay kaydı; her olay ilgili kayıtlara bağlıdır.",
      },
      does: [
        {
          en: "Append-only and ordered per run",
          tr: "Yalnızca eklemeli ve çalıştırma başına sıralı",
        },
      ],
    },
    {
      id: "triggers-events",
      layer: "data",
      label: {
        en: "Triggers + events",
        tr: "Tetikleyiciler ve olaylar",
      },
      purpose: {
        en: "Trigger registrations, inbound events, lifecycle hook events, and session closeout checkpoints.",
        tr: "Tetikleyici kayıtları, gelen olaylar, yaşam döngüsü hook olayları ve oturum kapanış kontrol noktaları.",
      },
      does: [
        {
          en: "Trigger registrations",
          tr: "Tetikleyici kayıtları",
        },
        {
          en: "Inbound webhook and app events",
          tr: "Gelen webhook ve uygulama olayları",
        },
        {
          en: "One record per hook fire",
          tr: "Her hook tetiklenmesi için bir kayıt",
        },
      ],
    },
    {
      id: "connectors-extensions-tools-recipes",
      layer: "data",
      label: {
        en: "Connector + tool catalog",
        tr: "Bağlayıcı ve araç kataloğu",
      },
      purpose: {
        en: "Connector and extension catalogs, installs, project tool bindings, integrations, MCP connections, recipes, and tool embeddings.",
        tr: "Bağlayıcı ve eklenti katalogları, kurulumlar, proje araç bağlamaları, entegrasyonlar, MCP bağlantıları, tarifler ve araç embedding'leri.",
      },
      does: [
        {
          en: "Tool and extension catalogs",
          tr: "Araç ve eklenti katalogları",
        },
        {
          en: "Installs, bindings, and connected accounts",
          tr: "Kurulumlar, bağlamalar ve bağlı hesaplar",
        },
        {
          en: "Recipes and their versions",
          tr: "Tarifler ve sürümleri",
        },
      ],
    },
    {
      id: "versions-checkpoints",
      layer: "data",
      label: {
        en: "Version history",
        tr: "Sürüm geçmişi",
      },
      purpose: {
        en: "Append-only version history for every versioned resource, plus the checkpoints that make rollback possible.",
        tr: "Sürümlenen her kaynak için yalnızca eklemeli sürüm geçmişi ve geri almayı mümkün kılan kontrol noktaları.",
      },
      does: [
        {
          en: "Append-only system of record for versions",
          tr: "Sürümler için yalnızca eklemeli asıl kayıt",
        },
        {
          en: "Current-version reads include old resources",
          tr: "Güncel sürüm okumaları eski kaynakları da kapsar",
        },
        {
          en: "Checkpoints and their items",
          tr: "Kontrol noktaları ve öğeleri",
        },
      ],
    },
    {
      id: "handoffs-sharing",
      layer: "data",
      label: {
        en: "Handoffs + sharing",
        tr: "Devirler ve paylaşım",
      },
      purpose: {
        en: "Agent handoffs, share grants, promotions, audience markings, and contributor records.",
        tr: "Ajan devirleri, paylaşım izinleri, yükseltmeler, hedef kitle işaretleri ve katkıda bulunan kayıtları.",
      },
      does: [
        {
          en: "Handoff bundles",
          tr: "Devir paketleri",
        },
        {
          en: "Share grants and promotions",
          tr: "Paylaşım izinleri ve yükseltmeler",
        },
        {
          en: "Audience markings and contributors",
          tr: "Hedef kitle işaretleri ve katkıda bulunanlar",
        },
      ],
    },
    {
      id: "war-room-domain",
      layer: "data",
      label: {
        en: "War Room event log",
        tr: "War Room olay kaydı",
      },
      purpose: {
        en: "The retained, ordered event stream behind the War Room, plus live workflow items, broadcast in real time.",
        tr: "War Room'un arkasındaki saklanan, sıralı olay akışı ve gerçek zamanlı yayınlanan canlı iş akışı öğeleri.",
      },
      does: [
        {
          en: "Events can't be edited or deleted",
          tr: "Olaylar düzenlenemez ve silinemez",
        },
        {
          en: "Broadcast to viewers as they land",
          tr: "Kaydedildikçe izleyenlere yayınlanır",
        },
      ],
    },
    {
      id: "encryption-vault-domain",
      layer: "data",
      label: {
        en: "Encrypted payloads",
        tr: "Şifreli veriler",
      },
      purpose: {
        en: "Encrypted secrets and payloads plus key records, reachable only by the server and never by agents or browsers.",
        tr: "Şifreli gizli bilgiler, veriler ve anahtar kayıtları; yalnızca sunucu erişebilir, ajanlar ya da tarayıcılar asla erişemez.",
      },
      does: [
        {
          en: "Sealed payloads",
          tr: "Mühürlü veriler",
        },
        {
          en: "Key records",
          tr: "Anahtar kayıtları",
        },
      ],
    },
    {
      id: "bench",
      layer: "data",
      label: {
        en: "Benchmark data",
        tr: "Benchmark verisi",
      },
      purpose: {
        en: "Traces, experiment events, and latency measurements from the offline benchmark harness that scores context quality.",
        tr: "Bağlam kalitesini puanlayan çevrimdışı benchmark düzeneğinden gelen izler, deney olayları ve gecikme ölçümleri.",
      },
      does: [
        {
          en: "Experiment traces",
          tr: "Deney izleri",
        },
        {
          en: "Latency measurements",
          tr: "Gecikme ölçümleri",
        },
        {
          en: "A fixed test corpus plus generated scenarios",
          tr: "Sabit bir test derlemi ve üretilmiş senaryolar",
        },
      ],
    },
    {
      id: "coach-observability",
      layer: "data",
      label: {
        en: "Coach + observability",
        tr: "Coach ve gözlemlenebilirlik",
      },
      purpose: {
        en: "Coach dismissals, health snapshots, audit events, and metric snapshots.",
        tr: "Coach reddetmeleri, sağlık anlık görüntüleri, denetim olayları ve metrik anlık görüntüleri.",
      },
      does: [
        {
          en: "Per-seat Coach dismissals",
          tr: "Koltuk bazlı Coach reddetmeleri",
        },
        {
          en: "Health and metric snapshots",
          tr: "Sağlık ve metrik anlık görüntüleri",
        },
        {
          en: "Audit events",
          tr: "Denetim olayları",
        },
      ],
    },
    {
      id: "worklog-domain",
      layer: "data",
      label: {
        en: "Worklog entries",
        tr: "Worklog kayıtları",
      },
      purpose: {
        en: "Append-only storage for worklog decisions, milestones, and direction changes; entries can't be edited or deleted.",
        tr: "Worklog kararları, kilometre taşları ve yön değişiklikleri için yalnızca eklemeli depo; kayıtlar düzenlenemez ve silinemez.",
      },
      does: [
        {
          en: "Readable and writable by workspace members",
          tr: "Çalışma alanı üyeleri okuyup yazabilir",
        },
        {
          en: "Edits and deletes are blocked",
          tr: "Düzenleme ve silme engellenir",
        },
      ],
    },
    {
      id: "operations-domain",
      layer: "data",
      label: {
        en: "Operation + dataset records",
        tr: "Operasyon ve veri kayıtları",
      },
      purpose: {
        en: "Dataset rows and ingest batches, operations, their dataset links, and the ledger of operation cycles.",
        tr: "Veri seti satırları ve alım grupları, operasyonlar, veri seti bağlantıları ve operasyon döngüleri defteri.",
      },
      does: [
        {
          en: "Rows keep the time they were observed",
          tr: "Satırlar gözlemlendikleri zamanı taşır",
        },
        {
          en: "One receipt per ingest batch",
          tr: "Her alım grubu için bir makbuz",
        },
        {
          en: "At most one open cycle per operation",
          tr: "Operasyon başına en fazla bir açık döngü",
        },
      ],
    },
    {
      id: "sessions",
      layer: "data",
      label: {
        en: "Sessions",
        tr: "Oturumlar",
      },
      purpose: {
        en: "One record per agent session: which agent, which scope, and its current state.",
        tr: "Her ajan oturumu için bir kayıt: hangi ajan, hangi kapsam ve güncel durumu.",
      },
      does: [
        {
          en: "Agent, scope, and state per session",
          tr: "Oturum başına ajan, kapsam ve durum",
        },
      ],
    },
    // ---- External + deploy ----
    {
      id: "supabase",
      layer: "external",
      label: {
        en: "Supabase",
        tr: "Supabase",
      },
      purpose: {
        en: "A hosted storage option alongside local SQLite: Postgres for data, Auth for human sign-in, and pgvector for semantic search. Secrets are stored as app-encrypted payloads.",
        tr: "Yerel SQLite yanında barındırılan kayıt seçeneği: veri için Postgres, insan girişi için Auth ve anlamsal arama için pgvector. Gizli bilgiler uygulama tarafında şifrelenmiş olarak saklanır.",
      },
      does: [
        {
          en: "Row-level security on every table",
          tr: "Her tabloda satır düzeyinde güvenlik",
        },
        {
          en: "Append-only chains for receipts and versions",
          tr: "Makbuzlar ve sürümler için yalnızca eklemeli zincirler",
        },
        {
          en: "Hybrid vector search runs in the database",
          tr: "Hibrit vektör araması veritabanında çalışır",
        },
      ],
    },
    {
      id: "jev-measurement",
      layer: "external",
      label: {
        en: "External scoring model",
        tr: "Harici puanlama modeli",
      },
      purpose: {
        en: "A third-party model API that returns typed numeric judgments. Serai uses it for offline benchmark measurement and for the opt-in scorer.",
        tr: "Tipli sayısal yargılar döndüren üçüncü taraf bir model API'si. Serai onu çevrimdışı benchmark ölçümü ve isteğe bağlı puanlayıcı için kullanır.",
      },
      does: [
        {
          en: "Called only after an explicit opt-in",
          tr: "Yalnızca açık bir katılım onayından sonra çağrılır",
        },
        {
          en: "Its key is held in the vault by reference",
          tr: "Anahtarı kasada referansla tutulur",
        },
        {
          en: "Scores are recorded, never acted on",
          tr: "Puanlar kaydedilir, onlara göre işlem yapılmaz",
        },
      ],
    },
    {
      id: "gemini",
      layer: "external",
      label: {
        en: "Gemini embeddings",
        tr: "Gemini embedding'leri",
      },
      purpose: {
        en: "Google's embedding model, used to turn documents, memories, and skills into vectors whenever their content changes.",
        tr: "Google'ın embedding modeli; belgeleri, hafıza kayıtlarını ve skill'leri içerikleri değiştikçe vektöre çevirmek için kullanılır.",
      },
      does: [
        {
          en: "Offline tests use a deterministic stand-in",
          tr: "Çevrimdışı testler deterministik bir yedek kullanır",
        },
        {
          en: "Embeddings are the hub's only built-in model cost",
          tr: "Hub'ın yerleşik tek model maliyeti embedding'lerdir",
        },
      ],
    },
    {
      id: "mem0-ext",
      layer: "external",
      label: {
        en: "mem0",
        tr: "mem0",
      },
      purpose: {
        en: "An optional external memory service for extraction and recall. Serai keeps custody, scope, and receipts; agents never see its keys.",
        tr: "Çıkarım ve hatırlama için isteğe bağlı harici hafıza servisi. Saklama, kapsam ve makbuzlar Serai'de kalır; ajanlar anahtarlarını asla görmez.",
      },
      does: [
        {
          en: "Adds, searches, and lists memories",
          tr: "Hafıza ekler, arar ve listeler",
        },
        {
          en: "Accessed by reference, never with raw keys",
          tr: "Ham anahtarla değil, referansla erişilir",
        },
      ],
    },
    {
      id: "composio-ext",
      layer: "external",
      label: {
        en: "Composio",
        tr: "Composio",
      },
      purpose: {
        en: "A connector platform for SaaS apps. Serai uses its catalog and executes calls through it, with credentials kept in the vault.",
        tr: "SaaS uygulamaları için bağlayıcı platformu. Serai kataloğunu kullanır ve çağrıları onun üzerinden yürütür; kimlik bilgileri kasada kalır.",
      },
      does: [
        {
          en: "Catalog tools are imported as governed tools",
          tr: "Katalog araçları denetimli araç olarak içe aktarılır",
        },
        {
          en: "Credentials never leave the vault",
          tr: "Kimlik bilgileri kasadan asla çıkmaz",
        },
      ],
    },
    {
      id: "user-mcp",
      layer: "external",
      label: {
        en: "Your MCP servers",
        tr: "Kendi MCP sunucularınız",
      },
      purpose: {
        en: "Your own MCP servers (local or over HTTP) registered with Serai, so their tools run through the same governed path as everything else.",
        tr: "Serai'ye kaydettiğiniz kendi MCP sunucularınız (yerel ya da HTTP üzerinden); araçları diğer her şeyle aynı denetimli yoldan çalışır.",
      },
      does: [
        {
          en: "Tools become callable after an import step",
          tr: "Araçlar içe aktarma adımından sonra çağrılabilir olur",
        },
        {
          en: "Raw secrets in their config are rejected",
          tr: "Yapılandırmadaki ham gizli bilgiler reddedilir",
        },
        {
          en: "Local servers run only if the workspace allows it",
          tr: "Yerel sunucular yalnızca çalışma alanı izin verirse çalışır",
        },
      ],
    },
    {
      id: "acp-ext",
      layer: "external",
      label: {
        en: "ACP clients",
        tr: "ACP istemcileri",
      },
      purpose: {
        en: "Agents that speak the Agent Client Protocol, bridged into Serai so they can discover and invoke governed tools.",
        tr: "Agent Client Protocol konuşan ajanlar; Serai'ye köprülenir, böylece denetimli araçları bulup çağırabilirler.",
      },
      does: [
        {
          en: "Discover tools through a descriptor",
          tr: "Araçları bir tanımlayıcı üzerinden keşfeder",
        },
        {
          en: "Their capability claims are never trusted blindly",
          tr: "Yetenek beyanlarına asla körü körüne güvenilmez",
        },
      ],
    },
    {
      id: "exa",
      layer: "external",
      label: {
        en: "Exa",
        tr: "Exa",
      },
      purpose: {
        en: "A web search and research API, offered to agents as a governed tool.",
        tr: "Ajanlara denetimli araç olarak sunulan web arama ve araştırma API'si.",
      },
      does: [
        {
          en: "Search and research through the tool router",
          tr: "Araç yönlendirici üzerinden arama ve araştırma",
        },
      ],
    },
    {
      id: "resend",
      layer: "external",
      label: {
        en: "Resend",
        tr: "Resend",
      },
      purpose: {
        en: "Sends transactional email such as sign-in links, and mirrors the waitlist. Serai's own list stays the source of truth.",
        tr: "Giriş bağlantıları gibi işlemsel e-postaları gönderir ve bekleme listesini yansıtır. Asıl kaynak Serai'nin kendi listesidir.",
      },
      does: [
        {
          en: "Delivers magic-link sign-in email",
          tr: "Sihirli bağlantılı giriş e-postalarını iletir",
        },
        {
          en: "An outage delays the mirror; no signup is lost",
          tr: "Bir kesinti yansıtmayı geciktirir; hiçbir kayıt kaybolmaz",
        },
      ],
    },
    {
      id: "cloudflare",
      layer: "external",
      label: {
        en: "Cloudflare",
        tr: "Cloudflare",
      },
      purpose: {
        en: "The only public entry point: it terminates TLS and routes traffic to the hub.",
        tr: "Tek genel giriş noktası: TLS'i sonlandırır ve trafiği hub'a yönlendirir.",
      },
      does: [
        {
          en: "Marketing site at serai.run, the app at app.serai.run",
          tr: "Tanıtım sitesi serai.run'da, uygulama app.serai.run'da",
        },
        {
          en: "The hub is reachable only through Cloudflare",
          tr: "Hub'a yalnızca Cloudflare üzerinden erişilir",
        },
      ],
    },
    {
      id: "github",
      layer: "external",
      label: {
        en: "GitHub",
        tr: "GitHub",
      },
      purpose: {
        en: "The source of every production deploy, and a target for governed git actions such as pushing a branch.",
        tr: "Her production deploy'unun kaynağı ve branch push etme gibi denetimli git işlemlerinin hedefi.",
      },
      does: [
        {
          en: "The main branch ships to production",
          tr: "Ana branch production'a çıkar",
        },
        {
          en: "Git actions run through the tool router",
          tr: "Git işlemleri araç yönlendiriciden geçer",
        },
      ],
    },
    {
      id: "deploy-host",
      layer: "external",
      label: {
        en: "Production host",
        tr: "Production sunucusu",
      },
      purpose: {
        en: "Runs the hub in production behind Cloudflare, along with the timers that keep schedules, sync, and maintenance moving.",
        tr: "Hub'ı production'da Cloudflare arkasında çalıştırır; zamanlamaları, senkronizasyonu ve bakımı yürüten zamanlayıcılar da buradadır.",
      },
      does: [
        {
          en: "Each deploy is verified against the running version",
          tr: "Her deploy çalışan sürüme karşı doğrulanır",
        },
        {
          en: "Timers wake due schedules, sync, and cleanup",
          tr: "Zamanlayıcılar vadesi gelen işleri, senkronizasyonu ve temizliği tetikler",
        },
      ],
    },
  ],
  edges: [
    {
      from: "claude-code",
      to: "cli",
      kind: "read",
      purpose: {
        en: "Main channel: CLI commands and lifecycle hooks",
        tr: "Ana kanal: CLI komutları ve yaşam döngüsü hook'ları",
      },
    },
    {
      from: "claude-code",
      to: "mcp",
      kind: "read",
      purpose: {
        en: "Fallback channel over MCP",
        tr: "MCP üzerinden yedek kanal",
      },
    },
    {
      from: "claude-code",
      to: "skills-surface",
      kind: "read",
      purpose: {
        en: "Loads installed Serai skills",
        tr: "Kurulu Serai skill'lerini yükler",
      },
    },
    {
      from: "codex",
      to: "cli",
      kind: "read",
      purpose: {
        en: "Main channel; fleet lanes run this way too",
        tr: "Ana kanal; filo kulvarları da bu yoldan çalışır",
      },
    },
    {
      from: "codex",
      to: "mcp",
      kind: "read",
      purpose: {
        en: "Fallback channel over MCP",
        tr: "MCP üzerinden yedek kanal",
      },
    },
    {
      from: "codex",
      to: "skills-surface",
      kind: "read",
      purpose: {
        en: "Loads installed Serai skills",
        tr: "Kurulu Serai skill'lerini yükler",
      },
    },
    {
      from: "codex",
      to: "fleet-programs",
      kind: "read",
      purpose: {
        en: "Orchestrators write and review fleet programs",
        tr: "Orkestratörler filo programlarını yazar ve inceler",
      },
    },
    {
      from: "flowly",
      to: "mcp",
      kind: "read",
      purpose: {
        en: "Main channel: MCP stamped with Flowly's identity",
        tr: "Ana kanal: Flowly kimliğiyle işaretlenmiş MCP",
      },
    },
    {
      from: "flowly",
      to: "skills-surface",
      kind: "read",
      purpose: {
        en: "Loads Serai skills from its active profile",
        tr: "Etkin profilindeki Serai skill'lerini yükler",
      },
    },
    {
      from: "cursor",
      to: "cli",
      kind: "read",
      purpose: {
        en: "Main channel is the CLI; MCP as fallback",
        tr: "Ana kanal CLI; yedeği MCP",
      },
    },
    {
      from: "desktop",
      to: "mcp",
      kind: "read",
      purpose: {
        en: "Main channel is MCP over local stdio; CLI as fallback",
        tr: "Ana kanal yerel stdio üzerinden MCP; yedeği CLI",
      },
    },
    {
      from: "hermes",
      to: "mcp",
      kind: "read",
      purpose: {
        en: "MCP registered when Hermes is connected",
        tr: "Hermes bağlanınca kaydedilen MCP",
      },
    },
    {
      from: "hermes",
      to: "hooks",
      kind: "event",
      purpose: {
        en: "Plugin reports the full lifecycle plus heartbeats",
        tr: "Eklenti tüm yaşam döngüsünü ve heartbeat'leri bildirir",
      },
    },
    {
      from: "hermes",
      to: "cli",
      kind: "read",
      purpose: {
        en: "Plugin calls hub commands for each event",
        tr: "Eklenti her olayda hub komutlarını çağırır",
      },
    },
    {
      from: "hermes",
      to: "skills-engine",
      kind: "event",
      purpose: {
        en: "Native skill proposals enter Serai's skill pipeline",
        tr: "Yerel skill önerileri Serai'nin skill pipeline'ına girer",
      },
    },
    {
      from: "skills-engine",
      to: "hermes",
      kind: "governed-write",
      purpose: {
        en: "Serai's decisions are applied through Hermes' own tools",
        tr: "Serai'nin kararları Hermes'in kendi araçlarıyla uygulanır",
      },
    },
    {
      from: "openclaw",
      to: "mcp",
      kind: "read",
      purpose: {
        en: "Connects over MCP",
        tr: "MCP üzerinden bağlanır",
      },
    },
    {
      from: "openclaw",
      to: "hooks",
      kind: "event",
      purpose: {
        en: "Can post lifecycle events and heartbeats",
        tr: "Yaşam döngüsü olaylarını ve heartbeat'leri gönderebilir",
      },
    },
    {
      from: "managed-agent",
      to: "mcp",
      kind: "external",
      purpose: {
        en: "Remote MCP over OAuth; no local hooks",
        tr: "OAuth ile uzak MCP; yerel hook yok",
      },
    },
    {
      from: "operator",
      to: "web",
      kind: "read",
      purpose: {
        en: "Inspects activity and decides approvals",
        tr: "Etkinliği inceler, onayları karara bağlar",
      },
    },
    {
      from: "cli",
      to: "context",
      kind: "read",
      purpose: {
        en: "Session start builds the agent's context",
        tr: "Oturum başlangıcı ajanın bağlamını kurar",
      },
    },
    {
      from: "cli",
      to: "tool-router",
      kind: "governed-write",
      purpose: {
        en: "Runs tools through the governed path",
        tr: "Araçları denetimli yoldan çalıştırır",
      },
    },
    {
      from: "cli",
      to: "delegation-fleet",
      kind: "governed-write",
      purpose: {
        en: "Delegates tasks and launches fleets",
        tr: "Görev devreder ve filo başlatır",
      },
    },
    {
      from: "cli",
      to: "fleet-program-runner",
      kind: "governed-write",
      purpose: {
        en: "Runs a committed fleet program",
        tr: "Commit edilmiş bir filo programını çalıştırır",
      },
    },
    {
      from: "cli",
      to: "fleet-hosts",
      kind: "external",
      purpose: {
        en: "Checks, syncs, and drives remote execution hosts",
        tr: "Uzak yürütme sunucularını kontrol eder, senkronize eder ve yönetir",
      },
    },
    {
      from: "cli",
      to: "harness-hooks",
      kind: "event",
      purpose: {
        en: "Hook commands deliver each lifecycle event",
        tr: "Hook komutları her yaşam döngüsü olayını iletir",
      },
    },
    {
      from: "cli",
      to: "agent-connectivity",
      kind: "governed-write",
      purpose: {
        en: "Connect, health checks, and heartbeats",
        tr: "Bağlanma, sağlık kontrolü ve heartbeat",
      },
    },
    {
      from: "cli",
      to: "skills-engine",
      kind: "governed-write",
      purpose: {
        en: "Skill commands: save, rate, find, and approve",
        tr: "Skill komutları: kaydetme, puanlama, bulma, onaylama",
      },
    },
    {
      from: "cli",
      to: "hub-health",
      kind: "read",
      purpose: {
        en: "Health and ROI readouts",
        tr: "Sağlık ve ROI raporları",
      },
    },
    {
      from: "cli",
      to: "coach-capability-cards",
      kind: "read",
      purpose: {
        en: "Reads Coach cards and adoption",
        tr: "Coach kartlarını ve benimseme durumunu okur",
      },
    },
    {
      from: "cli",
      to: "coach-capability-cards",
      kind: "governed-write",
      purpose: {
        en: "Coach on/off and dismissals, with receipts",
        tr: "Coach açma/kapama ve reddetmeler, makbuzlu",
      },
    },
    {
      from: "cli",
      to: "worklog",
      kind: "governed-write",
      purpose: {
        en: "Logs and reads direction entries",
        tr: "Yön kayıtlarını yazar ve okur",
      },
    },
    {
      from: "cli",
      to: "agent-templates",
      kind: "governed-write",
      purpose: {
        en: "Validate, plan, install, upgrade, remove templates",
        tr: "Şablon doğrulama, planlama, kurma, güncelleme, kaldırma",
      },
    },
    {
      from: "cli",
      to: "bench",
      kind: "governed-write",
      purpose: {
        en: "Records benchmark experiment traces",
        tr: "Benchmark deney izlerini kaydeder",
      },
    },
    {
      from: "cli",
      to: "storage-maintenance",
      kind: "governed-write",
      purpose: {
        en: "Local cache repair and retention cleanup",
        tr: "Yerel önbellek onarımı ve saklama temizliği",
      },
    },
    {
      from: "mcp",
      to: "context",
      kind: "read",
      purpose: {
        en: "Serves context frames to MCP clients",
        tr: "MCP istemcilerine bağlam çerçevesi sunar",
      },
    },
    {
      from: "mcp",
      to: "tool-router",
      kind: "governed-write",
      purpose: {
        en: "The governed tool call for MCP clients",
        tr: "MCP istemcileri için denetimli araç çağrısı",
      },
    },
    {
      from: "mcp",
      to: "harness-hooks",
      kind: "event",
      purpose: {
        en: "Delivers lifecycle events from MCP clients",
        tr: "MCP istemcilerinden yaşam döngüsü olaylarını iletir",
      },
    },
    {
      from: "mcp",
      to: "agent-connectivity",
      kind: "read",
      purpose: {
        en: "Identifies the agent and issues session tokens",
        tr: "Ajanı tanımlar ve oturum token'ı üretir",
      },
    },
    {
      from: "mcp",
      to: "delegation-fleet",
      kind: "governed-write",
      purpose: {
        en: "Delegates a batch of tasks",
        tr: "Toplu görev devreder",
      },
    },
    {
      from: "mcp",
      to: "coach-capability-cards",
      kind: "read",
      purpose: {
        en: "Structured Coach suggestions and card reads",
        tr: "Yapılandırılmış Coach önerileri ve kart okumaları",
      },
    },
    {
      from: "mcp",
      to: "worklog",
      kind: "governed-write",
      purpose: {
        en: "Appends and reads worklog entries",
        tr: "Worklog kayıtları ekler ve okur",
      },
    },
    {
      from: "mcp",
      to: "agent-templates",
      kind: "governed-write",
      purpose: {
        en: "Template tools: browse, plan, install, upgrade",
        tr: "Şablon araçları: göz atma, planlama, kurma, güncelleme",
      },
    },
    {
      from: "web",
      to: "approvals-policy",
      kind: "governed-write",
      purpose: {
        en: "Decide approvals, simulate policy, edit the graph",
        tr: "Onay kararı, politika simülasyonu, graf düzenleme",
      },
    },
    {
      from: "web",
      to: "receipts-versioning",
      kind: "read",
      purpose: {
        en: "Receipt and governance audit views",
        tr: "Makbuz ve yönetişim denetim ekranları",
      },
    },
    {
      from: "web",
      to: "war-room",
      kind: "event",
      purpose: {
        en: "Live activity and run history",
        tr: "Canlı etkinlik ve çalıştırma geçmişi",
      },
    },
    {
      from: "web",
      to: "delegation-fleet",
      kind: "read",
      purpose: {
        en: "Agent inbox, fleet view, stalled-run cleanup",
        tr: "Ajan gelen kutusu, filo görünümü, takılan işlerin kapatılması",
      },
    },
    {
      from: "web",
      to: "worklog",
      kind: "read",
      purpose: {
        en: "Read-only direction timeline",
        tr: "Salt okunur yön zaman çizelgesi",
      },
    },
    {
      from: "web",
      to: "documents",
      kind: "governed-write",
      purpose: {
        en: "Saves documents and line edits",
        tr: "Belge kaydı ve satır düzenlemeleri",
      },
    },
    {
      from: "web",
      to: "skills-engine",
      kind: "governed-write",
      purpose: {
        en: "Reviews and approves skill candidates",
        tr: "Skill adaylarını inceler ve onaylar",
      },
    },
    {
      from: "web",
      to: "sharing-collab",
      kind: "governed-write",
      purpose: {
        en: "Manages personas, crews, members, workspace",
        tr: "Persona, ekip, üye ve çalışma alanı yönetimi",
      },
    },
    {
      from: "web",
      to: "hub-health",
      kind: "read",
      purpose: {
        en: "Command Center home readout",
        tr: "Command Center ana sayfa özeti",
      },
    },
    {
      from: "web",
      to: "agent-templates",
      kind: "governed-write",
      purpose: {
        en: "Template catalog, plans, and owner installs",
        tr: "Şablon kataloğu, planlar ve sahip kurulumları",
      },
    },
    {
      from: "owner-api",
      to: "auth-workspaces-projects",
      kind: "governed-write",
      purpose: {
        en: "Workspace, project, and member management",
        tr: "Çalışma alanı, proje ve üye yönetimi",
      },
    },
    {
      from: "owner-api",
      to: "sharing-collab",
      kind: "governed-write",
      purpose: {
        en: "Member roles and their seats",
        tr: "Üye rolleri ve koltukları",
      },
    },
    {
      from: "owner-api",
      to: "receipts-versioning",
      kind: "governed-write",
      purpose: {
        en: "Every owner change lands a receipt",
        tr: "Her sahip değişikliği bir makbuz bırakır",
      },
    },
    {
      from: "owner-api",
      to: "agent-templates",
      kind: "governed-write",
      purpose: {
        en: "Template installs with an owner API key",
        tr: "Sahip API anahtarıyla şablon kurulumu",
      },
    },
    {
      from: "hooks",
      to: "harness-hooks",
      kind: "event",
      purpose: {
        en: "The harness evaluates every hook fire",
        tr: "Her hook tetiklenmesini harness değerlendirir",
      },
    },
    {
      from: "hooks",
      to: "coach-capability-cards",
      kind: "event",
      purpose: {
        en: "Moments where a teaching line may appear",
        tr: "Öğretici bir satırın çıkabileceği anlar",
      },
    },
    {
      from: "hooks",
      to: "worklog",
      kind: "event",
      purpose: {
        en: "Digest at session start, nudge at closeout",
        tr: "Oturum başında özet, kapanışta hatırlatma",
      },
    },
    {
      from: "skills-surface",
      to: "skills-engine",
      kind: "event",
      purpose: {
        en: "Reports which skills load and how they did",
        tr: "Hangi skill'in yüklendiğini ve sonucunu bildirir",
      },
    },
    {
      from: "fleet-programs",
      to: "fleet-program-runner",
      kind: "read",
      purpose: {
        en: "Supplies committed programs and templates",
        tr: "Commit edilmiş programları ve şablonları sağlar",
      },
    },
    {
      from: "vertical-packs",
      to: "agent-templates",
      kind: "read",
      purpose: {
        en: "Packs go through the standard validate-and-install path",
        tr: "Paketler standart doğrulama ve kurulum yolundan geçer",
      },
    },
    {
      from: "context",
      to: "runtimeStore",
      kind: "read",
      purpose: {
        en: "Loads just the data each frame needs",
        tr: "Her çerçevenin ihtiyaç duyduğu veriyi yükler",
      },
    },
    {
      from: "context",
      to: "context-frame-domain",
      kind: "governed-write",
      purpose: {
        en: "Stores context sources and scratchpad notes",
        tr: "Bağlam kaynaklarını ve not defteri kayıtlarını saklar",
      },
    },
    {
      from: "retrieval",
      to: "context",
      kind: "read",
      purpose: {
        en: "Ranked, cited items for the frame",
        tr: "Çerçeve için sıralı, kaynaklı öğeler",
      },
    },
    {
      from: "retrieval",
      to: "invocations-receipts",
      kind: "governed-write",
      purpose: {
        en: "A receipt per query: citations and cuts",
        tr: "Her sorgu için makbuz: kaynaklar ve kırpılanlar",
      },
    },
    {
      from: "retrieval",
      to: "supabase",
      kind: "external",
      purpose: {
        en: "Hybrid vector search in Postgres",
        tr: "Postgres'te hibrit vektör araması",
      },
    },
    {
      from: "embedding",
      to: "retrieval",
      kind: "read",
      purpose: {
        en: "Vectors for queries and stored items",
        tr: "Sorgular ve kayıtlı öğeler için vektörler",
      },
    },
    {
      from: "documents",
      to: "retrieval",
      kind: "read",
      purpose: {
        en: "Documents as a search source",
        tr: "Arama kaynağı olarak belgeler",
      },
    },
    {
      from: "goals",
      to: "retrieval",
      kind: "read",
      purpose: {
        en: "Biases ranking toward the active goal",
        tr: "Sıralamada etkin hedefe öncelik verir",
      },
    },
    {
      from: "context",
      to: "mem0-host",
      kind: "read",
      purpose: {
        en: "Triggers live memory search at start and re-anchor",
        tr: "Başlangıçta ve yeniden odaklanmada canlı hafıza aramasını tetikler",
      },
    },
    {
      from: "mem0-host",
      to: "mem0-ext",
      kind: "external",
      purpose: {
        en: "Fetches memories from mem0",
        tr: "mem0'dan hafıza kayıtlarını çeker",
      },
    },
    {
      from: "mem0-host",
      to: "context",
      kind: "read",
      purpose: {
        en: "Merges permitted, ranked memories into context",
        tr: "İzin verilen, sıralanmış hafızayı bağlama ekler",
      },
    },
    {
      from: "retrieval",
      to: "mem0-host",
      kind: "read",
      purpose: {
        en: "Ranks mem0 results the same on every surface",
        tr: "mem0 sonuçlarını her yüzeyde aynı şekilde sıralar",
      },
    },
    {
      from: "embedding",
      to: "gemini",
      kind: "external",
      purpose: {
        en: "Requests vectors when content changes",
        tr: "İçerik değişince vektör ister",
      },
    },
    {
      from: "documents",
      to: "embedding",
      kind: "read",
      purpose: {
        en: "Embeds document chunks",
        tr: "Belge parçaları için embedding üretir",
      },
    },
    {
      from: "skills-engine",
      to: "embedding",
      kind: "read",
      purpose: {
        en: "Embeds skills for de-duplication and hints",
        tr: "Tekrar tespiti ve öneriler için skill embedding'i üretir",
      },
    },
    {
      from: "memory-mem0",
      to: "embedding",
      kind: "read",
      purpose: {
        en: "Embeddings for memory search",
        tr: "Hafıza araması için embedding'ler",
      },
    },
    {
      from: "encryption-vault",
      to: "embedding",
      kind: "read",
      purpose: {
        en: "Secrets are redacted before embedding",
        tr: "Embedding öncesi gizli bilgiler maskelenir",
      },
    },
    {
      from: "memory-mem0",
      to: "memory-domain",
      kind: "governed-write",
      purpose: {
        en: "Stores durable memories and facts",
        tr: "Kalıcı hafıza kayıtlarını ve gerçekleri saklar",
      },
    },
    {
      from: "memory-mem0",
      to: "mem0-ext",
      kind: "external",
      purpose: {
        en: "Optional extraction; Serai keeps custody and receipts",
        tr: "İsteğe bağlı çıkarım; saklama ve makbuzlar Serai'de",
      },
    },
    {
      from: "memory-mem0",
      to: "context",
      kind: "read",
      purpose: {
        en: "Relevant memories into the frame",
        tr: "İlgili hafıza kayıtları çerçeveye",
      },
    },
    {
      from: "documents",
      to: "documents-domain",
      kind: "governed-write",
      purpose: {
        en: "Stores revisions, chunks, and indexing jobs",
        tr: "Revizyonları, parçaları ve indeksleme işlerini saklar",
      },
    },
    {
      from: "cli",
      to: "jev-scorer",
      kind: "governed-write",
      purpose: {
        en: "Owner opt-in switch; when on, receipt listings can carry shadow scores",
        tr: "Sahip katılım anahtarı; açıkken makbuz listeleri gölge puan taşıyabilir",
      },
    },
    {
      from: "jev-scorer",
      to: "harness-hooks",
      kind: "read",
      purpose: {
        en: "Reads the workspace opt-in setting",
        tr: "Çalışma alanının katılım ayarını okur",
      },
    },
    {
      from: "jev-scorer",
      to: "encryption-vault",
      kind: "read",
      purpose: {
        en: "Resolves its API key by reference",
        tr: "API anahtarını referansla çözer",
      },
    },
    {
      from: "jev-scorer",
      to: "receipts-versioning",
      kind: "governed-write",
      purpose: {
        en: "Receipts for the opt-in and every score",
        tr: "Katılım onayı ve her puan için makbuz",
      },
    },
    {
      from: "jev-scorer",
      to: "jev-measurement",
      kind: "external",
      purpose: {
        en: "One bounded request per scored event; shadow only",
        tr: "Puanlanan her olay için tek sınırlı istek; yalnızca gölge",
      },
    },
    {
      from: "documents",
      to: "receipts-versioning",
      kind: "governed-write",
      purpose: {
        en: "Every revision enters version history",
        tr: "Her revizyon sürüm geçmişine girer",
      },
    },
    {
      from: "agent-templates",
      to: "documents",
      kind: "governed-write",
      purpose: {
        en: "Creates and updates template runbooks",
        tr: "Şablon runbook'larını oluşturur ve günceller",
      },
    },
    {
      from: "agent-templates",
      to: "operations-datasets",
      kind: "governed-write",
      purpose: {
        en: "Creates empty datasets and operations",
        tr: "Boş veri setleri ve operasyonlar oluşturur",
      },
    },
    {
      from: "agent-templates",
      to: "extensions",
      kind: "governed-write",
      purpose: {
        en: "Installs connectors and binds tools",
        tr: "Bağlayıcıları kurar, araçları bağlar",
      },
    },
    {
      from: "agent-templates",
      to: "encryption-vault",
      kind: "governed-write",
      purpose: {
        en: "Turns entered values into vault references",
        tr: "Girilen değerleri kasa referansına çevirir",
      },
    },
    {
      from: "agent-templates",
      to: "receipts-versioning",
      kind: "governed-write",
      purpose: {
        en: "Install receipts, versions, and ownership records",
        tr: "Kurulum makbuzları, sürümler ve sahiplik kayıtları",
      },
    },
    {
      from: "goals",
      to: "goals-domain",
      kind: "governed-write",
      purpose: {
        en: "Stores goal profiles and linked resources",
        tr: "Hedef profillerini ve bağlı kaynakları saklar",
      },
    },
    {
      from: "goals",
      to: "context",
      kind: "read",
      purpose: {
        en: "The goal lens shapes the frame",
        tr: "Hedef merceği çerçeveyi şekillendirir",
      },
    },
    {
      from: "skills-engine",
      to: "skills-forge-domain",
      kind: "governed-write",
      purpose: {
        en: "Stores candidates, observations, and outcomes",
        tr: "Adayları, gözlemleri ve sonuçları saklar",
      },
    },
    {
      from: "skills-engine",
      to: "context",
      kind: "read",
      purpose: {
        en: "Relevant skill hints into context",
        tr: "İlgili skill önerileri bağlama",
      },
    },
    {
      from: "skills-engine",
      to: "skills-surface",
      kind: "governed-write",
      purpose: {
        en: "Installs approved skills on connected agents",
        tr: "Onaylı skill'leri bağlı ajanlara kurar",
      },
    },
    {
      from: "approvals-policy",
      to: "tool-router",
      kind: "read",
      purpose: {
        en: "Gate: allow, block, or needs approval",
        tr: "Kapı: izin, engel ya da onay gerekli",
      },
    },
    {
      from: "approvals-policy",
      to: "harness-hooks",
      kind: "read",
      purpose: {
        en: "The same policy gates tool calls in hooks",
        tr: "Aynı politika hook'lardaki araç çağrılarını kontrol eder",
      },
    },
    {
      from: "approvals-policy",
      to: "approvals-domain",
      kind: "governed-write",
      purpose: {
        en: "Stores requests and single-use approvals",
        tr: "Talepleri ve tek kullanımlık onayları saklar",
      },
    },
    {
      from: "approvals-policy",
      to: "policy-engine",
      kind: "governed-write",
      purpose: {
        en: "Logs every policy decision",
        tr: "Her politika kararını kaydeder",
      },
    },
    {
      from: "receipts-versioning",
      to: "invocations-receipts",
      kind: "governed-write",
      purpose: {
        en: "Writes hash-chained receipts",
        tr: "Hash zincirli makbuzlar yazar",
      },
    },
    {
      from: "receipts-versioning",
      to: "versions-checkpoints",
      kind: "governed-write",
      purpose: {
        en: "Writes versions and checkpoints",
        tr: "Sürümleri ve kontrol noktalarını yazar",
      },
    },
    {
      from: "encryption-vault",
      to: "encryption-vault-domain",
      kind: "governed-write",
      purpose: {
        en: "Stores encrypted payloads and key records",
        tr: "Şifreli verileri ve anahtar kayıtlarını saklar",
      },
    },
    {
      from: "diagnostics-coach-roi",
      to: "invocations-receipts",
      kind: "read",
      purpose: {
        en: "Governance ROI computed from receipts",
        tr: "Makbuzlardan yönetişim ROI'si hesaplanır",
      },
    },
    {
      from: "governance-eligibility",
      to: "invocations-receipts",
      kind: "read",
      purpose: {
        en: "Classifies actions: eligible, not, or unknown",
        tr: "Eylemleri sınıflar: uygun, uygun değil ya da bilinmiyor",
      },
    },
    {
      from: "governance-eligibility",
      to: "bench",
      kind: "read",
      purpose: {
        en: "Diagnostic governance scores for benchmarks",
        tr: "Benchmark için tanısal yönetişim puanları",
      },
    },
    {
      from: "diagnostics-coach-roi",
      to: "coach-observability",
      kind: "read",
      purpose: {
        en: "Reads health and audit records",
        tr: "Sağlık ve denetim kayıtlarını okur",
      },
    },
    {
      from: "coach-capability-cards",
      to: "invocations-receipts",
      kind: "read",
      purpose: {
        en: "Feature usage read from receipts",
        tr: "Özellik kullanımı makbuzlardan okunur",
      },
    },
    {
      from: "coach-capability-cards",
      to: "coach-observability",
      kind: "governed-write",
      purpose: {
        en: "Stores per-seat dismissals",
        tr: "Koltuk bazlı reddetmeleri saklar",
      },
    },
    {
      from: "coach-capability-cards",
      to: "harness-hooks",
      kind: "read",
      purpose: {
        en: "Top suggestion shown at the lowest priority",
        tr: "En iyi öneri en düşük öncelikle gösterilir",
      },
    },
    {
      from: "fleet-program-runner",
      to: "delegation-fleet",
      kind: "governed-write",
      purpose: {
        en: "Launches lanes as one fan-out group",
        tr: "Kulvarları tek bir dağıtım grubu olarak başlatır",
      },
    },
    {
      from: "fleet-program-runner",
      to: "run-events",
      kind: "event",
      purpose: {
        en: "Phases, escalations, and joins",
        tr: "Aşamalar, eskalasyonlar ve birleşmeler",
      },
    },
    {
      from: "fleet-program-runner",
      to: "fleet-hosts",
      kind: "external",
      purpose: {
        en: "Program state and lanes stay on the chosen host",
        tr: "Program durumu ve kulvarlar seçilen sunucuda kalır",
      },
    },
    {
      from: "delegation-fleet",
      to: "workflows-runs",
      kind: "governed-write",
      purpose: {
        en: "Stores runs, tasks, and delegation messages",
        tr: "Çalıştırmaları, görevleri ve delegasyon mesajlarını saklar",
      },
    },
    {
      from: "delegation-fleet",
      to: "run-events",
      kind: "event",
      purpose: {
        en: "Progress and completion events",
        tr: "İlerleme ve tamamlanma olayları",
      },
    },
    {
      from: "delegation-fleet",
      to: "fleet-hosts",
      kind: "external",
      purpose: {
        en: "The host runs processes; the hub keeps task truth",
        tr: "Süreçleri sunucu çalıştırır; görevin gerçek durumu hub'da",
      },
    },
    {
      from: "fleet-hosts",
      to: "deploy-host",
      kind: "external",
      purpose: {
        en: "Fleet work stays isolated from the production runtime",
        tr: "Filo işleri production ortamından yalıtılmış kalır",
      },
    },
    {
      from: "run-events",
      to: "run-events-domain",
      kind: "governed-write",
      purpose: {
        en: "Append-only, ordered timeline",
        tr: "Yalnızca eklemeli, sıralı zaman çizelgesi",
      },
    },
    {
      from: "run-events",
      to: "war-room",
      kind: "event",
      purpose: {
        en: "Timeline mirrored into live activity",
        tr: "Zaman çizelgesi canlı etkinliğe yansır",
      },
    },
    {
      from: "scheduler-triggers",
      to: "triggers-events",
      kind: "governed-write",
      purpose: {
        en: "Stores trigger registrations and inbound events",
        tr: "Tetikleyici kayıtlarını ve gelen olayları saklar",
      },
    },
    {
      from: "scheduler-triggers",
      to: "workflows-runs",
      kind: "governed-write",
      purpose: {
        en: "Due schedules create tasks for their agent",
        tr: "Vadesi gelen zamanlamalar ajanına görev açar",
      },
    },
    {
      from: "scheduler-triggers",
      to: "operations-datasets",
      kind: "governed-write",
      purpose: {
        en: "Operation schedules open exactly one cycle",
        tr: "Operasyon zamanlamaları tam olarak bir döngü açar",
      },
    },
    {
      from: "operations-datasets",
      to: "workflows-runs",
      kind: "governed-write",
      purpose: {
        en: "Each cycle creates a run and an assigned task",
        tr: "Her döngü bir çalıştırma ve atanmış bir görev oluşturur",
      },
    },
    {
      from: "operations-datasets",
      to: "operations-domain",
      kind: "governed-write",
      purpose: {
        en: "Stores rows, ingest batches, and the cycle ledger",
        tr: "Satırları, alım gruplarını ve döngü defterini saklar",
      },
    },
    {
      from: "operations-datasets",
      to: "context",
      kind: "read",
      purpose: {
        en: "Operation briefs and due cycles into context",
        tr: "Operasyon özetleri ve bekleyen döngüler bağlama",
      },
    },
    {
      from: "operations-datasets",
      to: "retrieval",
      kind: "read",
      purpose: {
        en: "Datasets are discoverable; rows are not embedded",
        tr: "Veri setleri bulunabilir; satırlar embed edilmez",
      },
    },
    {
      from: "operations-datasets",
      to: "receipts-versioning",
      kind: "governed-write",
      purpose: {
        en: "Receipts for each ingest batch and cycle change",
        tr: "Her alım grubu ve döngü değişikliği için makbuz",
      },
    },
    {
      from: "web",
      to: "operations-datasets",
      kind: "read",
      purpose: {
        en: "Read-only operations dashboard",
        tr: "Salt okunur operasyon panosu",
      },
    },
    {
      from: "war-room",
      to: "war-room-domain",
      kind: "governed-write",
      purpose: {
        en: "Stores the ordered live event stream",
        tr: "Sıralı canlı olay akışını saklar",
      },
    },
    {
      from: "war-room",
      to: "web",
      kind: "event",
      purpose: {
        en: "Live activity and the Logic Graph overlay",
        tr: "Canlı etkinlik ve Logic Graph katmanı",
      },
    },
    {
      from: "worklog",
      to: "worklog-domain",
      kind: "governed-write",
      purpose: {
        en: "Appends entries that can't be edited",
        tr: "Düzenlenemeyen kayıtlar ekler",
      },
    },
    {
      from: "worklog",
      to: "context",
      kind: "read",
      purpose: {
        en: "Recent-direction digest for new sessions",
        tr: "Yeni oturumlar için güncel yön özeti",
      },
    },
    {
      from: "worklog",
      to: "invocations-receipts",
      kind: "governed-write",
      purpose: {
        en: "A receipt for every entry",
        tr: "Her kayıt için bir makbuz",
      },
    },
    {
      from: "worklog",
      to: "web",
      kind: "read",
      purpose: {
        en: "Feeds the web Worklog timeline",
        tr: "Web'deki Worklog zaman çizelgesini besler",
      },
    },
    {
      from: "tool-router",
      to: "receipts-versioning",
      kind: "governed-write",
      purpose: {
        en: "Attempt receipt before, final receipt after",
        tr: "Öncesinde deneme, sonrasında nihai makbuz",
      },
    },
    {
      from: "tool-router",
      to: "run-events",
      kind: "event",
      purpose: {
        en: "From tool request to tool result",
        tr: "Araç talebinden araç sonucuna kadar",
      },
    },
    {
      from: "tool-router",
      to: "war-room",
      kind: "event",
      purpose: {
        en: "Live start and finish of each tool call",
        tr: "Her araç çağrısının canlı başlangıcı ve bitişi",
      },
    },
    {
      from: "tool-router",
      to: "composio-ext",
      kind: "external",
      purpose: {
        en: "Executes SaaS tools through Composio",
        tr: "SaaS araçlarını Composio üzerinden yürütür",
      },
    },
    {
      from: "tool-router",
      to: "user-mcp",
      kind: "external",
      purpose: {
        en: "Executes tools on registered MCP servers",
        tr: "Kayıtlı MCP sunucularında araç yürütür",
      },
    },
    {
      from: "tool-router",
      to: "github",
      kind: "external",
      purpose: {
        en: "Governed git actions, such as pushing a branch",
        tr: "Branch push etme gibi denetimli git işlemleri",
      },
    },
    {
      from: "tool-router",
      to: "exa",
      kind: "external",
      purpose: {
        en: "Web search and research calls",
        tr: "Web arama ve araştırma çağrıları",
      },
    },
    {
      from: "extensions",
      to: "connectors-extensions-tools-recipes",
      kind: "governed-write",
      purpose: {
        en: "Stores catalog installs, bindings, and recipes",
        tr: "Katalog kurulumlarını, bağlamaları ve tarifleri saklar",
      },
    },
    {
      from: "extensions",
      to: "tool-router",
      kind: "read",
      purpose: {
        en: "Makes bound tools discoverable to the router",
        tr: "Bağlı araçları yönlendirici için bulunabilir kılar",
      },
    },
    {
      from: "extensions",
      to: "composio-ext",
      kind: "external",
      purpose: {
        en: "Composio connector catalog and accounts",
        tr: "Composio bağlayıcı kataloğu ve hesapları",
      },
    },
    {
      from: "extensions",
      to: "user-mcp",
      kind: "external",
      purpose: {
        en: "Registers your MCP servers and imports their tools",
        tr: "MCP sunucularınızı kaydeder, araçlarını içe aktarır",
      },
    },
    {
      from: "extensions",
      to: "acp-ext",
      kind: "external",
      purpose: {
        en: "Bridge for Agent Client Protocol clients",
        tr: "Agent Client Protocol istemcileri için köprü",
      },
    },
    {
      from: "acp-ext",
      to: "tool-router",
      kind: "external",
      purpose: {
        en: "ACP calls become governed tool calls",
        tr: "ACP çağrıları denetimli araç çağrısına dönüşür",
      },
    },
    {
      from: "extensions",
      to: "context",
      kind: "read",
      purpose: {
        en: "Available tools listed in the contract",
        tr: "Kullanılabilir araçlar sözleşmede listelenir",
      },
    },
    {
      from: "agent-connectivity",
      to: "agents-identities-enrollment",
      kind: "governed-write",
      purpose: {
        en: "Stores identities, claims, and heartbeats",
        tr: "Kimlikleri, sahiplenmeleri ve heartbeat'leri saklar",
      },
    },
    {
      from: "harness-hooks",
      to: "context",
      kind: "read",
      purpose: {
        en: "Injects context at session start",
        tr: "Oturum başında bağlam ekler",
      },
    },
    {
      from: "harness-hooks",
      to: "approvals-policy",
      kind: "read",
      purpose: {
        en: "Pre-tool policy gate and past-failure recall",
        tr: "Araç öncesi politika kapısı ve geçmiş hata hatırlatması",
      },
    },
    {
      from: "harness-hooks",
      to: "skills-engine",
      kind: "event",
      purpose: {
        en: "Session closeout feeds Skill Forge",
        tr: "Oturum kapanışı Skill Forge'u besler",
      },
    },
    {
      from: "harness-hooks",
      to: "triggers-events",
      kind: "governed-write",
      purpose: {
        en: "Records every hook event",
        tr: "Her hook olayını kaydeder",
      },
    },
    {
      from: "harness-hooks",
      to: "agents-identities-enrollment",
      kind: "governed-write",
      purpose: {
        en: "Stores per-agent harness profiles",
        tr: "Ajan bazlı harness profillerini saklar",
      },
    },
    {
      from: "harness-hooks",
      to: "sessions",
      kind: "governed-write",
      purpose: {
        en: "Tracks each session's agent, scope, and state",
        tr: "Her oturumun ajanını, kapsamını ve durumunu izler",
      },
    },
    {
      from: "harness-hooks",
      to: "runtimeStore",
      kind: "read",
      purpose: {
        en: "Fast local reads from the warm mirror",
        tr: "Sıcak yerel kopyadan hızlı okuma",
      },
    },
    {
      from: "tuning",
      to: "context",
      kind: "read",
      purpose: {
        en: "Token budgets and knobs",
        tr: "Token bütçeleri ve ince ayar değerleri",
      },
    },
    {
      from: "tuning",
      to: "retrieval",
      kind: "read",
      purpose: {
        en: "Ranking weights and caps",
        tr: "Sıralama ağırlıkları ve sınırlar",
      },
    },
    {
      from: "tuning",
      to: "memory-mem0",
      kind: "read",
      purpose: {
        en: "Memory tuning",
        tr: "Hafıza ince ayarı",
      },
    },
    {
      from: "tuning",
      to: "skills-engine",
      kind: "read",
      purpose: {
        en: "Skill Forge thresholds",
        tr: "Skill Forge eşikleri",
      },
    },
    {
      from: "tuning",
      to: "delegation-fleet",
      kind: "read",
      purpose: {
        en: "Fleet resource limits",
        tr: "Filo kaynak sınırları",
      },
    },
    {
      from: "tuning",
      to: "approvals-policy",
      kind: "read",
      purpose: {
        en: "Policy tuning",
        tr: "Politika ince ayarı",
      },
    },
    {
      from: "hub-health",
      to: "coach-observability",
      kind: "governed-write",
      purpose: {
        en: "Stores health snapshots",
        tr: "Sağlık anlık görüntülerini saklar",
      },
    },
    {
      from: "storage-maintenance",
      to: "runtimeStore",
      kind: "read",
      purpose: {
        en: "Inspects and repairs the local mirror",
        tr: "Yerel kopyayı inceler ve onarır",
      },
    },
    {
      from: "storage-maintenance",
      to: "supabase",
      kind: "governed-write",
      purpose: {
        en: "Bounded, receipted retention cleanup",
        tr: "Sınırlı ve makbuzlu saklama temizliği",
      },
    },
    {
      from: "deploy-host",
      to: "storage-maintenance",
      kind: "event",
      purpose: {
        en: "Daily maintenance timer",
        tr: "Günlük bakım zamanlayıcısı",
      },
    },
    {
      from: "sharing-collab",
      to: "handoffs-sharing",
      kind: "governed-write",
      purpose: {
        en: "Stores handoffs, share grants, and promotions",
        tr: "Devirleri, paylaşım izinlerini ve yükseltmeleri saklar",
      },
    },
    {
      from: "sharing-collab",
      to: "crew-seats-members",
      kind: "governed-write",
      purpose: {
        en: "Stores seat profiles and crews",
        tr: "Koltuk profillerini ve ekipleri saklar",
      },
    },
    {
      from: "sharing-collab",
      to: "souls-domain",
      kind: "governed-write",
      purpose: {
        en: "Stores personas and their history",
        tr: "Personaları ve geçmişlerini saklar",
      },
    },
    {
      from: "sharing-collab",
      to: "context",
      kind: "read",
      purpose: {
        en: "Persona and crew context into the frame",
        tr: "Persona ve ekip bağlamı çerçeveye",
      },
    },
    {
      from: "runtimeStore",
      to: "supabase",
      kind: "external",
      purpose: {
        en: "Durable cloud system of record",
        tr: "Kalıcı bulut kayıt sistemi",
      },
    },
    {
      from: "runtimeStore",
      to: "local-stores",
      kind: "read",
      purpose: {
        en: "Local backends, when selected",
        tr: "Seçildiğinde yerel backend'ler",
      },
    },
    {
      from: "deploy-host",
      to: "cloudflare",
      kind: "external",
      purpose: {
        en: "Publishes the hub through Cloudflare",
        tr: "Hub'ı Cloudflare üzerinden yayına açar",
      },
    },
    {
      from: "cloudflare",
      to: "web",
      kind: "external",
      purpose: {
        en: "Serves the web app at app.serai.run",
        tr: "Web uygulamasını app.serai.run adresinde sunar",
      },
    },
    {
      from: "cloudflare",
      to: "mcp",
      kind: "external",
      purpose: {
        en: "Can carry remote MCP traffic to the hub",
        tr: "Uzak MCP trafiğini hub'a taşıyabilir",
      },
    },
    {
      from: "github",
      to: "deploy-host",
      kind: "external",
      purpose: {
        en: "The main branch ships as a health-checked deploy",
        tr: "Ana branch sağlık kontrollü bir deploy olarak çıkar",
      },
    },
    {
      from: "deploy-host",
      to: "scheduler-triggers",
      kind: "event",
      purpose: {
        en: "Host timer wakes due schedules",
        tr: "Sunucu zamanlayıcısı vadesi gelen işleri uyandırır",
      },
    },
  ],
  flows: [
    {
      id: "A",
      name: {
        en: "Governed invoke",
        tr: "Denetimli çağrı",
      },
      summary: {
        en: "How governed tool calls (external, credentialed, or destructive) go through one auditable checkpoint from any surface, so agents never need raw credentials.",
        tr: "Denetimli araç çağrılarının (harici, kimlik bilgisi gerektiren ya da yıkıcı) her yüzeyden tek bir denetlenebilir noktadan nasıl geçtiği; böylece ajanların ham kimlik bilgisine ihtiyacı olmaz.",
      },
      steps: [
        {
          nodeId: "mcp",
          note: {
            en: "An agent asks the hub to run a tool (hub_invoke_tool over MCP, or the same call from the CLI or ACP).",
            tr: "Ajan, hub'dan bir araç çalıştırmasını ister (MCP'de hub_invoke_tool; CLI ve ACP'de aynı çağrı).",
          },
        },
        {
          nodeId: "tool-router",
          note: {
            en: "The router resolves the exact tool, fingerprints the input, and runs deterministic safety inspectors.",
            tr: "Yönlendirici aracı kesin olarak belirler, girdinin parmak izini çıkarır ve deterministik güvenlik kontrollerini çalıştırır.",
          },
        },
        {
          nodeId: "approvals-policy",
          note: {
            en: "Policy answers allow, block, or needs approval; an approval can be used only once.",
            tr: "Politika izin, engel ya da onay gerekli yanıtını verir; bir onay yalnızca bir kez kullanılabilir.",
          },
        },
        {
          nodeId: "receipts-versioning",
          note: {
            en: "Destructive calls get a checkpoint first. An attempt receipt is written before the call and a final receipt after it.",
            tr: "Yıkıcı çağrılar için önce kontrol noktası alınır. Çağrıdan önce deneme makbuzu, sonra nihai makbuz yazılır.",
          },
        },
        {
          nodeId: "composio-ext",
          note: {
            en: "The backend runs the real call: a built-in tool, one of your MCP servers, or Composio for SaaS apps.",
            tr: "Gerçek çağrıyı backend yürütür: yerleşik bir araç, MCP sunucularınızdan biri ya da SaaS uygulamaları için Composio.",
          },
        },
        {
          nodeId: "run-events",
          note: {
            en: "Each step lands on the run's ordered timeline.",
            tr: "Her adım çalıştırmanın sıralı zaman çizelgesine düşer.",
          },
        },
        {
          nodeId: "war-room",
          note: {
            en: "The call appears live in the War Room and on the Logic Graph.",
            tr: "Çağrı War Room'da ve Logic Graph'ta canlı olarak görünür.",
          },
        },
      ],
    },
    {
      id: "B",
      name: {
        en: "Context supply",
        tr: "Bağlam sağlama",
      },
      summary: {
        en: "How an agent gets working knowledge that is ranked by relevance, fits a token budget, and says honestly what it left out.",
        tr: "Bir ajanın alaka düzeyine göre sıralanmış, token bütçesine sığan ve neyi dışarıda bıraktığını dürüstçe söyleyen çalışma bilgisini nasıl aldığı.",
      },
      steps: [
        {
          nodeId: "mcp",
          note: {
            en: "The agent makes one bootstrap call to start its session.",
            tr: "Ajan oturumunu başlatmak için tek bir başlangıç çağrısı yapar.",
          },
        },
        {
          nodeId: "runtimeStore",
          note: {
            en: "The store loads only the data this session needs.",
            tr: "Depo yalnızca bu oturumun ihtiyaç duyduğu veriyi yükler.",
          },
        },
        {
          nodeId: "worklog",
          note: {
            en: "Recent decisions and direction changes become a short digest.",
            tr: "Son kararlar ve yön değişiklikleri kısa bir özete dönüşür.",
          },
        },
        {
          nodeId: "context",
          note: {
            en: "The compiler filters by scope, ranks, and trims to budget, producing a contract plus current state.",
            tr: "Derleyici kapsama göre süzer, sıralar ve bütçeye göre kırpar; ortaya bir sözleşme ve güncel durum çıkar.",
          },
        },
        {
          nodeId: "retrieval",
          note: {
            en: "Hybrid search pulls ranked, cited items from docs, chats, receipts, code, memories, skills, and tools.",
            tr: "Hibrit arama belgelerden, sohbetlerden, makbuzlardan, koddan, hafızadan, skill'lerden ve araçlardan sıralı, kaynaklı öğeler getirir.",
          },
        },
        {
          nodeId: "invocations-receipts",
          note: {
            en: "Every retrieval writes a receipt, including what was cut and why.",
            tr: "Her retrieval, neyin neden kırpıldığı da dahil olmak üzere bir makbuz yazar.",
          },
        },
        {
          nodeId: "hooks",
          note: {
            en: "On each new prompt, hooks add timely reminders and relevant documents.",
            tr: "Her yeni prompt'ta hook'lar zamanında hatırlatmalar ve ilgili belgeler ekler.",
          },
        },
      ],
    },
    {
      id: "C",
      name: {
        en: "Delegation & fleet",
        tr: "Delegasyon ve filo",
      },
      summary: {
        en: "How work fans out to many agents, with receipts, liveness, and honest end states, wherever the conductor runs.",
        tr: "İşin, orkestratör nerede çalışırsa çalışsın, makbuzlar, canlılık takibi ve dürüst bitiş durumlarıyla birçok ajana nasıl dağıldığı.",
      },
      steps: [
        {
          nodeId: "cli",
          note: {
            en: "An orchestrator delegates work or launches a fleet, locally or on a registered remote host.",
            tr: "Bir orkestratör işi devreder ya da yerelde veya kayıtlı bir uzak sunucuda filo başlatır.",
          },
        },
        {
          nodeId: "fleet-hosts",
          note: {
            en: "The chosen host runs the conductor and every lane, with their logs, side by side.",
            tr: "Seçilen sunucu orkestratörü ve tüm kulvarları, logları ile birlikte yan yana çalıştırır.",
          },
        },
        {
          nodeId: "fleet-programs",
          note: {
            en: "A committed program declares the lanes, phases, gates, and integration steps.",
            tr: "Commit edilmiş bir program kulvarları, aşamaları, kapıları ve entegrasyon adımlarını tanımlar.",
          },
        },
        {
          nodeId: "fleet-program-runner",
          note: {
            en: "The runner executes the program and journals each step, so a resume skips finished work.",
            tr: "Çalıştırıcı programı yürütür ve her adımı günlüğe yazar; böylece devam ederken biten işler atlanır.",
          },
        },
        {
          nodeId: "delegation-fleet",
          note: {
            en: "One parent run fans out into child tasks; delegates talk to the orchestrator through the hub.",
            tr: "Tek bir üst çalıştırma alt görevlere dağılır; delegeler orkestratörle hub üzerinden konuşur.",
          },
        },
        {
          nodeId: "workflows-runs",
          note: {
            en: "Runs, tasks, and delegation messages are stored durably.",
            tr: "Çalıştırmalar, görevler ve delegasyon mesajları kalıcı olarak saklanır.",
          },
        },
        {
          nodeId: "run-events",
          note: {
            en: "Check-ins, progress, and completion arrive as ordered events.",
            tr: "Durum bildirimleri, ilerleme ve tamamlanma sıralı olaylar olarak gelir.",
          },
        },
        {
          nodeId: "war-room",
          note: {
            en: "Fan-out groups, lane status, and liveness appear live.",
            tr: "Dağıtım grupları, kulvar durumları ve canlılık anlık olarak görünür.",
          },
        },
        {
          nodeId: "web",
          note: {
            en: "A person reviews the fleet; each task ends completed with evidence or explicitly abandoned.",
            tr: "Bir kişi filoyu inceler; her görev ya kanıtla tamamlanır ya da açıkça bırakılır.",
          },
        },
      ],
    },
    {
      id: "D",
      name: {
        en: "Skill loop",
        tr: "Skill döngüsü",
      },
      summary: {
        en: "How a proven procedure becomes procedural memory that compounds instead of evaporating.",
        tr: "Kanıtlanmış bir prosedürün kaybolup gitmek yerine birikerek büyüyen prosedürel hafızaya nasıl dönüştüğü.",
      },
      steps: [
        {
          nodeId: "hooks",
          note: {
            en: "At session close, the hub records what happened and which skills were used. No LLM runs in the hook.",
            tr: "Oturum kapanışında hub neler olduğunu ve hangi skill'lerin kullanıldığını kaydeder. Hook içinde LLM çalışmaz.",
          },
        },
        {
          nodeId: "skills-engine",
          note: {
            en: "A workflow repeated across enough sessions becomes a skill candidate; the agent drafts the skill itself.",
            tr: "Yeterince oturumda tekrarlanan bir iş akışı skill adayı olur; skill'in metnini ajanın kendisi yazar.",
          },
        },
        {
          nodeId: "web",
          note: {
            en: "People review candidates and approve the ones worth keeping; a weekly pass adds recommendations. Automatic promotion is off.",
            tr: "İnsanlar adayları inceler ve saklamaya değer olanları onaylar; haftalık bir geçiş öneriler ekler. Otomatik yükseltme kapalıdır.",
          },
        },
        {
          nodeId: "skills-surface",
          note: {
            en: "Approved skills are installed on each connected agent and kept in sync.",
            tr: "Onaylanan skill'ler bağlı her ajana kurulur ve senkron tutulur.",
          },
        },
        {
          nodeId: "skills-engine",
          note: {
            en: "Usage and outcomes re-rank future skill hints, so the loop compounds.",
            tr: "Kullanım ve sonuçlar sonraki skill önerilerini yeniden sıralar; döngü böylece birikerek büyür.",
          },
        },
      ],
    },
    {
      id: "E",
      name: {
        en: "Knowledge flow",
        tr: "Bilgi akışı",
      },
      summary: {
        en: "From documents to answers: compiled, citable knowledge instead of a pile of raw notes.",
        tr: "Belgelerden cevaplara: dağınık ham notlar yerine derlenmiş, kaynak gösterilebilir bilgi.",
      },
      steps: [
        {
          nodeId: "web",
          note: {
            en: "A person (or an agent through the CLI) writes or edits a document; each save is a receipted revision.",
            tr: "Bir kişi (ya da CLI üzerinden bir ajan) belge yazar veya düzenler; her kayıt makbuzlu bir revizyondur.",
          },
        },
        {
          nodeId: "documents",
          note: {
            en: "The revision is split into chunks.",
            tr: "Revizyon parçalara bölünür.",
          },
        },
        {
          nodeId: "embedding",
          note: {
            en: "Chunks are embedded only when their content changed.",
            tr: "Parçalar yalnızca içerikleri değiştiyse embedding'e dönüştürülür.",
          },
        },
        {
          nodeId: "gemini",
          note: {
            en: "Gemini returns the vectors.",
            tr: "Gemini vektörleri döndürür.",
          },
        },
        {
          nodeId: "retrieval",
          note: {
            en: "Hybrid search finds relevant chunks, limited to what the viewer may see.",
            tr: "Hibrit arama, görüntüleyenin görmeye yetkili olduğu ilgili parçaları bulur.",
          },
        },
        {
          nodeId: "context",
          note: {
            en: "Cited results enter agent context; usage feeds back into ranking.",
            tr: "Kaynaklı sonuçlar ajan bağlamına girer; kullanım sıralamaya geri beslenir.",
          },
        },
      ],
    },
    {
      id: "F",
      name: {
        en: "Enrollment",
        tr: "Ajan kaydı",
      },
      summary: {
        en: "How an agent surface becomes governed: identity first, then capability, with project scope coming from the repo binding.",
        tr: "Bir ajan yüzeyinin nasıl denetim altına girdiği: önce kimlik, sonra yetenek; proje kapsamı ise repo bağlamasından gelir.",
      },
      steps: [
        {
          nodeId: "cli",
          note: {
            en: "Connecting a repo enrolls the agent and binds the repo to a workspace and project. A repo can also opt out entirely.",
            tr: "Bir repoyu bağlamak ajanı kaydeder ve repoyu bir çalışma alanına ve projeye bağlar. Bir repo tamamen devre dışı da bırakılabilir.",
          },
        },
        {
          nodeId: "agent-connectivity",
          note: {
            en: "The hub issues a durable agent token. It proves identity only; project scope comes from the repo binding.",
            tr: "Hub kalıcı bir ajan token'ı üretir. Token yalnızca kimliği kanıtlar; proje kapsamı repo bağlamasından gelir.",
          },
        },
        {
          nodeId: "skills-surface",
          note: {
            en: "Serai skills are installed; the agent's existing local skills can be mirrored to the hub as private drafts.",
            tr: "Serai skill'leri kurulur; ajanın mevcut yerel skill'leri hub'a özel taslaklar olarak yansıtılabilir.",
          },
        },
        {
          nodeId: "hooks",
          note: {
            en: "Lifecycle hooks are wired into the agent.",
            tr: "Yaşam döngüsü hook'ları ajana bağlanır.",
          },
        },
        {
          nodeId: "mcp",
          note: {
            en: "At startup, the MCP server trades the stored identity for a short-lived session token.",
            tr: "MCP sunucusu açılışta saklanan kimliği kısa ömürlü bir oturum token'ı ile değiştirir.",
          },
        },
        {
          nodeId: "cli",
          note: {
            en: "If MCP cannot authenticate, the agent carries on through the CLI, runs a health check, and restarts the client.",
            tr: "MCP kimlik doğrulayamazsa ajan CLI üzerinden devam eder, sağlık kontrolü çalıştırır ve istemciyi yeniden başlatır.",
          },
        },
        {
          nodeId: "agents-identities-enrollment",
          note: {
            en: "The agent's identity is recorded with its workspace and project scope; heartbeats track liveness.",
            tr: "Ajanın kimliği çalışma alanı ve proje kapsamıyla kaydedilir; heartbeat'ler canlılığı izler.",
          },
        },
      ],
    },
    {
      id: "G",
      name: {
        en: "Coach teaching",
        tr: "Coach ile öğretim",
      },
      summary: {
        en: "How the product teaches itself inside the agent's work, without an LLM in the hub or an onboarding tour.",
        tr: "Ürünün, hub'da LLM ya da tanıtım turu olmadan, kendini ajanın işi içinde nasıl öğrettiği.",
      },
      steps: [
        {
          nodeId: "coach-capability-cards",
          note: {
            en: "Built-in capability cards describe each feature: a one-liner, when it is relevant, and how to use it.",
            tr: "Yerleşik yetenek kartları her özelliği anlatır: tek satırlık özet, ne zaman işe yaradığı ve nasıl kullanılacağı.",
          },
        },
        {
          nodeId: "invocations-receipts",
          note: {
            en: "Receipts show which features this workspace has never used.",
            tr: "Makbuzlar bu çalışma alanının hiç kullanmadığı özellikleri gösterir.",
          },
        },
        {
          nodeId: "coach-capability-cards",
          note: {
            en: "Coach picks a card only when it is timely and worth it, and respects earlier dismissals.",
            tr: "Coach bir kartı yalnızca zamanı uygun ve değerli olduğunda seçer; önceki reddetmelere uyar.",
          },
        },
        {
          nodeId: "hooks",
          note: {
            en: "At most one low-priority teaching line appears at session start, on a prompt, before a tool call, or at stop.",
            tr: "Oturum başında, bir prompt'ta, araç çağrısından önce ya da durmada en fazla bir düşük öncelikli öğretici satır görünür.",
          },
        },
        {
          nodeId: "mcp",
          note: {
            en: "MCP clients receive the same suggestion as structured data.",
            tr: "MCP istemcileri aynı öneriyi yapılandırılmış veri olarak alır.",
          },
        },
        {
          nodeId: "skills-surface",
          note: {
            en: "The bootstrap skill tells the agent to use the feature and explain it, or make one short offer.",
            tr: "Başlangıç skill'i ajana özelliği kullanıp açıklamasını ya da tek bir kısa teklif yapmasını söyler.",
          },
        },
        {
          nodeId: "coach-observability",
          note: {
            en: "Dismissals and first real use track each feature from offered to taught to adopted.",
            tr: "Reddetmeler ve ilk gerçek kullanım, her özelliği teklif edilmekten öğretilmeye ve benimsenmeye kadar izler.",
          },
        },
      ],
    },
    {
      id: "H",
      name: {
        en: "Worklog direction",
        tr: "Worklog ile yön",
      },
      summary: {
        en: "How decisions, milestones, and direction changes become context for the next session instead of being lost in chat history.",
        tr: "Kararların, kilometre taşlarının ve yön değişikliklerinin sohbet geçmişinde kaybolmak yerine sonraki oturumun bağlamına nasıl dönüştüğü.",
      },
      steps: [
        {
          nodeId: "cli",
          note: {
            en: "An agent logs a decision, milestone, or direction change with a short title and summary.",
            tr: "Bir ajan kısa bir başlık ve özetle bir karar, kilometre taşı ya da yön değişikliği kaydeder.",
          },
        },
        {
          nodeId: "worklog",
          note: {
            en: "The hub checks the kind, length limits, references, scope, and write access.",
            tr: "Hub türü, uzunluk sınırlarını, referansları, kapsamı ve yazma yetkisini kontrol eder.",
          },
        },
        {
          nodeId: "worklog-domain",
          note: {
            en: "The entry is appended and can never be edited; it is workspace-wide or project-scoped.",
            tr: "Kayıt eklenir ve bir daha düzenlenemez; tüm çalışma alanına ya da tek bir projeye aittir.",
          },
        },
        {
          nodeId: "invocations-receipts",
          note: {
            en: "A receipt anchors the entry.",
            tr: "Bir makbuz kaydı sabitler.",
          },
        },
        {
          nodeId: "web",
          note: {
            en: "The web Worklog shows the newest entries first.",
            tr: "Web'deki Worklog en yeni kayıtları önce gösterir.",
          },
        },
        {
          nodeId: "context",
          note: {
            en: "When recent entries exist, new sessions start with a compact digest of them.",
            tr: "Güncel kayıtlar varsa yeni oturumlar bunların kısa bir özetiyle başlar.",
          },
        },
        {
          nodeId: "hooks",
          note: {
            en: "If a substantial session logged nothing, closeout can nudge the agent.",
            tr: "Kapsamlı bir oturum hiçbir şey kaydetmediyse kapanış ajanı hatırlatabilir.",
          },
        },
      ],
    },
    {
      id: "I",
      name: {
        en: "Operation cycle",
        tr: "Operasyon döngüsü",
      },
      summary: {
        en: "How recurring, data-driven work compounds: every cycle starts from what earlier cycles learned, never from zero.",
        tr: "Tekrarlayan, veriye dayalı işin nasıl birikerek ilerlediği: her döngü sıfırdan değil, önceki döngülerin öğrendiklerinden başlar.",
      },
      steps: [
        {
          nodeId: "scheduler-triggers",
          note: {
            en: "A schedule that targets an operation fires on an external timer.",
            tr: "Bir operasyonu hedefleyen zamanlama, harici bir zamanlayıcıyla tetiklenir.",
          },
        },
        {
          nodeId: "operations-datasets",
          note: {
            en: "Exactly one cycle opens; a fire while a cycle is still open is recorded, never duplicated.",
            tr: "Tam olarak bir döngü açılır; bir döngü hâlâ açıkken gelen tetikleme kaydedilir, asla ikinci döngü açılmaz.",
          },
        },
        {
          nodeId: "workflows-runs",
          note: {
            en: "A run and a task are assigned to the schedule's agent and show up in its inbox and next session.",
            tr: "Bir çalıştırma ve bir görev zamanlamanın ajanına atanır; ajanın gelen kutusunda ve sonraki oturumunda görünür.",
          },
        },
        {
          nodeId: "context",
          note: {
            en: "A deterministic brief covers the objective, KPIs against recent cycles, past notes, and data freshness.",
            tr: "Deterministik bir özet hedefi, son döngülere göre KPI'ları, geçmiş notları ve verinin güncelliğini kapsar.",
          },
        },
        {
          nodeId: "tool-router",
          note: {
            en: "The agent pulls fresh data through governed tool calls (flow A).",
            tr: "Ajan güncel veriyi denetimli araç çağrılarıyla çeker (A akışı).",
          },
        },
        {
          nodeId: "operations-domain",
          note: {
            en: "New rows are ingested as one receipted, idempotent, schema-checked batch.",
            tr: "Yeni satırlar makbuzlu, idempotent ve şeması kontrol edilmiş tek bir grup olarak alınır.",
          },
        },
        {
          nodeId: "operations-datasets",
          note: {
            en: "At close, KPIs are computed from data or reported, and notes are handed to the next cycle.",
            tr: "Kapanışta KPI'lar veriden hesaplanır ya da bildirilir; notlar bir sonraki döngüye devredilir.",
          },
        },
        {
          nodeId: "war-room",
          note: {
            en: "Cycle runs and receipts appear in live activity like any other work.",
            tr: "Döngü çalıştırmaları ve makbuzlar, diğer tüm işler gibi canlı etkinlikte görünür.",
          },
        },
      ],
    },
    {
      id: "J",
      name: {
        en: "Vertical template install",
        tr: "Dikey şablon kurulumu",
      },
      summary: {
        en: "How checked-in template pieces become one governed agent setup, while credentials and live provider activation stay runtime concerns.",
        tr: "Repodaki şablon parçalarının tek bir denetimli ajan kurulumuna nasıl dönüştüğü; kimlik bilgileri ve canlı sağlayıcı aktivasyonu çalışma zamanına kalır.",
      },
      steps: [
        {
          nodeId: "vertical-packs",
          note: {
            en: "A checked-in pack declares its pieces; it contains no credentials and no runtime history.",
            tr: "Repodaki bir paket parçalarını tanımlar; içinde kimlik bilgisi ya da çalışma zamanı geçmişi yoktur.",
          },
        },
        {
          nodeId: "agent-templates",
          note: {
            en: "The template is validated and published; a read-only plan returns ready, waiting on credentials, or blocked.",
            tr: "Şablon doğrulanır ve yayımlanır; salt okunur plan hazır, kimlik bilgisi bekliyor ya da engelli sonucunu döner.",
          },
        },
        {
          nodeId: "encryption-vault",
          note: {
            en: "Values a person enters become vault references on the server; plaintext never comes back.",
            tr: "Bir kişinin girdiği değerler sunucuda kasa referansına dönüşür; düz metin asla geri dönmez.",
          },
        },
        {
          nodeId: "extensions",
          note: {
            en: "Connectors are installed and tools are bound; live SaaS calls still need a connected account.",
            tr: "Bağlayıcılar kurulur ve araçlar bağlanır; canlı SaaS çağrıları için yine de bağlı bir hesap gerekir.",
          },
        },
        {
          nodeId: "operations-datasets",
          note: {
            en: "Empty typed datasets, runbooks, operations with KPIs, and their schedules are created.",
            tr: "Boş tipli veri setleri, runbook'lar, KPI'lı operasyonlar ve bunların zamanlamaları oluşturulur.",
          },
        },
        {
          nodeId: "harness-hooks",
          note: {
            en: "Seat, mode, trust posture, and the harness rules are applied.",
            tr: "Koltuk, mod, güven duruşu ve harness kuralları uygulanır.",
          },
        },
        {
          nodeId: "receipts-versioning",
          note: {
            en: "Receipts, versions, and an ownership record make upgrades and uninstalls safe and auditable.",
            tr: "Makbuzlar, sürümler ve sahiplik kaydı, güncellemeleri ve kaldırmaları güvenli ve denetlenebilir kılar.",
          },
        },
        {
          nodeId: "web",
          note: {
            en: "The CLI, MCP, the web app, and the Owner API all run this same install path.",
            tr: "CLI, MCP, web uygulaması ve Sahip API'si aynı kurulum yolunu çalıştırır.",
          },
        },
      ],
    },
    {
      id: "K",
      name: {
        en: "Hermes native skills",
        tr: "Hermes yerel skill'leri",
      },
      summary: {
        en: "How Hermes proposes and applies skill changes while Serai decides and audits them, with no second reviewer, approval store, or sync scheduler.",
        tr: "Hermes skill değişikliklerini önerip uygularken Serai'nin nasıl karar verip denetlediği; ikinci bir inceleyici, onay deposu ya da senkronizasyon zamanlayıcısı olmadan.",
      },
      steps: [
        {
          nodeId: "hermes",
          note: {
            en: "Hermes' own background review drafts a skill change, or its Curator proposes a lifecycle change.",
            tr: "Hermes'in kendi arka plan incelemesi bir skill değişikliği taslağı hazırlar ya da Curator bileşeni bir yaşam döngüsü değişikliği önerir.",
          },
        },
        {
          nodeId: "hooks",
          note: {
            en: "The plugin forwards the proposal after tool calls; session start picks up anything missed.",
            tr: "Eklenti öneriyi araç çağrılarından sonra iletir; kaçan bir şey olursa oturum başlangıcı onu yakalar.",
          },
        },
        {
          nodeId: "skills-engine",
          note: {
            en: "The hub maps it onto its existing skill pipeline, decides with its existing rules, and writes receipts.",
            tr: "Hub öneriyi mevcut skill pipeline'ına eşler, mevcut kurallarıyla karar verir ve makbuz yazar.",
          },
        },
        {
          nodeId: "hermes",
          note: {
            en: "Hermes applies or rejects the change locally and keeps its own provenance.",
            tr: "Hermes değişikliği yerelde uygular ya da reddeder ve kendi köken bilgisini korur.",
          },
        },
        {
          nodeId: "skills-engine",
          note: {
            en: "Hermes-owned skills stay out of Serai's own curation, so nothing has two owners.",
            tr: "Hermes'e ait skill'ler Serai'nin kendi kürasyonunun dışında kalır; böylece hiçbir şeyin iki sahibi olmaz.",
          },
        },
        {
          nodeId: "cli",
          note: {
            en: "Connecting Hermes turns on its approval settings; removal restores only what Serai added.",
            tr: "Hermes'i bağlamak onay ayarlarını açar; kaldırma yalnızca Serai'nin eklediklerini geri alır.",
          },
        },
        {
          nodeId: "hermes",
          note: {
            en: "Active workspace-wide skills are published to Hermes; local conflicts are refused and project skills stay fetch-only.",
            tr: "Etkin, çalışma alanı genelindeki skill'ler Hermes'e yayımlanır; yerel çakışmalar reddedilir, proje skill'leri yalnızca çekilebilir kalır.",
          },
        },
      ],
    },
  ],
};
