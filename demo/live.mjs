// Tyr live demo.
//
//   node demo/live.mjs              start the stack, serve the page, open a browser
//   node demo/live.mjs --no-open    do not open a browser
//   node demo/live.mjs --port=8788  serve the page on another port
//   node demo/live.mjs --check      drive the page's own API for a few seconds and
//                                   fail unless Tyr protects interactive traffic
//   node demo/live.mjs --record     record a run into demo/recording.json for the
//                                   page demo/export.mjs writes, which has no
//                                   stack behind it; --record=<file> writes elsewhere
//
// The stack is the evaluation's: eval/provider.mjs, eval/identity.mjs, and Tyr
// started from dist/ with eval/tyr.eval.yaml. This process adds the callers and
// a loopback server for the page. The page talks only to this process, which
// reads the provider's slots and Tyr's /stats on its behalf.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";
import { tyrEnvironment } from "../eval/environment.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Map(
  process.argv.slice(2).map((arg) => {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    return match ? [match[1], match[2] ?? "true"] : [arg, "true"];
  }),
);
const flag = (name) => args.get(name) === "true";

const children = [];
let stopping = false;

// Raised after the stack has started, so the top level can stop without
// reporting a second, redundant error.
class DemoFailure extends Error {}

function fail(message) {
  console.error(`\ndemo: ${message}`);
  if (children.length === 0) process.exit(1);
  stop(1);
  throw new DemoFailure(message);
}

const CHECK = flag("check");
const RECORD_FILE = args.has("record")
  ? path.resolve(flag("record") ? path.join(ROOT, "demo", "recording.json") : args.get("record"))
  : null;
if (args.get("record") === "") fail("--record= needs a file name");
if (CHECK && RECORD_FILE) fail("--check and --record cannot be used together");
const PAGE_PORT = Number(args.get("port") ?? 8788);
if (!Number.isSafeInteger(PAGE_PORT) || PAGE_PORT < 1 || PAGE_PORT > 65535) fail("--port must be a port number");

// Tyr's port and the two it calls are fixed by eval/tyr.eval.yaml.
const PORTS = { tyr: 8787, provider: 9101, identity: 9102, page: PAGE_PORT };
const TYR = `http://127.0.0.1:${PORTS.tyr}`;
const PROVIDER = `http://127.0.0.1:${PORTS.provider}`;
const IDENTITY = `http://127.0.0.1:${PORTS.identity}`;
const PAGE = `http://127.0.0.1:${PORTS.page}`;
const PROVIDER_CAPACITY = 8;
const PROVIDER_LATENCY_MS = 500;

// The evaluation's callers. Interactive callers pause between requests, like a
// person at a UI; here the pause varies around the evaluation's fixed one.
// Every caller waits the same fixed interval after a 429 on either route, so
// the comparison does not depend on Tyr's retry hints.
const CLASSES = ["interactive", "batch"];
const MAX_CALLERS = { interactive: 8, batch: 48 };
const INTERACTIVE_THINK_MS = 250;
const BACKOFF_MS = 200;
const FAILURE_BACKOFF_MS = 1000;
const TARGETS = { direct: `${PROVIDER}/v1/chat/completions`, tyr: `${TYR}/v1/chat/completions` };

// IBM Plex Sans, the face the MoFlux site is set in. It comes from a dev
// dependency and this process serves it, so the page asks nothing of a font
// host. Without the file the page falls back to the system font.
const FONT_FILE = path.join(
  ROOT,
  "node_modules",
  "@fontsource-variable",
  "ibm-plex-sans",
  "files",
  "ibm-plex-sans-latin-wght-normal.woff2",
);

const HISTORY_SECONDS = 120;
const TICK_MS = 100;
const TYR_STATS_MS = 250;
const TOKEN_REFRESH_MS = 20 * 60_000;

if (!existsSync(path.join(ROOT, "dist", "index.js"))) fail("dist/ is missing; run `npm run build` first");

// ---------------------------------------------------------------- processes

const logDir = mkdtempSync(path.join(tmpdir(), "tyr-demo-"));

