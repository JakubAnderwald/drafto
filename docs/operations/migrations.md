# Database Migrations

Operational runbook for Supabase schema migrations and production data safety. Drafto uses two Supabase projects for full isolation — always apply migrations to dev first, verify, then prod.

See [ADR 0008: Production Data Safety Guardrails](../adr/0008-production-data-safety-guardrails.md) for the underlying rationale.

## Supabase projects

| Environment     | Project    | Ref                    | Used By                            |
| --------------- | ---------- | ---------------------- | ---------------------------------- |
| **Production**  | drafto.eu  | `tbmjbxxseonkciqovnpl` | Vercel production (drafto.eu)      |
| **Development** | drafto-dev | `huhzactreblzcogqkbsd` | Local dev, Vercel previews, CI/E2E |

## Migration workflow

1. Write the migration SQL under `supabase/migrations/` as `YYYYMMDD000001_<name>.sql`: a 14-digit version, dated today, newer than every migration on main and not used by another open PR — see [Migration versions must sort last](#migration-versions-must-sort-last). A new table or view in `public` needs its `GRANT`s in the same migration — see [New tables need explicit grants](#new-tables-need-explicit-grants). A new `SECURITY DEFINER` function revokes `EXECUTE` and grants it back only to the roles that call it, in the same migration — see [`SECURITY DEFINER` functions: revoke, then grant](#security-definer-functions-revoke-then-grant).
2. Scan for destructive patterns, missing grants and a stale version:

   ```bash
   pnpm migration:check
   ```

3. Before the first `supabase db push` of a PR's migration to dev, bring the branch up to date with current main and check again. Once dev has applied a version, renaming it takes a [repair](#renaming-a-migration-dev-already-applied). On a branch that is already pushed, merge main (or use GitHub's **Update branch**) rather than rebasing: a rebase needs a force-push, which the agents refuse.

   ```bash
   git fetch origin main && git merge origin/main
   pnpm migration:check
   ```

4. Verify the linked project ref:

   ```bash
   supabase projects list
   ```

5. Apply to **dev** first:

   ```bash
   pnpm supabase:link:dev && pnpm supabase:push
   ```

6. Verify on dev (run affected queries, check RLS, run E2E if relevant).
7. Apply to **prod** only after explicit user "yes":

   ```bash
   pnpm supabase:link:prod && pnpm supabase:push
   ```

When in doubt about which project is linked, re-link explicitly with `pnpm supabase:link:dev` or `pnpm supabase:link:prod`.

## Migrations and the release train

With the dark factory's release train on (`FACTORY_TRAIN=1`, [ADR-0109](../adr/0109-production-release-train.md)), merging a PR no longer ships it: a Release issue collects the merged cards, and production happens when you drag that issue to **Approved**. The database can't wait that long.

- **Push prod before you approve the train.** Every beta uses the production database, the train's candidates and the staged web deployment included. So a train's migrations must be on prod before you smoke-test its candidates, and certainly before the stores and drafto.eu get the code. The factory never pushes prod. When the train adds migrations (any file added under `supabase/migrations/` since the last web release), its Release issue lists them under **Gates**. The train won't release until you add the **`prod-migrated`** label to the Release issue, which says you pushed them. Push them with step 7 of the workflow above, after your explicit "yes", then add the label. An approved train with the label missing waits in Approved, comments once, and releases on the tick after the label appears.
- **Every migration must be expand/contract-safe.** Between the prod push and the release, today's drafto.eu and today's store apps run on the new schema. With phased and staged rollouts that lasts days, and older app versions stay on users' devices for much longer. A migration may add a table, a column with a default, or a function. It must not drop, rename or tighten anything the code already in production uses. Split such a change in two: expand now, and contract in a later train, once no production build still relies on the old shape.
- **`prod-migrated` is per train.** It goes on the Release issue, not the PR. The PR still needs `migration-approved` to merge, as before. The label covers the migrations the train showed when it first saw the label, names and SQL at the cut, like `migration-approved` covers its SQL ([ADR-0078](../adr/0078-migration-approval-tied-to-sql.md)). A re-cut that adds a migration, or changes a listed migration's SQL, takes the label off again, with a comment listing the train's migrations: push the new ones, then add it again. A migration whose SQL changed after you pushed it can't simply be pushed again, because `supabase db push` skips a version production already recorded. Ship the change as a new migration instead. A label added before the cut covers nothing yet, so add it once the Release issue lists the migrations.
- **`supabase/config.toml`.** A train that changes it waits for `hosted-config-applied` on the Release issue in the same way: apply the change to both hosted projects first ([ADR-0065](../adr/0065-factory-hosted-config-gate.md)). It isn't needed there when every PR in the train that changed the file or `supabase/templates/` already has it, added after that PR's last change to them, and the cut has them as in the newest of those PRs ([ADR-0128](../adr/0128-train-accepts-pr-hosted-config-label.md)).

