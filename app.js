/* Task Manager
 * Static app (GitHub Pages). Signs in with Google once, then reads and writes the
 * Task Manager Google Sheet and the filed transcripts through a small Apps Script
 * backend bound to the Sheet (backend/Code.gs). The backend issues a long-lived
 * session, so there is no hourly re-login. No secrets in this file.
 */
(function () {
'use strict';

/* ---------- config (kept in this browser only) ---------- */
const CFG_KEY = 'tm-config';
function loadCfg() { try { return JSON.parse(localStorage.getItem(CFG_KEY) || '{}'); } catch (_) { return {}; } }
function saveCfg(c) { try { localStorage.setItem(CFG_KEY, JSON.stringify(c)); } catch (_) {} }
const DEFAULTS = Object.assign({ backendUrl: '', clientId: '', me: '' }, window.TM_DEFAULTS || {});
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

/* ---------- sign-in: Google once, then a session from our backend ---------- */
class AuthError extends Error {}
const SESSION_KEY = 'tm-session';
const getSession = () => { try { return localStorage.getItem(SESSION_KEY) || ''; } catch (_) { return ''; } };
const setSession = v => { try { v ? localStorage.setItem(SESSION_KEY, v) : localStorage.removeItem(SESSION_KEY); } catch (_) {} };
const signedIn = () => !!getSession();
function gisReady() {
  return new Promise(res => { const chk = () => (window.google && google.accounts && google.accounts.id) ? res() : setTimeout(chk, 100); chk(); });
}

/* ---------- backend calls ----------
   Reads go straight to the backend. Writes are queued and sent in order, several
   at a time in one request ("multi"), so a burst of changes costs one round trip
   and a change-then-undo can never land in the wrong order. */
const READS = new Set(['load', 'files', 'file', 'config']);
let writeQueue = [], inFlight = false, flushTimer = null, multiOk = true, writeSeq = 0;
const writesPending = () => inFlight || writeQueue.length > 0 || !!flushTimer;
let writeChain = Promise.resolve(); // resolves when everything queued so far is saved
function backend(action, data = {}) {
  if (READS.has(action)) return callBackend(action, data);
  writeSeq++;
  const p = new Promise((resolve, reject) => writeQueue.push({ op: Object.assign({ action }, data), resolve, reject }));
  writeChain = p.catch(() => {});
  if (!inFlight && !flushTimer) flushTimer = setTimeout(flushWrites, 60);
  return p;
}
async function flushWrites() {
  flushTimer = null;
  if (inFlight || !writeQueue.length) return;
  inFlight = true;
  const batch = writeQueue.splice(0, 40);
  try {
    if (multiOk && batch.length > 1) {
      try {
        const { results } = await callBackend('multi', { ops: batch.map(b => b.op) });
        batch.forEach((b, i) => b.resolve(Object.assign({ ok: true }, results[i] || {})));
      } catch (e) {
        if (/Unknown action: multi/.test(e.message)) { multiOk = false; await sendOneByOne(batch); }
        else batch.forEach(b => b.reject(e));
      }
    } else await sendOneByOne(batch);
  } finally {
    inFlight = false;
    if (writeQueue.length) flushTimer = setTimeout(flushWrites, 0);
  }
}
async function sendOneByOne(batch) {
  for (const b of batch) {
    try { b.resolve(await callBackend(b.op.action, b.op)); } catch (e) { b.reject(e); }
  }
}
async function callBackend(action, data) {
  if (!CFG.backendUrl) throw new Error('No backend link set');
  let r;
  try { r = await fetch(CFG.backendUrl, { method: 'POST', body: JSON.stringify(Object.assign({}, data, { action, session: getSession() })) }); }
  catch (_) { throw new Error("Can't reach the backend. Check your connection."); }
  let j; try { j = await r.json(); } catch (_) { throw new Error("The backend link doesn't look right: it should be the web app URL ending in /exec."); }
  if (!j.ok) { if (j.code === 'auth') { setSession(''); throw new AuthError(j.error); } throw new Error(j.error || 'Something went wrong'); }
  return j;
}
const putRow = (range, row) => backend('update', { range, values: [row] });
const appendRows = (tab, rows) => backend('append', { tab, rows });
const batchValues = data => backend('batch', { data });

/* ---------- data ---------- */
const ACTION_COLS = ['id', 'title', 'owner', 'for', 'project', 'raised_in', 'raised', 'due', 'due_note', 'status', 'closed_date', 'close_note', 'deleted', 'group', 'notes', 'checklist', 'inbox', 'order'];
const PROJECT_COLS = ['name', 'color', 'notes', 'lists', 'groups'];
let DB = { actions: [], meetings: [], decisions: [], projects: [], history: [], meta: {}, schedule: [], loaded: false, files: null, allMeetings: [] };
const mdCache = {};

function toObjs(values) {
  if (!values || !values.length) return [];
  const head = values[0].map(h => String(h).trim().toLowerCase());
  return values.slice(1).map((r, i) => { const o = { _row: i + 2 }; head.forEach((h, j) => { o[h] = r[j] == null ? '' : String(r[j]); }); return o; }).filter(o => Object.keys(o).some(k => k !== '_row' && o[k] !== ''));
}
/* Fetch the register. If you change something while the fetch is out, wait for
   your changes to save and fetch again, so the result already includes them. */
async function loadAll(refreshFiles) {
  let tabs;
  for (let tries = 0; ; tries++) {
    if (writesPending()) await writeChain;
    const seq = writeSeq;
    tabs = (await backend('load')).tabs;
    if (seq === writeSeq && !writesPending() || tries >= 3) break;
  }
  const by = {}; Object.keys(tabs).forEach(t => { by[t] = toObjs(tabs[t]); });
  DB.actions = (by.Actions || []).filter(a => String(a.deleted).toUpperCase() !== 'TRUE').map(a => Object.assign(a, { status: a.status === 'Closed' ? 'Closed' : 'Open' }));
  DB.meetings = by.Meetings || [];
  DB.decisions = by.Decisions || [];
  const arr = v => { try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch (_) { return []; } };
  DB.projects = (by.Projects || []).map(p => Object.assign(p, { lists: arr(p.lists), groups: arr(p.groups).map(String) }));
  DB.meta = {}; (by.Meta || []).forEach(r => { DB.meta[r.key] = { value: r.value, row: r._row }; });
  DB.schedule = (by.Schedule || []).filter(r => isDate(r.date) && r.project);
  if (!DB.files || refreshFiles) { try { DB.files = (await backend('files')).files; } catch (e) { console.error(e); DB.files = DB.files || []; toast('Could not list the transcripts in Drive: ' + e.message); } }
  mergeMeetings();
  DB.loaded = true;
  saveCache();
  setStatus('', 'Up to date');
}

/* ---------- local copy: shown instantly on start-up, replaced by the sync ---------- */
const CACHE_KEY = 'tm-cache-v1';
let cacheTimer = null;
function saveCache() {
  clearTimeout(cacheTimer); cacheTimer = null;
  if (!DB.loaded) return;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      url: CFG.backendUrl, at: Date.now(),
      actions: DB.actions.filter(a => !a.pending), meetings: DB.meetings, decisions: DB.decisions,
      projects: DB.projects.filter(p => !p.pending), schedule: DB.schedule.filter(r => r._row), meta: DB.meta, files: DB.files
    }));
  } catch (_) { /* storage full or blocked: the app still works, just without the instant start */ }
}
function saveCacheSoon() { if (!cacheTimer) cacheTimer = setTimeout(saveCache, 1000); }
function loadCache() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (!c || c.url !== CFG.backendUrl || !Array.isArray(c.actions)) return false;
    Object.assign(DB, { actions: c.actions, meetings: c.meetings || [], decisions: c.decisions || [], projects: c.projects || [], schedule: c.schedule || [], meta: c.meta || {}, files: c.files || [] });
    mergeMeetings(); DB.loaded = true;
    return c.at;
  } catch (_) { return false; }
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
const saveAction = a => putRow(`Actions!A${a._row}:R${a._row}`, actionRow(a));
const logHistory = (id, event, evidence, meeting) => appendRows('History', [[TODAY(), id, event, meeting || 'manual', evidence || 'Task Manager']]);
const projectRow = p => [p.name, p.color, p.notes, JSON.stringify(p.lists), JSON.stringify(p.groups || [])];
const saveProject = p => putRow(`Projects!A${p._row}:E${p._row}`, projectRow(p));

