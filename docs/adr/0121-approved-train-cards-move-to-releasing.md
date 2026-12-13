# 0121 — An Approved Release Train's Cards Move to Releasing

- **Status**: Accepted (amends [0109](./0109-production-release-train.md))
- **Date**: 2026-12-13
- **Authors**: Jakub Anderwald, with Claude Code

## Context

With the production release train on ([ADR-0109](./0109-production-release-train.md)), a merged card waits in **On Beta**. When the operator drags the Release issue to **Approved**, only the Release issue moves to **Releasing**. Its cards stay in On Beta until every platform is live, and then jump to **Released**.

App Review keeps a train in Releasing for days. Train #974 was approved on 2026-12-12, and its four cards stayed in On Beta while iOS and macOS waited for review. Any card merged in that time lands in On Beta too, but it waits for the next train, which can't cut until this one has released and its version bump has merged. The board can't tell the two kinds of card apart: On Beta mixes "approved, waiting for the stores" with "merged, not yet in a train".

## Decision

While a train is approved, its cards sit in **Releasing** next to the Release issue.

- **One idempotent step.** `syncCardColumns` in `scripts/lib/release-train.mjs` runs at the end of every train tick, and after a dry run ends. It puts the train's cards (`train.cards`) in Releasing when the train is approved (`releasing`, or `blocked` after approval), and in On Beta otherwise.
- **Recorded, not re-read.** `train.cardColumns` records the column each card was put in or found in, with On Beta for a card not listed. The step calls the board only for a card whose record differs from the column it should be in, so a settled train costs no board calls. A column query pages through the whole board, so the step never queries one.
- **Labels follow the board.** Each move also swaps the card's `status:*` label (`status:releasing`, or `status:on-beta` back), as `factory-agent.sh`'s `transition_status` does. Nothing else mirrors the board into labels. A card isn't recorded as settled until its label matches, so a failed label swap is retried on the next tick without writing the board again. `closeCard` swaps the label to `status:released` too.
- **It never fights a person.** A card someone moved to a column other than On Beta or Releasing stays there, and is recorded so it isn't looked up again. A card with `factory-pause` or an interactive session's `driver:interactive` claim isn't moved until the label comes off, like every other kill switch.
- **Best effort.** A failed move is logged and retried on the next tick. It never holds the train or its store steps.
- **Dry runs move no card.** They log the move once instead, as ADR-0109 requires.
- **`reset-train` hands the cards back.** A train is collected from On Beta only, and only before approval, so a reset train's cards in Releasing would be orphaned. `reset-train` moves them back to On Beta, with their label, before forgetting the train. It checks every card of the train on the board rather than trusting `cardColumns`, so a move whose record wasn't saved counts too. It reports only cards it actually moved. When a move or label swap fails, its output names the card to fix by hand.
- **The finish moves cards from any column.** `closeCard` already did. When the finish gives up on a card after its retries (an announcement that keeps failing), it still tries once to move the card to Released, because no later train looks in Releasing. Before this change such a card stayed in On Beta, and the next train collected it.
- **Handbacks.** Releasing stays a refused `drive-issue` handback and `move` target: only the train puts cards there. A session that claimed a card already in Releasing can hand it back in place (`release <n>` without `--to`).

The in-flight train needs no migration. A train approved before this change has no `cardColumns`, so its cards count as On Beta, and the first tick after the factory self-updates moves them to Releasing.

## Consequences

- **Positive**: the board shows where each card is. On Beta means merged and not yet in an approved train. Releasing means approved and waiting for the stores. Released means live.
- **Positive**: the `status:releasing` label now also marks cards that are rolling out, so a filter on it finds everything in the approved train. Released cards now get `status:released`. Before this, the train's board moves left them with a stale `status:on-beta`.
- **Negative**: one more board write per card per train, plus a lookup per card the first time the train settles it.
- **Neutral**: a card that a person drags between On Beta and Releasing by hand isn't moved back. The record says the card is settled, and the train ships `train.cards` whichever column the card is in.

## Alternatives Considered

- **Move the cards once, at the approval.** Rejected: it doesn't move the cards of a train approved before the change (#974), and a failed move would leave a card in On Beta for good.
- **Query the On Beta and Releasing columns every tick.** Rejected: `queryStatusItems` pages through every item on the board for each column, and a train can sit in Releasing for days.
- **Also collect cards from Releasing before approval**, to pick up a reset train's cards. Rejected: it adds a second full board scan to every idle tick. `reset-train` is the only way an approved train's cards are orphaned, so it moves them back itself.
- **A separate column for an approved train's cards.** Rejected: Releasing already means "approved, rolling out", and a new board option needs every status map changed in step.