With the train off, the workflow above is unchanged.

## Destructive SQL prevention

Never run any of the following against production:

- `DROP TABLE`
- `TRUNCATE`
- `DELETE FROM ...` without a `WHERE` clause
- `supabase db reset` (drops and recreates the entire database)

`pnpm migration:check` scans all `supabase/migrations/*.sql` files (or explicitly passed paths) for these patterns and blocks the push when it finds them. Run it before every migration push.

## New tables need explicit grants

From **2026-10-30** Supabase stops auto-granting the Data API roles (`anon`, `authenticated`, `service_role`) on new tables in `public`. After that, a table created without a `GRANT` returns `permission denied` to supabase-js, PostgREST and Realtime, so the feature built on it doesn't work on any platform. This also covers every replay of the migrations: a new project, a `supabase db reset --linked` on dev, a disaster-recovery rebuild. Tables created before the cutover keep their grants, and [`20261020000001_explicit_data_api_grants.sql`](../../supabase/migrations/20261020000001_explicit_data_api_grants.sql) grants them explicitly so a replay works too. See [ADR 0052](../adr/0052-explicit-data-api-grants.md).

Put the grants in the migration that creates the table, next to its RLS:

```sql
create table public.widgets ( ... );

grant select, insert, update, delete on table public.widgets to authenticated, service_role;

alter table public.widgets enable row level security;
-- policies ...
```

- `authenticated` covers the web session clients, mobile/desktop sync and Realtime. `service_role` covers `createAdminClient`, the MCP route and scripts. Grant only what the table needs. A table written only by `SECURITY DEFINER` functions gets `select`. A table with no insert or delete policy doesn't get `insert` or `delete` (see `public.profiles` in the grants migration).
- Grant `anon` only for a real signed-out read path. Today nothing signed-out touches a table.
- RLS still decides which rows a role sees. The grant only lets the Data API reach the table, so it never replaces a policy, and it can't stop a user writing a column on a row they own (that takes a column grant or a guard trigger).
- **Views** need the same grants and must be created `with (security_invoker = true)`. A default view runs with its owner's privileges, so granting it to `authenticated` would bypass RLS on every table it reads. Materialized views can't apply RLS at all, so keep them off the API and don't grant them.
- **Keys**: use `uuid` (or `generated … as identity`). A `serial` column's sequence would need its own `grant usage, select on sequence`.
- `pnpm migration:check` replays the migrations in order. It fails a `public` table or view that ends with no `GRANT` to `authenticated` or `service_role`, a view without `security_invoker`, and a `serial` column. A `GRANT` counts when it follows the `create`, in the same file or a later one. A table-level `revoke` and `drop` take access away again. Only `select` / `insert` / `update` / `delete` give Data API access. A table deliberately kept off the Data API takes `-- safety:ignore` in its `create` statement, with a comment saying why. The check matches patterns and doesn't parse SQL, so DDL run from inside a `DO $$ … $$` block goes unseen.

## `SECURITY DEFINER` functions: revoke, then grant

A `SECURITY DEFINER` function runs with its owner's privileges, so it bypasses RLS. Postgres grants `EXECUTE` on every new function to `PUBLIC`, the `public` schema's default privileges on Supabase have granted it to `anon` and `authenticated` directly as well, and PostgREST serves every function in `public` the caller can execute as `POST /rest/v1/rpc/<name>`. So a `SECURITY DEFINER` function nobody revoked is callable by anyone holding the public anon key. Issue #513 found the two 30-day purges, `cleanup_trashed_notes()` and `cleanup_note_content_history()`, open like that. [`20261113000002_attachment_orphan_sweep.sql`](../../supabase/migrations/20261113000002_attachment_orphan_sweep.sql) closed `cleanup_trashed_notes()`, and [`20261212000001_revoke_cleanup_rpc_execute.sql`](../../supabase/migrations/20261212000001_revoke_cleanup_rpc_execute.sql) closed `cleanup_note_content_history()` and restates the first.

