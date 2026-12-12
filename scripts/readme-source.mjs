// The README is shown in two places: on GitHub, and on npm from the published
// tarball. Its links to picsha.ai say which of the two the reader came from.
// The repository copy says utm_source=github. npm runs this with "npm" before
// packing (prepack) and with "github" afterwards (postpack), so the published
// copy says npm and the working copy ends up as it started.
import { readFileSync, writeFileSync } from "node:fs";

const SOURCES = ["github", "npm"];
const to = process.argv[2];

if (!SOURCES.includes(to)) {
  console.error(`usage: node scripts/readme-source.mjs <${SOURCES.join("|")}>`);
  process.exit(1);
}

const from = SOURCES.find((source) => source !== to);
const readme = new URL("../README.md", import.meta.url);
const before = readFileSync(readme, "utf8");
const after = before.replaceAll(`utm_source=${from}&`, `utm_source=${to}&`);

if (after !== before) writeFileSync(readme, after);
