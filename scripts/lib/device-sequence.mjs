// The device lane's validator for a scenario sequence (ADR-0106, update
// 2026-11-28): flows/NN-<slug>.seq.yaml, which a scenario session writes when
// a check needs app state to carry from one flow to the next, or needs a
// host-side probe between flows (device-probes.mjs). Pure: no IO.
//
// Every device-run request of a plain flow starts from a clean, signed-out
// app (device-scenario.mjs scenarioResetYaml), so issue #867's "the flag is
// set again after signing back in, in the same app run" couldn't be checked.
// A sequence is run with one reset and one sign-in at its start, then its
// steps in order, with no reset between them:
//
//   name: "attachment cache backups"      # optional
//   steps:                                 # 1 to MAX_SEQUENCE_STEPS
//     - flow: flows/01-open-image.yaml     # a plain flow of this run
//     - probe: xattr                       # one of device-probes.mjs's
//       path: Documents/attachment-cache
//       expect:
//         contains: com_apple_backup_excludeItem
//       label: "cache excluded from backups"
//
// The rules, as for flows (device-flow-validate.mjs): one YAML document, at
// most MAX_FLOW_BYTES, no anchors, aliases or explicit tags, no duplicate
// keys, and no `${…}` anywhere. A flow step names an existing plain flow of
// this run, never a sequence (no nesting) and never a file outside flows/;
// the supervisor snapshots and validates each one as it does a plain flow.
// `# device-lane: no-sign-in` on a line of its own skips the sign-in.
//
// A sequence's flow steps (and what they runFlow) are validated with
// validateFlow's keepApp: no bare `launchApp` (Maestro stops the app first),
// no `stopApp` / `killApp`, no clearState / clearKeychain and no clean
// sign-in. Otherwise a step copied from the repo's flows, which start with
// `- launchApp`, would restart the app's JavaScript between steps and make a
// "same app run" check pass whatever the build does. A sequence whose check
// is about a restart says `# device-lane: restarts-app` on a line of its own,
// which lifts that rule for its steps (restartsApp).

import { parseAllDocuments } from "yaml";

import { flowNeedsSignIn } from "./device-plan.mjs";
import { MAX_FLOW_BYTES, yamlShapeProblems } from "./device-flow-validate.mjs";
import { UNPRINTABLE_RE, probeLabel, validateProbe } from "./device-probes.mjs";
import { DEVICE_FLOW_FILE_RE, DEVICE_SEQ_FILE_RE } from "./verify-guard.mjs";

export const MAX_SEQUENCE_STEPS = 20;
const RESTARTS_MARK = /^\s*#\s*device-lane:\s*restarts-app\s*$/m;
const MAX_ERRORS = 20;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasVariable(v) {
  if (typeof v === "string") return v.includes("${");
  if (Array.isArray(v)) return v.some(hasVariable);
  if (isPlainObject(v))
    return Object.entries(v).some(([k, x]) => k.includes("${") || hasVariable(x));
  return false;
}

/** A flow step's flows/<name>, or null when it doesn't name a plain flow. */
function flowStepName(ref) {
  if (typeof ref !== "string") return null;
  const m = /^flows\/([^/]+)$/.exec(ref);
  if (!m) return null;
  return DEVICE_FLOW_FILE_RE.test(m[1]) ? m[1] : null;
}

/** The step's line in a result or a report. */
export function stepLabel(step) {
  if (step?.kind === "flow") return `flow ${step.flow}`;
  return probeLabel(step);
}

/**
 * Validate one sequence a scenario session wrote.
 *
 * @param {string} text the file's content
 * @param {object} opts
 * @param {"android"|"ios"} opts.platform
 * @param {string[]} opts.flowNames this run's plain flows (names under flows/)
 * @returns {{ok: boolean, errors: string[], name: string|null, needsSignIn: boolean,
 *   restartsApp: boolean, steps: Array<{kind: "flow", flow: string, name: string} | ({kind: "probe"} & object)>}}
 */
