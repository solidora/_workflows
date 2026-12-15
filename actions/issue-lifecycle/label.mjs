import { isReleaseBranch } from "../release-context/context.mjs";
import { ignoreExisting, LABEL, readPackages } from "./packages.mjs";

const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)\b/gi;

const CLOSING_ISSUES = `
  query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        closingIssuesReferences(first: 50, after: $cursor) {
          nodes { number repository { owner { login } name } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

const filesOf = (files) => files.flatMap(({ filename, previous_filename }) => [filename, previous_filename].filter(Boolean));

// Issue number -> what fixed it and the packages the fix touches.
async function collectFixes({ github, context }, packages) {
  const fixes = new Map();
  const addFix = (issueNumber, fixedBy, files) => {
    const fix = fixes.get(issueNumber) ?? { fixedBy: [], packages: new Set() };
    fix.fixedBy.push(fixedBy);
    for (const pkg of packages) if (files.some(pkg.owns)) fix.packages.add(pkg.label);
    fixes.set(issueNumber, fix);
  };

  // Pushed commits: "fixes #12" in a commit message (direct pushes, squash messages).
  for (const commit of context.payload.commits ?? []) {
    const issueNumbers = [...commit.message.matchAll(CLOSING)].map(([, number]) => Number(number));
    if (issueNumbers.length === 0) continue;
    const files = filesOf(await github.paginate(github.rest.repos.getCommit, { ...context.repo, ref: commit.id }, ({ data }) => data.files));
    for (const issueNumber of issueNumbers) addFix(issueNumber, commit.id.slice(0, 7), files);
  }

  // A merged pull request: the issues it links as closed by it.
  const prNumber = context.payload.pull_request?.number;
  if (context.eventName === "pull_request" && prNumber) {
    const files = filesOf(await github.paginate(github.rest.pulls.listFiles, { ...context.repo, pull_number: prNumber }));
    let cursor = null;
    let hasNextPage = true;
    while (hasNextPage) {
      const result = await github.graphql(CLOSING_ISSUES, { ...context.repo, number: prNumber, cursor });
      const { nodes, pageInfo } = result.repository.pullRequest.closingIssuesReferences;
      for (const node of nodes) {
        if (node.repository.owner.login === context.repo.owner && node.repository.name === context.repo.repo) {
          addFix(node.number, `#${prNumber}`, files);
        }
      }
      ({ hasNextPage, endCursor: cursor } = pageInfo);
    }
  }
  return fixes;
}

export async function run({ github, context, core }) {
  // A release pull request only bumps versions: it fixes nothing by itself.
  if (isReleaseBranch(context.payload.pull_request?.head.ref ?? "")) return;

  const api = { github, context };
  const packages = await readPackages(api);
  const packageLabels = packages.map(({ label }) => label);
  const fixes = await collectFixes(api, packages);
  if (fixes.size === 0) return;

  await ignoreExisting(() =>
    github.rest.issues.createLabel({ ...context.repo, name: LABEL, color: "fbca04", description: "Fix merged, not yet released" }),
  );

  for (const [issueNumber, fix] of fixes) {
    try {
      await labelIssue(api, packages, packageLabels, issueNumber, fix);
    } catch (error) {
      // One problematic issue must not block the others.
      core.warning(`Failed to label issue #${issueNumber}: ${error.message}`);
    }
  }
}

async function labelIssue({ github, context }, packages, packageLabels, issueNumber, { fixedBy, packages: touched }) {
  const { data: issue } = await github.rest.issues.get({ ...context.repo, issue_number: issueNumber });
  if (issue.state !== "open") return;
  const labels = issue.labels.map(({ name }) => name);
  const comment = (body) => github.rest.issues.createComment({ ...context.repo, issue_number: issueNumber, body });

  // Nothing will ever release a fix outside the released packages.
  if (touched.size === 0 && !labels.some((name) => name === LABEL || packageLabels.includes(name))) {
    await comment(`Fixed by ${fixedBy.join(", ")}. No package release needed. Closing.`);
    await github.rest.issues.update({ ...context.repo, issue_number: issueNumber, state: "closed" });
    return;
  }

  for (const pkg of packages.filter(({ label }) => touched.has(label))) {
    await ignoreExisting(() => github.rest.issues.createLabel({ ...context.repo, name: pkg.label, description: pkg.title }));
  }
  if (!labels.includes(LABEL)) await comment(`Fixed by ${fixedBy.join(", ")}. This issue will be closed once released.`);
  await github.rest.issues.addLabels({ ...context.repo, issue_number: issueNumber, labels: [LABEL, ...touched] });
}
