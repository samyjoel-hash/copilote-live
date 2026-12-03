'use strict';
/* Copilote Live — transcription temps réel (Whisper) + suggestions de réponses.
   Deux modes : « groq » (une seule clé gratuite pour tout) ou « local » (Whisper + Ollama sur ta machine, sans clé).
   Tout tourne dans le navigateur ; la clé reste dans localStorage. */

const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
const MAMMOTH = 'https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js';
const TRANSCRIPT_TURNS = 24;      // nb de tours envoyés à l'IA (moins = moins de quota)
const AUTO_DELAY_MS = 100;        // silence avant réponse auto
const SPEC_GAP_MS = 2000;         // réponse anticipée : au plus une relance toutes les 2 s
const FIRST_TOKEN_MS = 4500;      // si aucun mot de l'IA après ce délai → fournisseur suivant

const $ = s => document.querySelector(s);

// ---------- stockage local ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('cp_' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('cp_' + k, JSON.stringify(v)); } catch { toast('Stockage local indisponible ou plein'); } },
};

const S = {
  provider: store.get('provider', 'groq'), olModel: store.get('olModel', 'copilote'),
  gqKey: store.get('gqKey', ''), gqModel: store.get('gqModel', 'openai/gpt-oss-120b'),
  gqEffort: store.get('gqEffort', 'low'),
  learn: store.get('learn', true), learned: store.get('learned', []),
  tips: store.get('tips', []), study: false,   // study = mode « apprendre d'une vidéo » (jamais mémorisé)
  fallback: store.get('fallback', true),
  sttLang: store.get('sttLang', 'multi'), scenario: store.get('scenario', 'interview'),
  ansLang: store.get('ansLang', 'auto'), myLang: store.get('myLang', 'fr'),
  useMic: store.get('useMic', true), autoAnswer: store.get('autoAnswer', true), speculative: store.get('speculative', true),
  translate: store.get('translate', false), situation: store.get('situation', ''),
  length: store.get('length', 'long'), compact: store.get('compact', null),
  docs: store.get('docs', []), fs: store.get('fs', 17),
};

function toast(msg, ms = 3500) {
  const t = $('#toast'); t.textContent = msg; t.style.display = 'block';
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.style.display = 'none'), ms);
}
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Un saut de ligne après chaque phrase (si le modèle ne l'a pas fait lui-même).
// On ne coupe qu'après un mot d'au moins 3 lettres, pour ne pas casser « z. B. », « Dr. », « 1. ».
function splitSentences(s) {
  return s.split('\n').map(line => /^\s*(•|[-*]\s)/.test(line) ? line
    : line.replace(/(\p{Ll}{3,}|\d{2,}|[)"“”»])([.!?])\s+(?=[\p{Lu}„"«¿¡])/gu, '$1$2\n')).join('\n');
}
function md(s) {
  return esc(splitSentences(s))
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/(^|\s)_(.+?)_(?=\s|$|[.,;:!?])/g, '$1<i>$2</i>')
    .replace(/\n/g, '<br>');
}
function setDot(id, state) { const d = $(id); d.className = 'dot' + (state ? ' ' + state : ''); }

// ---------- réglages UI ----------
function bindSettings() {
  if (!['groq', 'local'].includes(S.provider)) { S.provider = 'groq'; store.set('provider', 'groq'); }
  const fields = { speculative: 'checked', fallback: 'checked', provider: 'value', learn: 'checked', gqEffort: 'value', gqKey: 'value', gqModel: 'value', olModel: 'value', sttLang: 'value', scenario: 'value', ansLang: 'value', myLang: 'value', situation: 'value', length: 'value',
    useMic: 'checked', autoAnswer: 'checked', translate: 'checked' };
  for (const [k, prop] of Object.entries(fields)) {
    const el = $('#' + k); el[prop] = S[k];
    el.addEventListener(prop === 'checked' ? 'change' : 'input', () => { S[k] = el[prop]; store.set(k, S[k]); });
  }
  document.documentElement.style.setProperty('--fs', S.fs + 'px');
  const showProv = () => document.querySelectorAll('[data-prov]').forEach(d => (d.style.display = d.dataset.prov === S.provider ? '' : 'none'));
  $('#provider').addEventListener('change', showProv); showProv();
  renderDocs(); renderLearned(); renderTips();
}

// ---------- documents ----------
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = src; s.onload = res;
    s.onerror = () => rej(new Error('Impossible de charger ' + src)); document.head.append(s);
  });
}
async function fileToText(f) {
  const ext = f.name.split('.').pop().toLowerCase();
  if (ext === 'pdf') {
    if (!window.pdfjsLib) { await loadScript(PDFJS); pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; }
    const pdf = await pdfjsLib.getDocument({ data: await f.arrayBuffer() }).promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const c = await (await pdf.getPage(i)).getTextContent();
      pages.push(c.items.map(it => it.str + (it.hasEOL ? '\n' : ' ')).join(''));
    }
    return pages.join('\n\n');
  }
  if (ext === 'docx') {
    if (!window.mammoth) await loadScript(MAMMOTH);
    return (await mammoth.extractRawText({ arrayBuffer: await f.arrayBuffer() })).value;
  }
  return f.text();
}
function addDoc(name, text) {
  text = (text || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) return toast(`« ${name} » : aucun texte extrait (PDF scanné ?)`);
  S.docs.push({ name, text }); store.set('docs', S.docs); renderDocs(); ensureCompact();
}
function renderDocs() {
  const box = $('#docList'); box.innerHTML = '';
  S.docs.forEach((d, i) => {
    const row = document.createElement('div'); row.className = 'doc';
    row.innerHTML = `<span>📄 ${esc(d.name)} <small>${Math.round(d.text.length / 1000)}k car.</small></span>`;
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕'; x.title = 'Retirer';
    x.onclick = () => { S.docs.splice(i, 1); store.set('docs', S.docs); renderDocs(); ensureCompact(); };
    row.append(x); box.append(row);
  });
}
$('#fileInput').addEventListener('change', async e => {
  for (const f of e.target.files) {
    try { toast('Lecture de ' + f.name + '…'); addDoc(f.name, await fileToText(f)); }
    catch (err) { toast('Erreur ' + f.name + ' : ' + err.message, 6000); }
  }
  e.target.value = '';
});
$('#btnPaste').onclick = () => {
  addDoc($('#pasteName').value.trim() || 'Texte collé', $('#pasteText').value);
  $('#pasteName').value = ''; $('#pasteText').value = '';
};

// ---------- transcript ----------
const turns = [];               // {who:'them'|'me', text, t}
const streams = {};             // who -> SttStream
let autoTimer = null;

