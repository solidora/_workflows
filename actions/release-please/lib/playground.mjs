// A release-please plugin that moves the repository's online playground to the released versions,
// inside the release PR. The release freezes the playground link of the published README on its
// tag, so that commit must already ask for the version being released: exactly that one, or the
// frozen playground would change with a later release.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ManifestPlugin } from "release-please/build/src/plugin.js";
import { jsonStringify } from "release-please/build/src/util/json-stringify.js";
import { owns } from "../../issue-lifecycle/packages.mjs";
import { readWorkspace } from "./graph.mjs";

const PLAYGROUND = "playground/package.json";

/** Sets a dependency's version in a package.json, keeping its formatting. */
class DependencyUpdater {
  constructor(name, version) {
    this.name = name;
    this.version = version;
  }

  updateContent(content) {
    const parsed = JSON.parse(content);
    parsed.dependencies[this.name] = this.version;
    return jsonStringify(parsed, content);
  }
}

export class PlaygroundVersions extends ManifestPlugin {
  /** options: { root } */
  constructor(github, targetBranch, repositoryConfig, options) {
    super(github, targetBranch, repositoryConfig);
    this.options = options;
  }

  async run(candidates) {
    const file = join(this.options.root, PLAYGROUND);
    if (!existsSync(file)) return candidates;
    const { dependencies = {} } = JSON.parse(readFileSync(file, "utf8"));
    for (const { path, config, pullRequest } of candidates) {
      if (config.releaseType !== "node") continue;
      const { name } = readWorkspace(this.options.root, [path]).get(path);
      if (dependencies[name] === undefined) continue;
      const version = pullRequest.version.toString();
      pullRequest.updates.push({ path: PLAYGROUND, createIfMissing: false, updater: new DependencyUpdater(name, version) });
      this.logger.info(`${PLAYGROUND}: ${name} ${version}`);
    }
    return candidates;
  }
}

/**
 * Makes release-please count the commits of the playground as commits of the package it is released
 * with. By itself it only looks at each package's folder, so a fix in the playground would never
 * reach the published link.
 */
export function countPlaygroundCommits(github, path = "packages/core") {
  const iterate = github.mergeCommitIterator.bind(github);
  github.mergeCommitIterator = async function* (...args) {
    for await (const commit of iterate(...args)) {
      const inPackage = commit.files?.some((file) => file.startsWith("playground/") && owns(path, file));
      yield inPackage ? { ...commit, files: [...commit.files, `${path}/playground`] } : commit;
    }
  };
}