export function validateSequence(text, { platform, flowNames = [] } = {}) {
  const fail = (errors) => ({
    ok: false,
    errors: errors.slice(0, MAX_ERRORS),
    name: null,
    needsSignIn: true,
    restartsApp: false,
    steps: [],
  });
  if (typeof text !== "string") return fail(["the sequence isn't text"]);
  if (Buffer.byteLength(text, "utf8") > MAX_FLOW_BYTES) {
    return fail([`the sequence is larger than ${MAX_FLOW_BYTES / 1024} KB`]);
  }
  if (platform !== "android" && platform !== "ios") return fail(["unknown platform"]);
  let docs;
  try {
    docs = parseAllDocuments(text, { uniqueKeys: true, merge: false, prettyErrors: false });
  } catch (err) {
    return fail([`YAML can't be read: ${err.message}`]);
  }
  if (!Array.isArray(docs) || docs.length !== 1) {
    return fail(["a sequence is one YAML mapping (`steps:`, optionally `name:`), with no `---`"]);
  }
  const shape = yamlShapeProblems(docs[0]);
  if (shape.length) return fail([...new Set(shape)]);
  let doc;
  try {
    doc = docs[0].toJS({ maxAliasCount: 0 });
  } catch (err) {
    return fail([`YAML can't be read: ${err.message}`]);
  }
  if (!isPlainObject(doc)) return fail(["a sequence is a mapping with `steps:`"]);
  const errors = [];
  if (hasVariable(doc)) errors.push("a sequence may not use `${…}`: no variables at all");
  for (const key of Object.keys(doc)) {
    if (key !== "name" && key !== "steps") {
      errors.push(`\`${key}\` isn't allowed in a sequence (only name and steps)`);
    }
  }
  if (
    Object.hasOwn(doc, "name") &&
    (typeof doc.name !== "string" || doc.name.length > 120 || UNPRINTABLE_RE.test(doc.name))
  ) {
    errors.push("name must be a short string on one line");
  }
  const list = doc.steps;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_SEQUENCE_STEPS) {
    errors.push(`steps must be a list of 1 to ${MAX_SEQUENCE_STEPS} steps`);
    return fail(errors);
  }
  const known = new Set(flowNames);
  const steps = [];
  list.forEach((raw, i) => {
    const at = `steps[${i}]`;
    if (!isPlainObject(raw)) {
      errors.push(`${at}: each step is a mapping with \`flow\` or \`probe\``);
      return;
    }
    const isFlow = Object.hasOwn(raw, "flow");
    const isProbe = Object.hasOwn(raw, "probe");
    if (isFlow === isProbe) {
      errors.push(`${at}: needs exactly one of \`flow\` and \`probe\``);
      return;
    }
    if (isFlow) {
      const extra = Object.keys(raw).filter((k) => k !== "flow");
      if (extra.length)
        errors.push(`${at}: a flow step has only \`flow\` (not ${extra.join(", ")})`);
      const name = flowStepName(raw.flow);
      const seqName =
        typeof raw.flow === "string" && DEVICE_SEQ_FILE_RE.test(raw.flow.replace(/^flows\//, ""));
      if (seqName) errors.push(`${at}: a sequence can't run another sequence`);
      else if (!name) errors.push(`${at}: flow must be flows/NN-<slug>.yaml`);
      else if (!known.has(name)) errors.push(`${at}: flows/${name} doesn't exist`);
      else steps.push({ kind: "flow", flow: `flows/${name}`, name });
      return;
    }
    const problems = validateProbe(raw, platform);
    for (const p of problems) errors.push(`${at}: ${p}`);
    if (!problems.length) steps.push({ kind: "probe", ...raw });
  });
  if (errors.length) return fail(errors);
  return {
    ok: true,
    errors: [],
    name: typeof doc.name === "string" ? doc.name : null,
    needsSignIn: flowNeedsSignIn(text),
    restartsApp: RESTARTS_MARK.test(text),
    steps,
  };
}
