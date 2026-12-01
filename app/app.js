// שירונוש – web version for iPhone (and any browser).
// Same Firebase project, same library, same security rules as the Android app.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, onSnapshot, query, where,
  setDoc, deleteDoc, updateDoc, increment, serverTimestamp, arrayUnion, deleteField,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import { firebaseConfig } from './config.js';
import * as L from './logic.js';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

// ------------------------------------------------------------------ state
const S = {
  user: null, loading: true,
  songs: {}, machzorim: {}, events: {}, plays: {}, likes: new Set(), playlists: [], recent: { machzorim: {}, events: {} },
  nowOpen: false, queueOpen: false, menu: null, toast: null,
  sort: localStorage.getItem('sort') || 'name', searchText: '',
};
let index = null;          // search index, rebuilt when the library changes
const subs = [];           // Firestore listeners of the signed-in user
const $app = document.getElementById('app');
const audio = document.getElementById('audio');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const songsList = () => Object.values(S.songs);
const machzorName = (id) => S.machzorim[id]?.name || 'ללא מחזור';
const eventName = (id) => S.events[id]?.name || '';
const sub = (s) => L.subtitle(s, eventName(s.eventId), machzorName(s.machzorId));

function yearOf(s) {
  const y = L.hebrewYear(s.year);
  if (y) return y;
  const m = eventName(s.eventId).match(/[א-ת]{1,4}["״][א-ת]/);
  if (!m) return null;
  const v = { 'ת': 400, 'ש': 300, 'ר': 200, 'ק': 100, 'צ': 90, 'ץ': 90, 'פ': 80, 'ף': 80, 'ע': 70, 'ס': 60, 'נ': 50, 'ן': 50, 'מ': 40, 'ם': 40, 'ל': 30, 'כ': 20, 'ך': 20, 'י': 10, 'ט': 9, 'ח': 8, 'ז': 7, 'ו': 6, 'ה': 5, 'ד': 4, 'ג': 3, 'ב': 2, 'א': 1 };
  const sum = [...m[0]].reduce((a, c) => a + (v[c] || 0), 0);
  return sum < 1000 ? 5000 + sum : sum;
}
function sortSongs(list) {
  const byName = (a, b) => L.compareNames(a.name, b.name);
  if (S.sort === 'name') return [...list].sort(byName);
  const dir = S.sort === 'old' ? 1 : -1;
  return [...list].sort((a, b) => {
    const ya = yearOf(a), yb = yearOf(b);
    if (ya == null && yb == null) return byName(a, b);
    if (ya == null) return 1; if (yb == null) return -1;
    return (ya - yb) * dir || byName(a, b);
  });
}

function toast(msg) {
  S.toast = msg; renderOverlays();
  clearTimeout(toast.t); toast.t = setTimeout(() => { S.toast = null; renderOverlays(); }, 2600);
}

// ------------------------------------------------------------------ covers
function coverHtml(c, size, radius = 8) {
  const [a, b] = L.coverColors(c.seed);
  const img = c.image ? `<img src="${esc(L.driveUrl(c.image))}" alt="" loading="lazy" onerror="this.remove()">` : '';
  return `<div class="cover" style="width:${size}px;height:${size}px;border-radius:${radius}px;background:linear-gradient(135deg,${a},${b});font-size:${Math.round(size * 0.38)}px">${esc(L.initials(c.title))}${img}</div>`;
}
const songCover = (s, size, r) => coverHtml(L.coverOf(s, S.machzorim), size, r);
const catCover = (m, size, r) => coverHtml({ title: m.name, seed: m.seed ?? m.id, image: m.imageFileId || '' }, size, r);

/** Generated cover as a picture (for the lock screen). */
const artCache = {};
function coverDataUrl(c) {
  const key = c.seed + c.title;
  if (artCache[key]) return artCache[key];
  const cv = document.createElement('canvas'); cv.width = cv.height = 512;
  const g = cv.getContext('2d'); const [a, b] = L.coverColors(c.seed);
  const grad = g.createLinearGradient(0, 0, 512, 512); grad.addColorStop(0, a); grad.addColorStop(1, b);
  g.fillStyle = grad; g.fillRect(0, 0, 512, 512);
  g.fillStyle = 'rgba(255,255,255,.13)'; g.beginPath(); g.arc(435, 77, 195, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#fff'; g.font = '900 190px -apple-system, Arial'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(L.initials(c.title), 256, 270);
  return (artCache[key] = cv.toDataURL('image/png'));
}

// ------------------------------------------------------------------ player (queue, shuffle, repeat)
// queue items: { id, manual }  –  manual = added with "play next" / "add to queue" (plays first)
let P = JSON.parse(localStorage.getItem('player') || 'null') || { queue: [], qi: 0, original: [], shuffle: false, repeat: 'all', pos: 0 };
// the music never stops at the end of the queue: it loops ("all"), or repeats one song ("one")
if (P.repeat !== 'one') P.repeat = 'all';
const cur = () => S.songs[P.queue[P.qi]?.id];
const savePlayer = () => { P.pos = audio.currentTime || 0; localStorage.setItem('player', JSON.stringify(P)); };

function playList(list, start = 0, shuffle = false) {
  const ids = list.map((s) => s.id);
  if (!ids.length) return;
  P.original = ids; P.shuffle = false;
  P.queue = ids.map((id) => ({ id, manual: false }));
  P.qi = shuffle ? Math.floor(Math.random() * ids.length) : Math.max(0, start);
  if (shuffle) setShuffle(true, false);
  load(P.qi, true);
}

function load(i, autoplay) {
  if (i < 0 || i >= P.queue.length) return;
  tracker.flush();
  P.qi = i;
  const s = cur();
  if (!s) return;
  audio.src = L.driveUrl(s.driveFileId);
  tracker.startSong(s.id);
  if (autoplay) audio.play().catch(() => {});
  setMediaSession(s); savePlayer(); renderAll();
}

function next() {
  if (P.qi + 1 < P.queue.length) load(P.qi + 1, true);
  else if (P.queue.length) { if (P.shuffle) setShuffle(true, false); load(0, true); }   // loop: start again (new order when shuffling)
}
function prev() {
  if (audio.currentTime > 3 || P.qi === 0) { audio.currentTime = 0; return; }
  load(P.qi - 1, true);
}
function togglePlay() { if (!cur()) return; audio.paused ? audio.play().catch(() => {}) : audio.pause(); }

/** shuffle ON: current song first, manual queue next, then everything else in a NEW random order */
function setShuffle(on, rerender = true) {
  const current = P.queue[P.qi];
  let m = P.qi + 1; while (m < P.queue.length && P.queue[m].manual) m++;
  const manual = P.queue.slice(P.qi + 1, m);
  const rest = P.queue.filter((_, k) => k !== P.qi && (k <= P.qi || k >= m));
  if (on) {
    for (let k = rest.length - 1; k > 0; k--) { const j = crypto.getRandomValues(new Uint32Array(1))[0] % (k + 1); [rest[k], rest[j]] = [rest[j], rest[k]]; }
    P.queue = [current, ...manual, ...rest]; P.qi = 0;
  } else {
    const pos = P.original.indexOf(current?.id);
    const before = P.original.slice(0, Math.max(0, pos)).map((id) => ({ id, manual: false }));
    const after = P.original.slice(pos + 1).map((id) => ({ id, manual: false }));
    P.queue = [...before, current, ...manual, ...after]; P.qi = before.length;
  }
  P.shuffle = on; savePlayer();
  if (rerender) renderAll();
}

function playNext(s) {
  if (!cur()) { playList([s]); return; }
  P.queue.splice(P.qi + 1, 0, { id: s.id, manual: true }); savePlayer(); toast(`"${s.name}" יתנגן הבא`); renderAll();
}
function addToQueue(s) {
  if (!cur()) { playList([s]); return; }
  let m = P.qi + 1; while (m < P.queue.length && P.queue[m].manual) m++;
  P.queue.splice(m, 0, { id: s.id, manual: true }); savePlayer(); toast(`"${s.name}" נוסף לתור`); renderAll();
}

audio.addEventListener('ended', () => {
  tracker.flush();
  if (P.repeat === 'one') { audio.currentTime = 0; audio.play(); tracker.startSong(cur()?.id); return; }
  next();
});
audio.addEventListener('play', () => { tracker.resume(); renderMini(); renderOverlays(); });
audio.addEventListener('pause', () => { tracker.pause(); savePlayer(); renderMini(); renderOverlays(); });
audio.addEventListener('timeupdate', () => { tracker.tick(); updateProgress(); });
audio.addEventListener('error', () => { if (cur()) toast('לא ניתן לנגן את השיר (אין חיבור לאינטרנט?)'); });

// lock screen / Control Center
function setMediaSession(s) {
  if (!('mediaSession' in navigator)) return;
  const c = L.coverOf(s, S.machzorim);
  const art = c.image ? L.driveUrl(c.image) : coverDataUrl(c);
  navigator.mediaSession.metadata = new MediaMetadata({ title: s.name, artist: sub(s), album: machzorName(s.machzorId), artwork: [{ src: art, sizes: '512x512' }] });
}
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => audio.play());
  ms.setActionHandler('pause', () => audio.pause());
  ms.setActionHandler('previoustrack', prev);
  ms.setActionHandler('nexttrack', next);
  try { ms.setActionHandler('seekto', (e) => { audio.currentTime = e.seekTime; }); } catch (_) {}
}

// ------------------------------------------------------------------ listening stats (same as Android: 30 s = a play)
const tracker = {
  id: null, since: 0, played: 0, counted: false, ms: {}, plays: {}, lastFlush: Date.now(),
  startSong(id) { this.id = id; this.played = 0; this.counted = false; this.since = audio.paused ? 0 : performance.now(); },
  resume() { if (!this.since) this.since = performance.now(); },
  pause() { this.tick(); this.since = 0; this.flush(); },
  tick() {
    if (!this.id || !this.since || audio.paused) return;
    const now = performance.now(); const d = Math.min(now - this.since, 60000); this.since = now;
    this.ms[this.id] = (this.ms[this.id] || 0) + d; this.played += d;
    if (!this.counted && this.played >= 30000) {
      this.counted = true; this.plays[this.id] = (this.plays[this.id] || 0) + 1; countPlay(this.id);
    }
    if (Date.now() - this.lastFlush > 60000) this.flush();
  },
  flush() {
    this.lastFlush = Date.now();
    const ids = new Set([...Object.keys(this.ms), ...Object.keys(this.plays)]);
    if (!ids.size || !S.user) { this.ms = {}; this.plays = {}; return; }
    const songs = {}; let ms = 0, plays = 0;
    for (const id of ids) {
      const e = {}; const m = Math.round(this.ms[id] || 0), p = this.plays[id] || 0;
      if (m) e.ms = increment(m); if (p) e.p = increment(p);
      songs[id] = e; ms += m; plays += p;
    }
    this.ms = {}; this.plays = {};
    const d = new Date(); const pad = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, month = day.slice(0, 7), hour = 'h' + pad(d.getHours());
    const totals = () => ({ ms: increment(ms), p: increment(plays), songs });
    const root = `listening/${S.user.uid}`;
    setDoc(doc(db, `${root}/days/${day}`), { ...totals(), date: day, hours: { [hour]: totals() } }, { merge: true }).catch(() => {});
    setDoc(doc(db, `${root}/months/${month}`), { ...totals(), month }, { merge: true }).catch(() => {});
    setDoc(doc(db, `${root}/total/all`), totals(), { merge: true }).catch(() => {});
  },
};
function countPlay(id) {
  setDoc(doc(db, `stats/${id}`), { plays: increment(1) }, { merge: true }).catch(() => {});
  const s = S.songs[id]; if (!s || !S.user) return;
  const data = {};
  if (s.machzorId) data.machzorim = { [s.machzorId]: serverTimestamp() };
  if (s.eventId) data.events = { [s.eventId]: serverTimestamp() };
  if (Object.keys(data).length) setDoc(doc(db, `users/${S.user.uid}/meta/recent`), data, { merge: true }).catch(() => {});
}
document.addEventListener('visibilitychange', () => { if (document.hidden) { tracker.tick(); tracker.flush(); savePlayer(); } });

// ------------------------------------------------------------------ data
onAuthStateChanged(auth, (u) => {
  subs.splice(0).forEach((f) => f());
  S.user = u; S.loading = !!u;
  if (!u) { renderAll(); return; }
  // profile (name + picture for friends / leaderboards), like the Android app
  setDoc(doc(db, `users/${u.uid}`), {
    name: u.displayName || u.email.split('@')[0], nameLower: (u.displayName || u.email).toLowerCase(),
    email: u.email, emailLower: u.email.toLowerCase(), photo: u.photoURL || '', updatedAt: serverTimestamp(),
  }, { merge: true }).catch(() => {});
  const ts = (v) => v?.toMillis?.() ?? 0;
  subs.push(onSnapshot(collection(db, 'songs'), (snap) => {
    S.songs = {};
    snap.forEach((d) => { const x = d.data(); if (x.name) S.songs[d.id] = { id: d.id, ...x, createdAtMs: ts(x.createdAt) }; });
    S.loading = false; index = null; renderAll();
    if (cur() && !audio.src && P.queue.length) { audio.src = L.driveUrl(cur().driveFileId); audio.currentTime = P.pos || 0; setMediaSession(cur()); }
  }, (e) => { S.loading = false; S.error = e.message; renderAll(); }));
  subs.push(onSnapshot(collection(db, 'machzorim'), (snap) => { S.machzorim = {}; snap.forEach((d) => { S.machzorim[d.id] = { id: d.id, ...d.data(), createdAtMs: ts(d.data().createdAt) }; }); index = null; renderAll(); }));
  subs.push(onSnapshot(collection(db, 'events'), (snap) => { S.events = {}; snap.forEach((d) => { S.events[d.id] = { id: d.id, ...d.data() }; }); index = null; renderAll(); }));
  subs.push(onSnapshot(collection(db, 'stats'), (snap) => { S.plays = {}; snap.forEach((d) => { S.plays[d.id] = d.data().plays || 0; }); }));
  subs.push(onSnapshot(collection(db, `users/${u.uid}/likes`), (snap) => { S.likes = new Set(snap.docs.map((d) => d.id)); renderAll(); }));
  subs.push(onSnapshot(doc(db, `users/${u.uid}/meta/recent`), (d) => {
    const x = d.data() || {}; const conv = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, ts(v)]));
    S.recent = { machzorim: conv(x.machzorim), events: conv(x.events) }; renderAll();
  }));
  subs.push(onSnapshot(query(collection(db, 'playlists'), where('members', 'array-contains', u.uid)), (snap) => {
    S.playlists = snap.docs.map((d) => ({ id: d.id, ...d.data(), createdAtMs: ts(d.data().createdAt) })).sort((a, b) => a.createdAtMs - b.createdAtMs);
    renderAll();
  }));
  handleJoinLink();
});

