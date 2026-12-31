import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../check.mjs", import.meta.url));

/** Runs the check on a repository with one package, correct but for what the test gives. */
function checkPackage(t, { name, keywords }) {
  const root = mkdtempSync(join(tmpdir(), "conventions-test-"));
  t.after(() => rmSync(root, { recursive: true }));
  const engines = { node: ">=20.4.0", bun: ">=1.1.27", deno: ">=1.43" };
  mkdirSync(join(root, "packages/one"), { recursive: true });
  writeFileSync(join(root, "packages/one/package.json"), JSON.stringify({ name, version: "0.1.0", private: false, keywords, engines }));
  writeFileSync(join(root, "packages/one/README.md"), `# ${name}\n`);
  writeFileSync(join(root, "release-please-config.json"), JSON.stringify({ packages: { "packages/one": {} } }));
  const { status, stdout } = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8" });
  return { status, missing: stdout.match(/keywords lack "(.*)"/)?.[1] };
}

for (const [name, subject] of [
  ["@solidora/time", "time"],
  ["@solidora/time-adapter-dayjs", "dayjs"],
  ["@solidora/time-adapter-date-fns", "date-fns"],
  ["@solidora/web-page", "web-page"],
  ["@solidora/web-page-addon-compat", "compat"],
]) {
  test(`the keywords of ${name} need "${subject}"`, (t) => {
    assert.deepEqual(checkPackage(t, { name, keywords: ["testing", subject] }), { status: 0, missing: undefined });
    assert.deepEqual(checkPackage(t, { name, keywords: ["testing"] }), { status: 1, missing: subject });
  });
}
