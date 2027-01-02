# 0128 — The Release Train Accepts the PRs' Own Hosted-Config Label

- **Status**: Accepted (amends [0109](./0109-production-release-train.md))
- **Date**: 2026-12-25
- **Authors**: Jakub Anderwald, with Claude Code

## Context

A PR that changes `supabase/config.toml` merges only once the change is live on dev and prod. For what can't be probed, the operator says so with the `hosted-config-applied` label on the PR ([ADR-0065](./0065-factory-hosted-config-gate.md)). The release train has its own gate: a train that changes the file waits for the same label on the Release issue ([ADR-0109](./0109-production-release-train.md)).

The train never looked at the PRs. Train #1042 carried PR #1045, whose email templates were applied to both projects and whose label was on before the merge. The approved train still stopped and told the operator to apply them.

## Decision

When a train changes `supabase/config.toml`, it finds every commit on `main` in it, merge commits included, that touched that file or `supabase/templates/` (the email bodies the file points at), and the PR that merged each one. The gate is open without a label on the Release issue when all of these hold (`configVouchers` in `scripts/lib/release-train-decide.mjs`):

- every one of those commits was merged into `main` by a PR that carries `hosted-config-applied`;
- each label went on after the PR's last commit to those files, so a label for an earlier version doesn't count. A rebase after the label re-dates the commits, and the train then asks;
- the cut has those files as at the head of the newest of those PRs. A PR merged while behind `main` can land a combination nobody confirmed.

The train checks at the cut, records the PR numbers in `hostedConfigPrs`, and names them on the Release issue under **Gates**. It checks again at the drag, so taking the label off a PR closes the gate. In every other case it asks for the label on the Release issue, which still works. When GitHub can't be read, the gate stays closed and the next tick tries again.

The drag to **Approved** is still the production approval. `prod-migrated` is unchanged: `migration-approved` on a PR approves the SQL and doesn't say that production has it.

## Consequences

- **Positive**: the operator confirms a hosted config change once, on the PR.
- **Negative**: the train trusts the PR label as much as the merge did. A setting undone in the dashboard between the merge and the release isn't noticed. The Release issue's label didn't catch that either, unless the operator looked again.
- **Neutral**: a train that changes only the templates, not `config.toml`, has no config gate.
- **Neutral**: a PR that changed only Redirect URLs passes its own gate by probe, without a label, so its train still asks.

## Alternatives Considered

- **Copy the label onto the Release issue.** Rejected: a label there means the operator added it for this cut, and the train takes it off when the cut changes. A label the factory adds itself would blur that.
- **Drop the train's config gate**, since each PR passed its own. Rejected: a commit pushed without a PR, or a merge by hand, skips the PR gate.
- **Read the hosted settings through the Management API.** Rejected in ADR-0065: it needs a token with full account access on the Mac mini.
