# 0120 — Released Is the Last Board Column (Done Retired)

- **Status**: Accepted
- **Date**: 2026-12-13
- **Authors**: Jakub Anderwald (with Claude Code)

## Context

The Drafto Factory board ended in two columns, **Released** and **Done**. The original pipeline ([ADR-0026](./0026-dark-factory-pipeline.md)) meant Done as the reporter's "final acceptance": an allowlisted reporter's "thanks" email would move a card from Released to Done, and the operator would drag the rest.

What the code does today:

- **Released** is set only by the factory. With the release train on ([ADR-0109](./0109-production-release-train.md)) a card gets there once its change is live in production, and the train closes its issue. A card with no app change is closed out to Released directly ([ADR-0116](./0116-no-app-change-cards-skip-the-release-train.md)). With the train off, `--release` moves a card there when it merges.
- **Done** is set by nothing. The email path that was meant to set it isn't in `support-agent.sh`. The only mentions of Done in code are guards that treat it as "already past Released": the train's close-out doesn't move a card back out of Done, and `drive-issue` lets a card move from Done to Released.
- GitHub's built-in "Item closed" workflow is off, so closing an issue doesn't move its card either.

So the only way into Done was a hand drag that changed nothing. The operator couldn't tell when a card should move from one column to the other, and the 83 cards in Done were a pile beside the 10 in Released.

## Decision

Released is the board's last column, and Done is removed:

- `setup-factory-board.sh` no longer lists Done. The live board's Done cards are moved to Released first, and the script is then re-run with `--allow-drop` to delete the option. The script refuses to drop an option without that flag, because dropping an option clears the Status of every card still in it.
- The `status:done` label is removed from `setup-factory-labels.sh`, from `status_label_for` / `ALL_STATUS_LABELS` in `factory-agent.sh` and from `issue-gates.mjs`, and deleted from the repo.
- The Done guards in `release-train.mjs` and `drive-issue.mjs` go, along with Done in the docs and the `drive-issue` skill.

## Consequences

- **Positive**: one place for shipped work, set only by the factory, with no manual step after Released. The board has one fewer column, and the "when do I move cards to Done?" question is gone.
- **Negative**: there is no column for "I've checked it in production". If that is ever needed, it should be a label or a comment, not a column the factory ignores.
- **Neutral**: Released will keep growing. GitHub's project "Auto-archive items" workflow, or archiving by hand, keeps it short without touching the issues.

## Alternatives Considered

- **Keep Done, drop Released** (the factory writes Done instead): Done is GitHub's default name for a last column, but Released is in the train's comments ("moves to **Released**"), its `COLUMN` map, the docs and the tests. It also says what happened to the card, which matters with a release train between merge and production. The rename would be more churn for a less precise name.
- **Keep both and give Done a meaning** (e.g. automate the reporter's acceptance email): nothing downstream reads acceptance, and the train's "Now live" comment already tells the reporter.
- **Archive the Done cards instead of moving them**: also works, but it splits shipped history between the board and the archive. Moving them keeps one place to look.