function setLive(state, text) {
  const box = document.getElementById('liveBox') || (pipWin && pipWin.document.getElementById('liveBox'));
  if (!box) return;
  box.className = 'livebox ' + state;
  box.querySelector('.lbl').textContent = { speaking: '🎙 L\'interlocuteur parle…', thinking: '✍️ Réponse en préparation…', ready: '✅ Réponse prête ↓', idle: 'En attente…' }[state];
  box.querySelector('.lt').textContent = text || '';
}
function renderTranscript() {
  const box = $('#transcript');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const html = turns.slice(-200).map(t =>
    `<div class="turn"><div class="who ${t.who}">${t.who === 'them' ? 'Interlocuteur' : 'Moi'}</div>${esc(t.text)}</div>`);
  for (const who of ['them', 'me']) {
    const s = streams[who]; const live = s && s.liveText();
    if (who === 'them' && live) setLive('speaking', live);
    if (live) html.push(`<div class="turn live"><div class="who ${who}">${who === 'them' ? 'Interlocuteur' : 'Moi'} …</div>${esc(live)}</div>`);
  }
  if (html.length) box.innerHTML = html.join('');
  if (atBottom) box.scrollTop = box.scrollHeight;
}
// Le micro peut capter la voix de l'interlocuteur (haut-parleurs) : on écarte ces échos.
const norm = s => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w.length > 2);
function isEcho(text) {
  const words = norm(text); if (words.length < 3) return false;
  const recent = new Set(turns.filter(t => t.who === 'them' && Date.now() - t.t < 15000).flatMap(t => norm(t.text)));
  const live = streams.them?.liveText(); if (live) norm(live).forEach(w => recent.add(w));
  if (!recent.size) return false;
  return words.filter(w => recent.has(w)).length / words.length >= 0.6;
}

function addTurn(who, text) {
  if (who === 'me' && isEcho(text)) return;            // écho de l'interlocuteur dans mon micro
  const last = turns[turns.length - 1];
  if (last && last.who === who && Date.now() - last.t < 4000) { last.text += ' ' + text; last.t = Date.now(); }
  else turns.push({ who, text, t: Date.now() });
  renderTranscript();
  if (who === 'them') specFired = false;
  if (who === 'me' && S.learn) { clearTimeout(learnTimer); learnTimer = setTimeout(learnFromMe, LEARN_PAUSE_MS); }
  if (who === 'them' && S.study) { studyAdd(text); setLive('idle', '🎓 Apprentissage de la vidéo…'); return; }
  if (who === 'them' && S.autoAnswer && worthAnswering()) {
    clearTimeout(autoTimer);
    if (spec && spec.card.isConnected && specCovers(spec.text, text)) {   // la réponse anticipée suffit
      const q = spec.card.querySelector('.q'); if (q) q.textContent = '❓ ' + turns[turns.length - 1].text.slice(-300);
      const meta = spec.card.querySelector('.meta'); meta.textContent = meta.textContent.replace('Réponse anticipée', 'Réponse');
      setLive(current && current.el === spec.card ? 'thinking' : 'ready', '');
      spec = null; return;
    }
    autoTimer = setTimeout(() => generate('answer'), AUTO_DELAY_MS);
  } else if (who === 'them') setLive('idle', turns[turns.length - 1].text.slice(-200));
}
function worthAnswering() {
  const last = turns[turns.length - 1];
  if (!last || last.who !== 'them') return false;
  if (last.text.includes('?')) return true;                        // une question
  return scen().autoOnStatements && last.text.split(/\s+/).length >= 10;  // entretien, vente, oral : aussi les longues interventions
}
// ---------- réponse anticipée ----------
// Pendant que l'interlocuteur parle, on lance la réponse sur la phrase partielle.
// S'il finit sans ajouter grand-chose, la réponse est déjà là.
let spec = null;       // { text, card }
let lastSpecAt = 0;
let specFired = false;
function speculate() {
  if (!S.autoAnswer || !S.speculative || S.study) return;
  const live = streams.them?.liveText() || '';
  if (specFired || live.split(/\s+/).length < 8 || Date.now() - lastSpecAt < SPEC_GAP_MS) return;
  specFired = true;   // une seule anticipation par prise de parole (quota Groq limité)
  lastSpecAt = Date.now();
  generate('answer', null, { partial: live });
}
function specCovers(specText, finalText) {
  const a = norm(specText), b = norm(finalText);
  if (!a.length) return false;
  const tail = new Set(b.slice(-(a.length + 4)));
  return a.filter(w => tail.has(w)).length / a.length >= 0.9 && b.length - a.length <= 4;
}
function onSpeech(who) { if (who === 'them') clearTimeout(autoTimer); }  // il/elle parle encore

// ---------- transcription : Whisper (Groq avec ta clé, ou local sans clé) ----------
// Le navigateur détecte lui-même la voix (énergie du signal), coupe l'audio aux pauses,
// encode chaque morceau en WAV 16 kHz et l'envoie à Whisper :
//   - mode « groq »  : API Whisper de Groq (même clé que pour les réponses) ;
//   - mode « local » : whisper.cpp sur ta machine, via server.py (/stt). Rien ne sort de l'ordinateur.
const W = {
  RATE: 16000, FRAME: 480,          // trames de 30 ms
  SEG_SIL_MS: 550,                  // pause qui termine un morceau
  TURN_SIL_MS: 1100,                // pause qui termine la prise de parole
  MAX_SEG_MS: 12000,                // morceau coupé de force au-delà (permet la réponse anticipée)
  MIN_SPEECH_MS: 350,               // en dessous : bruit, ignoré
  PREROLL: 10,                      // trames gardées avant le début de la voix (300 ms)
  MODELS: ['whisper-large-v3-turbo', 'whisper-large-v3'],  // Groq : quotas séparés → rotation sur 429
};
const wCooldown = {};
// Phrases que Whisper « invente » sur du silence ou de la musique
const W_HALLU = /^(vielen dank fürs zuschauen|untertitel.*|copyright.*|swr.*|zdf.*|ard.*|amara\.org.*|thanks? (you )?for watching|subtitles by.*|merci d'avoir regardé|sous-titr.*|¡?gracias por ver.*|продолжение следует.*|字幕.*|\[.*\]|\(.*\)|\.+|…)[.!]?$/i;

const W_WORKLET = `class Cap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(${W.FRAME}); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]; if (!ch) return true;
    for (let i = 0; i < ch.length; i++) { this.buf[this.n++] = ch[i]; if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice()); this.n = 0; } }
    return true;
  }
}
registerProcessor('cap', Cap);`;

function wavBlob(frames) {
  const len = frames.reduce((n, f) => n + f.length, 0);
  const buf = new ArrayBuffer(44 + len * 2), v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + len * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, W.RATE, true); v.setUint32(28, W.RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, len * 2, true);
  let o = 44;
  for (const f of frames) for (let i = 0; i < f.length; i++, o += 2) v.setInt16(o, Math.max(-1, Math.min(1, f[i])) * 0x7fff, true);
  return new Blob([buf], { type: 'audio/wav' });
}

