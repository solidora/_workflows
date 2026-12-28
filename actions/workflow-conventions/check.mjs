// Runs from the caller's repository root and reads every .github/workflows/*.yml there.
//
// Shared = taken from a solidora repository whose name starts with "_" (solidora/_workflows,
// solidora/_shared-spec, ...). In the Actions log and the checks list, a shared step or job must
// read "<prefix> ...", the short prefix of its repository below, so it stands apart from the
// repository's own ones:
// - a step using a shared action, and a job calling a shared reusable workflow, carry the prefix;
// - a shared action of solidora/_workflows carries its canonical name below, the same everywhere;
// - a local step or job never carries any of these prefixes.
// Inside a shared repository itself, nothing is shared: its own steps keep plain names.
//
// Refs: solidora/_workflows is used at @main until its v1, so every merged change reaches the
// providers without a repin. Every other shared ref is a full commit SHA on that repository's
// main (so a re-run replays exactly, and the commit stays reachable once a squash-merged branch is
// deleted), and a repository pins one SHA per shared repository across all its workflows. Only a definite answer
// fails: a SHA GitHub does not know or that is off main. An unreachable API only warns, so a
// re-run of an old job never turns red for a GitHub hiccup.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMap, isSeq, LineCounter, parseDocument } from "yaml";

// The short prefix of each shared repository's steps and jobs.
const prefixes = {
  _workflows: "[shared]",
  "_shared-spec": "[spec]",
};

// One name per shared action, wherever it runs.
const canonical = {
  "workflow-conventions": "Check workflow conventions",
  "workspace-conventions": "Check workspace conventions",
  "typescript-floor": "Check types on the TypeScript floor",
  build: "Build",
  "restore-build": "Restore the build",
  "save-test-reports": "Save the test reports",
  "pack-release": "Pack the release",
  "verify-packages": "Verify the packages",
  fallow: "Run fallow",
  mutation: "Run mutation testing",
  "upload-codecov": "Upload coverage to Codecov",
  "tests-count-badge": "Update the tests count badge",
  "release-context": "Detect the release context",
  "issue-lifecycle": "Track issues through releases",
  "setup-ts": "Set up the TypeScript toolchain",
  "release-please": "Run release-please",
  "publish-order": "Plan the publish order",
  "dependency-audit": "Audit dependencies",
  "website-status": "Report the website status",
  "typescript-alignment": "Compare the TypeScript versions",
};

const dir = join(".github", "workflows");
const files = existsSync(dir) ? readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort() : [];
const escape = (text) => String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
let errors = 0;
let checked = 0;
// repository -> sha -> places it is pinned
const pins = new Map();

// Shared repositories used at a branch rather than a pinned SHA.
const followed = {
  _workflows: "main",
};

// "solidora/_workflows/actions/x@sha" -> { repository: "_workflows", path: "actions/x" }
function shared(uses) {
  const match = /^solidora\/(_[\w.-]+)(?:\/([^@]*))?@(\S+)$/i.exec(String(uses ?? ""));
  return match ? { repository: match[1], path: match[2] ?? "", ref: match[3] } : undefined;
}

