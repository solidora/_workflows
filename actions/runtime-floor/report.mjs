// Runs on any Node once every cell is done, whatever their outcome:
//   node report.mjs <results dir> <expected cells, comma-separated>
// Writes one summary table (runtime, version, code, status, details) to the job summary, lists
// each distinct failure once with the cells it occurred in, and fails when any cell failed or
// left no result (it crashed or never ran).
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [resultsDir, expectedList = ""] = process.argv.slice(2);
const expected = expectedList.split(",").filter(Boolean);
const results = new Map(
  (existsSync(resultsDir) ? readdirSync(resultsDir, { recursive: true }) : [])
    .filter((file) => String(file).endsWith(".json"))
    .map((file) => JSON.parse(readFileSync(join(resultsDir, String(file)), "utf8")))
    .map((result) => [result.cell, result]),
);

const codes = { mjs: "ESM (dist)", cjs: "CommonJS (dist)", ts: "TypeScript (sources)", check: "deno check (sources)" };
const escape = (text) => String(text).replaceAll("|", "\\|").replaceAll("\n", " ");
const rows = [];
const failures = new Map();
const fail = (message, cell) => {
  if (!failures.has(message)) failures.set(message, []);
  failures.get(message).push(cell);
};

for (const cell of [...new Set([...expected, ...results.keys()])].sort()) {
  const result = results.get(cell);
  const [runtime, kind] = cell.split("-");
  if (!result) {
    rows.push([runtime, "?", codes[kind] ?? kind, "❌ no result", "the job failed before the cell ran, see its log"]);
    fail("no result: the job failed before the cell ran", cell);
    continue;
  }
  const failed = result.scenarios.filter((s) => !s.passed);
  const passed = result.scenarios.length - failed.length;
  let status = "✅ passed";
  let details = `${passed}/${result.scenarios.length}`;
  if (result.preflight.length > 0) {
    status = "❌ preflight";
    details = `${result.preflight.length} preflight error(s)`;
    // One line per distinct problem: "<entry> did not resolve: <reason>" for 24 entries is one.
    const problems = new Map();
    for (const message of result.preflight) {
      const [, specifier, problem] = /^(@?[^\s]+) (resolved to .*|did not resolve: .*)$/.exec(message) ?? [, undefined, message];
      const key = specifier ? problem.replace(/^resolved to .*/, "resolved to another file than expected") : problem;
      if (!problems.has(key)) problems.set(key, []);
      if (specifier) problems.get(key).push(specifier);
    }
    for (const [problem, specifiers] of problems) {
      const which = specifiers.length === 0 ? "" : specifiers.length > 3 ? ` (${specifiers.length} entries, e.g. ${specifiers[0]})` : ` (${specifiers.join(", ")})`;
      fail(`preflight: ${problem}${which}`, cell);
    }
  } else if (failed.length > 0 || result.scenarios.length === 0) {
    status = "❌ failed";
    details = `${passed}/${result.scenarios.length}; failed: ${failed.map((s) => s.scenario).join(", ") || "nothing ran"}`;
    for (const s of failed) fail(`${s.scenario}: ${s.error}`, cell);
  }
  rows.push([runtime, result.version, codes[kind] ?? kind, status, details]);
}

const lines = [
  "## Runtime floors",
  "",
  "| Runtime | Version | Code | Status | Details |",
  "|---|---|---|---|---|",
  ...rows.map((row) => `| ${row.map(escape).join(" | ")} |`),
];
if (failures.size > 0) {
  lines.push("", "### Failures", "");
  for (const [message, cells] of failures) lines.push(`- **${cells.join(", ")}**: ${escape(message)}`);
}
const summary = `${lines.join("\n")}\n`;
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
for (const [message, cells] of failures) console.log(`::error title=runtime-floor ${cells.join(", ")}::${message}`);
process.exitCode = failures.size > 0 ? 1 : 0;
