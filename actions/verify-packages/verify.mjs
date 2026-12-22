// Verifies what would actually be published, rather than what is sitting in
// packages/<name>/dist. Tests import the build output by path and e2e suites load it through
// workspace links, not a packed tarball, so neither would notice a package.json whose `files`
// or `exports` no longer describe the tree npm packs - a stale `exports` target, a renamed
// chunk, or source and test files riding along into the tarball.
//
// For every publishable package this:
//   1. packs it with `vp pm pack` (or, with `--tarballs <dir>`, takes the tarball the release
//      already packed from <dir>/<package folder>/, so the release checks exactly what it
//      uploads) and checks the file list against an allowlist, so nothing outside dist/,
//      README.md, LICENSE and package.json can be published, and the LICENSE is there;
//   2. installs the packages' registry dependencies as a consumer gets them, extracts the
//      tarballs side by side into the same staging node_modules, and links in the peers that
//      aren't packages of this repository from the workspace's own install;
//   3. imports and requires every subpath in each package's `exports` from that staging tree,
//      and checks `require` got the CJS build rather than Node's require(esm) fallback;
//   4. checks the package declares `types`, and every file an `exports`, `main`, `types` or
//      `typesVersions` entry points at is in the tarball.
//
// The publishable set comes from release-please-config.json, the list the release workflow
// publishes from. That config is checked too:
//   5. every package under packages/ that isn't private is in the release config and in the
//      manifest (or awaits its first release through `initial-version`), both only list
//      packages that exist, and release-please-config.hotfix.json, when there is one, lists
//      the same set;
//   6. the manifest version, the package.json version and the deno.json name and version agree;
//   7. a publishable package isn't marked private;
//   8. a publishable package declares no runtime dependency but the ones given with
//      `--allow-dependency` (none by default) and no optionalDependencies;
//   9. a peer range on another package of this repository admits that package's version, its
//      next major, or runs ahead of it;
//  10. each package's LICENSE is byte-identical to the repository's;
//  11. each package's `homepage` is the Solidora website.
//
// Needs the packages built first. Run it from the repository root:
//   node verify.mjs [--allow-dependency <name>]... [--tarballs <dir>]

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The `homepage` of every published package, which the npm page links to. */
const HOMEPAGE = "https://solidora.github.io/";

/** Everything a published tarball is allowed to contain. */
const ALLOWED = [/^package\.json$/, /^README\.md$/, /^LICENSE$/, /^dist\/.+$/];

