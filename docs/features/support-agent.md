# Support agent

**Status:** shipped **Updated:** 2026-12-23

## What it is

The real-time support pipeline: customer mail to `support@drafto.eu` is polled every 5 minutes from a Mac-mini-resident agent, classified by Claude Code, and either replied to (high-confidence questions, grounded in `docs/`), filed as a GitHub issue (bug / feature), escalated to human review (`Drafto/Support/NeedsHuman` + admin email), or dropped as spam. Linked GitHub issues sync bidirectionally with the customer's email thread — comments authored by the bot with a `<!-- drafto-progress -->` marker are forwarded as Zoho replies, and lifecycle transitions (closed / not-planned / reopened) trigger customer-facing emails. Release announcements ("Now live in TestFlight build 145") are forwarded the same way after each Fastlane release. Account-deletion and data-rights requests are never handled by the agent; they always go to a person (see [Account-deletion and data-rights requests](#account-deletion-and-data-rights-requests)).

This ADR ([0024 — Real-Time Support Agent](../adr/0024-realtime-support-agent.md)) supersedes [ADR-0013](../adr/0013-automated-support-pipeline.md) for **Stage 1** of the support pipeline. Stage 2 (`scripts/nightly-support.sh`, midnight implementation pass) and Stage 3 (`scripts/nightly-audit.sh`) keep their schedules and core behaviour.

## Current state

Shipped. The pipeline has been live since 2026-04-26; lifecycle sync (Phase G) merged 2026-04-28 in commit `d3b48fc`. The agent runs on the Mac mini via `~/Library/LaunchAgents/eu.drafto.support-agent.plist`. No `apps/web/**`, `apps/mobile/**`, `apps/desktop/**`, or `supabase/**` code is involved — this is a pure scripts-layer system.

## Code paths

| Concern                                            | Path                                   |
| -------------------------------------------------- | -------------------------------------- |
| Launchd entrypoint (5 modes, phase-gated)          | `scripts/support-agent.sh`             |
| Claude prompt (tool playbook + reply templates)    | `scripts/support-agent-prompt.md`      |
| Zoho Mail REST wrapper                             | `scripts/lib/zoho-cli.mjs`             |
| OAuth refresh helper (disk-cached access token)    | `scripts/lib/zoho-auth.mjs`            |
| One-time OAuth bootstrap                           | `scripts/lib/setup-zoho-oauth.mjs`     |
| Bundle builders (inbound, comment-batch, state)    | `scripts/lib/build-bundle.mjs`         |
| Pure policy helpers (rate limits, allowlist, etc.) | `scripts/lib/policy.mjs`               |
| State load / save (atomic, mode 0600)              | `scripts/lib/state.mjs`                |
| GitHub sync helpers + Zoho route (`issue-route`)   | `scripts/lib/github-sync.mjs`          |
| Issue-body footer parser (provenance, fallback)    | `scripts/lib/parse-issue-footer.mjs`   |
| State-mutation CLI (cooldowns, cursors, route)     | `scripts/lib/state-cli.mjs`            |
| Escalation emails: code, reply commands (rules)    | `scripts/lib/escalation.mjs`           |
| Escalation emails: Zoho calls and state            | `scripts/lib/escalation-reply.mjs`     |
| Self-update of the checkout the agent runs from    | `scripts/lib/checkout-update.sh`       |
| Stage 2 (preserved, sender-gated via state)        | `scripts/nightly-support.sh`           |
| Release-announcement walker (Fastlane post-hook)   | `scripts/comment-released-issues.mjs`  |
| Unit tests (`cd scripts && npm test`)              | `scripts/__tests__/`                   |
| Captured Zoho fixtures for golden runs             | `scripts/__fixtures__/support-emails/` |

## Architecture

```
Mail to support@drafto.eu
        │ (drafto.eu MX → mx.zoho.eu)
        ▼
Zoho Mail Inbox for support@drafto.eu
        │
        │ (every 5 min) launchd → support-agent.sh
        ▼
[zoho-cli.mjs list-pending]   ◀── Inbox messages without a Drafto/Support/* label
        │
        ▼
For each new thread / each new GitHub comment / each issue state change:
        │   build-bundle.mjs builds {kind: "inbound_thread" | "github_comment_batch" | "github_state_change", ...}
        ▼
[claude --dangerously-skip-permissions  with prompt at scripts/support-agent-prompt.md]
        │   Decides: auto-reply | escalate | classify-and-file | sync-comment | sync-state | spam
        ▼
Tools available to Claude (allow-listed only):
  - node scripts/lib/zoho-cli.mjs reply|send|add-label|add-message-label|move-to-folder|get-thread|get-content|get-headers|list-pending
  - gh issue create|comment|view|edit
  - Read-only access to docs/** (used to ground question replies)
  - Read/write under logs/support/, logs/support-state.json
        │
        ▼
[Zoho labels under Drafto/Support/*] + [Drafto/Support/Resolved | Spam folder]
+ [GitHub issue body footer — provenance, plus a routing fallback for older issues (see "Routing progress emails")]
+ [logs/support-state.json — cursors, rate-limit counters, admin-notification cooldown, and per filed issue the reporterEmail + Zoho route]
```

### State machine (Zoho-side)

