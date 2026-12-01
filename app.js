/* Task Manager
 * Static app (GitHub Pages). Signs in with Google in the browser and reads/writes
 * the "Close-Out Register" Google Sheet and the filed transcripts in Google Drive
 * directly through Google's APIs. No server, no secrets in this file.
 */
(function () {
'use strict';

/* ---------- config (kept in this browser only) ---------- */
const SCOPES = 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.readonly';
const CFG_KEY = 'tm-config';
function loadCfg() { try { return JSON.parse(localStorage.getItem(CFG_KEY) || '{}'); } catch (_) { return {}; } }
function saveCfg(c) { try { localStorage.setItem(CFG_KEY, JSON.stringify(c)); } catch (_) {} }
const DEFAULTS = Object.assign({ clientId: '', sheetId: '', me: '' }, window.TM_DEFAULTS || {});
let CFG = Object.assign({}, DEFAULTS);
Object.entries(loadCfg()).forEach(([k, v]) => { if (v) CFG[k] = v; });

/* ---------- helpers ---------- */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const D = s => new Date(s + 'T00:00:00');
const iso = dt => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
const TODAY = () => iso(new Date());
const addDays = (s, n) => { const x = D(s); x.setDate(x.getDate() + n); return iso(x); };
const fmt = s => s ? D(s).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) : '';
const fmtL = s => s ? D(s).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) : '';
const monday = s => { const x = D(s); x.setDate(x.getDate() - (x.getDay() + 6) % 7); return iso(x); };
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const view = $('view'), layer = $('layer');
let tt;
function toast(m, undo) {
  clearTimeout(tt); let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
  el.textContent = m;
  if (undo) { const b = document.createElement('button'); b.className = 'undo'; b.textContent = 'Undo'; b.addEventListener('click', () => { el.remove(); undo(); }); el.appendChild(b); }
  tt = setTimeout(() => el.remove(), undo ? 7000 : 2400);
}
let pending = 0;
function setStatus(kind, text) { const el = $('status'); el.className = 'status ' + (kind || ''); el.textContent = text || ''; }
function track(p) {
  pending++; setStatus('saving', 'Saving…');
  return p.then(r => { if (--pending === 0) setStatus('', 'Saved'); return r; })
    .catch(e => {
      pending--;
      if (e instanceof AuthError) { signInScreen('Your session expired, so the last change was not saved. Sign in again.'); return; }
      setStatus('error', 'Not saved'); toast('Could not save: ' + e.message + '. Reloading from the Sheet.'); console.error(e);
      loadAll().then(render).catch(() => {});
    });
}

/* ---------- Google sign-in ----------
 * Google gives a browser-only app a one-hour access token and no refresh token.
 * To avoid signing in again every hour, the token is kept in this browser and
 * renewed quietly on your next click once it is close to expiry (Google allows a
 * renewal without the consent screen because you have already approved the app).
 */
let token = null, tokenExp = 0, tokenClient = null, tokenWaiters = [], renewing = null;
try { const t = JSON.parse(localStorage.getItem('tm-token') || 'null'); if (t && t.exp > Date.now() + 60000) { token = t.token; tokenExp = t.exp; } } catch (_) {}
const hint = () => { try { return localStorage.getItem('tm-hint') || ''; } catch (_) { return ''; } };
function gisReady() {
  return new Promise(res => { const chk = () => (window.google && google.accounts && google.accounts.oauth2) ? res() : setTimeout(chk, 100); chk(); });
}
async function initTokenClient() {
  await gisReady();
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CFG.clientId, scope: SCOPES,
    callback: r => {
      if (r.error) { tokenWaiters.splice(0).forEach(w => w.rej(new Error(r.error_description || r.error))); return; }
      token = r.access_token; tokenExp = Date.now() + (r.expires_in - 60) * 1000;
      try { localStorage.setItem('tm-token', JSON.stringify({ token, exp: tokenExp })); } catch (_) {}
      tokenWaiters.splice(0).forEach(w => w.res(token));
    },
    error_callback: e => tokenWaiters.splice(0).forEach(w => w.rej(new Error(e.message || e.type || 'Sign-in cancelled')))
  });
}
function signIn(prompt) {
  return new Promise((res, rej) => { tokenWaiters.push({ res, rej }); tokenClient.requestAccessToken(Object.assign({ prompt }, hint() ? { login_hint: hint() } : {})); });
}
const signedIn = () => token && Date.now() < tokenExp;
/* renew from inside a click or key press, so the browser allows Google's sign-in window */
function renewOnGesture() {
  if (!tokenClient || renewing || !hint()) return;
  if (token && tokenExp - Date.now() > 10 * 60 * 1000) return;
  renewing = signIn('').catch(() => null).finally(() => { renewing = null; });
}
document.addEventListener('pointerdown', renewOnGesture, true);
document.addEventListener('keydown', renewOnGesture, true);

/* ---------- Google APIs ---------- */
class AuthError extends Error {}
/* writes go to Google one at a time, in the order they were made, so a quick
   change-then-undo can never land in the wrong order */
