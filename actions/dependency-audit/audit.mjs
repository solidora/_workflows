// Audits the dependency tree of a commit against a base with `bun audit`, which reads
// bun.lock (GitHub's dependency graph does not). Fails only on advisories the commit
// introduces; the ones already on the base are reported, never blocking.
//
// Usage: node audit.mjs <head dir> <base dir>. Writes a table to GITHUB_STEP_SUMMARY and
// annotations to stdout.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SEVERITIES = ["critical", "high", "moderate", "low"];

/** `bun audit` and `bun audit --json` in `dir`: { advisories: { package: [advisory] }, text }. */
export function runAudit(dir) {
  const run = (args) => spawnSync("bun", ["audit", ...args], { cwd: dir, encoding: "utf8" });
  const json = run(["--json"]);
  // 0: nothing found, 1: advisories found; anything else (or no JSON) is a failure to audit.
  if (json.status !== 0 && json.status !== 1) {
    throw new Error(`bun audit failed in ${dir} (exit ${json.status}): ${json.stderr || json.stdout}`);
  }
  let advisories;
  try {
    advisories = JSON.parse(json.stdout || "{}");
  } catch {
    throw new Error(`bun audit --json printed no JSON in ${dir}: ${json.stdout}`);
  }
  return { advisories, text: run([]).stdout };
}

/**
 * The installed versions and dependency paths per package, from bun audit's text report:
 * a "name@1.0.0, 2.0.0" line, then indented "a > b > name" lines. Best effort: the JSON report
 * has neither, and a package missing here only loses those two columns.
 */
export function parseDetails(text) {
  const details = new Map();
  let current;
  for (const line of text.split("\n")) {
    const header = /^(\S+?)@(\S.*)$/.exec(line);
    if (header && !line.startsWith(" ")) {
      current = { versions: header[2].split(", "), paths: [] };
      details.set(header[1], current);
    } else if (current && /^ {2}\S/.test(line) && line.includes(" > ")) {
      current.paths.push(line.trim());
    } else if (line.trim() === "") {
      current = undefined;
    }
  }
  return details;
}

/** One row per (package, advisory), marked new when the base does not have it. */
export function classify(head, base) {
  const key = (name, advisory) => `${name} ${advisory.url}`;
  const existing = new Set(
    Object.entries(base.advisories).flatMap(([name, list]) => list.map((advisory) => key(name, advisory))),
  );
  const details = parseDetails(head.text);
  const rows = Object.entries(head.advisories).flatMap(([name, list]) =>
    list.map((advisory) => ({
      status: existing.has(key(name, advisory)) ? "existing" : "new",
      severity: advisory.severity,
      name,
      versions: details.get(name)?.versions ?? [],
      paths: details.get(name)?.paths ?? [],
      title: advisory.title,
      url: advisory.url,
    })),
  );
  const severity = (row) => (SEVERITIES.includes(row.severity) ? SEVERITIES.indexOf(row.severity) : SEVERITIES.length);
  const rank = (row) => [row.status === "new" ? 0 : 1, severity(row), row.name];
  return rows.sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2].localeCompare(y[2]);
  });
}

const cell = (text) => String(text).replaceAll("|", "\\|").replaceAll("\n", " ");
const advisoryId = (url) => url.split("/").pop();

/** The job summary: a sentence, then the table. `base` names the base commit, if given. */
export function summary(rows, base = "") {
  const onBase = base ? `on the base (${base})` : "on the base";
  const added = rows.filter((row) => row.status === "new").length;
  if (rows.length === 0) return "### Dependency audit\n\nNo known advisories in the dependency tree.\n";
  const lead =
    added > 0
      ? `This change introduces ${added} ${added === 1 ? "advisory" : "advisories"}; ${rows.length - added} already ${onBase}.`
      : `This change introduces no advisory; ${rows.length} already ${onBase} (report only).`;
  const lines = [
    "### Dependency audit",
    "",
    lead,
    "",
    "| Status | Severity | Package | Advisory | Introduced via |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map((row) =>
      [
        row.status,
        row.severity,
        `${row.name} ${row.versions.join(", ")}`.trim(),
        `[${advisoryId(row.url)}](${row.url}) ${row.title}`,
        row.paths.length > 0 ? row.paths.map(cell).join("<br>") : "-",
      ]
        .map(cell)
        .join(" | ")
        .replace(/^/, "| ")
        .replace(/$/, " |"),
    ),
  ];
  return `${lines.join("\n")}\n`;
}

/** Annotations: an error per new advisory, one warning for all the existing ones. */
export function annotations(rows) {
  const escape = (text) => String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  // A property value (the title) also ends at a comma or a colon unless they are escaped.
  const property = (text) => escape(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
  const result = rows
    .filter((row) => row.status === "new")
    .map((row) => `::error title=${property(`New ${row.severity} advisory in ${row.name}`)}::${escape(`${row.title} (${row.url})`)}`);
  const existing = rows.filter((row) => row.status === "existing");
  if (existing.length > 0) {
    const list = existing.map((row) => `${row.name} (${row.severity})`).join(", ");
    result.push(
      `::warning title=${property(`${existing.length} existing ${existing.length === 1 ? "advisory" : "advisories"}, report only`)}::${escape(`${list}. See the job summary.`)}`,
    );
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [headDir, baseDir] = process.argv.slice(2);
  // A base without bun.lock (the pull request adds it) has nothing to compare against.
  const base = existsSync(join(baseDir, "bun.lock")) ? runAudit(baseDir) : { advisories: {}, text: "" };
  const rows = classify(runAudit(headDir), base);
  for (const line of annotations(rows)) console.log(line);
  const report = summary(rows, process.env.BASE_SHA?.slice(0, 7));
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  process.exitCode = rows.some((row) => row.status === "new") ? 1 : 0;
}
