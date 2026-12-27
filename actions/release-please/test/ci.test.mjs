import { strict as assert } from "node:assert";
import { test } from "node:test";
import { waitForCi } from "../lib/ci.mjs";

const release = ".github/workflows/release-please.yml";
const run = (file, status, conclusion = null) => ({
  name: file,
  path: `.github/workflows/${file}.yml`,
  status,
  conclusion,
  html_url: `https://example.com/${file}`,
});
const releasing = run("release-please", "in_progress");

// Answers each check with the next of `answers`, the last one forever, on a clock that only
// `sleep` moves.
function wait(...answers) {
  let time = 0;
  let checks = 0;
  const done = waitForCi({
    listRuns: async () => {
      const answer = answers[Math.min(checks++, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    releaseWorkflowPath: release,
    sleep: async (ms) => void (time += ms),
    now: () => time,
    log: () => {},
  });
  return { done, checks: () => checks, minutes: () => time / 60_000 };
}

test("releases once every workflow of the commit passed", async () => {
  const push = run("push", "completed", "success");
  const waiting = wait(
    [releasing, run("push", "in_progress"), run("codspeed", "completed", "success")],
    [releasing, push, run("codspeed", "queued")],
    [releasing, push, run("codspeed", "completed", "skipped")],
  );
  await waiting.done;
  assert.equal(waiting.checks(), 3);
});

for (const conclusion of ["failure", "cancelled", "timed_out"]) {
  test(`refuses the release when a workflow ends as ${conclusion}, without waiting for the others`, async () => {
    const waiting = wait([releasing, run("push", "completed", conclusion), run("codspeed", "in_progress")]);
    await assert.rejects(waiting.done, new RegExp(`Nothing was released.*push \\(${conclusion}\\): https://example.com/push`));
    assert.equal(waiting.checks(), 1);
  });
}

test("does not take a push.yml that has not started yet for a passed one", async () => {
  const codspeed = run("codspeed", "completed", "success");
  const waiting = wait([releasing, codspeed], [releasing, codspeed, run("push", "completed", "success")]);
  await waiting.done;
  assert.equal(waiting.checks(), 2);
});

test("refuses the release when push.yml never starts", async () => {
  const waiting = wait([releasing]);
  await assert.rejects(waiting.done, /push\.yml did not run on this commit/);
  assert.equal(waiting.minutes(), 5);
});

test("ignores another run of the release workflow, which waits for this one", async () => {
  await wait([releasing, run("release-please", "queued"), run("push", "completed", "success")]).done;
});

test("goes on after a failed request, and gives up at the time limit", async () => {
  await wait(new Error("502"), [run("push", "completed", "success")]).done;
  const waiting = wait(new Error("502"));
  await assert.rejects(waiting.done, /not over after 120 minutes .*502/);
});
