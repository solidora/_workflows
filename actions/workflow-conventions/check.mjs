// Runs from the caller's repository root and reads every .github/workflows/*.yml there.
//
// Shared = taken from a solidora repository whose name starts with "_" (solidora/_workflows,
// solidora/_shared-spec, ...). In the Actions log and the checks list, a shared step or job must
// read "[solidora/<repository>] ...", so it stands apart from the repository's own ones:
// - a step using a shared action, and a job calling a shared reusable workflow, carry the prefix;
// - a shared action of solidora/_workflows carries its canonical name below, the same everywhere;
// - a local step or job never carries a "[solidora/" prefix.
// Inside a shared repository itself, nothing is shared: its own steps keep plain names.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMap, isSeq, LineCounter, parseDocument } from "yaml";

// One name per shared action, wherever it runs.
const canonical = {
  "workflow-conventions": "Check workflow conventions",
  "workspace-conventions": "Check workspace conventions",
  "typescript-floor": "Check types on the TypeScript floor",
  "fallow-quality": "Analyze code quality (fallow)",
  "upload-codecov": "Upload coverage to Codecov",
  "tests-count-badge": "Update the tests count badge",
};

const dir = join(".github", "workflows");
const files = existsSync(dir) ? readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort() : [];
const escape = (text) => String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
let errors = 0;
let checked = 0;

// "solidora/_workflows/actions/x@sha" -> { repository: "_workflows", path: "actions/x" }
function shared(uses) {
  const match = /^solidora\/(_[\w.-]+)(?:\/([^@]*))?@/i.exec(String(uses ?? ""));
  return match ? { repository: match[1], path: match[2] ?? "" } : undefined;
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
    if (!from) {
      if (typeof name === "string" && name.startsWith("[solidora/")) {
        report(nameNode, `${what} "${name}" runs nothing shared: drop its "[solidora/...]" prefix`);
      }
      return;
    }
    const prefix = `[solidora/${from.repository}] `;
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

console.log(`Checked ${checked} jobs and steps in ${files.length} workflow file(s).`);
if (errors > 0) {
  console.log(`::error title=workflow-conventions::${errors} naming violation(s), see the annotations`);
  process.exit(1);
}
