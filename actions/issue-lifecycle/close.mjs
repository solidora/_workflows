import { LABEL, readPackages } from "./packages.mjs";

export async function run({ github, context, core }) {
  const releasedPaths = JSON.parse(process.env.RELEASED_PATHS || "[]");
  const packages = await readPackages({ github, context });
  const released = packages.filter(({ path }) => releasedPaths.includes(path));
  const releasedLabels = new Set(released.map(({ label }) => label));
  const packageLabels = new Set(packages.map(({ label }) => label));
  const releaseUrl = (tag) => `https://github.com/${context.repo.owner}/${context.repo.repo}/releases/tag/${encodeURIComponent(tag)}`;

  const issues = await github.paginate(github.rest.issues.listForRepo, { ...context.repo, labels: LABEL, state: "open" });
  for (const issue of issues) {
    const waitingFor = issue.labels.map(({ name }) => name).filter((name) => packageLabels.has(name));
    if (!waitingFor.every((name) => releasedLabels.has(name))) continue;
    const links = released
      .filter(({ label, tag }) => tag && (waitingFor.length === 0 || waitingFor.includes(label)))
      .map(({ tag }) => `[${tag}](${releaseUrl(tag)})`);
    try {
      await github.rest.issues.createComment({
        ...context.repo,
        issue_number: issue.number,
        body: links.length > 0 ? `Released in ${links.join(", ")}. Closing.` : "Released. Closing.",
      });
      await github.rest.issues.removeLabel({ ...context.repo, issue_number: issue.number, name: LABEL });
      await github.rest.issues.update({ ...context.repo, issue_number: issue.number, state: "closed" });
    } catch (error) {
      core.warning(`Failed to close issue #${issue.number}: ${error.message}`);
    }
  }
}
