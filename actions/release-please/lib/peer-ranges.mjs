// Two release-please plugins that keep workspace peer ranges in step with the release PR. They
// only look at packages of release type "node"; any other release type passes through untouched.
//
// release-please's own node-workspace plugin patch-releases every dependent on any release of a
// workspace package, devDependencies (workspace:*) included, and pins ranges to the exact new
// version. PeerRanges only acts when a release takes a package outside a dependent's
// peerDependencies range: that dependent gets the range ^N.M.0 of the new version, a patch
// release and a changelog line, all inside the same release PR. PeerRangesGate then checks the
// planned PR before release-please touches GitHub.
//
// Both run before release-please's merge step (the runner adds them before building), on the
// per-package candidates.

import semver from "semver";
import { ManifestPlugin } from "release-please/build/src/plugin.js";
import { parseConventionalCommits } from "release-please/build/src/commit.js";
import { CompositeUpdater } from "release-please/build/src/updaters/composite.js";
import { ReleasePleaseManifest } from "release-please/build/src/updaters/release-please-manifest.js";
import { Changelog } from "release-please/build/src/updaters/changelog.js";
import { jsonStringify } from "release-please/build/src/util/json-stringify.js";
import { readWorkspace } from "./graph.mjs";

/** The peer range a dependent declares for `version`: ^N.M.0, or ^0.0.P where a caret pins the patch. */
export function rangeFor(version) {
  const { major, minor, patch } = semver.parse(version);
  return major === 0 && minor === 0 ? `^0.0.${patch}` : `^${major}.${minor}.0`;
}

const manifestUpdateOf = (candidate) =>
  candidate.pullRequest.updates.find((update) => update.path === joinPath(candidate.path, "package.json"));

/** The config's packages with a package.json: the plugins leave every other release type alone. */
const nodePaths = (repositoryConfig) =>
  Object.keys(repositoryConfig).filter((path) => repositoryConfig[path].releaseType === "node");

function joinPath(path, file) {
  return path === "." ? file : `${path}/${file}`;
}

/** Sets peerDependencies ranges in a package.json, keeping its formatting. */
export class PeerRangeUpdater {
  constructor(ranges) {
    this.ranges = ranges;
  }

  updateContent(content) {
    const parsed = JSON.parse(content);
    for (const [name, range] of Object.entries(this.ranges)) parsed.peerDependencies[name] = range;
    return jsonStringify(parsed, content);
  }
}

/**
 * Every peer range change the release needs: path -> { peer name: new range }.
 * `nextVersion(path)` gives a package's version after the release; a dependent that this
 * function adds to the release is assumed to take a patch bump.
 */
export function plannedPeerRanges(workspace, nextVersionOf) {
  const pathByName = new Map([...workspace.values()].map((pkg) => [pkg.name, pkg.path]));
  const ranges = new Map();
  const added = new Set();
  const nextVersion = (path) =>
    nextVersionOf(path) ?? (added.has(path) ? semver.inc(workspace.get(path).version, "patch") : workspace.get(path).version);
  let changed = true;
  while (changed) {
    changed = false;
    for (const pkg of workspace.values()) {
      for (const [peer, declared] of Object.entries(pkg.manifest.peerDependencies ?? {})) {
        const peerPath = pathByName.get(peer);
        if (!peerPath) continue;
        const range = ranges.get(pkg.path)?.[peer] ?? declared;
        const version = nextVersion(peerPath);
        if (semver.satisfies(version, range)) continue;
        ranges.set(pkg.path, { ...ranges.get(pkg.path), [peer]: rangeFor(version) });
        if (!nextVersionOf(pkg.path)) added.add(pkg.path);
        changed = true;
      }
    }
  }
  return { ranges, added };
}

const describe = (ranges) =>
  Object.entries(ranges)
    .map(([name, range]) => `${name} ${range}`)
    .join(", ");

export class PeerRanges extends ManifestPlugin {
  /** options: { root, manifestPath, labels } */
  constructor(github, targetBranch, repositoryConfig, options) {
    super(github, targetBranch, repositoryConfig);
    this.options = options;
  }

  async preconfigure(strategiesByPath, commitsByPath, releasesByPath) {
    this.strategiesByPath = strategiesByPath;
    this.releasesByPath = releasesByPath;
    return strategiesByPath;
  }

