import { strict as assert } from "node:assert";
import { test } from "node:test";
import { configFileFor, publishStages } from "../lib/graph.mjs";
import { workspace } from "./fixture.mjs";

const time = () =>
  workspace({
    "packages/core": { name: "@x/time", version: "0.1.0" },
    "packages/adapter": { name: "@x/time-adapter", version: "0.1.0", peerDependencies: { "@x/time": "^0.1.0" } },
    "packages/addon": { name: "@x/time-addon", version: "0.1.0", devDependencies: { "@x/time": "workspace:*" } },
    "packages/lone": { name: "@x/lone", version: "1.0.0" },
  });

test("hotfix branches use their own config", () => {
  assert.equal(configFileFor("main"), "release-please-config.json");
  assert.equal(configFileFor("hotfix/0.1"), "release-please-config.hotfix.json");
});

test("a released dependency publishes first, whatever field names it", () => {
  const { root, paths } = time();
  assert.deepEqual(publishStages(root, ["packages/adapter", "packages/core", "packages/addon"], paths), {
    first: ["packages/core"],
    rest: ["packages/adapter", "packages/addon"],
  });
});

test("a dependency that is not released does not order anything", () => {
  const { root, paths } = time();
  assert.deepEqual(publishStages(root, ["packages/adapter", "packages/lone"], paths), {
    first: [],
    rest: ["packages/adapter", "packages/lone"],
  });
});

test("a chain deeper than two stages fails", () => {
  const { root, paths } = workspace({
    a: { name: "a", version: "1.0.0" },
    b: { name: "b", version: "1.0.0", dependencies: { a: "^1.0.0" } },
    c: { name: "c", version: "1.0.0", peerDependencies: { b: "^1.0.0" } },
  });
  assert.throws(() => publishStages(root, ["a", "b", "c"], paths), /more than two publish stages/);
});

test("a cycle fails", () => {
  const { root, paths } = workspace({
    a: { name: "a", version: "1.0.0", dependencies: { b: "^1.0.0" } },
    b: { name: "b", version: "1.0.0", dependencies: { a: "^1.0.0" } },
  });
  assert.throws(() => publishStages(root, ["a", "b"], paths), /or a cycle/);
});

test("released paths must be config packages, each once", () => {
  const { root, paths } = time();
  assert.throws(() => publishStages(root, ["packages/core", "packages/core"], paths), /listed twice/);
  assert.throws(() => publishStages(root, ["packages/nope"], paths), /not a package of the release-please config/);
});