| Where                                                         | Meaning                                                                 |
| ------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Inbox + no label                                              | Unhandled — agent will pick up next run.                                |
| Inbox + `Drafto/Support/Seen`                                 | Phase C labelled-only; legacy, no longer applied.                       |
| Inbox + `Drafto/Support/NeedsHuman`                           | Escalated; admin email fired (subject to 24h cooldown). Stays in Inbox. |
| `Drafto/Support/Resolved` folder + `Drafto/Support/Replied`   | Agent answered (Phase E question). Out of poll set.                     |
| `Drafto/Support/Resolved` folder + `Drafto/Support/Issue/<n>` | Filed as GitHub issue #n. Out of poll set.                              |
| `Drafto/Support/Spam` folder                                  | Dropped. Agent never re-touches.                                        |
| Inbox + `Drafto/Support/Resolved` or `Drafto/Support/Spam`    | Closed by an operator reply (`done` / `spam`). Out of poll set.         |

A customer reply on a Resolved thread automatically re-routes to Inbox (Zoho threading), and the agent sees it on the next pass.

### Issue-body footer

Every GitHub issue the agent files carries this fenced footer at the very end of the body:

```
<!-- drafto-support-agent v1
reporter-email: jane@example.com
reporter-allowlisted: false
zoho-thread-id: 1777397751089013400
zoho-message-id: 1791172614617005600
-->
```

The footer is LLM-written, so it never decides who passes the allowlist gate or who receives an email. `reporter-email` and `reporter-allowlisted` are human-readable provenance only (see [ADR-0025](../adr/0025-support-allowlist-from-zoho-sender.md)). `zoho-thread-id` and `zoho-message-id` are only a routing fallback for issues filed before the runner recorded routes in state; see the next section.

### Routing progress emails

`--comment-sync` and `--state-sync` both ask `node scripts/lib/github-sync.mjs issue-route <n>` where the customer email for issue `n` goes. It returns `{threadId, messageId, subject, to, routable}`:

- **Source.** `state.issues[<n>]` in `logs/support-state.json` wins: `zohoThreadId`, `zohoMessageId`, `zohoSubject` and `reporterEmail`. `support-agent.sh` writes them through `state-cli.mjs record-filed-issue <n> <email> [<threadId>] --message-id <id> --subject <s>`, using the Zoho entry it read before Claude ran. The footer's `zoho-thread-id` / `zoho-message-id` fill in only when state has neither id. `null`, `undefined` and empty values count as absent everywhere.
- **Recipient.** `to` is always the runner-recorded `reporterEmail`, never the footer.
- **Thread route** (`threadId` set). The prompt runs `get-thread` and replies to the thread's latest message. It addresses the email to `to`, and falls back to that message's sender only when `to` is unknown, because the latest message can be one of our own replies.
- **Message route** (no `threadId`, but a `messageId` and `to`). The prompt runs `zoho-cli reply <messageId> --to <to> --subject "<subject, or the issue title>"`. The issue-filing acknowledgement uses the same call, so the email threads on the customer's side through `In-Reply-To`.
- **No route.** `routable: false` means neither route can send. Comment-sync logs the skipped issue numbers in one line, once per daily log file and again whenever the set changes. State-sync logs a `WARNING`, records the new state and does not invoke Claude, so a lifecycle email is never left to the model to drop.
- **First comment-sync cursor.** An issue whose route was recorded at filing forwards every comment since the issue was created. An issue that became routable later starts its cursor at "now", so a customer never gets months of backlog at once. "Later" means through `set-issue-field` (an operator backfill, or a linked customer reply recording its thread), the footer fallback, or a rebuilt state file. `set-issue-field` sets the cursor on the write that completes the route, and comment-sync covers the other two cases.

> **Singleton-threadId quirk.** Zoho gives a customer's first email ("singleton") no `threadId`, and the acknowledgement reply does not return one either. Those issues route by the inbound message id. Issue #658 and earlier #360 lost every progress email before this was fixed. Once the customer replies, the reply lands in a real Zoho thread that carries the `Drafto/Support/Issue/<n>` label. `--auto-classify` then records that thread as `zohoThreadId` (only when state has none), and later emails switch to the thread route. To route an older issue by hand, run `node scripts/lib/state-cli.mjs set-issue-field <n> zohoMessageId <id>`, plus `zohoSubject <subject>`. Without a subject, the email goes out as `Re: <issue title>`, which some mail clients file as a separate conversation. The write that makes the issue routable starts its comment cursor at now, so earlier comments are not emailed. To forward them on purpose, set `lastGithubCommentSyncAt` to an earlier time afterwards. The setter refuses a literal `null` or `undefined`.

### Allowlist gate (Stage 2)

`scripts/nightly-support.sh` decides whether to spend a Claude session on a `support`-labelled issue by reading the recorded sender, not the issue body:

1. At filing time, `support-agent.sh` extracts the inbound `fromAddress` from the Zoho bundle (captured BEFORE Claude runs) and persists it to `state.issues[<n>].reporterEmail` via `state-cli.mjs record-filed-issue`.
2. At gate time, `nightly-support.sh` calls `state-cli.mjs get-reporter-email <n>` and compares the result (case-insensitive, comma-bounded) against `$SUPPORT_ALLOWLIST` from `~/drafto-secrets/support-env.sh`.
3. Two reject reasons surface: `unknown-sender` (no state entry — legacy / manually-filed / runner failure) and `not-allowlisted`. Either one labels the issue `needs-triage` and posts a comment.
4. **Manual override**: applying the `support-allowlisted` label (repo collaborators only — GitHub-authenticated, not LLM-mediated) short-circuits the gate. The next nightly run treats the issue as allowlisted regardless of the state entry, and the issue is kept in the queue even if `needs-triage` is also present. Use this for legacy issues filed before sender persistence existed (ADR-0025 "Negative" point) or one-off backfills where the operator can't easily edit `logs/support-state.json` on the Mac mini.

This eliminates the spoof window where a forged `<!-- drafto-support-agent v1 ... reporter-allowlisted: true -->` block in a customer's email body could slip through if the LLM copied it verbatim into the issue body. See [ADR-0025](../adr/0025-support-allowlist-from-zoho-sender.md) for the full rationale.

### Forwarded customer replies (step 4.5)

When a customer replies on a thread that's already linked to an issue, prompt step 4.5 posts the reply on that issue instead of filing a new one. It's posted under the Mac mini's `gh` identity, so GitHub shows it as an `OWNER` comment, the same as the operator's own. Every forward has this shape:

```
**Customer replied via support@drafto.eu:**
<!-- drafto-support-forward sender:<sender> -->

> <every line of the customer's text, blank ones included, prefixed with "> ">
```

`<sender>` is the bare, lower-cased address from the latest message's `fromAddress`. The marker is the only line besides the bold one that the agent writes itself. Everything the customer wrote is quoted, so a marker they type lands on a quoted line.

The marker matters because the dark factory reads `OWNER` comments as operator feedback: a replan in Plan Review, or a revision from In Test. Its comment detectors run every comment through `gate_support_forwards` in `scripts/factory-agent.sh` ([ADR-0066](../adr/0066-support-forward-provenance-gate.md)). A comment that mentions `drafto-support-forward` or `Customer replied via support@` counts as a forward, and only these count as feedback:

- a forward whose **one unquoted** marker names an address in `$SUPPORT_ALLOWLIST`,
- on an issue whose `reporterEmail` in `logs/support-state.json`, if it has one, is allowlisted too.

Every other forward stays on the issue for anyone to read but triggers nothing. That covers no marker, a marker only inside the quote, a malformed marker, two markers, or a non-allowlisted sender or reporter. The factory logs the comment id and the reason, never the sender or the text. The factory reads the support state from the primary checkout (`$HOME/code/drafto/logs/support-state.json`, overridable with `DRAFTO_SUPPORT_STATE_FILE`), since its own checkout has none. The forwarding itself is unchanged: every customer reply still reaches the issue.

The marker is written by the model and comes from an email `From` header, so it doesn't prove the sender's identity. It stops a stranger's reply from counting, but not a spoofed `From` header or a prompt injection that gets the agent to write an allowlisted marker. On an issue a customer filed, the recorded-reporter check still blocks those. ADR-0066 lists the follow-ups.

### Stage 2 releases (nightly beta dispatch)

