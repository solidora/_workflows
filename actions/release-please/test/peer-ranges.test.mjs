import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildStrategy } from "release-please/build/src/factory.js";
import { parseConventionalCommits } from "release-please/build/src/commit.js";
import { TagName } from "release-please/build/src/util/tag-name.js";
import { Version } from "release-please/build/src/version.js";
import { readWorkspace } from "../lib/graph.mjs";
import { PeerRanges, PeerRangesGate, plannedPeerRanges, rangeFor } from "../lib/peer-ranges.mjs";
import { fakeGitHub, workspace } from "./fixture.mjs";

const time = () =>
  workspace({
    "packages/core": { name: "@x/time", version: "0.1.3" },
    "packages/adapter": { name: "@x/time-adapter", version: "0.1.0", peerDependencies: { "@x/time": "^0.1.0", dayjs: "^1.8.0" } },
    "packages/addon": { name: "@x/time-addon", version: "0.2.0", peerDependencies: { "@x/time": "^0.1.0" } },
    "packages/tool": { name: "@x/tool", version: "0.1.0", devDependencies: { "@x/time": "workspace:*" } },
  });

const next = (versions) => (path) => versions[path];

test("ranges are ^major.minor.0", () => {
  assert.equal(rangeFor("0.2.0"), "^0.2.0");
  assert.equal(rangeFor("1.4.2"), "^1.4.0");
  assert.equal(rangeFor("0.0.3"), "^0.0.3");
});

test("a release inside every peer range changes nothing", () => {
  const { root, paths } = time();
  const { ranges } = plannedPeerRanges(readWorkspace(root, paths), next({ "packages/core": "0.1.4" }));
  assert.equal(ranges.size, 0);
});

test("a release outside a peer range moves it and releases the dependent; devDependencies never do", () => {
  const { root, paths } = time();
  const { ranges, added } = plannedPeerRanges(readWorkspace(root, paths), next({ "packages/core": "0.2.0", "packages/addon": "0.2.1" }));
  assert.deepEqual(Object.fromEntries(ranges), {
    "packages/adapter": { "@x/time": "^0.2.0" },
    "packages/addon": { "@x/time": "^0.2.0" },
  });
  assert.deepEqual([...added], ["packages/adapter"]);
});

test("a dependent of a dependent follows", () => {
  const { root, paths } = workspace({
    a: { name: "a", version: "0.0.1" },
    b: { name: "b", version: "0.0.1", peerDependencies: { a: "^0.0.1" } },
    c: { name: "c", version: "0.1.0", peerDependencies: { b: "^0.0.1" } },
  });
  // ^0.0.1 admits nothing but 0.0.1, so b's patch release escapes c's range too.
  const { ranges, added } = plannedPeerRanges(readWorkspace(root, paths), next({ a: "0.0.2" }));
  assert.deepEqual(Object.fromEntries(ranges), { b: { a: "^0.0.2" }, c: { b: "^0.0.2" } });
  assert.deepEqual([...added].sort(), ["b", "c"]);
});

async function plugins(root, paths, releaseTypes = {}) {
  const github = fakeGitHub(root);
  const repositoryConfig = Object.fromEntries(
    paths.map((path) => [path, { releaseType: releaseTypes[path] ?? "node", changelogPath: "CHANGELOG.md" }]),
  );
  const strategies = {};
  const releases = {};
  for (const path of paths) {
    if (repositoryConfig[path].releaseType !== "node") continue;
    strategies[path] = await buildStrategy({ ...repositoryConfig[path], github, path, targetBranch: "main", bumpMinorPreMajor: true, bumpPatchForMinorPreMajor: true });
    const { name, version } = readWorkspace(root, [path]).get(path);
    releases[path] = { tag: new TagName(Version.parse(version), name.replace("@x/", "")), sha: "0", notes: "" };
  }
  const options = { root, manifestPath: ".release-please-manifest.json", labels: ["autorelease: pending"] };
  const peerRanges = new PeerRanges(github, "main", repositoryConfig, options);
  await peerRanges.preconfigure(strategies, {}, releases);
  const gate = new PeerRangesGate(github, "main", repositoryConfig, options);
  const candidate = async (path, message) => ({
    path,
    config: repositoryConfig[path],
    pullRequest: await strategies[path].buildReleasePullRequest(
      parseConventionalCommits([{ sha: "1", message, files: [`${path}/src/index.ts`] }]),
      releases[path],
      false,
      options.labels,
    ),
  });
  return { peerRanges, gate, candidate };
}

