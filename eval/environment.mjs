// The environment the evaluation and the live demo give the Tyr they start.
//
// Tyr takes settings from its environment as well as from its config file.
// Next to a file it refuses to start when one of its legacy variables is set.
// It reads PORT, which many shells and tools set: it listens there, or
// refuses when the file names another port, and the evaluation's file does.
// Its TYR_* variables apply too: three override what the file says, and an
// operator token would lock the runner out of /stats and /metrics. So Tyr is
// started without any of them, and the config file alone decides how it
// behaves.
//
// Everything else in the caller's environment is passed on. In live mode Tyr
// reaches OpenAI from this machine, where proxy and certificate settings come
// from the environment.

// LEGACY_CONFIG_ENV_NAMES in src/config.ts, which does not export it, and
// PORT, which that list leaves out because file mode reads it. Together they
// are Tyr's configuration from before the config file existed. No name has
// been added since 0.10.0.
const LEGACY_NAMES = new Set([
  "UPSTREAM_URL",
  "OPENAI_UPSTREAM_URL",
  "RESPONSE_TIMEOUT_MS",
  "IDLE_TIMEOUT_MS",
  "CLIENT_STALL_TIMEOUT_MS",
  "MAX_REQUEST_BODY_BYTES",
  "MAX_OUTPUT_TOKENS",
  "PORT",
  "MAX_CONCURRENT",
  "MAX_QUEUE",
  "QUEUE_TIMEOUT_MS",
  "ADMISSION_LIMITS_REVISION",
  "TOKEN_BUDGET",
  "HIGH_PRIORITY_RESERVE",
  "OPAQUE_MEDIA_INPUT_TOKENS",
  "TRUST_X_PRIORITY_HEADER",
  "ADMISSION_MODE",
  "SHUTDOWN_DRAIN_TIMEOUT_MS",
  "ADAPTIVE_ESTIMATION",
  "ADAPTIVE_SMOOTHING",
  "ADAPTIVE_MIN_SAMPLES",
  "ADAPTIVE_MIN_CORRECTION",
  "ADAPTIVE_MAX_CORRECTION",
  "ADAPTIVE_MAX_MODELS",
]);

export function tyrEnvironment(configFile, env = process.env) {
  const result = {};
  for (const [name, value] of Object.entries(env)) {
    // Windows matches environment names without regard to case.
    const upper = name.toUpperCase();
    if (upper.startsWith("TYR_") || LEGACY_NAMES.has(upper)) continue;
    result[name] = value;
  }
  result.TYR_CONFIG_FILE = configFile;
  return result;
}