async function nextId(key, prefix, width) {
  const { n } = await backend('nextId', { key });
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
/* Inbox: new actions wait here until you file them onto a day or a project.
   An open action with neither a date nor a project also lives here, so nothing gets lost. */
const flagged = v => String(v || '').toUpperCase() === 'TRUE';
const inInbox = a => !done(a) && (flagged(a.inbox) || (!isDate(a.due) && !a.project));
const filed = a => !inInbox(a);
const whoOk = a => S.who === 'all' || (S.who === 'mine' ? isMine(a) : !isMine(a));
const projectNames = () => [...new Set([...DB.projects.map(p => p.name), ...DB.actions.map(a => a.project)].filter(Boolean))].sort();
const people = () => [...new Set([CFG.me, ...DB.actions.flatMap(a => [a.owner, a.for]), ...DB.meetings.flatMap(m => (m.attendees || '').split(';'))].map(s => (s || '').trim()).filter(s => s && s !== 'TBC'))].sort();
const shortName = n => !n ? 'Unassigned' : (meName() && n.trim().toLowerCase() === meName() ? 'You' : n);

/* ---------- shell ---------- */
const NAV = [['meetings', 'Meetings'], ['actions', 'Actions']];
const NAV_MOBILE = [['actions', 'Day'], ['projects', 'Projects'], ['meetings', 'Meetings']];
/* phone: the Projects tab opens the project list; tapping it again closes it */
function setDrawer(open) {
  S.pnavOpen = open;
  document.querySelectorAll('.pdrawer,.pscrim').forEach(el => el.classList.toggle('open', open));
  const t = document.querySelector('.tabs a[href="#projects"]'); if (t) t.setAttribute('aria-expanded', String(open));
}
document.addEventListener('click', e => {
  const a = e.target.closest('.tabs a[href="#projects"]');
  if (!a || !isMobile()) return;
  e.preventDefault(); e.stopPropagation();
  if (S.tab !== 'projects') { S.pnavOpen = true; location.hash = 'projects'; }
  else setDrawer(!S.pnavOpen);
}, true);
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
  saveCacheSoon();
}
MOBILE.addEventListener('change', () => { if (DB.loaded) render(); });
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
    <label>Backend link<input id="s-url" required value="${esc(CFG.backendUrl)}" placeholder="https://script.google.com/macros/s/…/exec" autocomplete="off"></label>
    <label>Google OAuth client ID (optional: the backend supplies it)<input id="s-client" value="${esc(CFG.clientId)}" placeholder="…apps.googleusercontent.com" autocomplete="off"></label>
    <label>Your name, exactly as it appears as an owner<input id="s-me" required value="${esc(CFG.me)}" placeholder="First Last" autocomplete="off"></label>
    ${msg ? `<div class="err">${esc(msg)}</div>` : ''}
    <div class="bar" style="justify-content:flex-end">${CFG.backendUrl ? '<button type="button" class="btn" id="s-cancel">Cancel</button>' : ''}<button class="btn pri">Save</button></div>
  </form></div>`;
  $('setupForm').addEventListener('submit', e => {
    e.preventDefault();
    const next = { backendUrl: $('s-url').value.trim(), clientId: $('s-client').value.trim(), me: $('s-me').value.trim() };
    const changed = next.backendUrl !== CFG.backendUrl || next.clientId !== CFG.clientId;
    CFG = next; saveCfg(CFG);
    if (changed) { setSession(''); location.reload(); } else start();
  });
  const c = $('s-cancel'); if (c) c.addEventListener('click', () => start());
}
let gisInit = false;
async function signInScreen(msg) {
  $('tabs').innerHTML = '';
  view.innerHTML = `<div class="center"><div class="card-box">
    <h1>Task Manager</h1>
    <p>Sign in with the Google account that owns the Task Manager Sheet. You'll stay signed in on this device.</p>
    ${msg ? `<div class="err">${esc(msg)}</div>` : ''}
    <div id="gbtn" style="min-height:44px"></div>
    <div class="bar"><button class="btn" data-setup="1">Settings</button></div>
  </div></div>`;
  if (!CFG.clientId) {
    try { CFG.clientId = (await callBackend('config')).clientId || ''; }
    catch (e) { return setupScreen('Could not reach the backend: ' + e.message); }
    if (!CFG.clientId) return setupScreen('The backend has no GOOGLE_CLIENT_ID in its Script properties.');
  }
  await gisReady();
  if (!gisInit) {
    google.accounts.id.initialize({
      client_id: CFG.clientId, auto_select: true, cancel_on_tap_outside: false,
      callback: async r => {
        try { const j = await callBackend('signin', { idToken: r.credential }); setSession(j.session); boot(); }
        catch (e) { signInScreen(e.message); }
      }
    });
    gisInit = true;
  }
  const el = $('gbtn'); if (el) google.accounts.id.renderButton(el, { theme: 'filled_blue', size: 'large', text: 'signin_with', shape: 'pill' });
}
async function boot() {
  const cachedAt = DB.loaded ? false : loadCache();
  if (cachedAt) { route(); syncing(true); }
  else view.innerHTML = '<div class="loading">Loading the register…</div>';
  try {
    await loadAll(!!cachedAt);
    syncing(false);
    if (cachedAt) renderWhenIdle(); else route();
  } catch (e) {
    syncing(false);
    if (e instanceof AuthError) return signInScreen();
    if (cachedAt) { setStatus('error', 'Offline: showing your last copy'); toast("Couldn't sync: " + e.message + ". You're seeing your last saved copy."); return; }
    setupScreen('Could not load the register: ' + e.message);
  }
}
function syncing(on) { document.body.classList.toggle('syncing', on); if (on) setStatus('saving', 'Syncing…'); }
/* don't redraw under your fingers: wait until you've finished typing or dragging */
const busyEditing = () => { const el = document.activeElement; return !!(sorting || layer.innerHTML || (el && el !== document.body && el.matches('input:not([type=checkbox]):not([type=date]),textarea,select'))); };
let renderLater = false;
function renderWhenIdle() { if (busyEditing()) { renderLater = true; return; } renderLater = false; render(); }
document.addEventListener('focusout', () => setTimeout(() => { if (renderLater && !busyEditing()) { renderLater = false; render(); } }, 50));
document.addEventListener('click', () => setTimeout(() => { if (renderLater && !busyEditing()) { renderLater = false; render(); } }, 50));
async function start() {
  if (!CFG.backendUrl || !CFG.me) return setupScreen();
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
    if (!mdCache[m.file_id]) mdCache[m.file_id] = (await backend('file', { id: m.file_id })).text;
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
/* order within a day: the 'order' column, then ID */
const byOrder = (x, y) => (parseFloat(x.order) || 1e9) - (parseFloat(y.order) || 1e9) || x.id.localeCompare(y.id);
/* completed actions sink to the bottom of their day, keeping their own order */
const dayList = (list, d) => list.filter(a => a.due === d).sort((x, y) => (done(x) - done(y)) || byOrder(x, y));
const grip = a => a.pending ? '' : `<span class="grip" data-grip="${esc(a.id)}" title="Drag to reorder" aria-label="Drag to reorder">⠿</span>`;
function chip(a, mode) {
  const cal = mode === 'cal';
  return `<div class="chip ${isMine(a) ? 'mine' : 'other'} ${done(a) ? 'done' : ''} ${late(a) ? 'late' : ''} ${a.pending ? 'pending' : ''}" draggable="${a.pending ? 'false' : 'true'}" data-drag="${esc(a.id)}" data-chip="${esc(a.id)}" data-ctx="${esc(mode || 'cal')}" tabindex="0">
    ${mode === 'cal' && !late(a) ? grip(a) : ''}<button class="tick" data-tick="${esc(a.id)}" aria-label="${done(a) ? 'Reopen' : 'Mark complete'}" title="${done(a) ? 'Reopen' : 'Mark complete'}">✓</button>
    <div class="cbody"><span class="ct" data-etitle="${esc(a.id)}" title="Click to edit">${esc(a.title)}</span><small>${esc(shortName(a.owner))}${mode === 'proj' || mode === 'blk' ? (isDate(a.due) ? ' · ' + (late(a) ? 'was due ' : 'due ') + fmt(a.due) : '') : (a.project ? ' · ' + esc(a.project) : '')}${mode === 'tray' && isDate(a.due) ? ' · due ' + fmt(a.due) : ''} ${detailsToggle(a, mode || 'cal')}</small>${detailsPanel(a, mode || 'cal')}</div>
    <span class="cact"><button class="cbtn" data-edit="${esc(a.id)}" aria-label="Edit details of ${esc(a.id)}" title="Owner, date, project">✎</button><button class="cbtn del" data-del="${esc(a.id)}" aria-label="Delete ${esc(a.id)}" title="Delete">✕</button></span></div>`;
}
function actionsPage() {
  const who = `<div class="seg"><button data-who="all" class="${S.who === 'all' ? 'on' : ''}">Everyone</button><button data-who="mine" class="${S.who === 'mine' ? 'on' : ''}">Mine</button><button data-who="others" class="${S.who === 'others' ? 'on' : ''}">Others</button></div>`;
  const vis = DB.actions.filter(whoOk);
  const inbox = vis.filter(inInbox);
  const open = DB.actions.filter(a => !done(a)).length;
  return `<div class="head"><div><h1>Actions</h1><p>${open} open. Tick to complete, click the text to edit it, ✕ to delete.</p></div><div class="bar">${who}<button class="btn pri" data-add="">Add action</button></div></div>
  ${weekView()}
  <section class="panel tray" data-zone="inbox">
    <header><h2>Inbox</h2><span class="id">${inbox.length ? inbox.length + ' · drag onto a day or a project, or open a card to file it' : ''}</span></header>
    ${inbox.length ? `<div class="traybody">${inbox.map(a => chip(a, 'tray')).join('')}</div>` : '<div class="clear">Inbox is empty. New actions from meetings land here.</div>'}
  </section>
  ${planningSection()}`;
}
function weekView() {
  const n = S.weekends ? 7 : 5;
  const days = [...Array(n)].map((_, i) => addDays(S.week, i));
  const vis = DB.actions.filter(whoOk).filter(filed);
  const range = `${fmt(S.week)} – ${D(addDays(S.week, n - 1)).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })}`;
  const overdue = S.week === monday(TODAY()) ? vis.filter(a => late(a) && a.due < S.week) : [];
  return `<div class="bar" style="justify-content:space-between">
    <div class="weeknav"><button class="btn sm" data-wk="-7" aria-label="Previous week">←</button><b>${range}</b><button class="btn sm" data-wk="7" aria-label="Next week">→</button><button class="btn sm" data-wk="0">This week</button></div>
    <div class="legend"><span><i style="background:var(--mine)"></i>Mine</span><span><i style="background:var(--other)"></i>Others</span><label class="toggle"><input type="checkbox" id="weekends" ${S.weekends ? 'checked' : ''}> Show Saturday and Sunday</label></div></div>
  <div class="weekscroll"><div class="week">
    ${overdue.length ? `<div class="day over"><header><span>Overdue</span><b>${overdue.length}</b></header><div class="slots">${overdue.map(a => chip(a, 'cal')).join('')}</div></div>` : ''}
    ${days.map((d, i) => `<div class="day ${i > 4 ? 'wkend' : ''} ${d === TODAY() ? 'today' : ''}" data-day="${d}"><header><span>${D(d).toLocaleDateString('en-AU', { weekday: 'short' })}</span><b>${D(d).getDate()}</b></header><div class="slots">${projectBlocks(d)}<div class="sortlist" data-sortday="${d}">${dayList(vis, d).map(a => chip(a, 'cal')).join('')}</div></div></div>`).join('')}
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
    ${dueShortcuts(a)}
    ${inInbox(a) && (a.project || isDate(a.due)) ? `<div class="dues"><button class="btn sm pri" data-file="${esc(a.id)}">File it</button><span class="id">Moves it out of the Inbox${a.project ? ' onto ' + esc(a.project) : ''}${isDate(a.due) ? (a.project ? ' and ' : ' onto ') + fmt(a.due) : ''}</span></div>` : ''}</div>`;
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
function remember(a, label) { pushUndo(label, { a, before: Object.assign({}, a) }); }
function pushUndo(label, entry) {
  undoStack.push(Object.assign({ label }, entry));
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
  updateUndo();
  if (u.run) { u.run(); toast('Undone: ' + u.label); return; }
  const a = DB.actions.find(x => x.id === u.a.id) || u.a; // a sync may have replaced the object
  ACTION_COLS.forEach(k => { a[k] = u.before[k] ?? ''; }); if (u.before._row) a._row = u.before._row;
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
  if (due) a.inbox = '';
  render(); toast(due ? `Due ${fmt(due)}: ${short(a.title)}` : `Date cleared: ${short(a.title)}`, undoLast);
  track(Promise.all([saveAction(a), logHistory(a.id, `Due: ${was || 'none'} → ${due || 'none'}`)]));
}
function fileAction(a) {
  remember(a, `file “${short(a.title)}”`);
  a.inbox = ''; render(); toast(`Filed: ${short(a.title)}`, undoLast);
  track(Promise.all([saveAction(a), logHistory(a.id, 'Filed out of the Inbox')]));
}
function toInbox(a) {
  if (flagged(a.inbox)) return;
  remember(a, `move “${short(a.title)}” to the Inbox`);
  a.inbox = 'TRUE'; a.due = ''; render(); toast(`Back in the Inbox: ${short(a.title)}`, undoLast);
  track(Promise.all([saveAction(a), logHistory(a.id, 'Moved back to the Inbox')]));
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
      <label class="chkl"><span>Inbox</span><span><input type="checkbox" id="f-inbox" ${!isNew && inInbox(a) ? 'checked' : ''}> Keep in the Inbox</span></label>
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
  const keepInbox = $('f-inbox') ? $('f-inbox').checked : false;
  layer.innerHTML = '';
  if (id) {
    const a = aById(id); const changes = [];
    ['title', 'owner', 'for', 'due', 'project', 'group', 'raised_in', 'status'].forEach(k => { if ((a[k] || '') !== (v[k] || '')) changes.push(`${k === 'raised_in' ? 'Meeting' : k[0].toUpperCase() + k.slice(1)}: ${a[k] || 'none'} → ${v[k] || 'none'}`); });
    if ((a.notes || '') !== v.notes || (a.checklist || '') !== v.checklist) changes.push('Details updated');
    if (v.status === 'Closed' && a.status !== 'Closed') { v.closed_date = TODAY(); v.close_note = 'Closed in Task Manager'; }
    if (v.status === 'Open') { v.closed_date = ''; v.close_note = ''; }
    const filedNow = (v.project && v.project !== a.project) || (v.due && v.due !== a.due);
    v.inbox = keepInbox && !filedNow ? 'TRUE' : '';
    if (inInbox(a) !== (v.inbox === 'TRUE' || (!isDate(v.due) && !v.project))) changes.push(v.inbox ? 'Moved to the Inbox' : 'Filed out of the Inbox');
    if (changes.length || closeEl) remember(a, `edit to “${short(a.title)}”`);
    Object.assign(a, v);
    if (closeVal !== null && v.status === 'Closed') a.close_note = closeVal || a.close_note;
    render(); toast('Saved', changes.length ? undoLast : null);
    if (changes.length || closeEl) track(Promise.all([saveAction(a), ...(changes.length ? [logHistory(a.id, changes.join('; '))] : [])]));
    return;
  }
  v.inbox = keepInbox || (!v.project && !v.due) ? 'TRUE' : '';
  const a = Object.assign({ id: 'new-' + Date.now(), _row: null, pending: true, raised: TODAY(), due_note: '', deleted: '', closed_date: v.status === 'Closed' ? TODAY() : '', close_note: v.status === 'Closed' ? 'Closed in Task Manager' : '' }, v);
  DB.actions.push(a); render(); toast('Adding…');
  const fallback = async () => {
    const nid = await nextId('next_action', 'A-', 4); a.id = nid;
    const j = await appendRows('Actions', [actionRow(a)]);
    await logHistory(nid, 'Raised (added in Task Manager)', '', v.raised_in || 'manual');
    return { id: nid, row: j.row };
  };
  track(backend('addAction', { row: actionRow(Object.assign({}, a, { id: '' })), date: TODAY(), meeting: v.raised_in })
    .catch(e => { if (/Unknown action: addAction/.test(e.message)) return fallback(); throw e; })
    .then(j => { a.id = j.id; a._row = j.row; a.pending = false; render(); toast(`${a.id} added`); })
    .catch(e => { DB.actions.splice(DB.actions.indexOf(a), 1); render(); throw e; }));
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
    const acts = DB.actions.filter(a => a.project === p.name && !done(a) && filed(a));
    const k = p._row;
    const days = DB.schedule.filter(r => r.project === p.name && r.date >= TODAY()).map(r => r.date).sort();
    return `<article class="pcard ${p.pending ? 'pending' : ''}" style="--pc:${esc(/^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#0D6770')}">
      <header><span class="pgrip" draggable="true" data-pdrag="${esc(p.name)}" title="Drag onto a day to plan this project for that day" aria-label="Drag ${esc(p.name)} onto a day">⠿</span><input value="${esc(p.name)}" data-pname="${k}" aria-label="Project name"></header>
      <div class="pplan"><span class="id">${days.length ? 'On the calendar: ' + days.slice(0, 4).map(fmt).join(', ') + (days.length > 4 ? ' …' : '') : 'Not on the calendar'}</span><label class="pplan-add" title="Put this project on a day">+ Day<input type="date" data-psched="${k}" aria-label="Put ${esc(p.name)} on a day"></label></div>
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
  a.project = project; a.group = group; a.inbox = '';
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