const canEdit = (p) => p.ownerUid === S.user?.uid || p.roles?.[S.user?.uid] === 'edit';
function toggleLike(id) {
  const ref = doc(db, `users/${S.user.uid}/likes/${id}`);
  if (S.likes.has(id)) deleteDoc(ref); else setDoc(ref, { at: serverTimestamp() });
}
function addToPlaylist(pid, sid) {
  updateDoc(doc(db, `playlists/${pid}`), { songIds: arrayUnion(sid), updatedAt: serverTimestamp() })
    .then(() => toast('נוסף לפלייליסט')).catch(() => toast('אין הרשאה לערוך את הפלייליסט הזה'));
}
function createPlaylist(name, firstSong) {
  const ref = doc(collection(db, 'playlists'));
  setDoc(ref, {
    ownerUid: S.user.uid, ownerName: S.user.displayName || S.user.email, name: name.trim(), songIds: firstSong ? [firstSong] : [],
    members: [S.user.uid], roles: {}, memberInfo: {}, linkRole: 'none', linkToken: '',
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  });
  return ref.id;
}
/** link from WhatsApp: …/app/#join=<playlistId>,<token>,<role> → add the shared playlist to my library */
function handleJoinLink() {
  const m = location.hash.match(/join=([A-Za-z0-9]+),([A-Za-z0-9]+),(view|edit)/);
  if (!m || !S.user) return;
  const [, id, token, role] = m;
  updateDoc(doc(db, `playlists/${id}`), {
    members: arrayUnion(S.user.uid), [`roles.${S.user.uid}`]: role,
    [`memberInfo.${S.user.uid}`]: { name: S.user.displayName || '', photo: S.user.photoURL || '' }, joinToken: token,
  }).then(() => { toast('הפלייליסט נוסף לספרייה שלך'); location.hash = `#/list/pl:${id}`; })
    .catch(() => { toast('לא ניתן לפתוח את הפלייליסט: הקישור בוטל או שכבר יש לך אותו'); location.hash = `#/list/pl:${id}`; });
}

