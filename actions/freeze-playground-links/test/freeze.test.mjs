import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { freezeLinks, freezePackage } from "../freeze.mjs";

const REPOSITORY = "solidora/identifier-ts";
const link = (ref, repository = REPOSITORY) =>
  `[Try it](https://stackblitz.com/github/${repository}/tree/${ref}/playground)`;

function repository(t, readme) {
  const root = mkdtempSync(join(tmpdir(), "freeze-"));
  t.after(() => rmSync(root, { recursive: true }));
  const write = (path, content) => writeFileSync(join(root, path), content);
  mkdirSync(join(root, "packages/core"), { recursive: true });
  write(
    "release-please-config.json",
    JSON.stringify({ "include-component-in-tag": true, packages: { "packages/core": { component: "identifier" } } }),
  );
  write("packages/core/package.json", JSON.stringify({ name: "@solidora/identifier", version: "0.1.2" }));
  if (readme !== undefined) write("packages/core/README.md", readme);
  return root;
}

test("freezeLinks changes every link to the repository's playground on main, and nothing else", () => {
  const others = `${link("main", "solidora/random-ts")} ${link("identifier-v0.1.0")} https://github.com/${REPOSITORY}/tree/main`;
  assert.equal(
    freezeLinks(`${link("main")} ${others} ${link("main")}`, REPOSITORY, "identifier-v0.1.2"),
    `${link("identifier-v0.1.2")} ${others} ${link("identifier-v0.1.2")}`,
  );
});

test("freezePackage writes the release tag into the package's README", (t) => {
  const root = repository(t, `# Title\n${link("main")}\n`);
  assert.equal(freezePackage(root, "packages/core", REPOSITORY), "identifier-v0.1.2");
  assert.equal(readFileSync(join(root, "packages/core/README.md"), "utf8"), `# Title\n${link("identifier-v0.1.2")}\n`);
});

test("freezePackage leaves a package without a link or a README alone", (t) => {
  assert.equal(freezePackage(repository(t, "# Title\n"), "packages/core", REPOSITORY), undefined);
  assert.equal(freezePackage(repository(t), "packages/core", REPOSITORY), undefined);
});

test("freezePackage refuses a path release-please does not manage", (t) => {
  assert.throws(() => freezePackage(repository(t), "packages/other", REPOSITORY), /packages\/other is not a package/);
});