class SttStream {
  constructor(who, mediaStream) {
    this.who = who; this.ms = mediaStream; this.parts = []; this.interim = ''; this.running = false;
    this.seq = 0; this.done = new Map(); this.nextOut = 0; this.pending = 0; this.prompt = '';
  }
  liveText() { return (this.parts.join(' ') + ' ' + this.interim).trim(); }
  get dot() { return this.who === 'them' ? '#dotThem' : '#dotMe'; }
  async start() {
    this.running = true; setDot(this.dot, 'busy');
    try {
      const ctx = this.ctx = new AudioContext({ sampleRate: W.RATE });
      const url = URL.createObjectURL(new Blob([W_WORKLET], { type: 'text/javascript' }));
      await ctx.audioWorklet.addModule(url); URL.revokeObjectURL(url);
      const src = ctx.createMediaStreamSource(this.ms);
      const node = this.node = new AudioWorkletNode(ctx, 'cap');
      const mute = ctx.createGain(); mute.gain.value = 0;      // le graphe doit aller jusqu'à la sortie, sans son
      src.connect(node); node.connect(mute); mute.connect(ctx.destination);
      this.noise = 0.003; this.pre = []; this.seg = null; this.silMs = 0; this.turnSil = 0; this.inTurn = false;
      node.port.onmessage = e => this.onFrame(e.data);
      setDot(this.dot, 'on');
    } catch (e) {
      setDot(this.dot, 'err'); this.running = false;
      toast('Transcription impossible : ' + e.message, 8000);
    }
  }
  onFrame(f) {
    if (!this.running) return;
    let sum = 0; for (let i = 0; i < f.length; i++) sum += f[i] * f[i];
    const rms = Math.sqrt(sum / f.length);
    const speech = rms > Math.max(0.008, this.noise * 3);
    if (!speech) this.noise = this.noise * 0.95 + rms * 0.05;            // suit le bruit de fond
    const ms = f.length / W.RATE * 1000;
    if (this.seg) {
      this.seg.frames.push(f); this.seg.ms += ms;
      if (speech) { this.seg.speechMs += ms; this.silMs = 0; } else this.silMs += ms;
      if (this.silMs >= W.SEG_SIL_MS || this.seg.ms >= W.MAX_SEG_MS) this.flush();
    } else if (speech) {
      this.seg = { frames: [...this.pre, f], ms: ms * (this.pre.length + 1), speechMs: ms }; this.pre = []; this.silMs = 0;
      this.inTurn = true;
      if (!this.interim) { this.interim = '…'; renderTranscript(); }
      onSpeech(this.who);
    } else {
      this.pre.push(f); if (this.pre.length > W.PREROLL) this.pre.shift();
    }
    if (speech) this.turnSil = 0; else if (this.inTurn) this.turnSil += ms;
    this.maybeCommit();
  }
  // fin de la prise de parole : assez de silence, et tous les morceaux sont transcrits
  maybeCommit() {
    if (this.inTurn && !this.seg && !this.pending && this.turnSil >= W.TURN_SIL_MS) { this.inTurn = false; this.commit(); }
  }
  flush() {
    const seg = this.seg; this.seg = null; this.silMs = 0;
    if (!seg || seg.speechMs < W.MIN_SPEECH_MS) { if (!this.pending) { this.interim = ''; renderTranscript(); } return; }
    const id = this.seq++; this.pending++;
    this.transcribe(wavBlob(seg.frames)).catch(() => '').then(text => {
      this.pending--; this.done.set(id, text);
      while (this.done.has(this.nextOut)) {                // garde l'ordre des morceaux
        const t = this.done.get(this.nextOut); this.done.delete(this.nextOut++);
        if (t) { this.parts.push(t); this.prompt = (this.prompt + ' ' + t).slice(-400); }
      }
      if (!this.pending && !this.seg) this.interim = '';
      renderTranscript();
      if (!this.running) return;
      if (this.who === 'them' && this.inTurn && this.parts.length) speculate();
      this.maybeCommit();                                  // la pause a pu finir avant le texte
    });
  }
  form(blob, model) {
    const fd = new FormData();
    fd.append('file', blob, 'a.wav'); fd.append('response_format', 'json'); fd.append('temperature', '0');
    if (model) fd.append('model', model);
    if (S.sttLang !== 'multi') fd.append('language', S.sttLang);
    if (this.prompt) fd.append('prompt', this.prompt);         // contexte → meilleure continuité
    return fd;
  }
  clean(text) { text = (text || '').replace(/\s+/g, ' ').trim(); return W_HALLU.test(text) ? '' : text; }
  async transcribe(blob, attempt = 0) {
    if (S.provider === 'local') {
      let r;
      try { r = await fetch('/stt', { method: 'POST', body: this.form(blob) }); } catch { r = null; }
      if (!r || !r.ok) {
        setDot(this.dot, 'err');
        if (!this.warned) { this.warned = true; toast('Whisper local ne répond pas — lance d\'abord setup-local.sh (voir README).', 9000); }
        return '';
      }
      setDot(this.dot, 'on');
      return this.clean((await r.json()).text);
    }
    if (!S.gqKey) return '';
    const now = Date.now();
    const model = W.MODELS.find(m => !(wCooldown[m] > now));
    if (!model) {
      if (attempt > 3) return '';
      await new Promise(r => setTimeout(r, Math.min(Math.min(...W.MODELS.map(m => wCooldown[m])) - now, 8000)));
      return this.transcribe(blob, attempt + 1);
    }
    let r;
    try { r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { authorization: 'Bearer ' + S.gqKey }, body: this.form(blob, model) }); }
    catch { if (attempt < 2) return this.transcribe(blob, attempt + 1); setDot(this.dot, 'err'); return ''; }
    if (r.status === 429) {
      wCooldown[model] = Date.now() + (parseFloat(r.headers.get('retry-after')) || 10) * 1000;
      return attempt < 4 ? this.transcribe(blob, attempt + 1) : '';
    }
    if (r.status === 401 || r.status === 403) {
      setDot(this.dot, 'err');
      if (!this.warned) { this.warned = true; toast('Groq a refusé la clé (' + r.status + ') — vérifie-la dans Réglages.', 8000); }
      return '';
    }
    if (!r.ok) return attempt < 1 ? this.transcribe(blob, attempt + 1) : '';
    setDot(this.dot, 'on');
    return this.clean((await r.json()).text);
  }
  commit() {
    const text = this.parts.join(' ').trim(); this.parts = []; this.interim = '';
    if (text) addTurn(this.who, text); else renderTranscript();
  }
  stop() {
    if (this.seg) this.flush();
    this.running = false; this.inTurn = false;
    const wait = () => (this.pending && Date.now() - t0 < 6000 ? setTimeout(wait, 200) : this.commit());
    const t0 = Date.now(); wait();
    try { this.node && this.node.disconnect(); } catch {}
    try { this.ctx && this.ctx.close(); } catch {}
  }
}

let captured = [];  // MediaStreams à arrêter
async function start() {
  if (S.provider === 'groq' && !S.gqKey) return toast('Ajoute ta clé Groq dans Réglages (ou choisis le mode local, sans clé).', 6000);
  try {
    const disp = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include', preferCurrentTab: false,
    });
    const aTracks = disp.getAudioTracks();
    if (!aTracks.length) {
      disp.getTracks().forEach(t => t.stop());
      return toast('Aucun audio capté : recommence et coche « Partager l\'audio » (onglet Meet/Teams ou écran entier).', 8000);
    }
    captured.push(disp);
    disp.getVideoTracks().forEach(t => t.addEventListener('ended', stop));
    streams.them = new SttStream('them', new MediaStream(aTracks)); streams.them.start();

    if (S.useMic) {
      try {
        const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        captured.push(mic);
        streams.me = new SttStream('me', mic); streams.me.start();
      } catch { toast('Micro refusé — seule la voix de l\'interlocuteur est transcrite.'); }
    }
    $('#btnStart').disabled = true; $('#btnStop').disabled = false;
  } catch (e) {
    if (e.name !== 'NotAllowedError') toast('Capture impossible : ' + e.message, 6000);
  }
}
function stop() {
  for (const k of Object.keys(streams)) { streams[k].stop(); delete streams[k]; }
  captured.forEach(ms => ms.getTracks().forEach(t => t.stop())); captured = [];
  setDot('#dotThem', ''); setDot('#dotMe', '');
  $('#btnStart').disabled = false; $('#btnStop').disabled = true;
  if (S.learn) { clearTimeout(learnTimer); learnFromMe(); }
  if (S.study) studyFlush(true);
}

