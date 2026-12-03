# Task Manager

A small web app for meetings, actions and project planning. It runs entirely in the browser (GitHub Pages) and reads and writes a Google Sheet and Markdown files in Google Drive using your own Google sign-in. There is no server and no secret in this repository: anyone can load the page, but only a Google account with access to the Sheet can see or change any data.

## What it does

- **Meetings**: every transcript in the `Meetings`, `Monologues` and `Daily Summaries` Drive folders (next to the folder that holds the Sheet), newest first. Records filed before the register existed are marked "Not in register": they open normally, but their actions aren't tracked until they are backfilled. Opening one shows the summary, open points and decisions from the filed Markdown record, the cleaned transcript, and the filing notes (corrections log and Jargon Buster additions). The meeting's actions sit beside it, where you can close them or set due dates.
- **Actions**: a one-week calendar (weekends optional). Each action has a tick button to complete it (tick again to reopen). Click an action's text to edit it in place; Enter saves, Esc cancels. ✎ opens owner, date, project and Inbox; ✕ deletes it, with Undo. Deleted actions are only flagged in the Sheet's `deleted` column, never removed, so IDs are never reused. Overdue actions show in their own column for the current week.
- **Inbox**: every new action from a filed meeting lands in the Inbox below the calendar, even if it already has a project or a date, and stays off the calendar and project cards until you file it. File it by dragging it onto a day or into a project card, by setting a date or project, or by opening the card and pressing **File it**. Drag a card back onto the Inbox to return it. An open action with neither a date nor a project always shows in the Inbox, so nothing goes missing.
- **Projects on the calendar**: drag a project card's ⠿ handle onto a day, or use **+ Day** on the card, to plan that whole project for that day. The day shows a block in the project's colour with the number of its open actions that have no date of their own; click it to see and tick them off. A project can be on as many days as you like; ✕ on a block takes it off that day. Placements live in the Sheet's Schedule tab.
- **Action details**: every action can hold free-text details and a checklist, added in the ✎ dialog. Details stay hidden; a small ☰ after the owner marks cards that have some. Click a card (anywhere except its text, tick or icons) to show its details, tick items or add one with Enter; click again, or press Esc, to hide them. An open card also has quick date buttons (Today, Tomorrow, Next week, a date picker and Clear).
- **Projects**: one card per project, with free-text notes, checklists and that project's open actions as the same mini cards as the calendar (tick, click to edit, ✎, ✕, drag onto a day). **+ Action** adds an action to the project, and the **+** on a group adds one straight into that group. **+ Group** adds a sub-group; drag actions between groups, rename a group by editing its name, ✕ removes it and its actions become ungrouped. Notes and lists save to the Sheet as you type.