The Claude session in Phase 3 **stops at the squash-merge**. It never runs a Fastlane lane or a `pnpm release:*` script. It works in `drafto-support-<n>` (branch `fix/support-<n>`) and never in the primary checkout, which the runner itself runs from. The worktree lives under `/Volumes/DraftoFactory/worktrees/` while that build volume is mounted, else under `$HOME/code` (`SUPPORT_WORKTREE_PARENT` overrides both). Dependabot fixes use `drafto-dependabot-<n>` there too. An existing worktree for the item is reused wherever it lives. Before anything else, even on a night with no items, the runner sweeps every worktree whose issue is closed or whose PR is merged or closed, including items no longer in the night's queue. Every removal, the sweep's and the one after a session, keeps and logs a worktree that holds uncommitted changes (new files included, except `next dev`'s generated `apps/web/AGENTS.md` and `CLAUDE.md`) or unpushed commits ([ADR-0060](../adr/0060-dedicated-factory-build-volume.md)). The **runner** ships the betas, in Phase 4 of `scripts/nightly-support.sh` ([ADR-0042](../adr/0042-nightly-support-runner-owns-beta-dispatch.md)):

1. `scripts/lib/support-release.mjs pending` finds `support` issues closed as _completed_ in the last 14 days (`SUPPORT_RELEASE_WINDOW_DAYS`) whose merged closing PR touched `apps/mobile` (Android and iOS), `apps/desktop` (macOS) or `packages/shared` (all three). A platform drops out once its "Now live" notice has been posted since the issue's latest close, or after 3 failed attempts.
2. `support-release.mjs main-ci` waits up to 45 min for main's required checks on `origin/main`'s head. Red or pending means retry next night.
3. Each lane is prepared in the dark factory's shared beta build roots (`scripts/lib/beta-build-root.sh`, under its pid lock) and dispatched with `dispatch-release.mjs dispatch --release-issues <n,…>`: mobile runs `release:beta:all`, macOS runs `release:beta`. Both roots are installed with `pnpm install` before the lane starts ([ADR-0067](../adr/0067-desktop-moves-to-react-native-macos-0-83.md)). The runner **waits** for each lane's exit code. A lane is killed when its log is silent for 120 min or it has run for 180 min.
4. The Fastlane hook `comment-released-issues.mjs` posts `Now live in <track>. <!-- drafto-progress --> <!-- now-live:<platform>:<build> -->` on every issue in `$DRAFTO_RELEASE_ISSUES` (and the tag range since this platform's last release), once per platform per fix. `--comment-sync` forwards it to the reporter. The Google Play closed-testing lane (`release:alpha:android`, run by hand only) posts no notice, because reporters are generally not on its tester list ([builds-and-releases.md](../operations/builds-and-releases.md#release-to-google-play-closed-testing-alpha)).
5. `support-release.mjs settle` counts a platform as shipped only if that notice appeared. Otherwise the attempt is recorded as failed in `logs/support-release-state.json` and retried on later nights. After 3 failures the issue gets `needs-manual-intervention` and an operator comment, without the progress marker, naming the lane log.

None of these spends an attempt: main CI red or pending, a build root in use or failing to prepare, a lane refused by the desktop dependency check (`assertDesktopDeps`), or the external build volume not mounted. They are simply retried the next night. The failure budget belongs to the current fix, so an issue that is reopened and fixed again starts from zero. A fix that leaves the 14-day window without shipping, because it only ever hit these outcomes, is labelled `needs-manual-intervention` with one operator comment. It never just drops out. Because the script also exits early only when nothing is pending, a fix whose build failed is retried even on nights with no open support issue.

**After a give-up:** fix the cause, then run `node scripts/lib/state-cli.mjs reset-release-attempts <n>` on the Mac mini and remove the label. Alternatively, ship by hand (`cd apps/mobile && pnpm release:beta:android|ios`, or `git pull && pnpm install && cd apps/desktop && pnpm release:beta` for desktop). The nightly log lists every platform's outcome under `Phase 4:`. Lane logs are in `logs/support-release/`.

### Fixes and the release train

While the dark factory's production release train is on (`FACTORY_TRAIN=1`, [ADR-0109](../adr/0109-production-release-train.md)), a merged fix doesn't reach drafto.eu at merge: Vercel stages the deployment, and the train promotes it once its Release issue is approved and the stores have released. So the closed/completed email changes:

- `github-sync.mjs state-change-info` adds `webShipsOnMerge` to its output: `false` while the train's state file says `enabled: true` or `webStaged: true`, otherwise `true`. The train sets `webStaged` once it sees Vercel's auto-assignment off. Turning the train off (`enabled: false`) leaves it set, because merges still don't reach drafto.eu then. Only `release-train.mjs unstage-web` clears it, after it has turned auto-assignment back on and confirmed drafto.eu serves `main`. `support-agent.sh --state-sync` copies it into the `github_state_change` bundle, because `build-bundle.mjs` passes on only the fields it knows.
- `state-change-info` also adds `liveNoticeFollows`: `true` only when the state file was read, parsed as an object and says `enabled: true`, so the train is on and its "Now live" comment will follow. It is `false` when the train is off (staged or not), or the file is corrupt or unverifiable. `support-agent.sh` copies it into the bundle the same way.
- A closed/completed issue gets one of three emails. A missing field counts as `false`.
  - "We've fixed this — live on drafto.eu now." when `webShipsOnMerge` is `true` and the fix touched web.
  - "We've fixed this.", with no release timing and no promised email, when the fix touched web, `webShipsOnMerge` isn't `true` and `liveNoticeFollows` isn't `true`: web is still staged with the train off, or the state can't be verified, so nothing is scheduled to tell the customer when it goes live.
  - "We've fixed this. It'll go out with our next release; we'll email you when it's live." for every other one: a web fix while the train is on, and any fix that didn't touch web.
- When the train ships, its "Now live" comment on the issue names each platform the fix reached and carries `<!-- drafto-progress -->`, so `--comment-sync` emails it to the customer.

The factory writes `enabled` (and the train `webStaged`) into `logs/release-train.json`, in its own checkout, and the support agent runs from the primary one. So the reader reads exactly one file:

1. `DRAFTO_RELEASE_TRAIN_STATE_FILE`, if set;
2. otherwise the factory checkout's `logs/release-train.json`. That checkout is `DRAFTO_FACTORY_CHECKOUT`, else `<DRAFTO_BUILDS_VOLUME_DIR, or /Volumes/DraftoFactory>/drafto-factory`.

It never falls back to this checkout's `logs/release-train.json`: only the factory loop keeps the file current, so a copy in the primary checkout can only be stale.

A missing file means the train is off only when it proves the train never ran: the file was named by `--train-state-file` or `DRAFTO_RELEASE_TRAIN_STATE_FILE` and its directory exists, or the factory checkout is there without one. A named file whose directory is missing (a pin onto a locked build volume) can't be verified either: it counts as on and staged, with `unverifiable: true`. When the factory checkout itself is missing (the build volume is locked or unmounted, [ADR-0060](../adr/0060-dedicated-factory-build-volume.md)), the state can't be verified, whatever the primary checkout holds: it counts as on and staged, and the output adds `unverifiable: true`. So does a missing file whose directory has gone by the time the read fails (the volume unmounted between the check and the read). A file that exists but can't be read or parsed, or a path through a regular file, also counts as on and staged, with `liveNoticeFollows: false`, so a web fix is never called live and no later email is promised. `node scripts/lib/github-sync.mjs release-train-enabled` prints `{enabled, webStaged, webShipsOnMerge, liveNoticeFollows, path}`, plus `unverifiable: true` when it applies.

### Account-deletion and data-rights requests

`support@drafto.eu` is the published email fallback for deleting a Drafto account. The public page [drafto.eu/account/delete](https://drafto.eu/account/delete), `/support`, `/privacy` and the store privacy policy (`apps/mobile/store/metadata/privacy-policy.md`) all send people who no longer have the app here. Publish no other address for this: `support@drafto.eu` is the mailbox the agent polls, so only mail sent here reaches the escalation rule below. Users who can still sign in delete their account instantly in the app; see [`auth.md` → Account deletion](./auth.md#account-deletion).

The agent has no tool that can delete an account, and an automatic answer could point someone who can no longer sign in at in-app steps, or read as if the deletion had happened. So step 5.5 of `scripts/support-agent-prompt.md` **always escalates** any message, in any language, that asks to delete or close an account or to exercise a data-protection right (erasure, access / DSAR, portability, rectification, restriction, objection, or anything citing GDPR, RODO or CCPA):

- It runs in **every phase** (D–G), before the phase gate, and ignores the classified intent and confidence. When unsure, the agent treats the message as in scope. A plain how-to question about a product feature, such as exporting a notebook, is still an ordinary `question`.
- The thread gets `Drafto/Support/NeedsHuman` (a message label for un-threaded singletons) and stays in the Inbox. The admin notification fires under the usual suppression rules, with `Reason:` starting `Account deletion / data-rights request`. The runner logs `action=escalated`.
- The agent sends no reply and files no GitHub issue, and never applies `Replied` or moves the thread to `Resolved`. On a thread already linked to an issue, step 4.5 steps aside, so the request is not quoted on the public issue either.
- The agent never states or implies that anything was deleted.
- The earlier guards still run first. The loop guard and the human-intervention check escalate to `NeedsHuman` anyway, and obvious spam (step 5) still goes to `Drafto/Support/Spam`.

**Operator procedure for an escalated request:**

1. **Verify.** `From` headers can be spoofed. Reply from Zoho to the email address registered on the Drafto account, and act only once that address confirms. The confirming reply is escalated again the same way, but the 24 h per-thread cooldown can delay the repeat admin email, so watch the thread in Zoho.
2. **Act only on what was asked.** Delete an account only for a confirmed erasure or account-closure request.
   - **Erasure, or "close my account":** delete by hand, following [`auth.md` → Account deletion](./auth.md#account-deletion). Never delete an admin account from an emailed request.
   - **Access (DSAR), portability or export:** delete nothing. Send the requester a copy of their data. If they can still sign in, point them at the web app's notebook export (`apps/web/src/components/export/export-evernote-dialog.tsx`). Otherwise export their profile, notebooks, notes and attachments by hand from the production project, following [production data safety](../operations/migrations.md).
   - **Rectification:** delete nothing. If they can still sign in, point them at editing in the app. Otherwise correct the data by hand in the production project.
   - **Restriction or objection:** delete nothing. Reply in person and decide case by case.
   - **Unclear which right is meant:** ask the requester before acting. Never delete on an ambiguous request.
3. **Tell the requester** by replying in the thread. Emailed requests are handled within 30 days. Replying yourself also trips the human-intervention check, so the agent stays out of the thread.

The golden fixture `scripts/__fixtures__/support-emails/06-account-deletion-request.json` (with its `.expected.json`) records the expected outcome.

## Cross-platform notes

- The agent itself does not touch `apps/**` or `packages/**`. It's a pure scripts-layer system on top of `gh` + the Zoho REST API.
- `scripts/comment-released-issues.mjs` is wired into both `apps/mobile/fastlane/Fastfile` and `apps/desktop/fastlane/Fastfile` after each Fastlane lane's `post_release_notes` step. Web releases (Vercel auto-deploy on merge) are announced via the `closed/completed` state-sync email, which mentions "Live on drafto.eu now." when the closing PR touched `apps/web`. With the release train on, that email says the fix goes out with the next release instead, and the train's own "Now live" comment announces web and the stores ([Fixes and the release train](#fixes-and-the-release-train)).

---

# Operational runbook

## One-time setup

### 1. DNS / MX cutover at GoDaddy

```
MX  10  mx.zoho.eu
MX  20  mx2.zoho.eu
MX  50  mx3.zoho.eu
TXT @   v=spf1 include:zoho.eu ~all              (SPF — coexists with Resend's send. subdomain SPF)
TXT zmail._domainkey  <Zoho-prescribed DKIM>     (from Zoho admin console)
TXT _dmarc            v=DMARC1; p=quarantine; rua=mailto:jakub@anderwald.info
```

Zoho's domain-verification UI is occasionally flaky and reports failure even when all four resolvers (Google, Cloudflare, Quad9, OpenDNS) and GoDaddy's authoritative servers serve the right records. **Functional test = truth:** send a real email from a third-party account to `support@drafto.eu` and confirm arrival in the Zoho Inbox.

### 2. Create the `support@drafto.eu` Zoho user

In the Zoho Mail Admin Console, add a new user under the existing `drafto.eu` organisation. Free tier allows 5 users; this consumes one. The agent OAuths as **this** user, not as the admin (`jakubanderwald@drafto.eu`).

### 3. Zoho OAuth bootstrap

Run on the Mac mini, signed in to Zoho as `support@drafto.eu` (use an incognito window where only the support user is signed in to avoid grant confusion):

```bash
node scripts/lib/setup-zoho-oauth.mjs
```

The script walks through:

1. Open <https://api-console.zoho.eu/>, create a new "Self Client" app for the agent.
2. Generate a 10-min code with scope `ZohoMail.accounts.READ,ZohoMail.messages.ALL,ZohoMail.folders.ALL,ZohoMail.tags.ALL`. The labels endpoint is at `/labels` but Zoho's scope name for it is `tags.ALL` — both must be present.
3. Paste the code; the script exchanges it via `accounts.zoho.eu/oauth/v2/token` and writes `~/drafto-secrets/zoho-oauth.json` (mode 0600) with `{client_id, client_secret, refresh_token, account_id, primary_email, datacenter}`.

If the OAuth grant must be done remotely (no terminal session that accepts paste), the same exchange can be done with a non-interactive Node one-liner that takes credentials via env vars and calls `accounts.zoho.eu/oauth/v2/token` + `mail.zoho.eu/api/accounts` directly.

### 4. Allowlist + admin env

Create `~/drafto-secrets/support-env.sh`:

```bash
export SUPPORT_ALLOWLIST="jakub@anderwald.info,joanna@anderwald.info"
export SUPPORT_ADMIN_EMAIL="jakub@anderwald.info"      # optional; defaults to jakub@
export SUPPORT_BOT_GH_USER="JakubAnderwald"            # optional; default
```

Both `support-agent.sh` and `nightly-support.sh` source this file at startup, so this is the single source of truth.

### 5. Install the launchd job

```bash
cp eu.drafto.support-agent.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/eu.drafto.support-agent.plist

# Verify
launchctl list | grep eu.drafto.support-agent
```

The plist template (replace `/Users/YOUR_USERNAME` and `/ABSOLUTE/PATH/TO/drafto`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>eu.drafto.support-agent</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>/ABSOLUTE/PATH/TO/drafto/scripts/support-agent.sh</string>
        <string>--auto-classify</string>
        <string>--phase</string>
        <string>G</string>
    </array>
    <key>StartInterval</key>
    <integer>300</integer>
    <key>StandardOutPath</key>
    <string>/ABSOLUTE/PATH/TO/drafto/logs/launchd-support-agent-stdout.log</string>
    <key>StandardErrorPath</key>
    <string>/ABSOLUTE/PATH/TO/drafto/logs/launchd-support-agent-stderr.log</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/Users/YOUR_USERNAME/.local/bin:/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin</string>
        <key>HOME</key>
        <string>/Users/YOUR_USERNAME</string>
    </dict>
</dict>
</plist>
```

`--comment-sync` and `--state-sync` are typically run from the same launchd job by chaining inside a wrapper script (or as separate plists with the same `StartInterval`); see `scripts/support-agent.sh --help` for the mode matrix.

### 6. Reuse existing `gh` CLI auth

Stage 2 already authenticates `gh` on the Mac mini for the same user. No additional GitHub credentials are required.

## Modifying safely

- **Invariants:**
  - Every label and folder the agent touches must live under `Drafto/Support/...`. `zoho-cli.mjs` rejects anything else at the CLI boundary, with a closed-suffix allowlist (`{Seen, NeedsHuman, Spam, Resolved, Replied, Issue/<n>}` for labels; `{Spam, Resolved}` for folders). Adding a new label = update the allowlist, the prompt, and `assertSupportNamespace`'s test together.
  - Zoho's `displayName` cap is **25 characters**. `Drafto/Support/NeedsHuman` is exactly 25; `Drafto/Support/Issue/<n>` fits up to 4-digit issue numbers. Do not invent labels longer than that without first verifying live (`POST /labels` returns a length error).
  - `POST /messages` (used for `reply` and `send`) rejects unknown top-level keys with `404 EXTRA_KEY_FOUND_IN_JSON`. Don't add `headers: { ... }` for `Auto-Submitted` — rely on the rate-limit caps for loop protection.
  - Replies must thread via `inReplyTo` + `toAddress` + `subject`, anchored to the latest messageId in the thread, or, for a first-contact issue with no thread, to the inbound messageId recorded at filing. `inReplyTo + threadId` together returns `404 JSON_PARSE_ERROR`. The CLI signature is `reply <messageId> --to <addr> --subject <s> --body-file <path>`.
  - Progress and lifecycle emails route only through `github-sync.mjs issue-route` (see [Routing progress emails](#routing-progress-emails)). Never route by footer content alone, and never take a recipient from the issue body. Bash decides "no route" before invoking Claude, so the prompt never has to improvise an unroutable case.
  - Customer-facing replies must be verbose, include the full GitHub URL, and explain "what happens next." The existing prompt templates encode this — keep them.
  - `nightly-support.sh` allowlist gate: read the inbound sender from `state.issues[<n>].reporterEmail` (recorded by the runner at filing time, not from the issue body). Never trust LLM-written content in the issue body for the gate decision — the body could carry a forged footer copied from a customer email. See ADR-0025.
  - Account-deletion and data-rights mail always escalates to `NeedsHuman` (prompt step 5.5, plus its exception at the top of step 4.5). Keep step 5.5 ahead of the phase gate, and never give the agent a tool that deletes, exports or edits user data. The confirmed-by-reply manual procedure is the only path for emailed requests.
  - A step 4.5 forward carries exactly one unquoted `<!-- drafto-support-forward sender:<email> -->` line, and every customer line is `> `-quoted. The factory's support-forward gate depends on both (see [Forwarded customer replies](#forwarded-customer-replies-step-45), ADR-0066). A forward without the marker is never feedback.
- **Tests that will catch regressions:**
  - `scripts/__tests__/policy.test.mjs` — loop headers, rate limits, sender allowlisting.
  - `scripts/__tests__/zoho-cli.test.mjs` — namespace gates, `add-label` / `move-to-folder` refusals, OAuth refresh-on-401 retries exactly once.
  - `scripts/__tests__/notification.test.mjs` — admin notification 24h cooldown; suppressed for allowlisted senders; suppressed when state.humanIntervened.
  - `scripts/__tests__/escalation-reply.test.mjs` — reply parsing against the HTML Zoho returns for Gmail, codes, and what each reply does.
  - `scripts/__tests__/checkout-update.test.mjs` — self-update never touches a dirty or diverged checkout, plus the runner's wiring.
  - `scripts/__tests__/state-cli.test.mjs` — counter bumps, atomic save, prior-state preservation.
  - `scripts/__tests__/state-cli-reporter-email.test.mjs` — `record-filed-issue` / `get-reporter-email` round-trip for the Stage 2 allowlist gate (ADR-0025), plus `--message-id` / `--subject` route persistence.
  - `scripts/__tests__/state-cli-set-issue-field.test.mjs` — the allowlisted route setter, including the `null` / `undefined` refusal.
  - `scripts/__tests__/build-bundle.test.mjs` — bundle shape for all three kinds, including `zoho_route`.
  - `scripts/__tests__/github-sync.test.mjs` — comment / state diffing, marker filter, platform derivation, and `resolveIssueRoute` / `issue-route` precedence (state over footer, recipient never from the footer).
  - `scripts/__tests__/parse-issue-footer.test.mjs` — footer parsing, with `null` values read as absent.
  - `scripts/__tests__/support-agent-routing.test.mjs` — `support-agent.sh` structure: both sync modes route through `issue-route`, no silent skip, deterministic no-route handling in state-sync, and route persistence at filing.
  - `scripts/__tests__/factory-support-forward-gate.test.mjs` — the factory's support-forward gate: allowlisted, stranger, markerless, quoted-forgery, malformed and reporter-mismatch forwards, the wiring at every trigger path, and step 4.5's template rendered through the real gate.
- **Files that must change together:**
  - Changing the escalation subject → `ESCALATION_SUBJECT_PREFIX` in `scripts/lib/escalation.mjs`, the prompt's "Admin notification" section, and the subject check in `support-agent.sh`.
  - Adding a new bundle kind → `build-bundle.mjs`, the prompt's "kinds" enum, `support-agent.sh`'s mode dispatch, and a new test fixture under `scripts/__fixtures__/support-emails/`.
  - Adding a new Zoho subcommand → `zoho-cli.mjs`, the prompt's "Tools" allowlist, and `zoho-cli.test.mjs`.
  - Renaming a label → `zoho-cli.mjs`'s namespace allowlist, the prompt's state-machine table, and the runbook's state-machine table above.
  - Changing step 4.5's forward format or its marker → `support_forward_filter` in `scripts/factory-agent.sh` and `factory-support-forward-gate.test.mjs`, which renders the prompt's template through the gate.
  - Changing the account-deletion email fallback → the agent must poll the new mailbox (see [One-time setup](#one-time-setup)), plus the [Account-deletion and data-rights requests](#account-deletion-and-data-rights-requests) section above, `apps/web/src/app/account/delete/page.tsx`, `apps/web/src/app/support/page.tsx`, `apps/web/src/app/privacy/page.tsx` and `apps/mobile/store/metadata/privacy-policy.md`.

## Verify

```bash
# Unit tests (same command CI runs)
cd scripts && npm test

# Dry-run against fixtures (no live API)
bash scripts/support-agent.sh --dry-run --fixture scripts/__fixtures__/support-emails/01-bug-pdf-export.json

# Live dry-run against the real Inbox (requires OAuth bootstrap)
bash scripts/support-agent.sh --dry-run

# Full live mode (Phase G)
bash scripts/support-agent.sh --auto-classify --phase G
bash scripts/support-agent.sh --comment-sync --phase G
bash scripts/support-agent.sh --state-sync --phase G
```

---

## Operating procedures

### Opening an escalated thread

The `NeedsHuman` admin email quotes the customer's message under `Message:`, so you can usually triage it from the email alone. Its `Open in Zoho` link (`https://mail.zoho.eu/zm/#mail/folder/inbox/p/<messageId>`) opens the message only in a browser signed in to Zoho as `support@drafto.eu`. In the admin's own mailbox it lands on the admin's Inbox. Mailbox delegation, which would put the support mailbox inside the admin's, is a paid Zoho feature, so use a separate browser profile or a private window signed in as `support@drafto.eu`.

The agent reads the full body of the newest five messages in a thread, which `zoho-cli.mjs get-thread --with-content 1` (or `get-content` for a single message) fetches from Zoho's `/content` endpoint and converts to plain text (`scripts/lib/email-text.mjs`). Older messages keep only the ~100-character `summary` from the `/messages/view` listing. That limit keeps the Zoho calls per run and the bundle, which reaches `claude` as a command-line argument, small.

### Closing an escalation

An escalation email repeats every 24 hours until the message is closed. To close it, reply to any of its emails from `SUPPORT_ADMIN_EMAIL` with one word:

| Reply         | Result                                                                                    |
| ------------- | ----------------------------------------------------------------------------------------- |
| `done`        | The message, and older ones on its thread, get `Drafto/Support/Resolved`.                 |
| `spam`        | The same, with `Drafto/Support/Spam`.                                                     |
| anything else | Nothing changes, and you get an email saying so. Your text is never sent to the customer. |

A signature and the quoted email below the word are fine, but don't type anything under the quote: in an HTML reply it isn't read. Keep the `[ref:…]` code in the subject: without it the reply is refused, because a From address can be forged. If the customer writes again later, the agent handles that message as usual. See [ADR-0126](../adr/0126-reply-to-close-support-escalations.md).

A code expires 90 days after the last reminder that used it. Without a valid code (it expired, or the email predates ADR-0126), move the message out of the Inbox in Zoho instead.

### Updating the agent

Live runs fast-forward the primary checkout to `origin/main` before doing anything else, so a merged change is live on the next tick. They skip it, and log `Self-update skipped`, when the checkout isn't a clean `main` or a nightly job or release build is running. If a merged fix doesn't show up, look for that line in `logs/support/`.

### Taking over a thread manually

Reply directly via Zoho webmail or the mobile app. The agent's "human-intervened" check (`policy.humanIntervened` — true when the most recent message in the thread was from the OAuth user themselves) labels the thread `Drafto/Support/NeedsHuman` and stops auto-replying. No admin notification fires (you already know).

### Recovering from an outage

- **Mac mini offline.** launchd retries on the next 5-minute interval. Failures over 1h trigger a `nightly-failure`-labelled GitHub issue via the cleanup trap in `support-agent.sh`. There is no escalation beyond that — the next online run catches up.
- **Zoho refresh token revoked.** Symptoms: persistent 401s in `logs/support/support-agent-YYYY-MM-DD.log`, repeated `nightly-failure` issues. Re-run `node scripts/lib/setup-zoho-oauth.mjs`. The disk-cached access token at `~/drafto-secrets/zoho-token-cache.json` is auto-invalidated on 401.
- **Zoho data-centre downtime.** Same as above — launchd retries, failures file an issue. No special action needed unless downtime exceeds a few hours.
- **Claude Code outage.** Pre-check still runs (`list-pending` + `gh issue list`), but `claude` invocation will fail. Mail accumulates in the Inbox and gets processed when Claude returns; the per-thread / per-sender rate limits prevent a backlog stampede.

### Rotating the OAuth client secret

The `client_secret` was pasted in chat during the original Phase-B bootstrap and should be rotated:

1. Open <https://api-console.zoho.eu/>.
2. Open the "Drafto support agent" Self Client app → regenerate `client_secret`.
3. Edit `~/drafto-secrets/zoho-oauth.json` and replace the `client_secret` field. The refresh token still works.
4. Verify with `bash scripts/support-agent.sh --dry-run`.

### Rolling back to a forwarder

If Zoho ever pulls the free tier or otherwise becomes unusable:

1. At GoDaddy, restore the `support@drafto.eu → jakub@anderwald.info` forwarder.
2. Disable the launchd job: `launchctl unload ~/Library/LaunchAgents/eu.drafto.support-agent.plist`.
3. Re-enable the Apps Script trigger in Gmail (it remained installed for rollback safety; check with the project owner whether it's still present).
4. Optionally export the Zoho mailbox via Zoho's IMAP-import tool (`mail.zoho.eu` → Settings → Import / Export).

Estimated rollback time: ~2 hours, dominated by DNS propagation.

## Related ADRs

- [0126 — Close Support Escalations by Replying](../adr/0126-reply-to-close-support-escalations.md) — reply commands and the agent's self-update.
- [0024 — Real-Time Support Agent](../adr/0024-realtime-support-agent.md) — this pipeline.
- [0066 — Support Forwards Need an Allowlisted Marker](../adr/0066-support-forward-provenance-gate.md) — the step 4.5 provenance marker and the factory gate that reads it.
- [0013 — Automated Support Pipeline](../adr/0013-automated-support-pipeline.md) — superseded for Stage 1 by 0024; Stages 2 and 3 still apply.
- [0019 — Email Infrastructure and Approval Flow](../adr/0019-email-infrastructure-and-approval-flow.md) — outbound transactional email via Resend (`hello@drafto.eu`); independent of inbound support mail (`support@drafto.eu`).
