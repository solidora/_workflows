// Runs INSIDE the runtime under test (Node, Bun or Deno at its floor version). Plain ES2022 that
// all three understand. prepare.mjs copies it next to the code it runs:
// - mjs / cjs cells: in the consumer project installed from the packed tarballs;
// - ts cells: in packages/test-e2e/.runtime-floor of the repository, running the sources.
// Preflight: the runtime is the floor version and every package entry resolves to the file this
// code kind must load. Then each scenario runs in its own process: exit 0 passes.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [runtime, kind] = process.argv.slice(2);
const cell = `${runtime}-${kind}`;
const plan = JSON.parse(readFileSync(join(here, "plan.json"), "utf8"));
// ts cells resolve and report paths relative to the repository root, the others to the consumer.
const e2eDir = dirname(here);
const fromRepo = kind === "ts" || kind === "check";
const base = fromRepo ? join(e2eDir, "..", "..") : here;

const version =
  typeof Deno !== "undefined" ? Deno.version.deno : typeof Bun !== "undefined" ? Bun.version : process.versions.node;
const result = { cell, runtime, kind, version, floor: plan.floors[runtime], preflight: [], loaded: [], scenarios: [] };
if (version !== result.floor && !version.startsWith(`${result.floor}.`)) {
  result.preflight.push(`running ${runtime} ${version}, expected ${result.floor}`);
}

const toPath = (resolved) => (String(resolved).startsWith("file:") ? fileURLToPath(resolved) : String(resolved));
const requireHere = createRequire(join(here, "package.json"));
for (const entry of plan.entries) {
  const expected = entry[kind === "check" ? "ts" : kind];
  if (!expected) continue;
  try {
    let resolved;
    if (kind === "cjs") resolved = requireHere.resolve(entry.specifier);
    else if (kind === "ts" && runtime === "bun") resolved = Bun.resolveSync(entry.specifier, join(here, "ts"));
    else resolved = toPath(await import.meta.resolve(entry.specifier));
    const actual = relative(base, realpathSync(resolved));
    const wanted = relative(base, realpathSync(join(base, expected)));
    result.loaded.push({ specifier: entry.specifier, file: actual });
    if (actual !== wanted) result.preflight.push(`${entry.specifier} resolved to ${actual}, expected ${wanted}`);
  } catch (error) {
    result.preflight.push(`${entry.specifier} did not resolve: ${error.message}`);
  }
}

const denoRun = ["run", "-A", "--unstable-byonm"];
const command = (scenario) => {
  if (kind === "ts") {
    const source = join(here, "ts", `${scenario}.smoke.ts`);
    return runtime === "bun" ? [source] : [...denoRun, `--import-map=${join(here, "import-map.json")}`, source];
  }
  const compiled = join(here, kind, `${scenario}.smoke.${kind}`);
  if (runtime === "deno") return kind === "cjs" ? [...denoRun, join(here, "require.mjs"), compiled] : [...denoRun, compiled];
  return [compiled];
};

if (result.preflight.length === 0 && kind === "check") {
  // What a JSR consumer's type check sees: every entry's source, with Deno's own TypeScript.
  const files = plan.entries.filter((entry) => entry.ts).map((entry) => join(base, entry.ts));
  const started = Date.now();
  const run = spawnSync(process.execPath, ["check", "--unstable-byonm", `--import-map=${join(here, "import-map.json")}`, ...files], { cwd: here, encoding: "utf8" });
  const output = `${run.stderr ?? ""}${run.stdout ?? ""}`.trim();
  const passed = run.status === 0;
  result.scenarios.push({ scenario: "deno check", passed, ms: Date.now() - started, error: passed ? undefined : firstError(output), output: passed ? undefined : output });
} else if (result.preflight.length === 0) {
  for (const scenario of plan.scenarios) {
    const started = Date.now();
    const run = spawnSync(process.execPath, command(scenario), { cwd: here, encoding: "utf8", timeout: 120_000 });
    const output = `${run.stderr ?? ""}${run.error ? String(run.error) : ""}`.trim();
    const passed = run.status === 0;
    result.scenarios.push({ scenario, passed, ms: Date.now() - started, error: passed ? undefined : firstError(output) || `exit ${run.status}`, output: passed ? undefined : output });
  }
}

function firstError(output) {
  const lines = output.replace(/\u001b\[[0-9;]*m/g, "").split("\n");
  const cause = lines.findIndex((line) => /^Caused by:|\[cause\]:/.test(line.trim()));
  const at = cause !== -1 ? cause : lines.findIndex((line) => /(\w*Error\b|^error:|TS\d+)/.test(line));
  return (at === -1 ? lines.filter(Boolean).at(-1) ?? "" : lines.slice(at, at + 2).join(" ")).trim();
}

for (const message of result.preflight) console.log(`::error title=runtime-floor ${cell} preflight::${message}`);
for (const s of result.scenarios.filter((s) => !s.passed)) console.log(`::error title=runtime-floor ${cell} ${s.scenario}::${s.error}`);
console.log(`${cell}: ${runtime} ${version}, ${result.loaded.length} entries checked, ` +
  `${result.scenarios.filter((s) => s.passed).length}/${result.scenarios.length} passed`);
for (const { specifier, file } of result.loaded) console.log(`  ${specifier} -> ${file}`);

mkdirSync(join(here, "results"), { recursive: true });
writeFileSync(join(here, "results", `${cell}.json`), JSON.stringify(result, null, 2));
process.exitCode = result.preflight.length > 0 || result.scenarios.some((s) => !s.passed) ? 1 : 0;
