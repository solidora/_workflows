// Runs on the repository's own Node, from the repository root, after the build.
// Compiles every e2e smoke scenario into the code kinds the floor cells run, and writes the
// plan the cells and the report share: floors, scenarios, and each package entry's files.
import { copyFileSync, existsSync, rmSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { build } from "esbuild";

const root = process.cwd();
const e2eDir = join(root, "packages", "test-e2e");
const srcDir = join(e2eDir, "src");
const outDir = join(e2eDir, ".runtime-floor");
// The mjs and cjs cells run in a consumer project outside the repository, installed from the
// packed tarballs: no workspace links and no tsconfig paths, as a real user would load them.
const consumerDir = process.env.RUNTIME_FLOOR_CONSUMER ?? join(process.env.RUNNER_TEMP ?? tmpdir(), "runtime-floor-consumer");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

const fail = (message) => {
  console.log(`::error::runtime-floor: ${message}`);
  process.exit(1);
};

const scenarios = readdirSync(srcDir).filter((name) => name.endsWith(".smoke.ts")).sort();
if (scenarios.length === 0) fail(`no *.smoke.ts scenario in ${relative(root, srcDir)}`);

// Published packages, their floors and their entries (from package.json exports and deno.json).
const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")))
  .map((entry) => ({ dir: join("packages", entry.name), manifest: readJson(join(root, "packages", entry.name, "package.json")) }))
  .filter(({ manifest }) => manifest.private === false);

const floors = {};
for (const runtime of ["node", "bun", "deno"]) {
  const stated = new Set(packages.map(({ manifest }) => manifest.engines?.[runtime]));
  if (stated.size !== 1) fail(`published packages state different engines.${runtime} floors: ${[...stated].join(", ")}`);
  const [range] = stated;
  const match = /^>=\s*(\d+\.\d+(?:\.\d+)?)$/.exec(range ?? "");
  if (!match) fail(`engines.${runtime} must be ">=x.y[.z]", got ${JSON.stringify(range)}`);
  // As stated: ">=1.43" accepts any 1.43.x release, ">=20.4.0" only 20.4.0.
  floors[runtime] = match[1];
}

const entries = [];
for (const { dir, manifest } of packages) {
  const denoExports = existsSync(join(root, dir, "deno.json")) ? readJson(join(root, dir, "deno.json")).exports ?? {} : {};
  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    if (subpath === "./package.json" || typeof target !== "object") continue;
    const specifier = subpath === "." ? manifest.name : `${manifest.name}/${subpath.slice(2)}`;
    const ts = typeof denoExports === "string" ? (subpath === "." ? denoExports : undefined) : denoExports[subpath];
    entries.push({
      specifier,
      mjs: join("node_modules", manifest.name, target.import),
      cjs: join("node_modules", manifest.name, target.require),
      ts: ts && join(dir, ts),
      dist: { mjs: join(dir, target.import), cjs: join(dir, target.require) },
    });
  }
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, ".gitignore"), "*\n");
rmSync(consumerDir, { recursive: true, force: true });
mkdirSync(join(consumerDir, "tarballs"), { recursive: true });
const dependencies = {};
for (const { dir, manifest } of packages) {
  // bun pm pack rewrites workspace:* ranges, as the release does.
  const tarball = execFileSync("bun", ["pm", "pack", "--quiet", "--destination", join(consumerDir, "tarballs")], { cwd: join(root, dir), encoding: "utf8" }).trim().split("\n").at(-1);
  dependencies[manifest.name] = `file:./tarballs/${tarball.split("/").at(-1)}`;
}
const e2eManifest = readJson(join(e2eDir, "package.json"));
for (const [name, range] of Object.entries({ ...e2eManifest.dependencies, ...e2eManifest.devDependencies })) {
  if (!String(range).startsWith("workspace:") && !(name in dependencies)) dependencies[name] = range;
}
writeFileSync(join(consumerDir, "package.json"), JSON.stringify({ private: true, dependencies }, null, 2));
execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: consumerDir, stdio: "inherit" });

for (const [kind, format, extension] of [["mjs", "esm", ".mjs"], ["cjs", "cjs", ".cjs"]]) {
  await build({
    entryPoints: scenarios.map((name) => join(srcDir, name)),
    outdir: join(consumerDir, kind),
    outExtension: { ".js": extension },
    bundle: true,
    // Only the scenario code is compiled: every package, ours and third-party, stays an import
    // the runtime under test resolves itself.
    packages: "external",
    // No tsconfig: its paths would map our package names onto src and bundle them in.
    tsconfigRaw: "{}",
    platform: "neutral",
    format,
    target: "es2022",
    logLevel: "warning",
  });
}

// Deno runs the raw TypeScript through an import map onto each package's JSR entry (src).
const importMap = { imports: Object.fromEntries(entries.filter((e) => e.ts).map((e) => [e.specifier, resolve(root, e.ts)])) };
writeFileSync(join(outDir, "import-map.json"), JSON.stringify(importMap, null, 2));
// Bun runs the raw TypeScript from a copy of the scenarios whose tsconfig maps each entry exactly
// (wildcard paths such as "@solidora/time-*/deterministic" are not matched by older Bun).
mkdirSync(join(outDir, "ts"), { recursive: true });
for (const name of readdirSync(srcDir).filter((name) => name.endsWith(".ts"))) copyFileSync(join(srcDir, name), join(outDir, "ts", name));
const paths = Object.fromEntries(Object.entries(importMap.imports).map(([specifier, file]) => [specifier, [file]]));
writeFileSync(join(outDir, "ts", "tsconfig.json"), JSON.stringify({ compilerOptions: { paths } }, null, 2));

const plan = { floors, scenarios: scenarios.map((name) => name.replace(/\.smoke\.ts$/, "")), entries };
const toolDir = dirname(fileURLToPath(import.meta.url));
for (const dir of [outDir, consumerDir]) {
  for (const file of ["cell.mjs", "require.mjs"]) copyFileSync(join(toolDir, file), join(dir, file));
}
writeFileSync(join(consumerDir, "plan.json"), JSON.stringify({ floors, scenarios: scenarios.map((name) => name.replace(/\.smoke\.ts$/, "")), entries }, null, 2));
writeFileSync(join(outDir, "plan.json"), JSON.stringify(plan, null, 2));
console.log(`Consumer: ${consumerDir}`);
console.log(`Floors: node ${floors.node}, bun ${floors.bun}, deno ${floors.deno}`);
console.log(`Scenarios: ${plan.scenarios.join(", ")}`);
console.log(`Entries: ${entries.length} (${entries.map((e) => e.specifier).join(", ")})`);
