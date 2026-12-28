import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Merge } from "release-please/build/src/plugins/merge.js";
import { PullRequestBody } from "release-please/build/src/util/pull-request-body.js";
import { PullRequestTitle } from "release-please/build/src/util/pull-request-title.js";
import { Version } from "release-please/build/src/version.js";
import { countPlaygroundCommits, PlaygroundVersions } from "../lib/playground.mjs";
import { fakeGitHub, workspace } from "./fixture.mjs";

const packages = {
  "packages/core": { name: "@x/time", version: "0.2.0" },
  "packages/adapter": { name: "@x/time-adapter", version: "0.2.0" },
  "packages/addon": { name: "@x/time-addon", version: "0.2.0" },
};
const playground = {
  name: "time-playground",
  dependencies: { "@x/time": "^0.2.0", "@x/time-adapter": "0.2.0", dayjs: "^1.8.0" },
};

const candidate = (path, version, releaseType = "node") => ({
  path,
  config: { releaseType },
  pullRequest: {
    title: PullRequestTitle.ofTargetBranch("main"),
    body: new PullRequestBody([]),
    updates: [],
    labels: [],
    headRefName: "release",
    version: Version.parse(version),
    draft: false,
  },
});

/** The playground's package.json in the release PR, after release-please's own merge step. */
async function playgroundAfter(root, candidates) {
  const args = [fakeGitHub(root), "main", {}];
  const [{ pullRequest }] = await new Merge(...args).run(await new PlaygroundVersions(...args, { root }).run(candidates));
  const updates = pullRequest.updates.filter((update) => update.path === "playground/package.json");
  assert.ok(updates.length <= 1);
  return updates[0]?.updater.updateContent(readFileSync(join(root, "playground/package.json"), "utf8"));
}

test("the playground asks for exactly the released versions; the rest of the file stays", async () => {
  const { root } = workspace({ ...packages, playground });
  const after = await playgroundAfter(root, [
    candidate("packages/core", "0.3.0"),
    candidate("packages/adapter", "0.2.1"),
    candidate("packages/addon", "0.3.0"),
  ]);
  const expected = { ...playground, dependencies: { "@x/time": "0.3.0", "@x/time-adapter": "0.2.1", dayjs: "^1.8.0" } };
  assert.equal(after, `${JSON.stringify(expected, null, 2)}\n`);
});

test("a release of packages the playground doesn't use leaves it alone", async () => {
  const { root } = workspace({ ...packages, playground });
  assert.equal(await playgroundAfter(root, [candidate("packages/addon", "0.3.0")]), undefined);
});

test("a repository without a playground, or a package of another release type, changes nothing", async () => {
  assert.equal(await playgroundAfter(workspace(packages).root, [candidate("packages/core", "0.3.0")]), undefined);
  const { root } = workspace({ ...packages, playground });
  assert.equal(await playgroundAfter(root, [candidate("crates/time", "0.3.0", "rust")]), undefined);
});

test("a commit of the playground counts as one of the package it is released with", async () => {
  const commits = [
    { sha: "1", files: ["playground/package.json", "README.md"] },
    { sha: "2", files: ["packages/addon/src/index.ts"] },
    { sha: "3", files: ["docs/playground/notes.md"] },
    { sha: "4" },
  ];
  const calls = [];
  const github = {
    async *mergeCommitIterator(...args) {
      calls.push(args);
      yield* commits;
    },
  };
  countPlaygroundCommits(github);
  const seen = [];
  for await (const commit of github.mergeCommitIterator("main", { maxResults: 5 })) seen.push(commit);
  assert.deepEqual(seen, [
    { sha: "1", files: ["playground/package.json", "README.md", "packages/core/playground"] },
    ...commits.slice(1),
  ]);
  assert.deepEqual(calls, [["main", { maxResults: 5 }]]);
});
