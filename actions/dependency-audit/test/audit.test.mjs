import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { annotations, classify, parseDetails, summary } from "../audit.mjs";

const fixture = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const head = { advisories: JSON.parse(fixture("head.json")), text: fixture("head.txt") };
const base = { advisories: JSON.parse(fixture("base.json")), text: "" };
const empty = { advisories: {}, text: "" };

test("parseDetails reads the installed versions and dependency paths", () => {
  const details = parseDetails(head.text);
  assert.deepEqual(details.get("cross-spawn"), {
    versions: ["7.1.0"],
    paths: ["workspace:website > jest > @jest/core > jest-changed-files > execa > cross-spawn"],
  });
  assert.equal(details.get("minimatch").paths.length, 2);
  assert.deepEqual(details.get("semver").versions.length, 2);
});

test("advisories already on the base are existing, report only", () => {
  const rows = classify(head, base);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => row.status === "existing"));
  assert.deepEqual(
    rows.map((row) => row.severity),
    ["high", "moderate", "low"],
  );
  const lines = annotations(rows);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^::warning title=3 existing advisories%2C report only::cross-spawn \(high\)/);
  assert.match(summary(rows), /introduces no advisory; 3 already on the base \(report only\)/);
  assert.match(summary(rows, "abc1234"), /3 already on the base \(abc1234\) \(report only\)/);
});

test("advisories missing from the base are new and come first", () => {
  const rows = classify(head, empty);
  assert.ok(rows.every((row) => row.status === "new"));
  const lines = annotations(rows);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^::error title=New high advisory in cross-spawn::/);
  assert.match(summary(rows), /introduces 3 advisories; 0 already on the base/);

  const mixed = classify(head, { advisories: { semver: JSON.parse(fixture("head.json")).semver }, text: "" });
  assert.deepEqual(
    mixed.map((row) => `${row.status} ${row.name}`),
    ["new cross-spawn", "new minimatch", "existing semver"],
  );
});

test("the summary is a table with one row per advisory", () => {
  const report = summary(classify(head, base));
  assert.match(report, /^### Dependency audit\n/);
  assert.match(report, /\| Status \| Severity \| Package \| Advisory \| Introduced via \|/);
  assert.match(report, /\| existing \| high \| cross-spawn 7\.1\.0 \| \[GHSA-w3gc-668g-rf8f\]\(/);
  assert.match(report, /minimatch<br>workspace:/);
});

test("an empty tree says so, without annotations", () => {
  const rows = classify(empty, base);
  assert.deepEqual(rows, []);
  assert.deepEqual(annotations(rows), []);
  assert.equal(summary(rows), "### Dependency audit\n\nNo known advisories in the dependency tree.\n");
});