let writeChain = Promise.resolve();
function api(url, opts = {}) {
  if (!opts.method || opts.method === 'GET') return rawApi(url, opts);
  const run = () => rawApi(url, opts);
  const p = writeChain.then(run, run);
  writeChain = p.catch(() => {});
  return p;
}
async function rawApi(url, opts = {}) {
  if (!signedIn() && renewing) await renewing;
  if (!signedIn()) throw new AuthError('Signed out');
  const r = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ Authorization: 'Bearer ' + token }, opts.body ? { 'Content-Type': 'application/json' } : {}) }));
  if (r.status === 401) { token = null; throw new AuthError('Session expired'); }
  if (!r.ok) { let msg = r.status + ''; try { msg = (await r.json()).error.message; } catch (_) {} throw new Error(msg); }
  return (r.headers.get('content-type') || '').includes('json') ? r.json() : r.text();
}
const SHEETS = () => `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(CFG.sheetId)}`;
const putRow = (range, row) => api(`${SHEETS()}/values/${encodeURIComponent(range)}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [row] }) });
const appendRows = (tab, rows) => api(`${SHEETS()}/values/${encodeURIComponent(tab + '!A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { method: 'POST', body: JSON.stringify({ values: rows }) });
const batchValues = data => api(`${SHEETS()}/values:batchUpdate`, { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data }) });

/* ---------- data ---------- */
const TABS = ['Actions', 'Meetings', 'Decisions', 'Projects', 'History', 'Meta'];
const ACTION_COLS = ['id', 'title', 'owner', 'for', 'project', 'raised_in', 'raised', 'due', 'due_note', 'status', 'closed_date', 'close_note', 'deleted', 'group', 'notes', 'checklist'];
const PROJECT_COLS = ['name', 'color', 'notes', 'lists', 'groups'];
let DB = { actions: [], meetings: [], decisions: [], projects: [], history: [], meta: {}, sheetIds: {}, files: null, allMeetings: [] };
const mdCache = {};

function toObjs(values) {
  if (!values || !values.length) return [];
  const head = values[0].map(h => String(h).trim().toLowerCase());
  return values.slice(1).map((r, i) => { const o = { _row: i + 2 }; head.forEach((h, j) => { o[h] = r[j] == null ? '' : String(r[j]); }); return o; }).filter(o => Object.keys(o).some(k => k !== '_row' && o[k] !== ''));
}
async function loadAll() {
  const q = TABS.map(t => 'ranges=' + encodeURIComponent(t)).join('&');
  const [vals, meta] = await Promise.all([
    api(`${SHEETS()}/values:batchGet?${q}&valueRenderOption=FORMATTED_VALUE`),
    api(`${SHEETS()}?fields=sheets.properties(sheetId,title)`)
  ]);
  const by = {}; vals.valueRanges.forEach((vr, i) => { by[TABS[i]] = toObjs(vr.values); });
  DB.actions = by.Actions.filter(a => String(a.deleted).toUpperCase() !== 'TRUE').map(a => Object.assign(a, { status: a.status === 'Closed' ? 'Closed' : 'Open' }));
  DB.meetings = by.Meetings;
  DB.decisions = by.Decisions;
  DB.history = by.History;
  const arr = v => { try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch (_) { return []; } };
  DB.projects = by.Projects.map(p => Object.assign(p, { lists: arr(p.lists), groups: arr(p.groups).map(String) }));
  DB.meta = {}; by.Meta.forEach(r => { DB.meta[r.key] = { value: r.value, row: r._row }; });
  DB.sheetIds = {}; meta.sheets.forEach(s => { DB.sheetIds[s.properties.title] = s.properties.sheetId; });
  if (!hint()) { try { const me = await api('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)'); localStorage.setItem('tm-hint', me.user.emailAddress); } catch (_) {} }
  if (!DB.files) { try { DB.files = await listTranscriptFiles(); } catch (e) { console.error(e); DB.files = []; toast('Could not list the transcripts in Drive: ' + e.message); } }
  mergeMeetings();
  setStatus('', 'Up to date');
}

/* Every transcript in the Drive folders next to the Sheet's folder, whether or not it is in the register.
   Layout: Transcripts/ { Transcript System/ (this Sheet), Meetings/, Monologues/, Daily Summaries/ } */
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const FOLDER_TYPE = { meetings: 'meeting', monologues: 'monologue', 'daily summaries': 'debrief', 'daily summary': 'debrief' };
async function driveList(q, fields) {
  let out = [], pageToken = '';
  do {
    const r = await api(`${DRIVE}?q=${encodeURIComponent(q)}&fields=${encodeURIComponent('nextPageToken,files(' + fields + ')')}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`);
    out = out.concat(r.files || []); pageToken = r.nextPageToken || '';
  } while (pageToken);
  return out;
}
async function listTranscriptFiles() {
  const sheet = await api(`${DRIVE}/${encodeURIComponent(CFG.sheetId)}?fields=parents&supportsAllDrives=true`);
  const systemFolder = (sheet.parents || [])[0]; if (!systemFolder) return [];
  const sys = await api(`${DRIVE}/${encodeURIComponent(systemFolder)}?fields=parents&supportsAllDrives=true`);
  const root = (sys.parents || [])[0]; if (!root) return [];
  const folders = (await driveList(`'${root}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`, 'id,name'))
    .filter(f => f.id !== systemFolder && FOLDER_TYPE[f.name.trim().toLowerCase()]);
  if (!folders.length) return [];
  const byId = {}; folders.forEach(f => { byId[f.id] = FOLDER_TYPE[f.name.trim().toLowerCase()]; });
  const files = await driveList(`(${folders.map(f => `'${f.id}' in parents`).join(' or ')}) and trashed = false and name contains '.md'`, 'id,name,parents');
  return files.filter(f => /\.md$/i.test(f.name)).map(f => Object.assign(f, { type: byId[(f.parents || []).find(p => byId[p])] || 'meeting' }));
}
function mergeMeetings() {
  const known = new Set(DB.meetings.map(m => m.file_id).filter(Boolean));
  const extra = (DB.files || []).filter(f => !known.has(f.id)).map(f => {
    const mm = f.name.match(/^(\d{4}-\d{2}-\d{2})[_ -]*(.*?)\.md$/i);
    return { id: 'f-' + f.id, unregistered: true, file_id: f.id, file_name: f.name, date: mm ? mm[1] : '', title: (mm ? mm[2] : f.name.replace(/\.md$/i, '')).replace(/_/g, ' ').trim(), type: f.type, series: '', attendees: '', projects: '', confidential: '' };
  });
  DB.allMeetings = DB.meetings.concat(extra);
}
const actionRow = a => ACTION_COLS.map(c => a[c] ?? '');
const saveAction = a => putRow(`Actions!A${a._row}:P${a._row}`, actionRow(a));
const logHistory = (id, event, evidence, meeting) => appendRows('History', [[TODAY(), id, event, meeting || 'manual', evidence || 'Task Manager']]);
const projectRow = p => [p.name, p.color, p.notes, JSON.stringify(p.lists), JSON.stringify(p.groups || [])];
const saveProject = p => putRow(`Projects!A${p._row}:E${p._row}`, projectRow(p));

async function nextId(key, prefix, width) {
  const r = await api(`${SHEETS()}/values/Meta!A:B?valueRenderOption=UNFORMATTED_VALUE`);
  const rows = r.values || []; const idx = rows.findIndex(x => x[0] === key);
  if (idx < 1) throw new Error(`Meta tab has no ${key} row`);
  const n = parseInt(rows[idx][1], 10) || 1;
  await putRow(`Meta!B${idx + 1}`, [n + 1]);
  return prefix + String(n).padStart(width, '0');
}

/* ---------- derived ---------- */
const S = { tab: 'actions', meeting: null, mtab: 'notes', mq: '', week: monday(TODAY()), who: 'all', weekends: false, day: TODAY(), proj: null, nodateOpen: false };
const MOBILE = window.matchMedia('(max-width: 720px)');
const isMobile = () => MOBILE.matches;
try { S.weekends = localStorage.getItem('tm-weekends') === '1'; } catch (_) {}
const mById = id => DB.allMeetings.find(m => m.id === id);
const aById = id => DB.actions.find(a => a.id === id);
const done = a => a.status === 'Closed';
const meName = () => (CFG.me || '').trim().toLowerCase();
const isMine = a => meName() && (a.owner || '').trim().toLowerCase() === meName();
const late = a => !done(a) && isDate(a.due) && a.due < TODAY();
const whoOk = a => S.who === 'all' || (S.who === 'mine' ? isMine(a) : !isMine(a));
const projectNames = () => [...new Set([...DB.projects.map(p => p.name), ...DB.actions.map(a => a.project)].filter(Boolean))].sort();
const people = () => [...new Set([CFG.me, ...DB.actions.flatMap(a => [a.owner, a.for]), ...DB.meetings.flatMap(m => (m.attendees || '').split(';'))].map(s => (s || '').trim()).filter(s => s && s !== 'TBC'))].sort();
const shortName = n => !n ? 'Unassigned' : (meName() && n.trim().toLowerCase() === meName() ? 'You' : n);

/* ---------- shell ---------- */
const NAV = [['meetings', 'Meetings'], ['actions', 'Actions']];
const NAV_MOBILE = [['actions', 'Day'], ['projects', 'Projects'], ['meetings', 'Meetings']];
function render() {
  const keepX = window.scrollX, keepY = window.scrollY; // redraws must not move the view
  const nav = isMobile() ? NAV_MOBILE : NAV;
  const cur = S.tab === 'projects' && !isMobile() ? 'actions' : S.tab;
  $('tabs').innerHTML = nav.map(([k, l]) => `<a href="#${k}" class="${cur === k ? 'on' : ''}">${l}</a>`).join('');
  $('refresh').hidden = $('settings').hidden = false;
  updateUndo();
  document.body.classList.toggle('mobile', isMobile());
  if (S.tab === 'meetings') { if (S.meeting) meetingPage(); else view.innerHTML = meetingsIndex(); }
  else if (isMobile()) view.innerHTML = S.tab === 'projects' ? mobileProjects() : mobileDay();
  else view.innerHTML = actionsPage();
  bindAfter();
  if (window.scrollY !== keepY || window.scrollX !== keepX) window.scrollTo(keepX, keepY);
}
MOBILE.addEventListener('change', () => { if (DB.sheetIds.Actions !== undefined) render(); });
function route() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h.startsWith('meeting-')) { S.tab = 'meetings'; S.meeting = h.slice(8); S.mtab = 'notes'; }
  else { S.tab = ['meetings', 'actions', 'projects'].includes(h) ? h : 'actions'; S.meeting = null; }
  render(); window.scrollTo(0, 0);
}

/* ---------- setup + sign-in screens ---------- */
function setupScreen(msg) {
  $('tabs').innerHTML = '';
  view.innerHTML = `<div class="center"><form class="card-box" id="setupForm">
    <h1>Set up Task Manager</h1>
    <p>These settings stay in this browser. The README explains where to find each one.</p>
    <label>Google OAuth client ID<input id="s-client" required value="${esc(CFG.clientId)}" placeholder="…apps.googleusercontent.com" autocomplete="off"></label>
    <label>Register Sheet ID<input id="s-sheet" required value="${esc(CFG.sheetId)}" placeholder="From the Sheet's URL, between /d/ and /edit" autocomplete="off"></label>
    <label>Your name, exactly as it appears as an owner<input id="s-me" required value="${esc(CFG.me)}" placeholder="First Last" autocomplete="off"></label>
    ${msg ? `<div class="err">${esc(msg)}</div>` : ''}
    <div class="bar" style="justify-content:flex-end">${CFG.clientId && CFG.sheetId ? '<button type="button" class="btn" id="s-cancel">Cancel</button>' : ''}<button class="btn pri">Save</button></div>
  </form></div>`;
  $('setupForm').addEventListener('submit', e => {
    e.preventDefault();
    const changedClient = CFG.clientId !== $('s-client').value.trim();
    CFG = { clientId: $('s-client').value.trim(), sheetId: $('s-sheet').value.trim(), me: $('s-me').value.trim() };
    saveCfg(CFG);
    if (changedClient) { token = null; try { localStorage.removeItem('tm-token'); } catch (_) {} location.reload(); } else start();
  });
  const c = $('s-cancel'); if (c) c.addEventListener('click', () => start());
}
function signInScreen(msg) {
  $('tabs').innerHTML = '';
  view.innerHTML = `<div class="center"><div class="card-box">
    <h1>Task Manager</h1>
    <p>Sign in with the Google account that owns the register Sheet.</p>
    ${msg ? `<div class="err">${esc(msg)}</div>` : ''}
    <div class="bar"><button class="btn pri" id="signin">Sign in with Google</button><button class="btn" data-setup="1">Settings</button></div>
  </div></div>`;
  $('signin').addEventListener('click', async () => {
    try { await signIn(''); await boot(); } catch (e) { signInScreen(e.message); }
  });
}
async function boot() {
  view.innerHTML = '<div class="loading">Loading the register…</div>';
  try { await loadAll(); route(); }
  catch (e) {
    if (e instanceof AuthError) return signInScreen();
    setupScreen('Could not open the Sheet: ' + e.message + '. Check the Sheet ID, and that you signed in with the account that owns it.');
  }
}
async function start() {
  if (!CFG.clientId || !CFG.sheetId || !CFG.me) return setupScreen();
  if (!tokenClient) await initTokenClient();
  if (signedIn()) return boot();
  signInScreen();
}

