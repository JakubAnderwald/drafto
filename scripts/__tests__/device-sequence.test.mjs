// Unit tests for scripts/lib/device-sequence.mjs — the validator for a
// scenario session's flows/NN-<slug>.seq.yaml (ADR-0106, update 2026-11-28).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { PROBE_NAMES, PROBE_ROOTS } from "../lib/device-probes.mjs";
import { PROMPT_FILE } from "../lib/device-scenario.mjs";
import { MAX_SEQUENCE_STEPS, stepLabel, validateSequence } from "../lib/device-sequence.mjs";

const FLOWS = ["01-open-image.yaml", "02-sign-out.yaml", "03-keep.yaml"];
const v = (text, platform = "ios", flowNames = FLOWS) =>
  validateSequence(text, { platform, flowNames });
const errs = (text, platform) => v(text, platform).errors.join("\n");

const IOS_867 = `name: attachment cache (iOS)
steps:
  - flow: flows/01-open-image.yaml
  - probe: xattr
    path: Documents/attachment-cache
    expect:
      contains: com_apple_backup_excludeItem
    label: cache excluded from backups
  - flow: flows/02-sign-out.yaml
  - probe: files
    path: Documents/attachment-cache
    expect:
      contains: No such file
  - flow: flows/03-keep.yaml
  - probe: log
    text: "Failed to exclude a folder from backups"
    expect:
      countAtMost: 0
`;