function start(name, command, env = process.env) {
  const log = openSync(path.join(logDir, `${name}.log`), "a");
  const child = spawn(process.execPath, command, { cwd: ROOT, env, stdio: ["ignore", log, log] });
  closeSync(log);
  children.push({ name, child });
  child.once("exit", (code, signal) => {
    if (!stopping) {
      console.error(`\ndemo: ${name} exited (${signal ?? code}); see ${path.join(logDir, `${name}.log`)}`);
      stop(1);
    }
  });
}

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const { child } of children) child.kill("SIGTERM");
  setTimeout(() => {
    for (const { child } of children) if (child.exitCode === null) child.kill("SIGKILL");
    process.exit(code);
  }, 1500).unref();
  if (children.every(({ child }) => child.exitCode !== null)) process.exit(code);
  Promise.all(children.map(({ child }) => new Promise((resolve) => {
    if (child.exitCode !== null) resolve();
    else child.once("exit", resolve);
  }))).then(() => process.exit(code));
}
process.on("SIGINT", () => stop(130));
process.on("SIGTERM", () => stop(143));

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function waitFor(url, name) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not listening yet
    }
    await sleep(100);
  }
  fail(`${name} did not become ready at ${url}; see ${path.join(logDir, `${name}.log`)}`);
}

async function startStack() {
  for (const [name, port] of Object.entries(PORTS)) {
    if (await portInUse(port)) {
      fail(
        `port ${port} (${name}) is already in use; stop whatever holds it and retry` +
          (name === "page" ? ", or pass --port=<another port>" : ""),
      );
    }
  }
  start("provider", [
    "eval/provider.mjs",
    `--port=${PORTS.provider}`,
    `--capacity=${PROVIDER_CAPACITY}`,
    `--latency-ms=${PROVIDER_LATENCY_MS}`,
  ]);
  await waitFor(`${PROVIDER}/healthz`, "provider");
  start("identity", ["eval/identity.mjs", `--port=${PORTS.identity}`]);
  await waitFor(`${IDENTITY}/healthz`, "identity");
  // Without the caller's own Tyr settings: a PORT left in the shell would stop
  // Tyr from starting, and an operator token would lock this process out of
  // /stats.
  start("tyr", ["dist/index.js"], tyrEnvironment(path.join(ROOT, "eval", "tyr.eval.yaml")));
  await waitFor(`${TYR}/readyz`, "tyr");
}

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return response.json();
}

// ---------------------------------------------------------------- callers

// What the page controls. `route` is where every caller sends its next request.
// A recording starts through Tyr, so that both of the switches it records
// happen with requests in flight on the other route.
const state = { route: RECORD_FILE ? "tyr" : "direct", callers: { interactive: 3, batch: 24 } };
const active = { interactive: new Set(), batch: new Set() };
const tokens = { interactive: "", batch: "" };
let tokensAt = 0;
let inFlight = 0;
// Set while callers are held for a route change.
let pause = null;
let lastFailure = null;

async function refreshTokens() {
  tokensAt = Date.now();
  for (const cls of CLASSES) tokens[cls] = (await getJson(`${IDENTITY}/token?app=${cls}`)).token;
}

// `user` names the caller to the evaluation provider, so the page can show who
// holds each slot on either route. Tyr forwards the body unchanged.
const BODIES = Object.fromEntries(
  CLASSES.map((cls) => [
    cls,
    JSON.stringify({
      model: "gpt-mock",
      max_completion_tokens: 32,
      user: cls,
      messages: [{ role: "user", content: `Demo ${cls} request. Reply in one short sentence.` }],
    }),
  ]),
);

async function send(cls) {
  const route = state.route;
  // The mock provider ignores credentials.
  const headers = { "content-type": "application/json", authorization: "Bearer demo-mock-key" };
  if (route === "tyr") headers["x-tyr-identity-token"] = `Bearer ${tokens[cls]}`;
  const startedAt = performance.now();
  inFlight += 1;
  try {
    const response = await fetch(TARGETS[route], { method: "POST", headers, body: BODIES[cls] });
    const text = await response.text();
    const ms = performance.now() - startedAt;
    if (response.status === 200) return { outcome: "completed", ms };
    if (response.status === 429) {
      // Tyr marks its own rejections; a 429 without the header came from the provider.
      return { outcome: response.headers.has("x-admission-reason") ? "tyr429" : "provider429", ms };
    }
    return { outcome: "failed", ms, detail: `HTTP ${response.status} ${text.slice(0, 200)}` };
  } catch (error) {
    return { outcome: "failed", ms: performance.now() - startedAt, detail: String(error) };
  } finally {
    inFlight -= 1;
  }
}

