import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  contentProblem,
  declaredFiles,
  dependencyProblems,
  homepageProblem,
  parseArguments,
  peerRangeProblem,
  satisfiesCaret,
  workspaceDirs,
} from "../verify.mjs";

test("parseArguments collects allowed dependencies and the tarballs folder", () => {
  assert.deepEqual(parseArguments([]), { allowedDependencies: [], tarballs: undefined });
  assert.deepEqual(
    parseArguments(["--allow-dependency", "@solidora/core", "--tarballs", "out", "--allow-dependency", "x"]),
    { allowedDependencies: ["@solidora/core", "x"], tarballs: "out" },
  );
  assert.throws(() => parseArguments(["--tarballs"]), /incomplete argument "--tarballs"/);
  assert.throws(() => parseArguments(["--strict"]), /unknown or incomplete argument "--strict"/);
});

test("satisfiesCaret follows the leftmost non-zero component", () => {
  assert.equal(satisfiesCaret("3.9.9", "^3.1.0"), true);
  assert.equal(satisfiesCaret("4.0.0", "^3.1.0"), false);
  assert.equal(satisfiesCaret("3.0.9", "^3.1.0"), false);
  assert.equal(satisfiesCaret("0.5.9", "^0.5.1"), true);
  assert.equal(satisfiesCaret("0.6.0", "^0.5.1"), false);
  assert.equal(satisfiesCaret("0.0.3", "^0.0.3"), true);
  assert.equal(satisfiesCaret("0.0.4", "^0.0.3"), false);
  assert.equal(satisfiesCaret("1.0.0", ">=1"), undefined);
  assert.equal(satisfiesCaret("1.0.0", "^0.0.0"), undefined);
  assert.equal(satisfiesCaret("1.0.0-rc.1", "^1.0.0"), undefined);
});

test("peerRangeProblem accepts the current version, the next major and a range running ahead", () => {
  assert.equal(peerRangeProblem("^0.1.0", "0.1.0"), undefined);
  assert.equal(peerRangeProblem("^1.0.0", "0.1.0"), undefined);
  assert.equal(peerRangeProblem("^1.2.0", "1.1.0"), undefined);
  // Ahead on 0.x only within the caret: release-please moves such ranges in the release PR.
  assert.equal(peerRangeProblem("^0.2.0", "0.1.0"), `"^0.2.0" admits neither this repository's 0.1.0 nor 1.0.0`);
  assert.equal(peerRangeProblem("^0.1.0", "0.2.0"), `"^0.1.0" admits neither this repository's 0.2.0 nor 1.0.0`);
  assert.equal(peerRangeProblem("*", "0.1.0"), `"*" can't be read by this check - extend it`);
});

test("contentProblem allows dist, README, LICENSE and package.json only", () => {
  for (const path of ["package.json", "README.md", "LICENSE", "dist/index.mjs", "dist/sub/index.d.cts"]) {
    assert.equal(contentProblem(path), undefined, path);
  }
  assert.equal(contentProblem("dist/index.mjs.map"), "packs a source map: dist/index.mjs.map");
  assert.equal(contentProblem("src/index.ts"), "packs a source file: src/index.ts");
  assert.equal(contentProblem("dist/a.test.mjs"), "packs a test file: dist/a.test.mjs");
  assert.equal(contentProblem("tsconfig.build.json"), "packs a tsconfig: tsconfig.build.json");
  assert.equal(contentProblem(".env.local"), "packs a environment file: .env.local");
  assert.equal(contentProblem("vite.config.ts"), "packs a build config: vite.config.ts");
  assert.equal(contentProblem("CHANGELOG.md"), "packs an unexpected file: CHANGELOG.md");
});

test("dependencyProblems allows only the given dependencies and no optional ones", () => {
  assert.deepEqual(dependencyProblems({}, []), []);
  assert.deepEqual(dependencyProblems({ dependencies: { "@solidora/core": "^0.1.1" } }, ["@solidora/core"]), []);
  assert.deepEqual(dependencyProblems({ dependencies: { a: "1", "@solidora/core": "1" } }, ["@solidora/core"]), [
    "declares dependencies (a) - a published package may only depend on @solidora/core",
  ]);
  assert.deepEqual(dependencyProblems({ dependencies: { "@solidora/core": "1" }, optionalDependencies: { b: "1" } }, []), [
    "declares dependencies (@solidora/core) - a published package has no runtime dependency",
    "declares optionalDependencies (b) - a published package has none",
  ]);
});

test("homepageProblem accepts the website root only", () => {
  assert.equal(homepageProblem({ homepage: "https://solidora.github.io/" }), undefined);
  assert.equal(homepageProblem({}), 'has no homepage - set it to "https://solidora.github.io/"');
  assert.equal(
    homepageProblem({ homepage: "https://github.com/solidora/core-ts#readme" }),
    'has the homepage "https://github.com/solidora/core-ts#readme" - set it to "https://solidora.github.io/"',
  );
});

test("declaredFiles reads exports, main, types and typesVersions", () => {
  const files = declaredFiles({
    exports: {
      ".": { import: "./dist/index.mjs", require: "./dist/index.cjs" },
      "./sub": "./dist/sub.mjs",
      "./package.json": "./package.json",
    },
    main: "./dist/index.cjs",
    types: "./dist/index.d.cts",
    typesVersions: { "*": { sub: ["./dist/sub.d.cts"] } },
  });
  assert.deepEqual(
    [...files].sort(),
    ["./dist/index.cjs", "./dist/index.d.cts", "./dist/index.mjs", "./dist/sub.d.cts", "./dist/sub.mjs"],
  );
});

test("workspaceDirs expands folder/* patterns and keeps plain folders", () => {
  const root = mkdtempSync(join(tmpdir(), "verify-packages-test-"));
  try {
    mkdirSync(join(root, "packages", "a"), { recursive: true });
    mkdirSync(join(root, "packages", "b"), { recursive: true });
    writeFileSync(join(root, "packages", "file.txt"), "");
    writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*", "website", "tools/*"] }));
    assert.deepEqual(workspaceDirs(root).sort(), ["packages/a", "packages/b", "website"]);
    writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: { packages: ["website"] } }));
    assert.deepEqual(workspaceDirs(root), ["website"]);
    writeFileSync(join(root, "package.json"), "{}");
    assert.deepEqual(workspaceDirs(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
