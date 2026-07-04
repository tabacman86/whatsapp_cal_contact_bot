# 📅 WhatsApp AI Assistant – Calendar & Contacts Bot

A smart WhatsApp-based assistant that:

- 🗓️ Adds events to your shared Google Calendar
- 👤 Creates contacts in your Google People account
- 📷 Understands event details from image-based invites
- 🧠 Supports Hebrew (calendar) + English (contacts)

---

## 🧩 Problems This Bot Solves

### 1. Missed Calendar Events in Shared Households

In a shared life (e.g., you and your spouse), forgetting to:
- Add calendar invites
- Share events
- Handle casual event reminders (like vaccine appointments or family dinners)

… often leads to missed commitments.

> ✅ This bot lets anyone in the house WhatsApp the bot with:
> - Hebrew text like: `"ביום שני בשעה 16:00 חיסון לילדים"`
> - Or just an image of a printed/WhatsApp invitation

It understands both and adds the event to your shared calendar.

---

### 2. Disorganized Contacts on iOS + Gmail

Managing contacts across iOS + Google Contacts is messy:
- Contacts aren’t synced well between services
- New numbers aren’t labeled or grouped
- You manually copy/paste from chats

> ✅ This bot parses a structured message like:
> `Add contact: Lior Katz, +972501234567, lior@example.com, AlphaTech, PromptCust`
>
> and adds the contact directly to your Google Contacts — clean, labeled, and synced to iOS.

---

## 🔗 Stack Overview

| Layer       | Tech Used                        |
|-------------|----------------------------------|
| Messaging   | Meta WhatsApp Business (Twilio) |
| NLP + OCR   | OpenAI GPT-4o                    |
| Runtime     | Google Apps Script               |
| Calendar    | Google Calendar API              |
| Contacts    | Google People API                |

---

## 💡 Bot Behavior

Supports 3 input types:
- 📝 Hebrew text → adds calendar event
- 📷 Image of invitation → OCR + calendar event
- 👤 English contact command → creates contact

---

## 🚀 Setup Guide

1. **Create a Google Apps Script Project**  
2. **Enable the Advanced People service** in Apps Script and enable the People
   API in the linked Google Cloud project. The service identifier must be
   `People`.
3. **Set Script Properties** for keys and tokens (see below)
4. **Deploy Webhook URL to Twilio**  
5. **Test via WhatsApp** — text, contact, or image

### Required Script Properties

| Property | Example / purpose |
|----------|-------------------|
| `OPENAI_API_KEY` | OpenAI API key |
| `OPENAI_MODEL` | Optional; defaults to `gpt-4o-mini` |
| `CALENDAR_ID` | Target Google Calendar ID |
| `TWILIO_ACCOUNT_SID` | Twilio account SID |
| `TWILIO_AUTH_TOKEN` | Twilio auth token |
| `TWILIO_WHATSAPP_NUM` | Sender, e.g. `whatsapp:+14155238886` |
| `ALLOWED_NUMBERS` | Comma-separated senders, e.g. `whatsapp:+972...,whatsapp:+972...` |
| `TIME_ZONE` | Optional; defaults to `Asia/Jerusalem` |
| `DEFAULT_COUNTRY_CODE` | Optional; defaults to `+972` |
| `LOG_SPREADSHEET_ID` | Created automatically by `setupPersistentLogging()` |

The previous misspelled property `TWILIO_WHASATPP_NUM` is no longer used.

### Persistent Diagnostics

After deploying the code, open the Apps Script editor, select
`setupPersistentLogging`, and click **Run** once. Approve the requested Google
Sheets permission. The function creates a private spreadsheet named
`WhatsApp Calendar Bot Logs`, stores its ID in `LOG_SPREADSHEET_ID`, and prints
the spreadsheet URL in the execution log.

The `Bot Logs` tab records webhook stages and sanitized errors. Phone numbers,
Twilio account SIDs, bearer tokens, message bodies, and API keys are not
written to the sheet. If spreadsheet logging itself fails, webhook processing
continues and the failure remains available in Apps Script execution logs.

For an outbound-message problem:

1. Send `help` from an allowed WhatsApp number.
2. Open the log spreadsheet and inspect the latest rows.
3. `webhook_received` confirms Twilio reached Apps Script.
4. `twilio_reply_accepted` confirms Twilio accepted the outbound message.
5. `webhook_failed` containing `Twilio reply failed` includes the HTTP status
   and sanitized Twilio error response.

### Step-by-step Contact Creation

Send `add contact` or `הוסף איש קשר` without a colon to start the guided flow:

1. Full name — required.
2. Phone number — required and normalized to international format.
3. Email — optional; reply `דלג`, `SKIP`, `-`, or `ריק` to leave it empty.
4. Company — optional; use the same skip commands.
5. Contact tag — required. The bot lists existing Google Contact groups.

At the tag step, reply with:

- The displayed number, such as `2`.
- The exact name of an existing tag.
- `חדש: לקוחות` or `new: Customers` to create a new tag.
- `הצג עוד` or `show more` to display the next page.

Tags are sorted by their number of contacts, largest first. Eight tags are
shown per page together with their contact counts.

Reply `בטל` or `CANCEL` at any stage to discard the wizard. An unfinished
wizard expires after 30 minutes. The original one-message command remains
available:

```text
Add contact: Name, +972..., email, company, label
```

### Safer Event Flow

Calendar requests are parsed into a pending event. The bot shows the date and
time, then waits up to 10 minutes for `YES` / `כן`. `CANCEL` / `לא` discards
the pending event. Twilio retries are deduplicated using `MessageSid`, and
matching calendar events are not created twice.

`בטל`, `ביטול`, `לא`, `CANCEL`, `NO`, or `N` cancels the active multi-step
operation, whether it is a pending event or a contact wizard.

Before confirming, the pending event can be corrected with:

```text
נושא חדש: פגישה עם אור והלני
תאריך חדש: 25/06/2026
שינוי שעה: מ 14:00 עד 15:30
```

English forms are also supported: `subject: New subject`, `date: 25/06/2026`,
and `time: from 14:00 to 15:30`. Short Hebrew forms are supported too:
`נושא:`, `כותרת:`, `תאריך:`, and `שעה: 14:00 עד 15:30`. Each valid edit returns
a refreshed preview. Invalid changes leave the original pending event unchanged.

Two-step correction is supported as well:

```text
שינוי נושא
פגישה עם אור והלני
```

The same pattern works for `שינוי תאריך` and `שינוי שעה`.

### Webhook Security

Restricting `ALLOWED_NUMBERS` prevents unauthorized bot use, but it does not
prove that a request came from Twilio. Google Apps Script web apps do not
reliably expose the `X-Twilio-Signature` request header. For public production
deployments, place a small Cloud Run, Cloud Function, or API Gateway endpoint
in front of Apps Script, validate Twilio's signature there, and forward only
valid requests.

---

## 🙏 Credits

Special thanks to [Ido Lavi](https://www.linkedin.com/in/ido-lavi/)  
for sharing the original problem, vision, and implementation of the initial version of this bot.

---

## 📄 License

MIT — use freely, contribute responsibly.
