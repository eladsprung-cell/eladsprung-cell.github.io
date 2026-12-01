// Pure logic shared with the Android app (same rules): search ranking, covers, Hebrew years.
// No Firebase here, so it can be tested on its own (see logic.test.mjs).

// ---------------------------------------------------------------- text normalization
const NIQQUD = /[֑-ׇ]/g;
const QUOTES = /[״׳"'`’‘”“]/g;                   // removed (תשע"ו = תשעו)
const PUNCT = /[!-\/:-@\[-`{-~–—…]+/g;            // other punctuation → space
const FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };

export function normalize(text) {
  let s = (text || '').replace(NIQQUD, '').replace(QUOTES, '').toLowerCase();
  s = s.replace(/[ךםןףץ]/g, (c) => FINALS[c]);
  return s.replace(PUNCT, ' ').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------- sorting by name (Hebrew first)
const collator = new Intl.Collator('he', { sensitivity: 'base', numeric: true });
function scriptGroup(name) {
  const c = (name || '').trim().match(/[\p{L}\p{N}]/u)?.[0];
  if (!c) return 3;
  if (/[֐-׿]/.test(c)) return 0;
  if (/\p{L}/u.test(c) && c.charCodeAt(0) < 0x250) return 1;
  if (/\p{N}/u.test(c)) return 2;
  return 3;
}
export function compareNames(a, b) {
  return scriptGroup(a) - scriptGroup(b) || collator.compare(normalize(a), normalize(b));
}

// ---------------------------------------------------------------- search ranking
// tiers: 1 exact name · 2 name starts with · 3 a word starts with · 4 name contains ·
//        5 makor · 6 machzor/event · 7 lyrics · 8 typo-tolerant
export const GROUPS = {
  name: 'בשם השיר', makor: 'נמצא במקור (השיר המקורי)', machzor: 'נמצא בשם המחזור או האירוע',
  event: 'נמצא בשם המחזור או האירוע', lyrics: 'נמצא במילים', fuzzy: 'אולי התכוונת ל…',
};

export function buildIndex(songs, machzorName = () => '', eventName = () => '') {
  return songs.map((s) => {
    const name = normalize(s.name);
    const makor = normalize(s.makor);
    return {
      song: s, name, nameWords: name.split(' ').filter(Boolean), makor, makorWords: makor.split(' ').filter(Boolean),
      machzor: normalize(machzorName(s)), event: normalize(eventName(s)), _lyrics: null,
      get lyrics() { return this._lyrics ??= normalize(s.lyrics); },
    };
  });
}

export function editDistance(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 3) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const allowedTypos = (w) => (w.length <= 3 ? 0 : w.length <= 5 ? 1 : 2);

function snippet(lyrics, words) {
  for (const line of (lyrics || '').split('\n')) {
    const n = normalize(line);
    if (words.some((w) => n.includes(w))) return line.trim().slice(0, 120);
  }
  return null;
}

export function rank(e, query) {
  const q = normalize(query);
  const song = e.song;
  if (!q) return { song, field: 'name', tier: 0, closeness: 0 };
  const words = q.split(' ').filter(Boolean);
  const allIn = (t) => words.every((w) => t.includes(w));
  const hit = (field, tier, closeness, snip = null) => ({ song, field, tier, closeness, snippet: snip });

  if (e.name === q) return hit('name', 1, 0);
  if (e.name.startsWith(q)) return hit('name', 2, e.name.length - q.length);
  const wi = e.nameWords.findIndex((w) => w.startsWith(q));
  if (wi >= 0) return hit('name', 3, wi);
  if (words.length > 1 && words.every((w) => e.nameWords.some((n) => n.startsWith(w) || n.replace(/^ה/, '').startsWith(w)))) return hit('name', 3, 50);
  const pos = e.name.indexOf(q);
  if (pos >= 0) return hit('name', 4, pos);
  if (words.length > 1 && allIn(e.name)) return hit('name', 4, 100);

  const mp = e.makor.indexOf(q);
  if (mp >= 0) return hit('makor', 5, e.makor === q ? 0 : mp + 1);
  if (words.length > 1 && allIn(e.makor)) return hit('makor', 5, 100);

  if (e.machzor && (e.machzor.includes(q) || (words.length > 1 && allIn(e.machzor)))) return hit('machzor', 6, Math.max(0, e.machzor.indexOf(q)));
  if (e.event && (e.event.includes(q) || (words.length > 1 && allIn(e.event)))) return hit('event', 6, Math.max(0, e.event.indexOf(q)));

  const lp = e.lyrics.indexOf(q);
  if (lp >= 0) return hit('lyrics', 7, lp, snippet(song.lyrics, words));
  if (words.length > 1 && allIn(`${e.name} ${e.makor} ${e.lyrics}`)) return hit('lyrics', 7, 100000, snippet(song.lyrics, words));

  const cands = [...e.nameWords, ...e.makorWords];
  if (words.every((w) => w.length >= 3) && cands.length) {
    let total = 0;
    for (const w of words) {
      const best = Math.min(...cands.map((c) => Math.min(editDistance(w, c), editDistance(w, c.slice(0, w.length)))));
      if (best > allowedTypos(w)) return null;
      total += best;
    }
    return hit('fuzzy', 8, total);
  }
  return null;
}

export function search(index, query) {
  return index.map((e) => rank(e, query)).filter(Boolean)
    .sort((a, b) => a.tier - b.tier || a.closeness - b.closeness || compareNames(a.song.name, b.song.name));
}

// ---------------------------------------------------------------- Hebrew years
export function hebrewYear(stored) {
  if (stored == null) return null;
  return stored < 3000 ? stored + 3760 : stored;
}
export function yearLetters(year) {
  let n = year % 1000; let s = '';
  for (const [l, v] of [['ת', 400], ['ש', 300], ['ר', 200], ['ק', 100]]) while (n >= v) { s += l; n -= v; }
  if (n === 15) s += 'טו'; else if (n === 16) s += 'טז';
  else {
    for (const [l, v] of [['צ', 90], ['פ', 80], ['ע', 70], ['ס', 60], ['נ', 50], ['מ', 40], ['ל', 30], ['כ', 20], ['י', 10]]) if (n >= v) { s += l; n -= v; }
    if (n > 0) s += 'אבגדהוזחט'[n - 1];
  }
  return s.length === 1 ? s + '׳' : s.slice(0, -1) + '״' + s.slice(-1);
}
/** "הכתרה · תשפ״ג" under the song name (like the Android app) */
export function subtitle(song, eventName, machzorName) {
  const year = hebrewYear(song.year);
  const parts = [];
  if (eventName) parts.push(eventName);
  if (year && !(eventName && /[״"]/.test(eventName))) parts.push(yearLetters(year));
  return parts.length ? parts.join(' · ') : (machzorName || '');
}

// ---------------------------------------------------------------- covers (same colors as Android)
const GRADIENTS = [
  ['#E8115B', '#7A0BC0'], ['#1E3264', '#4F8BFF'], ['#E91429', '#FF8A3D'], ['#148A08', '#0D3B2E'],
  ['#8D67AB', '#3D1E6D'], ['#DC148C', '#FFB86B'], ['#006450', '#29E5C2'], ['#BA5D07', '#5B1A00'],
  ['#477D95', '#1B2C3A'], ['#AF2896', '#2D46B9'], ['#27856A', '#B7F26B'], ['#503750', '#E13300'],
];
/** Java's String.hashCode, so a machzor gets the same colors as in the Android app */
export function javaHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}
export function coverColors(seed) {
  const n = GRADIENTS.length;
  return GRADIENTS[((javaHash(seed || 'none') % n) + n) % n];
}
export function initials(name) {
  const words = (name || '').split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean);
  return words.slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '♪';
}
/** the cover a song shows: its picture → its machzor's picture → its machzor's generated cover */
export function coverOf(song, machzorById) {
  if (song.imageFileId) return { title: song.name, seed: song.id, image: song.imageFileId };
  const m = machzorById[song.machzorId];
  if (!m) return { title: song.name, seed: song.id, image: '' };
  return { title: m.name, seed: m.id, image: m.imageFileId || '' };
}
export const driveUrl = (id) => (id ? `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t` : '');

export function formatDuration(ms) {
  if (!ms || ms <= 0) return '--:--';
  const t = Math.floor(ms / 1000), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
