import assert from "node:assert/strict";
import { test } from "node:test";
import { rows, summary } from "../status.mjs";

const done = { status: "completed" };
const jobs = (generate, deploy) => [
  { name: "generate", conclusion: generate },
  { name: "deploy / build", conclusion: deploy === "failure" ? "success" : deploy },
  { name: "deploy / deploy", conclusion: deploy },
];
const status = (warnings = []) => ({
  repo: "cryptography-ts",
  path: "/typescript/cryptography/",
  packages: [{ name: "@solidora/cryptography", version: "0.1.0" }],
  warnings,
});

test("everything fine", () => {
  assert.deepEqual(rows(done, jobs("success", "success"), status()), [
    ["API pages", true, "@solidora/cryptography 0.1.0"],
    ["Guide", true, "/typescript/cryptography/"],
    ["Deploy", true, "Deployed"],
  ]);
});

test("a missing guide is a warning row instead of the guide row", () => {
  const message = "No guide at /typescript/cryptography/: the site shows the API reference only.";
  assert.deepEqual(rows(done, jobs("success", "success"), status([{ check: "Guide", message }])), [
    ["API pages", true, "@solidora/cryptography 0.1.0"],
    ["Guide", false, message],
    ["Deploy", true, "Deployed"],
  ]);
});

test("a failed deploy is reported", () => {
  assert.deepEqual(rows(done, jobs("success", "failure"), status()).at(-1), ["Deploy", false, "Deploy failure"]);
});

test("a failed generation is reported, with the deploy it skipped", () => {
  assert.deepEqual(rows(done, jobs("failure", "skipped"), undefined), [
    ["API pages", false, "Generation failure"],
    ["Deploy", false, "Deploy skipped"],
  ]);
});

test("an older site without a status file", () => {
  assert.deepEqual(rows(done, jobs("success", "success"), undefined)[0], ["API pages", false, "Generated, but the run left no website-status file"]);
});

test("a run still going when the wait ends", () => {
  assert.deepEqual(rows({ status: "in_progress" }, [], undefined), [["Website run", false, "Still in_progress when the wait ended"]]);
});

test("summary table escapes pipes and marks warnings", () => {
  const text = summary([["Guide", false, "a | b"]], "https://example.test/run");
  assert.match(text, /\| Guide \| ⚠️ \| a \\\| b \|/);
  assert.match(text, /\[website run\]\(https:\/\/example\.test\/run\)/);
});