async function caller(cls, id) {
  while (!stopping && id < state.callers[cls]) {
    if (pause) {
      await pause;
      continue;
    }
    const result = await send(cls);
    record(cls, result);
    if (result.outcome === "completed") {
      // Half to one and a half times the pause, so the interactive callers do
      // not fall into step with each other and take and leave slots together.
      if (cls === "interactive") await sleep(INTERACTIVE_THINK_MS * (0.5 + Math.random()));
    } else {
      await sleep(result.outcome === "failed" ? FAILURE_BACKOFF_MS : BACKOFF_MS);
    }
  }
  active[cls].delete(id);
}

function reconcileCallers() {
  for (const cls of CLASSES) {
    for (let id = 0; id < state.callers[cls]; id += 1) {
      if (active[cls].has(id)) continue;
      active[cls].add(id);
      void caller(cls, id);
    }
  }
}

// Requests sent straight to the provider are invisible to Tyr, so a switch
// lets the requests already in flight finish before anyone sends on the new
// route. Otherwise the first half second through Tyr would show the provider
// rejecting work that Tyr had admitted in good faith.
async function setRoute(route) {
  state.route = route;
  current.route = route;
  if (pause) return;
  let release;
  pause = new Promise((resolve) => {
    release = resolve;
  });
  const deadline = Date.now() + 2000;
  while (inFlight > 0 && Date.now() < deadline) await sleep(20);
  pause = null;
  release();
}

// ---------------------------------------------------------------- history

const nowSecond = () => Math.floor(Date.now() / 1000);
const emptyCounts = () => ({ completed: 0, provider429: 0, tyr429: 0, failed: 0, latenciesMs: [] });
const newBucket = (t) => ({
  t,
  route: state.route,
  callers: { ...state.callers },
  interactive: emptyCounts(),
  batch: emptyCounts(),
});

// One bucket per wall-clock second, oldest first. `current` is still filling.
const buckets = [];
let current = newBucket(nowSecond());

function roll() {
  const now = nowSecond();
  if (now - current.t > HISTORY_SECONDS) {
    // The process was suspended. Start the history again.
    buckets.length = 0;
    current = newBucket(now);
    broadcast("hello", hello());
    return;
  }
  while (current.t < now) {
    buckets.push(current);
    if (buckets.length > HISTORY_SECONDS) buckets.shift();
    broadcast("second", current);
    current = newBucket(current.t + 1);
  }
}

function record(cls, result) {
  roll();
  const counts = current[cls];
  counts[result.outcome] += 1;
  if (result.outcome === "completed") counts.latenciesMs.push(Math.round(result.ms));
  if (result.outcome === "failed") lastFailure = { at: Date.now(), detail: result.detail };
}

// ---------------------------------------------------------------- page server

const clients = new Set();

function sendEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast(event, data) {
  for (const res of clients) sendEvent(res, event, data);
}

function hello() {
  return {
    provider: { capacity: PROVIDER_CAPACITY, latencyMs: PROVIDER_LATENCY_MS },
    workload: { thinkMs: INTERACTIVE_THINK_MS, backoffMs: BACKOFF_MS, maxCallers: MAX_CALLERS },
    logDir,
    history: buckets,
  };
}

function sendText(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

const sendJson = (res, status, body) => sendText(res, status, JSON.stringify(body), "application/json");

// The page is for this machine only. Refusing other Host and Origin values
// keeps a web page elsewhere from driving the controls through the browser.
const HOSTS = new Set([`127.0.0.1:${PORTS.page}`, `localhost:${PORTS.page}`]);
const ORIGINS = new Set([...HOSTS].map((host) => `http://${host}`));

function parseControl(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { error: "the body is not valid JSON" };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { error: "the body must be an object" };
  const change = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === "route") {
      if (value !== "direct" && value !== "tyr") return { error: "route must be direct or tyr" };
      change.route = value;
    } else if (CLASSES.includes(key)) {
      if (!Number.isSafeInteger(value) || value < 0 || value > MAX_CALLERS[key]) {
        return { error: `${key} must be a whole number from 0 to ${MAX_CALLERS[key]}` };
      }
      change[key] = value;
    } else {
      return { error: `unknown field ${JSON.stringify(key).slice(0, 40)}` };
    }
  }
  return { change };
}

