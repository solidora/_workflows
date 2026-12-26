// Points the playground link of each given package's README at the tag of the package's version.
// Usage: node freeze.mjs <package path>..., from the repository root. Env: GITHUB_REPOSITORY.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tagOf } from "../issue-lifecycle/packages.mjs";

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** `readme` with the links to `repository`'s playground on main opening it at `tag`. */
export function freezeLinks(readme, repository, tag) {
  const playgroundAt = (ref) => `https://stackblitz.com/github/${repository}/tree/${ref}/playground`;
  return readme.replaceAll(playgroundAt("main"), playgroundAt(tag));
}

/** Freezes the README of the package at `path`. Returns the tag, or undefined without a link. */
export function freezePackage(root, path, repository) {
  const config = readJson(join(root, "release-please-config.json"));
  const pkg = config.packages?.[path];
  if (!pkg) throw new Error(`${path} is not a package of release-please-config.json`);
  const file = join(root, path, "README.md");
  if (!existsSync(file)) return undefined;
  const { version } = readJson(join(root, path, "package.json"));
  const tag = tagOf(config, pkg, pkg.component ?? config.component, version);
  const readme = readFileSync(file, "utf8");
  const frozen = freezeLinks(readme, repository, tag);
  if (frozen === readme) return undefined;
  writeFileSync(file, frozen);
  return tag;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const path of process.argv.slice(2)) {
    const tag = freezePackage(process.cwd(), path, process.env.GITHUB_REPOSITORY);
    console.log(`${path}: ${tag ? `the playground link opens ${tag}` : "no playground link"}`);
  }
}
