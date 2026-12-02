/**
 * Task Manager backend (Google Apps Script, bound to the Task Manager Sheet).
 *
 * Why it exists: a browser-only app only gets a one-hour Google access token, so
 * it has to sign in again every hour. This script runs as the Sheet's owner, so
 * the app signs in with Google once, gets its own long-lived session from here,
 * and reads/writes the Sheet and the transcripts through this script.
 *
 * Script properties (Project Settings → Script properties):
 *   GOOGLE_CLIENT_ID  the OAuth client ID the app signs in with (…apps.googleusercontent.com)
 *   OWNER_EMAIL       the only Google account allowed in, e.g. you@gmail.com
 *
 * Deploy → New deployment → Web app: Execute as "Me", Who has access "Anyone".
 * ("Anyone" only means the URL answers; every call except sign-in needs a session
 * that only OWNER_EMAIL can get.)
 */

var SESSION_DAYS = 180;
var READ_TABS = ['Actions', 'Meetings', 'Decisions', 'Projects', 'History', 'Meta', 'Schedule'];
var FOLDER_TYPE = { 'meetings': 'meeting', 'monologues': 'monologue', 'daily summaries': 'debrief', 'daily summary': 'debrief' };

function doGet() {
  return json_({ ok: true, app: 'Task Manager backend' });
}

function doPost(e) {
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (req.action === 'config') return json_({ ok: true, clientId: prop_('GOOGLE_CLIENT_ID') });
    if (req.action === 'signin') return json_(signin_(req.idToken));
    var who = checkSession_(req.session);
    if (!who) return json_({ ok: false, code: 'auth', error: 'Please sign in again.' });
    var fn = ACTIONS[req.action];
    if (!fn) return json_({ ok: false, error: 'Unknown action: ' + req.action });
    var out = fn(req) || {};
    out.ok = true;
    return json_(out);
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

/* ---------- sign-in and sessions ---------- */

function signin_(idToken) {
  if (!idToken) return { ok: false, error: 'No Google sign-in token.' };
  var clientId = prop_('GOOGLE_CLIENT_ID'), owner = (prop_('OWNER_EMAIL') || '').toLowerCase();
  if (!clientId || !owner) return { ok: false, error: 'The backend needs GOOGLE_CLIENT_ID and OWNER_EMAIL in its Script properties.' };
  var r = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken), { muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return { ok: false, error: 'Google could not confirm that sign-in. Try again.' };
  var t = JSON.parse(r.getContentText());
  if (t.aud !== clientId) return { ok: false, error: 'That sign-in was for a different app.' };
  if (String(t.email_verified) !== 'true' || String(t.email || '').toLowerCase() !== owner) {
    return { ok: false, code: 'denied', error: 'This Task Manager belongs to a different Google account.' };
  }
  var session = Utilities.getUuid() + Utilities.getUuid();
  var sessions = sessions_();
  sessions[hash_(session)] = { email: owner, exp: Date.now() + SESSION_DAYS * 864e5 };
  saveSessions_(sessions);
  return { ok: true, session: session, email: owner };
}

function checkSession_(session) {
  if (!session) return null;
  var sessions = sessions_(), key = hash_(session), s = sessions[key];
  if (!s || s.exp < Date.now()) return null;
  // sliding expiry: renew at most once a day
  if (s.exp - Date.now() < (SESSION_DAYS - 1) * 864e5) { s.exp = Date.now() + SESSION_DAYS * 864e5; saveSessions_(sessions); }
  return s.email;
}

function sessions_() {
  var all = JSON.parse(prop_('SESSIONS') || '{}'), now = Date.now(), out = {};
  Object.keys(all).forEach(function (k) { if (all[k].exp > now) out[k] = all[k]; });
  return out;
}
function saveSessions_(s) { PropertiesService.getScriptProperties().setProperty('SESSIONS', JSON.stringify(s)); }
function hash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s).map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

/* ---------- data ---------- */