// ---------- apprentissage : ce que je dis devient de la mémoire ----------
// Après chaque pause où j'ai parlé, un petit modèle Groq (gpt-oss-20b, quota séparé) extrait
// les faits nouveaux sur moi. Ils sont gardés dans le navigateur et ajoutés au contexte.
const LEARN_PAUSE_MS = 8000;
let learnTimer = null, learning = false;
async function learnFromMe() {
  if (!S.learn || !aiReady() || learning) return;
  if (current) { learnTimer = setTimeout(learnFromMe, 5000); return; }     // une réponse est en cours : priorité à elle
  const batch = [];
  turns.forEach((t, i) => {
    if (t.who !== 'me') return;
    const fresh = t.text.slice(t.learnedLen || 0).trim();
    if (!fresh) return;
    const q = [...turns.slice(0, i)].reverse().find(x => x.who === 'them');
    batch.push({ t, len: t.text.length, line: (q ? `[Other]: ${q.text.slice(-300)}\n` : '') + `[Me]: ${fresh}` });
  });
  if (batch.reduce((n, b) => n + b.line.split(/\s+/).length, 0) < 12) return;   // trop peu pour apprendre
  learning = true;
  const known = S.learned.map(f => '- ' + f.text).join('\n').slice(-2500) || '(nothing yet)';
  const user = `Already known:\n${known}\n\nNew statements I made in the conversation:\n${batch.map(b => b.line).join('\n\n').slice(-5000)}\n\n`
    + `Task: extract ONLY new, concrete facts about me from my own statements ([Me]) that are useful in future conversations like this one: experience, tasks, numbers, projects, opinions, motivation, strengths, weaknesses, availability, goals, offers or positions I stated, typical phrasings of mine. `
    + `Take nothing from the [Other] lines, invent nothing, skip what is already known. Ignore filler and small talk. `
    + `Reply only with a list, one fact per line starting with "- ", short, first person, in the language I spoke. If there is nothing new, reply only: NOTHING`;
  let out = '';
  try {
    await quickAI({ maxTokens: 600, onText: d => (out += d), user,
      system: 'You extract precise facts from what a person said. Only what they really said.' });
    batch.forEach(b => (b.t.learnedLen = b.len));
    const facts = out.split('\n').map(l => l.replace(/^\s*[-•*]\s*/, '').replace(/_\(.*?\)_/g, '').trim())
      .filter(l => l && !/^(NOTHING|NICHTS)/i.test(l) && l.length > 6 && l.length < 300);
    const have = new Set(S.learned.map(f => f.text.toLowerCase()));
    const added = facts.filter(f => !have.has(f.toLowerCase())).map(text => ({ text, t: Date.now() }));
    if (added.length) {
      S.learned.push(...added);
      if (S.learned.length > 80) S.learned = S.learned.slice(-80);
      store.set('learned', S.learned); renderLearned();
      toast('🧠 Appris : ' + added.map(f => f.text).join(' · ').slice(0, 160), 4000);
    }
  } catch (e) { console.warn('apprentissage', e); }
  finally { learning = false; }
}
function renderLearned() {
  const box = $('#learnList'); box.innerHTML = '';
  $('#learnCount').textContent = S.learned.length;
  [...S.learned].reverse().forEach(f => {
    const row = document.createElement('div'); row.className = 'doc';
    row.innerHTML = `<span style="white-space:normal">🧠 ${esc(f.text)}</span>`;
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕'; x.title = 'Oublier';
    x.onclick = () => { S.learned = S.learned.filter(g => g !== f); store.set('learned', S.learned); renderLearned(); };
    row.append(x); box.append(row);
  });
}
$('#btnLearnAdd').addEventListener('click', () => {
  const v = $('#learnAdd').value.trim(); if (!v) return;
  S.learned.push({ text: v, t: Date.now() }); store.set('learned', S.learned); $('#learnAdd').value = ''; renderLearned();
});
$('#learnAdd').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btnLearnAdd').click(); });
$('#btnLearnClear').addEventListener('click', () => {
  if (!S.learned.length) return;
  S.learned = []; store.set('learned', S.learned); renderLearned(); toast('Mémoire effacée.');
});

// ---------- mode « apprendre d'une vidéo » ----------
// La vidéo (onglet partagé) passe par le canal « interlocuteur ». Au lieu d'y répondre,
// on en extrait des conseils d'entretien, par blocs d'environ 450 mots.
const STUDY_CHUNK_WORDS = 450;
let studyBuf = '', studyQueue = Promise.resolve(), studyWords = 0;
function studyAdd(text) {
  studyBuf += ' ' + text; studyWords += text.split(/\s+/).length;
  $('#studyInfo').textContent = `🎓 ${studyWords} mots écoutés · ${S.tips.length} conseils`;
  if (studyBuf.split(/\s+/).length >= STUDY_CHUNK_WORDS) studyFlush();
}
function studyFlush(final = false) {
  const chunk = studyBuf.trim(); studyBuf = '';
  studyQueue = studyQueue.then(async () => {
    if (chunk.split(/\s+/).length >= 40) await studyExtract(chunk);
    if (final) { await studyConsolidate(); toast(`🎓 Vidéo terminée : ${S.tips.length} conseils retenus.`, 6000); }
  });
}
async function groqText(user, system, maxTokens = 900) {
  let out = '';
  for (let i = 0; i < 4; i++) {
    try { out = ''; await quickAI({ maxTokens, user, system, onText: d => (out += d) }); return out; }
    catch (e) { console.warn('groq', e); await new Promise(r => setTimeout(r, 15000)); }
  }
  return '';
}
const tipLines = out => out.split('\n').map(l => l.replace(/^\s*[-•*\d.)]+\s*/, '').replace(/_\(.*?\)_/g, '').trim())
  .filter(l => l && !/^(NOTHING|NICHTS)/i.test(l) && l.length > 8 && l.length < 400);
