import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decide, e2eNeeded } from "../ci-e2e-needed.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("e2eNeeded", () => {
  const skips = {
    "factory scripts": ["scripts/factory-agent.sh", "scripts/lib/implement-lane.mjs"],
    "scripts tests": ["scripts/__tests__/factory-agent-required-checks.test.mjs"],
    "the report scan CI runs": [
      "scripts/scan-playwright-report.mjs",
      "scripts/lib/browser-report.mjs",
    ],
    "an ADR and its index": ["docs/adr/0112-x.md", "docs/adr/README.md"],
    "mobile only": ["apps/mobile/src/db/schema.ts", "apps/mobile/app/(app)/index.tsx"],
    "desktop only": ["apps/desktop/src/components/note-editor.tsx"],
    "mobile and docs": ["apps/mobile/e2e/11-sign-out.yaml", "docs/features/auth.md"],
    "root markdown": ["CLAUDE.md", "README.md"],
    "another workflow": [".github/workflows/beta-release.yml"],
    "GitHub config": [".github/dependabot.yml", ".github/ISSUE_TEMPLATE/feature.yml"],
    "Claude Code config": [".claude/skills/drive-issue/SKILL.md"],
    "CodeRabbit config": [".coderabbit.yaml"],
  };
  for (const [label, files] of Object.entries(skips)) {
    it(`skips E2E for ${label}`, () => {
      assert.equal(e2eNeeded(files).needed, false);
    });
  }

  const runs = {
    "a web source file": ["apps/web/src/app/page.tsx"],
    "a web E2E spec": ["apps/web/e2e/notes.spec.ts"],
    "markdown in the web app": ["apps/web/src/lib/email/SUPABASE_TEMPLATES.md"],
    "the shared package": ["packages/shared/src/editor/markdown-converter.ts"],
    "a migration": ["supabase/migrations/20261201000001_x.sql"],
    "the lockfile": ["pnpm-lock.yaml"],
    "the root package.json": ["package.json"],
    "a pnpm patch": ["patches/react-native-macos.patch"],
    "the CI workflow": [".github/workflows/ci.yml"],
    "this script, so a PR can't widen its own skip list": ["scripts/ci-e2e-needed.mjs"],
    "the helper this script imports": ["scripts/lib/is-main.mjs"],
    "an unknown new root file": ["vercel.json"],
    // Tailwind 4 leaves gitignored paths out of its automatic source detection.
    "an ignore rule, which can change the web CSS": [".gitignore"],
    "scripts plus one web file": ["scripts/factory-agent.sh", "apps/web/src/env.ts"],
    "a markdown file in packages": ["packages/shared/README.md"],
  };
  for (const [label, files] of Object.entries(runs)) {
    it(`runs E2E for ${label}`, () => {
      assert.equal(e2eNeeded(files).needed, true);
    });
  }

  it("runs E2E when no files are listed", () => {
    assert.equal(e2eNeeded([]).needed, true);
    assert.equal(e2eNeeded(["", "  "]).needed, true);
  });

  it("names the files that need E2E, capped at five", () => {
    const files = Array.from({ length: 7 }, (_, i) => `apps/web/f${i}.ts`);
    const { reason } = e2eNeeded(["docs/x.md", ...files]);
    assert.match(reason, /apps\/web\/f0\.ts/);
    assert.doesNotMatch(reason, /docs\/x\.md/);
    assert.match(reason, /and 2 more/);
  });
});

describe("decide", () => {
  const fakeGit =
    ({ merge = true, diff = "", diffFails = false } = {}) =>
    (args) => {
      if (args[0] === "rev-parse") {
        if (!merge) throw new Error("not a merge commit");
        return "abc\n";
      }
      if (diffFails) throw new Error("diff failed");
      return diff;
    };

  it("always runs E2E on a push or a manual run", () => {
    for (const event of ["push", "workflow_dispatch", undefined]) {
      const result = decide(event, fakeGit({ diff: "docs/x.md\n" }));
      assert.equal(result.needed, true, String(event));
    }
  });

  it("skips E2E for a PR whose test merge only touches non-web paths", () => {
    const result = decide("pull_request", fakeGit({ diff: "scripts/a.sh\ndocs/b.md\n" }));
    assert.equal(result.needed, false);
    assert.deepEqual(result.files, ["scripts/a.sh", "docs/b.md"]);
  });

  it("runs E2E for a PR that touches the web app", () => {
    const result = decide("pull_request", fakeGit({ diff: "scripts/a.sh\napps/web/b.ts\n" }));
    assert.equal(result.needed, true);
  });

  it("lists both ends of a move, so moving a file out of the web app runs E2E", () => {
    const calls = [];
    const run = (args) => {
      calls.push(args);
      if (args[0] === "rev-parse") return "abc\n";
      return args.includes("--no-renames") ? "apps/web/src/a.ts\ndocs/a.ts\n" : "docs/a.ts\n";
    };
    assert.equal(decide("pull_request", run).needed, true);
    assert.ok(calls.some((a) => a[0] === "diff" && a.includes("--no-renames")));
  });

  it("runs E2E when HEAD isn't the two-parent test merge", () => {
    assert.equal(decide("pull_request", fakeGit({ merge: false })).needed, true);
  });

  it("runs E2E when the diff fails", () => {
    assert.equal(decide("pull_request", fakeGit({ diffFails: true })).needed, true);
  });
});

