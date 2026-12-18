// Runs INSIDE the runtime under test (Node, Bun or Deno at its floor version), from the consumer
// project prepare.mjs built: plain ES2022 that all three understand.
//   <runtime> cell.mjs <runtime> <kind>     kind: mjs | cjs | ts | check (deno only)
// The workerd cell runs on any Node instead, with WORKERD set to the workerd binary:
//   node cell.mjs workerd mjs
// It runs each bundled scenario under `workerd test` at the oldest and the newest compatibility
// date (plan floors.workerd and the binary's own date).
// Preflight first: the runtime is the floor version, and every package entry resolves to the
// file this code kind must load (dist for mjs/cjs, sources for ts and check). Then each scenario
// runs in its own process, passing on exit 0; the check kind type-checks every entry instead.
// Writes results/<runtime>-<kind>.json for the report job.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [runtime, kind] = process.argv.slice(2);
const cell = `${runtime}-${kind}`;
const plan = JSON.parse(readFileSync(join(here, "plan.json"), "utf8"));
const workerd = runtime === "workerd" ? process.env.WORKERD : undefined;
// "workerd 2026-12-16": the binary names the newest compatibility date it supports.
const workerdDate = workerd && /\d{4}-\d{2}-\d{2}/.exec(spawnSync(workerd, ["--version"], { encoding: "utf8" }).stdout ?? "")?.[0];
const version = workerd
  ? workerdDate ?? "unknown"
  : typeof Deno !== "undefined" ? Deno.version.deno : typeof Bun !== "undefined" ? Bun.version : process.versions.node;
const result = { cell, runtime, kind, version, floor: plan.floors[runtime], preflight: [], loaded: [], scenarios: [] };

if (runtime === "workerd") {
  // Cloudflare always runs its latest runtime: no old binary to check, only that it runs.
  if (!workerd) result.preflight.push("WORKERD does not name the workerd binary");
  else if (!workerdDate) result.preflight.push(`${workerd} --version printed no compatibility date`);
  if (kind !== "mjs") result.preflight.push(`workerd runs the mjs kind only, got ${kind}`);
} else if (version !== result.floor && !version.startsWith(`${result.floor}.`)) {
  result.preflight.push(`running ${runtime} ${version}, expected the floor ${result.floor}`);
}

const fileKind = kind === "check" ? "ts" : kind;
const requireHere = createRequire(join(here, "package.json"));
const toPath = (resolved) => (String(resolved).startsWith("file:") ? fileURLToPath(resolved) : String(resolved));
async function resolveEntry(specifier) {
  // Resolved at bundle time by prepare, under the conditions wrangler uses.
  if (runtime === "workerd") {
    const file = plan.entries.find((entry) => entry.specifier === specifier)?.workerd;
    if (!file) throw new Error("not resolved by the Worker bundle build");
    return join(here, file);
  }
  if (kind === "cjs") return requireHere.resolve(specifier);
  if (kind === "ts" && runtime === "bun") return Bun.resolveSync(specifier, join(here, "ts", "scenarios"));
  // Deno applies the import map passed to this process. Older Bun returns a promise.
  return toPath(await import.meta.resolve(specifier));
}
for (const entry of plan.entries) {
  const expected = entry[fileKind];
  if (!expected) continue;
  try {
    const actual = relative(here, realpathSync(await resolveEntry(entry.specifier)));
    result.loaded.push({ specifier: entry.specifier, file: actual });
    if (actual !== expected) result.preflight.push(`${entry.specifier} resolved to ${actual}, expected ${expected}`);
  } catch (error) {
    result.preflight.push(`${entry.specifier} did not resolve: ${error.message}`);
  }
}

const importMap = `--import-map=${join(here, "import-map.json")}`;
const denoRun = ["run", "-A", "--unstable-byonm"];
function command(scenario) {
  if (kind === "ts") {
    const source = join(here, "ts", "scenarios", `${scenario}.smoke.ts`);
    return runtime === "bun" ? [source] : [...denoRun, importMap, source];
  }
  const compiled = join(here, kind, `${scenario}.smoke.${kind}`);
  if (runtime !== "deno") return [compiled];
  // Deno runs no CommonJS entry point: require.mjs loads the compiled scenario through require.
  return kind === "cjs" ? [...denoRun, join(here, "require.mjs"), compiled] : [...denoRun, compiled];
}

function firstError(output) {
  const lines = output.replace(/\u001b\[[0-9;]*m/g, "").split("\n");
  const cause = lines.findIndex((line) => /^Caused by:|\[cause\]:/.test(line.trim()));
  const at = cause !== -1 ? cause : lines.findIndex((line) => /\w*Error\b|^error:|TS\d+/.test(line));
  return (at === -1 ? lines.filter(Boolean).at(-1) ?? "" : lines.slice(at, at + 2).join(" ")).trim();
}

function run(name, args, executable = process.execPath) {
  const started = Date.now();
  const child = spawnSync(executable, args, { cwd: here, encoding: "utf8", timeout: 120_000 });
  const output = `${child.stderr ?? ""}${child.stdout ?? ""}${child.error ? `\n${child.error}` : ""}`.trim();
  const passed = child.status === 0;
  result.scenarios.push({
    scenario: name,
    passed,
    ms: Date.now() - started,
    ...(passed ? {} : { error: firstError(output) || `exit ${child.status}`, output }),
  });
}

if (result.preflight.length === 0) {
  if (kind === "check") {
    // What deno publish checks, with the floor's TypeScript: every entry's sources, plus the
    // declarations a Deno user is documented to provide (ts-floor/deno-*.ts).
    const files = [...plan.entries.filter((entry) => entry.ts).map((entry) => entry.ts), ...plan.checkFiles];
    run("deno check", ["check", "--unstable-byonm", `--config=${join(here, "ts", "deno-check.json")}`, importMap, ...files]);
  } else if (runtime === "workerd") {
    // One Worker per scenario and date, with no compatibility flag (no nodejs_compat).
    for (const scenario of plan.scenarios) {
      for (const date of [...new Set([result.floor, workerdDate])]) {
        const dir = join(here, "workerd", `${scenario}-${date}`);
        mkdirSync(dir, { recursive: true });
        const config = { main: `../${scenario}.mjs`, compatibility_date: date, no_bundle: true };
        writeFileSync(join(dir, "wrangler.json"), `${JSON.stringify(config, null, 2)}\n`);
        run(`${scenario} @ ${date}`, ["test", join(dir, "wrangler.json")], workerd);
      }
    }
  } else {
    for (const scenario of plan.scenarios) run(scenario, command(scenario));
  }
}

const passed = result.scenarios.filter((s) => s.passed).length;
for (const message of result.preflight) console.log(`::error title=runtime-floor ${cell} preflight::${message}`);
for (const s of result.scenarios.filter((s) => !s.passed)) {
  console.log(`::error title=runtime-floor ${cell} ${s.scenario}::${s.error}`);
  console.log(`::group::${s.scenario} output`);
  console.log(s.output);
  console.log("::endgroup::");
}
console.log(`${cell}: ${runtime} ${version}, ${result.loaded.length} entries resolved, ${passed}/${result.scenarios.length} passed`);
console.log("::group::Resolved entries");
for (const { specifier, file } of result.loaded) console.log(`${specifier} -> ${file}`);
console.log("::endgroup::");

mkdirSync(join(here, "results"), { recursive: true });
writeFileSync(join(here, "results", `${cell}.json`), `${JSON.stringify(result, null, 2)}\n`);
process.exitCode = result.preflight.length > 0 || passed !== result.scenarios.length ? 1 : 0;