/** Paths that must never be published, checked separately so the error says why. */
const FORBIDDEN = [
  { pattern: /(^|\/)src\//, reason: "source file" },
  { pattern: /\.(test|spec)\./, reason: "test file" },
  { pattern: /(^|\/)tsconfig[^/]*\.json$/, reason: "tsconfig" },
  { pattern: /\.map$/, reason: "source map" },
  { pattern: /(^|\/)\.env/, reason: "environment file" },
  { pattern: /(^|\/)vite\.config\./, reason: "build config" },
];

/** `--allow-dependency <name>` (repeatable) and `--tarballs <dir>`. */
export function parseArguments(args) {
  const options = { allowedDependencies: [], tarballs: undefined };
  for (let index = 0; index < args.length; index++) {
    const value = args[index + 1];
    if (args[index] === "--allow-dependency" && value !== undefined) {
      options.allowedDependencies.push(value);
    } else if (args[index] === "--tarballs" && value !== undefined) {
      options.tarballs = value;
    } else {
      throw new Error(`unknown or incomplete argument "${args[index]}"`);
    }
    index++;
  }
  return options;
}

/**
 * Whether `version` falls in a caret range, the only shape peer ranges on packages of the
 * same repository use. Undefined for anything this can't read, so an unknown range is
 * reported rather than quietly passing.
 */
export function satisfiesCaret(version, range) {
  const parse = (text) => /^(\d+)\.(\d+)\.(\d+)$/.exec(text)?.slice(1).map(Number);

  const lower = range.startsWith("^") ? parse(range.slice(1)) : undefined;
  const actual = parse(version);
  if (lower === undefined || actual === undefined) return undefined;

  // A caret allows everything up to a change in the leftmost non-zero component:
  // ^3.1.0 is <4.0.0, ^0.5.1 is <0.6.0, ^0.0.3 is <0.0.4.
  const pinned = lower.findIndex((part) => part !== 0);
  if (pinned === -1) return undefined;
  const upper = lower.map((part, index) => (index === pinned ? part + 1 : 0));

  const compare = (a, b) => {
    for (const [index, part] of a.entries()) {
      if (part !== b[index]) return part - b[index];
    }
    return 0;
  };
  return compare(actual, lower) >= 0 && compare(actual, upper) < 0;
}

/**
 * Why a peer range on a package of this repository is wrong, or undefined when it's fine.
 * Ahead of a release a range may already point at the next minor or major while the
 * package's own version still reads the old one, since release-please never bumps peer
 * ranges. Running ahead is expected; falling behind never is.
 */
export function peerRangeProblem(range, version) {
  const nextMajor = `${Number(version.split(".")[0]) + 1}.0.0`;
  const satisfied = satisfiesCaret(version, range);
  if (satisfied === undefined) return `"${range}" can't be read by this check - extend it`;
  if (satisfied || satisfiesCaret(nextMajor, range) || satisfiesCaret(range.slice(1), `^${version}`)) {
    return undefined;
  }
  return `"${range}" admits neither this repository's ${version} nor ${nextMajor}`;
}

/** Why a file of a tarball must not be published, or undefined when it may. */
export function contentProblem(path) {
  const forbidden = FORBIDDEN.find((rule) => rule.pattern.test(path));
  if (forbidden) return `packs a ${forbidden.reason}: ${path}`;
  if (!ALLOWED.some((pattern) => pattern.test(path))) return `packs an unexpected file: ${path}`;
  return undefined;
}

/** Why the runtime dependencies of a package aren't allowed, one message per field. */
export function dependencyProblems(pkg, allowed) {
  const problems = [];
  const others = Object.keys(pkg.dependencies ?? {}).filter((name) => !allowed.includes(name));
  if (others.length > 0) {
    const may = allowed.length === 0 ? "has no runtime dependency" : `may only depend on ${allowed.join(", ")}`;
    problems.push(`declares dependencies (${others.join(", ")}) - a published package ${may}`);
  }
  const optional = Object.keys(pkg.optionalDependencies ?? {});
  if (optional.length > 0) {
    problems.push(`declares optionalDependencies (${optional.join(", ")}) - a published package has none`);
  }
  return problems;
}

/** Why the homepage of a package is wrong, or undefined when it's the website. */
export function homepageProblem(pkg) {
  if (pkg.homepage === HOMEPAGE) return undefined;
  const actual = pkg.homepage === undefined ? "has no homepage" : `has the homepage "${pkg.homepage}"`;
  return `${actual} - set it to "${HOMEPAGE}"`;
}

/** Every file the manifest of a package points at, as written there. */
export function declaredFiles(pkg) {
  const declared = new Set();
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    if (subpath === "./package.json") continue;
    for (const file of typeof target === "string" ? [target] : Object.values(target)) {
      declared.add(file);
    }
  }
  if (pkg.main !== undefined) declared.add(pkg.main);
  if (pkg.types !== undefined) declared.add(pkg.types);
  for (const file of Object.values(pkg.typesVersions ?? {}).flatMap(Object.values).flat()) {
    declared.add(file);
  }
  return declared;
}

