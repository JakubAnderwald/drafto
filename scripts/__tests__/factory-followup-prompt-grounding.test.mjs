import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FOLLOWUP_BEGIN,
  FOLLOWUP_END,
  FOLLOWUP_MAX,
  FOLLOWUP_MAX_UNTRUSTED,
  parseFollowupOutput,
} from "../lib/factory-followup.mjs";
import { SPEC_HEADINGS } from "../lib/factory-split.mjs";

// Follow-up issues (ADR-0114): every stage prompt carries a "Proposing a new
// issue" section, and its contract must match what factory-followup.mjs parses
// and what the issue form renders. Sessions that read operator comments share
// one wording; the lanes that read page or app content share another.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (name) => readFileSync(resolve(root, "scripts", name), "utf8");
const form = readFileSync(
  resolve(root, ".github", "ISSUE_TEMPLATE", "factory-feature.yml"),
  "utf8",
);
const formOptions = [...form.matchAll(/^ {8}- label: (.+)$/gm)].map((m) => m[1].trim());

const TRUSTED = [
  "factory-prompt.md",
  "factory-plan-prompt.md",
  "factory-intest-prompt.md",
  "factory-review-prompt.md",
  "factory-watch-prompt.md",
];
const UNTRUSTED = [
  "factory-browser-prompt.md",
  "factory-verify-prompt.md",
  "factory-device-prompt.md",
];

function section(text) {
  const start = text.indexOf("\n## Proposing a new issue\n");
  assert.notEqual(start, -1, "no Proposing a new issue section");
  const end = text.indexOf("\n## ", start + 5);
  return text.slice(start + 1, end === -1 ? undefined : end);
}

describe("the Proposing a new issue section", () => {
  it("is the same wording in every prompt of each kind", () => {
    const t = TRUSTED.map((f) => section(read(f)));
    for (let i = 1; i < t.length; i++) assert.equal(t[i], t[0], TRUSTED[i]);
    const u = UNTRUSTED.map((f) => section(read(f)));
    for (let i = 1; i < u.length; i++) assert.equal(u[i], u[0], UNTRUSTED[i]);
  });

  it("states the sentinels, the caps, the headings and the form's platform boxes", () => {
    const t = section(read(TRUSTED[0]));
    const u = section(read(UNTRUSTED[0]));
    for (const s of [t, u]) {
      assert.ok(s.includes(`\n${FOLLOWUP_BEGIN}\n`) && s.includes(`\n${FOLLOWUP_END}\n`));
      const listed = [...s.matchAll(/`### ([^`]+)`/g)].map((m) => m[1]);
      assert.deepEqual(listed, [...SPEC_HEADINGS]);
      assert.equal(formOptions.length, 4);
      for (const option of formOptions) assert.ok(s.includes(`- [ ] ${option}`), option);
      assert.match(s, /120 characters/);
      assert.match(s, /12,000 characters/);
    }
    assert.match(t, new RegExp(`at most ${FOLLOWUP_MAX} a\\s+run`));
    assert.match(t, /"asked:<that comment's id>"/);
    assert.equal(FOLLOWUP_MAX_UNTRUSTED, 1);
    assert.match(u, /propose \*\*one\*\*/);
    assert.match(u, /`"why"` is always `"out-of-scope"`/);
    assert.doesNotMatch(u, /asked:/);
  });

  it("its example block is the shape the parser reads", () => {
    for (const s of [section(read(TRUSTED[0])), section(read(UNTRUSTED[0]))]) {
      const example = s.slice(
        s.indexOf(FOLLOWUP_BEGIN),
        s.indexOf(FOLLOWUP_END) + FOLLOWUP_END.length,
      );
      const r = parseFollowupOutput(example);
      assert.equal(r.ok, true, r.reason);
      // The example's body is a stub ("### What\n\n…"), so the checks reject it:
      // what matters is that the JSON and the fields parse.
      assert.equal(r.rejected.length, 1);
      assert.match(r.rejected[0].reason, /heading/);
    }
  });

  it("the resumed implement run keeps the section in force", () => {
    assert.match(read("factory-implement-resume-prompt.md"), /\*\*Proposing a new issue\*\*/);
  });

  it("the old 'needs a new issue' advice is gone from the revise flow", () => {
    const p = read("factory-prompt.md");
    assert.doesNotMatch(
      p,
      /reply on the issue saying what was outside the plan and that it needs a\s+new issue/,
    );
    assert.match(p, /propose it as a\s+follow-up issue/);
  });
});
