// Two release-please plugins that keep workspace peer ranges in step with the release PR. They
// only look at packages of release type "node"; any other release type passes through untouched.
//
// release-please's own node-workspace plugin patch-releases every dependent on any release of a
// workspace package, devDependencies (workspace:*) included, and pins ranges to the exact new
// version. PeerRanges only acts when a release takes a package outside a dependent's
// peerDependencies range: that dependent gets the range ^N.M.0 of the new version, a breaking
// release and its changelog lines, all inside the same release PR. Breaking, because it drops the
// old peer: a patch would reach projects that still use it, and npm refuses to install the two.
// PeerRangesGate then checks the planned PR before release-please touches GitHub.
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

/** The next breaking version: a minor before 1.0.0 (bump-minor-pre-major), a major after. */
export function breakingVersion(version) {
  return semver.inc(version, semver.major(version) === 0 ? "minor" : "major");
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
 * `nextVersionOf(path)` gives the version release-please planned for a package, if any. A dependent
 * whose range moves takes at least a breaking bump, unless `isReleased(path)` says that no release
 * of it exists: its first one breaks nobody.
 */
export function plannedPeerRanges(workspace, nextVersionOf, isReleased = () => true) {
  const pathByName = new Map([...workspace.values()].map((pkg) => [pkg.name, pkg.path]));
  const ranges = new Map();
  const nextVersion = (path) => {
    const { version } = workspace.get(path);
    const planned = nextVersionOf(path) ?? version;
    if (!ranges.has(path) || !isReleased(path)) return planned;
    const breaking = breakingVersion(version);
    return semver.gt(planned, breaking) ? planned : breaking;
  };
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
        changed = true;
      }
    }
  }
  return { ranges, nextVersion };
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
    this.commitsByPath = commitsByPath;
    this.releasesByPath = releasesByPath;
    return strategiesByPath;
  }

  async run(candidates) {
    const workspace = readWorkspace(this.options.root, nodePaths(this.repositoryConfig));
    const byPath = new Map(candidates.map((candidate) => [candidate.path, candidate]));
    const isReleased = (path) => this.releasesByPath[path] !== undefined;
    const { ranges, nextVersion } = plannedPeerRanges(
      workspace,
      (path) => byPath.get(path)?.pullRequest.version?.toString(),
      isReleased,
    );
    for (const [path, pathRanges] of ranges) {
      if (isReleased(path) || !byPath.has(path)) {
        byPath.set(path, await this.#breakingCandidate(path, describe(pathRanges), byPath.get(path)));
      }
      const candidate = byPath.get(path);
      const version = candidate.pullRequest.version?.toString();
      if (isReleased(path) && version !== nextVersion(path)) {
        throw new Error(`${path} was expected to take a breaking release (${nextVersion(path)}), release-please planned ${version}`);
      }
      const update = manifestUpdateOf(candidate);
      if (!update) throw new Error(`release-please planned no package.json update for ${path}`);
      update.updater = new CompositeUpdater(update.updater, new PeerRangeUpdater(pathRanges));
      this.logger.info(`${path}: requires ${describe(pathRanges)}`);
    }
    return [...byPath.values()];
  }

  /** The package's own commits, if any, plus a made-up breaking one for the new range. */
  async #breakingCandidate(path, required, planned) {
    const message = `fix!: require ${required} as peer dependency\n\nBREAKING CHANGE: ${required} is required: update the packages together.`;
    const commits = parseConventionalCommits([
      { sha: "peer-ranges", message, files: [joinPath(path, "package.json")] },
      ...(this.commitsByPath[path] ?? []),
    ]);
    const pullRequest = await this.strategiesByPath[path].buildReleasePullRequest(
      commits,
      this.releasesByPath[path],
      planned?.pullRequest.draft ?? false,
      this.options.labels,
    );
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
