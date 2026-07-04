# Project Memory

Last updated: 2026-07-04

## Repo state

- Workspace: `/home/tabac/git/whatsapp-calendar-contacts`
- Current branch: `improve/production-hardening`
- Branch tracks: `origin/improve/production-hardening`
- Current uncommitted files at last check:
  - `README.md`
  - `whatsapp_google_script.gs`
  - `Screenshot 2026-06-26 at 12.29.31.png` untracked
- Do not reset or discard changes. The screenshot was used for debugging and should not be committed unless explicitly requested.
- Commit/push may be blocked in this runtime because `.git` has previously been read-only:
  - Error seen: `fatal: Unable to create '.git/index.lock': Read-only file system`

## Product context

This repo contains a Google Apps Script WhatsApp bot using:

- Twilio WhatsApp webhook
- Google Calendar
- Google People advanced service
- OpenAI structured extraction
- Google Sheets persistent logs

Primary script:

- `whatsapp_google_script.gs`

Docs:

- `README.md`

## Important script properties

Expected Apps Script properties include:

- `OPENAI_API_KEY`
- `OPENAI_MODEL`, default `gpt-4o-mini`
- `CALENDAR_ID`
- `TWILIO_ACCOUNT_SID`
- `TWILIO_AUTH_TOKEN`
- `TWILIO_WHATSAPP_NUM`
- `ALLOWED_NUMBERS`
- `TIME_ZONE`, default `Asia/Jerusalem`
- `DEFAULT_COUNTRY_CODE`, default `+972`
- `LOG_SPREADSHEET_ID`, created/stored by logging setup

Known allowed numbers example from user:

```text
ALLOWED_NUMBERS=whatsapp:+972525226901,whatsapp:+972547768107
```

## Known production notes

- Twilio production WhatsApp sender must be the approved old number. A previous issue showed Twilio `Error 21212 Invalid 'From' Number` when a new/unapproved sender was used.
- The user is not using a Twilio sandbox account.
- `People is not defined` means the Apps Script advanced service must be enabled:
  - Service: Google People API v1
  - Identifier: `People`
  - Then deploy a new Apps Script version and authorize scopes.
- The user is okay adding new scopes.

## Implemented features

### Production hardening

- Central `CONFIG`.
- Required script property validation.
- Twilio webhook processing.
- Allowed sender validation.
- Twilio idempotency using `MessageSid`.
- Duplicate calendar event detection.
- Timezone handling for `Asia/Jerusalem`.
- OpenAI structured JSON event extraction.
- Image invitation parsing.
- Persistent structured logging to Google Sheets.
- Logging helpers and setup/verification functions.

Important log events include:

- `webhook_received`
- `unauthorized_sender`
- `twilio_reply_accepted`
- `message_processed`
- `webhook_failed`
- `logging_setup_completed`
- `logging_setup_verified`
- `pending_event_edited`
- `active_operation_cancelled`

### Pending calendar event flow

User sends a calendar request. Bot extracts an event and stores it as a pending event. User must confirm before saving:

- Confirm: `כן`, `YES`, `אישור`, `אשר`
- Cancel: `בטל`, `ביטול`, `לא`, `CANCEL`, `NO`, `N`

Pending event state is stored in `CacheService`.

### Calendar event correction before saving

One-line corrections are supported:

```text
נושא חדש: פגישה עם אור והלני
שינוי נושא: פגישה עם אור והלני
תאריך חדש: 25/06/2026
שינוי שעה: מ 14:00 עד 15:30
subject: New subject
date: 25/06/2026
time: from 14:00 to 15:30
```

Two-step corrections are also supported:

```text
שינוי נושא
פגישה עם אור והלני
```

Also:

- `שינוי תאריך`
- `שינוי שעה`

The bug fixed from the screenshot:

- Previously, while an event was pending, text like `שינוי נושא` or `נושא חדש` fell through to OpenAI as a new event and returned “not an event.”
- Now, while a pending event exists, the pending flow owns the conversation until confirm/cancel/edit.

### Contact wizard

Starts with:

- `add contact`
- `הוסף איש קשר`

Collects:

1. Full name, required
2. Phone, required
3. Email, optional
4. Company, optional
5. Tag/label, required

Optional fields can be skipped using values such as:

- `דלג`
- `SKIP`
- `-`
- `ריק`

The contact wizard supports cancellation with:

- `בטל`
- `CANCEL`

Existing one-line contact command remains:

```text
Add contact: Name, +972..., email, company, label
```

### Contact labels

- Labels are fetched from Google People contact groups.
- Labels are sorted by number of people descending.
- The bot shows a limited page of labels.
- User can request more with:
  - `הצג עוד`
  - `עוד`
  - `show more`
  - `more`
- User can choose a label by number or exact name.
- User can create a new label with:
  - `חדש: <tag>`
  - `new: <tag>`

### Global cancel

If there is an active pending event or contact wizard, these cancel the active operation:

```text
בטל
ביטול
לא
CANCEL
NO
N
```

If both a contact wizard and pending event somehow exist, both are cleared.

## Validation already run

These passed after the latest multi-stage event correction changes:

```bash
cp whatsapp_google_script.gs /tmp/whatsapp_google_script.js
node --check /tmp/whatsapp_google_script.js
git diff --check
```

Targeted parser checks also passed for:

- `נושא חדש: פגישה עם אור והלני`
- `שינוי נושא: פגישה עם אור והלני`
- `תאריך חדש: 25/06/2026`
- `שינוי שעה: מ 14:00 עד 15:30`
- `time: from 14:00 to 15:30`
- Two-step starts:
  - `שינוי נושא`
  - `נושא חדש`
  - `שינוי תאריך`
  - `שינוי שעה`
- Two-step values:
  - subject free text
  - date `25/06/2026`
  - time `מ 14:00 עד 15:30`

## Suggested Apps Script deployment test

After copying/deploying the updated `whatsapp_google_script.gs`, test:

```text
מחר פגישה עם אור מ9 עד 10
שינוי נושא
פגישה עם אור והלני
כן
```

Expected:

1. Bot creates a pending event preview.
2. Bot asks for the new subject after `שינוי נושא`.
3. Bot updates the subject and shows a refreshed preview.
4. `כן` saves the corrected event.

Also test one-line correction:

```text
מחר פגישה עם אור מ9 עד 10
נושא חדש: פגישה עם אור והלני
שינוי שעה: מ 14:00 עד 15:30
כן
```

## Commit instructions when `.git` is writable

Do not commit the screenshot unless requested.

Recommended commands:

```bash
cd /home/tabac/git/whatsapp-calendar-contacts
git add README.md whatsapp_google_script.gs memory.md
git commit -m "Add guided contact and event editing flows"
git push -u origin improve/production-hardening
```

If this is intended as a memory-only commit, use:

```bash
git add memory.md
git commit -m "Add project memory notes"
git push
```