async function handleControl(req, res) {
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
    return sendJson(res, 415, { error: "send application/json" });
  }
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 1024) return sendJson(res, 413, { error: "the body is too large" });
  }
  const { change, error } = parseControl(text);
  if (error) return sendJson(res, 400, { error });
  for (const cls of CLASSES) {
    if (change[cls] !== undefined) state.callers[cls] = change[cls];
  }
  current.callers = { ...state.callers };
  reconcileCallers();
  if (change.route !== undefined && change.route !== state.route) void setRoute(change.route);
  sendJson(res, 200, { route: state.route, callers: state.callers });
}

const server = createServer((req, res) => {
  const origin = req.headers.origin;
  if (!HOSTS.has(req.headers.host ?? "") || (origin !== undefined && !ORIGINS.has(origin))) {
    return sendText(res, 403, "The Tyr demo page answers on loopback only.\n");
  }
  const pathname = new URL(req.url ?? "/", PAGE).pathname;
  if (req.method === "GET" && pathname === "/") {
    readFile(path.join(ROOT, "demo", "live.html"), "utf8").then(
      (html) => {
        res.setHeader(
          "content-security-policy",
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src data:",
        );
        sendText(res, 200, html, "text/html; charset=utf-8");
      },
      () => sendText(res, 500, "demo/live.html could not be read.\n"),
    );
    return;
  }
  if (req.method === "GET" && pathname === "/fonts/ibm-plex-sans.woff2") {
    readFile(FONT_FILE).then(
      (font) => {
        res.writeHead(200, {
          "content-type": "font/woff2",
          "content-length": font.length,
          "cache-control": "max-age=86400",
        });
        res.end(font);
      },
      () => sendText(res, 404, "The font is not installed; run npm ci.\n"),
    );
    return;
  }
  if (req.method === "GET" && pathname === "/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    sendEvent(res, "hello", hello());
    clients.add(res);
    req.once("close", () => clients.delete(res));
    return;
  }
  if (req.method === "POST" && pathname === "/control") {
    handleControl(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "internal" });
    });
    return;
  }
  sendText(res, 404, "Not found.\n");
});

// What the page needs from Tyr's /stats: each class's live count and limits.
function summarizeTyr(stats) {
  const [pool, value] = Object.entries(stats)[0] ?? [];
  const classes = value?.admissionClasses?.classes;
  if (!classes) return null;
  return {
    pool,
    maxConcurrent: value.limits.maxConcurrent,
    classes: Object.fromEntries(
      Object.entries(classes).map(([name, cls]) => [
        name,
        {
          inFlight: cls.inFlight,
          kept: cls.limits.protectedConcurrent ?? 0,
          ceiling: cls.limits.maxConcurrent ?? value.limits.maxConcurrent,
        },
      ]),
    ),
  };
}

// Reads the provider and Tyr while a page is open, and sends it what they said.
async function pump() {
  let tyr = null;
  let tyrAt = 0;
  while (!stopping) {
    const startedAt = Date.now();
    if (startedAt - tokensAt > TOKEN_REFRESH_MS) {
      // The issuer's tokens last an hour; a demo can stay open longer.
      refreshTokens().catch(() => {});
    }
    roll();
    if (clients.size > 0) {
      let slots = null;
      try {
        slots = (await getJson(`${PROVIDER}/slots`)).slots;
      } catch {
        // The page says the provider is not answering.
      }
      if (startedAt - tyrAt >= TYR_STATS_MS) {
        tyrAt = startedAt;
        try {
          tyr = summarizeTyr(await getJson(`${TYR}/stats`));
        } catch {
          tyr = null;
        }
      }
      broadcast("tick", {
        route: state.route,
        callers: state.callers,
        slots,
        tyr,
        failure: lastFailure && Date.now() - lastFailure.at < 10_000 ? lastFailure.detail : null,
      });
    }
    await sleep(Math.max(0, TICK_MS - (Date.now() - startedAt)));
  }
}

function openBrowser(url) {
  const [command, commandArgs] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, commandArgs, { stdio: "ignore", detached: true });
  // The address is printed either way.
  child.once("error", () => {});
  child.unref();
}

// ---------------------------------------------------------------- check

