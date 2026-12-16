// The workspace packages release-please manages, and how they depend on each other.
//
// No dependencies, so the publish-order action can use it without an install. A package is a
// path of the release-please config ("." for the root); its manifest is <path>/package.json.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DEPENDENCY_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"];

/** The release-please config used on this branch: hotfix/** has its own. */
export function configFileFor(branch) {
  return branch.startsWith("hotfix/") ? "release-please-config.hotfix.json" : "release-please-config.json";
}

/** The package paths a release-please config declares. */
export function readConfigPaths(root, configFile) {
  const path = join(root, configFile);
  if (!existsSync(path)) throw new Error(`${configFile} not found: release-please needs it on this branch`);
  return Object.keys(JSON.parse(readFileSync(path, "utf8")).packages ?? {});
}

/** path -> { path, name, version, manifest } for each package path. */
export function readWorkspace(root, paths) {
  const workspace = new Map();
  for (const path of paths) {
    const file = join(root, path, "package.json");
    if (!existsSync(file)) throw new Error(`${path} has no package.json`);
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    workspace.set(path, { path, name: manifest.name, version: manifest.version, manifest });
  }
  return workspace;
}

/** The paths of `paths` each one depends on, by any dependency field. */
export function dependenciesAmong(workspace, paths) {
  const pathByName = new Map(paths.map((path) => [workspace.get(path).name, path]));
  const result = new Map();
  for (const path of paths) {
    const { manifest } = workspace.get(path);
    const names = DEPENDENCY_FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {}));
    result.set(path, new Set(names.map((name) => pathByName.get(name)).filter((dep) => dep && dep !== path)));
  }
  return result;
}

/**
 * Splits the released paths into two publish stages: what another released package depends on,
 * then the rest. JSR resolves a dependent's import to the version being released, so a
 * dependency must be on JSR first. Fails on a deeper chain or a cycle rather than guessing, and
 * checks the result against the release-please config before anything is published.
 */
export function publishStages(root, released, configPaths) {
  const seen = new Set();
  for (const path of released) {
    if (seen.has(path)) throw new Error(`${path} is listed twice`);
    if (!configPaths.includes(path)) throw new Error(`${path} is not a package of the release-please config`);
    seen.add(path);
  }
  const workspace = readWorkspace(root, released);
  const dependencies = dependenciesAmong(workspace, released);
  const needed = new Set([...dependencies.values()].flatMap((deps) => [...deps]));
  const first = released.filter((path) => needed.has(path));
  const rest = released.filter((path) => !needed.has(path));
  for (const path of first) {
    const deep = [...dependencies.get(path)];
    if (deep.length > 0) {
      throw new Error(
        `${path} depends on ${deep.join(", ")} and is itself a dependency of another released package: ` +
          "more than two publish stages (or a cycle) are not supported",
      );
    }
  }
  const stages = { first, rest };
  const listed = [...first, ...rest];
  if (listed.length !== released.length || listed.some((path) => !released.includes(path))) {
    throw new Error(`publish stages ${JSON.stringify(stages)} do not hold exactly ${JSON.stringify(released)}`);
  }
  return stages;
}