In the migration that creates the function, right after it, revoke from all three and then grant `execute` only to the roles that call it:

```sql
create or replace function public.purge_widgets()
returns integer
language plpgsql
security definer
set search_path = public, pg_catalog
as $$ ... $$;

revoke all on function public.purge_widgets() from public, anon, authenticated;
grant execute on function public.purge_widgets() to service_role;
```

- Revoking from `public` alone isn't enough: where `anon` and `authenticated` hold grants of their own, those survive it. Name all three, whatever the project's current defaults.
- A function only the server calls (`createAdminClient`, the cron routes, scripts) gets `service_role`, like `orphaned_attachment_objects()` in [`20261113000002_attachment_orphan_sweep.sql`](../../supabase/migrations/20261113000002_attachment_orphan_sweep.sql). A function a signed-in user calls for their own data also gets `authenticated`, like `get_my_storage_usage()` in [`20261113000001_per_user_storage_quota.sql`](../../supabase/migrations/20261113000001_per_user_storage_quota.sql), which is revoked from `public, anon` only.
- pg_cron runs a job as the role that scheduled it, `postgres` for a migration, and `postgres` owns the function, so the revoke never stops a scheduled job.
- The grants belong to one signature, such as `public.orphaned_attachment_objects(integer, uuid)`. A `create or replace` with the same arguments keeps them. A new argument list, or a `drop` and `create`, makes a function with the default grants again, so repeat the revoke and grant.
- `pnpm migration:check` doesn't look at function grants. The dev live test `pnpm test:live:supabase -- --only storage-quota` calls both 30-day purges and `orphaned_attachment_objects()` as `anon` and as a signed-in user and expects a refusal.

The exceptions are functions Postgres or PostgREST runs as the requesting role, so `anon` and `authenticated` must keep `EXECUTE`:

- **RLS-policy helpers**, such as `is_admin()` and `is_approved()` in [`20260225000001_fix_rls_recursion.sql`](../../supabase/migrations/20260225000001_fix_rls_recursion.sql). Policies call them as the role that runs the query.
- **The PostgREST `pre_request` hook**, `set_request_app_client()` in [`20260427000001_client_tagging_pre_request.sql`](../../supabase/migrations/20260427000001_client_tagging_pre_request.sql). PostgREST calls it as the request's role on every request, so revoking it breaks every API call.

## Migration versions must sort last

PR #646, the fix for issue #457, added `20260922000001_guard_profile_privilege_columns.sql` on 2026-09-22 and stayed open for a month. Meanwhile main gained `20261020000001_explicit_data_api_grants.sql`. After the rebase, the PR's version was older than the newest migration the databases had applied, so `supabase db push` refused it ("Found local migration files to be inserted before the last migration on remote database") until it was forced with `--include-all`. Renaming it to a newer version was costly because dev had already applied the old one, so the rename would have had to be recorded there by hand. Main's history still holds that pair out of order. See [ADR 0057](../adr/0057-new-migrations-sort-after-base.md).