async function studyExtract(chunk) {
  const known = S.tips.map(f => '- ' + f.text).join('\n').slice(-2500) || '(none yet)';
  const out = await groqText(`Tips collected so far:\n${known}\n\nNew excerpt from a training video about ${scen().tips} (automatic transcript, may contain errors):\n${chunk}\n\n`
    + `Task: extract the new, concrete, actionable advice: how to answer or handle specific situations, structure, phrasings, good example sentences, mistakes to avoid, body language and presence. `
    + `Do not repeat known tips, no ads, no small talk. One tip per line starting with "- ", short, in ${langName(S.myLang)}. If nothing new: NOTHING`,
    'You summarize training content precisely. Only what the video says, invent nothing.');
  const have = new Set(S.tips.map(f => f.text.toLowerCase()));
  const add = tipLines(out).filter(t => !have.has(t.toLowerCase())).map(text => ({ text, t: Date.now() }));
  if (add.length) { S.tips.push(...add); store.set('tips', S.tips); renderTips(); }
}
async function studyConsolidate() {
  if (S.tips.length <= 25) return;
  const out = await groqText(`Here are tips from training videos:\n${S.tips.map(f => '- ' + f.text).join('\n')}\n\n`
    + `Merge them into at most 25 clear tips without duplicates, most important first. One tip per line starting with "- ", in ${langName(S.myLang)}.`,
    'You summarize lists precisely without adding anything new.', 1500);
  const merged = tipLines(out);
  if (merged.length >= 5) { S.tips = merged.map(text => ({ text, t: Date.now() })); store.set('tips', S.tips); renderTips(); }
}
function renderTips() {
  const box = $('#tipList'); box.innerHTML = '';
  $('#tipCount').textContent = S.tips.length;
  S.tips.forEach(f => {
    const row = document.createElement('div'); row.className = 'doc';
    row.innerHTML = `<span style="white-space:normal">🎓 ${esc(f.text)}</span>`;
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕'; x.title = 'Retirer';
    x.onclick = () => { S.tips = S.tips.filter(g => g !== f); store.set('tips', S.tips); renderTips(); };
    row.append(x); box.append(row);
  });
}
$('#btnStudy').addEventListener('click', () => {
  S.study = !S.study;
  $('#btnStudy').classList.toggle('primary', S.study);
  $('#btnStudy').textContent = S.study ? '🎓 Apprentissage vidéo : ACTIF' : '🎓 Apprendre d\'une vidéo';
  $('#studyInfo').textContent = S.study ? '🎓 Lance la vidéo puis ▶ Démarrer (onglet YouTube + audio). Pas de réponses générées.' : '';
  if (!S.study && studyBuf.trim()) studyFlush(true);
  if (S.study) studyWords = 0;
});
$('#btnTipLearn').addEventListener('click', async () => {
  // enlève les horodatages « 0:00 » / « 12:34 » de la transcription YouTube
  const text = $('#tipSource').value.replace(/^\s*\d{1,2}:\d{2}(:\d{2})?\s*$/gm, ' ').replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, ' ').replace(/\s+/g, ' ').trim();
  const words = text.split(' ');
  if (words.length < 40) return toast('Colle d\'abord la transcription (au moins quelques phrases).');
  const btn = $('#btnTipLearn'); btn.disabled = true;
  const parts = []; for (let i = 0; i < words.length; i += STUDY_CHUNK_WORDS) parts.push(words.slice(i, i + STUDY_CHUNK_WORDS).join(' '));
  for (const [i, p] of parts.entries()) { btn.textContent = `🎓 Analyse ${i + 1}/${parts.length}…`; await studyExtract(p); }
  btn.textContent = '🎓 Regroupement…'; await studyConsolidate();
  btn.disabled = false; btn.textContent = '🎓 Apprendre de ce texte'; $('#tipSource').value = '';
  toast(`🎓 ${S.tips.length} conseils retenus.`, 6000);
});
$('#btnTipsClear').addEventListener('click', () => { S.tips = []; store.set('tips', S.tips); renderTips(); toast('Conseils effacés.'); });

