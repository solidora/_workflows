// Runs on the repository's own Node, from the repository root, after the build.
//
// Builds the consumer project every floor cell runs in, outside the repository, as a user would
// install the packages: no workspace links, no tsconfig paths. It holds
// - node_modules: each published package from its packed tarball, plus the e2e package's other
//   dependencies;
// - mjs/, cjs/: the smoke scenarios compiled to each module format, importing packages by name;
// - ts/: the scenarios and every package's sources as TypeScript, which Bun and Deno run as is
//   (what a JSR user loads), with the tsconfig (Bun) and import map (Deno) mapping names to them;
// - plan.json: floors, scenarios and the file each package entry must resolve to, per code kind.
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const e2eDir = join(root, "packages", "test-e2e");
const scenarioDir = join(e2eDir, "src");
const floorTypesDir = join(e2eDir, "ts-floor");
const consumerDir = process.env.RUNTIME_FLOOR_CONSUMER ?? join(process.env.RUNNER_TEMP ?? tmpdir(), "runtime-floor");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function fail(message) {
  console.log(`::error title=runtime-floor prepare::${message}`);
  process.exit(1);
}

if (!existsSync(scenarioDir)) fail(`no ${relative(root, scenarioDir)} folder`);
const scenarios = readdirSync(scenarioDir).filter((name) => name.endsWith(".smoke.ts")).sort();
if (scenarios.length === 0) fail(`no *.smoke.ts scenario in ${relative(root, scenarioDir)}`);

const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")))
  .map((entry) => ({ dir: join("packages", entry.name), manifest: readJson(join(root, "packages", entry.name, "package.json")) }))
  .filter(({ manifest }) => manifest.private === false);
if (packages.length === 0) fail("no published package (private: false) under packages/");

// One floor per runtime, read from engines exactly as stated: ">=1.43" accepts any 1.43.x
// release, ">=20.4.0" only 20.4.0.
const floors = {};
for (const runtime of ["node", "bun", "deno"]) {
  const stated = new Set(packages.map(({ manifest }) => manifest.engines?.[runtime]));
  if (stated.size !== 1) fail(`published packages state different engines.${runtime}: ${[...stated].join(", ")}`);
  const match = /^>=\s*(\d+\.\d+(?:\.\d+)?)$/.exec([...stated][0] ?? "");
  if (!match) fail(`engines.${runtime} must read ">=x.y" or ">=x.y.z", got ${JSON.stringify([...stated][0])}`);
  floors[runtime] = match[1];
}

// Each entry: the dist file the mjs and cjs cells must load (package.json exports) and the
// source file the ts cells must load (deno.json exports, the JSR entry).
const entries = [];
for (const { dir, manifest } of packages) {
  const denoPath = join(root, dir, "deno.json");
  const denoExports = existsSync(denoPath) ? readJson(denoPath).exports ?? {} : {};
  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    if (subpath === "./package.json" || typeof target !== "object") continue;
    const specifier = subpath === "." ? manifest.name : `${manifest.name}/${subpath.slice(2)}`;
    const source = typeof denoExports === "string" ? (subpath === "." ? denoExports : undefined) : denoExports[subpath];
    entries.push({
      specifier,
      mjs: target.import && join("node_modules", manifest.name, target.import),
      cjs: target.require && join("node_modules", manifest.name, target.require),
      ts: source && join("ts", dir, source),
    });
  }
}

rmSync(consumerDir, { recursive: true, force: true });
mkdirSync(join(consumerDir, "tarballs"), { recursive: true });

// Install the packed packages (bun pm pack rewrites workspace: ranges, as the release does).
const dependencies = {};
for (const { dir, manifest } of packages) {
  const output = execFileSync("bun", ["pm", "pack", "--quiet", "--destination", join(consumerDir, "tarballs")], { cwd: join(root, dir), encoding: "utf8" });
  dependencies[manifest.name] = `file:./tarballs/${output.trim().split("\n").at(-1).split("/").at(-1)}`;
}
const e2eManifest = readJson(join(e2eDir, "package.json"));
for (const [name, range] of Object.entries({ ...e2eManifest.dependencies, ...e2eManifest.devDependencies })) {
  if (!String(range).startsWith("workspace:") && !(name in dependencies)) dependencies[name] = range;
}
writeFileSync(join(consumerDir, "package.json"), `${JSON.stringify({ private: true, type: "module", dependencies }, null, 2)}\n`);
execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: consumerDir, stdio: "inherit" });