/* ---------- projects on the calendar ----------
   A project can be placed on any number of days (Schedule tab: date · project).
   Its block shows the project's open actions that have no date of their own. */
const OPEN_BLOCKS = new Set();
const projByName = n => DB.projects.find(p => p.name === n);
function blockActs(p) { return DB.actions.filter(a => a.project === p.name && !done(a) && filed(a) && !isDate(a.due) && whoOk(a)); }
function projectBlocks(d, ctx = 'cal') {
  return DB.schedule.filter(r => r.date === d && projByName(r.project)).map(r => {
    const p = projByName(r.project), acts = blockActs(p), key = ctx + '|' + d + '|' + p.name, open = OPEN_BLOCKS.has(key);
    return `<div class="pblock ${open ? 'open' : ''}" style="--pc:${esc(/^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#0D6770')}">
      <div class="pbh" data-pblock="${esc(key)}" role="button" tabindex="0" aria-expanded="${open}"><i></i><b>${esc(p.name)}</b><span class="acount">${acts.length}</span><button class="cbtn del" data-sdel="${r._row}" aria-label="Take ${esc(p.name)} off this day" title="Take off this day">✕</button></div>
      ${open ? `<div class="pbl">${acts.map(a => ctx === 'm' ? mRow(a, false, 'blk') : chip(a, 'blk')).join('') || '<div class="gempty">No undated open actions</div>'}</div>` : ''}</div>`;
  }).join('');
}
async function addSchedule(date, project, quiet) {
  if (!isDate(date) || !projByName(project)) return;
  if (DB.schedule.some(r => r.date === date && r.project === project)) { if (!quiet) toast(`${project} is already on ${fmt(date)}`); return; }
  const row = { date, project, _row: null };
  DB.schedule.push(row); render();
  if (!quiet) { pushUndo(`put ${project} on ${fmt(date)}`, { run: () => removeSchedule(row, true) }); toast(`${project} on ${fmt(date)}`, undoLast); }
  track(appendRows('Schedule', [[date, project]]).then(j => { row._row = j.row; }));
}
async function removeSchedule(row, quiet) {
  if (!DB.schedule.includes(row)) row = DB.schedule.find(r => r.date === row.date && r.project === row.project) || row; // after a sync
  const i = DB.schedule.indexOf(row); if (i < 0) return;
  DB.schedule.splice(i, 1); render();
  if (!quiet) { pushUndo(`take ${row.project} off ${fmt(row.date)}`, { run: () => addSchedule(row.date, row.project, true) }); toast(`${row.project} taken off ${fmt(row.date)}`, undoLast); }
  const go = async () => { if (!row._row) return; await backend('deleteRow', { tab: 'Schedule', row: row._row }); DB.schedule.forEach(r => { if (r._row > row._row) r._row--; }); };
  track(writeChain.then(go, go));
}

