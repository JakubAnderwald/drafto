// Persistent state for the real-time support agent.
//
// File: <repo-root>/logs/support-state.json — gitignored, perms 0600.
// Loaded once per agent run, mutated in memory by policy.mjs and the agent
// loop, written back atomically (temp file + rename) at the end.
//
// Schema:
//   {
//     issues: {
//       "<n>": {
//         reporterEmail:           string,           // inbound Zoho fromAddress, lower-cased;
//                                                    // recorded by support-agent.sh after a
//                                                    // successful filed-issue. nightly-support.sh
//                                                    // reads this to gate auto-implementation
//                                                    // — see ADR-0025.
//         zohoThreadId:            string,           // Zoho thread the customer reads. Written
//                                                    // by record-filed-issue (3rd positional)
//                                                    // when the inbound mail was threaded, or
//                                                    // by set-issue-field — support-agent.sh
//                                                    // does that when a customer reply on a
//                                                    // linked thread arrives for an issue
//                                                    // that only had a message id. Absent for
//                                                    // first-contact ("singleton") filings,
//                                                    // which Zoho never gives a threadId.
//         zohoMessageId:           string,           // inbound Zoho messageId the issue was
//                                                    // filed from (record-filed-issue
//                                                    // --message-id). The progress-email route
//                                                    // when there is no zohoThreadId:
//                                                    // `zoho-cli reply <messageId>` threads by
//                                                    // In-Reply-To without one. Issue #658.
//         zohoSubject:             string,           // inbound subject (record-filed-issue
//                                                    // --subject), reused as the "Re:" subject
//                                                    // on message-id-routed progress emails.
//                                                    // --comment-sync and --state-sync read all
//                                                    // three via `github-sync.mjs issue-route`
//                                                    // (state wins over the issue-body footer;
//                                                    // the recipient is always reporterEmail).
//         lastGithubCommentSyncAt: ISO-8601,        // cursor for comment-sync
//         lastIssueStateSync:      ISO-8601,        // cursor for state-sync
//         lastKnownState: {
//           state:        "open" | "closed",
//           state_reason: null | "completed" | "not_planned" | "duplicate" | "reopened"
//         }
//       }
//     },
//     threads: {
//       "<zohoThreadId>": {
//         autoReplies:              [ISO-8601, ...],   // last 24h, for ≤3 cap
//         lastAdminNotificationAt:  ISO-8601 | null,   // for 24h cooldown
//         linkedIssue:              string,            // GH issue number — mirror of
//                                                       // issues[<n>].zohoThreadId for joinless
//                                                       // lookup. Written alongside zohoThreadId
//                                                       // by record-filed-issue / set-issue-field
//                                                       // (issue #422).
//         fromAddress:              string             // lower-cased customer email — mirror of
//                                                       // reporterEmail for joinless lookup
//                                                       // (issue #422).
//       }
//     },
//     senders: {
//       "<email-lower>": {
//         autoReplies: [ISO-8601, ...]                 // last 1h, for ≤5 cap
//       }
//     },
//     global: {
//       autoRepliesByDay: { "YYYY-MM-DD": number }     // daily global cap
//     },
//     escalations: {                                   // escalation.mjs, ADR-0126
//       codes: {                                       // kept 90 days
//         "<16 hex>": { messageId, threadId: string | null, issuedAt: ISO-8601 }
//       },
//       handledReplies: { "<zohoMessageId>": ISO-8601 }, // operator replies already acted on
//       unknownCodeAnswers: [ISO-8601, ...]            // last 24h, capped
//     }
//   }

import { promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

export const DEFAULT_STATE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "logs",
  "support-state.json",
);

export function emptyState() {
  return {
    issues: {},
    threads: {},
    senders: {},
    global: { autoRepliesByDay: {} },
    escalations: { codes: {}, handledReplies: {}, unknownCodeAnswers: [] },
  };
}

export async function loadState(filePath = DEFAULT_STATE_PATH) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    // An empty / whitespace-only file is treated as a fresh state. This can
    // happen if a previous run crashed between the open(O_TRUNC) and the
    // write — rare with atomic-write-via-rename, but cheap to guard against.
    if (!raw.trim()) return emptyState();
    const parsed = JSON.parse(raw);
    return mergeWithDefaults(parsed);
  } catch (err) {
    if (err.code === "ENOENT") return emptyState();
    throw err;
  }
}

export async function saveState(state, filePath = DEFAULT_STATE_PATH) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const suffix = randomBytes(6).toString("hex");
  const tmp = `${filePath}.${suffix}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

function mergeWithDefaults(parsed) {
  const base = emptyState();
  if (!parsed || typeof parsed !== "object") return base;
  return {
    issues: parsed.issues && typeof parsed.issues === "object" ? parsed.issues : base.issues,
    threads: parsed.threads && typeof parsed.threads === "object" ? parsed.threads : base.threads,
    senders: parsed.senders && typeof parsed.senders === "object" ? parsed.senders : base.senders,
    global: {
      autoRepliesByDay:
        parsed.global?.autoRepliesByDay && typeof parsed.global.autoRepliesByDay === "object"
          ? parsed.global.autoRepliesByDay
          : base.global.autoRepliesByDay,
    },
    escalations: { ...base.escalations, ...parsed.escalations },
  };
}