async function control(body, headers = {}) {
  return fetch(`${PAGE}/control`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

// The page's own event stream, one event at a time, the way the page reads it.
async function* pageEvents() {
  const decoder = new TextDecoder();
  let buffered = "";
  const events = await fetch(`${PAGE}/events`);
  for await (const chunk of events.body) {
    buffered += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffered.indexOf("\n\n")) !== -1) {
      const [eventLine, dataLine] = buffered.slice(0, end).split("\n");
      buffered = buffered.slice(end + 2);
      yield { event: eventLine.slice("event: ".length), data: JSON.parse(dataLine.slice("data: ".length)) };
    }
  }
}

const total = (rows, cls, key) => rows.reduce((sum, row) => sum + row[cls][key], 0);
const attempts = (rows, cls) =>
  total(rows, cls, "completed") + total(rows, cls, "provider429") + total(rows, cls, "tyr429") + total(rows, cls, "failed");

// What a run has to show before it counts as the demo working. `direct` and
// `tyr` are finished seconds on each route, without the ones a route change
// shows in.
function shortfalls(direct, tyr) {
  const problems = [];
  const failed = CLASSES.reduce((sum, cls) => sum + total([...direct, ...tyr], cls, "failed"), 0);
  if (failed > 0) problems.push(`${failed} request(s) failed for a reason other than a 429: ${lastFailure?.detail}`);
  if (total(direct, "interactive", "completed") / attempts(direct, "interactive") >= 0.9) {
    problems.push("sending straight to the provider showed no contention");
  }
  if (attempts(tyr, "interactive") === 0 || total(tyr, "interactive", "completed") !== attempts(tyr, "interactive")) {
    problems.push(
      `Tyr completed ${total(tyr, "interactive", "completed")} of ${attempts(tyr, "interactive")} interactive requests`,
    );
  }
  if (total(tyr, "interactive", "provider429") + total(tyr, "batch", "provider429") > 0) {
    problems.push("the provider rejected work behind Tyr");
  }
  if (total(tyr, "batch", "tyr429") === 0) problems.push("Tyr never shed batch work");
  if (total(tyr, "batch", "completed") === 0) problems.push("no batch work completed through Tyr");
  return problems;
}

// Reads the page's own event stream and controls, the way the page does.
async function check() {
  // About fifteen seconds when everything works. A route that never changes
  // would otherwise leave this waiting for seconds that never come.
  setTimeout(() => {
    console.error(`\nFAIL  demo check: no result within 45 seconds\nLogs: ${logDir}`);
    stop(1);
  }, 45_000);
  const problems = [];
  const page = await fetch(PAGE);
  if (!page.ok || !(await page.text()).includes("<title>Tyr live demo</title>")) problems.push("the page was not served");
  const font = await fetch(`${PAGE}/fonts/ibm-plex-sans.woff2`);
  if (font.headers.get("content-type") !== "font/woff2" || (await font.arrayBuffer()).byteLength === 0) {
    problems.push("the page's font was not served; run npm ci");
  }
  if ((await control({ batch: -1 })).status !== 400) problems.push("an out-of-range caller count was accepted");
  if ((await control({ route: "tyr" }, { origin: "http://example.com" })).status !== 403) {
    problems.push("a request from another origin was accepted");
  }

  const seconds = { direct: [], tyr: [] };
  const callersSeen = { direct: new Set(), tyr: new Set() };
  let classesSeen = false;
  let switched = false;
  for await (const { event, data } of pageEvents()) {
    if (event === "tick") {
      for (const slot of data.slots ?? []) if (slot) callersSeen[data.route].add(slot.caller);
      if (data.tyr?.classes?.interactive && data.tyr.classes.batch) classesSeen = true;
    }
    if (event === "second") seconds[data.route].push(data);
    if (!switched && seconds.direct.length >= 5) {
      switched = true;
      await control({ route: "tyr" });
    }
    if (seconds.tyr.length >= 6) break;
  }

  // Drop the second the callers started in and the seconds on either side of
  // the route change, which mix the two routes.
  problems.push(...shortfalls(seconds.direct.slice(1, -1), seconds.tyr.slice(1)));
  for (const route of ["direct", "tyr"]) {
    if (!callersSeen[route].has("batch")) problems.push(`the provider's slots did not name their callers on the ${route} route`);
  }
  if (!classesSeen) problems.push("Tyr's admission classes were not reported");

  if (problems.length > 0) {
    console.error(`\nFAIL  demo check: ${problems.join("; ")}\nLogs: ${logDir}`);
    stop(1);
  } else {
    console.log("PASS  demo check: page and font served, controls validated, interactive traffic protected once routed through Tyr");
    stop(0);
  }
}

