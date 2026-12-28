export const LABEL = "awaiting-release";

const readJson = async ({ github, context }, path) => {
  const { data } = await github.rest.repos.getContent({ ...context.repo, path, ref: context.sha });
  return JSON.parse(Buffer.from(data.content, "base64").toString());
};

// The tag release-please gives a package version (its defaults unless the config overrides them).
export const tagOf = (config, pkg, component, version) => {
  if (!version) return undefined;
  const option = (name, fallback) => pkg[name] ?? config[name] ?? fallback;
  const v = option("include-v-in-tag", true) ? "v" : "";
  return option("include-component-in-tag", true) && component
    ? `${component}${option("tag-separator", "-")}${v}${version}`
    : `${v}${version}`;
};

// Whether a file belongs to the package at `path`. The online playground is released with the core
// package, whose README links to it: the published link opens the playground of its own release.
export const owns = (path, file) =>
  path === "." || file.startsWith(`${path}/`) || (path === "packages/core" && file.startsWith("playground/"));

// The release-please packages of the repository, at the commit being processed. Each package's
// label is its folder name ("core", "adapter-dayjs"); a root package (".") owns every file.
export async function readPackages(api) {
  const config = await readJson(api, "release-please-config.json");
  const manifest = await readJson(api, ".release-please-manifest.json").catch(() => ({}));
  return Object.entries(config.packages ?? {}).map(([path, pkg]) => {
    const component = pkg.component ?? config.component;
    return {
      path,
      label: path === "." ? (component ?? api.context.repo.repo) : path.split("/").pop(),
      title: pkg["package-name"] ?? component ?? path,
      tag: tagOf(config, pkg, component, manifest[path]),
      owns: (file) => owns(path, file),
    };
  });
}

export const ignoreExisting = async (create) => {
  try {
    await create();
  } catch (error) {
    if (error.status !== 422) throw error;
  }
};