describe("validateSequence", () => {
  it("accepts a sequence of flows and probes, in order", () => {
    const r = v(IOS_867);
    assert.equal(r.ok, true, r.errors.join("\n"));
    assert.equal(r.name, "attachment cache (iOS)");
    assert.equal(r.needsSignIn, true);
    assert.deepEqual(
      r.steps.map((s) => s.kind),
      ["flow", "probe", "flow", "probe", "flow", "probe"],
    );
    assert.deepEqual(r.steps[0], {
      kind: "flow",
      flow: "flows/01-open-image.yaml",
      name: "01-open-image.yaml",
    });
    assert.equal(stepLabel(r.steps[0]), "flow flows/01-open-image.yaml");
    assert.equal(stepLabel(r.steps[1]), "cache excluded from backups");
    assert.equal(stepLabel(r.steps[3]), "probe files Documents/attachment-cache");
    assert.equal(stepLabel(r.steps[5]), 'probe log "Failed to exclude a folder from backups"');
  });

  it("refuses a count expectation on backup-restore, which has no count", () => {
    const text = "steps:\n  - probe: backup-restore\n    expect:\n      countAtMost: 0\n";
    assert.match(errs(text, "android"), /steps\[0\]: probe backup-restore has no count/);
    assert.equal(
      v("steps:\n  - probe: backup-restore\n    expect:\n      contains: ls files\n", "android").ok,
      true,
    );
  });

  it("refuses format characters in a name, a label or an expected text", () => {
    assert.match(
      errs('name: "a\u202eb"\nsteps:\n  - flow: flows/01-open-image.yaml\n'),
      /name must be/,
    );
    assert.match(
      errs('steps:\n  - probe: log\n    text: x\n    label: "ok\u2066 PASS"\n'),
      /label must be printable/,
    );
    assert.match(
      errs('steps:\n  - probe: log\n    text: x\n    expect:\n      contains: "a\u200bb"\n'),
      /expect\.contains must be printable/,
    );
  });

  it("no-sign-in on a line of its own skips the sign-in", () => {
    const r = v(`# device-lane: no-sign-in\nsteps:\n  - flow: flows/01-open-image.yaml\n`);
    assert.equal(r.ok, true);
    assert.equal(r.needsSignIn, false);
  });

  it("restarts-app on a line of its own lifts the keep-the-app rule for its flow steps", () => {
    assert.equal(v(IOS_867).restartsApp, false);
    const r = v(`# device-lane: restarts-app\n${IOS_867}`);
    assert.equal(r.ok, true, r.errors.join("\n"));
    assert.equal(r.restartsApp, true);
    assert.equal(
      v(`name: x # device-lane: restarts-app\nsteps:\n  - flow: flows/01-open-image.yaml\n`)
        .restartsApp,
      false,
    );
  });

  it("needs 1 to 20 steps", () => {
    assert.match(errs("steps: []\n"), /1 to 20 steps/);
    assert.match(errs("name: x\n"), /1 to 20 steps/);
    const many = Array.from(
      { length: MAX_SEQUENCE_STEPS + 1 },
      () => "  - flow: flows/01-open-image.yaml",
    );
    assert.match(errs(`steps:\n${many.join("\n")}\n`), /1 to 20 steps/);
    const twenty = many.slice(1);
    assert.equal(v(`steps:\n${twenty.join("\n")}\n`).ok, true);
  });

  it("allows only name and steps at the top", () => {
    assert.match(
      errs("appId: eu.drafto.mobile\nsteps:\n  - flow: flows/01-open-image.yaml\n"),
      /`appId` isn't allowed/,
    );
    assert.match(errs("name: [1]\nsteps:\n  - flow: flows/01-open-image.yaml\n"), /name must be/);
    assert.match(errs("- flow: flows/01-open-image.yaml\n"), /mapping with `steps:`/);
  });

  it("is one document: a flow's header and `---` are refused", () => {
    assert.match(
      errs("appId: eu.drafto.mobile\n---\nsteps:\n  - flow: flows/01-open-image.yaml\n"),
      /one YAML mapping/,
    );
  });

  it("each step is exactly one of flow and probe", () => {
    assert.match(errs("steps:\n  - back\n"), /mapping with `flow` or `probe`/);
    assert.match(errs("steps:\n  - {}\n"), /exactly one of `flow` and `probe`/);
    assert.match(
      errs("steps:\n  - flow: flows/01-open-image.yaml\n    probe: files\n"),
      /exactly one of/,
    );
    assert.match(
      errs("steps:\n  - flow: flows/01-open-image.yaml\n    label: x\n"),
      /a flow step has only `flow`/,
    );
  });

  it("a flow step names an existing plain flow of the run, and nothing else", () => {
    for (const ref of [
      "flows/09-missing.yaml",
      "01-open-image.yaml",
      "./flows/01-open-image.yaml",
      "flows/../flows/01-open-image.yaml",
      "examples/02-create-notebook.yaml",
      "../helpers/sign-in.yaml",
      "/abs/flows/01-open-image.yaml",
      "flows/01-Open.yaml",
    ]) {
      assert.equal(v(`steps:\n  - flow: ${JSON.stringify(ref)}\n`).ok, false, ref);
    }
    assert.match(errs("steps:\n  - flow: flows/09-missing.yaml\n"), /doesn't exist/);
  });

  it("no nesting: a step can't run a sequence", () => {
    assert.match(
      errs("steps:\n  - flow: flows/04-other.seq.yaml\n"),
      /a sequence can't run another sequence/,
    );
  });

  it("probes go through device-probes.mjs's validation, for the platform", () => {
    assert.match(
      errs("steps:\n  - probe: xattr\n    path: files/x\n", "android"),
      /isn't available on Android/,
    );
    assert.match(errs("steps:\n  - probe: backup-restore\n", "ios"), /isn't available on iOS/);
    assert.match(errs("steps:\n  - probe: files\n    path: ../x\n"), /path/);
    assert.match(errs("steps:\n  - probe: shell\n    text: ls\n"), /must be one of/);
    assert.equal(v("steps:\n  - probe: backup-restore\n", "android").ok, true);
  });

  it("refuses variables, anchors, aliases, tags and duplicate keys, like flows", () => {
    assert.match(errs("steps:\n  - probe: log\n    text: ${RUN_ID}\n"), /\$\{…\}/);
    assert.match(
      errs('name: "x ${RUN_ID}"\nsteps:\n  - flow: flows/01-open-image.yaml\n'),
      /no variables/,
    );
    assert.match(
      errs("steps:\n  - &a\n    flow: flows/01-open-image.yaml\n  - *a\n"),
      /anchors|aliases/,
    );
    assert.match(errs("steps:\n  - !!map\n    flow: flows/01-open-image.yaml\n"), /tags/);
    assert.match(
      errs(
        "steps:\n  - flow: flows/01-open-image.yaml\nsteps:\n  - flow: flows/02-sign-out.yaml\n",
      ),
      /YAML error/,
    );
  });

  it("refuses a sequence larger than 20 KB", () => {
    const big = `# ${"x".repeat(20 * 1024)}\nsteps:\n  - flow: flows/01-open-image.yaml\n`;
    assert.match(errs(big), /larger than 20 KB/);
  });
});

describe("the scenario prompt's sequences and probes hold", () => {
  const promptText = readFileSync(PROMPT_FILE, "utf8");
  const prompt = promptText.replace(/\s+/g, " ");
  const blocks = [...promptText.matchAll(/```yaml\n([\s\S]*?)```/g)]
    .map((m) => m[1])
    .filter((b) => /^steps:/m.test(b));

  it("every sequence example validates, on the platform it is for", () => {
    assert.ok(blocks.length >= 3, `${blocks.length} sequence examples`);
    for (const text of blocks) {
      const flows = [...text.matchAll(/flow: flows\/(\S+\.yaml)/g)].map((m) => m[1]);
      const platform = /\(Android\)/.test(text) ? "android" : "ios";
      const r = validateSequence(text, { platform, flowNames: flows });
      assert.equal(r.ok, true, `${text}\n${r.errors.join("\n")}`);
    }
    // One worked example per platform, from #867's checks.
    assert.ok(blocks.some((b) => /backup-restore/.test(b) && /\(Android\)/.test(b)));
    assert.ok(blocks.some((b) => /probe: xattr/.test(b) && /\(iOS\)/.test(b)));
  });

  it("names exactly the catalogue's probes and roots", () => {
    for (const name of PROBE_NAMES) assert.ok(prompt.includes(`\`${name}\``), name);
    for (const root of PROBE_ROOTS.ios) assert.ok(prompt.includes(`\`${root}/\``), root);
    for (const root of PROBE_ROOTS.android) assert.match(prompt, new RegExp(`\`${root}/?\``));
    assert.match(prompt, /Airplane Mode on iOS stays SKIP/);
    assert.match(prompt, /`helpers\/sign-in-keep\.yaml` signs in too, but keeps the app's state/);
    assert.match(prompt, /A sequence counts as \*\*one\*\* of your runs/);
    assert.match(prompt, /never by restarting it/);
    assert.match(prompt, /with no verdict and no count/);
    assert.match(prompt, /a positive control/);
    // A sequence's flow steps keep the app running (#867's "same app run").
    assert.match(prompt, /may not restart, stop or clear the app/);
    assert.match(prompt, /`# device-lane: restarts-app`/);
    // Drafto's Auto Backup rules back up shared prefs only: never files/.
    assert.match(prompt, /`files\/` is never backed up/);
    assert.match(prompt, /Only that last pass is published/);
  });
});