/** The workspace member folders of a root package.json: plain folders and `<folder>/*`. */
export function workspaceDirs(root) {
  const { workspaces = [] } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const patterns = Array.isArray(workspaces) ? workspaces : (workspaces.packages ?? []);
  return patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    if (!existsSync(join(root, parent))) return [];
    return readdirSync(join(root, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${parent}/${entry.name}`);
  });
}

export function verify(root, options) {
  const failures = [];
  const fail = (name, message) => failures.push(`${name}: ${message}`);
  const readJson = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const readPackageJson = (dir) => readJson(join(dir, "package.json"));
  const hasPackageJson = (dir) => existsSync(join(root, dir, "package.json"));
  const tarballs = options.tarballs === undefined ? undefined : resolve(root, options.tarballs);

  const config = readJson("release-please-config.json");
  const dirs = Object.keys(config.packages).sort();
  const manifest = readJson(".release-please-manifest.json");
  const rootLicense = readFileSync(join(root, "LICENSE"), "utf8");

  // The release config, the hotfix config, the manifest and the workspace describe the same
  // set of packages. A package missing from any of them is never released and never complains.
  const inConfig = new Set(dirs);
  const inManifest = new Set(Object.keys(manifest));
  const workspacePackages = existsSync(join(root, "packages"))
    ? readdirSync(join(root, "packages"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `packages/${entry.name}`)
        .filter(hasPackageJson)
        .sort()
    : [];
  for (const dir of workspacePackages) {
    const pkg = readPackageJson(dir);
    if (pkg.private === true) continue;
    if (!inConfig.has(dir)) {
      fail(pkg.name, "is publishable but missing from release-please-config.json, so it never ships");
    } else if (!inManifest.has(dir) && config.packages[dir]["initial-version"] === undefined) {
      // Until its first release, release-please reads a missing manifest entry as "never
      // released" and starts the package at its initial-version.
      fail(pkg.name, "is in release-please-config.json but missing from .release-please-manifest.json");
    }
  }
  for (const dir of inConfig) {
    if (!hasPackageJson(dir)) failures.push(`release-please-config.json lists "${dir}", which has no package.json`);
  }
  for (const dir of inManifest) {
    if (!inConfig.has(dir)) {
      failures.push(`.release-please-manifest.json lists "${dir}", which release-please-config.json doesn't`);
    }
  }
  if (existsSync(join(root, "release-please-config.hotfix.json"))) {
    const inHotfix = new Set(Object.keys(readJson("release-please-config.hotfix.json").packages));
    for (const dir of inConfig) {
      if (!inHotfix.has(dir)) {
        failures.push(`release-please-config.hotfix.json is missing "${dir}", so no hotfix branch can release it`);
      }
    }
    for (const dir of inHotfix) {
      if (!inConfig.has(dir)) {
        failures.push(`release-please-config.hotfix.json lists "${dir}", which release-please-config.json doesn't`);
      }
    }
  }

  const present = dirs.filter(hasPackageJson);
  const pkgs = present.map((dir) => ({ dir, pkg: readPackageJson(dir) }));
  const versions = new Map(pkgs.map(({ pkg }) => [pkg.name, pkg.version]));

  const staging = mkdtempSync(join(tmpdir(), `${basename(root)}-verify-`));
  const stagingModules = join(staging, "node_modules");
  mkdirSync(stagingModules, { recursive: true });
  try {
    installDependencies(pkgs, versions, staging);

    const extracted = [];
    for (const { dir, pkg } of pkgs) {
      const absolute = resolve(root, dir);

      const released = manifest[dir];
      if (released !== undefined && released !== pkg.version) {
        fail(pkg.name, `is ${pkg.version} in package.json but ${released} in .release-please-manifest.json`);
      }
      if (pkg.private === true) {
        fail(pkg.name, "is in release-please-config.json but marked private, so npm refuses to publish it");
      }
      const jsr = readJson(join(dir, "deno.json"));
      if (jsr.name !== pkg.name || jsr.version !== pkg.version) {
        fail(pkg.name, `is ${pkg.version} in package.json but ${jsr.name}@${jsr.version} in deno.json, which JSR publishes`);
      }

      const homepage = homepageProblem(pkg);
      if (homepage !== undefined) fail(pkg.name, homepage);

      // No third-party dependency of this repository reaches a consumer: the report-only
      // dependency audit in CI rests on it.
      for (const problem of dependencyProblems(pkg, options.allowedDependencies)) fail(pkg.name, problem);

      for (const [peer, range] of Object.entries(pkg.peerDependencies ?? {})) {
        const version = versions.get(peer);
        const problem = version === undefined ? undefined : peerRangeProblem(range, version);
        if (problem !== undefined) fail(pkg.name, `peer ${peer} ${problem}`);
      }

      // npm only packs a LICENSE sitting in the package directory, so each package carries its
      // own copy of the repository's, and copies drift without being read.
      const license = join(absolute, "LICENSE");
      if (!existsSync(license)) {
        fail(pkg.name, "has no LICENSE, so the tarball would ship none - copy the root one");
      } else if (readFileSync(license, "utf8") !== rootLicense) {
        fail(pkg.name, "has a LICENSE that differs from the repository's - copy the root one");
      }

      if (!existsSync(join(absolute, "dist"))) {
        fail(pkg.name, "has no dist/ - build it first");
        continue;
      }

      const { tarball, files } = pack(absolute, staging, tarballs);
      for (const path of files) {
        const problem = contentProblem(path);
        if (problem !== undefined) fail(pkg.name, problem);
      }
      if (!files.includes("package.json")) fail(pkg.name, "tarball has no package.json");
      if (!files.some((path) => path.startsWith("dist/"))) fail(pkg.name, "tarball has no dist/ output");
      if (!files.includes("LICENSE")) {
        fail(pkg.name, "tarball has no LICENSE - the MIT notice has to travel with the copy");
      }
      if (pkg.types === undefined) {
        fail(pkg.name, "declares no `types`, so older TypeScript setups and the types badge miss them");
      }
      for (const target of declaredFiles(pkg)) {
        if (!files.includes(target.replace(/^\.\//, ""))) {
          fail(pkg.name, `declares "${target}" but the tarball doesn't contain it`);
        }
      }

      const into = join(stagingModules, pkg.name);
      mkdirSync(into, { recursive: true });
      // npm tarballs put everything under a "package/" prefix.
      execFileSync("tar", ["-xzf", tarball, "-C", into, "--strip-components=1"], { stdio: "inherit" });
      extracted.push(pkg);
    }

    linkPeers(root, pkgs, versions, stagingModules, failures);

    for (const pkg of extracted) {
      for (const subpath of Object.keys(pkg.exports ?? { ".": "" })) {
        if (subpath === "./package.json") continue;
        for (const loader of ["import", "require"]) {
          const problem = importProblem(pkg, subpath, staging, loader);
          if (problem !== undefined) fail(pkg.name, problem);
        }
      }
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { failures, count: dirs.length };
}

/**
 * Installs the registry dependencies of the packages into `staging`, as a consumer's install
 * would. It runs before the tarballs are extracted: npm prunes what its package.json does not
 * list.
 */
function installDependencies(pkgs, versions, staging) {
  const dependencies = {};
  for (const { pkg } of pkgs) {
    for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
      if (!versions.has(name)) dependencies[name] = range;
    }
  }
  if (Object.keys(dependencies).length === 0) return;
  writeFileSync(join(staging, "package.json"), JSON.stringify({ private: true, dependencies }));
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: staging,
    stdio: ["ignore", "ignore", "inherit"],
  });
}

/**
 * Links the peers that aren't packages of this repository (date libraries an adapter imports,
 * say) into the staging tree from the workspace's install: the repository root first, then
 * every workspace member, since isolated installs keep them next to the package using them.
 */
function linkPeers(root, pkgs, versions, stagingModules, failures) {
  const needed = new Set(
    pkgs.flatMap(({ pkg }) => Object.keys(pkg.peerDependencies ?? {})).filter((peer) => !versions.has(peer)),
  );
  const roots = [".", ...workspaceDirs(root)];
  for (const peer of needed) {
    const target = join(stagingModules, peer);
    if (existsSync(target)) continue;
    const source = roots.map((dir) => join(root, dir, "node_modules", peer)).find((path) => existsSync(path));
    if (source === undefined) {
      failures.push(`peer dependency "${peer}" is not installed anywhere in this repository`);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target, "dir");
  }
}

/**
 * The tarball of a package and its file list: packed here with `vp pm pack`, which rewrites
 * workspace: ranges as the release does, or the release's own from `tarballs`.
 */
function pack(dir, staging, tarballs) {
  let source;
  if (tarballs === undefined) {
    // A fresh folder per package, so its tarball is the only one there.
    source = mkdtempSync(join(staging, "pack-"));
    execFileSync("vp", ["pm", "pack", "--pack-destination", source], {
      cwd: dir,
      stdio: ["ignore", "ignore", "inherit"],
    });
  } else {
    source = join(tarballs, basename(dir));
  }
  const found = existsSync(source) ? readdirSync(source).filter((name) => name.endsWith(".tgz")) : [];
  if (found.length !== 1) {
    throw new Error(`expected one tarball for ${dir} in ${source}, found ${found.length}`);
  }
  const tarball = join(source, found[0]);
  const files = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line !== "" && !line.endsWith("/"))
    .map((line) => line.replace(/^package\//, ""));
  return { tarball, files };
}

/** Imports a subpath through Node's resolver from the staging tree; why it failed, if it did. */
function importProblem(pkg, subpath, staging, loader) {
  const specifier = subpath === "." ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, "")}`;
  const quoted = JSON.stringify(specifier);
  const source =
    loader === "import"
      ? `
    const module = await import(${quoted});
    if (Object.keys(module).length === 0) throw new Error("resolved but exports nothing");
  `
      : `
    // Node 20.19+ can require() an ES module, which would hide a missing CJS build.
    if (!require.resolve(${quoted}).endsWith(".cjs")) throw new Error("resolved to the ES module");
    if (Object.keys(require(${quoted})).length === 0) throw new Error("resolved but exports nothing");
  `;
  try {
    execFileSync(process.execPath, [`--input-type=${loader === "import" ? "module" : "commonjs"}`, "--eval", source], {
      cwd: staging,
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
    });
    return undefined;
  } catch (error) {
    // Node leads with an internal frame and trails with its version banner, so the useful line
    // is the first one naming an error, e.g. "Error [ERR_MODULE_NOT_FOUND]: ...".
    const stderr = error.stderr ?? "";
    const details =
      stderr.split("\n").find((line) => /^\w*Error\b[^:]*:/.test(line.trim())) ??
      stderr.trim().split("\n")[0] ??
      "no output";
    return `${loader} "${specifier}" from a packed install failed: ${details.trim()}`;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { failures, count } = verify(process.cwd(), parseArguments(process.argv.slice(2)));
  if (failures.length > 0) {
    console.error(`Package verification failed:\n  ${failures.join("\n  ")}`);
    process.exitCode = 1;
  } else {
    console.log(`Verified ${count} packed packages and their release config.`);
  }
}
