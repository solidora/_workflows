// Runs from the caller's repository root. Compares the TypeScript version of its bun.lock with the
// one every other public solidora/*-ts repository locks, and writes a table to the job summary.
// Only the caller's own lag is annotated, as a warning: lagging for a few days is expected, since
// Dependabot opens each repository's bump on its own schedule.

import { appendFileSync, readFileSync } from "node:fs";

const OK = "✅";
const WARN = "⚠️";

/** The TypeScript version a bun.lock resolves for the workspace root, undefined when it has none. */
export function lockedVersion(lockfile) {
  return /^\s*"typescript": \["typescript@([^"]+)"/m.exec(lockfile)?.[1];
}

/** Orders two versions: numbers first, then a prerelease below its release. */
export function compareVersions(a, b) {
  const parse = (version) => {
    const [numbers, ...prerelease] = version.split("-");
    return { numbers: numbers.split(".").map(Number), prerelease: prerelease.join("-") };
  };
  const [left, right] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) {
    if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] - right.numbers[i];
  }
  if (!left.prerelease || !right.prerelease) return Number(!left.prerelease) - Number(!right.prerelease);
  return left.prerelease.localeCompare(right.prerelease, "en", { numeric: true });
}

/** The repositories with the caller at its checked-out version rather than its default branch's. */
export function withCaller(repositories, name, version) {
  return [...repositories.filter((repository) => repository.name !== name), { name, version }].sort((a, b) => a.name.localeCompare(b.name));
}

/** Rows of [repository, ok, version, details] from [{ name, version, error }], and the highest version. */
export function compare(repositories) {
  const highest = repositories.map(({ version }) => version).filter(Boolean).sort(compareVersions).at(-1);
  const rows = repositories.map(({ name, version, error }) => {
    if (!version) return [name, false, "unknown", error ?? "No TypeScript in its bun.lock"];
    if (version !== highest) return [name, false, version, `Behind ${highest}`];
    return [name, true, version, "Up to date with the others"];
  });
  return { highest, rows };
}

export function summary({ highest, rows }) {
  const escape = (text) => String(text).replaceAll("|", "\\|").replaceAll("\n", " ");
  return [
    "### TypeScript versions",
    "",
    highest ? `Highest version in use: **${highest}**.` : "No version could be read.",
    "",
    "| Repository | Version | Status | Details |",
    "|---|---|---|---|",
    ...rows.map(([name, ok, version, details]) => `| ${escape(name)} | ${escape(version)} | ${ok ? OK : WARN} | ${escape(details)} |`),
    "",
  ].join("\n");
}

async function get(path, accept = "application/vnd.github+json") {
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept, "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GET ${path}: ${response.status} ${response.statusText}`);
  return response;
}

/** Every public, active *-ts repository; internal ones start with "_". */
async function typescriptRepositories() {
  const names = [];
  for (let page = 1; ; page++) {
    const batch = await (await get(`orgs/solidora/repos?type=public&per_page=100&page=${page}`)).json();
    names.push(...batch.filter(({ name, archived }) => !archived && /^[^_].*-ts$/.test(name)).map(({ name }) => name));
    if (batch.length < 100) return names.sort();
  }
}

async function readRepository(name) {
  try {
    const lockfile = await (await get(`repos/solidora/${name}/contents/bun.lock`, "application/vnd.github.raw+json")).text();
    return { name, version: lockedVersion(lockfile) };
  } catch (error) {
    return { name, error: error.message };
  }
}

async function main() {
  const escape = (text) => String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  const warn = (message) => console.log(`::warning title=TypeScript versions::${escape(message)}`);
  let names;
  try {
    names = await typescriptRepositories();
  } catch (error) {
    warn(`Could not list the repositories: ${error.message}`);
    return;
  }
  const caller = process.env.GITHUB_REPOSITORY.split("/")[1];
  const others = await Promise.all(names.filter((name) => name !== caller).map(readRepository));
  const report = compare(withCaller(others, caller, lockedVersion(readFileSync("bun.lock", "utf8"))));
  const [, ok, version, details] = report.rows.find(([name]) => name === caller);
  if (!ok) warn(`TypeScript ${version}: ${details}. See the job summary.`);
  const text = summary(report);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
