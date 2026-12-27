# 0132 — The Release Train Writes the Store Texts

- **Status**: Accepted
- **Date**: 2026-12-27
- **Authors**: Jakub Anderwald, Claude

## Context

The release train ([ADR-0109](./0109-production-release-train.md)) ships builds, but it left the store texts to a person. Every App Store version needs a "What's New" text or Apple refuses the submission, so each release still meant typing the same news into three stores in two languages. The listing texts drifted too: the repo's files and the live pages differed, the Mac page had no Polish, and an outdated sentence about approving new accounts stayed on sale.

What constrains a solution:

- Production needs the operator's approval, and that approval is one board drag. It must stay one drag.
- An LLM session never runs a store lane and never holds a store credential. Card titles and bodies are written by others.
- The three stores behave differently. App Store Connect copies the previous "What's New" into a new version, lists released versions in no useful order, and shares the name, subtitle and privacy link between iOS and macOS, locking them while either is in review. Google Play saves notes and listing in the same edit as the release, and no API shows a listing draft saved in Play Console.
- Someone can type into a store at any moment, including between the approval and the submission.

## Decision

Between "the candidates are built" and "ready", the train prepares the store texts, shows them on the Release issue, and submits exactly what was shown.

1. **Read.** A read-only lane per platform (`release:texts*`) reads the store's current texts.
2. **Draft.** One `claude -p` call drafts "What's New" per platform in English and Polish. It gets its input on stdin and has no tools, no MCP servers, no hooks or `CLAUDE.md`, an empty working folder and an environment without credentials. Code checks its answer (shape, length, no links, addresses, issue numbers or markup, not the previous text). After three failures a general text stands in.
3. **Show and edit.** The Release issue shows every text, the listing texts that differ from the store, and the problems. The operator edits with a `/whatsnew <platform> <en|pl>` comment. Edits survive a re-cut.
4. **Approve.** The drag records the shown texts in the train's state, with a hash of what was shown. A drag made before the issue showed the current texts is sent back.
5. **Save and check.** Each promote lane gets `texts:<sha256>`, the hash of a file the train wrote. It refuses a file that doesn't match, writes only the fields that differ, reads them back, and only then submits. The file also holds what the store contained when the issue was shown, so a text typed there since is never overwritten unseen.
6. **Hold one platform, not the train.** A platform with a problem isn't submitted, and the others go on. After a fix, another drag approves just the held platforms.

The listing texts' source is the repo: `apps/mobile/store/metadata/` (with a `googlePlay` section) and `apps/desktop/store/metadata/` for what differs on the Mac. The files were first brought in line with the live pages, so the first sync doesn't bring back an older text. `FACTORY_TRAIN_TEXTS=0` turns the feature off.

## Consequences

- **Positive**:
  - A release needs no typing in the stores, and the Mac listing gets its Polish texts.
  - The approval covers the texts word for word, and a later edit on the issue or in a store can't change what ships.
  - Listing changes are reviewed in a PR like code.
- **Negative**:
  - A cut waits for three store reads and one drafting call before it is ready.
  - Listing texts come from the cut, so fixing one after the approval needs the next train.
  - drafto.eu is promoted after the store platforms, so a held platform holds the web. A link to a page that only the staged web has needs `promote-web` first.
  - A listing draft saved in Play Console stays invisible to the train. The operator has to discard it.
- **Neutral**:
  - Screenshots, review information, age rating, privacy answers and pricing stay manual.
  - TestFlight and Play internal notes are unchanged.

## Alternatives Considered

- **`deliver` and `supply` metadata uploads.** They upload whole folders, including fields we leave alone, don't compare with the store first and don't read the result back.
- **Editing the Release issue's body.** The train rewrites the body, so an edit there would be lost or would need merging. A comment has an author to check and a history.
- **Passing the texts as lane arguments.** They would put free text through a shell and through the allowlist, which accepts only exact forms. A hash is one fixed form.
- **Blocking the whole train on a text problem.** A too-long Android note would then stop an iOS fix.
- **Letting the drafting session run in the repo with read tools.** It doesn't need them, and card bodies are untrusted input.
