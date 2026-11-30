import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  COLUMN_ORDER,
  DRIVER_LABEL,
  HANDBACK_NEXT,
  LOG_STEPS,
  PR_MARKER,
  SCENARIO_MARKERS,
  TRAIN_STATE_FILE,
} from "../drive-issue.mjs";
import { FACTORY_PLAN_MARKER } from "../lib/factory-bundle.mjs";

// The /drive-issue skill (ADR-0091) points the session at named sections of
// the factory's prompt files instead of copying their standards, so both
// drivers follow one set of rules. This test keeps those pointers live: every
// `scripts/factory-*.md` § <section> the skill cites must exist as a heading
// there, and the markers the CLI writes must be the ones the factory reads.

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const read = (p) => readFileSync(resolve(ROOT, p), "utf8");

const skill = read(".claude/skills/drive-issue/SKILL.md");
const manual = read("docs/features/interactive-driving.md");
const agent = read("scripts/factory-agent.sh");

function headingsOf(file) {
  return new Set(
    read(file)
      .split("\n")
      .map((l) => /^#{2,4}\s+(.+?)\s*$/.exec(l)?.[1])
      .filter(Boolean),
  );
}

// Each citation: the last `scripts/factory-*.md` named on the line before a
// `§ **Section**` (or a plain `§ Section`, ended by punctuation or "and").
function citations(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const re =
      /`(scripts\/factory-[a-z-]+\.md)`|§ \*\*([^*]+)\*\*|§ ([A-Z][A-Za-z ()]*?[A-Za-z)])(?=[,;.]| and |$)/g;
    let file = null;
    for (const m of line.matchAll(re)) {
      if (m[1]) file = m[1];
      else if (file) out.push({ file, section: (m[2] ?? m[3]).trim() });
    }
  }
  return out;
}

describe("/drive-issue skill grounding", () => {
  const cited = citations(skill);

  it("cites the factory prompts at every stage", () => {
    const files = new Set(cited.map((c) => c.file));
    for (const f of [
      "scripts/factory-plan-prompt.md",
      "scripts/factory-prompt.md",
      "scripts/factory-review-prompt.md",
      "scripts/factory-watch-prompt.md",
      "scripts/factory-intest-prompt.md",
      "scripts/factory-verify-prompt.md",
    ]) {
      assert.ok(files.has(f), `the skill should cite ${f}`);
    }
    assert.ok(cited.length >= 12, `expected the skill's section citations, found ${cited.length}`);
  });

  // A citation may use a heading's short name: "Tools" for "Tools
  // (allow-listed; refuse anything else)".
  const hasHeading = (file, section) =>
    [...headingsOf(file)].some((h) => h === section || h.startsWith(`${section} (`));

  for (const { file, section } of citations(skill)) {
    it(`${file} has § ${section}`, () => {
      assert.ok(hasHeading(file, section), `${file} has no "${section}" heading`);
    });
  }

  it("writes the markers the factory reads", () => {
    assert.equal(FACTORY_PLAN_MARKER, "<!-- drafto-factory-plan -->");
    // The PR marker and the scenario markers are spelled out in the factory's
    // own prompts; the CLI must write exactly those.
    assert.ok(read("scripts/factory-prompt.md").includes(PR_MARKER));
    const intest = read("scripts/factory-intest-prompt.md");
    for (const m of SCENARIO_MARKERS) assert.ok(intest.includes(m), m);
    // The session marker stays inside the family the feedback sweeps skip.
    assert.match(agent, /<!-- drafto-factory/);
  });

  it("names the claim label the factory skips", () => {
    assert.ok(agent.includes(`*",${DRIVER_LABEL},"*`));
    assert.ok(skill.includes(DRIVER_LABEL) && manual.includes(DRIVER_LABEL));
  });

  it("lists every log step in the skill and the manual", () => {
    for (const step of Object.keys(LOG_STEPS)) {
      assert.ok(skill.includes(`\`${step}\``), `skill is missing log step \`${step}\``);
      assert.ok(manual.includes(`\`${step}\``), `manual is missing log step \`${step}\``);
    }
  });

  it("stays user-invoked only", () => {
    assert.match(skill, /^disable-model-invocation: true$/m);
  });
});

