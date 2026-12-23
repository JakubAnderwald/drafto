# Supabase Auth Email Templates — Runbook

The Supabase Auth emails are written in this repository, and applied to the two hosted projects by hand in the Supabase Dashboard. Merging a change to them doesn't apply it.

See [ADR 0020 — Email Design Tokens](../../../../../docs/adr/0020-email-design-tokens.md) for the look and [ADR 0126](../../../../../docs/adr/0126-polish-public-urls-and-saved-language.md) for the languages.

## The templates

| Dashboard template | Sent when                                    | Body                                       | Subject in `supabase/config.toml`        |
| ------------------ | -------------------------------------------- | ------------------------------------------ | ---------------------------------------- |
| Confirm signup     | someone signs up with email and password     | `supabase/templates/confirmation.html`     | `[auth.email.template.confirmation]`     |
| Reset password     | someone asks for a password reset            | `supabase/templates/recovery.html`         | `[auth.email.template.recovery]`         |
| Magic link         | someone asks for a passwordless sign-in link | `supabase/templates/magic-link.html`       | `[auth.email.template.magic_link]`       |
| Reauthentication   | a sensitive change needs the identity again  | `supabase/templates/reauthentication.html` | `[auth.email.template.reauthentication]` |

Each body and subject holds English and Polish. `{{ if eq (printf "%v" .Data.drafto_lang) "pl" }}` picks Polish when the account's saved language is Polish, and English otherwise. Keep the `printf`: without it, a value that isn't text fails the whole email.

## Canonical palette

These hex values mirror `EMAIL_COLORS` in `templates.ts`. `supabase-auth-emails.test.ts` fails on any other colour.

| Role       | Hex       | Use for                                  |
| ---------- | --------- | ---------------------------------------- |
| Primary    | `#3525cd` | Button background, link color            |
| Foreground | `#1f1b17` | Body text                                |
| FG muted   | `#6b6360` | Muted body copy, footer link color       |
| FG subtle  | `#9c9590` | Smallest secondary text (footer caption) |
| Background | `#fff8f5` | Body/page background                     |
| BG subtle  | `#fcf2eb` | Tables, highlighted callouts             |
| Border     | `#eae1da` | Horizontal rules, table borders          |

## Applying a change

Do this **on dev first**, check the emails, then repeat on prod only after explicit user confirmation.

1. Open **Authentication → Emails → Templates** in the Supabase Dashboard (`https://supabase.com/dashboard/project/<ref>/auth/templates`):
   - **Development**: ref `huhzactreblzcogqkbsd` (`drafto-dev`)
   - **Production**: ref `tbmjbxxseonkciqovnpl` (`drafto.eu`)
2. For each template that changed, paste the whole file as the body, and the text between the single quotes of `subject = '…'` as the subject. Save.
3. Check on dev. Dev has no SMTP of its own, so it delivers only to addresses of the Supabase organization's members, 2 emails an hour ([environments](../../../../../docs/architecture/environments.md)). With an account on such an address, ask for a password reset, change the language in Settings, and ask again. One email should be all English and the other all Polish, the subject included.
4. Once both projects have the change, add the `hosted-config-applied` label to the PR ([ADR 0065](../../../../../docs/adr/0065-factory-hosted-config-gate.md)).

To undo a change, take the previous version of the template file and of its `subject` line in `supabase/config.toml` from git, and paste both into the dashboard, dev first. The body and the subject are saved separately.
