export type DataSource =
  | { kind: "demo"; reason: "no-supabase-env" | "explicit-demo" }
  | { kind: "supabase"; url: string };

const DEMO_FLAGS = ["SERAI_FORCE_DEMO", "VEGRUN_FORCE_DEMO"];

export function detectDataSource(env: NodeJS.ProcessEnv = process.env): DataSource {
  if (DEMO_FLAGS.some((flag) => env[flag] === "1")) {
    return { kind: "demo", reason: "explicit-demo" };
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (url && key) {
    return { kind: "supabase", url };
  }
  return { kind: "demo", reason: "no-supabase-env" };
}

export function isLiveDataSource(source: DataSource): source is { kind: "supabase"; url: string } {
  return source.kind === "supabase";
}

// Backend capability and HTTP authentication are independent. In particular, the
// absence of Supabase browser credentials never makes a local durable store a demo.
export type WebRuntimeConfiguration = {
  backend: "demo-fixture" | "jsonl" | "sqlite" | "supabase" | "unconfigured";
  authentication: "supabase-session" | "none";
};

export function detectWebRuntimeConfiguration(env: NodeJS.ProcessEnv = process.env): WebRuntimeConfiguration {
  const demo = env.SERAI_RUNTIME_MODE === "demo" || DEMO_FLAGS.some((flag) => env[flag] === "1");
  const authentication = !demo && env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    ? "supabase-session" : "none";
  // Match core's selection order; a fallback file must not relabel Supabase.
  // Demo and explicit SQLite modes can still open a durable local file.
  const local = env.SERAI_STORE_MODE === "sqlite" ? "sqlite" : "jsonl";
  const supabase = !demo && (env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL) && env.SUPABASE_SERVICE_ROLE_KEY;
  const backend = env.SERAI_STORE_PATH && (demo || local === "sqlite") ? local
    : supabase ? "supabase"
    : env.SERAI_STORE_PATH ? local
    : demo || env.SERAI_WEB_DEMO === "1" ? "demo-fixture" : "unconfigured";
  return { backend, authentication };
}