var ACTIONS = {
  /* every tab the app needs, as the text shown in the Sheet */
  load: function () {
    var ss = SpreadsheetApp.getActive(), tabs = {};
    ensureSchedule_(ss);
    READ_TABS.forEach(function (name) {
      var sh = ss.getSheetByName(name);
      tabs[name] = sh && sh.getLastRow() ? sh.getRange(1, 1, sh.getLastRow(), Math.max(1, sh.getLastColumn())).getDisplayValues() : [];
    });
    return { tabs: tabs };
  },

  /* write one block of cells, e.g. range "Actions!A5:Q5" */
  update: function (req) {
    return withLock_(function () {
      var r = SpreadsheetApp.getActive().getRange(req.range);
      asText_(r).setValues(fit_(req.values, r.getNumRows(), r.getNumColumns()));
    });
  },

  /* several blocks at once: [{range, values}] */
  batch: function (req) {
    return withLock_(function () {
      var ss = SpreadsheetApp.getActive();
      (req.data || []).forEach(function (d) { var r = ss.getRange(d.range); asText_(r).setValues(fit_(d.values, r.getNumRows(), r.getNumColumns())); });
    });
  },

  /* add rows after the last one; returns the first new row number */
  append: function (req) {
    return withLock_(function () {
      var sh = sheet_(req.tab), rows = req.rows || [];
      if (!rows.length) return {};
      var width = Math.max.apply(null, rows.map(function (r) { return r.length; }));
      var start = sh.getLastRow() + 1;
      var r = sh.getRange(start, 1, rows.length, width);
      asText_(r).setValues(rows.map(function (x) { var y = x.slice(); while (y.length < width) y.push(''); return y; }));
      return { row: start };
    });
  },

  /* remove one row (used for project cards and calendar placements) */
  deleteRow: function (req) {
    return withLock_(function () { sheet_(req.tab).deleteRow(Number(req.row)); });
  },

  /* reserve the next ID from the Meta tab, e.g. next_action → A-0600 */
  nextId: function (req) {
    return withLock_(function () {
      var sh = sheet_('Meta'), v = sh.getRange(1, 1, sh.getLastRow(), 2).getValues();
      for (var i = 1; i < v.length; i++) {
        if (v[i][0] === req.key) {
          var n = parseInt(v[i][1], 10) || 1;
          sh.getRange(i + 1, 2).setValue(n + 1);
          return { n: n };
        }
      }
      throw new Error('Meta tab has no ' + req.key + ' row');
    });
  },

  /* several writes in one request, run in order under one lock: [{action, ...}] */
  multi: function (req) {
    return withLock_(function () {
      var results = [];
      (req.ops || []).forEach(function (op, i) {
        var fn = ACTIONS[op.action];
        if (!fn || op.action === 'multi' || op.action === 'load' || op.action === 'files' || op.action === 'file') throw new Error('Op ' + i + ': not allowed: ' + op.action);
        results.push(fn(op) || {});
      });
      return { results: results };
    });
  },

  /* add a new action in one step: reserve its ID, write the row and its History entry */
  addAction: function (req) {
    return withLock_(function () {
      var id = 'A-' + ('000' + ACTIONS.nextId({ key: 'next_action' }).n).slice(-4);
      var row = (req.row || []).slice(); row[0] = id;
      var at = ACTIONS.append({ tab: 'Actions', rows: [row] }).row;
      ACTIONS.append({ tab: 'History', rows: [[req.date || '', id, 'Raised (added in Task Manager)', req.meeting || 'manual', 'Task Manager']] });
      return { id: id, row: at };
    });
  },

  /* every transcript in Transcripts/{Meetings, Monologues, Daily Summaries} */
  files: function () {
    var me = DriveApp.getFileById(SpreadsheetApp.getActive().getId());
    var sys = me.getParents(); if (!sys.hasNext()) return { files: [] };
    var sysFolder = sys.next(), roots = sysFolder.getParents(); if (!roots.hasNext()) return { files: [] };
    var out = [], folders = roots.next().getFolders();
    while (folders.hasNext()) {
      var f = folders.next(), type = FOLDER_TYPE[f.getName().trim().toLowerCase()];
      if (!type || f.getId() === sysFolder.getId()) continue;
      var it = f.getFiles();
      while (it.hasNext()) { var x = it.next(); if (/\.md$/i.test(x.getName())) out.push({ id: x.getId(), name: x.getName(), type: type }); }
    }
    return { files: out };
  },

  /* one transcript's Markdown */
  file: function (req) {
    return { text: DriveApp.getFileById(req.id).getBlob().getDataAsString('UTF-8') };
  }
};

function sheet_(name) {
  var sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) throw new Error('No tab called ' + name);
  return sh;
}
function ensureSchedule_(ss) {
  if (ss.getSheetByName('Schedule')) return;
  var sh = ss.insertSheet('Schedule');
  sh.getRange(1, 1, 1, 2).setValues([['date', 'project']]).setFontWeight('bold');
  sh.setFrozenRows(1);
}
/* store as plain text so dates stay as YYYY-MM-DD and nothing is reinterpreted */
function asText_(range) { range.setNumberFormat('@'); return range; }
function fit_(values, rows, cols) {
  var v = (values || []).slice(0, rows).map(function (r) { var x = (r || []).slice(0, cols).map(function (c) { return c == null ? '' : String(c); }); while (x.length < cols) x.push(''); return x; });
  while (v.length < rows) { var e = []; for (var i = 0; i < cols; i++) e.push(''); v.push(e); }
  return v;
}
var LOCK_HELD = false;
function withLock_(fn) {
  if (LOCK_HELD) return fn() || {};   // already inside a locked call (e.g. multi)
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  LOCK_HELD = true;
  try { return fn() || {}; } finally { LOCK_HELD = false; lock.releaseLock(); }
}