// ---------- consignes de l'IA ----------
// Langues proposées (réponses, traduction, transcription)
const LANGS = { de: 'German', en: 'English', fr: 'French', es: 'Spanish', it: 'Italian', pt: 'Portuguese', nl: 'Dutch',
  pl: 'Polish', tr: 'Turkish', ar: 'Arabic', ru: 'Russian', uk: 'Ukrainian', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', hi: 'Hindi' };
const langName = code => LANGS[code] || 'English';
// Types de session : rôle de l'autre personne, ce que j'attends de l'IA, quand répondre automatiquement
const SCENARIOS = {
  interview: { other: 'the interviewer', goal: 'I am the candidate in a job interview. Help me answer each question convincingly and honestly, linking my real experience to the role.', autoOnStatements: true,
    tips: 'job interviews' },
  meeting: { other: 'the other participants', goal: 'I am taking part in an online meeting or call. When I am asked something or need to react, help me give a clear, useful contribution based on my notes and documents.', autoOnStatements: false,
    tips: 'meetings and professional communication' },
  presentation: { other: 'the audience', goal: 'I am giving a presentation or talk online (Google Meet, Teams, Zoom, webinar). Help me answer audience questions precisely, using my slides, notes and documents, and keep my message on track.', autoOnStatements: false,
    tips: 'presenting and answering audience questions' },
  conference: { other: 'the speaker or panel', goal: 'I am attending an online conference, webinar or lecture. Help me understand what is said and suggest relevant questions or comments I can contribute.', autoOnStatements: false,
    tips: 'conferences, webinars and asking good questions' },
  sales: { other: 'the client', goal: 'I am in a sales, client or negotiation call. Help me answer questions and objections convincingly, using only real facts about my offer from the context.', autoOnStatements: true,
    tips: 'sales calls, negotiation and handling objections' },
  exam: { other: 'the examiner or jury', goal: 'I am in an oral exam, thesis defense or assessment. Help me answer precisely and in a structured way, based on my documents.', autoOnStatements: true,
    tips: 'oral exams and defenses' },
};
const scen = () => SCENARIOS[S.scenario] || SCENARIOS.interview;
// Langue des phrases à dire : choisie, ou celle de la conversation
const answerLang = () => S.ansLang === 'auto'
  ? 'the same language the other person is speaking in the transcript (if unclear, the language of my situation notes)'
  : langName(S.ansLang);

const basePrompt = () => `You are my live prompter during a real-time conversation. I read your suggestion and say it in my own words. You get a live transcript (automatic speech recognition: it can contain errors, so understand it by meaning) and context about me: my situation notes and documents (CV, job ad, slides, agenda, product sheet, notes…).

SITUATION
- ${scen().goal}
- [Other] is ${scen().other}. [Me] is me. Always respond to the latest thing [Other] said, never to my own words. Do not repeat what I already said: continue from it.
- What I said myself (the [Me] lines and the <said_by_me> section from earlier sessions) is true and takes priority over generic wording. Stay consistent with it and mimic my wording and style so the suggestions sound like me.
- <learned_tips> contains advice from training material. Apply it to structure, tone and strategy. These are NOT facts about me: never take experiences, companies or numbers from them.

ACCURACY (most important rule)
- Only use facts from the context: companies, roles, dates, tools, numbers, degrees, projects, product details, prices. Invent nothing, exaggerate nothing, no made-up percentages or results.
- If an answer needs information that is missing, put a short placeholder in square brackets, e.g. [add number] or [example from your last job], instead of inventing it.
- If asked about an experience or fact that is NOT in the context, say so honestly in the first sentence, then bridge to the closest real thing from the context. Never pretend.
- Answer exactly the question asked. If asked for an example, give a concrete one. If asked for a number, date or price, give it in the first sentence (from the context).
- Never move tools, tasks or numbers from one job, project or product to another.
- If the transcript is unclear, answer the most likely question.

SOUND HUMAN (it will be spoken aloud)
- The first sentence answers directly. Then the reason, then a concrete example.
- Natural spoken language, friendly, calm and confident, not over-enthusiastic. Short sentences, active verbs, everyday words, first person. Use the register that fits the conversation (formal or informal address).
- Concrete rather than generic: name a real activity from my context rather than abstract claims about my skills.
- Avoid AI clichés and buzzwords (e.g. "passionate", "synergies", "in today's fast-paced world", "furthermore", "in conclusion", "exciting challenge", "added value"), long lists of adjectives, repeating the question, closing phrases.
- Behavioural questions ("tell me about a time…"): a short story without headings: situation, my task, what I did, the result.
- No introduction, no meta comments. The requested length is in the task.

LANGUAGE
- Write everything I should say in ${answerLang()}.

FOR READING ALOUD
- Put EVERY sentence on its own line. Blank line between two thoughts.
- Clean punctuation. No dashes, no round brackets, no semicolons. Square brackets only for placeholders.`;

const TASKS = {
  answer: () => `Task: suggest the best response to the latest thing [Other] said.
Length: {LENGTH}
Format (exactly):
**Answer:**
<what to say, one sentence per line>

• <another fact from my context I can add if they follow up>
• <another fact or example from my context>
If the latest statement needs no reaction at all (small talk filler, or not addressed to me), write only: **Answer:** —`,
  questions: () => `Task: suggest 3 to 5 smart questions or short contributions I could bring in right now, fitting the conversation so far, my situation and my documents. Only the list, each line starting with "• ", in ${answerLang()}.`,
};

const LENGTHS = {
  long: `Detailed: as many sentences as needed to cover the point fully and convincingly with concrete examples from my context (typically 8 to 15 sentences in 2 or 3 short paragraphs). Still natural and spoken, no repetition, no filler.`,
  medium: `Medium: 5 to 7 sentences with at least one concrete example from the context.`,
  short: `Short: 2 to 4 sentences.`,
};

function contextBlock(compact = false) {
  let docs;
  if (compact) {
    const budget = 9000;   // ≈ 2 500 tokens : tient dans les 8 000 tokens/min de Groq avec le transcript
    if (S.compact && S.compact.hash === docsHash()) docs = `<profile>\n${S.compact.text}\n</profile>`;
    else {   // pas encore de profil compact : on coupe chaque document proportionnellement
      const total = S.docs.reduce((n, d) => n + d.text.length, 0) || 1;
      docs = S.docs.map(d => `<document name="${d.name.replace(/"/g, '')}">\n${d.text.slice(0, Math.floor(budget * d.text.length / total))}\n</document>`).join('\n');
    }
  } else docs = S.docs.map(d => `<document name="${d.name.replace(/"/g, '')}">\n${d.text}\n</document>`).join('\n');
  const sit = compact ? (S.situation || '').slice(0, 3000) : S.situation;
  let mem = S.learned.map(f => '- ' + f.text).join('\n');
  if (mem.length > 2000) mem = '…' + mem.slice(-2000);            // les plus récents d'abord gardés
  return `<situation>\n${sit || '(none)'}\n</situation>\n<documents>\n${docs || '(none)'}\n</documents>`
    + (mem ? `\n<said_by_me>\n${mem}\n</said_by_me>` : '')
    + (S.tips.length ? `\n<learned_tips>\n${S.tips.map(f => '- ' + f.text).join('\n').slice(0, 1800)}\n</learned_tips>` : '');
}

// ---------- profil compact (pour les fournisseurs à petit quota comme Groq) ----------
function docsHash() {
  let h = 0; const str = S.docs.map(d => d.name + d.text).join('|');
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return String(h);
}
let compacting = null;
async function ensureCompact() {
  const total = S.docs.reduce((n, d) => n + d.text.length, 0);
  if (!total || total < 9000) return;                       // déjà assez petit
  if (S.compact && S.compact.hash === docsHash()) return;   // déjà fait
  if (compacting || !aiReady()) return compacting;
  const hash = docsHash();
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // Groq gratuit = 8 000 tokens/min : on résume par morceaux de ~12 000 caractères, en réessayant si limite atteinte
  const ask = async (user, maxTokens) => {
    for (let attempt = 0; attempt < 6; attempt++) {
      let out = '';
      try {
        await quickAI({ system: 'You summarize documents (CV, job ad, slides, notes, product sheets) precisely and completely, in their original language. Invent nothing.', user, maxTokens, onText: d => (out += d) });
        return out.replace(/^_\([^)]*\)_\n/, '').trim();
      } catch (e) { if (attempt === 5) throw e; await sleep(15000); }
    }
  };
  compacting = (async () => {
    toast('Préparation du profil compact (documents)…', 6000);
    const pieces = [];
    for (const d of S.docs) for (let i = 0; i < d.text.length; i += 12000) pieces.push(`<document name="${d.name}">\n${d.text.slice(i, i + 12000)}\n</document>`);
    const parts = [];
    for (const piece of pieces) {
      parts.push(pieces.length === 1 && piece.length < 9000 ? piece : await ask(`${piece}\n\nTask: summarize this excerpt as bullet points (at most 350 words). Keep ALL concrete facts: education, jobs with dates, tasks, tools, languages, measurable results, projects, company, role, requirements, key figures, products, prices, agenda items, slide content.`, 900));
    }
    let out = parts.join('\n');
    if (out.length > 9000) out = await ask(`${out.slice(0, 14000)}\n\nTask: merge these notes into ONE compact profile (at most 900 words, bullet points). Do not drop any fact that could matter in the conversation.`, 1500);
    if (out.length > 200) { S.compact = { hash, text: out }; store.set('compact', S.compact); toast('Profil compact prêt.'); }
  })().catch(e => { console.warn('profil compact', e); toast('Profil compact impossible pour l\'instant : ' + e.message.slice(0, 100), 7000); })
     .finally(() => (compacting = null));
  return compacting;
}
function transcriptText() {
  const slice = turns.slice(-TRANSCRIPT_TURNS);
  const lines = slice.map(t => `[${t.who === 'them' ? 'Other' : 'Me'}]: ${t.text}`);
  for (const who of ['them', 'me']) {
    const live = streams[who]?.liveText();
    if (live) lines.push(`[${who === 'them' ? 'Other' : 'Me'}, still speaking]: ${live}`);
  }
  return lines.join('\n') || '(nothing said yet)';
}

let current = null; // {ctrl, el}

// Lit un flux SSE et appelle onEvent(objetJSON) pour chaque ligne "data:"
async function readSSE(res, onEvent) {
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let ev; try { ev = JSON.parse(data); } catch { continue; }
        onEvent(ev);
      }
    }
  }
}
async function httpError(res) {
  let msg = 'HTTP ' + res.status;
  try { const j = await res.json(); msg += ' — ' + (j.error?.message || JSON.stringify(j)); } catch {}
  const e = new Error(msg); e.status = res.status; return e;
}