describe(".github/workflows/ci.yml wiring", () => {
  const ci = readFileSync(resolve(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const job = (name, next) => ci.slice(ci.indexOf(`\n  ${name}:\n`), ci.indexOf(`\n  ${next}:\n`));
  const scope = job("e2e-scope", "e2e-tests");
  const e2e = job("e2e-tests", "mobile-checks");

  it("decides the scope on the runner, from the PR's test merge commit", () => {
    assert.match(scope, /runs-on: ubuntu-latest/);
    assert.match(scope, /fetch-depth: 2/);
    assert.match(scope, /node scripts\/ci-e2e-needed\.mjs >> "\$GITHUB_OUTPUT"/);
    assert.match(scope, /EVENT_NAME: \$\{\{ github\.event_name \}\}/);
    assert.match(scope, /needed: \$\{\{ steps\.[\w-]+\.outputs\.needed \}\}/);
  });

  it("still runs the required E2E job when the scope job fails", () => {
    assert.match(e2e, /\n {4}needs: e2e-scope\n/);
    assert.match(e2e, /\n {4}if: \$\{\{ !cancelled\(\) \}\}\n/);
  });

  const steps = e2e.split("\n      - ").slice(1);
  const gate = steps.findIndex((s) => /\n {8}id: gate\n/.test(s));

  // Runs the gate step's own shell script and returns the `run` output it writes.
  function runGate({ hasSecrets, needed }) {
    const script = steps[gate].split("\n        run: |\n")[1].replace(/^ {10}/gm, "");
    const dir = mkdtempSync(join(tmpdir(), "ci-e2e-gate-"));
    try {
      const output = join(dir, "output");
      execFileSync("bash", ["-euo", "pipefail", "-c", script], {
        env: {
          PATH: process.env.PATH,
          GITHUB_OUTPUT: output,
          HAS_SECRETS: hasSecrets,
          E2E_NEEDED: needed,
        },
        stdio: "ignore",
      });
      return readFileSync(output, "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("feeds the gate the secrets check and the scope job's answer", () => {
    assert.ok(gate > 0, "the gate step follows the secrets check");
    assert.match(
      steps[gate],
      /HAS_SECRETS: \$\{\{ steps\.check-secrets\.outputs\.has_secrets \}\}/,
    );
    assert.match(steps[gate], /E2E_NEEDED: \$\{\{ needs\.e2e-scope\.outputs\.needed \}\}/);
  });

  it("skips E2E only on an explicit needed=false, or without secrets", () => {
    assert.equal(runGate({ hasSecrets: "true", needed: "false" }), "run=false\n");
    assert.equal(runGate({ hasSecrets: "true", needed: "true" }), "run=true\n");
    // The scope job failed or was skipped, so its output is empty.
    assert.equal(runGate({ hasSecrets: "true", needed: "" }), "run=true\n");
    assert.equal(runGate({ hasSecrets: "false", needed: "true" }), "run=false\n");
  });

  it("runs every step after the gate only when the gate says so", () => {
    const conditions = steps.slice(gate + 1).map((step) => {
      const [first] = step.split("\n");
      return [first, step.match(/\n {8}if: (.+)/)?.[1] ?? "no if:"];
    });
    const special = {
      "name: Scan Playwright report for credentials":
        "failure() && steps.gate.outputs.run == 'true'",
      "uses: actions/upload-artifact@v4": "failure() && steps.report-scan.outcome == 'success'",
    };
    assert.ok(conditions.length > Object.keys(special).length);
    for (const [first, condition] of conditions) {
      assert.equal(condition, special[first] ?? "steps.gate.outputs.run == 'true'", first);
    }
  });
});
