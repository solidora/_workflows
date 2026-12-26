import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { asksForNextRelease, findUnpublished, isPublished, usePacked } from "../playground.mjs";

function repository(t, dependencies) {
  const root = mkdtempSync(join(tmpdir(), "playground-test-"));
  t.after(() => rmSync(root, { recursive: true }));
  const write = (folder, manifest) => {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, "package.json"), JSON.stringify(manifest));
  };
  write("playground", { name: "playground", dependencies });
  write("packages/core", { name: "@solidora/time", version: "0.2.0" });
  write("packages/adapter-native", { name: "@solidora/time-adapter-native", version: "0.2.0" });
  mkdirSync(join(root, "packages/no-manifest"));
  return root;
}

test("isPublished tells a missing version from an npm failure", () => {
  const npm = (status, stdout) => () => ({ status, stdout });
  assert.equal(isPublished("x", "1.0.0", npm(0, '"1.0.0"\n')), true);
  assert.equal(isPublished("x", "1.0.0", npm(0, "")), false);
  assert.equal(isPublished("x", "1.0.0", npm(1, '{"error":{"code":"E404","summary":"No match"}}')), false);
  assert.throws(() => isPublished("x", "1.0.0", npm(1, '{"error":{"code":"ECONNREFUSED","summary":"no network"}}')), /no network/);
  assert.throws(() => isPublished("x", "1.0.0", npm(1, "")), /exit code 1/);
  assert.throws(() => isPublished("x", "1.0.0", () => ({ error: new Error("no npm") })), /no npm/);
});

test("asksForNextRelease accepts the current version and the release right after it", () => {
  for (const range of ["0.1.1", "^0.1.1", "0.1.2", "^0.2.0", "1.0.0"]) assert.equal(asksForNextRelease(range, "0.1.1"), true, range);
  for (const range of ["0.1.0", "0.1.22", "0.3.0", "2.0.0", "latest"]) assert.equal(asksForNextRelease(range, "0.1.1"), false, range);
});

test("findUnpublished lists only the repository's packages npm lacks", (t) => {
  const root = repository(t, { "@solidora/time": "0.2.1", "@solidora/time-adapter-native": "0.2.0", "@solidora/random": "9.9.9" });
  const asked = [];
  const published = (name, range) => {
    asked.push(name);
    return range === "0.2.0";
  };
  assert.deepEqual(findUnpublished(root, published), ["packages/core"]);
  assert.deepEqual(asked.toSorted(), ["@solidora/time", "@solidora/time-adapter-native"]);
});

test("findUnpublished refuses a version no next release has", (t) => {
  const root = repository(t, { "@solidora/time": "0.2.11" });
  assert.throws(() => findUnpublished(root, () => false), /asks for @solidora\/time 0\.2\.11: .* release after 0\.2\.0/);
});

test("usePacked points the playground at the tarballs and leaves the rest", (t) => {
  const root = repository(t, { "@solidora/time": "0.2.1", "@solidora/random": "0.3.0" });
  const pack = (directory, destination) => {
    assert.equal(directory, join(root, "packages/core"));
    writeFileSync(join(destination, "time.tgz"), "");
    t.after(() => rmSync(destination, { recursive: true }));
  };
  assert.deepEqual(usePacked(root, ["packages/core"], pack), [{ name: "@solidora/time", range: "0.2.1" }]);
  const { dependencies } = JSON.parse(readFileSync(join(root, "playground/package.json"), "utf8"));
  assert.match(dependencies["@solidora/time"], /^file:.*time\.tgz$/);
  assert.equal(dependencies["@solidora/random"], "0.3.0");
});