/* ---------- mobile: one day at a time, swipe to move ---------- */
const skipWeekend = (d, step) => { if (S.weekends) return d; let x = d; while ([0, 6].includes(D(x).getDay())) x = addDays(x, step); return x; };
function dayLabel(d) {
  const diff = Math.round((D(d) - D(TODAY())) / 86400000);
  return diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : diff === -1 ? 'Yesterday' : D(d).toLocaleDateString('en-AU', { weekday: 'long' });
}
function mRow(a, setDay, ctxIn, sortable) {
  const ctx = ctxIn || (setDay ? 'mtray' : 'm');
  return `<div data-chip="${esc(a.id)}" data-ctx="${ctx}" class="${a.pending ? 'pending ' : ''}mact ${isMine(a) ? 'mine' : 'other'} ${done(a) ? 'done' : ''} ${late(a) ? 'late' : ''}">
    ${sortable ? grip(a) : ''}<button class="tick" data-tick="${esc(a.id)}" aria-label="${done(a) ? 'Reopen' : 'Mark complete'}">✓</button>
    <div class="cbody"><span class="ct" data-etitle="${esc(a.id)}">${esc(a.title)}</span><small>${esc(shortName(a.owner))}${a.project ? ' · ' + esc(a.project) : ''}${late(a) ? ' · was due ' + fmt(a.due) : ''} ${detailsToggle(a, ctx)}</small>${detailsPanel(a, ctx)}
      ${setDay ? `<span class="mbtns"><button class="btn sm" data-setday="${esc(a.id)}">Due ${esc(dayLabel(S.day).toLowerCase() === 'today' ? 'today' : fmt(S.day))}</button></span>` : ''}</div>
    <span class="mside"><button class="cbtn" data-edit="${esc(a.id)}" aria-label="Edit details">✎</button><button class="cbtn del" data-del="${esc(a.id)}" aria-label="Delete">✕</button></span></div>`;
}
function mobileDay() {
  S.day = skipWeekend(S.day, 1);
  const all = DB.actions.filter(whoOk), vis = all.filter(filed);
  const due = dayList(vis, S.day);
  const overdue = S.day === TODAY() ? vis.filter(a => late(a)) : [];
  const nodate = all.filter(inInbox);
  const blocks = projectBlocks(S.day, 'm');
  const who = `<div class="seg sm"><button data-who="all" class="${S.who === 'all' ? 'on' : ''}">All</button><button data-who="mine" class="${S.who === 'mine' ? 'on' : ''}">Mine</button><button data-who="others" class="${S.who === 'others' ? 'on' : ''}">Others</button></div>`;
  return `<div class="dayhead" id="dayhead">
      <button class="dnav" data-dd="-1" aria-label="Previous day">‹</button>
      <div class="dtitle"><b>${esc(dayLabel(S.day))}</b><span>${esc(D(S.day).toLocaleDateString('en-AU', { day: 'numeric', month: 'long' }))}</span></div>
      <button class="dnav" data-dd="1" aria-label="Next day">›</button></div>
    <div class="bar" style="justify-content:space-between">${who}${S.day !== TODAY() ? '<button class="btn sm" data-dd="0">Back to today</button>' : ''}</div>
    <div class="mlistwrap" id="swipe">
      ${overdue.length ? `<div class="msec over"><h3>Overdue <span class="acount">${overdue.length}</span></h3>${overdue.map(a => mRow(a)).join('')}</div>` : ''}
      ${blocks ? `<div class="msec"><h3>Projects</h3>${blocks}</div>` : ''}
      <div class="msec"><h3>${S.day === TODAY() ? 'Due today' : 'Due'} <span class="acount">${due.length}</span></h3>${due.length ? `<div class="sortlist" data-sortday="${S.day}">${due.map(a => mRow(a, false, null, true)).join('')}</div>` : '<div class="empty">Nothing due. Swipe for other days.</div>'}</div>
      <details class="msec nodate" ${S.nodateOpen ? 'open' : ''} id="nodate"><summary><h3>Inbox <span class="acount">${nodate.length}</span></h3></summary>${nodate.map(a => mRow(a, true)).join('') || '<div class="empty">Inbox is empty.</div>'}</details>
    </div>
    <button class="fab" data-add="" aria-label="Add action">+</button>`;
}
function mobileProjects() {
  const ps = DB.projects;
  if (!ps.find(p => String(p._row) === String(S.proj))) S.proj = ps.length ? ps[0]._row : null;
  const sel = P(S.proj);
  const col = p => esc(/^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#0D6770');
  return `    <div class="ppane">${sel ? projectCard(sel) : '<div class="empty">No projects yet. Open Projects and tap + New.</div>'}</div>
    <div class="pscrim ${S.pnavOpen ? 'open' : ''}" data-pnavclose="1"></div>
    <nav class="pdrawer pnav ${S.pnavOpen ? 'open' : ''}" id="pdrawer" aria-label="Projects">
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
  const sch = DB.schedule.filter(r => r.project === oldName && r._row); sch.forEach(r => { r.project = newName; });
  track(Promise.all([saveProject(p), hit.length ? batchValues(hit.map(a => ({ range: `Actions!E${a._row}`, values: [[newName]] }))) : null, sch.length ? batchValues(sch.map(r => ({ range: `Schedule!B${r._row}`, values: [[newName]] }))) : null]));
  if (hit.length) toast(`Renamed on ${hit.length} action${hit.length > 1 ? 's' : ''} too`);
}
let addingProject = false;
function addProject() {
  if (addingProject) return;
  addingProject = true;
  const p = { name: 'New project', color: COLORS[DB.projects.length % COLORS.length], notes: '', lists: [{ name: 'To do', items: [] }], groups: [], _row: 'new' + Date.now(), pending: true };
  DB.projects.push(p); render();
  track(appendRows('Projects', [projectRow(p)])
    .then(j => {
      const tmp = p._row; p._row = j.row; p.pending = false; addingProject = false; render();
      const el = document.querySelector(`[data-pname="${p._row}"]`); if (el) { el.focus({ preventScroll: true }); el.select(); }
      if (S.proj === tmp) S.proj = p._row;
    })
    .catch(e => { addingProject = false; DB.projects.splice(DB.projects.indexOf(p), 1); render(); throw e; }));
}
function deleteProject(p) {
  if (p.pending) return;
  const row = p._row;
  DB.projects.splice(DB.projects.indexOf(p), 1);
  DB.projects.forEach(x => { if (typeof x._row === 'number' || /^\d+$/.test(x._row)) { if (+x._row > +row) x._row = +x._row - 1; } });
  render(); toast('Card deleted');
  track(backend('deleteRow', { tab: 'Projects', row }));
}

/* ---------- reorder a day's actions with the ⠿ handle ---------- */
let sorting = null;
document.addEventListener('pointerdown', e => {
  const g = e.target.closest('[data-grip]'); if (!g) return;
  const item = g.closest('[data-chip]'), list = item && item.closest('[data-sortday]'); if (!list) return;
  e.preventDefault(); e.stopPropagation();
  try { g.setPointerCapture(e.pointerId); } catch (_) {}
  const before = [...list.querySelectorAll(':scope > [data-chip]')].map(x => x.dataset.chip);
  sorting = { g, item, list, before, id: e.pointerId };
  item.classList.add('sorting'); document.body.classList.add('is-sorting');
}, true);
document.addEventListener('pointermove', e => {
  if (!sorting || e.pointerId !== sorting.id) return;
  e.preventDefault();
  const { item, list } = sorting;
  const sibs = [...list.querySelectorAll(':scope > [data-chip]')].filter(x => x !== item);
  const next = sibs.find(x => { const r = x.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
  if (next) { if (item.nextElementSibling !== next) list.insertBefore(item, next); }
  else if (list.lastElementChild !== item) list.appendChild(item);
}, true);
function endSort(e) {
  if (!sorting || (e && e.pointerId !== sorting.id)) return;
  const { item, list, before } = sorting; sorting = null;
  item.classList.remove('sorting'); document.body.classList.remove('is-sorting');
  const after = [...list.querySelectorAll(':scope > [data-chip]')].map(x => x.dataset.chip);
  if (after.join() === before.join()) return;
  const acts = after.map(aById).filter(Boolean);
  const was = acts.map(a => [a, a.order || '']);
  acts.forEach((a, i) => { a.order = String((i + 1) * 10); });
  const changed = acts.filter((a, i) => String(was[i][1]) !== a.order && a._row);
  pushUndo('reorder', { run: () => { was.forEach(([a, o]) => { a.order = o; }); render(); track(batchValues(was.filter(([a]) => a._row).map(([a, o]) => ({ range: `Actions!R${a._row}`, values: [[o]] })))); } });
  render(); toast('Order saved', undoLast);
  if (changed.length) track(batchValues(changed.map(a => ({ range: `Actions!R${a._row}`, values: [[a.order]] }))));
}
document.addEventListener('pointerup', endSort, true);
document.addEventListener('pointercancel', endSort, true);
document.addEventListener('dragstart', e => { if (sorting || e.target.closest && e.target.closest('[data-grip]')) e.preventDefault(); }, true);

/* ---------- events ---------- */
function bindAfter() {
  const mq = $('mq'); if (mq) mq.addEventListener('input', e => { S.mq = e.target.value; const p = e.target.selectionStart; render(); const n = $('mq'); n.focus(); n.setSelectionRange(p, p); });
  const wk = $('weekends'); if (wk) wk.addEventListener('change', e => { S.weekends = e.target.checked; try { localStorage.setItem('tm-weekends', S.weekends ? '1' : '0'); } catch (_) {} render(); });
  const nd = $('nodate'); if (nd) nd.addEventListener('toggle', () => { S.nodateOpen = nd.open; });
  const sw = $('swipe');
  if (sw) {
    let x0 = null, y0 = null;
    sw.addEventListener('touchstart', e => { if (e.target.closest('textarea,input,[data-grip]')) return; x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
    sw.addEventListener('touchend', e => {
      if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) { const n = dx < 0 ? 1 : -1; S.day = skipWeekend(addDays(S.day, n), n); render(); const h = $('dayhead'); if (h) h.classList.add(n > 0 ? 'in-right' : 'in-left'); }
    }, { passive: true });
  }
  document.querySelectorAll('[data-drag]').forEach(c => c.addEventListener('dragstart', e => { e.stopPropagation(); e.dataTransfer.setData('text/plain', c.dataset.drag); }));
  document.querySelectorAll('[data-pdrag]').forEach(c => c.addEventListener('dragstart', e => { e.dataTransfer.setData('text/x-project', c.dataset.pdrag); e.dataTransfer.setData('text/plain', ''); }));
  document.querySelectorAll('[data-gdrop]').forEach(z => {
    z.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); z.classList.add('drop'); });
    z.addEventListener('dragleave', () => z.classList.remove('drop'));
    z.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); z.classList.remove('drop'); const a = aById(e.dataTransfer.getData('text/plain')); const p = P(z.dataset.gdrop); if (a && p) setGroup(a, p.name, z.dataset.gname || ''); });
  });
  document.querySelectorAll('[data-day],[data-zone]').forEach(z => {
    z.addEventListener('dragover', e => { e.preventDefault(); z.classList.add('drop'); });
    z.addEventListener('dragleave', () => z.classList.remove('drop'));
    z.addEventListener('drop', e => {
      e.preventDefault(); z.classList.remove('drop');
      const proj = e.dataTransfer.getData('text/x-project');
      if (proj) { if (z.dataset.day) addSchedule(z.dataset.day, proj); return; }
      const a = aById(e.dataTransfer.getData('text/plain')); if (!a) return;
      if (z.dataset.zone === 'inbox') toInbox(a); else setDue(a, z.dataset.day);
    });
  });
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-sdel],[data-pblock],[data-file],[data-qdue],[data-firem],[data-padda],[data-gadd],[data-gdel],[data-pnav],[data-pnavclose],[data-dd],[data-setday],[data-psel],[data-tick],[data-del],[data-etitle],[data-meeting],[data-back],[data-mtab],[data-who],[data-wk],[data-add],[data-edit],[data-close],[data-savea],[data-ladd],[data-ldel],[data-idel],[data-pdel],[data-pdelok],[data-pdelno],[data-padd],[data-setup]');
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
  if (ds.sdel) { const r = DB.schedule.find(x => String(x._row) === ds.sdel); if (r) removeSchedule(r); return; }
  if (ds.pblock) { OPEN_BLOCKS.has(ds.pblock) ? OPEN_BLOCKS.delete(ds.pblock) : OPEN_BLOCKS.add(ds.pblock); render(); return; }
  if (ds.file) { const a = aById(ds.file); if (a) fileAction(a); return; }
  if (ds.qdue) { const a = aById(ds.qdue); if (a) setDue(a, ds.qd || ''); return; }
  if (ds.firem) { t.closest('.fi').remove(); return; }
  if (ds.padda) { const p = P(ds.padda); if (p) editAction(null, null, { project: p.name, group: ds.pgroup || '' }); return; }
  if (ds.gadd) { const p = P(ds.gadd); if (p) addGroup(p); return; }
  if (ds.gdel) { const [r, gi] = ds.gdel.split(':'); const p = P(r); if (p) deleteGroup(p, +gi); return; }
  if (ds.pnav || ds.pnavclose) { setDrawer(!!ds.pnav); return; }
  if (ds.psel) { S.proj = ds.psel; S.pnavOpen = false; render(); window.scrollTo(0, 0); return; }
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
  if (e.key === 'Escape') { if (OPEN_DETAILS.size && !layer.innerHTML) { OPEN_DETAILS.clear(); render(); } layer.innerHTML = ''; if (S.pnavOpen) setDrawer(false); return; }
  const t = e.target;
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !t.closest('input,textarea,select,[contenteditable]')) { e.preventDefault(); undoLast(); return; }
  if (e.key === 'Enter' && t.matches('.mrow')) { location.hash = 'meeting-' + t.dataset.meeting; return; }
  if (e.key === 'Enter' && t.dataset.pblock) { t.click(); return; }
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
  if (ds.psched) { const p = P(ds.psched); if (p && t.value) addSchedule(t.value, p.name); t.value = ''; return; }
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
window.addEventListener('hashchange', () => { if (signedIn() && DB.loaded) route(); });
$('refresh').addEventListener('click', async () => { syncing(true); try { await loadAll(true); for (const k in mdCache) delete mdCache[k]; syncing(false); renderWhenIdle(); } catch (e) { syncing(false); if (e instanceof AuthError) signInScreen('Your session expired. Sign in again.'); else setStatus('error', e.message); } });
$('settings').addEventListener('click', () => setupScreen());
$('undo').addEventListener('click', () => undoLast());
window.addEventListener('unhandledrejection', e => { if (e.reason instanceof AuthError) { e.preventDefault(); signInScreen('Your session expired. Sign in again.'); } });

/* ---------- install as an app (Android Chrome, desktop Chrome/Edge) ---------- */
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js').catch(() => {});
let installPrompt = null;
window.addEventListener('pagehide', saveCache);
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e; $('install').hidden = false; });
window.addEventListener('appinstalled', () => { installPrompt = null; $('install').hidden = true; toast('Installed'); });
$('install').addEventListener('click', async () => { if (!installPrompt) return; installPrompt.prompt(); await installPrompt.userChoice.catch(() => {}); installPrompt = null; $('install').hidden = true; });

start();
})();
