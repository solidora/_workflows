# @solidora/_workflows

Shared CI and release tooling for the Solidora repositories. This repository is intended for internal use only.

It is public because a public repository can't call a reusable workflow from a private one. GitHub requires reusable workflows to sit directly in `.github/workflows/`, so the language is the file name prefix (`ts-…`); workflows without a prefix work for any language.

## Versioning

Callers pin a major tag, `@v1`. A breaking change to inputs, outputs or behaviour gets a new major tag; anything else moves `v1` forward.

## Workflows

### `ts-attach-release-artifacts.yml`

Packs each released TypeScript package with `bun pm pack` (which rewrites `workspace:` ranges like the publish does) and attaches the `.tgz` to the package's GitHub release.

It expects a release-please monorepo built with Vite+, with one release per package tagged `<component>-v<version>` (component and separator are read from `release-please-config.json`). It checks out and builds the commit the caller runs on, so call it from the release run.

| Input | |
| --- | --- |
| `paths` | JSON array of released package paths, release-please's `paths_released` |

| Output | |
| --- | --- |
| `tags` | JSON array of the release tags that got a tarball |

### `notify-website.yml`

Sends a `notify-release` `repository_dispatch` with `{repo, tags}` to the website, which then regenerates the API reference for those releases from their attached files and redeploys.

| Input | |
| --- | --- |
| `tags` | JSON array of release tags. An empty array sends nothing. |
| `website` | Receiving repository, default `solidora/solidora.github.io` |

| Secret | |
| --- | --- |
| `token` | Token that may send `repository_dispatch` to the website (fine-grained, Contents read and write on that repo only). Stored as the org secret `WEBSITE_DISPATCH_TOKEN`. |

## Calling them

At the end of a release-please workflow, once the packages are published:

```yaml
  attach-release-artifacts:
    needs: [resolve-publish-targets, publish]
    if: ${{ !cancelled() && needs.publish.result == 'success' }}
    permissions:
      contents: write
    uses: solidora/_workflows/.github/workflows/ts-attach-release-artifacts.yml@v1
    with:
      paths: ${{ needs.resolve-publish-targets.outputs.paths }}

  notify-website:
    needs: attach-release-artifacts
    if: github.ref_name == 'main'
    uses: solidora/_workflows/.github/workflows/notify-website.yml@v1
    with:
      tags: ${{ needs.attach-release-artifacts.outputs.tags }}
    secrets:
      token: ${{ secrets.WEBSITE_DISPATCH_TOKEN }}
```

Provider repositories carry no documentation tooling: the website owns it.
