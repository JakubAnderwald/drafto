# 0114 — Every Factory Stage Can Propose a Follow-up Issue; the Factory Files It

- **Status**: Accepted
- **Date**: 2026-12-01
- **Authors**: Jakub Anderwald, with Claude Code

## Context

Factory sessions keep finding work that belongs in a new issue. Examples are a declined out-of-plan request in a revision, or a defect in the device lane spotted while diagnosing a run. Until now, a session could only write the issue's spec into a comment and ask the operator to file it by hand.

On #488 the operator asked the revise session to "File an infra-only factory issue for the device lane". It wrote the spec and the exact `gh issue create` command, then said it couldn't run it: `scripts/factory-prompt.md` lists the gh commands it may use, and `gh issue create` isn't one. Every stage prompt has an allowlist like this.

The locked-down lanes can't reach `gh` at all:

- the verify shell lane and the device scenario sessions (`verify-guard.mjs` denies `gh`, and their env has no token);
- the browser runner (no Bash).

[ADR-0083](./0083-planner-size-estimate-and-oversize-label.md) stated that "the factory itself never creates issues". [ADR-0104](./0104-factory-split-command.md) made the first exception: on `/split`, a splitter run with no tools prints the sub-cards, and bash files them after validating each one.

## Decision

Generalise ADR-0104's pattern to every stage. **A session proposes; bash files.**

1. **The block.** Any stage may end its output with this block:
   ```
   BEGIN DRAFTO FOLLOWUP
   [{"title": …, "why": …, "body": …}]
   END DRAFTO FOLLOWUP
   ```
   The last block in the output counts. The session never runs `gh issue create`, which stays on every refuse list. The prompts say when a session may propose an issue (one shared "Proposing a new issue" section per kind of prompt):
   - an operator comment asked for one (`"why": "asked:<commentId>"`); or
   - the session found concrete work outside its card's scope that it would otherwise report as "needs a new issue" (`"why": "out-of-scope"`).
2. **Every stage hands its output to the filer.** `followup_file_from_output <issue> <stage> <output>` in `scripts/factory-agent.sh` passes the session's output to `scripts/lib/factory-followup.mjs file`. It runs once a session ends cleanly, for each of these stages:
   - plan and replan;
   - the In Test scenario;
   - code review;
   - implement and revise;
   - watch;
   - the browser runner's `intest`, `verify` and `plan` kinds;
   - the verify shell lane (its housekeeping returns the output path, only for a session its guard vouched for);
   - the device lane. `device-scenario.mjs` keeps only the block, as `followup-issue-<platform>.txt`. It decodes the block's JSON before its secret scan (with the device account's password) and saves it re-encoded, so a JSON escape such as `\u0070` can't hide the password. `verify_device_collect` files it. A block the scan matches is dropped, and the card gets a note in fixed words saying so.

   Output with no block costs one `grep`.

3. **Checks.** Each proposal must pass:
   - the checks a `/split` sub-card meets (`checkIssueTitle` and `checkSpecBody`, now exported from `factory-split.mjs`): the issue form's six headings exactly once and in order, no marker, no HTML comment, at most 12,000 characters;
   - the spec gate (`specMissingSection`);
   - the verification lanes' secret scan (`scanLaneText`) on the decoded title and body, including the literal values of the test account's password, the bypass secret, the dev service-role key and the device account's password. A secret file that exists but can't be read stops the filing (fail closed).

   A proposal that fails is listed, with the reason, in a factory comment on the source card. The others still go ahead.

4. **Caps.**
   - At most 2 proposals per run.
   - The untrusted lanes (browser, verify, device), which read content a stranger can shape and never see operator comments, get 1 per run, out-of-scope only.
   - At most 4 per source card per day, counted from the markers on the last day's issues, read page by page. A day too busy to read whole counts as a reached cap.
5. **Filing.**
   - The body gets a `### Filed from` section (stage, source card, the asking comment's link) and the hidden marker `<!-- drafto-factory-followup:<source>:<sha256(title)[0..12]> -->`.
   - Before filing, the factory looks for that marker on an OWNER issue, open or closed, in two places:
     - the last day's issues (at least the 100 newest), which catch one just filed that the search index hasn't seen yet;
     - a search for the marker's key, which catches older ones.

     If either lookup fails, nothing is filed. A repeat run, a retried tick or a closed follow-up is therefore not filed twice.

   - `"asked:<id>"` is linked as "asked there" only when `<id>` is the operator's own comment on the source card (OWNER, no factory marker). Otherwise the issue is filed as out-of-scope work, so a stranger's comment can't be cited as the operator's request.
   - The filer then runs `gh issue create`, adds the `factory-followup` label, and runs `ensureItemForIssue`. The board's "Item added to project" workflow leaves the card in **Backlog**, which the factory ignores: a follow-up runs only once the operator drags it to Ready.
   - A comment marked `<!-- drafto-factory-followup-note:<hash> -->` on the source card links the new issue, or says why a proposal wasn't filed. The factory marker keeps it out of feedback detection, so it never starts a revision. The hash is of the note's text, so a run that repeats the same rejected proposal doesn't post the note again.
   - A rejected proposal is named in the note by its title only when that title passed the secret scan, which runs on the text exactly as the session wrote it, before any @mention defanging.
6. **Losing nothing to a gh hiccup.** When a lookup fails (recent issues, the marker search, or the card's comments an `asked:` proposal needs), the block is saved under `logs/factory/followups/pending/`. So is a source-card note gh couldn't post after the issue was filed: a replay would only find the issue by its marker and have nothing new to say. `followup_retry_pending` files or posts each one on a later `--watch` tick, and drops it after a day.
7. **Kill switch.** `FACTORY_FOLLOWUP` (default `1`). With `0`, a proposal stays in the log only.

This partially supersedes ADR-0083's "the factory never creates issues". Its Proposed split is still advice, and splitting stays `/split`'s job: the plan prompt tells the planner never to propose a part as a follow-up.

## Consequences

- **Positive**:
  - An operator asking a session to "file an issue for that" gets it filed, linked from the card, without retyping the spec.
  - Out-of-scope findings become cards instead of sentences in a reply that get lost.
  - Every stage uses one code path, including the lanes with no `gh` access.
- **Negative**:
  - Model-written text becomes public issues under the operator's identity. The checks, the secret scan, the caps, @mention defanging and Backlog placement bound this, but don't remove it.
  - A lane that misreads a page could file a noisy issue (at most one per run). The operator closes it, and its marker stops it coming back.
- **Neutral**:
  - Each prompt grows by one section.
  - The `factory-followup` label has to be created once with `scripts/setup-factory-labels.sh`.
  - The follow-up block is stripped from the device report's summary, and the browser and shell report parsers never read it.

## Alternatives Considered

1. **Add `gh issue create --project` to each prompt's allowlist.** This is the simplest change, but it can't reach the verify, device and browser lanes, which have no `gh`. It gives no validation, dedup, provenance marker or rate limit. And it puts a public-write command in prompts whose allowlists are their only guard (`--dangerously-skip-permissions`). Rejected.
2. **A file-based request (`replyDir`-style) instead of a stdout block.** It works for sessions with a writable filesystem, but not for the browser runner or the verify lane, which can't write files. A stdout block works for every stage.
3. **Send operator-asked follow-ups straight to Ready.** The operator chose Backlog for all of them: a follow-up is new scope, and dragging it to Ready is the same deliberate step as for any CLI-filed issue.
4. **Allow proposals only when an operator asks.** This would leave out-of-scope findings as text in replies, which is the problem #488 showed. The operator chose to allow both, with the caps above.
