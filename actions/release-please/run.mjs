// Runs release-please like googleapis/release-please-action, with the plugins of lib/ added: peer
// ranges and the playground follow the release, and a fix in the playground makes one. Creates the
// GitHub releases of a merged release PR once CI passed on this commit, then opens or updates the
// release PR. With DRY_RUN=true, prints the planned release PR instead and changes nothing.
//
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, TARGET_BRANCH, GITHUB_OUTPUT (optional), DRY_RUN, and the
// GITHUB_API_URL, GITHUB_SHA and GITHUB_WORKFLOW_REF every workflow run has.

import { appendFileSync } from "node:fs";
import releasePlease from "release-please";
import { pushRuns, waitForCi } from "./lib/ci.mjs";
import { configFileFor } from "./lib/graph.mjs";
import { PeerRanges, PeerRangesGate } from "./lib/peer-ranges.mjs";
import { countPlaygroundCommits, PlaygroundVersions } from "./lib/playground.mjs";

const { GitHub, Manifest, VERSION } = releasePlease;
const MANIFEST_FILE = ".release-please-manifest.json";

const branch = process.env.TARGET_BRANCH;
const [owner, repo] = (process.env.GITHUB_REPOSITORY ?? "").split("/");
const dryRun = process.env.DRY_RUN === "true";
if (!branch || !owner || !repo || !process.env.GITHUB_TOKEN) {
  throw new Error("GITHUB_TOKEN, GITHUB_REPOSITORY and TARGET_BRANCH are required");
}
const configFile = configFileFor(branch);

function output(key, value) {
  console.log(`${key}=${value}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

console.log(`release-please ${VERSION} on ${owner}/${repo}@${branch} with ${configFile}`);
const github = await GitHub.create({ owner, repo, token: process.env.GITHUB_TOKEN, defaultBranch: branch });
countPlaygroundCommits(github);
const load = async () => {
  const manifest = await Manifest.fromManifest(github, branch, configFile, MANIFEST_FILE);
  const options = { root: process.cwd(), manifestPath: MANIFEST_FILE, labels: manifest.labels };
  // Before release-please's merge step, which buildPullRequests adds after these.
  manifest.plugins.push(
    new PeerRanges(github, branch, manifest.repositoryConfig, options),
    new PeerRangesGate(github, branch, manifest.repositoryConfig, options),
    new PlaygroundVersions(github, branch, manifest.repositoryConfig, options),
  );
  return manifest;
};

if (dryRun) {
  for (const pullRequest of await (await load()).buildPullRequests()) {
    console.log(`\n# ${pullRequest.title.toString()}\n\n${pullRequest.body.toString()}`);
    for (const update of pullRequest.updates) console.log(`- ${update.path}`);
  }
} else {
  // Only a release waits: without one, the release PR is refreshed right away.
  if ((await (await load()).buildReleases()).length > 0) {
    const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_TOKEN, GITHUB_WORKFLOW_REF } = process.env;
    await waitForCi({
      listRuns: () => pushRuns({ apiUrl: GITHUB_API_URL, repository: GITHUB_REPOSITORY, branch, sha: GITHUB_SHA, token: GITHUB_TOKEN }),
      // "owner/repo/.github/workflows/release-please.yml@refs/heads/main"
      releaseWorkflowPath: GITHUB_WORKFLOW_REF.split("@")[0].split("/").slice(2).join("/"),
    });
  }
  const releases = (await (await load()).createReleases()).filter(Boolean);
  output("releases_created", releases.length > 0);
  output("paths_released", JSON.stringify(releases.map((release) => release.path || ".")));
  const pullRequests = (await (await load()).createPullRequests()).filter(Boolean);
  output("prs_created", pullRequests.length > 0);
}
