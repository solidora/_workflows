// Validates the package paths to publish and splits them into the two publish stages.
// Env: PATHS (JSON array), TARGET_BRANCH, GITHUB_OUTPUT (optional).

import { appendFileSync } from "node:fs";
import { configFileFor, publishStages, readConfigPaths } from "../release-please/lib/graph.mjs";

function fail(message) {
  console.log(`::error title=publish-order::${message}`);
  process.exit(1);
}

let paths;
try {
  paths = JSON.parse(process.env.PATHS ?? "");
} catch {
  fail(`paths is not valid JSON: ${process.env.PATHS}`);
}
if (!Array.isArray(paths) || paths.length === 0) {
  fail(
    "nothing to publish: release-please reported a release but no released path. Re-run the release workflow " +
      'via workflow_dispatch with the released paths, e.g. ["packages/core"].',
  );
}

let stages;
try {
  stages = publishStages(process.cwd(), paths, readConfigPaths(process.cwd(), configFileFor(process.env.TARGET_BRANCH ?? "")));
} catch (error) {
  fail(error.message);
}
const outputs = { paths: JSON.stringify(paths), first: JSON.stringify(stages.first), rest: JSON.stringify(stages.rest) };
for (const [key, value] of Object.entries(outputs)) {
  console.log(`${key}=${value}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}