// Stage 2 step 6 runs the free CodeRabbit CLI review on its own when the PR bot
// skipped the head (issue #911). These pins keep the step on the tool's real
// surface: its subcommands, flags, reason strings and per-card cap.
describe("/drive-issue CodeRabbit gap-fill step", () => {
  const cliSrc = read("scripts/lib/coderabbit-cli.mjs");
  const stateSrc = read("scripts/lib/factory-state.mjs");
  const reviewSrc = read("scripts/lib/coderabbit-review.mjs");
  // Built by concatenation: coderabbit-no-use-credits.test.mjs fails on any
  // file under scripts/ that spells the paid flag out.
  const PAID_FLAG = "--use-" + "credits";
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // Every shell invocation of the tool in the skill: the line naming it plus
  // any `\` continuation lines.
  function invocations(sub) {
    const lines = skill.split("\n");
    const out = [];
    lines.forEach((line, i) => {
      if (!line.includes(`coderabbit-cli.mjs ${sub} `)) return;
      let text = line;
      for (let j = i; lines[j].trimEnd().endsWith("\\") && j + 1 < lines.length; j++) {
        text += `\n${lines[j + 1]}`;
      }
      out.push(text);
    });
    return out;
  }

  // The fenced bash block that runs a subcommand: the invocation plus the
  // lines that build its arguments.
  function codeBlock(sub) {
    const blocks = skill.match(/```bash\n[\s\S]*?```/g) ?? [];
    return blocks.find((b) => b.includes(`coderabbit-cli.mjs ${sub} --pr`)) ?? "";
  }

  // The flags USAGE lists for one subcommand.
  function usageFlags(sub) {
    const usage = /const USAGE =([\s\S]*?);/.exec(cliSrc)?.[1] ?? "";
    const segment = new RegExp(`"${sub} ([^|"]*)`).exec(usage)?.[1] ?? "";
    return new Set(segment.match(/--[a-z-]+/g) ?? []);
  }

  it("cites the tool's real coverage and review subcommands", () => {
    for (const sub of ["coverage", "review"]) {
      assert.ok(skill.includes(`coderabbit-cli.mjs ${sub} --pr`), `skill should run \`${sub}\``);
      assert.ok(cliSrc.includes(`case "${sub}":`), `coderabbit-cli.mjs has no \`${sub}\``);
    }
  });

  it("passes only flags the tool's USAGE lists", () => {
    for (const sub of ["coverage", "review"]) {
      const known = usageFlags(sub);
      assert.ok(known.has("--pr"), `USAGE should list ${sub} --pr`);
      const calls = invocations(sub);
      assert.ok(calls.length > 0, `the skill should invoke ${sub}`);
      for (const call of [...calls, codeBlock(sub)]) {
        for (const flag of call.match(/--[a-z-]+/g) ?? []) {
          assert.ok(known.has(flag), `\`${sub}\` has no ${flag} flag: ${call}`);
        }
      }
    }
    // The ledger path is passed quoted, from an array, so a path with a space
    // in it stays one argument.
    const review = codeBlock("review");
    assert.match(
      review,
      /--state-file "\$STATE"/,
      "the review run should share the lane's ledger via --state-file",
    );
    assert.match(review, /coderabbit-cli\.mjs review --pr .*"\$\{LEDGER\[@\]\}"/);
    assert.doesNotMatch(review, /\$\(/, "build the review's arguments without $( … )");
  });

  it("never runs the review with the paid flag, and says so", () => {
    for (const call of invocations("review")) {
      assert.ok(!call.includes(PAID_FLAG), `paid flag in: ${call}`);
    }
    assert.match(skill, new RegExp(`[Nn]ever pass \`${esc(PAID_FLAG)}\``));
  });

  it("names only reasons and coverage kinds the tool emits", () => {
    // Reason / coverage tokens, backticked or quoted, in the skill's tables.
    const tokens = new Set(
      [...skill.matchAll(/[`"]((?:cli|bot)-[a-z_-]+|reviewed|head-moved|post-failed)[`"]/g)].map(
        (m) => m[1],
      ),
    );
    for (const must of ["reviewed", "bot-covered", "bot-in-progress", "cli-already-ran"]) {
      assert.ok(tokens.has(must), `the skill's outcome table should name \`${must}\``);
    }
    for (const must of ["cli-budget", "cli-rate_limited", "cli-partial", "cli-empty"]) {
      assert.ok(tokens.has(must), `the skill's outcome table should name \`${must}\``);
    }

    const emitted = (token) => {
      // A literal the tool returns, alone or with a detail after it.
      if (new RegExp(`["\`]${esc(token)}(?=["\`: (])`).test(cliSrc)) return true;
      const rest = /^cli-(.+)$/.exec(token)?.[1];
      if (!rest) return false;
      // `cli-${reservation.reason}`: the ledger refused the manual run.
      if (
        cliSrc.includes("`cli-${reservation.reason}") &&
        new RegExp(`reason: "${esc(rest)}"`).test(stateSrc)
      ) {
        return true;
      }
      // `cli-${outcome}: …`: the vendor run's classified outcome.
      return (
        cliSrc.includes("`cli-${outcome}: ") &&
        new RegExp(`outcome: "${esc(rest)}"`).test(reviewSrc)
      );
    };
    for (const token of tokens) {
      assert.ok(emitted(token), `coderabbit-cli.mjs never reports \`${token}\``);
    }
  });

  it("caps itself at the lane's per-card default", () => {
    const lane = /FACTORY_CR_CLI_MAX_RUNS_PER_CARD, ([0-9]+)\)/.exec(cliSrc)?.[1];
    assert.ok(lane, "coderabbit-cli.mjs should default FACTORY_CR_CLI_MAX_RUNS_PER_CARD");
    assert.match(skill, new RegExp(`at most ${lane} CLI reviews per In Review stint`));
  });

  it("keys each outcome entry, not each head", () => {
    // `log --key` posts a key once, so a key per head would drop a head's
    // second outcome.
    assert.ok(skill.includes("--key cr-<sha12>-<k>"));
    assert.ok(!/--key cr-<sha12>(?!-)/.test(skill), "an outcome key must carry its number");
  });

  it("runs the review without asking the operator", () => {
    assert.ok(!skill.includes("offer the operator the free CLI review"));
    assert.match(skill, /Don't ask the operator first/);
  });

  it("describes the step in the manual", () => {
    const inReview = manual.split("\n").find((l) => /^\| In Review\s+\|/.test(l)) ?? "";
    assert.match(inReview, /CodeRabbit CLI review/);
    assert.match(inReview, /without asking/);
    assert.doesNotMatch(inReview, /\boffers?\b/);
    const rule = manual.split("\n").find((l) => /^\| CodeRabbit gap-fill\s+\|/.test(l)) ?? "";
    assert.match(rule, /coderabbit-cli\.mjs review/);
    assert.match(rule, /never a block/);
  });
});

// Stage 4 under the production release train (FACTORY_TRAIN): merge, then
// hand the card to the train in On Beta, with no post-merge betas; the old
// flow stays for a train that is off.
describe("/drive-issue Stage 4 and the release train", () => {
  const stage4 = (() => {
    const start = skill.indexOf("## Stage 4");
    const end = skill.indexOf("\n## ", start + 1);
    assert.ok(start !== -1 && end !== -1, "Stage 4 not found");
    return skill.slice(start, end);
  })();

  it("checks the train first, with the CLI's own command and state file", () => {
    assert.ok(stage4.includes("node scripts/drive-issue.mjs train"));
    assert.ok(stage4.includes(TRAIN_STATE_FILE));
    assert.ok(stage4.includes("FACTORY_TRAIN=1"));
    assert.ok(read("scripts/drive-issue.mjs").includes('case "train":'));
    // This checkout's copy can be stale whichever way it reads.
    assert.match(stage4, /this checkout's copy.*confirm/s);
    // A forced handback waives the merged-into-main check, so it's checked first.
    assert.match(stage4, /--force.*merged into `?main/is);
  });

  it("hands a merged card to the train in On Beta, with no betas and no bump", () => {
    assert.match(stage4, /release <n> --to "On Beta"/);
    assert.match(stage4, /Run \*\*no\*\* post-merge betas/);
    assert.match(stage4, /the factory bumps versions; no feature PR bumps them/);
    assert.match(stage4, /only through the Release issue/);
  });

  it("keeps the old flow for a train that is off", () => {
    const at = stage4.indexOf("**With the train off**");
    assert.notEqual(at, -1);
    const off = stage4.slice(at);
    assert.match(off, /\*\*With the train off\*\*, the old flow/);
    for (const cmd of [
      "cd apps/mobile && pnpm release:beta:android`",
      "cd apps/mobile && pnpm release:beta:ios`",
      "cd apps/desktop && pnpm release:beta`",
    ]) {
      assert.ok(off.includes(cmd), cmd);
    }
    assert.match(off, /release <n> --to Released/);
    assert.match(off, /pnpm version:mobile\|desktop patch\|minor\|major/);
  });

  it("lists the train's columns in the handback rules, and the CLI knows them all", () => {
    assert.match(skill, /^ {2}\| Releasing +\| Never a target, even with `--force`/m);
    assert.match(skill, /^ {2}\| On Beta +\| The PR on `factory\/issue-<n>` merged/m);
    // Planning is never a handback target, so it has no "factory next".
    for (const col of COLUMN_ORDER.filter((c) => c !== "Planning")) {
      assert.ok(Object.hasOwn(HANDBACK_NEXT, col), `HANDBACK_NEXT has no ${col}`);
    }
  });
});
