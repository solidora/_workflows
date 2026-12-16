import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A throwaway workspace: { path: package.json fields }. Returns its root and package paths. */
export function workspace(packages) {
  const root = mkdtempSync(join(tmpdir(), "release-please-test-"));
  for (const [path, manifest] of Object.entries(packages)) {
    mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, path, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return { root, paths: Object.keys(packages) };
}

/** The part of release-please's Scm the node strategy reads, served from the fixture's files. */
export function fakeGitHub(root) {
  return {
    repository: { owner: "x", repo: "y", defaultBranch: "main" },
    async getFileContentsOnBranch(path) {
      const content = readFileSync(join(root, path), "utf8");
      return { sha: "0", content: Buffer.from(content).toString("base64"), parsedContent: content, mode: "100644" };
    },
    async findFilesByGlobAndRef() {
      return [];
    },
  };
}
