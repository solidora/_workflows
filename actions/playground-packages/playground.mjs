// The repository's own packages its playground asks for in a version npm does not have yet.
// Usage, from the repository root: node playground.mjs find, or node playground.mjs pack <paths>.
// Env: GITHUB_OUTPUT and RUNNER_TEMP (optional).

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PLAYGROUND = "playground/package.json";

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Whether npm has a version of `name` in `range`. Anything but a clear "no" from npm throws. */
export function isPublished(name, range, run = spawnSync) {
  const { status, stdout, error } = run("npm", ["view", `${name}@${range}`, "version", "--json"], { encoding: "utf8" });
  if (error) throw error;
  if (status === 0) return stdout.trim() !== "";
  const answer = stdout.trim() === "" ? undefined : JSON.parse(stdout).error;
  if (answer?.code === "E404") return false;
  throw new Error(`npm view ${name}@${range} failed: ${answer?.summary ?? `exit code ${status}`}`);
}

/**
 * Whether `range` (an exact version or a caret range) asks for `version` or the release right after
 * it. Any other version npm does not have is a mistake, which no release would ever fix.
 */
export function asksForNextRelease(range, version) {
  const [major, minor, patch] = version.split(".").map(Number);
  const next = [version, `${major}.${minor}.${patch + 1}`, `${major}.${minor + 1}.0`, `${major + 1}.0.0`];
  return next.includes(range.replace(/^\^/, ""));
}

/** The paths of the repository's packages the playground needs from this checkout. */
export function findUnpublished(root, published = isPublished) {
  const { dependencies = {} } = readJson(join(root, PLAYGROUND));
  return readdirSync(join(root, "packages"))
    .map((folder) => `packages/${folder}`)
    .filter((path) => existsSync(join(root, path, "package.json")))
    .filter((path) => {
      const { name, version } = readJson(join(root, path, "package.json"));
      const range = dependencies[name];
      if (range === undefined || published(name, range)) return false;
      if (asksForNextRelease(range, version)) return true;
      throw new Error(`${PLAYGROUND} asks for ${name} ${range}: npm doesn't have it, and it isn't the release after ${version}`);
    });
}

const vpPack = (directory, destination) =>
  execFileSync("vp", ["pm", "pack", "--pack-destination", destination], { cwd: directory, stdio: "ignore" });

/** Packs `paths` and makes the playground install the tarballs. Returns what each one replaced. */
export function usePacked(root, paths, pack = vpPack) {
  const manifest = readJson(join(root, PLAYGROUND));
  const replaced = paths.map((path) => {
    const { name } = readJson(join(root, path, "package.json"));
    const destination = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "playground-"));
    pack(join(root, path), destination);
    const range = manifest.dependencies[name];
    manifest.dependencies[name] = `file:${join(destination, readdirSync(destination)[0])}`;
    return { name, range };
  });
  writeFileSync(join(root, PLAYGROUND), `${JSON.stringify(manifest, null, 2)}\n`);
  return replaced;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, paths] = process.argv.slice(2);
  try {
    if (mode === "find") {
      const found = JSON.stringify(findUnpublished(process.cwd()));
      console.log(`paths=${found}`);
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `paths=${found}\n`);
    } else if (mode === "pack") {
      for (const { name, range } of usePacked(process.cwd(), JSON.parse(paths))) {
        console.log(
          `::notice file=${PLAYGROUND},title=Playground ahead of npm::${name} ${range} isn't on npm yet: checked against ` +
            "this commit's build. The online playground of this commit works once it is published.",
        );
      }
    } else {
      throw new Error(`mode must be find or pack, not "${mode}"`);
    }
  } catch (error) {
    console.log(`::error title=playground-packages::${error.message}`);
    process.exit(1);
  }
}
