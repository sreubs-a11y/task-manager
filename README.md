# Task Manager

A small web app for meetings, actions and project planning. It runs entirely in the browser (GitHub Pages) and reads and writes a Google Sheet and Markdown files in Google Drive using your own Google sign-in. There is no server and no secret in this repository: anyone can load the page, but only a Google account with access to the Sheet can see or change any data.

## What it does

- **Meetings**: every transcript in the `Meetings`, `Monologues` and `Daily Summaries` Drive folders (next to the folder that holds the Sheet), newest first. Records filed before the register existed are marked "Not in register": they open normally, but their actions aren't tracked until they are backfilled. Opening one shows the summary, open points and decisions from the filed Markdown record, the cleaned transcript, and the filing notes (corrections log and Jargon Buster additions). The meeting's actions sit beside it, where you can close them or set due dates.
- **Actions**: a one-week calendar (weekends optional). Each action has a tick button to complete it (tick again to reopen). Click an action's text to edit it in place; Enter saves, Esc cancels. ✎ opens owner, date and project; ✕ deletes it, with Undo for a few seconds. Deleted actions are only flagged in the Sheet's `deleted` column, never removed, so IDs are never reused. Actions without a date wait in the "Needs a date" tray below; drag one onto a day to date it. Overdue actions show in their own column for the current week.
- **Action details**: every action can hold free-text details and a checklist, added in the ✎ dialog. Details stay hidden; a small ☰ after the owner marks cards that have some. Click a card (anywhere except its text, tick or icons) to show its details, tick items or add one with Enter; click again, or press Esc, to hide them. An open card also has quick date buttons (Today, Tomorrow, Next week, a date picker and Clear).
- **Projects**: one card per project, with free-text notes, checklists and that project's open actions as the same mini cards as the calendar (tick, click to edit, ✎, ✕, drag onto a day). **+ Action** adds an action to the project, and the **+** on a group adds one straight into that group. **+ Group** adds a sub-group; drag actions between groups, rename a group by editing its name, ✕ removes it and its actions become ungrouped. Notes and lists save to the Sheet as you type.

- **Undo**: every change to an action (complete, reopen, date, edit, delete) goes on an undo list for the session. The **Undo** button in the top bar steps back one change at a time, most recent first; Ctrl/Cmd+Z does the same outside text boxes.
- **On a phone** (720px wide or less) the app switches layout: a bottom tab bar with **Day**, **Projects** and **Meetings**. Day shows one day at a time (swipe left/right or use the arrows), with overdue actions on today, and a collapsible "Needs a date" list where one tap sets an action to the day you're viewing. Projects shows the project list on the left and the selected project's notes and lists on the right.

Every change the app makes to an action is also written to the Sheet's History tab, with "Task Manager" as the evidence.

## Where the data lives

| Data | Location |
|---|---|
| Actions, history, meetings, decisions, projects, series, jargon additions, ID counters | Google Sheet **Task Manager** (one tab each) |
| Filed transcripts | Markdown files in Google Drive, linked from the Meetings tab's `file_id` column |

Transcripts are filed into Drive and the Sheet by the `transcript-filing` Claude skill. It is kept outside this repository because it contains internal names.

## One-off setup

### 1. Create a Google sign-in client

1. Go to <https://console.cloud.google.com/>, signed in with the Google account that owns the Sheet, and create a project (for example "Task Manager").
2. **APIs & Services → Library**: enable the **Google Sheets API** and the **Google Drive API**.
3. **APIs & Services → OAuth consent screen**: choose **External** and fill in the app name and your email. Leave the publishing status as **Testing**, and add your own Google account under **Test users**. In testing mode, only listed test users can sign in, and Google's app review isn't needed.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**
   - Authorised JavaScript origins: `https://<your-github-username>.github.io` (and `http://localhost:8000` if you want to run it locally)
   - No redirect URIs are needed.
5. Copy the **Client ID** (it ends in `.apps.googleusercontent.com`). It isn't a secret.

### 2. Publish on GitHub Pages

1. In this repository: **Settings → Pages → Build and deployment → Source: Deploy from a branch**, branch `main`, folder `/ (root)`.
2. After a minute the app is at `https://<your-github-username>.github.io/task-manager/`.

### 3. First run

`config.js` holds the Sheet ID, your name and the OAuth client ID. When all three are filled in, any new device goes straight to **Sign in with Google**. None of them are secrets: the client ID only identifies the sign-in app, and the Sheet opens only for a Google account that has access to it.

If `config.js` has no client ID, the app shows a setup screen with the other two filled in. Values saved there stay in that browser and override `config.js`. **Your name** must match the Sheet's owner column exactly; it decides which actions are "Mine".

Google only shows its sign-in window after a click, so the first screen on each device is a single **Sign in with Google** button.

## Run locally

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000>. The origin must be listed in the OAuth client (step 1.4).

## Files

| File | Purpose |
|---|---|
| `index.html` | Page shell |
| `app.js` | Sign-in, Sheets/Drive calls, all views |
| `styles.css` | Styles (light and dark) |
| `vendor/` | Bundled copies of [marked](https://github.com/markedjs/marked) 12.0.2 and [DOMPurify](https://github.com/cure53/DOMPurify) 3.1.6, with their licences |

## Sheet tabs the app relies on

The app reads columns by header name, so keep row 1 as it is.

- **Actions**: id, title, owner, for, project, raised_in, raised, due, due_note, status (Open/Closed), closed_date, close_note, deleted (TRUE when deleted in the app), group (sub-group on the project card), notes (free text), checklist (JSON list of [item, done])
- **History**: date, action_id, event, meeting, evidence
- **Meetings**: id, date, title, type, series, file_name, file_id, attendees, projects, confidential, source
- **Decisions**: id, date, meeting, project, text, made_by, status, superseded_by
- **Projects**: name, color, notes, lists, groups (JSON written by the app)
- **Meta**: key, value (`next_action` is used when you add an action in the app)

## Releasing changes

`index.html` loads `styles.css`, `config.js` and `app.js` with a `?v=` version. Bump it whenever those files change, so browsers fetch the new copies instead of using cached ones.