// ------------------------------------------------------------------ screens
const route = () => (location.hash.replace(/^#\/?/, '') || 'home').split('/');

function songRow(s, listKey, i, extra = '') {
  const isCur = cur()?.id === s.id;
  return `<button class="row ${isCur ? 'current' : ''}" data-play="${esc(listKey)}" data-i="${i}">
    ${songCover(s, 52, 4)}
    <div class="meta"><div class="t">${isCur && !audio.paused ? '▶ ' : ''}${esc(s.name)}</div>
      <div class="s">${S.likes.has(s.id) ? '<span class="accent">♥</span> ' : ''}${esc(sub(s))}</div>${extra}</div>
    <span class="muted" style="font-size:12px">${L.formatDuration(s.durationMs)}</span>
    <span class="iconbtn muted" data-menu="${esc(s.id)}">⋮</span>
  </button>`;
}

/** list key → { title, songs, cover } */
function listOf(key) {
  const all = songsList();
  if (key === 'all') return { title: 'כל השירים', songs: sortSongs(all), seed: 'all' };
  if (key === 'liked') return { title: 'שירים שאהבתי', songs: sortSongs(all.filter((s) => S.likes.has(s.id))), seed: 'liked' };
  if (key === 'none') return { title: 'ללא מחזור', songs: sortSongs(all.filter((s) => !S.machzorim[s.machzorId])), seed: 'none' };
  if (key.startsWith('ev:')) { const e = S.events[key.slice(3)]; return { title: e?.name || '', songs: sortSongs(all.filter((s) => s.eventId === e?.id)), seed: key }; }
  if (key.startsWith('pl:')) {
    const p = S.playlists.find((x) => x.id === key.slice(3));
    return { title: p?.name || '', songs: (p?.songIds || []).map((id) => S.songs[id]).filter(Boolean), seed: key, playlist: p };
  }
  const m = S.machzorim[key]; return { title: m?.name || '', songs: sortSongs(all.filter((s) => s.machzorId === key)), seed: key, image: m?.imageFileId };
}

function screenHome() {
  const h = new Date().getHours();
  const greet = h >= 5 && h < 12 ? 'בוקר טוב' : h < 17 && h >= 12 ? 'צהריים טובים' : h >= 17 && h < 22 ? 'ערב טוב' : 'לילה טוב';
  const recentM = Object.entries(S.recent.machzorim).sort((a, b) => b[1] - a[1]).map(([id]) => S.machzorim[id]).filter(Boolean).slice(0, 4);
  const recentE = Object.entries(S.recent.events).sort((a, b) => b[1] - a[1]).map(([id]) => S.events[id]).filter(Boolean).slice(0, 4);
  const tile = (m, key, count) => `<button class="tile" data-go="#/list/${esc(key)}">${catCover({ ...m, seed: key.startsWith('ev:') ? key : m.id }, 150)}
    <div class="name">${esc(m.name)}</div><div class="muted" style="font-size:12px">${count} שירים</div></button>`;
  const quick = (icon, text, href) => `<button class="quick" data-go="${href}"><span class="q-icon">${icon}</span>${esc(text)}</button>`;
  const all = songsList();
  let html = `<div class="topbar"><img class="logo" src="icons/icon-192.png" alt=""><div class="title">שירונוש</div></div><h1>${greet}</h1>`;
  html += `<h2>השירים והפלייליסטים שלי</h2><div class="tiles">${quick('♥', 'שירים שאהבתי', '#/list/liked')}${S.playlists.slice(0, 5).map((p) => quick('♫', p.name, `#/list/pl:${p.id}`)).join('')}</div>`;
  if (recentE.length) html += `<h2>אירועים שהאזנת להם לאחרונה</h2><div class="tiles">${recentE.map((e) => tile(e, 'ev:' + e.id, all.filter((s) => s.eventId === e.id).length)).join('')}</div>`;
  if (recentM.length) html += `<h2>מחזורים שהאזנת להם לאחרונה</h2><div class="tiles">${recentM.map((m) => tile(m, m.id, all.filter((s) => s.machzorId === m.id).length)).join('')}</div>`;
  if (!recentE.length && !recentM.length) {
    html += `<h2>מחזורים</h2><div class="tiles">${Object.values(S.machzorim).sort((a, b) => a.createdAtMs - b.createdAtMs).map((m) => tile(m, m.id, all.filter((s) => s.machzorId === m.id).length)).join('')}</div>`;
  }
  return html;
}

function screenLibrary() {
  const all = songsList();
  const row = (cover, title, subtitle, href) => `<button class="row" data-go="${href}">${cover}<div class="meta"><div class="t">${esc(title)}</div><div class="s">${esc(subtitle)}</div></div></button>`;
  const icon = (t) => `<div class="cover" style="width:64px;height:64px;background:var(--card2);font-size:28px;color:var(--accent)">${t}</div>`;
  let html = `<div class="topbar"><div class="title" style="padding:0 8px">הספרייה</div><button class="iconbtn" data-action="new-playlist">＋</button></div>`;
  html += row(icon('♥'), 'שירים שאהבתי', `${all.filter((s) => S.likes.has(s.id)).length} שירים`, '#/list/liked');
  html += S.playlists.map((p) => row(icon('♫'), p.name, `${p.ownerUid === S.user.uid ? 'פלייליסט' : 'של ' + (p.ownerName || '')} · ${(p.songIds || []).length} שירים`, `#/list/pl:${p.id}`)).join('');
  html += row(coverHtml({ title: '♪', seed: 'all' }, 64, 6), 'כל השירים', `${all.length} שירים`, '#/list/all');
  const machz = Object.values(S.machzorim).sort((a, b) => a.createdAtMs - b.createdAtMs);
  if (machz.length) html += `<h2>מחזורים</h2>` + machz.map((m) => row(catCover(m, 64, 6), m.name, `מחזור · ${all.filter((s) => s.machzorId === m.id).length} שירים`, `#/list/${m.id}`)).join('');
  const evs = Object.values(S.events).sort((a, b) => L.compareNames(a.name, b.name));
  if (evs.length) html += `<h2>אירועים</h2>` + evs.map((e) => row(catCover({ ...e, seed: 'ev:' + e.id }, 64, 6), e.name, `אירוע · ${all.filter((s) => s.eventId === e.id).length} שירים`, `#/list/ev:${e.id}`)).join('');
  return html;
}

function sortChips() {
  const c = (k, t) => `<button class="chip ${S.sort === k ? 'on' : ''}" data-sort="${k}">${t}</button>`;
  return `<div class="chips">${c('name', 'א–ת')}${c('old', 'שנה: ישן ← חדש')}${c('new', 'שנה: חדש ← ישן')}</div>`;
}

function screenList(key) {
  const l = listOf(key);
  const [a] = L.coverColors(l.seed);
  const cover = key === 'liked' ? `<div class="cover" style="width:180px;height:180px;background:linear-gradient(135deg,#2ee584,#0f4a2e);font-size:80px">♥</div>`
    : coverHtml({ title: l.title, seed: l.seed, image: l.image || '' }, 180, 8);
  const p = l.playlist;
  return `<div class="hero" style="--hero:${a}cc"><div class="topbar"><button class="iconbtn" data-action="back">→</button></div>${cover}
      <div style="font-size:26px;font-weight:900">${esc(l.title)}</div>
      <div class="muted">${p && p.ownerUid !== S.user.uid ? `פלייליסט של ${esc(p.ownerName)} · ` : ''}${l.songs.length} שירים</div>
      <div class="actions"><button class="pill" data-action="shuffle-list" data-key="${esc(key)}">⇄ ניגון מעורבב</button><span style="flex:1"></span>
        <button class="play" data-play="${esc(key)}" data-i="0">▶</button></div></div>
    ${p ? '' : sortChips()}
    ${l.songs.length ? l.songs.map((s, i) => songRow(s, key, i)).join('') : '<div class="empty">אין שירים כאן עדיין.</div>'}`;
}

function screenSearch() {
  return `<div class="topbar"><div class="title" style="padding:0 8px">חיפוש</div></div>
    <input class="search" id="q" type="search" placeholder="שם שיר, מקור או מילים…" value="${esc(S.searchText)}" autocomplete="off">
    <div id="results">${searchResults()}</div>`;
}
function searchResults() {
  if (!S.searchText.trim()) return '<div class="empty">הקלידו שם של שיר, מקור, מחזור, אירוע או מילה מתוך השיר.</div>';
  index ??= L.buildIndex(songsList(), (s) => S.machzorim[s.machzorId]?.name || '', (s) => eventName(s.eventId));
  const hits = L.search(index, S.searchText);
  if (!hits.length) return '<div class="empty">לא נמצאו שירים.</div>';
  S.lastResults = hits.map((h) => h.song);
  let html = `<div class="muted" style="padding:0 16px">${hits.length} תוצאות</div>`; let last = '';
  hits.forEach((h, i) => {
    const g = L.GROUPS[h.field];
    if (g !== last) { html += `<div class="group">${g}</div>`; last = g; }
    const extra = h.field === 'lyrics' && h.snippet ? `<div class="s">„${esc(h.snippet)}“</div>` : h.field === 'makor' ? `<div class="s">המקור: ${esc(h.song.makor)}</div>` : '';
    html += songRow(h.song, 'search', i, extra);
  });
  return html;
}

function screenSong(id) {
  const s = S.songs[id];
  if (!s) return '<div class="empty">השיר לא נמצא.</div>';
  return `<div class="topbar"><button class="iconbtn" data-action="back">→</button></div>
    <div style="display:flex;justify-content:center">${songCover(s, 200, 8)}</div>
    <div style="padding:16px 20px"><div style="font-size:26px;font-weight:900">${esc(s.name)}</div>
      <div>${esc(sub(s))}</div>${s.makor ? `<div class="muted">המקור: ${esc(s.makor)}</div>` : ''}
      <div class="muted" style="font-size:13px">${L.formatDuration(s.durationMs)} · ${S.plays[s.id] || 0} האזנות</div>
      <div class="actions"><button class="pill" data-like="${esc(s.id)}">${S.likes.has(s.id) ? '♥ אהבתי' : '♡ אהבתי'}</button>
        <span style="flex:1"></span><button class="play" data-play-song="${esc(s.id)}">▶</button></div></div>
    <h2>מילים</h2>${lyricsHtml(s.lyrics)}`;
}
const lyricsHtml = (t) => (t?.trim() ? `<div class="lyrics">${t.split('\n').map((l) => `<p>${esc(l) || '&nbsp;'}</p>`).join('')}</div>` : '<div class="empty">אין מילים לשיר הזה עדיין.</div>');

function screenMe() {
  const u = S.user;
  return `<div class="topbar"><div class="title" style="padding:0 8px">אני</div></div>
    <div class="row">${u.photoURL ? `<img class="avatar" src="${esc(u.photoURL)}" alt="">` : '<div class="avatar"></div>'}
      <div class="meta"><div class="t">${esc(u.displayName || '')}</div><div class="s">${esc(u.email)}</div></div></div>
    <div class="empty" style="text-align:right">זו גרסת האתר של שירונוש (לאייפון). הסטטיסטיקות, החברים, הטבלאות, ה-Jam וכלי הניהול נמצאים באפליקציית האנדרואיד.
      ההאזנות שלך כאן נספרות באותן סטטיסטיקות.</div>
    <div style="padding:16px"><button class="btn" data-action="signout">התנתקות</button></div>`;
}

// ------------------------------------------------------------------ rendering
function renderAll() {
  if (!S.user) {
    $app.innerHTML = `<div class="center" style="flex-direction:column;gap:16px;min-height:90vh">
      <img src="icons/icon-192.png" style="width:112px;border-radius:26px" alt="">
      <div style="font-size:36px;font-weight:900">שירונוש</div>
      <div class="muted">כל השירים שלנו, עם המילים, בכל מכשיר.</div>
      <button class="btn" data-action="signin">התחברות עם Google</button>
      <div class="muted" id="signin-err" style="max-width:320px"></div></div>`;
    renderOverlays(); return;
  }
  const [r, a] = route();
  let html;
  if (S.loading) html = '<div class="center muted">טוען את הספרייה…</div>';
  else if (S.error) html = `<div class="empty">לא ניתן לטעון את הספרייה: ${esc(S.error)}</div>`;
  else if (r === 'search') html = screenSearch();
  else if (r === 'library') html = screenLibrary();
  else if (r === 'list') html = screenList(decodeURIComponent(a || 'all'));
  else if (r === 'song') html = screenSong(a);
  else if (r === 'me') html = screenMe();
  else html = screenHome();
  const focused = document.activeElement?.id === 'q';
  $app.innerHTML = `<main>${html}</main><div class="bottom" id="bottom"></div><div id="overlays"></div>`;
  if (focused) { const q = document.getElementById('q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
  renderMini(); renderOverlays();
}

function renderMini() {
  const b = document.getElementById('bottom'); if (!b) return;
  const s = cur(); const tab = route()[0];
  const nav = (r, i, t) => `<button class="${tab === r || (r === 'home' && !['search', 'library', 'me'].includes(tab)) ? 'on' : ''}" data-go="#/${r}"><span class="i">${i}</span>${t}</button>`;
  b.innerHTML = (s ? `<div class="mini" data-action="open-now">${songCover(s, 42, 4)}
      <div class="meta"><div class="t">${esc(s.name)}</div><div class="s">${esc(sub(s))}</div></div>
      <div class="ctrls"><button class="iconbtn" data-action="prev">⏮</button><button class="iconbtn" data-action="toggle">${audio.paused ? '▶' : '⏸'}</button><button class="iconbtn" data-action="next" ${P.queue.length ? '' : 'disabled'}>⏭</button></div>
      <div class="bar"><i id="mini-bar"></i></div></div>` : '')
    + `<nav>${nav('home', '⌂', 'בית')}${nav('search', '⌕', 'חיפוש')}${nav('library', '▤', 'הספרייה')}${nav('me', '☺', 'אני')}</nav>`;
  updateProgress();
}

function updateProgress() {
  const f = audio.duration ? audio.currentTime / audio.duration : 0;
  const bar = document.getElementById('mini-bar'); if (bar) bar.style.width = `${f * 100}%`;
  const seek = document.getElementById('seek'); if (seek && !seek.dragging) seek.value = String(f * 1000);
  const t1 = document.getElementById('t1'); if (t1) t1.textContent = L.formatDuration(audio.currentTime * 1000);
  const t2 = document.getElementById('t2'); if (t2) t2.textContent = L.formatDuration((audio.duration || 0) * 1000);
}

function renderOverlays() {
  const o = document.getElementById('overlays'); if (!o) return;
  let html = '';
  const s = cur();
  if (S.nowOpen && s) {
    html += `<div class="sheet"><div class="topbar"><button class="iconbtn" data-action="close-now">⌄</button><div class="title" style="text-align:center;font-size:14px">${esc(machzorName(s.machzorId))}</div>
        <button class="iconbtn" data-action="open-queue">☰</button></div>
      ${songCover(s, 320, 12).replace('class="cover"', 'class="cover np-cover"')}
      <div class="np-title">${esc(s.name)}</div><div class="muted" style="padding:0 24px">${esc(sub(s))}</div>
      ${s.makor ? `<div class="muted" style="padding:0 24px;font-size:14px">המקור: ${esc(s.makor)}</div>` : ''}
      <div class="seek"><input id="seek" type="range" min="0" max="1000" value="0"><div class="times"><span id="t1"></span><span id="t2"></span></div></div>
      <div class="big-ctrls"><button class="iconbtn ${P.shuffle ? 'on' : ''}" data-action="shuffle" aria-label="ערבוב"><svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><path d="M10.59 9.17 5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg></button><button class="iconbtn" data-action="prev">⏮</button>
        <button class="play" data-action="toggle">${audio.paused ? '▶' : '⏸'}</button><button class="iconbtn" data-action="next">⏭</button>
        <button class="iconbtn ${P.repeat === 'one' ? 'on' : ''}" data-action="repeat" aria-label="${P.repeat === 'one' ? 'חזרה על שיר אחד' : 'התור מתחיל מחדש בסוף'}">${P.repeat === 'one' ? '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4zm-4-2V9h-1l-2 1v1h1.5v4H13z"/></svg>' : '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/></svg>'}</button></div>
      <div style="display:flex;justify-content:center;gap:8px"><button class="pill" data-like="${esc(s.id)}">${S.likes.has(s.id) ? '♥' : '♡'}</button>
        <button class="pill" data-action="open-queue">התור</button></div>
      <h2>מילים</h2>${lyricsHtml(s.lyrics)}</div>`;
  }
  if (S.queueOpen) {
    let m = P.qi + 1; while (m < P.queue.length && P.queue[m].manual) m++;
    const item = (q, i, label) => { const x = S.songs[q.id]; if (!x) return '';
      return `<div class="row">${songCover(x, 44, 4)}<div class="meta"><div class="t">${esc(x.name)}</div><div class="s">${esc(sub(x))}</div></div>
        ${label ? '' : `<button class="iconbtn" data-qup="${i}">▲</button><button class="iconbtn" data-qdown="${i}">▼</button><button class="iconbtn muted" data-qdel="${i}">✕</button>`}</div>`; };
    const upNext = P.queue.slice(P.qi + 1, m), later = P.queue.slice(m);
    html += `<div class="sheet"><div class="topbar"><button class="iconbtn" data-action="close-queue">⌄</button><div class="title">התור</div>
        <button class="pill" data-action="clear-queue">ניקוי התור</button></div>
      ${s ? `<div class="group">מתנגן עכשיו</div>${item(P.queue[P.qi], P.qi, true)}` : ''}
      ${upNext.length ? `<div class="group">הבא בתור</div>${upNext.map((q, k) => item(q, P.qi + 1 + k)).join('')}` : ''}
      ${later.length ? `<div class="group">הבא מהרשימה</div>${later.map((q, k) => item(q, m + k)).join('')}` : ''}
      ${!upNext.length && !later.length ? '<div class="empty">אין שירים בהמשך.</div>' : ''}</div>`;
  }
  if (S.menu) {
    const x = S.songs[S.menu];
    const editable = S.playlists.filter(canEdit);
    html += `<div class="menu-bg" data-action="close-menu"><div class="menu"><div class="head">${esc(x?.name)}</div>
      <button data-m="next">נגן הבא</button><button data-m="queue">הוספה לתור</button>
      <button data-m="like">${S.likes.has(S.menu) ? 'הסרה מהשירים שאהבתי' : 'הוספה לשירים שאהבתי'}</button>
      <button data-m="song">פרטים ומילים</button>
      ${editable.map((p) => `<button data-m="pl" data-pl="${esc(p.id)}">הוספה לפלייליסט "${esc(p.name)}"</button>`).join('')}
      <button data-m="newpl">הוספה לפלייליסט חדש…</button></div></div>`;
  }
  if (S.toast) html += `<div class="toast">${esc(S.toast)}</div>`;
  o.innerHTML = html;
  updateProgress();
}

// ------------------------------------------------------------------ events
window.addEventListener('hashchange', () => { S.menu = null; renderAll(); window.scrollTo(0, 0); handleJoinLink(); });
document.addEventListener('input', (e) => {
  if (e.target.id === 'q') { S.searchText = e.target.value; document.getElementById('results').innerHTML = searchResults(); }
  if (e.target.id === 'seek') { e.target.dragging = true; }
});
document.addEventListener('change', (e) => {
  if (e.target.id === 'seek' && audio.duration) { audio.currentTime = (Number(e.target.value) / 1000) * audio.duration; e.target.dragging = false; }
});
document.addEventListener('click', (e) => {
  const t = (sel) => e.target.closest(sel);
  let el;
  if ((el = t('[data-menu]'))) { e.stopPropagation(); S.menu = el.dataset.menu; renderOverlays(); return; }
  if ((el = t('[data-m]'))) {
    const s = S.songs[S.menu]; const m = el.dataset.m; S.menu = null;
    if (m === 'next') playNext(s); else if (m === 'queue') addToQueue(s); else if (m === 'like') toggleLike(s.id);
    else if (m === 'song') location.hash = `#/song/${s.id}`;
    else if (m === 'pl') addToPlaylist(el.dataset.pl, s.id);
    else if (m === 'newpl') { const n = prompt('שם הפלייליסט החדש'); if (n?.trim()) { createPlaylist(n, s.id); toast('נוצר פלייליסט חדש'); } }
    renderOverlays(); return;
  }
  if ((el = t('[data-play]'))) {
    const key = el.dataset.play; const list = key === 'search' ? S.lastResults || [] : listOf(key).songs;
    playList(list, Number(el.dataset.i)); return;
  }
  if ((el = t('[data-play-song]'))) { const s = S.songs[el.dataset.playSong]; const list = listOf(s.machzorId).songs; playList(list.length ? list : [s], Math.max(0, list.findIndex((x) => x.id === s.id))); return; }
  if ((el = t('[data-like]'))) { toggleLike(el.dataset.like); return; }
  if ((el = t('[data-sort]'))) { S.sort = el.dataset.sort; localStorage.setItem('sort', S.sort); renderAll(); return; }
  if ((el = t('[data-qdel]'))) { const i = Number(el.dataset.qdel); P.queue.splice(i, 1); savePlayer(); renderAll(); return; }
  if ((el = t('[data-qup]'))) { const i = Number(el.dataset.qup); if (i > P.qi + 1) { [P.queue[i - 1], P.queue[i]] = [P.queue[i], P.queue[i - 1]]; savePlayer(); renderOverlays(); } return; }
  if ((el = t('[data-qdown]'))) { const i = Number(el.dataset.qdown); if (i + 1 < P.queue.length) { [P.queue[i + 1], P.queue[i]] = [P.queue[i], P.queue[i + 1]]; savePlayer(); renderOverlays(); } return; }
  if ((el = t('[data-go]'))) { location.hash = el.dataset.go; return; }
  if ((el = t('[data-action]'))) {
    const a = el.dataset.action;
    if (a === 'signin') {
      signInWithPopup(auth, new GoogleAuthProvider()).catch((err) => {
        const m = document.getElementById('signin-err');
        if (m) m.textContent = err.code === 'auth/unauthorized-domain' ? 'האתר עוד לא אושר ב-Firebase (Authorized domains).' : `ההתחברות נכשלה (${err.code || err.message}). נסו שוב.`;
      });
    } else if (a === 'signout') { tracker.flush(); audio.pause(); signOut(auth); }
    else if (a === 'back') history.back();
    else if (a === 'toggle') togglePlay();
    else if (a === 'next') next();
    else if (a === 'prev') prev();
    else if (a === 'shuffle') setShuffle(!P.shuffle);
    else if (a === 'repeat') { P.repeat = P.repeat === 'one' ? 'all' : 'one'; savePlayer(); renderOverlays(); }
    else if (a === 'shuffle-list') playList(listOf(el.dataset.key).songs, 0, true);
    else if (a === 'open-now') { S.nowOpen = true; renderOverlays(); }
    else if (a === 'close-now') { S.nowOpen = false; renderOverlays(); }
    else if (a === 'open-queue') { S.queueOpen = true; renderOverlays(); }
    else if (a === 'close-queue') { S.queueOpen = false; renderOverlays(); }
    else if (a === 'clear-queue') { P.queue.splice(P.qi + 1); savePlayer(); renderAll(); }
    else if (a === 'close-menu' && e.target === el) { S.menu = null; renderOverlays(); }
    else if (a === 'new-playlist') { const n = prompt('שם הפלייליסט החדש'); if (n?.trim()) location.hash = `#/list/pl:${createPlaylist(n)}`; }
  }
});

renderAll();
