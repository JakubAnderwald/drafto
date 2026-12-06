# Offline Sync

**Status:** shipped **Updated:** 2026-11-22

## What it is

Mobile and desktop clients store notebooks, notes, and attachments in a local
SQLite database and reconcile with Supabase on an opportunistic schedule so the
app remains fully functional without a network connection.

## Current state

Shipped on iOS, Android, and macOS. The web app is not part of this sync loop —
it reads and writes Supabase directly. Mobile and desktop share the same
WatermelonDB schema (version 4), the same row mappers, and the same
`synchronize()` driver, so sync behavior is identical on all three native
platforms. `DatabaseProvider` owns sync scheduling ([ADR-0048](../adr/0048-local-writes-trigger-debounced-sync.md)).
A sync runs on login, app-foreground, network reconnect, every 30 s when there
are pending changes, and 1.5 s after the last local edit when online, so new
screens only need to write to WatermelonDB (mobile's older screens still call
`sync()` after a write). A `sync()` call made while a sync is running joins it
instead of being dropped, and the run makes another pass if the caller's write
is still unpushed. Mobile uploads queued attachments before pushing metadata;
desktop uploads them after, and makes one more pass after an upload so the
attachment's new status is pushed too. After each successful sync, the sync code
also sends the UTC days the app was opened ([Activity ping](#activity-ping)).

## Activity ping

Each sync also tells the server on which UTC days the app was opened, so weekly
active users include people who only read their notes
([product metrics → Activity days](./product-metrics.md#activity-days-usage_daily),
[ADR-0088](../adr/0088-activity-days-instead-of-event-analytics.md)). It sends
days only: no note, screen or action. `apps/{mobile,desktop}/src/db/activity-days.ts`
holds the logic, identical on both apps.

- **Marking a day.** `syncDatabase()` starts `markAppOpened(db)` on entry,
  before the in-flight latch, and doesn't wait for it there, so coalescing and
  `resetSyncState()` behave as before. A sync marks today only when it starts
  while the app is in front (`AppState.currentState` is `active`). Reconnect and
  retry syncs also run in the background, and the macOS app keeps running after
  its window is closed, so those mark nothing; their ping still sends the days
  already queued. The login and foreground syncs start even without a network
  and then fail, which is how days spent offline get queued. `DatabaseProvider`'s
  `AppState` listener also calls `markAppOpened` when the app comes to the
  front: its `sync()` can join a pass that started in the background, which
  marked nothing, and joining never reaches `syncDatabase()`. That pass's ping,
  or the next sync's, sends the day.
- **The queue.** The days live in WatermelonDB's `localStorage` under one key,
  `drafto_activity_days`, as `{ days, lastSent }`. It keeps the 30 newest days
  at most (`ACTIVITY_QUEUE_MAX_DAYS` in `@drafto/shared`). Today isn't added
  again once it equals `lastSent`, so after today has been sent the queue stays
  empty until the next UTC day: at most one ping per day per device. A
  `lastSent` after today was sent while the device clock ran ahead, and the
  server dropped it as a future day, so marking a day forgets it.
  Then the real day isn't held back when it comes. That only happens when the
  server's date couldn't be read (see Sending).
- **Sending.** After `synchronize()` resolves, `syncDatabase()` frees the
  in-flight latch, waits for the mark, then calls
  `flushActivityDays(db, supabase, clientTag)`, unless sign-out reset the
  sync while the mark was still waiting. That sends the whole queue
  through `record_activity` (`recordActivity` in `@drafto/shared`). On success
  it reads the queue again, removes only the days the server took (a day marked
  in the meantime stays), and moves `lastSent` to the newest of them. When
  `record_activity` adds fewer rows than days sent, `recordActivity` asks
  `get_server_time` for the server's date and leaves out any day after it: a
  device clock running a few minutes ahead sends its new day just after its own
  midnight, and the server drops that day as a future one. That day stays
  queued for the next sync instead of becoming `lastSent`, which would have
  kept it from being queued again when it really comes. The caller that
  started the sync waits for the ping at most `ACTIVITY_PING_MAX_WAIT_MS`
  (10 s). A ping that hasn't answered by then carries on in the background with
  its days still queued. Because the latch is already free, a sync started
  while the ping is out (sign-out's final sync, a follow-up pass for a local
  edit) runs its own `synchronize()` and pushes, rather than joining a sync
  whose push has already finished.
- **A failed ping never fails the sync.** The flush runs inside a try/catch and
  never rejects, so the sync's result doesn't change. It only logs a
  `console.warn`, because the native apps have no Sentry SDK. The queue is kept
  and the next successful sync sends it again.
- **One writer at a time.** `markAppOpened` and `flushActivityDays` run their
  read-modify-write through one module-level promise chain, so overlapping
  syncs can't lose a day.
- **Per user.** `unsafeResetDatabase()` clears `localStorage` with the rest of
  the local database on sign-out and on an account switch
  (`providers/auth-provider.tsx`, `lib/data/local-identity.ts`), so one user's
  days are never sent under another user's session. Before that reset,
  sign-out's `resetSyncState()` calls `invalidateActivityDays()`: a mark or
  flush started for the user signing out (a flush whose call is still out, say)
  then writes nothing, so it can't put that user's days or `lastSent` into the
  next user's queue. A sync that `resetSyncState()` superseded sends no ping.
- **The tag.** `lib/supabase.ts` exports `clientTag`, the same value it sends as
  the `x-drafto-client` header: `mobile-ios`, `mobile-android` or
  `desktop-macos`. Mobile's fallback `mobile` (neither iOS nor Android) isn't a
  tag `usage_daily` accepts, so such a device keeps its queue and never sends it.
- **Waiting for approval.** Mobile syncs for a signed-in user who isn't
  approved yet (the pull just comes back empty), so it pings too.
  `record_activity` answers such a user with 0 and records nothing, and the
  client drops those days like any sent day, so a user on the waiting list
  never counts as active. The day the user is approved isn't sent again from
  that device once it has been dropped.

### Offline attachment cache

Attachments show offline ([ADR-0086](../adr/0086-offline-attachment-cache.md)).
Each app keeps a copy of image attachments under
`<Documents>/attachment-cache/<storage path>` (each segment mapped one-to-one
by `attachmentCacheRelativePath`):

- A picked image is copied straight there; it is uploaded from there and kept
  after the upload. Until its row is written it is held, so nothing deletes
  it. The row's `local_uri` still goes to `null` once uploaded; the cache is
  keyed by `file_path`, so the schema is unchanged. Any other file waits in
  `attachments/` and is deleted once uploaded.
- After each successful sync pass, `prefetchAttachmentImages` downloads up to
  25 uncached images (100 MB) of notes not in the trash, newest first, on any
  network; images over 20 MB wait until they are viewed. Opening a note also
  caches an image it had to fetch.
- An index (`AttachmentCacheIndex`) keeps each file's size, its last use and
  the running total, filled by one walk and saved to `.index.json` in the
  cache, so last use survives a restart.
- Over its cap (300 MB mobile, 1 GB desktop) the cache evicts least recently
  used files first, never a file whose row is `pending`, `failed` or
  `quota_exceeded`, or one still held.
- After the first sync of a session, `cleanupOrphanedFiles` deletes cached
  files whose attachment or note is gone (trashed notes keep theirs).
- `deleteAllLocalAttachments` (sign-out and the identity guard) wipes it.
- On iOS and macOS the cache also holds the editor's page, in `.editor/`
  (`src/lib/editor-page.ts`), so WebKit can read the cached images. The walk
  skips that folder like `.partial/` and `.index.json`, so the page is never
  indexed, evicted or swept; the next editor writes it again after a wipe.
- The cache is left out of device backups
  ([ADR-0107](../adr/0107-mobile-attachment-cache-excluded-from-backups.md)).
  On iOS, `ensureAttachmentCacheRoot()` (`src/lib/data/attachment-cache-root.ts`)
  creates the folder and flags it `isExcludedFromBackup` through the local
  `backup-exclusion` native module, once per launch and again when the folder is
  created again after a sign-out wipe. A write still goes ahead if the flag
  can't be set, so the iOS exclusion holds only once setting the flag succeeds:
  until a later call sets it, an iCloud backup can include the cache. On
  Android the folder is in Auto Backup's `file` domain, which expo-secure-store's
  include-only rules (`sharedpref` alone) already leave out;
  `__tests__/unit/android-backup-rules.test.ts` pins that. Desktop sets
  `NSURLIsExcludedFromBackupKey` in `ensureDir`.
- A backup can't bring back a picked image that hadn't uploaded yet. The cache
  is the only copy of such an image, and the cache isn't in the backup (on iOS,
  unless the backup was taken while the flag couldn't be set, as above; then
  the copy may be in it after all). Otherwise, on iOS
  the database is (WatermelonDB keeps it in `Documents`), so after a restore the
  row comes back pending with no file. Its upload fails with "Local file not
  found", the row turns `failed`, and every retry fails the same way. The user
  has to attach the image again from the original. On Android the backup has
  neither the database nor the cache, since only `sharedpref` is backed up, so
  the row is gone as well.

The editor shows a cached image through a `file://…#drafto-attachment=<path>`
src; see [editor.md](./editor.md). Opening a non-image attachment still needs
the network.

## Code paths

| Concern                                | Path                                                                                                           |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Mobile schema (version 4)              | `apps/mobile/src/db/schema.ts`                                                                                 |
| Mobile migrations                      | `apps/mobile/src/db/migrations.ts`                                                                             |
| Mobile WatermelonDB instance           | `apps/mobile/src/db/index.ts`                                                                                  |
| Mobile models                          | `apps/mobile/src/db/models/{notebook,note,attachment}.ts`                                                      |
| Mobile sync driver (pull / push)       | `apps/mobile/src/db/sync.ts`                                                                                   |
| Mobile sync orchestration + triggers   | `apps/mobile/src/providers/database-provider.tsx`                                                              |
| Mobile attachment upload queue         | `apps/mobile/src/lib/data/attachment-queue.ts`                                                                 |
| Attachment cache (mirrored)            | `apps/{mobile,desktop}/src/lib/data/attachment-{cache,resolver,prefetch}.ts`                                   |
| Attachment cache policy (shared)       | `packages/shared/src/storage/attachment-cache-{policy,index}.ts`, `attachment-prefetch.ts`                     |
| Desktop schema (must match mobile)     | `apps/desktop/src/db/schema.ts`                                                                                |
| Desktop migrations                     | `apps/desktop/src/db/migrations.ts`                                                                            |
| Desktop WatermelonDB instance          | `apps/desktop/src/db/index.ts`                                                                                 |
| Desktop models                         | `apps/desktop/src/db/models/{notebook,note,attachment}.ts`                                                     |
| Desktop sync driver                    | `apps/desktop/src/db/sync.ts`                                                                                  |
| Desktop sync orchestration             | `apps/desktop/src/providers/database-provider.tsx`                                                             |
| Desktop attachment upload queue        | `apps/desktop/src/lib/data/attachment-queue.ts`                                                                |
| Shared sync helpers                    | `packages/shared/src/sync/remote-change.ts`, `packages/shared/src/sync/local-edit.ts`                          |
| Activity ping and day queue (mirrored) | `apps/mobile/src/db/activity-days.ts`, `apps/desktop/src/db/activity-days.ts`                                  |
| Shared day logic and `recordActivity`  | `packages/shared/src/activity/`                                                                                |
| Activity ping tests                    | `apps/{mobile,desktop}/__tests__/db/activity-days.test.ts`, `apps/{mobile,desktop}/__tests__/db/sync.test.ts`  |
| Supabase tables (source of truth)      | `supabase/migrations/*notebooks*`, `*notes*`, `*attachments*`                                                  |
| Server timestamp RPC                   | `get_server_time` Supabase function                                                                            |
| Sync driver tests                      | `apps/desktop/__tests__/db/sync.test.ts`, `sync-mappers.test.ts`                                               |
| Schema / migration tests               | `apps/desktop/__tests__/db/{schema,migrations,models}.test.ts`                                                 |
| Sync UI + perf tests                   | `apps/mobile/__tests__/components/sync-status.test.tsx`, `apps/mobile/__tests__/performance/sync-perf.test.ts` |

## Offline banner

While the device has no connection, mobile and desktop show a red "You are
offline" strip, then a green "Back online — syncing..." for 2 s after the
connection returns. The state machine is `nextOfflineBannerVariant()` with
`RECONNECTED_HOLD_MS` in `packages/shared/src/network/offline-banner.ts`. The
`useOfflineBannerState()` hook (`apps/{mobile,desktop}/src/hooks/use-offline-banner-state.ts`,
identical on both) is a thin wrapper: it feeds the machine `useNetworkStatus()`
(NetInfo `isConnected`) and runs the hold timer. Web has no offline banner.

The banner is part of the layout flow, never an overlay. Until 1.4.7 it was
`position: absolute` with `zIndex: 100` over the whole app, so it covered the
header's Back arrow and took its taps (PrimeTestLab report 10668, M-03).

- **Mobile (iOS, Android).** Each screen draws its own banner below its header.
  `offlineScreenLayout` (`apps/mobile/src/components/navigation/offline-screen-layout.tsx`)
  is the react-navigation `screenLayout` of the root `<Stack>` (`app/_layout.tsx`)
  and of `<Tabs>` (`app/(tabs)/_layout.tsx`); it skips `(tabs)` on the root stack,
  whose tabs wrap themselves. The header keeps its own status-bar padding, so there
  is no blank strip. `OfflineBannerProvider` (`src/providers/offline-banner-provider.tsx`)
  runs the state once for the app, and tracks the focused screen: each screen's layout
  reports its route key, whether it is headerless and its banner's height while it is
  focused, and gives the slot up on blur or unmount. The banner itself
  (`src/components/offline-banner.tsx`) only draws (`testID="offline-banner"`,
  `accessibilityRole="alert"`).
- **Headerless screens** (login, reset-password, waiting-for-approval, and the
  RouteGuard loading view) have nothing to cover, so the banner goes at the very top
  there, fills the status-bar area, and the screen below it sees a top safe-area
  inset of 0. The status bar then gets white icons. `SystemBars`
  (`src/components/system-bars.tsx`) is the app's only `<StatusBar>` and picks that
  from the provider (`useOfflineBannerCoversStatusBar()`): light while the focused
  screen is headerless and a banner shows, the theme's style otherwise. The banner
  mounts no `StatusBar` of its own, so a pushed screen with a header goes back to
  the theme's style. A user who opens the app offline
  on the login screen still learns why sign-in fails.
- **Offsets.** `useOfflineBannerHeight()` (`src/hooks/use-offline-banner-height.ts`)
  is the banner's height above the current screen. The note editor adds it to its
  Android keyboard offset (`app/notes/[id].tsx`), login and reset-password use it as
  theirs, and sign-up and forgot-password add it to their header height; otherwise
  the form sits behind the keyboard by that much while offline. Toasts start below
  the focused screen's banner (`useFocusedOfflineBanner()` and `toastTopOffset()` in
  `src/components/toast.tsx`): below header plus banner, or on a headerless screen
  just clear of the banner at the top. The tree has the same shape with or without the
  banner, so a connection change resizes the note editor's WebView but never
  remounts it.
- **macOS.** `apps/desktop/src/components/offline-banner.tsx` is the first child of
  `MainScreen`'s column (`src/screens/main.tsx`), so it pushes the three panes down
  instead of covering the sidebar's top row and the note list's "New note" button.
  For VoiceOver (#872), the strip itself is the accessibility element: `accessible`,
  labelled with its message, role `text` (`AXStaticText`, AXIdentifier `offline-banner`).
  react-native-macos exposes neither a `<Text>` nor a plain View, and maps role
  `alert` to `AXUnknown`, so `useAccessibilityAnnouncement()`
  (`src/hooks/use-accessibility-announcement.ts`) has VoiceOver speak each new message.
  The in-test harness reads it with `banner_text` (`e2e/in-test/lib/ax.sh`); step B10 of
  `458-sync-gating.sh` asserts it while offline.
- **E2E.** `apps/mobile/e2e/android-only/10-offline-banner-header.yaml` and
  `ios-only/10-offline-banner-header.yaml`, run by `run-qa-10668-e2e.sh`, tap the
  header Back button while offline and end on an offline note; the host check
  `banner-clear-of-back` then reads the hierarchy and fails if the banner overlaps the
  Back button or sits above the header.

## Related ADRs

- [0009 — Mobile App Technology Choices](../adr/0009-mobile-app-technology-choices.md)
- [0010 — Offline Sync Strategy with WatermelonDB](../adr/0010-offline-sync-strategy.md)
- [0015 — Desktop App Technology Choice](../adr/0015-desktop-app-technology-choice.md)
- [0048 — Local Writes Trigger a Debounced Sync](../adr/0048-local-writes-trigger-debounced-sync.md)
- [0086 — Offline Attachment Cache on Mobile and Desktop](../adr/0086-offline-attachment-cache.md)
- [0088 — Activity Days Instead of Event Analytics](../adr/0088-activity-days-instead-of-event-analytics.md)
- [0107 — Mobile Attachment Cache Excluded from Device Backups](../adr/0107-mobile-attachment-cache-excluded-from-backups.md)

## Cross-platform notes

There is no true shared package for the sync layer — `apps/mobile/src/db/` and
`apps/desktop/src/db/` are parallel copies that must stay byte-for-byte
equivalent. Per `CLAUDE.md`, any change to schema, models, or sync on one side
must be mirrored on the other in the same PR. Web is out of scope: Next.js talks
to Supabase directly through `apps/web/src/lib/supabase/`, so the only
server-side sync contract is Postgres itself (no dedicated `/api/sync` route
exists).

Shared type source is `@drafto/shared` (`packages/shared/src/types/database.ts`)
— both sync drivers import `Database["public"]["Tables"]["<table>"]["Row"]` from
it. This file is hand-maintained, not generated: when a column changes, update
`database.ts` by hand so both clients stay in sync.

## Modifying safely

**Sync contract invariants:**

- Pull uses `updated_at > lastPulledAt` for notebooks and notes, and
  `created_at > lastPulledAt` for attachments (attachments are immutable — no
  update path).
- The pull timestamp comes from Supabase (`get_server_time` RPC); never use
  client `Date.now()` unless the RPC fails (then fall back to `Date.now() - 5s`).
- Every pull sends rows as `updated`, the first sync included, and both drivers
  pass `sendCreatedAsUpdated: true` to `synchronize()`. With that flag,
  WatermelonDB creates a missing local record without logging
  `[Sync] Server wants client to update record …`. Rows created on another
  device reach incremental pulls this way. `created` stays empty, because with
  the flag on WatermelonDB logs an error for any `created` row.
- A first sync is `lastPulledAt == null`: WatermelonDB passes `null`, not the
  `undefined` its type suggests, when a database has never pulled. A first sync
  pulls with no `updated_at` / `created_at` cursor, still capped at `max_rows`
  (see "Open investigation" below), and desktop skips server-deletion detection
  on it.
- Push order: notebooks -> notes -> attachments (notes depend on notebooks;
  attachments on notes).
- Attachments only push when `upload_status === "uploaded"`; pending blobs stay
  queued until `processPendingUploads()` finishes.
- Attachment rows are inserted with `ON CONFLICT DO NOTHING`
  (`upsert(rows, { onConflict: "id", ignoreDuplicates: true })`), both by
  `uploadSingleAttachment()` and by the push. `public.attachments` has no UPDATE
  policy, so a plain upsert of a row that already exists is rejected by RLS. That
  used to abort every sync after the first attachment.
- Scheduling: only `DatabaseProvider` decides when to sync. A local edit (a change
  to a record that is not `synced`, other than the upload queue updating an
  attachment; see `hasLocalEdit`) restarts a 1.5 s debounce. A sync's own writes
  leave records synced, so they never schedule another sync. Do not add
  sync-on-any-change triggers: after a partly failed push, the re-pulled notes
  change on every pass and the sync would loop. The pending count the sync
  status shows (`hasPendingChanges` / `pendingChangesCount`, local deletions
  included) refreshes 0.5 s after the last local edit, separately from the 1.5 s
  sync trigger and also while a sync runs, so an unpushed edit shows as pending
  before its sync starts. Only the most recently started check updates it.
- `sync()` never rejects. A failure is stored in `lastSyncError` and the sync
  status shows "Sync failed". A failed pass is not repeated back to back and
  reschedules nothing; the network retry timer or the next trigger runs it
  again.
- A provider-level run belongs to the session that started it. When the user
  (or, on desktop, their approval) changes, the provider forgets the run, so the
  next user's `sync()` starts its own and the old one cannot report into the new
  session. This mirrors `resetSyncState()` for `syncDatabase()`.
- The [activity ping](#activity-ping) never changes a sync's result and never
  holds the in-flight latch: the day is marked without being awaited on entry,
  and the flush runs only after `synchronize()` resolved and the latch was
  freed, inside a try/catch, with `syncDatabase()` waiting for it at most
  `ACTIVITY_PING_MAX_WAIT_MS`. So a caller only ever coalesces onto a sync whose
  push is still to come, and sign-out's final sync can't skip a note edited
  while a ping was out. Keep all three when touching `syncDatabase()` or
  `runSync`.
- Note `content` is a JSON column on Supabase and a stringified JSON column in
  WatermelonDB — round-trip with `JSON.parse` / `JSON.stringify` on every hop.
- Desktop: no sync trigger may pull for a signed-out or unapproved user. RLS
  answers an anon or unapproved select with zero rows and **no error**, which
  looks exactly like an empty server. `createPullChanges` aborts when
  `supabase.auth.getSession()` returns an error or no session (it does not check
  approval). `DatabaseProvider` starts a sync (initial, periodic, foreground,
  reconnect, local edit, retry) only when `user && isApproved`. Server-deletion detection
  skips any table whose server ID set comes back empty while synced local
  records exist. The sign-out flush in `auth-provider.tsx` calls
  `syncDatabase()` directly, so only the session gate covers it, and the local
  reset that follows discards its result.

**Conflict resolution (per ADR 0010, refined by ADR 0048):**

- The `conflictResolver` callback in `syncDatabase()` returns the `resolved`
  record WatermelonDB hands it. That record takes the remote values, except for
  the columns this device changed since its last push, which keep their local
  values (the next push then writes them to the server). One adjustment: when
  this device changed a note's `content`, the callback re-derives the local-only
  `content_text` from the resolved `content`
  ([ADR-0110](../adr/0110-native-search-derived-content-text.md)). An edit that
  keeps the visible text (bold, a heading, an image) leaves `content_text` out
  of the changed columns, so without this the resolution would pair local
  `content` with the remote `content_text`.
- WatermelonDB calls the resolver for every pulled record that differs from its
  local copy, including the echo of this device's own push (new `updated_at`,
  jsonb keys re-sorted). So the callback counts only `isVisibleRemoteChange`
  records — a changed notebook `name`, or a note's `title`, `content`
  (key-order-insensitive), `notebook_id` or `is_trashed`; never attachments — as
  `remoteChangeCount`.
- `remoteChangeCount > 0` surfaces a toast on mobile ("A note was updated from
  another device"); desktop logs it. A column both devices edited resolves to
  the local value and is not counted.
- Soft-delete only: trashing a note flips `is_trashed` / `trashed_at`; hard
  delete via `DELETE FROM notes` is reserved for attachments and purged notes.

**Schema-migration rules:**

- Bump `schema.version` in **both** `apps/mobile/src/db/schema.ts` and
  `apps/desktop/src/db/schema.ts` in lockstep.
- Add a matching step block to **both** `migrations.ts` files with the same
  `toVersion`.
- Add or update the corresponding Supabase migration under `supabase/migrations/`
  so the server row shape still matches what the mappers expect.
- Exception: a local-only derived column (such as `notes.content_text`, the
  searchable text of `content`, [ADR-0110](../adr/0110-native-search-derived-content-text.md))
  has no Supabase column. The pull mapper derives it, and the push functions'
  explicit column lists must keep it out.
- Never remove a column in a single release — downlevel clients will crash when
  they receive an unknown field. Add in one release, stop reading in the next,
  drop one after.

**Tests that catch regressions:**

- `apps/desktop/__tests__/db/sync.test.ts` and `apps/mobile/__tests__/db/sync.test.ts`
  — the remote-change counter (own-push echoes are not counted), coalescing,
  and on desktop first-sync vs. incremental, the pull's session gate, and
  deletion detection's empty-server-ID-set guard and its skip of attachments
  that haven't uploaded. Mobile's file also covers
  the pull shape and cursor.
- `apps/{mobile,desktop}/__tests__/db/activity-days.test.ts` — the day queue:
  today marked once, at most 30 days kept, only the sent days removed, a failed
  or skipped ping keeps the queue. The two `sync.test.ts` files check that the
  ping runs after a successful sync, and that a failed ping doesn't fail it.
- `apps/desktop/__tests__/db/sync-mappers.test.ts` — column mapping drift, the
  pull shape and cursor, and the attachment push's `ignoreDuplicates`.
- `apps/{mobile,desktop}/__tests__/db/sync-diagnostics.test.ts` — the real
  `synchronize()` over an in-memory LokiJS database: a first sync and an
  incremental pull of a note from another device log no `[Sync]` diagnostic.
- `apps/{mobile,desktop}/__tests__/providers/database-provider.test.tsx` — the
  identity guard, the local-edit debounce, the pending-count refresh, joining a
  running sync, no loop after a clean sync, and `lastSyncError`.
- `packages/shared/__tests__/{remote-change,local-edit}.test.ts` — which pulled
  records count as visible changes, and which local changes schedule a sync.
- `apps/desktop/__tests__/db/{schema,migrations,models}.test.ts` — structural
  checks; these fail fast when the two schemas drift.
- `apps/mobile/__tests__/performance/sync-perf.test.ts` — guards sync runtime
  on large datasets.
- `apps/mobile/__tests__/components/sync-status.test.tsx` and the matching
  desktop file — guard the UI affordances (pending badge, "Sync failed",
  a last-synced time that keeps ticking).

**Files that must change together:**

- `apps/mobile/src/db/{schema,migrations,sync,activity-days}.ts`
- `apps/desktop/src/db/{schema,migrations,sync,activity-days}.ts`
- `supabase/migrations/*` (when columns change)
- `packages/shared/src/types/database.ts` (update by hand when columns change)

## Incident: note content erasure

The desktop app has overwritten `notes.content` with the BlockNote empty doc (`[{"type":"paragraph","content":[],"children":[]}]`, 49–54 bytes) at least twice in production:

1. **2026-04-24** — first occurrence, traced to PR #323 (attachments refactor) running on a dev build. Motivated the recovery infrastructure shipped in commit `50a890f` on 2026-04-25: the `note_content_history` trigger, [`scripts/recover-from-wal.py`](../../scripts/recover-from-wal.py), and [ADR 0022](../adr/0022-note-content-history.md).
2. **2026-04-27 17:45:31 UTC** — note `4261ef83-3431-4a77-9adc-9251d8b0642c` overwritten from 40,826 bytes to 54 bytes; recovered same day from the 17:44:43 autosave row in `note_content_history`. `archived_by` was `NULL` because clients aren't tagging themselves yet.

PRs #323 and #341 narrowed the surface but a path that produces this exact failure mode still exists. Treat as a live bug, not a one-off.

### Recovery procedure

When a user reports an erased note, recovery is mechanical. Service-role key lives in `~/drafto-secrets/supabase service keys.txt`; target the prod Supabase project (`tbmjbxxseonkciqovnpl`).

```sql
UPDATE notes
SET content = (
  SELECT content
  FROM note_content_history
  WHERE note_id = '<uuid>'
    AND length(content::text) > 200
  ORDER BY created_at DESC
  LIMIT 1
)
WHERE id = '<uuid>';
```

Pick the most recent history row whose content length is non-trivial. Confirm the byte size matches the user's expectation before committing.

### Open investigation

Desktop is the only platform that has reproduced this — `apps/desktop/src/db/sync.ts` does server-side deletion detection that `apps/mobile/src/db/sync.ts` does not, which makes the desktop sync wrapper a prime suspect. Two follow-ups still open:

- Wire `SET app.client = 'desktop'` (and `'mobile'` / `'web'`) on every client write so future `note_content_history` rows populate `archived_by` and pinpoint the responsible client.
- A third recurrence is the trigger to file a tracked GitHub issue with timestamps + pre/post diff and stop guessing.

Findings from [#458](https://github.com/JakubAnderwald/drafto/issues/458) narrow that suspicion:

- **The deletion detection has never run in the app.** Its loops (added in #274) read `_status` off each fetched record, but WatermelonDB models expose sync state as `syncStatus` (`_raw._status`). No real record ever matched `"synced"`, so nothing was flagged as deleted. It cannot explain the erasures above, which are content overwrites anyway. A side effect: rows hard-deleted on the server are never removed from desktop's local database. That covers a note deleted forever from trash or purged by the 30-day trash cleanup (with its cascaded attachments), a deleted notebook and a deleted attachment. Trashing a note still syncs, because it is an `is_trashed` update. #458 kept that read as it was. Switching detection on needs `fetchAllIds()` to page past the Supabase API's `max_rows` limit (1000 locally and by default on hosted projects) first, or rows past the limit would be flagged as deleted. `fetchTable()` is unpaged too, so the pull itself is capped the same way. Detection already skips attachments that haven't uploaded (`pending`, `failed`, `quota_exceeded`). `synchronize()` marks them synced after a push even though `pushAttachmentChanges` left them out, so they would otherwise read as deleted on the server (#794).
- **Desktop could pull with no usable session or approval.** RLS answered those pulls with nothing, and `lastPulledAt` still advanced. Two paths reached such a pull:
  - **A signed-in but unapproved user.** `DatabaseProvider` gated only on `user`, so the "empty" pull moved `lastPulledAt` past rows this device never received.
  - **The sign-out flush.** `flushPendingChanges()` calls `syncDatabase()` directly and keeps running after its 10 s timeout. If `processPendingUploads()` outlasts that timeout, the flush's pull starts after `auth.signOut()` and the local reset. It then runs with the anon key and stores a `lastPulledAt` in the fresh database. `ensureLocalIdentity()` doesn't reset an empty database, so the next sign-in's pull is incremental from that timestamp, and older rows are never pulled.

  A network retry after sign-out was already blocked, because the provider clears the pending timer and `identityReadyRef`. #458 adds the session gate, which stops the flush case when its pull starts after sign-out but not when the session ends mid-pull. It also adds the `user && isApproved` gating and the empty-ID-set guard described under "Sync contract invariants".

## Verify

```bash
cd apps/mobile && pnpm test
cd apps/desktop && pnpm test
cd packages/shared && pnpm test
pnpm migration:check
pnpm typecheck
```

For a live round-trip: run the mobile dev client against the dev Supabase
project, create a note offline (airplane mode), re-enable network, and confirm
the note appears on the web app at the same timestamp.
