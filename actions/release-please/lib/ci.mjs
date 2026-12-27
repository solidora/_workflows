// Holds a release back until the CI of its commit passed: a tag and a GitHub release are public at
// once, and a package follows within minutes, long before the mutation tests end.
//
// CI is every workflow the push of that commit started, except the release workflow itself. One of
// them has to be push.yml, so that a run GitHub has not created yet is not taken for a passed one.

const CI_WORKFLOW = ".github/workflows/push.yml";
const PASSED = ["success", "neutral", "skipped"];

const minute = 60_000;

// The latest state of `runs`, as GitHub's "list workflow runs" returns them.
export function ciState(runs, releaseWorkflowPath) {
  const ci = runs.filter((run) => run.path !== releaseWorkflowPath);
  const failed = ci.filter((run) => run.status === "completed" && !PASSED.includes(run.conclusion));
  const running = ci.filter((run) => run.status !== "completed");
  const started = ci.some((run) => run.path === CI_WORKFLOW);
  return { failed, running, started, passed: started && failed.length === 0 && running.length === 0 };
}

// Resolves once CI passed. Throws when a workflow did not pass, when push.yml never starts, or when
// CI is not over in time. `listRuns` may fail now and then: GitHub hiccups must not stop a release.
export async function waitForCi({
  listRuns,
  releaseWorkflowPath,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  log = console.log,
  interval = minute / 2,
  startLimit = 5 * minute,
  limit = 120 * minute,
}) {
  const start = now();
  let last;
  for (;;) {
    let state;
    let status;
    try {
      state = ciState(await listRuns(), releaseWorkflowPath);
      status = state.running.length > 0 ? `waiting for ${state.running.map((run) => run.name).join(", ")}` : "waiting for push.yml to start";
    } catch (error) {
      status = `the workflow runs could not be read: ${error.message}`;
    }
    if (state?.failed.length > 0) {
      const runs = state.failed.map((run) => `${run.name} (${run.conclusion}): ${run.html_url}`).join(", ");
      throw new Error(`Nothing was released, because CI did not pass on this commit. ${runs}. Re-run it, then this workflow; or push a fix, which releases once its own CI passed.`);
    }
    if (state?.passed) {
      log("CI passed on this commit.");
      return;
    }
    const elapsed = now() - start;
    if (state && !state.started && elapsed >= startLimit) {
      throw new Error(`Nothing was released, because ${CI_WORKFLOW} did not run on this commit.`);
    }
    if (elapsed >= limit) {
      throw new Error(`Nothing was released, because CI was not over after ${limit / minute} minutes (${status}). Re-run this workflow once it is.`);
    }
    if (status !== last) log(`A release is ready: ${status}.`);
    last = status;
    await sleep(interval);
  }
}

// The runs started by the push of `sha` to `branch`. The workflow token needs no permission for it
// in a public repository.
export async function pushRuns({ apiUrl, repository, branch, sha, token }) {
  const query = new URLSearchParams({ head_sha: sha, branch, event: "push", per_page: "100" });
  const response = await fetch(`${apiUrl}/repos/${repository}/actions/runs?${query}`, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(minute / 2),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  return (await response.json()).workflow_runs;
}