- **Reorder a day**: drag an action's ⠿ handle up or down within its day (calendar column, or Due on the phone's Day view). The order is saved and can be undone. Completed actions drop to the bottom of their day; reopening one puts it back in its place.
- **Instant start**: the app keeps a copy of the register in your browser and shows it straight away when you open or reload, then syncs with the Sheet in the background (a thin moving line under the top bar). Changes you make during the sync are kept, and it doesn't redraw while you're typing or dragging. Without a connection you still see your last copy.
- **Install as an app**: on Android, open the site in Chrome and tap **Install app** in the top bar (or Chrome's menu → **Install app** / **Add to Home screen**). It opens full-screen from its own icon. Desktop Chrome and Edge show the same button.
- **Undo**: every change to an action (complete, reopen, date, edit, delete, filing) and every calendar placement goes on an undo list for the session. The **Undo** button in the top bar steps back one change at a time, most recent first; Ctrl/Cmd+Z does the same outside text boxes.
- **On a phone** (720px wide or less) the app switches layout: a bottom tab bar with **Day**, **Projects** and **Meetings**. Day shows one day at a time (swipe left/right or use the arrows): that day's project blocks, overdue actions on today, the day's actions, and the Inbox, where one tap sets an action to the day you're viewing. Projects shows the selected project's notes, lists and actions, with the project list in a panel that slides in when you tap the **Projects** tab (tap it again to close it).

Every change the app makes to an action is also written to the Sheet's History tab, with "Task Manager" as the evidence.

## Where the data lives

| Data | Location |
|---|---|
| Actions, history, meetings, decisions, projects, calendar placements, series, jargon additions, ID counters | Google Sheet **Task Manager** (one tab each) |
| Filed transcripts | Markdown files in Google Drive, in `Transcripts/Meetings`, `Monologues` and `Daily Summaries` |

The page talks to a small **Apps Script backend** (`backend/Code.gs`) bound to the Sheet. You sign in with Google once per device; the backend checks it's you (the `OWNER_EMAIL` account) and gives that device a session that lasts 180 days and renews while you use it. There's no hourly re-login, because the page never holds a Google access token: the backend runs as you and reads and writes the Sheet and Drive itself.

Transcripts are filed into Drive and the Sheet by the `transcript-filing` Claude skill, kept outside this repository because it contains internal names.

## One-off setup

### 1. Google sign-in client (Google Cloud)

The OAuth client created for the earlier version can be reused. It needs `https://<your-github-username>.github.io` under **Authorised JavaScript origins**; no redirect URIs. The consent screen can stay in **Testing** with your account as a test user. The app now only asks Google who you are (name and email), not for Sheets or Drive access.

### 2. Backend (Apps Script, about 5 minutes)

1. Open the **Task Manager** Sheet → **Extensions → Apps Script**.
2. Replace everything in `Code.gs` with the contents of `backend/Code.gs` from this repository, then **Save**.
3. **Project Settings** (gear icon) → **Script properties** → add:
   - `GOOGLE_CLIENT_ID`: the client ID from step 1
   - `OWNER_EMAIL`: the Google account you sign in with
4. **Deploy → New deployment** → type **Web app**; **Execute as: Me**; **Who has access: Anyone** → **Deploy**. Approve the permissions it asks for (Sheets, Drive, external requests). Google will warn that the app isn't verified; choose **Advanced → Go to …**.
5. Copy the **Web app URL** (it ends in `/exec`).

"Anyone" only means the URL responds: every request except sign-in needs a session, and only `OWNER_EMAIL` can get one.

After editing `Code.gs` later, use **Deploy → Manage deployments → ✎ → Version: New version** so the same URL serves the new code.

### 3. GitHub Pages

**Settings → Pages → Deploy from a branch**, branch `main`, folder `/ (root)`. The app is at `https://<your-github-username>.github.io/task-manager/`.

### 4. First run

`config.js` holds the backend link and your name; the OAuth client ID is optional there, because the app asks the backend for it (its `GOOGLE_CLIENT_ID` property). With both filled in, a new device goes straight to **Sign in with Google**. None of them are secrets. If any is missing, the app shows a setup screen; values saved there stay in that browser and override `config.js`. **Your name** must match the Sheet's owner column exactly; it decides which actions are "Mine".

## Run locally

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000>. The origin must be listed in the OAuth client (step 1.4).

## Files

| File | Purpose |
|---|---|
| `index.html` | Page shell |
| `app.js` | Sign-in, backend calls, all views |
| `config.js` | Backend link, client ID and owner name |
| `backend/Code.gs` | Apps Script backend, bound to the Sheet |
| `styles.css` | Styles (light and dark) |
| `manifest.webmanifest`, `sw.js`, `icons/` | What makes the site installable as an app (name, icons, offline start-up) |
| `vendor/` | Bundled copies of [marked](https://github.com/markedjs/marked) 12.0.2 and [DOMPurify](https://github.com/cure53/DOMPurify) 3.1.6, with their licences |

## Sheet tabs the app relies on

The app reads columns by header name, so keep row 1 as it is.

- **Actions**: id, title, owner, for, project, raised_in, raised, due, due_note, status (Open/Closed), closed_date, close_note, deleted (TRUE when deleted in the app), group (sub-group on the project card), notes (free text), checklist (JSON list of [item, done]), inbox (TRUE while the action waits in the Inbox), order (position within its day, set by dragging the ⠿ handle)
- **History**: date, action_id, event, meeting, evidence
- **Meetings**: id, date, title, type, series, file_name, file_id, attendees, projects, confidential, source
- **Decisions**: id, date, meeting, project, text, made_by, status, superseded_by
- **Projects**: name, color, notes, lists, groups (JSON written by the app)
- **Schedule**: date, project (projects placed on the calendar; created by the backend if missing)
- **Meta**: key, value (`next_action` is used when you add an action in the app)

## Releasing changes

`index.html` loads `styles.css`, `config.js` and `app.js` with a `?v=` version. Bump it whenever those files change, so browsers fetch the new copies instead of using cached ones.