- Name a new migration `YYYYMMDD000001_<name>.sql` with today's date. If main already has a file dated today or later, take the next version after the newest one. The version is always 14 digits: the Supabase CLI orders versions as strings, so a shorter or longer one would sort out of place.
- Skip any version another open PR already adds. `node scripts/lib/migration-renumber.mjs next-version` prints the next free ones in order (`versions`), after fetching main and listing the open PRs' migrations with `gh`. A PR claims a version only with a migration it adds or renames to, not one it edits. On a branch that already has a PR, add `--own-pr <n>`: that PR's migrations then don't count as claims, and the versions start after its newest one. The factory does this for its own cards: an implement for a card with schema changes gets `versions` in its bundle and names its new migrations with them, in order ([ADR 0079](../adr/0079-factory-allocates-migration-versions.md)). Without it, two cards implemented on the same day both took `<today>000001`, as #802 and #829 did.
- The version must be newer than every migration on main **when the PR merges**, not only when it was written. A long-lived PR has to be checked again each time it takes in main.
- Renumber only your branch's own migrations. Never rename or edit one that main already has.
- Before the first `supabase db push` of a PR's migration to dev, update the branch from current main and run `pnpm migration:check` (step 3 of the [workflow](#migration-workflow)). After dev applies a version, renaming it needs the [repair below](#renaming-a-migration-dev-already-applied).
- `pnpm migration:check` enforces this when it runs with no file arguments, which is how CI runs it:
  - It finds the migrations this checkout **adds** relative to a base commit. Those are the files in `supabase/migrations/` that the base's tree doesn't have, whether they are committed, staged or untracked.
  - An added file is an error when its version is not newer than the base's newest, when another file uses the same version, or when the version isn't 14 digits.
  - An added file whose version belongs to a base file that is gone locally is a renamed migration that main already has. That is an error too, and the fix is to revert the rename, not to renumber.
  - A stale or duplicate file's error carries the `git mv` to a free version: today's `YYYYMMDD000001` or one past the base's newest, whichever is later, skipping every version in use. When one added file needs a new version, the branch's later migrations are renumbered with it, in their current order, so a stale `create` never lands after a fresh `alter` that depends on it. Those extra renames are listed under the hint, not counted as errors. Apply all of them.
  - The base is `MIGRATION_BASE_REF` when it is set and not empty. On pull requests CI sets it to the first parent of GitHub's test merge commit, which is the exact main commit the PR is being merged into. On a push to main CI sets it to the commit main pointed at before the push, so a stale migration merged past a red check (main has `enforce_admins` off, and the owner token can merge) still turns main red. Locally the base is `origin/main`.
  - With neither base, or outside a git work tree, the rule is skipped with a note. A `MIGRATION_BASE_REF` that doesn't resolve is an error, so CI can't skip it silently.
  - It judges only added files, never the order of the whole folder. Main's own out-of-order pair passes, and so does an edit to an existing migration.
  - On your machine it also warns about a version another open PR adds ([ADR 0079](../adr/0079-factory-allocates-migration-versions.md)). For each migration the branch adds whose version an open PR also adds, it prints a `WARN` naming that PR and file, and a pointer to `next-version`. It's never an error. Your checkout's own PR doesn't count: the open PR whose branch is the one you have checked out, or whose head commit is your `HEAD`. It runs only when `CI` and `DRAFTO_UNATTENDED` are unset, `origin` is this repo on GitHub, `gh auth status` succeeds and the branch adds a migration. The factory sets `DRAFTO_UNATTENDED` and checks its own PRs after each implement run. Each `gh` call gets 10 seconds and the whole lookup 30. Once the 30 are spent it stops and prints one dim note, "gave up after 30s; checked <k> of <n> open PRs". If GitHub can't be read at all, it prints a dim "Open-PR migration version check skipped" note and goes on. CI's output doesn't change.
- The check's limits:
  - It only knows the base you have. A stale local `origin/main` can miss a newer migration on GitHub, or flag a file you merged from a newer main. `git fetch origin main` fixes both.
  - In CI it can't see other open PRs. Two PRs can each pass with versions that collide or interleave, and whichever merges second fails CI once branch protection makes it update from main. Locally the warning above flags a shared version, but not an interleaved one. For factory PRs, the factory avoids the clash when it writes the migration, and when one slips through it moves the newer PR's migration, or one the implement run just added. Once one merges, it renames the second one's migrations itself ([below](#when-the-factory-renumbers-a-prs-migrations)).
  - Checking explicit paths (`bash scripts/check-migration-safety.sh <file>`) skips the rule.