// ---------------------------------------------------------------- record

// The page demo/export.mjs writes has no stack behind it, so it replays what
// this page's event stream said during one run: the default callers for a
// stretch on each route, each stretch beginning at the switch that started
// it. A stretch is longer than the page's 90-second charts, so a visitor who
// stays on one route never sees the same second in them twice.
const RECORD_ROUTES = ["direct", "tyr"];
const RECORD_SECONDS = 96;
// Through Tyr before the first switch.
const RECORD_LEAD_SECONDS = 4;
// The seconds at the start of a stretch that the switch still shows in. The
// page leaves them out when it repeats a stretch.
const RECORD_SETTLE_SECONDS = 3;

// The file's layout, format 1. `segments` are in the order they were
// recorded, and each of a segment's `seconds` is [interactive, batch, ticks].
// A class is [completed, provider429, tyr429, failed, latenciesMs]. A tick is
// [slots interactive callers hold, slots batch callers hold, then Tyr's
// in-flight count for each of `tyr.classes` in order]. demo/export.mjs checks
// a file against this before it puts it in a page.
const RECORDING_FORMAT = 1;

// One second to a line, so a new recording can be read as a diff.
function formatRecording({ segments, ...head }) {
  const text = (value) => JSON.stringify(value);
  return [
    "{",
    ...Object.entries(head).map(([key, value]) => `  ${text(key)}: ${text(value)},`),
    '  "segments": [',
    segments
      .map(({ route, seconds }) =>
        [
          "    {",
          `      "route": ${text(route)},`,
          '      "seconds": [',
          seconds.map((second) => `        ${text(second)}`).join(",\n"),
          "      ]",
          "    }",
        ].join("\n"),
      )
      .join(",\n"),
    "  ]",
    "}",
    "",
  ].join("\n");
}

