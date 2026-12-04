---
title: Developing Tyr
---

# Developing Tyr

## Release gate

Install dependencies and run the full release gate:

```bash
npm ci
npm run release:check

# Zero-cost metrics demonstration
npm run demo:up
npm run demo:normal
npm run demo:overload
npm run demo:down
```

## Development commands

```bash
npm run lint
npm run lint:fix
npm run typecheck
npm test
npm run build
npm run docs
npm run smoke
npm run verify:routing
npm run verify:routing-topology
npm run verify:openai-responses
npm run verify:responses-state
npm run verify:borrowed-restoration
npm run verify:stop
npm run verify:demand
npm run verify:admission-provenance
npm run verify:eval
npm run verify:demo
npm run release:check

# Self-serve evaluation
npm run eval
npm run eval:serve

# Live demo page for the evaluation stack
npm run demo

# A new recording for the demo page on the documentation site
npm run demo:record

# Zero-cost metrics demonstration
npm run demo:up
npm run demo:normal
npm run demo:overload
npm run demo:down
```

## The recorded demo

The documentation site carries the live demo's page at
[`/demo/`](https://janbalangue.github.io/tyr-admission-controller/demo/), where
no stack runs behind it. `npm run docs` writes it there after the guides:
`demo/export.mjs` puts `demo/recording.json` inside `demo/live.html`, and the
page replays the recording through the code that draws a live run. The switch
between the provider and Tyr chooses which part of the recording plays. The
caller counts are the recording's, so the exported page shows them without
sliders.

`npm run demo:record` makes a new recording. It runs the demo's default callers
for 96 seconds straight to the provider and 96 seconds through Tyr, which takes
a little over three minutes and needs the ports `npm run demo` uses. It writes
the file only if the run shows what `npm run verify:demo` asserts about
traffic. Record again after a change to what the page is sent or to the demo's
workload. The page says which Tyr version its recording came from, so a release
does not need a new one. `demo/export.mjs` refuses a recording the page could
not play, which fails `npm run docs` and the `Docs` workflow.

## Repository layout

```text
config/
  tyr.example.yaml  documented configuration template
  tyr.schema.json   JSON Schema for editor and CI integration
src/
  admission.ts      request projection and estimator policy
  adapters.ts       provider validation, projection, and usage parsing
  cli.ts            offline configuration validation command
  config.ts         YAML and legacy environment configuration loading
  identity.ts       JWT/JWKS authentication, immutable identity, and role policy
  index.ts          validated process entrypoint and managed-mode lifecycle
  latchflo.ts        built-in Latchflo agent, retry, readiness, demand heartbeat, and token persistence
  demand.ts          accepted-heartbeat demand deltas derived from live pool statistics
  pools.ts          v3.19 policy runtime, progressive reconciliation, versioned limits, stop policy, observe mode, and drain
  routing.ts        protected peer snapshots and request-specific replica selection
  responses-state.ts response memory for Responses follow-ups and its state file
  server.ts         HTTP proxy, routing, admission, telemetry, timeouts, and shutdown
  telemetry.ts      Prometheus metrics and structured admission audit events
  sse.ts            Anthropic streaming usage extraction
  sse-openai.ts     OpenAI Chat Completions streaming usage extraction
  sse-responses.ts  OpenAI Responses semantic streaming usage extraction
  validation.ts     provider-agnostic request shape validation
test/
  admission.test.ts request projection and estimator regression tests
  config.test.ts    file-schema and environment compatibility tests
  gateway.test.ts   gateway end-to-end tests
  routing.test.ts   request-specific replica-scoring regression tests
  demand.test.ts    managed demand snapshot and checkpoint regression tests
  routing-gateway.test.ts authenticated one-hop routing integration tests
  latchflo.test.ts  managed-agent, readiness, persistence, and expiration tests
  pools-v311.test.ts v3.11 preview, exact admission provenance, observe, reconfiguration, and drain tests
  responses-state.test.ts response-memory bounds, ownership, and state-file tests
  responses-state-gateway.test.ts follow-up admission, refusal, streaming, and restart tests
  responses-state-config.test.ts responsesState file-configuration and schema tests
  stop.test.ts      stop policy, overrun, take-back, drain-deadline, and stop metric tests
  stop-gateway.test.ts stopped-request replies, stopping shutdown, response memory, and managed-pool tests
  stop-config.test.ts stop file-configuration and schema tests
  stream-head.test.ts streamed-reply status before and after the first chunk
  stream-usage-final.test.ts which stream usage each provider format marks as final
eval/
  run.mjs           self-serve evaluation runner (npm run eval, eval:serve, verify:eval)
  tyr.eval.yaml     single-node evaluation configuration with admission classes
  provider.mjs      capacity-limited mock OpenAI provider, which also reports who holds each slot
  identity.mjs      local evaluation-only JWT issuer
  environment.mjs   the environment the evaluation and the live demo start Tyr with: the caller's, without Tyr's own variables
  sdk/              OpenAI SDK quickstarts for Node and Python
guides/             topical documentation, also published as the documentation site
typedoc.json        documentation site configuration (npm run docs, which also exports the recorded demo)
Dockerfile          production multi-stage image
compose.example.yaml local file-configured container example
demo/
  live.mjs          live demo runner: the evaluation stack, the callers, and the page's server (npm run demo, verify:demo, demo:record)
  live.html         live demo page, set in IBM Plex Sans from the @fontsource-variable/ibm-plex-sans dev dependency
  recording.json    one recorded run of the live demo, which the page on the documentation site replays
  export.mjs        writes the page with that recording inside it, and its font, as static files (npm run docs)
  ...               mock provider, Prometheus, Grafana, dashboard, and load generator (npm run demo:up)
EVALUATION.md       evaluation checklist
```