- **Dev can be ahead of main.** Dev is a shared sandbox, and another open PR may already have pushed a newer migration to it. Then `supabase db push` to dev refuses your migration although `pnpm migration:check` passes. Either:
  - push it anyway with `supabase db push --include-all` after `pnpm supabase:link:dev`. That is fine on dev. If the other PR merges first, your PR will need renumbering and a [repair](#renaming-a-migration-dev-already-applied) on dev. Or
  - wait until the other PR merges, update your branch, and renumber if the check asks.

  Never use `--include-all` on prod without the usual [confirmation](#production-operation-confirmation-rules). On prod it would apply a migration out of order for real users.

### Renaming a migration dev already applied

Rename with every `git mv` the check prints, update every reference to each old version (`git grep <old version>`), and commit. For each old version that already reached dev, record the rename in dev's migration history:

```bash
pnpm supabase:link:dev
supabase migration repair --status reverted <old version>
supabase migration repair --status applied <new version>
```

`repair` only edits the migration history table (`supabase_migrations.schema_migrations`). The first command removes the old version's row, and the second adds the new one. No SQL runs again, which is right: the file's SQL is unchanged and dev already ran it. Afterwards `supabase migration list` should show local and remote in step.

Never run this against prod unless prod applied the old version too. Then it is a production database operation, and the [confirmation rules](#production-operation-confirmation-rules) apply: state the project ref, both commands and both versions, and wait for an explicit "yes".

### When the factory renumbers a PR's migrations

PRs #802 and #829 were open at the same time and both added `20261111000001`. Once #829 merged, #802 failed the order check. The factory now renames such a PR's migrations itself ([ADR 0077](../adr/0077-factory-renumbers-migrations-mechanically.md)):

- **When.** `--release` checks an Approved card whose PR adds a file under `supabase/migrations/`, before the CI gate, when main is ahead of the PR or a required check is red. `--watch` checks an In Review card when its PR is behind main, when CI is red, and before it merges main into a conflicting PR.
- **Right after implement, too** ([ADR 0079](../adr/0079-factory-allocates-migration-versions.md)). Once `--implement` opens or updates the PR, and the parity post-check passes, the factory renames the PR's migrations the same way, before the card reaches In Review, when:
  - the PR adds a migration whose version an open PR **with a lower number** also adds. The newer PR moves, the older one doesn't;
  - the implement run itself added a migration whose version **any** open PR adds. That migration is new and unreviewed, so it moves even when the other PR is newer. On a brand-new PR every migration counts as the run's.

  Its comment says which open PR already used the version. It doesn't count toward the cap below: it runs once per implement run. If the rename needs a person, it only logs that and the card goes on. Nothing is red yet, and the renumber in the bullet above catches the clash once the other PR merges.

- **What it changes.** It plans with the same order check, run on the files the merge with main would hold. It commits on the PR's head, as `Drafto factory`:
  - the `git mv` of each migration to rename (errors and moves alike);
  - the references to those files that the PR itself added. A full `<version>_<name>` is always rewritten. A bare `<version>` is rewritten only when the merge base never mentions it.

  It never touches main's files or lines, and a check (`node scripts/lib/migration-renumber.mjs verify`) proves the commit is nothing more than that. Then GitHub's update-branch merges main in. The card keeps its code review, and in Approved it keeps the approval. The `migration-approved` label stays too: it covers the migration SQL with the PR's own versions left out, while any other change to that SQL removes it ([ADR 0078](../adr/0078-migration-approval-tied-to-sql.md)).

- **The comment.** It posts one comment per renumber, with the old → new table and the dev repair, which is [the one above](#renaming-a-migration-dev-already-applied):

  ```bash
  pnpm supabase:link:dev
  supabase migration repair --status reverted <old version>
  supabase migration repair --status applied <new version>
  ```

  Run it only if dev already applied the old version (`supabase migration list` shows it). When the old version is also one of main's migrations (#802's case), dev holds one row for both files. Check which file's SQL dev actually ran. If it was the PR's, repair as above: the main file under the old version then counts as not applied, and `supabase db push --include-all` (dev only) applies it. If it was main's, the PR's migration never ran on dev, and a plain `supabase db push` applies it under the new version with no repair.

- **Prod needs nothing.** Prod is pushed only from main, after the merge, so it only ever sees the new versions.
- **When it leaves the rename to the fix loop.** It renames nothing and posts a comment, once per head, when:
  - a version isn't 14 digits, or the PR renames a migration main already has;
  - the PR's migrations create, alter or drop an object (function, table, view, policy, trigger, type, index or sequence) that one of main's newer migrations also touches, because renumbering changes which definition runs last;
  - a line the PR added names a version the merge base already mentions, so it may mean another migration.

  The card isn't held: it goes on as it did before the factory renumbered anything. With CI red for migration order, the fix loop's "Migration order" recipe renames the PR's migrations in In Review. From Approved, the card goes back to In Review first and needs your approval again. Check that rename before you approve it, above all for the object overlap. To rename by hand instead, do it as in [the section above](#renaming-a-migration-dev-already-applied) and push. The next commit goes through the check again.

- **The cap.** One card is renumbered at most `FACTORY_MAX_MIGRATION_RENUMBERS` times (default 3). After that it renames nothing and posts a comment, and the fix loop takes the rename as above. Reset the count with `node scripts/lib/state-cli.mjs factory:set-issue-field <issue> migrationRenumbers ""`.

## Production operation confirmation rules

- Require explicit user "yes" before any production database operation.
- State the target project (`tbmjbxxseonkciqovnpl`), the operation, and the affected data before asking for confirmation.
- Never batch production operations — run one operation at a time with confirmation for each.

## Backups and recovery

Production is on the Supabase **Free** tier — there are **no daily automatic backups and no Point-in-Time Recovery**. The 2026-04-24 incident (PR #323) made the cost of relying on those backups concrete: a race-condition bug overwrote one note's content, and recovery only worked because a snapshot of the WatermelonDB WAL file was still on a developer's Mac. The defenses below are the ones we actually have.

- **Per-note content history (`note_content_history`)**: a BEFORE-UPDATE trigger on `notes` archives the prior `content` jsonb on every change. Retained 30 days, then nightly `pg_cron` cleanup. See `supabase/migrations/20260425000001_note_content_history.sql` and ADR 0022. **First-line defense for content overwrites.**
- **Soft delete for notes**: deletions set `is_trashed = true`; a `pg_cron` job purges rows trashed more than 30 days ago (`supabase/migrations/20260302000001_trash_auto_cleanup.sql`). Users can self-recover any accidentally deleted note within that window.
- **Local replicas**: mobile and desktop clients keep a full WatermelonDB SQLite copy per device. These are not a formal backup, but in a worst-case server loss they are the last surviving copy of a user's notes.
- **WAL recovery script**: `scripts/recover-from-wal.py` extracts pre-corruption row versions from a client-side WatermelonDB `.db-wal` file when no other copy survives. Last-resort tool — see section 5 below.

If/when production is upgraded to the Supabase Pro tier, daily backups and PITR become available; the runbook below already references both. The defenses above remain useful regardless.

### Recovery runbook

Pick the section that matches the blast radius. **Stop writing to the affected database before restoring** — PITR restores the whole DB to a point in time, so every write between the mistake and the restore is also lost.

#### 1. Mistake is local only (not pushed)

Edit or delete the offending migration file under `supabase/migrations/` and start over. No restore needed.

#### 2. Bad migration or query hit **dev** (`huhzactreblzcogqkbsd`)

Dev is meant to break — prefer the cheapest recovery:

- Fix the migration file and re-run `pnpm supabase:link:dev && pnpm supabase:push`, **or**
- Restore via the Supabase dashboard → dev project → Database → Backups, **or**
- If dev is throwaway, `pnpm supabase:link:dev` then `supabase db reset --linked` to wipe and re-apply all migrations on the linked dev project. **Never run `supabase db reset --linked` against prod.** From 2026-10-30, a reset re-creates every table without Supabase's old automatic grants, so the app can reach them only through the explicit `GRANT`s in the migrations. See [New tables need explicit grants](#new-tables-need-explicit-grants).

#### 3. Bad migration or query hit **prod** (`tbmjbxxseonkciqovnpl`)

1. **Stop the bleeding.** Do not run further migrations, queries, or deploys. Consider putting the app in read-only / maintenance mode if the bug is still actively corrupting data.
2. **Find the exact timestamp just before the mistake.** Check `git log` on the offending migration, CI run time, or Supabase logs (Dashboard → Logs).
3. **Open** Supabase dashboard → `drafto.eu` project (`tbmjbxxseonkciqovnpl`) → Database → Backups → **Point in Time Recovery**.
4. **Pick the timestamp** and trigger the restore. This restores the entire database — every write between the chosen timestamp and now is lost, including legitimate user activity. Accept this trade-off only if the damage is worse than the lost writes.
5. **Fix the root cause in git** — revert/repair the migration file so the next `supabase db push` does not reapply the same bad SQL.
6. **Post-mortem**: add a regression case to `pnpm migration:check` if the pattern wasn't caught, and record the incident in an ADR if the fix changes a process or convention.

#### 4. You only need to recover specific rows (e.g. a bad `DELETE FROM notes WHERE …`)

**For `notes.content` overwrites within the last 30 days, check the history table first** — it's almost always the right answer and doesn't disturb other user activity:

```sql
select content, content_updated_at, archived_at
  from public.note_content_history
 where note_id = '<id>'
 order by archived_at desc;

-- Restore the version you want:
update public.notes
   set content = (select content from public.note_content_history where id = '<history-id>'),
       updated_at = now()
 where id = '<note-id>';
```

If history isn't sufficient (older damage, deleted notes, or a different column), full PITR is overkill — it clobbers unrelated user activity. Preferred path on a paid plan:

1. In the Supabase dashboard, restore PITR **into a new temporary project** (not over prod).
2. `pg_dump` only the affected rows from the temp project.
3. `INSERT` them back into prod under transaction, with constraints disabled only if necessary and re-enabled after.
4. Delete the temporary project once verified.

If your plan tier does not expose "restore into a new project," contact Supabase support before touching prod — they can perform the side restore for you.

#### 5. Damage is older than the PITR retention window (or there is no PITR)

Production is on the Free tier today, so this is the _normal_ case for damage older than 30 days. Remaining options, in order of viability:

- **`note_content_history`** (≤ 30 days, content overwrites only): see section 4 above.
- **Mobile/desktop users**: their WatermelonDB SQLite files (`apps/mobile/src/db/`, same schema on desktop) still hold their notes. Two paths:
  - **Live DB still readable**: open the `.db` file with `sqlite3` and `SELECT content FROM notes WHERE remote_id = '...'`.
  - **Live DB already corrupted but `.db-wal` exists**: run `scripts/recover-from-wal.py` against the WAL file. It walks every commit group in the WAL and prints each pre-corruption version of the row. This is exactly how the 2026-04-24 incident was recovered.

  Example (the actual 2026-04-24 incident invocation):

  ```bash
  python3 scripts/recover-from-wal.py \
    --wal ~/Library/Containers/eu.drafto.mobile/Data/Documents/watermelon.db-wal \
    --db  ~/Library/Containers/eu.drafto.mobile/Data/Documents/watermelon.db \
    --note-id <supabase-uuid>
  # ...inspect candidates, then emit SQL for the right one:
  python3 scripts/recover-from-wal.py ... --emit-sql restore.sql --pick 1
  ```

  There is no automated re-ingest — reconstruction is manual per user.

- **Web-only users**: effectively unrecoverable. Communicate honestly with affected users.

### Preventative guardrails to lean on

- `pnpm migration:check` — inspects all `supabase/migrations/*.sql` files (or explicitly passed paths) and blocks `DROP TABLE`, `TRUNCATE`, bare `DELETE`, and `public` tables / views the Data API can't reach (no `GRANT`) or shouldn't (a view without `security_invoker`). Run with no paths, it also blocks a new migration whose version doesn't sort after the base branch's newest, duplicates another, isn't 14 digits, or renames one main already has (see [Migration versions must sort last](#migration-versions-must-sort-last)).
- `supabase projects list` before every prod push — confirms which ref is currently linked. Easy to forget when switching between dev and prod.
- Require explicit user "yes" before any prod database operation; state the project ref, operation, and affected data first.
- Apply every migration to dev first and verify before touching prod.
- **Migration safety hook** (`.claude/hooks/migration-stats-{pre,post}.sh` + `scripts/migration-stats.mjs`) — Claude Code automatically snapshots row counts on critical tables (`notes`, `note_content_history`, `notebooks`, `attachments`, `profiles`, `api_keys`) before every `supabase db push` / `pnpm supabase:push` / `supabase db reset` and diffs them after. Decreases on user-data tables print a loud `⚠ DECREASE` alert. The hook is observability-only and never blocks the migration; it runs against whichever project is currently linked, so it works for both dev and prod. Any other linked project is skipped: `migration-stats.mjs` maps only those two refs to a key in `supabase service keys.txt`.

## Related

- [ADR 0008: Production Data Safety Guardrails](../adr/0008-production-data-safety-guardrails.md)
- [ADR 0006: Dev/Prod Environment Separation](../adr/0006-dev-prod-environment-separation.md)
- [ADR 0052: Explicit Data API Grants in Migrations](../adr/0052-explicit-data-api-grants.md)
- [ADR 0057: New Migrations Must Sort After the Base Branch](../adr/0057-new-migrations-sort-after-base.md)
- [ADR 0109: Production Release Train](../adr/0109-production-release-train.md)
- [Local dev setup](./local-dev-setup.md) — installing the Supabase CLI