async function recordRun(file) {
  const expected = RECORD_LEAD_SECONDS + RECORD_ROUTES.length * RECORD_SECONDS;
  setTimeout(() => {
    console.error(`\nFAIL  demo recording: no result within ${expected + 30} seconds\nLogs: ${logDir}`);
    stop(1);
  }, (expected + 30) * 1000);
  console.log(`The recording takes about ${expected} seconds.`);

  const callers = { ...state.callers };
  const problems = new Set();
  const segments = [];
  let lead = 0;
  let ticks = [];
  // What Tyr reports that a recording holds once: its pool and each class's limits.
  let limits = null;

  const recordedTick = (tick) => {
    if (!tick.slots || !tick.tyr) {
      problems.add("the provider or Tyr stopped answering");
      return [];
    }
    const held = { interactive: 0, batch: 0 };
    for (const slot of tick.slots) {
      if (!slot) continue;
      if (CLASSES.includes(slot.caller)) held[slot.caller] += 1;
      else problems.add("something other than the demo's callers held a provider slot");
    }
    const classes = Object.entries(tick.tyr.classes);
    const reported = JSON.stringify({
      pool: tick.tyr.pool,
      maxConcurrent: tick.tyr.maxConcurrent,
      classes: classes.map(([name, cls]) => ({ name, kept: cls.kept, ceiling: cls.ceiling })),
    });
    limits ??= reported;
    if (reported !== limits) problems.add("Tyr's limits changed during the recording");
    return [held.interactive, held.batch, ...classes.map(([, cls]) => cls.inFlight)];
  };

  // Called as a second ends, so the second a switch falls in belongs almost
  // wholly to the new route.
  const begin = async () => {
    const route = RECORD_ROUTES[segments.length];
    console.log(`Recording ${RECORD_SECONDS} seconds ${route === "tyr" ? "through Tyr" : "straight to the provider"}.`);
    segments.push({ route, buckets: [], ticks: [] });
    ticks = [];
    if (!(await control({ route })).ok) problems.add("the route could not be changed");
  };

  for await (const { event, data } of pageEvents()) {
    // A spoiled run ends here, not three minutes on.
    if (problems.size > 0) break;
    if (event === "tick" && segments.length > 0) ticks.push(recordedTick(data));
    if (event !== "second") continue;
    if (segments.length === 0) {
      lead += 1;
      if (lead === RECORD_LEAD_SECONDS) await begin();
      continue;
    }
    const segment = segments.at(-1);
    if (data.route !== segment.route || CLASSES.some((cls) => data.callers[cls] !== callers[cls])) {
      problems.add("the route or the number of callers changed during the recording; close any open demo page");
    }
    segment.buckets.push(data);
    segment.ticks.push(ticks);
    ticks = [];
    if (segment.buckets.length < RECORD_SECONDS) continue;
    if (segments.length === RECORD_ROUTES.length) break;
    await begin();
  }

  const steady = Object.fromEntries(segments.map(({ route, buckets }) => [route, buckets.slice(RECORD_SETTLE_SECONDS)]));
  if (problems.size === 0) {
    for (const problem of shortfalls(steady.direct, steady.tyr)) problems.add(problem);
    const settling = segments.flatMap(({ buckets }) => buckets.slice(0, RECORD_SETTLE_SECONDS));
    if (CLASSES.some((cls) => total(settling, cls, "failed") > 0)) {
      problems.add(`a request failed while the route was changing: ${lastFailure?.detail}`);
    }
    const fewest = 1000 / TICK_MS / 2;
    if (segments.some((segment) => segment.ticks.some((second) => second.length < fewest))) {
      problems.add(`the stream fell behind: a second has fewer than ${fewest} readings of the provider's slots`);
    }
  }
  if (problems.size > 0) {
    console.error(`\nFAIL  demo recording: ${[...problems].join("; ")}\nNothing was written. Logs: ${logDir}`);
    stop(1);
    return;
  }

  const { provider, workload } = hello();
  const { TYR_VERSION } = await import("../dist/version.js");
  const recording = {
    format: RECORDING_FORMAT,
    tyrVersion: TYR_VERSION,
    provider,
    workload,
    callers,
    tickMs: TICK_MS,
    settleSeconds: RECORD_SETTLE_SECONDS,
    tyr: JSON.parse(limits),
    segments: segments.map((segment) => ({
      route: segment.route,
      seconds: segment.buckets.map((bucket, index) => [
        ...CLASSES.map((cls) => {
          const { completed, provider429, tyr429, failed, latenciesMs } = bucket[cls];
          return [completed, provider429, tyr429, failed, latenciesMs];
        }),
        segment.ticks[index],
      ]),
    })),
  };
  const text = formatRecording(recording);
  if (JSON.stringify(JSON.parse(text)) !== JSON.stringify(recording)) fail("the recording did not survive being written out");
  await writeFile(file, text);

  const share = (rows) => {
    const sent = attempts(rows, "interactive");
    const completed = total(rows, "interactive", "completed");
    return `${completed} of ${sent} (${Math.round((100 * completed) / sent)}%)`;
  };
  console.log(
    `\nWrote ${path.relative(process.cwd(), file)} (${(Buffer.byteLength(text) / 1000).toFixed(1)} kB): ${RECORD_SECONDS} seconds on each route.\n` +
      `Interactive requests completed after each route's first ${RECORD_SETTLE_SECONDS} seconds: ` +
      `${share(steady.direct)} straight to the provider, ${share(steady.tyr)} through Tyr.`,
  );
  stop(0);
}

// ---------------------------------------------------------------- main

try {
  console.log(`Tyr live demo (mock provider); logs in ${logDir}`);
  await startStack();
  await refreshTokens();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORTS.page, "127.0.0.1", resolve);
  });
  reconcileCallers();
  void pump();

  if (CHECK) {
    await check();
  } else if (RECORD_FILE) {
    await recordRun(RECORD_FILE);
  } else {
    console.log(`
The page is at ${PAGE}

  ${state.callers.interactive} interactive callers and ${state.callers.batch} batch callers are sending straight to a mock provider
  that serves ${PROVIDER_CAPACITY} requests at a time. Switch them to Tyr on the page.

Press Ctrl-C to stop.`);
    if (!flag("no-open")) openBrowser(PAGE);
  }
} catch (error) {
  if (!(error instanceof DemoFailure)) {
    console.error(`\ndemo: ${error instanceof Error ? error.stack : String(error)}\nLogs: ${logDir}`);
  }
  stop(1);
}
