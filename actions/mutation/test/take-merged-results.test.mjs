import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "..", "take-merged-results.sh");

/** Runs the script on a commit with this subject, with fake `gh` and `git ls-remote` answers. */
function take(subject, artifact = {}) {
  const directory = mkdtempSync(join(tmpdir(), "take-merged-results-"));
  const run = (command, args, options) =>
    execFileSync(command, args, { cwd: directory, encoding: "utf8", ...options });
  const write = (path, content) => writeFileSync(join(directory, path), content);

  run("git", ["init", "--quiet", "--initial-branch=main"]);
  const author = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
  const commit = [...author, "commit", "--quiet", "--allow-empty"];
  run("git", [...commit, "--message", "head of the pull request"]);
  const head = run("git", ["rev-parse", "HEAD"]).trim();
  run("git", ["update-ref", "refs/pull/7/head", head]);
  run("git", ["remote", "add", "origin", directory]);
  run("git", [...commit, "--message", subject]);

  mkdirSync(join(directory, ".fallow/mutation"), { recursive: true });
  write(".fallow/mutation/results.json", "main");
  write("results.json", "pull request");
  write("dry-runs.json", "pull request");
  run("zip", ["--quiet", "results.zip", "results.json", "dry-runs.json"]);

  const { head_sha = head, head_repository_id = 1, expired = false } = artifact;
  const workflow_run = { head_sha, head_repository_id, repository_id: 1 };
  write("artifacts.json", JSON.stringify({ artifacts: [{ id: 42, expired, workflow_run }] }));
  mkdirSync(join(directory, "bin"));
  write(
    "bin/gh",
    `#!/usr/bin/env bash
case "$2" in
  */artifacts/42/zip) cat "${directory}/results.zip" ;;
  *) jq -r "$4" "${directory}/artifacts.json" ;;
esac`,
  );
  chmodSync(join(directory, "bin/gh"), 0o755);

  const output = run("bash", [script], {
    env: {
      ...process.env,
      PATH: join(directory, "bin") + delimiter + process.env.PATH,
      GITHUB_REPOSITORY: "solidora/example",
      RUNNER_TEMP: directory,
    },
  });
  const results = readFileSync(join(directory, ".fallow/mutation/results.json"), "utf8");
  return { output, results };
}

test("takes the results of the merged pull request", () => {
  assert.equal(take("feat: something (#7)").results, "pull request");
});

for (const [name, subject, artifact] of [
  ["a commit that merges nothing", "feat: something", {}],
  ["an unknown pull request", "feat: something (#8)", {}],
  ["the results of an earlier commit", "feat: something (#7)", { head_sha: "0".repeat(40) }],
  ["the results of a fork", "feat: something (#7)", { head_repository_id: 2 }],
  ["expired results", "feat: something (#7)", { expired: true }],
]) {
  test(`keeps main's own results for ${name}`, () => {
    const { output, results } = take(subject, artifact);
    assert.equal(results, "main");
    assert.match(output, /^::notice /);
  });
}