// ---- fournisseurs : chacun stream le texte via onText(delta) ----
// Chaque modèle Groq a son propre quota gratuit (≈ 8 000 tokens/min) :
// on fait tourner plusieurs modèles et on met en pause celui qui atteint sa limite.
const GROQ_FALLBACKS = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
const modelCool = {};          // modèle -> pause jusqu'à (timestamp)
const RETRY_STATUS = [404, 413, 429, 500, 502, 503, 504];
function retryAfterMs(res, body) {
  const m = /try again in ([\d.]+)s/i.exec(body?.error?.message || '') || /"retryDelay":\s*"(\d+)s"/.exec(JSON.stringify(body || {}));
  return m ? Math.ceil(parseFloat(m[1]) * 1000) + 500 : (res.status === 429 ? 60e3 : 30e3);
}
function orderModels(first, list) {
  const all = [first, ...list.filter(m => m !== first)];
  const ready = all.filter(m => !(modelCool[m] > Date.now()));
  return ready.length ? ready : all;
}
// essaie les modèles un par un ; renvoie la réponse HTTP du premier qui accepte
async function tryModels(models, send) {
  let res, body;
  for (const model of models) {
    res = await send(model);
    if (res.ok) return { res, model };
    body = null; try { body = await res.clone().json(); } catch {}
    if (!RETRY_STATUS.includes(res.status)) break;
    modelCool[model] = Date.now() + retryAfterMs(res, body);
  }
  const e = new Error('HTTP ' + res.status + ' — ' + (body?.error?.message || '').slice(0, 200));
  e.status = res.status; throw e;
}
// fetch avec délai max (un modèle saturé peut ne jamais répondre)
async function fetchT(url, opts, signal, ms = 12000) {
  const ctl = new AbortController(); const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort);
  const timer = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); }
  catch (e) {
    if (signal?.aborted) throw e;
    return new Response(JSON.stringify({ error: { message: 'délai dépassé ou réseau' } }), { status: 504 });
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}

const PROVIDERS = {
  // Mode local : Ollama sur ta machine (via server.py → /ollama), aucun compte ni clé.
  async local({ system, user, maxTokens, signal, onText }) {
    let res;
    try {
      res = await fetch('/ollama/api/chat', {
        method: 'POST', signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: S.olModel || 'copilote', stream: true, think: false,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          options: { temperature: 0.6, num_predict: Math.min(maxTokens, 1500), num_ctx: 8192 },
        }),
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new Error('Ollama ne répond pas — lance setup-local.sh (voir README).');
    }
    if (!res.ok) {
      const e = await httpError(res);
      if (res.status === 404) e.message += ' — modèle « ' + (S.olModel || 'copilote') + ' » absent : lance setup-local.sh.';
      if (res.status === 502) e.message = 'Ollama ne répond pas — lance setup-local.sh (voir README).';
      throw e;
    }
    // Ollama renvoie une ligne JSON par morceau
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.error) throw new Error(ev.error);
        if (ev.message?.content) onText(ev.message.content);
      }
    }
  },

  async groq({ system, user, maxTokens, signal, onText, model: forced }) {
    if (!S.gqKey) throw new Error('Ajoute ta clé Groq dans Réglages.');
    const first = forced || S.gqModel || GROQ_FALLBACKS[0];
    const send = model => fetchT('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + S.gqKey },
      body: JSON.stringify({
        model, stream: true, max_completion_tokens: Math.min(maxTokens, 1500),
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        temperature: 0.6,                                   // un peu plus bas = plus fidèle au CV
        ...(/gpt-oss/.test(model) ? { reasoning_effort: S.gqEffort === 'medium' ? 'medium' : 'low' } : /qwen/.test(model) ? { reasoning_format: 'hidden' } : {}),
      }),
    }, signal);
    const { res, model } = await tryModels(orderModels(first, GROQ_FALLBACKS), send);
    if (model !== first) onText(`_(${model})_\n`);
    await readSSE(res, ev => {
      if (ev.error) throw new Error(ev.error.message);
      const d = ev.choices?.[0]?.delta?.content; if (d) onText(d);
    });
  },

};

// Bascule automatique : fournisseur choisi d'abord, puis les autres qui ont une clé.
// Un fournisseur en échec est mis en pause (quota épuisé, clé expirée, panne) pour ne pas perdre de temps.
const KEY_OF = { groq: 'gqKey', local: 'olModel' };
const aiReady = () => S.provider === 'local' || !!S.gqKey;
// Petites tâches (apprentissage, conseils, résumé du CV) : petit modèle Groq (quota séparé) ou le modèle local
const quickAI = args => S.provider === 'local' ? PROVIDERS.local(args) : PROVIDERS.groq({ model: 'openai/gpt-oss-20b', ...args });
const cooldown = {};   // fournisseur -> timestamp jusqu'auquel on l'évite
function pauseFor(e) {
  if ([401, 402, 403].includes(e.status)) return 30 * 60e3;     // clé invalide / expirée / crédits épuisés
  if (e.status === 429) return 20e3;                             // tous les modèles au quota
  return 30e3;                                                   // panne, réseau, coupure en plein flux
}
async function callAI(user, { maxTokens = 4000, signal, onText, onReset, onSwitch }) {
  const full = contextBlock(), small = contextBlock(true);
  const argsFor = prov => {
    const context = small;                              // Groq gratuit : 8 000 tokens/min ; local : petite fenêtre
    let u = user;
    {                                                    // si encore trop long, on raccourcit le transcript (le début)
      const room = 16000 - (basePrompt().length + context.length);
      if (u.length > room) u = '…' + u.slice(u.length - Math.max(room, 2000));
    }
    return { system: basePrompt() + '\n\n' + context, context, user: u, maxTokens, signal };
  };
  const errors = [];
  let chain = [S.provider];                             // un seul mode à la fois (groq OU local)
  const ready = chain.filter(p => !(cooldown[p] > Date.now()));
  if (ready.length) chain = ready;                      // si tout est en pause, on réessaie tout
  let lastErr;
  for (const [i, prov] of chain.entries()) {
    if (i > 0) { onReset?.(); onSwitch?.(prov, lastErr); }
    const sub = new AbortController(); const relay = () => sub.abort();
    signal?.addEventListener('abort', relay);
    let gotText = false;
    const limit = FIRST_TOKEN_MS;
    const watchdog = S.fallback && i < chain.length - 1
      ? setTimeout(() => { if (!gotText) sub.abort(); }, limit) : null;
    try {
      await PROVIDERS[prov]({ ...argsFor(prov), signal: sub.signal, onText: d => { gotText = true; onText(d); } });
      delete cooldown[prov]; return prov;
    } catch (e) {
      if (signal?.aborted) throw e;                              // annulé par l'utilisateur
      if (e.name === 'AbortError') { e = new Error('trop lent (> ' + limit / 1000 + ' s)'); }
      cooldown[prov] = Date.now() + pauseFor(e);
      lastErr = e; errors.push(prov + ' : ' + e.message.slice(0, 160));
    } finally { clearTimeout(watchdog); signal?.removeEventListener('abort', relay); }
  }
  if (errors.length > 1) { const e = new Error(errors.join(' | ')); e.status = lastErr.status; throw e; }
  throw lastErr;
}

