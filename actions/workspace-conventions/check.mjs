// Checks the workspace metadata every solidora JS/TS repo shares. Run from the repository root.
// Each check prints its result; violations become error annotations on the file at fault.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// The aligned base level of every solidora JS/TS package (org policy, not per repo).
const ENGINES = { node: ">=20.4.0", bun: ">=1.1.27", deno: ">=1.43" };

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const packages = readdirSync("packages", { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join("packages", entry.name, "package.json")))
  .map((entry) => {
    const dir = join("packages", entry.name);
    return { dir, manifestPath: join(dir, "package.json"), manifest: readJson(join(dir, "package.json")) };
  });
const published = packages.filter(({ manifest }) => manifest.private === false);
const byName = new Map(packages.map((pkg) => [pkg.manifest.name, pkg]));

// Workflow command properties need these escaped (https://github.com/actions/toolkit, command.ts).
const escapeData = (value) => value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (value) =>
  escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");

let failures = 0;
const check = (title, run) => {
  const errors = [];
  run((file, message) => errors.push({ file, message }));
  console.log(`${errors.length === 0 ? "✓" : "✗"} ${title}`);
  for (const { file, message } of errors) console.log(`::error file=${file},title=${escapeProperty(title)}::${escapeData(message)}`);
  failures += errors.length;
};

check(`runtime engines are ${Object.entries(ENGINES).map(([runtime, floor]) => `${runtime} ${floor}`).join(", ")}`, (fail) => {
  for (const { manifestPath, manifest } of published) {
    for (const [runtime, floor] of Object.entries(ENGINES)) {
      const stated = manifest.engines?.[runtime];
      if (stated !== floor) fail(manifestPath, `engines.${runtime} is ${JSON.stringify(stated)}, expected "${floor}"`);
    }
  }
});

check("published packages are registered in release-please-config.json", (fail) => {
  const registered = Object.keys(readJson("release-please-config.json").packages ?? {});
  for (const { dir, manifestPath } of published) {
    // A publishable package missing from the config is never versioned, tagged or published.
    if (!registered.includes(dir)) fail(manifestPath, `${dir} is missing from release-please-config.json`);
  }
});

check("README badges reference only their own package", (fail) => {
  for (const { dir, manifest } of published) {
    const [scope, own] = manifest.name.slice(1).split("/");
    const readme = join(dir, "README.md");
    if (!existsSync(readme)) {
      fail(dir, "has no README.md");
      continue;
    }
    // Badges render on the package's npm page: one naming a sibling advertises its version as ours.
    const badges = readFileSync(readme, "utf8").split("\n").filter((line) => line.startsWith("[!["));
    const refs = badges.join("\n").match(new RegExp(`(?<=(?:@|%40)${scope}(?:/|%2F))[a-z0-9-]+`, "g")) ?? [];
    for (const ref of new Set(refs)) {
      if (ref !== own) fail(readme, `a badge references @${scope}/${ref} instead of @${scope}/${own}`);
    }
  }
});

check("packages with a test/ directory type-check it", (fail) => {
  for (const { dir } of packages) {
    const tsconfig = join(dir, "tsconfig.json");
    if (!existsSync(join(dir, "test")) || !existsSync(tsconfig)) continue;
    // Otherwise the tests get linted with default compiler options rather than the package's own.
    if (!readJson(tsconfig).include?.includes("test/**/*.ts")) fail(tsconfig, `include lacks "test/**/*.ts"`);
  }
});

check("keywords name the package's subject", (fail) => {
  for (const { manifestPath, manifest } of published) {
    // @solidora/web-page-addon-compat -> compat, @solidora/web-page -> web-page: the word someone searches for.
    const subject = manifest.name.split("/")[1].replace(/^[a-z0-9-]+?-(?:adapter|addon)-/, "");
    if (!manifest.keywords?.includes(subject)) fail(manifestPath, `keywords lack "${subject}"`);
  }
});

check("peer ranges on workspace packages agree", (fail) => {
  const majorOf = (versionOrRange) => Number(versionOrRange.replace(/^\^/, "").split(".")[0]);
  const peers = new Map();
  for (const { manifestPath, manifest } of packages) {
    for (const [peer, range] of Object.entries(manifest.peerDependencies ?? {})) {
      if (!byName.has(peer)) continue;
      // `^N.M.0` keeps the major comparison meaningful; a later minor is fine when an API needs it.
      if (!/^\^\d+\.\d+\.0$/.test(range)) fail(manifestPath, `peer ${peer} is "${range}", expected ^N.M.0`);
      peers.set(peer, [...(peers.get(peer) ?? []), { manifestPath, range }]);
    }
  }
  for (const [peer, declared] of peers) {
    // A major bumped in ten packages and missed in the eleventh resolves an incompatible peer:
    // report the packages outside the most common major.
    const counts = new Map();
    for (const { range } of declared) counts.set(majorOf(range), (counts.get(majorOf(range)) ?? 0) + 1);
    if (counts.size > 1) {
      const usual = [...counts].sort((a, b) => b[1] - a[1])[0][0];
      for (const { manifestPath, range } of declared) {
        if (majorOf(range) !== usual) fail(manifestPath, `peer ${peer} "${range}" has another major than the other packages (^${usual}.x)`);
      }
    }
    // Running ahead of the peer's version is fine (a breaking change awaiting its release); behind never is.
    const current = majorOf(byName.get(peer).manifest.version);
    for (const { manifestPath, range } of declared) {
      if (majorOf(range) < current) fail(manifestPath, `peer ${peer} "${range}" is behind its version ${byName.get(peer).manifest.version}`);
    }
  }
});

console.log(`Checked ${packages.length} packages (${published.length} published).`);
if (failures > 0) {
  console.log(`::error::${failures} workspace convention violation(s)`);
  process.exit(1);
}
