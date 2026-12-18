// Waits for the website run a release started (RUN_ID in WEBSITE) and writes a status table to
// the job summary. Every problem is a warning: this never fails the release.
//
// The run's `generate` job uploads website-status.json (from the site's scripts/api-docs.mjs):
//   { repo, path, packages: [{ name, version }], warnings: [{ check, message }] }

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OK = "✅";
const WARN = "⚠️";

/** The summary table: rows of [check, ok, details]. */
export function summary(rows, runUrl) {
  const escape = (text) => String(text).replaceAll("|", "\\|").replaceAll("\n", " ");
  return [
    "### Website status",
    "",
    runUrl ? `From the [website run](${runUrl}).` : "The website run could not be found.",
    "",
    "| Check | Status | Details |",
    "|---|---|---|",
    ...rows.map(([check, ok, details]) => `| ${escape(check)} | ${ok ? OK : WARN} | ${escape(details)} |`),
    "",
  ].join("\n");
}

/** Rows from the finished run, its jobs and its status file (undefined when missing). */
export function rows(run, jobs, status) {
  const result = [];
  if (run.status !== "completed") {
    result.push(["Website run", false, `Still ${run.status} when the wait ended`]);
    return result;
  }
  const named = (prefix) => jobs.filter((job) => job.name === prefix || job.name.startsWith(`${prefix} `));
  const generate = named("generate")[0];
  // deploy calls the site's deploy workflow: "deploy / build", "deploy / deploy". The first one
  // that didn't succeed speaks for all.
  const deployJobs = named("deploy");
  const deploy = deployJobs.find((job) => job.conclusion !== "success") ?? deployJobs[0];
  if (generate?.conclusion !== "success") {
    result.push(["API pages", false, `Generation ${generate?.conclusion ?? "did not run"}`]);
  } else if (!status) {
    result.push(["API pages", false, "Generated, but the run left no website-status file"]);
  } else {
    for (const pkg of status.packages) result.push(["API pages", true, `${pkg.name} ${pkg.version}`]);
    if (status.packages.length === 0) result.push(["API pages", false, "No package in the release"]);
    for (const warning of status.warnings) result.push([warning.check, false, warning.message]);
    if (!status.warnings.some((warning) => warning.check === "Guide")) result.push(["Guide", true, status.path]);
  }
  if (deploy?.conclusion === "success") result.push(["Deploy", true, "Deployed"]);
  else if (deploy?.conclusion === "skipped" && generate?.conclusion === "success") result.push(["Deploy", true, "Nothing to deploy"]);
  else result.push(["Deploy", false, `Deploy ${deploy?.conclusion ?? "did not run"}`]);
  return result;
}

async function api(path, options = {}) {
  const response = await fetch(`https://api.github.com/${path}`, {
    ...options,
    headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(`GET ${path}: ${response.status} ${body.message ?? response.statusText}`);
  }
  return response;
}

async function readStatus(website, runId) {
  const { artifacts } = await (await api(`repos/${website}/actions/runs/${runId}/artifacts?name=website-status`)).json();
  if (!artifacts?.length) return undefined;
  const zip = Buffer.from(await (await api(`repos/${website}/actions/artifacts/${artifacts[0].id}/zip`)).arrayBuffer());
  const dir = mkdtempSync(join(tmpdir(), "website-status-"));
  writeFileSync(join(dir, "status.zip"), zip);
  execFileSync("unzip", ["-q", "-o", join(dir, "status.zip"), "-d", dir]);
  return JSON.parse(readFileSync(join(dir, "website-status.json"), "utf8"));
}

async function main() {
  const { RUN_ID: runId, WEBSITE: website, TIMEOUT_MINUTES: timeout = "15" } = process.env;
  let run;
  let report;
  try {
    const deadline = Date.now() + Number(timeout) * 60_000;
    for (;;) {
      run = await (await api(`repos/${website}/actions/runs/${runId}`)).json();
      if (run.status === "completed" || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 15_000));
    }
    const { jobs } = await (await api(`repos/${website}/actions/runs/${runId}/jobs?per_page=100`)).json();
    const status = run.status === "completed" ? await readStatus(website, runId) : undefined;
    report = rows(run, jobs, status);
  } catch (error) {
    report = [["Website status", false, `Could not read the website run: ${error.message}`]];
  }
  for (const [check, ok, details] of report) {
    if (!ok) console.log(`::warning title=Website: ${check}::${String(details).replaceAll("\n", " ")}`);
  }
  const text = summary(report, run?.html_url);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
