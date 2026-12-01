#!/usr/bin/env node
// Decides whether a CI run needs the web E2E suite (ADR-0112).
//
// Every web E2E run signs in to the shared dev Supabase project, and each run's
// API requests add about 4 MB to the org's 1 GB monthly log-ingest quota, which
// prod shares. About half the PRs only touch the factory scripts, docs, or the
// mobile and desktop apps, none of which the web suite exercises. Those skip it.
//
// The list below is of paths that can't change what the web suite tests. A
// change runs E2E unless every file it touches is on that list, so a new or
// unknown path always runs it, and so does a change to this script. Pushes to
// main and manual runs always run it.
//
// Usage (the E2E Scope job in .github/workflows/ci.yml):
//   EVENT_NAME=pull_request node scripts/ci-e2e-needed.mjs >> "$GITHUB_OUTPUT"
//
// Prints `needed=true|false` on stdout, and the reason and changed files on
// stderr for the job log. Any doubt (no test merge commit, a failed diff) prints
// `needed=true`.

import { execFileSync } from "node:child_process";
import { isMainModule } from "./lib/is-main.mjs";

// Changes that always run E2E although their directory is skipped:
// - the E2E job's wiring, so the PR shows it still works;
// - this script and its one import. The scope job runs the PR's own copy, so a
//   PR that widened the skip list would otherwise judge itself by the wider list.
// The report scan the job runs after a failure is tested by the required
// Scripts Tests job, so it skips E2E like every other script.
const ALWAYS_RUN = new Set([
  ".github/workflows/ci.yml",
  "scripts/ci-e2e-needed.mjs",
  "scripts/lib/is-main.mjs",
]);

/** True when a change to `file` can't affect what the web E2E suite tests. */
export function isOutsideWebE2e(file) {
  if (ALWAYS_RUN.has(file)) return false;
  if (/^(docs|\.claude|apps\/mobile|apps\/desktop|scripts|\.github\/ISSUE_TEMPLATE)\//.test(file)) {
    return true;
  }
  if (/^\.github\/workflows\/[^/]+$/.test(file)) return true;
  if (file === ".github/dependabot.yml" || file === ".coderabbit.yaml") return true;
  // CI checks out tracked files only, so an ignore rule changes nothing it runs.
  if (file === ".gitignore" || file.endsWith("/.gitignore")) return true;
  // Markdown is documentation everywhere but the web app and the packages it
  // imports, where a file may be read at build or test time.
  if (file.endsWith(".md") && !/^(apps\/web|packages)\//.test(file)) return true;
  return false;
}

/** Whether a change touching `files` needs the web E2E suite, and why. */
export function e2eNeeded(files) {
  const list = files.map((f) => f.trim()).filter(Boolean);
  if (list.length === 0) {
    return { needed: true, reason: "no changed files listed, so running E2E to be safe" };
  }
  const relevant = list.filter((f) => !isOutsideWebE2e(f));
  if (relevant.length > 0) {
    const shown = relevant.slice(0, 5).join(", ");
    const more = relevant.length > 5 ? ` and ${relevant.length - 5} more` : "";
    return { needed: true, reason: `the change touches ${shown}${more}` };
  }
  return {
    needed: false,
    reason: `all ${list.length} changed files are outside what web E2E tests`,
  };
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * The decision for this checkout. A pull_request run checks out GitHub's test
 * merge of the head into the base, so the PR's files are the diff from its
 * first parent (the base) — the same base the migration order check uses.
 */
export function decide(eventName, run = git) {
  if (eventName !== "pull_request") {
    return { needed: true, reason: `a ${eventName || "non-PR"} run always runs E2E`, files: [] };
  }
  let files;
  try {
    run(["rev-parse", "--verify", "--quiet", "HEAD^2"]);
    // --no-renames lists both ends of a move: with rename detection on, a file
    // moved out of apps/web into a skipped directory would show only its new path.
    files = run(["diff", "--no-renames", "--name-only", "HEAD^1", "HEAD"]).split("\n");
  } catch {
    return {
      needed: true,
      reason: "couldn't diff the PR's test merge commit, so running E2E to be safe",
      files: [],
    };
  }
  return { ...e2eNeeded(files), files: files.filter(Boolean) };
}

if (isMainModule(import.meta.url)) {
  const { needed, reason, files } = decide(process.env.EVENT_NAME);
  console.error(`E2E ${needed ? "needed" : "not needed"}: ${reason}.`);
  if (files.length > 0) console.error(`Changed files:\n  ${files.join("\n  ")}`);
  console.log(`needed=${needed}`);
}