// Compile only the scenario code: every package, ours and third-party, stays an import the
// runtime under test resolves itself. No tsconfig, whose paths would bundle our sources in.
for (const [kind, format] of [["mjs", "esm"], ["cjs", "cjs"]]) {
  await build({
    entryPoints: scenarios.map((name) => join(scenarioDir, name)),
    outdir: join(consumerDir, kind),
    outExtension: { ".js": `.${kind}` },
    bundle: true,
    packages: "external",
    tsconfigRaw: "{}",
    platform: "neutral",
    format,
    target: "es2022",
    logLevel: "warning",
  });
}

// TypeScript as is: scenarios, package sources, and the provider's floor type declarations.
const tsDir = join(consumerDir, "ts");
cpSync(scenarioDir, join(tsDir, "scenarios"), { recursive: true });
for (const { dir } of packages) cpSync(join(root, dir, "src"), join(tsDir, dir, "src"), { recursive: true });
const checkFiles = [];
if (existsSync(floorTypesDir)) {
  cpSync(floorTypesDir, join(tsDir, "ts-floor"), { recursive: true });
  // ts-floor/deno-*.ts: what a Deno user declares next to the packages (e.g. a global they
  // must provide), added to the type check.
  for (const name of readdirSync(floorTypesDir).filter((name) => /^deno-.*\.ts$/.test(name) && !name.endsWith(".d.ts")).sort()) {
    checkFiles.push(join("ts", "ts-floor", name));
  }
}
// The repository's own Deno compiler options (lib, strictness), as deno publish checks with them;
// only those: Deno at the floor may predate the rest of the config, such as workspaces.
const rootDeno = join(root, "deno.json");
const compilerOptions = existsSync(rootDeno) ? readJson(rootDeno).compilerOptions ?? {} : {};
writeFileSync(join(tsDir, "deno-check.json"), `${JSON.stringify({ compilerOptions }, null, 2)}\n`);
const sources = Object.fromEntries(entries.filter((entry) => entry.ts).map((entry) => [entry.specifier, join(consumerDir, entry.ts)]));
writeFileSync(join(consumerDir, "import-map.json"), `${JSON.stringify({ imports: sources }, null, 2)}\n`);
// Exact paths: older Bun does not match wildcard paths such as "@scope/name-*/subpath".
const paths = Object.fromEntries(Object.entries(sources).map(([specifier, file]) => [specifier, [file]]));
writeFileSync(join(tsDir, "tsconfig.json"), `${JSON.stringify({ compilerOptions: { paths } }, null, 2)}\n`);

const toolDir = dirname(fileURLToPath(import.meta.url));
for (const file of ["cell.mjs", "require.mjs"]) copyFileSync(join(toolDir, file), join(consumerDir, file));
const plan = { floors, scenarios: scenarios.map((name) => name.replace(/\.smoke\.ts$/, "")), entries, checkFiles };
writeFileSync(join(consumerDir, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);

console.log(`Consumer project: ${consumerDir}`);
console.log(`Floors: node ${floors.node}, bun ${floors.bun}, deno ${floors.deno}`);
console.log(`Scenarios: ${plan.scenarios.join(", ")}`);
console.log(`Entries: ${entries.length}; extra files for deno check: ${checkFiles.length ? checkFiles.join(", ") : "none"}`);
if (process.env.GITHUB_OUTPUT) {
  const setupVersion = (version) => (version.split(".").length === 2 ? `${version}.0` : version);
  writeFileSync(process.env.GITHUB_OUTPUT, [
    `consumer=${consumerDir}`,
    `node=${setupVersion(floors.node)}`,
    `bun=${setupVersion(floors.bun)}`,
    `deno=${setupVersion(floors.deno)}`,
    "",
  ].join("\n"), { flag: "a" });
}