/* ---------- meetings ---------- */
function meetingsIndex() {
  const q = S.mq.toLowerCase();
  const list = [...DB.allMeetings].filter(m => !q || [m.title, m.series, m.attendees, m.projects, m.type, m.file_name].join(' ').toLowerCase().includes(q)).sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.id.localeCompare(a.id));
  let html = '', cur = '';
  list.forEach(m => {
    const mon = isDate(m.date) ? D(m.date).toLocaleDateString('en-AU', { month: 'long', year: 'numeric' }) : 'Undated';
    if (mon !== cur) { if (cur) html += '</div>'; html += `<div class="month">${esc(mon)}</div><div class="mlist">`; cur = mon; }
    const acts = DB.actions.filter(a => a.raised_in === m.id), open = acts.filter(a => !done(a)).length;
    html += `<div class="mrow" data-meeting="${esc(m.id)}" tabindex="0" role="link">
      <div class="mdate"><b>${isDate(m.date) ? D(m.date).getDate() : '–'}</b><span>${isDate(m.date) ? D(m.date).toLocaleDateString('en-AU', { weekday: 'short' }) : ''}</span></div>
      <div style="min-width:0"><div class="mtitle">${esc(m.title)} ${m.confidential === 'TRUE' ? '<span class="lock">Confidential</span>' : ''}</div><div class="msum">${esc(m.series)}${m.attendees ? ' · ' + esc(m.attendees.split(';').map(s => s.trim()).filter(s => s.toLowerCase() !== meName()).join(', ')) : ''}</div></div>
      <div class="mstats"><span class="tag">${esc(m.type)}</span>${m.unregistered ? '<span class="acount" title="Filed before the register existed; its actions are not tracked yet">Not in register</span>' : `<span class="acount ${open ? 'has' : ''}">${open} open / ${acts.length} actions</span>`}</div></div>`;
  });
  if (cur) html += '</div>';
  return `<div class="head"><div><h1>Meetings</h1><p>${DB.allMeetings.length} filed records, newest first. ${DB.meetings.length} are in the register; the rest were filed before it existed.</p></div></div>
  <div class="bar"><input type="search" id="mq" placeholder="Search titles, series, people, projects" value="${esc(S.mq)}"></div>
  <div>${html || '<div class="panel"><div class="body empty">No meetings match.</div></div>'}</div>`;
}
function splitMd(md) {
  md = md.replace(/\r/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const parts = md.split(/^## /m); const out = { head: parts[0], sec: {} };
  parts.slice(1).forEach(p => { const nl = p.indexOf('\n'); out.sec[p.slice(0, nl).trim()] = p.slice(nl + 1); });
  const meta = {}; out.head.replace(/^\|\s*\*\*(.+?)\*\*\s*\|\s*(.*?)\s*\|\s*$/gm, (_, k, v) => { meta[k.trim()] = v.trim(); });
  out.meta = meta;
  return out;
}
const mdHtml = s => DOMPurify.sanitize(marked.parse(s || '', { gfm: true }));
function secFind(sec, name) { const k = Object.keys(sec).find(k => k.toLowerCase().startsWith(name.toLowerCase())); return k ? sec[k] : ''; }
function stripSub(body, names) {
  return body.split(/^(?=### )/m).filter(chunk => !names.some(n => chunk.toLowerCase().startsWith('### ' + n))).join('');
}
function actionItem(a) {
  return `<div class="arow ${done(a) ? 'done' : ''}">
    <div class="line1"><input type="checkbox" class="chk" data-done="${esc(a.id)}" ${done(a) ? 'checked' : ''} aria-label="Complete"><span class="title" data-etitle="${esc(a.id)}" title="Click to edit">${esc(a.title)}</span><span class="id">${esc(a.id)}</span><button class="cbtn del" data-del="${esc(a.id)}" aria-label="Delete ${esc(a.id)}" title="Delete">✕</button></div>
    <div class="line2"><span class="who ${isMine(a) ? 'mine' : 'other'}"><i></i>${esc(shortName(a.owner))}</span>
      <input type="date" data-due="${esc(a.id)}" value="${isDate(a.due) ? a.due : ''}" aria-label="Due date">
      ${!isDate(a.due) && a.due_note ? `<span class="duenote">said “${esc(a.due_note)}”</span>` : ''}</div></div>`;
}
async function meetingPage() {
  const m = mById(S.meeting);
  if (!m) { view.innerHTML = `<button class="btn sm" data-back="1">← All meetings</button><div class="panel"><div class="body empty">Meeting ${esc(S.meeting)} isn't in the register.</div></div>`; return; }
  const acts = DB.actions.filter(a => a.raised_in === m.id);
  const decs = DB.decisions.filter(d => d.meeting === m.id);
  const segBtn = (k, l) => `<button data-mtab="${k}" class="${S.mtab === k ? 'on' : ''}">${l}</button>`;
  view.innerHTML = `<button class="btn sm" data-back="1" style="align-self:flex-start">← All meetings</button>
  <div class="mhead"><span class="id">${m.unregistered ? 'Not in register' : esc(m.id)}</span><h1 id="mtitle">${esc(m.title)} ${m.confidential === 'TRUE' ? '<span class="lock">Confidential</span>' : ''}</h1>
    <div class="mmeta"><span>${esc(fmtL(m.date))}</span><span>${esc(m.type)}${m.series ? ' · ' + esc(m.series) : ''}</span>${m.projects ? `<span>${esc(m.projects)}</span>` : ''}</div></div>
  <div class="cols">
    <section class="panel"><header><div class="seg">${segBtn('notes', 'Notes')}${segBtn('transcript', 'Transcript')}${segBtn('filing', 'Filing notes')}</div>
      ${m.file_id ? `<a class="id" href="https://drive.google.com/file/d/${encodeURIComponent(m.file_id)}/view" target="_blank" rel="noopener">Open in Drive</a>` : ''}</header>
      <div class="doc" id="mdoc"><div class="loading">Loading the transcript from Drive…</div></div></section>
    <div class="side">
      ${m.unregistered
        ? '<section class="panel"><header><h2>Actions</h2></header><div class="body"><p style="margin:0;color:var(--muted)">This record was filed before the register existed, so its actions aren\'t tracked here yet. The actions table as written at the meeting is in the notes. To track them, ask Claude to backfill this record into the register.</p></div></section>'
        : `<section class="panel"><header><h2>Actions</h2><button class="btn sm" data-add="${esc(m.id)}">Add action</button></header><div class="body">${acts.map(actionItem).join('') || '<div class="empty">No actions from this meeting.</div>'}</div></section>`}
      ${decs.length ? `<section class="panel"><header><h2>Decisions</h2></header><div class="body">${decs.map(d => `<div class="dec"><span class="id">${esc(d.id)}</span><span>${esc(d.text)}${d.status === 'Superseded' ? ` <span class="tag">Superseded${d.superseded_by ? ' by ' + esc(d.superseded_by) : ''}</span>` : ''}</span></div>`).join('')}</div></section>` : ''}
      <section class="panel"><header><h2>Attendees</h2></header><div class="body" id="matt">${esc((m.attendees || '').split(';').map(s => s.trim()).filter(Boolean).join(', ')) || '—'}</div></section>
    </div>
  </div>`;
  bindAfter();
  const docEl = $('mdoc');
  if (!m.file_id) { docEl.innerHTML = '<div class="empty">No transcript file is linked to this meeting in the Sheet (file_id is blank).</div>'; return; }
  try {
    if (!mdCache[m.file_id]) mdCache[m.file_id] = await api(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(m.file_id)}?alt=media`);
  } catch (e) {
    if (e instanceof AuthError) return signInScreen('Your session expired. Sign in again.');
    docEl.innerHTML = `<div class="err">Could not load the transcript from Drive: ${esc(e.message)}</div>`; return;
  }
  if (S.meeting !== m.id) return;
  const p = splitMd(mdCache[m.file_id]);
  if (m.unregistered) {
    const h1 = (p.head.match(/^#\s+(.+)$/m) || [])[1];
    if (h1) $('mtitle').textContent = h1.trim();
    if (p.meta.Attendees) $('matt').innerHTML = mdHtml(p.meta.Attendees);
  }
  let html = '';
  if (S.mtab === 'notes') {
    let summary = secFind(p.sec, 'Summary');
    if (!summary) summary = Object.keys(p.sec).filter(k => !/^(transcript|corrections log|jargon buster)/i.test(k)).map(k => '### ' + k + '\n' + p.sec[k]).join('\n');
    if (!m.unregistered) summary = stripSub(summary, ['actions', 'updates to existing actions', 'decisions']);
    const metaRows = ['Time / duration', 'Format', 'Context'].filter(k => p.meta[k]).map(k => `<dt>${esc(k)}</dt><dd>${mdHtml(p.meta[k]).replace(/^<p>|<\/p>\s*$/g, '')}</dd>`).join('');
    html = `${p.meta['Index summary'] ? `<p class="lede">${esc(p.meta['Index summary'])}</p>` : ''}
      ${metaRows ? `<dl class="metaline" style="margin:14px 0">${metaRows}</dl>` : ''}
      <div class="md">${mdHtml(summary)}</div>`;
  } else if (S.mtab === 'transcript') {
    html = `<div class="md transcript">${mdHtml(secFind(p.sec, 'Transcript')) || '<p>No transcript section in this file.</p>'}</div>`;
  } else {
    html = `<div class="md"><h3>Corrections log</h3>${mdHtml(secFind(p.sec, 'Corrections log')) || '<p>None.</p>'}<h3>Jargon Buster</h3>${mdHtml(secFind(p.sec, 'Jargon Buster')) || '<p>None.</p>'}</div>`;
  }
  docEl.innerHTML = html;
  docEl.querySelectorAll('a[href]').forEach(a => { a.target = '_blank'; a.rel = 'noopener'; });
}

/* ---------- actions ---------- */
function chip(a, mode) {
  const cal = mode === 'cal';
  return `<div class="chip ${isMine(a) ? 'mine' : 'other'} ${done(a) ? 'done' : ''} ${late(a) ? 'late' : ''}" draggable="true" data-drag="${esc(a.id)}" data-chip="${esc(a.id)}" data-ctx="${esc(mode || 'cal')}" tabindex="0">
    <button class="tick" data-tick="${esc(a.id)}" aria-label="${done(a) ? 'Reopen' : 'Mark complete'}" title="${done(a) ? 'Reopen' : 'Mark complete'}">✓</button>
    <div class="cbody"><span class="ct" data-etitle="${esc(a.id)}" title="Click to edit">${esc(a.title)}</span><small>${esc(shortName(a.owner))}${mode === 'proj' ? (isDate(a.due) ? ' · ' + (late(a) ? 'was due ' : 'due ') + fmt(a.due) : ' · no date') : (a.project ? ' · ' + esc(a.project) : '')} ${detailsToggle(a, mode || 'cal')}</small>${detailsPanel(a, mode || 'cal')}</div>
    <span class="cact"><button class="cbtn" data-edit="${esc(a.id)}" aria-label="Edit details of ${esc(a.id)}" title="Owner, date, project">✎</button><button class="cbtn del" data-del="${esc(a.id)}" aria-label="Delete ${esc(a.id)}" title="Delete">✕</button></span></div>`;
}
function actionsPage() {
  const who = `<div class="seg"><button data-who="all" class="${S.who === 'all' ? 'on' : ''}">Everyone</button><button data-who="mine" class="${S.who === 'mine' ? 'on' : ''}">Mine</button><button data-who="others" class="${S.who === 'others' ? 'on' : ''}">Others</button></div>`;
  const vis = DB.actions.filter(whoOk);
  const nodate = vis.filter(a => !done(a) && !isDate(a.due));
  const open = DB.actions.filter(a => !done(a)).length;
  return `<div class="head"><div><h1>Actions</h1><p>${open} open. Tick to complete, click the text to edit it, ✕ to delete.</p></div><div class="bar">${who}<button class="btn pri" data-add="">Add action</button></div></div>
  ${weekView()}
  <section class="panel tray" data-zone="nodate">
    <header><h2>Needs a date</h2><span class="id">${nodate.length ? nodate.length + ' · drag onto a day' : ''}</span></header>
    ${nodate.length ? `<div class="traybody">${nodate.map(a => chip(a, 'tray')).join('')}</div>` : '<div class="clear">Every action has a date.</div>'}
  </section>
  ${planningSection()}`;
}
function weekView() {
  const n = S.weekends ? 7 : 5;
  const days = [...Array(n)].map((_, i) => addDays(S.week, i));
  const vis = DB.actions.filter(whoOk);
  const range = `${fmt(S.week)} – ${D(addDays(S.week, n - 1)).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })}`;
  const overdue = S.week === monday(TODAY()) ? vis.filter(a => late(a) && a.due < S.week) : [];
  return `<div class="bar" style="justify-content:space-between">
    <div class="weeknav"><button class="btn sm" data-wk="-7" aria-label="Previous week">←</button><b>${range}</b><button class="btn sm" data-wk="7" aria-label="Next week">→</button><button class="btn sm" data-wk="0">This week</button></div>
    <div class="legend"><span><i style="background:var(--mine)"></i>Mine</span><span><i style="background:var(--other)"></i>Others</span><label class="toggle"><input type="checkbox" id="weekends" ${S.weekends ? 'checked' : ''}> Show Saturday and Sunday</label></div></div>
  <div class="weekscroll"><div class="week">
    ${overdue.length ? `<div class="day over"><header><span>Overdue</span><b>${overdue.length}</b></header><div class="slots">${overdue.map(a => chip(a, 'cal')).join('')}</div></div>` : ''}
    ${days.map((d, i) => `<div class="day ${i > 4 ? 'wkend' : ''} ${d === TODAY() ? 'today' : ''}" data-day="${d}"><header><span>${D(d).toLocaleDateString('en-AU', { weekday: 'short' })}</span><b>${D(d).getDate()}</b></header><div class="slots">${vis.filter(a => a.due === d).map(a => chip(a, 'cal')).join('')}</div></div>`).join('')}
  </div></div>`;
}

/* ---------- action details: free-text notes and a checklist ---------- */
const itemsOf = a => { try { const x = JSON.parse(a.checklist || '[]'); return Array.isArray(x) ? x.filter(i => Array.isArray(i) && i[0]) : []; } catch (_) { return []; } };
const hasDetails = a => !!((a.notes || '').trim() || itemsOf(a).length);
const OPEN_DETAILS = new Set();
/* details stay hidden until you click the card; a small ☰ marks cards that have some */
const openKey = (a, ctx) => ctx + ':' + a.id;
function detailsToggle(a, ctx) {
  return hasDetails(a) && !OPEN_DETAILS.has(openKey(a, ctx)) ? '<span class="dhint" title="Has details: click the card to show them" aria-label="Has details">☰</span>' : '';
}
function detailsPanel(a, ctx) {
  if (!OPEN_DETAILS.has(openKey(a, ctx))) return '';
  const it = itemsOf(a);
  return `<div class="dpanel">${(a.notes || '').trim() ? `<div class="dnotes">${esc(a.notes).replace(/\n/g, '<br>')}</div>` : ''}
    ${it.length ? `<div class="ditems">${it.map((i, ix) => `<label class="ditem ${i[1] ? 'ticked' : ''}"><input type="checkbox" data-ctick="${esc(a.id)}:${ix}" ${i[1] ? 'checked' : ''}><span>${esc(i[0])}</span></label>`).join('')}</div>` : ''}
    <input class="dadd" data-cadd="${esc(a.id)}" placeholder="Add an item, press Enter" aria-label="Add a checklist item">
    ${dueShortcuts(a)}</div>`;
}
/* quick date buttons inside an open card */
function nextWorkday(d) { let x = addDays(d, 1); while ([0, 6].includes(D(x).getDay())) x = addDays(x, 1); return x; }
function dueShortcuts(a) {
  const t = TODAY(), tm = nextWorkday(t), nm = addDays(monday(t), 7);
  const b = (d, l) => `<button class="dq ${a.due === d ? 'on' : ''}" data-qdue="${esc(a.id)}" data-qd="${d}" title="${fmt(d)}">${l}</button>`;
  return `<div class="dues"><span class="dlbl">Due</span>${b(t, 'Today')}${b(tm, [0, 6].includes(D(addDays(t, 1)).getDay()) ? 'Mon' : 'Tomorrow')}${b(nm, 'Next week')}
    <input type="date" class="dq-date" data-due="${esc(a.id)}" value="${isDate(a.due) ? a.due : ''}" aria-label="Pick a due date">${isDate(a.due) ? `<button class="dq" data-qdue="${esc(a.id)}" data-qd="">Clear</button>` : ''}</div>`;
}
function setItems(a, items, event) {
  remember(a, `checklist on “${short(a.title)}”`);
  a.checklist = items.length ? JSON.stringify(items) : '';
  render();
  track(Promise.all([saveAction(a), logHistory(a.id, event)]));
}

/* ---------- undo: every change to an action can be undone, most recent first ---------- */
const undoStack = [];
function remember(a, label) {
  undoStack.push({ a, before: Object.assign({}, a), label });
  if (undoStack.length > 100) undoStack.shift();
  updateUndo();
}
function updateUndo() {
  const b = $('undo'); if (!b) return;
  b.hidden = !undoStack.length;
  b.querySelector('.n').textContent = undoStack.length;
  b.title = undoStack.length ? 'Undo: ' + undoStack[undoStack.length - 1].label : '';
}
function undoLast() {
  const u = undoStack.pop(); if (!u) return;
  const a = u.a; ACTION_COLS.forEach(k => { a[k] = u.before[k] ?? ''; });
  if (a.deleted !== 'TRUE' && !DB.actions.includes(a)) { DB.actions.push(a); DB.actions.sort((x, y) => x.id.localeCompare(y.id)); }
  render(); toast('Undone: ' + u.label);
  track(Promise.all([saveAction(a), logHistory(a.id, 'Undo: ' + u.label)]));
}
const short = t => t.length > 48 ? t.slice(0, 46) + '…' : t;

/* action changes: update locally, render, then write to the Sheet */
function setClosed(a, closed) {
  const was = a.status;
  remember(a, `${closed ? 'complete' : 'reopen'} “${short(a.title)}”`);
  a.status = closed ? 'Closed' : 'Open';
  a.closed_date = closed ? TODAY() : '';
  if (!closed) a.close_note = '';
  else if (!a.close_note) a.close_note = 'Closed in Task Manager';
  render(); toast(closed ? `Completed: ${short(a.title)}` : `Reopened: ${short(a.title)}`, undoLast);
  track(Promise.all([saveAction(a), logHistory(a.id, `Status: ${was} → ${a.status}`)]));
}
function setDue(a, due) {
  const was = a.due;
  if ((was || '') === (due || '')) return;
  remember(a, `date change on “${short(a.title)}”`);
  a.due = due || '';
  render(); toast(due ? `Due ${fmt(due)}: ${short(a.title)}` : `Date cleared: ${short(a.title)}`, undoLast);
  track(Promise.all([saveAction(a), logHistory(a.id, `Due: ${was || 'none'} → ${due || 'none'}`)]));
}
function deleteAction(a) {
  const i = DB.actions.indexOf(a); if (i < 0) return;
  remember(a, `delete “${short(a.title)}”`);
  DB.actions.splice(i, 1); a.deleted = 'TRUE';
  render();
  track(Promise.all([saveAction(a), logHistory(a.id, 'Deleted')]));
  toast(`Deleted: ${short(a.title)}`, undoLast);
}
function startTitleEdit(el) {
  const a = aById(el.dataset.etitle); if (!a || el.querySelector('textarea')) return;
  const chipEl = el.closest('.chip'); if (chipEl) chipEl.draggable = false;
  const ta = document.createElement('textarea'); ta.className = 'cedit'; ta.value = a.title; ta.rows = 2; ta.setAttribute('aria-label', 'Action text');
  el.replaceWith(ta); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  const fit = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; }; fit(); ta.addEventListener('input', fit);
  let finished = false;
  const finish = save => {
    if (finished) return; finished = true;
    const v = ta.value.replace(/\s+/g, ' ').trim();
    if (save && v && v !== a.title) {
      remember(a, `edit to “${short(a.title)}”`);
      const was = a.title; a.title = v; render(); toast('Saved', undoLast);
      track(Promise.all([saveAction(a), logHistory(a.id, `Title: ${was} → ${v}`)]));
    } else render();
  };
  ta.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.stopPropagation(); finish(false); } });
  ta.addEventListener('blur', () => finish(true));
  ['click', 'pointerdown', 'mousedown'].forEach(t => ta.addEventListener(t, e => e.stopPropagation()));
}
function editAction(id, meetingForNew, preset) {
  const isNew = !id;
  const a = isNew ? { title: '', owner: CFG.me, for: '', raised_in: meetingForNew || '', group: (preset && preset.group) || '', project: preset ? preset.project : meetingForNew ? ((mById(meetingForNew) || {}).projects || '').split(';')[0].trim() : '', due: isMobile() && S.tab === 'actions' && !meetingForNew ? S.day : '', due_note: '', status: 'Open' } : aById(id);
  const opt = (v, l, c) => `<option value="${esc(v)}" ${c === v ? 'selected' : ''}>${esc(l)}</option>`;
  layer.innerHTML = `<div class="scrim" data-close="1"></div><div class="modal" role="dialog" aria-label="${isNew ? 'Add action' : 'Edit action'}">
    <div class="bar" style="justify-content:space-between"><h2>${isNew ? 'Add action' : esc(a.id)}</h2><button class="btn sm" data-close="1" aria-label="Close">✕</button></div>
    <div class="form">
      <label class="full">Action<input id="f-title" value="${esc(a.title)}" placeholder="What needs doing?"></label>
      <label>Owner<input id="f-owner" list="peoplelist" value="${esc(a.owner)}"></label>
      <label>For<input id="f-for" list="peoplelist" value="${esc(a.for)}"></label>
      <label>Due<input type="date" id="f-due" value="${isDate(a.due) ? a.due : ''}"></label>
      <label>Status<select id="f-status">${opt('Open', 'Open', a.status)}${opt('Closed', 'Closed', a.status)}</select></label>
      <label>Project<input id="f-proj" list="projlist" value="${esc(a.project)}"></label>
      <label>Group<input id="f-group" list="grouplist" value="${esc(a.group || '')}" placeholder="Not grouped"></label>
      <label class="full">From meeting<select id="f-m">${opt('', 'None (added by you)', a.raised_in || '')}${[...DB.meetings].sort((x, y) => (y.date || '').localeCompare(x.date || '')).map(m => opt(m.id, `${fmt(m.date)} · ${m.title}`, a.raised_in || '')).join('')}</select></label>
      <label class="full">Details<textarea id="f-notes" rows="3" placeholder="Context, sub-points, anything that doesn't belong in the title">${esc(a.notes || '')}</textarea></label>
      <div class="full fcl"><span class="flbl">Checklist</span><div id="f-items">${itemsOf(a).map(fItem).join('')}</div><input id="f-additem" placeholder="Add an item, press Enter" aria-label="Add a checklist item"></div>
      ${a.due_note ? `<label class="full">What was said about timing<input value="${esc(a.due_note)}" disabled></label>` : ''}
      ${!isNew && done(a) ? `<label class="full">Close note<input id="f-close" value="${esc(a.close_note)}"></label>` : ''}
    </div>
    <datalist id="peoplelist">${people().map(p => `<option value="${esc(p)}">`).join('')}</datalist>
    <datalist id="grouplist">${[...new Set(DB.projects.flatMap(p => p.groups || []))].map(g => `<option value="${esc(g)}">`).join('')}</datalist>
    <datalist id="projlist">${projectNames().map(p => `<option value="${esc(p)}">`).join('')}</datalist>
    <div class="bar" style="justify-content:flex-end"><button class="btn" data-close="1">Cancel</button><button class="btn pri" data-savea="${isNew ? '' : esc(a.id)}">${isNew ? 'Add action' : 'Save'}</button></div>
  </div>`;
  $('f-title').focus();
}
function fItem(i) { return `<div class="fi"><input type="checkbox" ${i[1] ? 'checked' : ''} aria-label="Done"><input type="text" value="${esc(i[0])}" aria-label="Checklist item"><button type="button" class="cbtn del" data-firem="1" aria-label="Remove item">✕</button></div>`; }
async function submitAction(id) {
  const title = $('f-title').value.trim(); if (!title) { toast('Give the action a name'); return; }
  const v = { title, owner: $('f-owner').value.trim() || 'TBC', for: $('f-for').value.trim(), due: $('f-due').value || '', project: $('f-proj').value.trim(), group: ($('f-group') ? $('f-group').value.trim() : ''), raised_in: $('f-m').value, status: $('f-status').value };
  const items = [...document.querySelectorAll('#f-items .fi')].map(r => [r.querySelector('input[type=text]').value.trim(), r.querySelector('input[type=checkbox]').checked]).filter(i => i[0]);
  const pending = $('f-additem').value.trim(); if (pending) items.push([pending, false]);
  v.notes = $('f-notes').value.trim(); v.checklist = items.length ? JSON.stringify(items) : '';
  const closeEl = $('f-close'), closeVal = closeEl ? closeEl.value.trim() : null;
  layer.innerHTML = '';
  if (id) {
    const a = aById(id); const changes = [];
    ['title', 'owner', 'for', 'due', 'project', 'group', 'raised_in', 'status'].forEach(k => { if ((a[k] || '') !== (v[k] || '')) changes.push(`${k === 'raised_in' ? 'Meeting' : k[0].toUpperCase() + k.slice(1)}: ${a[k] || 'none'} → ${v[k] || 'none'}`); });
    if ((a.notes || '') !== v.notes || (a.checklist || '') !== v.checklist) changes.push('Details updated');
    if (v.status === 'Closed' && a.status !== 'Closed') { v.closed_date = TODAY(); v.close_note = 'Closed in Task Manager'; }
    if (v.status === 'Open') { v.closed_date = ''; v.close_note = ''; }
    if (changes.length || closeEl) remember(a, `edit to “${short(a.title)}”`);
    Object.assign(a, v);
    if (closeVal !== null && v.status === 'Closed') a.close_note = closeVal || a.close_note;
    render(); toast('Saved', changes.length ? undoLast : null);
    if (changes.length || closeEl) track(Promise.all([saveAction(a), ...(changes.length ? [logHistory(a.id, changes.join('; '))] : [])]));
    return;
  }
  setStatus('saving', 'Saving…');
  try {
    const nid = await nextId('next_action', 'A-', 4);
    const a = Object.assign({ id: nid, raised: TODAY(), due_note: '', deleted: '', closed_date: v.status === 'Closed' ? TODAY() : '', close_note: v.status === 'Closed' ? 'Closed in Task Manager' : '' }, v);
    await appendRows('Actions', [actionRow(a)]);
    await logHistory(nid, 'Raised (added in Task Manager)', '', v.raised_in || 'manual');
    await loadAll(); render(); toast(`${nid} added`);
  } catch (e) { setStatus('error', 'Not saved'); toast('Could not add the action: ' + e.message); }
}

/* ---------- planning ---------- */
const COLORS = ['#0D6770', '#3D5A99', '#9A6512', '#5B4FA0', '#2D7445', '#B3362E'];
function planningSection() {
  const ps = DB.projects;
  return `<div class="section-h"><div><h2 style="font-size:1.25rem">Projects</h2><p>Notes and lists for each project. They save to the Sheet as you type.</p></div></div>
  <div class="cards">${ps.map(projectCard).join('')}
    <button class="newcard" data-padd="1">+ New project card</button></div>`;
}
function projectCard(p) {
    const acts = DB.actions.filter(a => a.project === p.name && !done(a));
    const k = p._row;
    return `<article class="pcard" style="--pc:${esc(/^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#0D6770')}">
      <header><input value="${esc(p.name)}" data-pname="${k}" aria-label="Project name"></header>
      <div class="pb">
        <textarea class="notes" data-pnotes="${k}" placeholder="Notes, thinking, context…" rows="${Math.max(3, Math.ceil((p.notes || '').length / 45) + (p.notes || '').split('\n').length - 1)}">${esc(p.notes)}</textarea>
        ${p.lists.map((l, li) => `<div class="plist"><div class="lh"><input value="${esc(l.name)}" data-lname="${k}:${li}" aria-label="List name"><button class="btn ghost sm" data-ldel="${k}:${li}" aria-label="Delete list">✕</button></div>
          ${(l.items || []).map((it, ii) => `<div class="pitem ${it[1] ? 'ticked' : ''}"><input type="checkbox" class="chk" data-itick="${k}:${li}:${ii}" ${it[1] ? 'checked' : ''} aria-label="Tick"><input type="text" value="${esc(it[0])}" data-itext="${k}:${li}:${ii}" aria-label="Item"><button class="btn ghost sm x" data-idel="${k}:${li}:${ii}" aria-label="Remove item">✕</button></div>`).join('')}
          <div class="addrow"><input placeholder="Add an item, press Enter" data-iadd="${k}:${li}" aria-label="Add item"></div></div>`).join('')}
        ${projectActions(p, acts)}
        <div class="pfoot"><button class="btn sm" data-ladd="${k}">Add list</button><span id="pc-${k}"><button class="btn ghost sm" data-pdel="${k}">Delete card</button></span></div>
      </div></article>`;
}

/* Actions on a project card, in the project's own groups. Drag a card into a group
   (or onto "Not grouped") to move it; group names are stored on the Projects row. */
function projectActions(p, acts) {
  const k = p._row, groups = p.groups || [];
  const sortA = l => l.slice().sort((x, y) => (isDate(x.due) ? x.due : '9999').localeCompare(isDate(y.due) ? y.due : '9999'));
  const loose = acts.filter(a => !groups.includes(a.group || ''));
  const zone = (g, list) => `<div class="gzone" data-gdrop="${k}" data-gname="${esc(g)}">${sortA(list).map(a => chip(a, 'proj')).join('') || '<div class="gempty">Drag actions here</div>'}</div>`;
  return `<div class="pacts">
    <div class="ph"><span class="lbl">Open actions <span class="acount">${acts.length}</span></span><span class="bar"><button class="btn sm pri" data-padda="${k}">+ Action</button><button class="btn sm" data-gadd="${k}">+ Group</button></span></div>
    ${groups.length ? `<div class="pgroup"><div class="gh"><span class="gname-static">Not grouped</span><span class="acount">${loose.length}</span></div>${zone('', loose)}</div>` : zone('', loose)}
    ${groups.map((g, gi) => { const list = acts.filter(a => (a.group || '') === g); return `<div class="pgroup">
      <div class="gh"><input class="gname" value="${esc(g)}" data-grename="${k}:${gi}" aria-label="Group name"><span class="acount">${list.length}</span><button class="btn ghost sm gplus" data-padda="${k}" data-pgroup="${esc(g)}" aria-label="Add an action to ${esc(g)}" title="Add an action to this group">+</button><button class="btn ghost sm" data-gdel="${k}:${gi}" aria-label="Delete group" title="Delete group (its actions become ungrouped)">✕</button></div>
      ${zone(g, list)}</div>`; }).join('')}
  </div>`;
}
function setGroup(a, project, group) {
  if ((a.group || '') === group && a.project === project) return;
  remember(a, `move “${short(a.title)}”`);
  const was = `${a.project || 'none'} / ${a.group || 'not grouped'}`;
  a.project = project; a.group = group;
  render(); toast(group ? `Moved to ${group}` : 'Moved out of the group', undoLast);
  track(Promise.all([saveAction(a), logHistory(a.id, `Group: ${was} → ${project} / ${group || 'not grouped'}`)]));
}
function addGroup(p) {
  let n = 'New group', i = 2; while (p.groups.includes(n)) n = 'New group ' + i++;
  p.groups.push(n); render(); track(saveProject(p));
  const el = document.querySelector(`[data-grename="${p._row}:${p.groups.length - 1}"]`); if (el) { el.focus(); el.select(); }
}
function renameGroup(p, gi, name) {
  const old = p.groups[gi]; name = name.trim();
  if (name === old) return;
  if (!name) { render(); return; }
  if (p.groups.includes(name)) { toast('There is already a group with that name'); render(); return; }
  p.groups[gi] = name;
  const hit = DB.actions.filter(a => a.project === p.name && a.group === old);
  hit.forEach(a => { a.group = name; });
  setTimeout(render, 0);
  track(Promise.all([saveProject(p), hit.length ? batchValues(hit.map(a => ({ range: `Actions!N${a._row}`, values: [[name]] }))) : null]));
}
function deleteGroup(p, gi) {
  const old = p.groups[gi]; p.groups.splice(gi, 1);
  const hit = DB.actions.filter(a => a.project === p.name && a.group === old);
  hit.forEach(a => { a.group = ''; });
  render(); toast(`Group “${old}” removed; its actions are now ungrouped`);
  track(Promise.all([saveProject(p), hit.length ? batchValues(hit.map(a => ({ range: `Actions!N${a._row}`, values: [['']] }))) : null]));
}

/* ---------- mobile: one day at a time, swipe to move ---------- */
const skipWeekend = (d, step) => { if (S.weekends) return d; let x = d; while ([0, 6].includes(D(x).getDay())) x = addDays(x, step); return x; };
function dayLabel(d) {
  const diff = Math.round((D(d) - D(TODAY())) / 86400000);
  return diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : diff === -1 ? 'Yesterday' : D(d).toLocaleDateString('en-AU', { weekday: 'long' });
}
function mRow(a, setDay) {
  return `<div data-chip="${esc(a.id)}" data-ctx="${setDay ? 'mtray' : 'm'}" class="mact ${isMine(a) ? 'mine' : 'other'} ${done(a) ? 'done' : ''} ${late(a) ? 'late' : ''}">
    <button class="tick" data-tick="${esc(a.id)}" aria-label="${done(a) ? 'Reopen' : 'Mark complete'}">✓</button>
    <div class="cbody"><span class="ct" data-etitle="${esc(a.id)}">${esc(a.title)}</span><small>${esc(shortName(a.owner))}${a.project ? ' · ' + esc(a.project) : ''}${late(a) ? ' · was due ' + fmt(a.due) : ''} ${detailsToggle(a, setDay ? 'mtray' : 'm')}</small>${detailsPanel(a, setDay ? 'mtray' : 'm')}
      ${setDay ? `<span class="mbtns"><button class="btn sm" data-setday="${esc(a.id)}">Due ${esc(dayLabel(S.day).toLowerCase() === 'today' ? 'today' : fmt(S.day))}</button></span>` : ''}</div>
    <span class="mside"><button class="cbtn" data-edit="${esc(a.id)}" aria-label="Edit details">✎</button><button class="cbtn del" data-del="${esc(a.id)}" aria-label="Delete">✕</button></span></div>`;
}
function mobileDay() {
  S.day = skipWeekend(S.day, 1);
  const vis = DB.actions.filter(whoOk);
  const due = vis.filter(a => a.due === S.day);
  const overdue = S.day === TODAY() ? vis.filter(a => late(a)) : [];
  const nodate = vis.filter(a => !done(a) && !isDate(a.due));
  const who = `<div class="seg sm"><button data-who="all" class="${S.who === 'all' ? 'on' : ''}">All</button><button data-who="mine" class="${S.who === 'mine' ? 'on' : ''}">Mine</button><button data-who="others" class="${S.who === 'others' ? 'on' : ''}">Others</button></div>`;
  return `<div class="dayhead" id="dayhead">
      <button class="dnav" data-dd="-1" aria-label="Previous day">‹</button>
      <div class="dtitle"><b>${esc(dayLabel(S.day))}</b><span>${esc(D(S.day).toLocaleDateString('en-AU', { day: 'numeric', month: 'long' }))}</span></div>
      <button class="dnav" data-dd="1" aria-label="Next day">›</button></div>
    <div class="bar" style="justify-content:space-between">${who}${S.day !== TODAY() ? '<button class="btn sm" data-dd="0">Back to today</button>' : ''}</div>
    <div class="mlistwrap" id="swipe">
      ${overdue.length ? `<div class="msec over"><h3>Overdue <span class="acount">${overdue.length}</span></h3>${overdue.map(a => mRow(a)).join('')}</div>` : ''}
      <div class="msec"><h3>${S.day === TODAY() ? 'Due today' : 'Due'} <span class="acount">${due.length}</span></h3>${due.map(a => mRow(a)).join('') || '<div class="empty">Nothing due. Swipe for other days.</div>'}</div>
      <details class="msec nodate" ${S.nodateOpen ? 'open' : ''} id="nodate"><summary><h3>Needs a date <span class="acount">${nodate.length}</span></h3></summary>${nodate.map(a => mRow(a, true)).join('') || '<div class="empty">Every action has a date.</div>'}</details>
    </div>
    <button class="fab" data-add="" aria-label="Add action">+</button>`;
}
function mobileProjects() {
  const ps = DB.projects;
  if (!ps.find(p => String(p._row) === String(S.proj))) S.proj = ps.length ? ps[0]._row : null;
  const sel = P(S.proj);
  const col = p => esc(/^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#0D6770');
  return `<div class="phead"><button class="btn sm pmenu" data-pnav="1" aria-expanded="false" aria-controls="pdrawer">☰ Projects</button>
</div>
    <div class="ppane">${sel ? projectCard(sel) : '<div class="empty">No projects yet. Open Projects and tap + New.</div>'}</div>
    <div class="pscrim" data-pnavclose="1"></div>
    <nav class="pdrawer pnav" id="pdrawer" aria-label="Projects">
      <div class="pdh"><b>Projects</b><button class="cbtn" data-pnavclose="1" aria-label="Close">✕</button></div>
      ${ps.map(p => `<button data-psel="${p._row}" class="${String(p._row) === String(S.proj) ? 'on' : ''}" style="--pc:${col(p)}"><i></i><span>${esc(p.name)}</span></button>`).join('')}
      <button class="padd" data-padd="1">+ New project</button></nav>`;
}
const P = row => DB.projects.find(p => String(p._row) === String(row));
const debouncers = {};
function saveProjectSoon(p, ms = 700) {
  clearTimeout(debouncers[p._row]); setStatus('saving', 'Editing…');
  debouncers[p._row] = setTimeout(() => track(saveProject(p)), ms);
}
async function renameProject(p, oldName) {
  const newName = p.name.trim();
  if (!newName || newName === oldName) return;
  const hit = DB.actions.filter(a => a.project === oldName);
  hit.forEach(a => { a.project = newName; });
  track(Promise.all([saveProject(p), hit.length ? batchValues(hit.map(a => ({ range: `Actions!E${a._row}`, values: [[newName]] }))) : null]));
  if (hit.length) toast(`Renamed on ${hit.length} action${hit.length > 1 ? 's' : ''} too`);
}
async function addProject() {
  setStatus('saving', 'Saving…');
  try {
    await appendRows('Projects', [['New project', COLORS[DB.projects.length % COLORS.length], '', JSON.stringify([{ name: 'To do', items: [] }]), '[]']]);
    await loadAll(); render();
    const last = DB.projects[DB.projects.length - 1]; const el = document.querySelector(`[data-pname="${last._row}"]`); if (el) { el.focus(); el.select(); }
  } catch (e) { setStatus('error', 'Not saved'); toast('Could not add the card: ' + e.message); }
}
async function deleteProject(p) {
  setStatus('saving', 'Saving…');
  try {
    await api(`${SHEETS()}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests: [{ deleteDimension: { range: { sheetId: DB.sheetIds.Projects, dimension: 'ROWS', startIndex: p._row - 1, endIndex: p._row } } }] }) });
    await loadAll(); render(); toast('Card deleted');
  } catch (e) { setStatus('error', 'Not saved'); toast('Could not delete the card: ' + e.message); }
}

