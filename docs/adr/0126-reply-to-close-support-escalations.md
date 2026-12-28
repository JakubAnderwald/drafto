# 0126 — Close Support Escalations by Replying, and Self-Updating Support Agent

- **Status**: Accepted
- **Date**: 2026-12-23
- **Authors**: Jakub Anderwald, Claude

## Context

An escalated support message stays in the Zoho Inbox with `Drafto/Support/NeedsHuman`, which is deliberately not a finished state, so the operator gets the same email again every 24 hours. The only way to end it was to sign in to Zoho as `support@drafto.eu` and move the message. In December 2026 a cold pitch and a Zoho sign-in notice repeated for three days.

A plain reply to the escalation email was unsafe: it arrived as new support mail, which the agent could answer or file as a public GitHub issue.

The same emails showed a second problem. #1028 had added the full message to them two days earlier, but the Mac mini's primary checkout, which the support agent runs from, was never updated. Unlike the factory, the support agent had no self-update.

## Decision

**Reply commands.** The operator replies `done` or `spam` to an escalation email. `scripts/lib/escalation-reply.mjs` labels the original message `Resolved` or `Spam`, both finished states. Any other text changes nothing and gets an email saying so.

- The runner handles the reply before the cooldown check and before Claude. No model sees it.
- Each customer message gets a random 64-bit code, kept for 90 days in `logs/support-state.json` and sent as `[ref:<code>]` in the subject. A reply counts only if it comes from `SUPPORT_ADMIN_EMAIL` and carries a known code, because a From address can be forged. A valid code from another address closes nothing and doesn't reach Claude; the operator is told. Replies without a valid code are answered at most 5 times a day.
- The code belongs to one message. Closing it also closes older messages on the thread, never newer ones.
- The command must be the only text above the signature or the quoted email.
- `zoho-cli send` adds the code, the reply instructions and the customer's full message to the email. The model writes only the reason and the draft.

**Self-update.** Live runs of `support-agent.sh` first fast-forward the checkout to `origin/main` and restart if it moved (`scripts/lib/checkout-update.sh`). The primary checkout is also the operator's working tree, so it is never reset: another branch, uncommitted changes, local commits, a running nightly job or a running release build leave it alone, with a warning in the log. `SUPPORT_AUTOPULL=0` turns it off.

## Consequences

- **Positive**: an escalation is closed from any mail client with one word; the email holds the whole message; merged support fixes go live on the next tick.
- **Negative**: a checkout left on another branch or with uncommitted changes still runs old code, and only the log says so. Escalation emails sent before this change have no code and can't be closed by reply.
- **Negative**: rolling this change back sends pending replies to Claude and drops the stored codes, so before a rollback label waiting replies `Resolved` or unload the launchd job.
- **Neutral**: unanswered escalations still repeat daily. Closing uses labels, so the message stays in the Zoho Inbox folder.

## Alternatives Considered

- **Send each escalation only once.** Rejected: a forgotten customer would never resurface.
- **Let Claude interpret the reply.** Rejected: free text would reach a session that can email customers and file public issues, and a misread reply could close real mail.
- **Trust the sender address alone.** Rejected: it can be forged, and a forged `done` would hide a customer's message.
- **Put the code in the body.** Rejected: some clients drop the quoted text, but all keep the subject.
- **`git reset --hard`, as the factory does.** Rejected: the factory has its own worktree, while this one is the operator's.
