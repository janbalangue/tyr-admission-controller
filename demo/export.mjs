// Writes the live demo's page as static files that need no server.
//
//   node demo/export.mjs <directory>
//
// <directory>/index.html is demo/live.html with demo/recording.json inside it.
// The page replays that recording instead of asking a runner. <directory>/fonts
// holds the page's font and the font's license. `npm run docs` writes all of
// it into the documentation site, so GitHub Pages serves it at /demo/ beside
// the guides. `npm run demo:record` makes a new recording.
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The package demo/live.mjs serves the font from.
const FONT = path.join(ROOT, "node_modules", "@fontsource-variable", "ibm-plex-sans");
const CLASSES = ["interactive", "batch"];
const ROUTES = ["direct", "tyr"];

function fail(message) {
  console.error(`demo export: ${message}`);
  process.exit(1);
}

async function read(file, missing) {
  try {
    return await readFile(path.join(ROOT, file), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return fail(`${file} is missing; ${missing}`);
  }
}

// The page draws what it is given, so a recording it could not play stops
// here. demo/live.mjs describes the layout where it writes one.
function problemWith(recording) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  if (recording?.format !== 1) return "its format is not 1";
  const { provider, workload, callers, tyr, segments } = recording;
  if (typeof recording.tyrVersion !== "string") return "tyrVersion is missing";
  if (!count(provider?.capacity) || provider.capacity === 0) return "provider.capacity is not a number of slots";
  if (!count(workload?.thinkMs) || !count(workload.backoffMs)) return "workload is incomplete";
  if (!CLASSES.every((cls) => count(callers?.[cls]) && count(workload.maxCallers?.[cls]))) {
    return "callers or workload.maxCallers is incomplete";
  }
  if (!(recording.tickMs > 0)) return "tickMs is not a length of time";
  if (
    !Array.isArray(tyr?.classes) ||
    tyr.classes.length === 0 ||
    !tyr.classes.every((cls) => typeof cls?.name === "string" && count(cls.kept) && count(cls.ceiling))
  ) {
    return "tyr.classes is incomplete";
  }
  if (
    !Array.isArray(segments) ||
    segments.length !== ROUTES.length ||
    !ROUTES.every((route) => segments.some((segment) => segment?.route === route))
  ) {
    return "segments is not one stretch on each route";
  }
  const length = segments[0].seconds?.length;
  for (const { route, seconds } of segments) {
    if (!Array.isArray(seconds) || seconds.length === 0 || seconds.length !== length) {
      return "the two stretches are not the same number of seconds";
    }
    for (const [index, second] of seconds.entries()) {
      const where = `second ${index + 1} of the ${route} stretch`;
      if (!Array.isArray(second) || second.length !== CLASSES.length + 1) return `${where} is not [interactive, batch, ticks]`;
      const ticks = second.at(-1);
      for (const counts of second.slice(0, -1)) {
        if (
          !Array.isArray(counts) ||
          counts.length !== 5 ||
          !counts.slice(0, 4).every(count) ||
          !Array.isArray(counts[4]) ||
          !counts[4].every(count)
        ) {
          return `${where} has a class that is not [completed, provider429, tyr429, failed, latenciesMs]`;
        }
      }
      if (!Array.isArray(ticks) || ticks.length === 0) return `${where} has no ticks`;
      for (const tick of ticks) {
        if (
          !Array.isArray(tick) ||
          tick.length !== CLASSES.length + tyr.classes.length ||
          !tick.every(count) ||
          tick[0] + tick[1] > provider.capacity
        ) {
          return `${where} has a tick the page could not draw`;
        }
      }
    }
  }
  if (!count(recording.settleSeconds) || recording.settleSeconds >= length) return "settleSeconds is not inside a stretch";
  return null;
}

// Fails unless `anchor` is in the page exactly once, so a change to
// demo/live.html cannot quietly leave a piece out of the exported page.
function swap(page, anchor, replacement) {
  const at = page.indexOf(anchor);
  if (at === -1 || page.indexOf(anchor, at + 1) !== -1) {
    fail(`demo/live.html must contain ${anchor} exactly once`);
  }
  return page.slice(0, at) + replacement + page.slice(at + anchor.length);
}

const [directory, ...extra] = process.argv.slice(2);
if (!directory || directory.startsWith("-") || extra.length > 0) fail("usage: node demo/export.mjs <directory>");

const recorded = await read("demo/recording.json", "make one with npm run demo:record");
let recording;
try {
  recording = JSON.parse(recorded);
} catch (error) {
  fail(`demo/recording.json is not valid JSON: ${error.message}`);
}
const problem = problemWith(recording);
if (problem) fail(`demo/recording.json cannot be played: ${problem}; record it again with npm run demo:record`);

// Where the page sends a visitor who wants more than a recording.
const { repository } = JSON.parse(await read("package.json", "run this from a checkout of Tyr"));
const { hostedBaseUrl } = JSON.parse(await read("typedoc.json", "run this from a checkout of Tyr"));
const links = {
  documentation: hostedBaseUrl,
  repository: repository.url.replace(/^git\+/, "").replace(/\.git$/, ""),
};

// A static host sends no headers of the page's choosing, so the policy the
// runner sends as a header is written into the page here. It has no
// connect-src: this page asks for nothing but its font.
const POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src 'self'; img-src data:";
const DESCRIPTION =
  "A recorded run of Tyr's live demo: interactive and batch callers sharing a mock provider that serves " +
  `${recording.provider.capacity} requests at a time, sent straight to it and then through Tyr.`;
// "<" is escaped so nothing in the data can end the element it sits in.
const data = JSON.stringify({ recording, links }).replaceAll("<", "\\u003c");

let page = await read("demo/live.html", "run this from a checkout of Tyr");
page = swap(
  page,
  '<meta charset="utf-8">',
  `<meta charset="utf-8">\n<meta http-equiv="content-security-policy" content="${POLICY}">`,
);
page = swap(
  page,
  "<title>Tyr live demo</title>",
  `<title>Tyr demo: a recorded run</title>\n<meta name="description" content="${DESCRIPTION}">`,
);
page = swap(page, "<body>", '<body class="recorded">');
page = swap(page, "<script>", `<script type="application/json" id="recording">${data}</script>\n<script>`);

const out = path.resolve(directory);
await mkdir(path.join(out, "fonts"), { recursive: true });
await writeFile(path.join(out, "index.html"), page);
try {
  await copyFile(path.join(FONT, "files", "ibm-plex-sans-latin-wght-normal.woff2"), path.join(out, "fonts", "ibm-plex-sans.woff2"));
  // The font's license asks that a copy travel with the font.
  await copyFile(path.join(FONT, "LICENSE"), path.join(out, "fonts", "LICENSE.txt"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  fail("the page's font is not installed; run npm ci");
}

console.log(
  `Exported the recorded demo to ${path.relative(process.cwd(), out) || "."}: ` +
    `index.html (${(Buffer.byteLength(page) / 1000).toFixed(1)} kB) and its font, from a recording made with Tyr ${recording.tyrVersion}.`,
);
