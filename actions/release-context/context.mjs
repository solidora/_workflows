// release-please opens its pull requests from branches named release-please--branches--<base>.
export const isReleaseBranch = (ref) => ref.startsWith("release-please--branches--");

export async function releaseContext({ github, context }) {
  const releasePr = isReleaseBranch(context.payload.pull_request?.head.ref ?? "");
  if (context.eventName !== "push") return { releasePr, releaseMerge: false };
  const { data } = await github.rest.repos.listPullRequestsAssociatedWithCommit({
    ...context.repo,
    commit_sha: context.sha,
  });
  return { releasePr, releaseMerge: data.some((pr) => pr.merged_at && isReleaseBranch(pr.head.ref)) };
}