/* ---------- events ---------- */
function bindAfter() {
  const mq = $('mq'); if (mq) mq.addEventListener('input', e => { S.mq = e.target.value; const p = e.target.selectionStart; render(); const n = $('mq'); n.focus(); n.setSelectionRange(p, p); });
  const wk = $('weekends'); if (wk) wk.addEventListener('change', e => { S.weekends = e.target.checked; try { localStorage.setItem('tm-weekends', S.weekends ? '1' : '0'); } catch (_) {} render(); });
  const nd = $('nodate'); if (nd) nd.addEventListener('toggle', () => { S.nodateOpen = nd.open; });
  const sw = $('swipe');
  if (sw) {
    let x0 = null, y0 = null;
    sw.addEventListener('touchstart', e => { if (e.target.closest('textarea,input')) return; x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
    sw.addEventListener('touchend', e => {
      if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) { const n = dx < 0 ? 1 : -1; S.day = skipWeekend(addDays(S.day, n), n); render(); const h = $('dayhead'); if (h) h.classList.add(n > 0 ? 'in-right' : 'in-left'); }
    }, { passive: true });
  }
  document.querySelectorAll('[data-drag]').forEach(c => c.addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', c.dataset.drag); }));
  document.querySelectorAll('[data-gdrop]').forEach(z => {
    z.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); z.classList.add('drop'); });
    z.addEventListener('dragleave', () => z.classList.remove('drop'));
    z.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); z.classList.remove('drop'); const a = aById(e.dataTransfer.getData('text/plain')); const p = P(z.dataset.gdrop); if (a && p) setGroup(a, p.name, z.dataset.gname || ''); });
  });
  document.querySelectorAll('[data-day],[data-zone]').forEach(z => {
    z.addEventListener('dragover', e => { e.preventDefault(); z.classList.add('drop'); });
    z.addEventListener('dragleave', () => z.classList.remove('drop'));
    z.addEventListener('drop', e => { e.preventDefault(); z.classList.remove('drop'); const a = aById(e.dataTransfer.getData('text/plain')); if (a) setDue(a, z.dataset.day || ''); });
  });
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-qdue],[data-firem],[data-padda],[data-gadd],[data-gdel],[data-pnav],[data-pnavclose],[data-dd],[data-setday],[data-psel],[data-tick],[data-del],[data-etitle],[data-meeting],[data-back],[data-mtab],[data-who],[data-wk],[data-add],[data-edit],[data-close],[data-savea],[data-ladd],[data-ldel],[data-idel],[data-pdel],[data-pdelok],[data-pdelno],[data-padd],[data-setup]');
  if (!t) {
    const card = e.target.closest('[data-chip]');
    if (card && !e.target.closest('.dpanel,button,input,textarea,a,label')) {
      const id = card.dataset.chip, ctx = card.dataset.ctx || 'cal', key = ctx + ':' + id;
      OPEN_DETAILS.has(key) ? OPEN_DETAILS.delete(key) : OPEN_DETAILS.add(key); render();
      const n = document.querySelector(`[data-chip="${id}"][data-ctx="${ctx}"] .dadd`); if (n && OPEN_DETAILS.has(key) && !hasDetails(aById(id) || {})) n.focus({ preventScroll: true });
    }
    return;
  }
  const ds = t.dataset;
  if (ds.setup) return setupScreen();
  if (ds.dd !== undefined) { const n = +ds.dd; S.day = n === 0 ? TODAY() : skipWeekend(addDays(S.day, n), n); render(); return; }
  if (ds.setday) { const a = aById(ds.setday); if (a) setDue(a, S.day); return; }
  if (ds.qdue) { const a = aById(ds.qdue); if (a) setDue(a, ds.qd || ''); return; }
  if (ds.firem) { t.closest('.fi').remove(); return; }
  if (ds.padda) { const p = P(ds.padda); if (p) editAction(null, null, { project: p.name, group: ds.pgroup || '' }); return; }
  if (ds.gadd) { const p = P(ds.gadd); if (p) addGroup(p); return; }
  if (ds.gdel) { const [r, gi] = ds.gdel.split(':'); const p = P(r); if (p) deleteGroup(p, +gi); return; }
  if (ds.pnav || ds.pnavclose) { const open = !!ds.pnav; document.querySelectorAll('.pdrawer,.pscrim').forEach(el => el.classList.toggle('open', open)); const b = document.querySelector('.pmenu'); if (b) b.setAttribute('aria-expanded', String(open)); return; }
  if (ds.psel) { S.proj = ds.psel; render(); window.scrollTo(0, 0); return; }
  if (ds.tick) { const a = aById(ds.tick); if (a) setClosed(a, !done(a)); return; }
  if (ds.del) { const a = aById(ds.del); if (a) deleteAction(a); return; }
  if (ds.etitle) return startTitleEdit(t);
  if (ds.meeting) { layer.innerHTML = ''; location.hash = 'meeting-' + ds.meeting; return; }
  if (ds.back) { location.hash = 'meetings'; return; }
  if (ds.mtab) { S.mtab = ds.mtab; meetingPage(); return; }
  if (ds.who) { S.who = ds.who; render(); return; }
  if (ds.wk !== undefined) { S.week = ds.wk === '0' ? monday(TODAY()) : addDays(S.week, +ds.wk); render(); return; }
  if (ds.add !== undefined) return editAction(null, ds.add || null);
  if (ds.edit) return editAction(ds.edit);
  if (ds.close) { layer.innerHTML = ''; return; }
  if (ds.savea !== undefined) return submitAction(ds.savea || null);
  if (ds.ladd) { const p = P(ds.ladd); p.lists.push({ name: 'New list', items: [] }); render(); track(saveProject(p)); return; }
  if (ds.ldel) { const [r, l] = ds.ldel.split(':'); const p = P(r); p.lists.splice(+l, 1); render(); track(saveProject(p)); return; }
  if (ds.idel) { const [r, l, i] = ds.idel.split(':'); const p = P(r); p.lists[+l].items.splice(+i, 1); render(); track(saveProject(p)); return; }
  if (ds.pdel) { $('pc-' + ds.pdel).innerHTML = `<span class="confirm">Delete this card? <button class="btn sm" data-pdelok="${ds.pdel}">Delete</button><button class="btn sm" data-pdelno="1">Keep</button></span>`; return; }
  if (ds.pdelok) return deleteProject(P(ds.pdelok));
  if (ds.pdelno) return render();
  if (ds.padd) return addProject();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { if (OPEN_DETAILS.size && !layer.innerHTML) { OPEN_DETAILS.clear(); render(); } layer.innerHTML = ''; document.querySelectorAll('.pdrawer,.pscrim').forEach(el => el.classList.remove('open')); return; }
  const t = e.target;
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !t.closest('input,textarea,select,[contenteditable]')) { e.preventDefault(); undoLast(); return; }
  if (e.key === 'Enter' && t.matches('.mrow')) { location.hash = 'meeting-' + t.dataset.meeting; return; }
  if (e.key === 'Enter' && t.matches('.chip')) { const el = t.querySelector('[data-etitle]'); if (el) startTitleEdit(el); return; }
  if (e.key === 'Enter' && t.dataset.grename) { t.blur(); return; }
  if (e.key === 'Enter' && t.id === 'f-additem') { e.preventDefault(); const v = t.value.trim(); if (v) { $('f-items').insertAdjacentHTML('beforeend', fItem([v, false])); t.value = ''; } return; }
  if (e.key === 'Enter' && t.dataset.cadd) { const v = t.value.trim(); const a = aById(t.dataset.cadd); if (!v || !a) return; setItems(a, itemsOf(a).concat([[v, false]]), `Checklist item added: ${v}`); const box = t.closest('[data-ctx]'); const n = document.querySelector(`[data-chip="${a.id}"][data-ctx="${box ? box.dataset.ctx : 'cal'}"] [data-cadd]`); if (n) n.focus({ preventScroll: true }); return; }
  if (e.key === 'Enter' && t.dataset.iadd !== undefined) {
    const v = t.value.trim(); if (!v) return; const [r, l] = t.dataset.iadd.split(':'); const p = P(r);
    p.lists[+l].items = p.lists[+l].items || []; p.lists[+l].items.push([v, false]); render(); track(saveProject(p));
    const n = document.querySelector(`[data-iadd="${r}:${l}"]`); if (n) n.focus({ preventScroll: true }); return;
  }
  if (e.key === 'Enter' && t.id && t.id.startsWith('f-') && t.tagName === 'INPUT') { const b = document.querySelector('[data-savea]'); if (b) submitAction(b.dataset.savea || null); }
});
document.addEventListener('change', e => {
  const t = e.target, ds = t.dataset;
  if (ds.ctick) { const [id, ix] = ds.ctick.split(':'); const a = aById(id); if (!a) return; const it = itemsOf(a); if (!it[+ix]) return; it[+ix][1] = t.checked; setItems(a, it, `Checklist item ${t.checked ? 'ticked' : 'unticked'}: ${it[+ix][0]}`); return; }
  if (ds.done) { const a = aById(ds.done); if (a) setClosed(a, t.checked); return; }
  if (ds.due) { const a = aById(ds.due); if (a) setDue(a, t.value); return; }
  if (ds.itick) { const [r, l, i] = ds.itick.split(':'); const p = P(r); p.lists[+l].items[+i][1] = t.checked; render(); track(saveProject(p)); return; }
});
document.addEventListener('focusin', e => { if (e.target.dataset && e.target.dataset.pname) e.target.dataset.old = e.target.value; });
document.addEventListener('focusout', e => {
  const t = e.target; if (!t.dataset) return;
  if (t.dataset.pname) { const p = P(t.dataset.pname); if (p) renameProject(p, t.dataset.old || ''); }
  if (t.dataset.grename) { const [r, gi] = t.dataset.grename.split(':'); const p = P(r); if (p) renameGroup(p, +gi, t.value); }
});
document.addEventListener('input', e => {
  const t = e.target, ds = t.dataset;
  if (ds.pname) { P(ds.pname).name = t.value; return; }
  if (ds.pnotes) { const p = P(ds.pnotes); p.notes = t.value; t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; saveProjectSoon(p); return; }
  if (ds.lname) { const [r, l] = ds.lname.split(':'); const p = P(r); p.lists[+l].name = t.value; saveProjectSoon(p); return; }
  if (ds.itext) { const [r, l, i] = ds.itext.split(':'); const p = P(r); p.lists[+l].items[+i][0] = t.value; saveProjectSoon(p); return; }
});
window.addEventListener('hashchange', () => { if (signedIn() && DB.sheetIds.Actions !== undefined) route(); });
$('refresh').addEventListener('click', async () => { setStatus('saving', 'Refreshing…'); try { DB.files = null; await loadAll(); for (const k in mdCache) delete mdCache[k]; render(); } catch (e) { if (e instanceof AuthError) signInScreen('Your session expired. Sign in again.'); else setStatus('error', e.message); } });
$('settings').addEventListener('click', () => setupScreen());
$('undo').addEventListener('click', () => undoLast());
window.addEventListener('unhandledrejection', e => { if (e.reason instanceof AuthError) { e.preventDefault(); signInScreen('Your session expired. Sign in again.'); } });

start();
})();