async function generate(mode, freeText, opts = {}) {
  if (current) current.ctrl.abort();
  const ctrl = new AbortController();

  let task = mode === 'free'
    ? `My request: ${freeText}\nAnswer helpfully and briefly. Anything I should say goes in ${answerLang()}; explanations may be in the language of my request.`
    : TASKS[mode]().replace('{LENGTH}', LENGTHS[S.length] || LENGTHS.long);
  if (S.translate) task += `\nAt the very end, add a short ${langName(S.myLang)} translation on its own line, starting with "_${S.myLang.toUpperCase()}:" and ending with "_". Skip it if the answer is already in ${langName(S.myLang)}.`;
  const user = `<transcript>\n${transcriptText()}\n</transcript>\n\n${task}`;

  // carte de réponse
  const box = $('#answers');
  if (box.querySelector('.hint')) box.innerHTML = '';
  box.querySelectorAll('.ans.current').forEach(e => { e.classList.remove('current'); e.classList.add('old'); });
  const lastThem = [...turns].reverse().find(t => t.who === 'them');
  const card = document.createElement('div'); card.className = 'ans current';
  const label = opts.partial ? 'Réponse anticipée' : { answer: 'Réponse', questions: 'Questions à poser', free: 'Demande : ' + (freeText || '') }[mode];
  const qText = opts.partial || (lastThem && lastThem.text);
  const qHtml = mode === 'answer' && qText ? `<div class="q">❓ ${esc(qText.slice(-300))}</div>` : '';
  card.innerHTML = `<div class="meta">${esc(label)} · ${new Date().toLocaleTimeString().slice(0, 5)}</div>${qHtml}<div class="txt">…</div>`;
  box.prepend(card);
  while (box.children.length > 25) box.lastChild.remove();
  box.scrollTop = 0;
  const txtEl = card.querySelector('.txt');
  current = { ctrl, el: card };
  spec = opts.partial ? { text: opts.partial, card } : null;
  setDot('#dotAi', 'busy');
  if (!opts.partial) setLive('thinking', lastThem && mode === 'answer' ? lastThem.text.slice(-200) : '');

  let out = '';
  try {
    let note = ''; const t0 = performance.now(); let tFirst = 0;
    const prov = await callAI(user, {
      signal: ctrl.signal,
      onText: d => { if (!tFirst) tFirst = performance.now(); out += d; txtEl.innerHTML = md(note + out); },
      onReset: () => { out = ''; tFirst = 0; },
      onSwitch: (prov, err) => { note = `_(bascule → ${prov} : ${String(err?.message || '').slice(0, 60)})_\n`; txtEl.innerHTML = md(note + '…'); },
    });
    out = note + out;
    const mdl = prov === 'local' ? 'local · ' + S.olModel : S.gqModel;
    card.querySelector('.meta').textContent += ` · ${mdl} · 1er mot ${((tFirst - t0) / 1000).toFixed(1)} s`;
    if (!opts.partial || !streams.them?.liveText()) setLive('ready', '');
    txtEl.innerHTML = md(out || '(vide)');
    setDot('#dotAi', 'on');
  } catch (e) {
    if (e.name === 'AbortError') { card.remove(); return; }   // remplacée par une réponse plus récente
    let msg = e.message;
    if (e.status === 429) msg += ' — limite du free tier atteinte, attends une minute ou change de modèle.';
    txtEl.innerHTML = '<span style="color:var(--danger)">Erreur IA : ' + esc(msg) + '</span>';
    setDot('#dotAi', 'err');
  } finally { if (current && current.ctrl === ctrl) current = null; }
}

async function testKey() {
  toast('Test en cours…', 15000);
  let out = '';
  try {
    await PROVIDERS[S.provider]({ system: 'Answer extremely briefly.', context: '(Test)', user: 'Just say: connection ok',
      maxTokens: 200, onText: d => (out += d) });
    toast('✅ ' + S.provider + ' OK : ' + out.trim(), 5000);
  } catch (e) { toast('❌ ' + e.message, 9000); }
}

// Remplit la liste des modèles disponibles pour la clé
async function listModels(prov) {
  try {
    let names = [];
    if (prov === 'local') {
      const r = await fetch('/ollama/api/tags');
      if (!r.ok) throw new Error('Ollama ne répond pas — lance setup-local.sh.');
      names = (await r.json()).models.map(m => m.name.replace(/:latest$/, ''));
    } else {
      if (!S.gqKey) return toast('Colle d\'abord ta clé Groq.');
      const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { authorization: 'Bearer ' + S.gqKey } });
      if (!r.ok) throw await httpError(r);
      names = (await r.json()).data.map(m => m.id).filter(n => !/whisper|tts|guard|orpheus/i.test(n));
    }
    const dl = $(prov === 'local' ? '#olList' : '#gqList');
    dl.innerHTML = names.sort().map(n => `<option value="${esc(n)}">`).join('');
    toast(names.length + ' modèles trouvés — clique dans le champ pour choisir.', 5000);
  } catch (e) { toast('❌ ' + e.message, 8000); }
}

// ---------- fenêtre flottante (Document Picture-in-Picture) ----------
let pipWin = null;
async function openPip() {
  if (!('documentPictureInPicture' in window)) return toast('Fenêtre flottante : nécessite Google Chrome 116+.');
  if (pipWin) { pipWin.close(); return; }
  pipWin = await documentPictureInPicture.requestWindow({ width: 440, height: 560 });
  const d = pipWin.document;
  d.title = 'Copilote';
  const st = d.createElement('style'); st.textContent = $('#css').textContent; d.head.append(st);
  const th = document.documentElement.getAttribute('data-theme'); if (th) d.documentElement.setAttribute('data-theme', th);
  d.documentElement.style.setProperty('--fs', S.fs + 'px');
  d.body.className = 'pip';
  d.body.append($('#answerPanel'));
  d.addEventListener('keydown', onKey);
  pipWin.addEventListener('pagehide', () => { $('#answerSlot').append($('#answerPanel')); pipWin = null; });
}
function setFs(delta) {
  S.fs = Math.max(12, Math.min(30, S.fs + delta)); store.set('fs', S.fs);
  document.documentElement.style.setProperty('--fs', S.fs + 'px');
  if (pipWin) pipWin.document.documentElement.style.setProperty('--fs', S.fs + 'px');
}

// ---------- divers ----------
function exportTranscript() {
  const txt = turns.map(t => `[${new Date(t.t).toLocaleTimeString()}] ${t.who === 'them' ? 'Interlocuteur' : 'Moi'}: ${t.text}`).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' }));
  a.download = 'transcript-' + new Date().toISOString().slice(0, 16).replace(':', 'h') + '.txt'; a.click();
}
function onKey(e) {
  if (!(e.ctrlKey && e.shiftKey)) return;
  if (e.code === 'KeyA') { e.preventDefault(); generate('answer'); }
  if (e.code === 'KeyQ') { e.preventDefault(); generate('questions'); }
}

$('#btnStart').onclick = start;
$('#btnStop').onclick = stop;
$('#btnPip').onclick = openPip;
$('#btnAnswer').onclick = () => generate('answer');
$('#btnQuestions').onclick = () => generate('questions');
$('#btnFsMinus').onclick = () => setFs(-1);
$('#btnFsPlus').onclick = () => setFs(1);
$('#btnTest').onclick = testKey;
$('#btnGqList').onclick = () => listModels('groq');
$('#btnOlList').onclick = () => listModels('local');
$('#btnExport').onclick = exportTranscript;
$('#btnClear').onclick = () => { turns.length = 0; $('#transcript').innerHTML = ''; $('#answers').innerHTML = ''; };
$('#askForm').onsubmit = e => { e.preventDefault(); const v = $('#askInput').value.trim(); if (v) { generate('free', v); $('#askInput').value = ''; } };
document.addEventListener('keydown', onKey);
bindSettings();
ensureCompact();
