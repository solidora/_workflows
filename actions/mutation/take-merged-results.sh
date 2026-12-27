#!/usr/bin/env bash
# Replaces the restored mutation results with those of the pull request that the current commit
# merged. Whatever goes wrong is only a notice: the results in place are still good.
set -uo pipefail

give_up() {
  echo "::notice title=Mutation results not reused::$1"
  exit 0
}

number=$(git log -1 --format=%s | sed -nE 's/.*\(#([0-9]+)\)$/\1/p')
[ -n "$number" ] || give_up "This commit is not the merge of a pull request."

HEAD_SHA=$(git ls-remote origin "refs/pull/$number/head" | cut -f1)
[ -n "$HEAD_SHA" ] || give_up "The last commit of pull request #$number was not found."
export HEAD_SHA

artifact=$(gh api "repos/$GITHUB_REPOSITORY/actions/artifacts?name=mutation-results&per_page=100" \
  --jq '[.artifacts[] | select(.expired | not) | .id as $id | .workflow_run
    | select(.head_sha == env.HEAD_SHA and .head_repository_id == .repository_id) | $id][0] // empty') \
  || give_up "The artifacts could not be listed."
[ -n "$artifact" ] || give_up "Pull request #$number left no results: its run did not finish, or is too old."

archive="$RUNNER_TEMP/mutation-results.zip"
gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$artifact/zip" > "$archive" \
  || give_up "The results of pull request #$number could not be downloaded. Does the caller grant 'actions: read'?"
unpacked=$(mktemp -d)
unzip -q "$archive" results.json dry-runs.json -d "$unpacked" \
  || give_up "The results of pull request #$number could not be unpacked."

mkdir -p .fallow/mutation
mv "$unpacked"/{results,dry-runs}.json .fallow/mutation/
echo "Starting from the results of pull request #$number."
