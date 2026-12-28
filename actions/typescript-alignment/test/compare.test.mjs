import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, compareVersions, lockedVersion, summary, withCaller } from "../compare.mjs";

test("reads the resolved version, not the declared range or a platform package", () => {
  const lockfile = [
    '        "typescript": "^7.0.2",',
    '    "@typescript/typescript-linux-x64": ["@typescript/typescript-linux-x64@7.1.3", "", {}, "sha512-a=="],',
    '    "typescript": ["typescript@7.1.2", "", { "bin": { "tsc": "bin/tsc" } }, "sha512-b=="],',
    '    "other/typescript": ["typescript@5.2.2", "", {}, "sha512-c=="],',
  ].join("\n");
  assert.equal(lockedVersion(lockfile), "7.1.2");
  assert.equal(lockedVersion('"packages": {}'), undefined);
});

test("orders versions by number, and a prerelease below its release", () => {
  const versions = ["7.1.2", "7.10.0", "7.9.0", "8.0.0-beta", "8.0.0", "7.1.10"];
  assert.deepEqual(versions.sort(compareVersions), ["7.1.2", "7.1.10", "7.9.0", "7.10.0", "8.0.0-beta", "8.0.0"]);
});

test("aligned repositories have no warning", () => {
  const { highest, rows } = compare([{ name: "a-ts", version: "7.1.2" }, { name: "b-ts", version: "7.1.2" }]);
  assert.equal(highest, "7.1.2");
  assert.ok(rows.every(([, ok]) => ok));
});

test("every repository below the highest version is reported", () => {
  const { rows } = compare([{ name: "a-ts", version: "7.0.2" }, { name: "b-ts", version: "7.1.2" }, { name: "c-ts", version: "7.1.1" }]);
  assert.deepEqual(rows.filter(([, ok]) => !ok), [
    ["a-ts", false, "7.0.2", "Behind 7.1.2"],
    ["c-ts", false, "7.1.1", "Behind 7.1.2"],
  ]);
});

test("an unreadable repository is reported without hiding the others", () => {
  const { highest, rows } = compare([{ name: "a-ts", error: "404" }, { name: "b-ts", version: "7.1.2" }, { name: "c-ts" }]);
  assert.equal(highest, "7.1.2");
  assert.deepEqual(rows.map(([, ok, , details]) => [ok, details]), [
    [false, "404"],
    [true, "Up to date with the others"],
    [false, "No TypeScript in its bun.lock"],
  ]);
});

test("the summary shows the highest version and marks who is behind", () => {
  const text = summary(compare([{ name: "a-ts", version: "7.0.2" }, { name: "b-ts", version: "7.1.2" }]));
  assert.match(text, /Highest version in use: \*\*7\.1\.2\*\*/);
  assert.match(text, /\| a-ts \| 7\.0\.2 \| ⚠️ \| Behind 7\.1\.2 \|/);
});

test("the caller counts at its checked-out version, so a bump is not reported behind", () => {
  const { rows } = compare(withCaller([{ name: "b-ts", version: "7.1.2" }, { name: "a-ts", version: "7.0.2" }], "a-ts", "7.1.2"));
  assert.deepEqual(rows.map(([name, ok]) => [name, ok]), [["a-ts", true], ["b-ts", true]]);
});