for (const file of files) {
  const path = join(dir, file);
  const lineCounter = new LineCounter();
  const document = parseDocument(readFileSync(path, "utf8"), { lineCounter });
  if (document.errors.length > 0) {
    for (const error of document.errors) {
      console.log(`::error file=${path},line=${error.linePos?.[0]?.line ?? 1},title=workflow-conventions::${escape(error.message)}`);
      errors++;
    }
    continue;
  }
  const lineOf = (node) => (node?.range ? lineCounter.linePos(node.range[0]).line : 1);
  const report = (node, message) => {
    console.log(`::error file=${path},line=${lineOf(node)},title=workflow-conventions::${escape(message)}`);
    errors++;
  };

  function checkName(owner, what, uses, expected) {
    const nameNode = owner.get("name", true);
    const name = nameNode?.value;
    const from = shared(uses);
    checked++;
    if (from) {
      const usesNode = owner.get("uses", true);
      const branch = followed[from.repository];
      if (branch) {
        if (from.ref !== branch) report(usesNode, `${what} uses solidora/${from.repository} at "${from.ref}": use @${branch}, so every merged change applies without a repin`);
      } else if (!/^[0-9a-f]{40}$/.test(from.ref)) {
        report(usesNode, `${what} pins solidora/${from.repository} at "${from.ref}": pin a full commit SHA, so a re-run replays the same code`);
      } else {
        if (!pins.has(from.repository)) pins.set(from.repository, new Map());
        const places = pins.get(from.repository);
        if (!places.has(from.ref)) places.set(from.ref, []);
        places.get(from.ref).push({ path, line: lineOf(usesNode), what });
      }
    }
    if (!from) {
      // "[solidora/" is the former prefix: flagged too, so a leftover cannot pass for a local name.
      const taken = typeof name === "string" && [...Object.values(prefixes).map((p) => `${p} `), "[solidora/"].find((p) => name.startsWith(p));
      if (taken) report(nameNode, `${what} "${name}" runs nothing shared: drop its "${taken.trim()}" prefix`);
      return;
    }
    if (!(from.repository in prefixes)) {
      report(owner, `${what} uses solidora/${from.repository}, which has no prefix yet: declare one in solidora/_workflows actions/workflow-conventions`);
      return;
    }
    const prefix = `${prefixes[from.repository]} `;
    const wanted = expected ? `${prefix}${expected}` : undefined;
    if (typeof name !== "string") {
      report(owner, `${what} using ${uses} needs a name${wanted ? `: "${wanted}"` : ` starting with "${prefix}"`}`);
    } else if (wanted && name !== wanted) {
      report(nameNode, `${what} using ${from.path} must be named "${wanted}", not "${name}"`);
    } else if (!name.startsWith(prefix) || name.length === prefix.length) {
      report(nameNode, `${what} "${name}" uses ${uses}: its name must start with "${prefix}"`);
    }
  }

  const jobs = document.get("jobs", true);
  if (!isMap(jobs)) continue;
  for (const { key, value: job } of jobs.items) {
    if (!isMap(job)) continue;
    const uses = job.get("uses");
    checkName(job, `job ${key.value}`, uses);
    const steps = job.get("steps", true);
    if (!isSeq(steps)) continue;
    steps.items.forEach((step, index) => {
      if (!isMap(step)) return;
      const stepUses = step.get("uses");
      const from = shared(stepUses);
      const action = from?.repository === "_workflows" && /^actions\/([\w-]+)$/.exec(from.path)?.[1];
      if (action && !(action in canonical)) {
        report(step, `${action} has no canonical name yet: declare one in solidora/_workflows actions/workflow-conventions`);
        return;
      }
      checkName(step, `step ${index + 1} of job ${key.value}`, stepUses, action ? canonical[action] : undefined);
    });
  }
}

const annotate = (level, { path, line }, message) =>
  console.log(`::${level} file=${path},line=${line},title=workflow-conventions::${escape(message)}`);
const token = process.env.GITHUB_TOKEN;
for (const [repository, shas] of pins) {
  if (shas.size > 1) {
    // Flag the odd ones out: the pins that differ from the SHA most of them use.
    const counts = [...shas].map(([sha, places]) => [sha, places.length]).sort((a, b) => b[1] - a[1]);
    const majority = counts[0][1] > counts[1][1] ? counts[0][0] : undefined;
    for (const [sha, places] of shas) {
      if (sha === majority) continue;
      const others = [...shas.keys()].filter((other) => other !== sha).map((other) => other.slice(0, 7)).join(", ");
      for (const place of places) annotate("error", place, `pins solidora/${repository} at ${sha.slice(0, 7)} while other pins use ${others}: pin one SHA everywhere`);
      errors += places.length;
    }
  }
  for (const [sha, places] of shas) {
    let verdict;
    try {
      const response = await fetch(`https://api.github.com/repos/solidora/${repository}/compare/main...${sha}`, {
        headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 404) verdict = ["error", `solidora/${repository} has no commit ${sha}`];
      else if (!response.ok) verdict = ["warning", `could not check solidora/${repository}@${sha.slice(0, 7)} is on main: GitHub answered ${response.status}`];
      else {
        const { status } = await response.json();
        if (status !== "behind" && status !== "identical") {
          verdict = ["error", `solidora/${repository}@${sha.slice(0, 7)} is not on its main (${status}): pin a commit of main, e.g. the squash commit of the merged PR`];
        }
      }
    } catch (error) {
      verdict = ["warning", `could not check solidora/${repository}@${sha.slice(0, 7)} is on main: ${error.message}`];
    }
    if (!verdict) continue;
    for (const place of places) annotate(verdict[0], place, verdict[1]);
    if (verdict[0] === "error") errors += places.length;
  }
}

const pinned = [...pins].map(([repository, shas]) => `solidora/${repository}@${[...shas.keys()].map((s) => s.slice(0, 7)).join("|")}`);
for (const [repository, branch] of Object.entries(followed)) pinned.push(`solidora/${repository}@${branch}`);
console.log(`Checked ${checked} jobs and steps in ${files.length} workflow file(s); pins: ${pinned.join(", ") || "none"}.`);
if (errors > 0) {
  console.log(`::error title=workflow-conventions::${errors} violation(s), see the annotations`);
  process.exit(1);
}