const packageJsonAfter = async (root, candidate) => {
  const { manifest } = readWorkspace(root, [candidate.path]).get(candidate.path);
  const update = candidate.pullRequest.updates.find((u) => u.path === `${candidate.path}/package.json`);
  return JSON.parse(update.updater.updateContent(JSON.stringify(manifest, null, 2)));
};

test("a breaking core release releases the adapter inside the same PR, and the gate passes", async () => {
  const { root, paths } = time();
  const { peerRanges, gate, candidate } = await plugins(root, paths);
  const core = await candidate("packages/core", "feat!: drop the old clock");
  const addon = await candidate("packages/addon", "fix: tick on time");
  const planned = await gate.run(await peerRanges.run([core, addon]));

  assert.deepEqual(planned.map((c) => [c.path, c.pullRequest.version.toString()]), [
    ["packages/core", "0.2.0"],
    ["packages/addon", "0.2.1"],
    ["packages/adapter", "0.1.1"],
  ]);
  const adapter = planned[2];
  assert.deepEqual((await packageJsonAfter(root, adapter)).peerDependencies, { "@x/time": "^0.2.0", dayjs: "^1.8.0" });
  assert.equal((await packageJsonAfter(root, adapter)).version, "0.1.1");
  assert.match(adapter.pullRequest.body.releaseData[0].notes, /\* accept @x\/time \^0\.2\.0 as peer dependency$/m);
  assert.doesNotMatch(adapter.pullRequest.body.releaseData[0].notes, /commit\/peer-ranges/);
  assert.ok(adapter.pullRequest.updates.some((u) => u.path === ".release-please-manifest.json"));
  assert.deepEqual((await packageJsonAfter(root, planned[1])).peerDependencies, { "@x/time": "^0.2.0" });
  assert.match(planned[1].pullRequest.body.releaseData[0].notes, /### Dependencies\n\n\* accept @x\/time \^0\.2\.0/);
});

test("a core patch release adds nothing", async () => {
  const { root, paths } = time();
  const { peerRanges, gate, candidate } = await plugins(root, paths);
  const planned = await gate.run(await peerRanges.run([await candidate("packages/core", "fix: round once")]));
  assert.deepEqual(planned.map((c) => c.path), ["packages/core"]);
});

test("the gate stops a release that leaves a peer range behind", async () => {
  const { root, paths } = time();
  const { gate, candidate } = await plugins(root, paths);
  await assert.rejects(gate.run([await candidate("packages/core", "feat!: drop the old clock")]), /@x\/time-adapter declares peer @x\/time "\^0\.1\.0", which 0\.2\.0 does not satisfy/);
});

test("the gate stops a release of a path outside the config", async () => {
  const { root, paths } = time();
  const { gate } = await plugins(root, paths);
  await assert.rejects(gate.run([{ path: "packages/ghost", pullRequest: { updates: [] } }]), /not a package of the release-please config/);
});

test("packages of another release type are left alone, without a package.json", async () => {
  const { root, paths } = time();
  const { peerRanges, gate, candidate } = await plugins(root, [...paths, "crates/time"], { "crates/time": "rust" });
  const rust = { path: "crates/time", config: { releaseType: "rust" }, pullRequest: { updates: [], body: { releaseData: [] } } };
  const planned = await gate.run(await peerRanges.run([await candidate("packages/core", "fix: round once"), rust]));
  assert.deepEqual(planned.map((c) => c.path), ["packages/core", "crates/time"]);
});