  async run(candidates) {
    const workspace = readWorkspace(this.options.root, nodePaths(this.repositoryConfig));
    const byPath = new Map(candidates.map((candidate) => [candidate.path, candidate]));
    const { ranges, added } = plannedPeerRanges(workspace, (path) => byPath.get(path)?.pullRequest.version?.toString());
    const result = [...candidates];
    for (const [path, pathRanges] of ranges) {
      const message = `accept ${describe(pathRanges)} as peer ${Object.keys(pathRanges).length > 1 ? "dependencies" : "dependency"}`;
      let candidate = byPath.get(path);
      if (added.has(path)) {
        candidate = await this.#newCandidate(path, `fix: ${message}`);
        const expected = semver.inc(workspace.get(path).version, "patch");
        if (candidate.pullRequest.version?.toString() !== expected) {
          throw new Error(`${path} was expected to take a patch release (${expected}), release-please planned ${candidate.pullRequest.version}`);
        }
        result.push(candidate);
      } else {
        this.#addNote(candidate, message);
      }
      const update = manifestUpdateOf(candidate);
      if (!update) throw new Error(`release-please planned no package.json update for ${path}`);
      update.updater = new CompositeUpdater(update.updater, new PeerRangeUpdater(pathRanges));
      this.logger.info(`${path}: ${message}`);
    }
    return result;
  }

  async #newCandidate(path, message) {
    const strategy = this.strategiesByPath[path];
    const commits = parseConventionalCommits([
      { sha: "peer-ranges", message, files: [joinPath(path, "package.json")] },
    ]);
    const pullRequest = await strategy.buildReleasePullRequest(commits, this.releasesByPath[path], false, this.options.labels);
    if (!pullRequest?.version) throw new Error(`release-please planned no release for ${path}`);
    // The commit is made up: drop the link release-please renders to it.
    const unlink = (notes) => notes.replace(/ \(\[[^\]]*\]\([^)]*\/commit\/peer-ranges\)\)/g, "");
    for (const update of pullRequest.updates) {
      if (update.updater instanceof Changelog) update.updater.changelogEntry = unlink(update.updater.changelogEntry);
    }
    for (const data of pullRequest.body.releaseData) data.notes = unlink(data.notes);
    pullRequest.updates.push({
      path: this.options.manifestPath,
      createIfMissing: false,
      updater: new ReleasePleaseManifest({ version: pullRequest.version, versionsMap: new Map([[path, pullRequest.version]]) }),
    });
    return { path, config: this.repositoryConfig[path], pullRequest };
  }

  #addNote(candidate, message) {
    const note = `### Dependencies\n\n* ${message}`;
    for (const update of candidate.pullRequest.updates) {
      if (update.updater instanceof Changelog) update.updater.changelogEntry += `\n\n${note}`;
    }
    for (const data of candidate.pullRequest.body.releaseData) data.notes = `${data.notes}\n\n${note}`;
  }
}

/** Fails the run, before release-please touches GitHub, when the planned release breaks a peer range. */
export class PeerRangesGate extends ManifestPlugin {
  constructor(github, targetBranch, repositoryConfig, options) {
    super(github, targetBranch, repositoryConfig);
    this.options = options;
  }

  async run(candidates) {
    const paths = Object.keys(this.repositoryConfig);
    const problems = [];
    for (const candidate of candidates) {
      if (!paths.includes(candidate.path)) problems.push(`${candidate.path} is released but not a package of the release-please config`);
    }
    const workspace = readWorkspace(this.options.root, nodePaths(this.repositoryConfig));
    for (const candidate of candidates) {
      const pkg = workspace.get(candidate.path);
      const update = manifestUpdateOf(candidate);
      if (!pkg || !update) continue;
      const manifest = JSON.parse(update.updater.updateContent(JSON.stringify(pkg.manifest, null, 2)));
      workspace.set(candidate.path, { ...pkg, version: manifest.version, manifest });
    }
    const versionByName = new Map([...workspace.values()].map((pkg) => [pkg.name, pkg.version]));
    for (const pkg of workspace.values()) {
      for (const [peer, range] of Object.entries(pkg.manifest.peerDependencies ?? {})) {
        const version = versionByName.get(peer);
        if (version && !semver.satisfies(version, range)) {
          problems.push(`${pkg.name} declares peer ${peer} "${range}", which ${version} does not satisfy`);
        }
      }
    }
    if (problems.length > 0) {
      throw new Error(`The planned release PR is inconsistent; nothing was changed on GitHub:\n- ${problems.join("\n- ")}`);
    }
    return candidates;
  }
}
