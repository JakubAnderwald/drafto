# Architecture Decision Records (ADR)

This directory contains Architecture Decision Records for Drafto.

An ADR captures a significant architectural decision along with its context, reasoning, and consequences. They serve as a log of **why** the system is shaped the way it is.

## When to write an ADR

Create a new ADR when you make a decision that:

- Introduces or replaces a technology, library, or service
- Changes the project structure or module boundaries
- Defines a new pattern or convention for the codebase
- Affects data flow, storage, or API design
- Has trade-offs that future contributors should understand

## File naming

ADRs use sequential numbering with a kebab-case title:

```
NNNN-short-title.md
```

Examples: `0001-use-supabase-for-auth.md`, `0002-adopt-app-router.md`

## Template

Every ADR follows the template in [0000-adr-template.md](./0000-adr-template.md).

## Index

| #                                                                              | Title                                                                           | Status             | Date       |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------ | ---------- |
| [0000](./0000-adr-template.md)                                                 | ADR Template                                                                    | N/A                | 2026-02-24 |
| [0001](./0001-data-model-and-rls-strategy.md)                                  | Data Model and RLS Strategy                                                     | Accepted           | 2026-02-24 |
| [0002](./0002-api-route-conventions.md)                                        | API Route Conventions                                                           | Accepted           | 2026-02-24 |
| [0003](./0003-blocknote-editor-configuration.md)                               | BlockNote Editor Configuration                                                  | Accepted           | 2026-02-25 |
| [0004](./0004-design-system-css-variables.md)                                  | Design System with CSS Custom Properties                                        | Superseded by 0014 | 2026-03-03 |
| [0005](./0005-dark-mode-implementation.md)                                     | Dark Mode Implementation                                                        | Accepted           | 2026-03-04 |
| [0006](./0006-dev-prod-environment-separation.md)                              | Dev/Prod Environment Separation                                                 | Accepted           | 2026-03-04 |
| [0007](./0007-evernote-import.md)                                              | Evernote Import                                                                 | Accepted           | 2026-03-04 |
| [0008](./0008-production-data-safety-guardrails.md)                            | Production Data Safety Guardrails                                               | Accepted           | 2026-03-07 |
| [0009](./0009-mobile-app-technology-choices.md)                                | Mobile App Technology Choices                                                   | Accepted           | 2026-03-07 |
| [0010](./0010-offline-sync-strategy.md)                                        | Offline Sync Strategy with WatermelonDB                                         | Accepted           | 2026-03-07 |
| [0011](./0011-app-store-deployment-strategy.md)                                | App Store Deployment Strategy                                                   | Superseded by 0016 | 2026-03-08 |
| [0012](./0012-search-implementation.md)                                        | Search Implementation                                                           | Accepted           | 2026-03-14 |
| [0013](./0013-automated-support-pipeline.md)                                   | Automated Support Pipeline                                                      | Superseded by 0024 | 2026-03-14 |
| [0014](./0014-digital-atelier-design-system.md)                                | Digital Atelier Design System                                                   | Accepted           | 2026-03-19 |
| [0015](./0015-desktop-app-technology-choice.md)                                | Desktop App Technology Choice                                                   | Accepted           | 2026-03-29 |
| [0016](./0016-local-fastlane-builds.md)                                        | Local Fastlane Builds                                                           | Accepted           | 2026-03-31 |
| [0017](./0017-mcp-server-for-claude-cowork.md)                                 | MCP Server for Claude Cowork                                                    | Accepted           | 2026-04-11 |
| [0018](./0018-oauth-google-apple.md)                                           | OAuth with Google and Apple                                                     | Accepted           | 2026-04-12 |
| [0019](./0019-email-infrastructure-and-approval-flow.md)                       | Email Infrastructure and Account Approval Flow                                  | Partly superseded  | 2026-04-20 |
| [0020](./0020-email-design-tokens.md)                                          | Email Design Tokens                                                             | Accepted           | 2026-04-21 |
| [0021](./0021-shared-design-tokens.md)                                         | Shared Design Tokens in `@drafto/shared`                                        | Accepted           | 2026-04-21 |
| [0022](./0022-note-content-history.md)                                         | Note Content History Table                                                      | Accepted           | 2026-04-25 |
| [0023](./0023-per-request-client-tagging.md)                                   | Per-Request Client Tagging                                                      | Accepted           | 2026-04-27 |
| [0024](./0024-realtime-support-agent.md)                                       | Real-Time Support Agent                                                         | Accepted           | 2026-04-28 |
| [0025](./0025-support-allowlist-from-zoho-sender.md)                           | Support Allowlist Gate from Zoho Sender                                         | Accepted           | 2026-05-03 |
| [0026](./0026-dark-factory-pipeline.md)                                        | Dark Factory Unattended Development Pipeline                                    | Accepted           | 2026-05-06 |
| [0027](./0027-desktop-react-version-locked-to-react-native-macos.md)           | Desktop React Version Locked to react-native-macos                              | Superseded by 0067 | 2026-07-02 |
| [0028](./0028-desktop-find-in-note.md)                                         | Desktop Find-in-Note (and the macOS Cmd+F crash)                                | Accepted           | 2026-07-06 |
| [0029](./0029-factory-ultracode-effort.md)                                     | Dark Factory Claude Effort (ultracode coding stages)                            | Accepted           | 2026-07-15 |
| [0030](./0030-in-test-scenarios-and-pre-merge-betas.md)                        | In Test Scenarios and Pre-Merge Beta Builds                                     | Accepted           | 2026-07-30 |
| [0031](./0031-personal-skills-in-cloud-sessions.md)                            | Personal Skills in Cloud Sessions                                               | Accepted           | 2026-08-12 |
| [0032](./0032-web-realtime-note-sync.md)                                       | Web Real-Time Sync for Externally Modified Notes                                | Accepted           | 2026-09-06 |
| [0033](./0033-factory-branch-safety-and-implement-verification.md)             | Factory Branch Safety and Implement Verification                                | Accepted           | 2026-09-08 |
| [0034](./0034-password-recovery-deep-links-on-mobile-and-desktop.md)           | Password Recovery via Custom-Scheme Deep Links                                  | Accepted           | 2026-09-11 |
| [0035](./0035-factory-code-review-gate.md)                                     | Factory Code Review Gate (threads block the merge)                              | Accepted           | 2026-09-12 |
| [0036](./0036-factory-coderabbit-cli-gap-fill.md)                              | Factory CodeRabbit CLI Gap-Fill Review Lane                                     | Accepted           | 2026-09-12 |
| [0037](./0037-manual-coderabbit-cli-review.md)                                 | Manual CodeRabbit CLI Review for Hand-Made PRs                                  | Accepted           | 2026-09-14 |
| [0038](./0038-account-deletion-endpoint.md)                                    | Account Deletion Endpoint for All Platforms                                     | Accepted           | 2026-09-14 |
| [0039](./0039-privacy-policy-processor-guard.md)                               | Privacy Policy Kept in Step with the Code                                       | Accepted           | 2026-10-04 |
| [0040](./0040-app-store-promote-lanes.md)                                      | App Store Submission Promotes an Existing Build                                 | Accepted           | 2026-09-27 |
| [0041](./0041-factory-ci-red-and-cancelled-checks.md)                          | Factory Handling of Red and Cancelled CI                                        | Accepted           | 2026-10-08 |
| [0042](./0042-nightly-support-runner-owns-beta-dispatch.md)                    | Nightly Support Runner Owns Beta Dispatch                                       | Accepted           | 2026-10-08 |
| [0043](./0043-automated-macos-in-test-scenarios.md)                            | Automated macOS In-Test Scenarios                                               | Accepted           | 2026-10-10 |
| [0044](./0044-desktop-auth-web-handoff.md)                                     | Desktop Auth Returns Through drafto.eu Hand-off Pages                           | Accepted           | 2026-10-10 |
| [0045](./0045-mobile-auth-uses-pkce.md)                                        | Mobile Auth Uses the PKCE Flow                                                  | Accepted           | 2026-10-10 |
| [0046](./0046-ios-uiscene-lifecycle.md)                                        | iOS Adopts the UIScene Lifecycle                                                | Accepted           | 2026-10-10 |
| [0048](./0048-local-writes-trigger-debounced-sync.md)                          | Local Writes Trigger a Debounced Sync                                           | Accepted           | 2026-10-12 |
| [0049](./0049-apple-token-revocation-on-account-deletion.md)                   | Revoke Sign in with Apple Tokens on Account Deletion                            | Accepted           | 2026-10-12 |
| [0050](./0050-public-landing-page-via-middleware-rewrite.md)                   | Public Landing Page at `/` via Middleware Rewrite                               | Accepted           | 2026-10-17 |
| [0051](./0051-factory-browser-runner.md)                                       | Factory Browser Access Through a Locked-Down Runner                             | Accepted           | 2026-10-17 |
| [0052](./0052-explicit-data-api-grants.md)                                     | Explicit Data API Grants in Migrations                                          | Accepted           | 2026-10-20 |
| [0053](./0053-pre-in-test-verification-stage.md)                               | Pre-In-Test Verification Stage (Testing Column)                                 | Accepted           | 2026-10-21 |
| [0054](./0054-keep-machine-traffic-out-of-session-middleware.md)               | Keep Machine Traffic Out of the Session Middleware                              | Accepted           | 2026-10-24 |
| [0055](./0055-profile-privilege-column-guard.md)                               | Trigger Guard on Profile Privilege Columns                                      | Accepted           | 2026-09-22 |
| [0056](./0056-keep-credentials-out-of-the-e2e-report.md)                       | Keep Credentials Out of the E2E Report                                          | Accepted           | 2026-10-24 |
| [0057](./0057-new-migrations-sort-after-base.md)                               | New Migrations Must Sort After the Base Branch                                  | Accepted           | 2026-10-25 |
| [0058](./0058-revision-blocks-return-to-test.md)                               | Declined Revision Feedback Returns the Card to In Test                          | Accepted           | 2026-10-25 |
| [0059](./0059-keep-login-page-out-of-search-index.md)                          | Keep `/login` Out of the Search Index                                           | Accepted           | 2026-10-26 |
| [0060](./0060-dedicated-factory-build-volume.md)                               | A Dedicated ASCII Build Volume for the Factory                                  | Accepted           | 2026-10-27 |
| [0061](./0061-factory-resolves-merge-conflicts.md)                             | The Factory Resolves Merge Conflicts With Main                                  | Accepted           | 2026-10-29 |
| [0062](./0062-desktop-pkce-native-csprng.md)                                   | Desktop PKCE Draws From a Native CSPRNG                                         | Accepted           | 2026-10-25 |
| [0063](./0063-desktop-native-runtime-patches.md)                               | Desktop Patches RN Native Bugs From the App Target                              | Superseded by 0067 | 2026-10-31 |
| [0064](./0064-apple-revocation-on-web-android-macos.md)                        | Revoke Sign in with Apple on Web, Android and macOS                             | Accepted           | 2026-11-01 |
| [0065](./0065-factory-hosted-config-gate.md)                                   | Gate Factory Cards on the Hosted Supabase Config                                | Accepted           | 2026-11-01 |
| [0066](./0066-support-forward-provenance-gate.md)                              | Support Forwards Need an Allowlisted Marker                                     | Accepted           | 2026-11-01 |
| [0067](./0067-desktop-moves-to-react-native-macos-0-83.md)                     | Desktop Moves to react-native-macos 0.83                                        | Accepted           | 2026-11-02 |
| [0068](./0068-factory-runs-the-board-right-to-left.md)                         | Factory Runs the Board Right to Left                                            | Accepted           | 2026-11-08 |
| [0069](./0069-web-nonce-csp-and-security-headers.md)                           | Web Nonce CSP and Security Headers                                              | Accepted           | 2026-11-09 |
| [0070](./0070-factory-in-test-frees-slot-and-updates-behind-prs.md)            | In Test Frees Its Slot; Behind PRs Get Updated                                  | Accepted           | 2026-11-09 |
| [0071](./0071-plan-stage-browser-probe.md)                                     | Plan-Stage Browser Probe                                                        | Accepted           | 2026-11-09 |
| [0072](./0072-per-user-attachment-storage-quota.md)                            | Per-User Attachment Storage Quota in the Database                               | Accepted           | 2026-11-08 |
| [0073](./0073-factory-verification-data-checks-live-tests-uploads-admin-js.md) | Factory Verification: Data Checks, Live Tests, Uploads, Admin Steps and Page JS | Accepted           | 2026-11-11 |
| [0074](./0074-app-links-verify-on-apex-only.md)                                | App Links and Universal Links Verify on the Apex Only                           | Accepted           | 2026-11-11 |
| [0075](./0075-product-metrics-as-service-role-sql-functions.md)                | Product Metrics as Service-Role SQL Functions                                   | Accepted           | 2026-11-12 |
| [0076](./0076-factory-watch-effort-and-retry-budget.md)                        | Factory Watch Effort and Retry Budget                                           | Accepted           | 2026-11-13 |
| [0077](./0077-factory-renumbers-migrations-mechanically.md)                    | The Factory Renumbers Stale Migrations Mechanically                             | Accepted           | 2026-11-13 |
| [0078](./0078-migration-approval-tied-to-sql.md)                               | Tie `migration-approved` to the Migration SQL                                   | Accepted           | 2026-11-13 |
| [0079](./0079-factory-allocates-migration-versions.md)                         | The Factory Allocates Migration Versions Clear of Open PRs                      | Accepted           | 2026-11-13 |
| [0080](./0080-factory-model-knobs-browser-runner-scenario-writer.md)           | Factory Model Knobs for the Browser Runner and Scenario Writer                  | Accepted           | 2026-11-16 |
| [0081](./0081-reuse-pre-merge-betas-across-heads.md)                           | Reuse Pre-Merge Betas Across PR Heads                                           | Accepted           | 2026-11-16 |
| [0082](./0082-incremental-in-test-scenario-rewrite.md)                         | Incremental In Test Scenario Rewrite                                            | Accepted           | 2026-11-16 |
| [0083](./0083-planner-size-estimate-and-oversize-label.md)                     | Planner Size Estimate and Oversize Label                                        | Accepted           | 2026-11-16 |
| [0084](./0084-factory-implement-deadline-and-resume.md)                        | Factory Implement Deadline and Session Resume                                   | Accepted           | 2026-11-16 |
| [0085](./0085-detached-implement-runs.md)                                      | Detached Implement Runs                                                         | Accepted           | 2026-11-17 |
| [0086](./0086-offline-attachment-cache.md)                                     | Offline Attachment Cache on Mobile and Desktop                                  | Accepted           | 2026-11-18 |
| [0087](./0087-android-navigation-bar-follows-in-app-theme.md)                  | Android Navigation Bar Follows the In-App Theme                                 | Accepted           | 2026-11-18 |
| [0088](./0088-activity-days-instead-of-event-analytics.md)                     | Activity Days Instead of Event Analytics                                        | Accepted           | 2026-11-13 |
| [0089](./0089-macos-native-appearance-follows-in-app-theme.md)                 | macOS Native Appearance Follows the In-App Theme                                | Accepted           | 2026-11-21 |
| [0090](./0090-per-user-note-content-quota.md)                                  | Per-User Note Content Quota in the Database                                     | Accepted           | 2026-11-21 |
| [0091](./0091-interactive-issue-driving.md)                                    | Interactive Issue Driving Alongside the Factory                                 | Accepted           | 2026-11-21 |
| [0092](./0092-android-dialogs-render-in-the-activity-window.md)                | Android Dialogs Render in the Activity Window                                   | Accepted           | 2026-11-21 |
| [0093](./0093-weekly-hosting-usage-readout.md)                                 | Weekly Hosting-Usage Readout from the Vercel and Supabase Dashboards            | Accepted           | 2026-11-21 |
| [0094](./0094-open-signup-with-admin-suspend.md)                               | Open Signup with Admin Suspend                                                  | Accepted           | 2026-11-21 |
| [0095](./0095-mcp-anonymous-discovery.md)                                      | Key-less Discovery on the MCP Server                                            | Accepted           | 2026-11-21 |
| [0096](./0096-factory-test-run-screenshots-on-github.md)                       | Factory Test-Run Screenshots on GitHub                                          | Accepted           | 2026-11-10 |
| [0097](./0097-notebook-names-unique-per-user-in-app.md)                        | Notebook Names Are Unique per User, Enforced in the Apps and API                | Accepted           | 2026-11-23 |
| [0098](./0098-middleware-verifies-session-locally-with-getclaims.md)           | Middleware Verifies the Session Locally with getClaims                          | Accepted           | 2026-11-23 |
| [0099](./0099-web-reports-caught-errors-through-report-error.md)               | The Web App Reports Caught Errors Through reportError                           | Accepted           | 2026-11-24 |
| [0101](./0101-factory-pins-model-and-revision-effort.md)                       | Factory Pins Its Claude Model, and Revision Runs at xhigh                       | Accepted           | 2026-11-25 |
| [0102](./0102-factory-reruns-red-ci-after-noop-pass.md)                        | Factory Re-runs Red CI a No-op Fix Pass Left, Then Parks the Card               | Accepted           | 2026-11-25 |
| [0103](./0103-factory-oversize-hold.md)                                        | Factory Holds Unsplit Oversize Cards Before Implementing                        | Accepted           | 2026-11-25 |
| [0104](./0104-factory-split-command.md)                                        | `/split`: the Factory Files a Plan's Proposed Split                             | Accepted           | 2026-11-25 |
| [0105](./0105-factory-adr-index-union-merge.md)                                | The Factory Union-Merges the ADR Index and Allocates ADR Numbers                | Accepted           | 2026-11-25 |
| [0106](./0106-factory-device-lane.md)                                          | Factory Device Lane: Maestro on an Android Emulator and an iOS Simulator        | Accepted           | 2026-11-25 |
| [0107](./0107-mobile-attachment-cache-excluded-from-backups.md)                | Mobile Attachment Cache Excluded from Device Backups                            | Accepted           | 2026-11-25 |
| [0108](./0108-factory-tick-watchdog.md)                                        | A Separate Watchdog Alerts on a Stuck Factory Tick, and Never Kills It          | Accepted           | 2026-11-28 |
| [0109](./0109-production-release-train.md)                                     | Production Release Train                                                        | Accepted           | 2026-11-28 |
| [0110](./0110-native-search-derived-content-text.md)                           | Native Search Matches a Derived Plain-Text Column, Not Raw Note JSON            | Accepted           | 2026-11-30 |
| [0111](./0111-factory-noop-red-ci-updates-stale-base.md)                       | No-op Red on a Stale PR Gets Main Merged In; a New Failing Step a New Fix Pass  | Accepted           | 2026-11-30 |
| [0112](./0112-ci-skips-web-e2e-for-non-web-prs.md)                             | CI Skips Web E2E for PRs That Can't Affect the Web App                          | Accepted           | 2026-12-01 |
| [0113](./0113-factory-device-lane-holds-testing.md)                            | The Device Lane Holds a Testing Card Until Its Run Ends                         | Accepted           | 2026-12-01 |
| [0114](./0114-factory-follow-up-issues.md)                                     | Every Factory Stage Can Propose a Follow-up Issue; the Factory Files It         | Accepted           | 2026-12-01 |
| [0115](./0115-unattended-claude-stable-path.md)                                | Unattended Jobs Run Claude Code From One Stable, Signature-Checked Path         | Accepted           | 2026-12-05 |
| [0116](./0116-no-app-change-cards-skip-the-release-train.md)                   | Cards With No App Changes Skip the Release Train                                | Accepted           | 2026-12-06 |
| [0117](./0117-macos-secure-field-answers-as-nssecuretextfield.md)              | The macOS Secure Text Field Answers as an NSSecureTextField (rnm Patch)         | Accepted           | 2026-12-06 |
| [0118](./0118-weekly-app-store-ratings-readout.md)                             | Weekly App Store Ratings Readout from the Store APIs on the Mac Mini            | Accepted           | 2026-12-10 |
| [0119](./0119-mobile-wide-window-layout-and-ios-sdk-floor.md)                  | Mobile Wide-Window Layout and the iOS 27.1 SDK Floor for iPhone Duo             | Accepted           | 2026-12-12 |
| [0120](./0120-released-is-the-last-board-column.md)                            | Released Is the Last Board Column (Done Retired)                                | Accepted           | 2026-12-13 |
| [0121](./0121-approved-train-cards-move-to-releasing.md)                       | An Approved Release Train's Cards Move to Releasing                             | Accepted           | 2026-12-13 |
| [0122](./0122-browser-runner-front-tab-resize-and-close-order.md)              | The Browser Runner Fronts Its Tab After a Resize and Closes Its First Tab Last  | Accepted           | 2026-12-19 |
| [0123](./0123-signed-out-unknown-paths-get-a-404-from-middleware.md)           | Signed-Out Requests for Unknown Paths Get a 404 from the Middleware             | Accepted           | 2026-12-21 |
| [0124](./0124-stable-claude-copy-is-a-whole-app-bundle.md)                     | The Stable Claude Copy Is a Whole App Bundle                                    | Accepted           | 2026-12-22 |
| [0125](./0125-shared-i18n-catalogue.md)                                        | One Shared, Typed Message Catalogue for English and Polish                      | Accepted           | 2026-12-22 |
| [0126](./0126-reply-to-close-support-escalations.md)                           | Close Support Escalations by Replying, and Self-Updating Support Agent          | Accepted           | 2026-12-23 |
| [0127](./0127-polish-public-urls-and-saved-language.md)                        | Polish Public Pages Have Their Own URLs, and Accounts Remember Their Language   | Accepted           | 2026-12-23 |
| [0128](./0128-train-accepts-pr-hosted-config-label.md)                         | The Release Train Accepts the PRs' Own Hosted-Config Label                      | Accepted           | 2026-12-25 |
| [0129](./0129-watchdog-alerts-sooner-on-a-dialog.md)                           | The Tick Watchdog Alerts Sooner When a macOS Dialog Is Up                       | Accepted           | 2026-12-25 |
| [0130](./0130-native-app-language-choice.md)                                   | iOS and Android Follow the Device's Language, and Send a Choice to the Account  | Accepted           | 2026-12-26 |
| [0131](./0131-macos-app-language.md)                                           | macOS Follows the Mac's Language, and Its Menu Bar Is Titled from the Catalogue | Accepted           | 2026-12-26 |
| [0132](./0132-release-train-writes-the-store-texts.md)                         | The Release Train Writes the Store Texts                                        | Accepted           | 2026-12-27 |
| [0133](./0133-flag-store-ratings-that-could-not-be-read.md)                    | Flag Store Ratings That Could Not Be Read                                       | Accepted           | 2026-12-28 |
