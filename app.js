"use strict";
/* =====================================================================
   ECO — chiamate private tra amici, dirette tra i dispositivi (P2P)
   ---------------------------------------------------------------------
   Come funziona, in breve:
   • Ogni stanza ha 12 "posti" (slot). Quando entri prendi il primo posto
     libero e ti colleghi a tutti gli altri posti occupati.
   • Il nome della stanza privata è ricavato dalla password (SHA-256):
     chi non conosce la password non può trovarla.
   • Il server di "aggancio" (PeerJS) serve solo a far trovare i
     dispositivi: audio e video vanno DIRETTI tra voi, cifrati.
   ===================================================================== */

/* ---------------- Impostazioni ---------------- */
const APP_NAME   = "Eco";
const APP_VERSION = "2.91";
const NATIVE_V = 3;          // va di pari passo con EcoScreenPlugin.NATIVE: lo aumento SOLO quando cambia la parte Android (Java)
const UPD = { offer: { pc: null, apk: null }, asked: new Set(), rx: null };   // aggiornamento tra amici (vedi in fondo)
const MAX_SLOTS  = 12;            // massimo persone per stanza
const ID_PREFIX  = "eco-ch7k";    // prefisso unico dell'app (non cambiarlo, o non vi trovate più)
// Server per il collegamento diretto (STUN) e "ripetitori" (TURN) per le reti che lo bloccano.
// Ripetitore ExpressTURN (account di Gabry, piano gratis 1 TB al mese): serve quando due reti "chiuse" non si trovano da sole.
// La chiamata resta cifrata anche quando passa dal ripetitore.
const TURN_HOST = "free.expressturn.com";
const TURN_USER = "000000002110147691";
const TURN_PASS = "YCoIFtu3UNbZUK0V/4xjclW0ooQ=";
const ICE_SERVERS = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302", "stun:stun.cloudflare.com:3478"] },
  { urls: [`turn:${TURN_HOST}:3478?transport=udp`, `turn:${TURN_HOST}:3478?transport=tcp`], username: TURN_USER, credential: TURN_PASS },
];
const COLORS = ["#e17055","#00b894","#0984e3","#fd79a8","#fdcb6e","#6c5ce7","#00cec9","#e84393","#55efc4","#fab1a0"];

// Solo per i test: ?signal=localhost:9000 usa un server di aggancio locale.
const SIGNAL = (() => {
  const s = new URLSearchParams(location.search).get("signal");
  if (!s) return {};                                   // normale: server pubblico gratuito di PeerJS
  const [host, port] = s.split(":");
  return { host, port: +port || 9000, path: "/", secure: false };
})();

/* ---------------- Stato ---------------- */
const S = {
  name: "", color: "", password: "", priv: false, roomKey: "",
  peer: null, slot: -1, absent: new Set(), pending: new Set(), discLoop: null,
  peers: new Map(),            // id → { id, conn, name, color, inCall, cam, mic, saver, call, stream, res, q }
  inCall: false, local: null, mic: true, cam: true, noCamera: false, saver: false, facing: "user",
  audioCtx: null, meters: new Map(), loops: [], callStart: 0, roomStart: 0,
  net: 3, myRes: 0, rtt: null, loss: 0,
};

/* ---------------- Registro della connessione (per capire i problemi) ---------------- */
const LOG = [];
const slotOf = id => String(id).split("-").pop();
function log(...a) {
  const line = new Date().toTimeString().slice(0, 8) + " " + a.join(" ");
  LOG.push(line); if (LOG.length > 500) LOG.shift();
  console.log("ECO " + line);                      // sul PC finisce anche nel file eco-log.txt
  const box = document.getElementById("logBox");
  if (box && box.closest("details")?.open) box.textContent = LOG.slice(-120).join("\n");
}
function candInfo(c) {
  const t = c.type || (/ typ (\w+)/.exec(c.candidate) || [])[1] || "?";
  const proto = c.protocol || (/ (udp|tcp) /i.exec(c.candidate) || [])[1] || "";
  const mdns = /\.local/.test(c.candidate) ? " (nascosto mDNS)" : "";
  return `${t}/${proto}${mdns}`;
}
// osserva una connessione WebRTC e scrive nel registro cosa succede
const SERVER_ERRS = new Set();
function watchPc(pc, label, sink = log) {
  if (!pc || pc._watched) return; pc._watched = true;
  const seen = new Set();
  let found = 0;
  pc.addEventListener("icecandidate", e => {
    if (e.candidate && e.candidate.candidate) { found++; const k = candInfo(e.candidate) + " " + maskIp(e.candidate.address || ""); if (!seen.has(k)) { seen.add(k); sink(label, "mio candidato:", k); } }
    else if (!e.candidate) sink(label, `raccolta indirizzi finita: ${found} trovati`);
  });
  pc.addEventListener("icecandidateerror", e => {            // ogni server che non risponde lo scrivo una volta sola
    const k = (e.url || "") + " " + (e.errorCode || "");
    if (!SERVER_ERRS.has(k)) { SERVER_ERRS.add(k); log("server non raggiungibile:", e.url || "?", e.errorCode || "", e.errorText || ""); }
  });
  pc.addEventListener("iceconnectionstatechange", async () => {
    sink(label, "stato ICE:", pc.iceConnectionState);
    if ((pc.iceConnectionState === "disconnected" || pc.iceConnectionState === "failed") && !pc._dumped) {
      pc._dumped = true;                               // racconto cosa ho ricevuto dall'altro dispositivo
      try {
        const st = await pc.getStats(); const rem = new Set(), pairs = {};
        st.forEach(r => {
          if (r.type === "remote-candidate") {
            const a = r.address || r.ip || "";
            rem.add(`${r.candidateType}/${r.protocol}/${addrKind(a)}`);
          }
          if (r.type === "candidate-pair") pairs[r.state] = (pairs[r.state] || 0) + 1;
        });
        sink(label, "candidati dell'altro:", [...rem].join(", ") || "NESSUNO");
        sink(label, "coppie provate:", JSON.stringify(pairs));
      } catch (e) {}
    }
    if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
      try {
        const st = await pc.getStats(); let pair, byId = {};
        st.forEach(r => { byId[r.id] = r; if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") pair = r; });
        const k = c => c ? `${c.candidateType}/${c.protocol}/${addrKind(c.address || c.ip || "")}` : "?";
        if (pair) sink(label, "collegato via", k(byId[pair.localCandidateId]), "->", k(byId[pair.remoteCandidateId]));
      } catch (e) {}
    }
  });
}

// avvisi ed errori interni della libreria PeerJS (tranne il normale "posto vuoto")
function peerjsLog(level, ...rest) {
  const first = String(rest[0] || "");
  // messaggi in arrivo dal centralino: scrivo tipo e mittente (non quelli normali dei posti vuoti)
  if (first.startsWith("Server message received")) {
    const m = rest[1] || {};
    if (["EXPIRE", "HEARTBEAT", "CANDIDATE", "OFFER", "ANSWER"].includes(m.type)) return;
    const who = m.src ? "posto " + (slotOf(m.src) * 1 + 1) : "centralino";
    log("[peerjs] ricevuto", m.type || "?", "da", who, m.payload?.connectionId ? "conn " + String(m.payload.connectionId).slice(-6) : "");
    return;
  }
  if (/^Socket closed/.test(first) && rest[1] && "code" in rest[1]) { log("[peerjs] il centralino ha chiuso la connessione (codice " + rest[1].code + (rest[1].reason ? ", " + rest[1].reason : "") + ")"); return; }
  const txt = rest.map(x => typeof x === "string" ? x : (x && (x.message || x.name)) || (() => { try { return JSON.stringify(x).slice(0, 160); } catch (e) { return String(x); } })()).join(" ");
  if (/Could not connect to peer|peer-unavailable|heartbeat|Listening for|Creating RTCPeerConnection|malformed connection type/i.test(txt)) return;
  if (level >= 3 && !/Failed|Socket|Invalid/i.test(txt)) return;
  let short = txt;
  if (/^Set localDescription|^handleCandidate/.test(first) && level >= 3) return;   // troppo frequenti
  if (/^Setting remote description/.test(first)) short = first.replace(":", "") + " (" + ((rest[1] && rest[1].type) || "") + ")";
  else if (/^handleCandidate/.test(first)) { const c = rest[1] && rest[1].candidate || ""; short = "aggiungo indirizzo dell'altro: " + candInfo({ candidate: c }) + " " + ((/ (\d+\.\d+)\.\d+\.\d+ /.exec(c) || [])[1] || "") + ".x"; }
  log("[peerjs]", short.replace(/\s+/g, " ").slice(0, 200));
}

// prima di arrendermi, scrivo quali coppie di indirizzi ho provato e com'è andata
const maskIp = a => /^\d+\.\d+\.\d+\.\d+$/.test(a) ? a.split(".").slice(0, 3).join(".") + ".x" : a.includes(":") ? a.split(":").slice(0, 2).join(":") + ":…" : "";
function addrKind(a) {
  return /\.local$/.test(a) ? "nascosto-mDNS" : /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) ? "rete-locale"
    : /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a) ? "rete-operatore" : /^f[cd]|^fe80/i.test(a) ? "ipv6-locale" : a.includes(":") ? "ipv6" : a ? "pubblico" : "?";
}
async function logPairs(pc, label) {
  try {
    const st = await pc.getStats(), byId = {}, out = [];
    st.forEach(r => byId[r.id] = r);
    st.forEach(r => { if (r.type === "candidate-pair") {
      const l = byId[r.localCandidateId], m = byId[r.remoteCandidateId];
      out.push(`${l?.candidateType}/${addrKind(l?.address || "")} ${maskIp(l?.address || "")}→${m?.candidateType}/${addrKind(m?.address || "")} ${maskIp(m?.address || "")}:${r.state}(inviati ${r.requestsSent || 0}, risposte ${r.responsesReceived || 0}, ricevuti ${r.requestsReceived || 0})`);
    } });
    log(label, "coppie:", out.slice(0, 10).join(" | ") || "nessuna");
  } catch (e) {}
}

/* ---------------- Piccoli aiuti ---------------- */
const $ = id => document.getElementById(id);
const initials = n => (n || "?").trim().slice(0, 1).toUpperCase();
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
const colorFor = name => { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0; return COLORS[h % COLORS.length]; };
const safeColor = c => /^#[0-9a-f]{6}$/i.test(c) ? c : "#636e72";
const resLabel = h => !h ? "—" : h >= 1000 ? "1080p" : h >= 700 ? "720p" : h >= 520 ? "540p" : h >= 340 ? "360p" : h + "p";
function show(id) {
  if (id === "login" && !$("login").classList.contains("active")) acroNew();     // torni all'inizio: frase nuova
  const cur = document.querySelector(".screen.active")?.id;
  if (id === "call" && cur && cur !== "call") S.callFrom = cur;                   // per la freccia ← della chiamata
  document.querySelectorAll(".screen").forEach(s => s.classList.remove("active")); $(id).classList.add("active");
  try { backPillSync(); } catch (e) {}
  closeSettings();
  if (id === "room") try { numNudgeSync(); } catch (e) {}
  setWhere({ login: "home", room: "room", custom: "custom", call: "room" }[id] || S.where);
}
// dove sono nell'app (lo vedono gli amici): intro · home · room · custom
function setWhere(w) {
  if (S.where === w) return;
  S.where = w;
  if (S.myId) announce();
}
function closeSettings() {
  $("devSheet")?.classList.remove("open"); $("settingsBtn")?.classList.remove("on");
  ecoProfilePush(); musicBackCheck();
}
/* ===== 🎧 EcoMusic usa lo STESSO profilo di Eco (nome, colori, foto). Per modificarlo, EcoMusic apre qui le Impostazioni:
   quando le chiudi (o finisci di crearti il profilo) torni da sola in EcoMusic. ===== */
function ecoProfile() {
  const name0 = localStorage.getItem("eco-name") || "";
  let look = null; try { look = (typeof S !== "undefined" && S.look) || (name0 ? loadLook(name0) : null); } catch (e) {}
  return { name: name0, look: look ? { c1: look.c1, c2: look.c2, cType: look.cType, tColor: look.tColor, text: look.text } : null, photo: localStorage.getItem("eco-photo") || "" };
}
let ecoProfT = 0;
function ecoProfilePush() {                                   // 📱 sul telefono EcoMusic non legge i dati di Eco: glieli passo io
  clearTimeout(ecoProfT); ecoProfT = setTimeout(() => { try { localStorage.setItem("eco-prof", JSON.stringify({ ...ecoProfile(), photo: "" })); } catch (e) {} try { const P = window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.EcoScreen; P?.setProfile?.({ json: JSON.stringify(ecoProfile()) })?.catch?.(() => {}); } catch (e) {} }, 300);
}
function ecoFromMusic() {
  const scr = document.querySelector(".screen.active")?.id;
  S.fromMusic = false;
  // 🎨 dritto in "Personalizza": quando premi Fatto torni da sola in EcoMusic
  if (scr === "room" || scr === "call") { if ($("devSheet").classList.contains("open")) closeSettings(); openCustom(scr); }
  else if (scr === "custom") {}
  else if (scr === "login" && (localStorage.getItem("eco-name") || "").trim()) {             // sei nella home di Eco e il profilo ce l'hai già
    const name = localStorage.getItem("eco-name").trim();
    if (!S.look || S.name !== name) { S.name = name; S.look = loadLook(name); S.color = S.look.c1; }
    openCustom("login");
  }
  else if (scr === "login") toast("🎧 Crea il tuo profilo: poi torni in EcoMusic");
  S.fromMusic = true;
}
function musicBackCheck() {
  if (!S.fromMusic) return;
  setTimeout(() => {
    if (!S.fromMusic) return;
    const scr = document.querySelector(".screen.active")?.id;
    const home = scr === "login" && czFrom === "login" && (localStorage.getItem("eco-name") || "").trim();   // tornato da Personalizza alla home
    if ($("devSheet").classList.contains("open") || !(["room", "call"].includes(scr) || home)) return;      // sei ancora nelle impostazioni (o in Personalizza)
    S.fromMusic = false; ecoProfilePush();
    setTimeout(() => { try { if (window.ecoPC?.backToMusic) window.ecoPC.backToMusic(); else window.Capacitor?.Plugins?.EcoScreen?.openMusic?.({ data: "" }); } catch (e) {} }, 350);
  }, 120);
}
try { window.ecoPC?.onOpenFromMusic?.(() => ecoFromMusic()); } catch (e) {}
{ const ask = () => { try { const P = window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.EcoScreen; P?.takeFromMusic?.().then(r => { if (r?.open) setTimeout(ecoFromMusic, document.getElementById("intro") ? 1800 : 50); }).catch(() => {}); } catch (e) {} };
  document.addEventListener("visibilitychange", () => { if (!document.hidden) ask(); }); addEventListener("focus", ask); setTimeout(ask, 2500); setTimeout(ecoProfilePush, 3000); }
// apre/chiude il pannello Impostazioni (dalla stanza o dalla chiamata)
// mode: "all" (dalla stanza) · "dev" (dispositivi) · "set" (impostazioni generali)
function toggleSettings(fromRoom, mode = "all") {
  const sheet = $("devSheet"), open = !sheet.classList.contains("open") || sheet.dataset.mode !== mode;
  closeSettings(); $("sheet").classList.remove("open"); closeMore();
  if (!open) return;
  sheet.dataset.mode = mode;
  $("devTitle").textContent = mode === "dev" ? "Dispositivi" : "Impostazioni";
  sheet.classList.toggle("at-room", fromRoom);
  sheet.classList.add("open");
  if (fromRoom) $("settingsBtn").classList.add("on");
  fillDevices(); fillGeneral();
}
function toast(msg) { const t = $("toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 2200); }
async function sha(text) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
const MIC_OFF = '<svg viewBox="0 0 24 24"><line x1="1" y1="1" x2="23" y2="23"/><path d="M9 9v3a3 3 0 0 0 5.1 2.1M15 9.3V4a3 3 0 0 0-5.9-.6"/><path d="M17 16.9A7 7 0 0 1 5 12v-2m14 0v2c0 .8-.1 1.5-.4 2.2"/></svg>';

/* =====================================================================
   ASPETTO PERSONALIZZATO (come ti vedono con la fotocamera spenta)
   Viene mandato agli amici: per sicurezza accettiamo solo valori controllati.
   ===================================================================== */
const HEX = /^#[0-9a-f]{6}$/i;
const SHAPES = ["circle", "rounded", "hex"], SIZES = ["s", "m", "l"], CTYPES = ["solid", "grad"];
const BTYPES = ["solid", "grad", "light", "dots", "grid", "stripes", "anim"];
const PAL = {
  c1:     ["#6c5ce7","#a29bfe","#0984e3","#00cec9","#00b894","#55efc4","#fdcb6e","#e17055","#ff4d5e","#fd79a8","#e84393","#2d3436"],
  tColor: ["#ffffff","#0f1115","#ffeaa7","#81ecec","#fd79a8","#a29bfe","#55efc4"],
  b1:     ["#2d313a","#16181d","#000000","#1e1b3a","#0a1f3a","#0b2e2a","#3a1d2b","#2c2410","#6c5ce7","#00cec9","#e17055","#fd79a8"],
  ring:   ["#2ecc71","#00cec9","#a29bfe","#6c5ce7","#fd79a8","#fdcb6e","#ff4d5e","#ffffff"],
};
PAL.c2 = PAL.c1; PAL.b2 = ["#6c5ce7","#a29bfe","#00cec9","#55efc4","#fdcb6e","#e17055","#fd79a8","#ffffff","#2b2160","#0b2e2a","#3a1d2b","#16181d"];
const THEMES = [
  { name: "Classico", look: {} },
  { name: "Notte",    look: { cType:"grad", c1:"#6c5ce7", c2:"#a29bfe", tColor:"#ffffff", bType:"light",   b1:"#0f1115", b2:"#2b2160", ring:"#a29bfe" } },
  { name: "Oceano",   look: { cType:"grad", c1:"#0984e3", c2:"#00cec9", tColor:"#ffffff", bType:"grad",    b1:"#0a1f3a", b2:"#0b2e2a", ring:"#00cec9" } },
  { name: "Tramonto", look: { cType:"grad", c1:"#e17055", c2:"#fdcb6e", tColor:"#ffffff", bType:"grad",    b1:"#3a1d2b", b2:"#2c2410", ring:"#fdcb6e" } },
  { name: "Foresta",  look: { cType:"solid",c1:"#00b894", c2:"#55efc4", tColor:"#ffffff", bType:"dots",    b1:"#0b2e2a", b2:"#55efc4", ring:"#55efc4" } },
  { name: "Neon",     look: { cType:"solid",c1:"#16181d", c2:"#e84393", tColor:"#55efc4", bType:"grid",    b1:"#0f1115", b2:"#e84393", ring:"#e84393" } },
  { name: "Caramella",look: { cType:"grad", c1:"#fd79a8", c2:"#a29bfe", tColor:"#ffffff", bType:"stripes", b1:"#3a1d2b", b2:"#fd79a8", ring:"#fd79a8" } },
  { name: "Aurora",   look: { cType:"grad", c1:"#00cec9", c2:"#6c5ce7", tColor:"#ffffff", bType:"anim",    b1:"#1e1b3a", b2:"#0b2e2a", ring:"#81ecec" } },
];
const seg = new (Intl.Segmenter || class { segment(t) { return [...t].map(x => ({ segment: x })); } })("it", { granularity: "grapheme" });
const graphemes = (t, n) => [...seg.segment(t)].slice(0, n).map(x => x.segment).join("");
const circleText = t => String(t || "").replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2).toUpperCase();   // solo lettere/numeri, niente emoji
function defaultLook(name) {
  return { text: "", shape: "circle", size: "m", cType: "solid", c1: colorFor(name || "?"), c2: "#a29bfe", tColor: "#ffffff",
           bType: "solid", b1: "#2d313a", b2: "#6c5ce7", ring: "#2ecc71", pulse: true, status: "" };
}
function cleanLook(l, name) {
  if (!l || typeof l !== "object") return null;
  const d = defaultLook(name), col = (v, f) => HEX.test(v) ? v : f, one = (v, arr, f) => arr.includes(v) ? v : f;
  return { text: circleText(l.text), shape: "circle", size: "m",
    cType: one(l.cType, CTYPES, "solid"), c1: col(l.c1, d.c1), c2: col(l.c2, d.c2), tColor: col(l.tColor, d.tColor),
    bType: one(l.bType, BTYPES, "solid"), b1: col(l.b1, d.b1), b2: col(l.b2, d.b2), ring: col(l.ring, d.ring),
    pulse: l.pulse !== false, status: String(l.status || "").slice(0, 40),
    ph: typeof l.ph === "string" && /^[0-9a-f]{12}$/.test(l.ph) ? l.ph : "",
    pt: !!l.pt, pi: /^[0-9a-f]{12}$/.test(l.pi || "") ? l.pi : "", pk: /^[0-9a-f]{12}$/.test(l.pk || "") ? l.pk : "",
    pa: one(l.pa, ["none", "bounce", "shake"], "bounce"), pz: one(l.pz, ["none", "sleep"], "none"), pf: !!l.pf };
}
const mix = (a, b, p) => `color-mix(in srgb, ${a} ${p}%, ${b})`;
function bgCss(L) {
  switch (L.bType) {
    case "grad":    return `linear-gradient(135deg, ${L.b1}, ${L.b2})`;
    case "light":   return `radial-gradient(circle at 50% 42%, ${L.b2} 0%, ${L.b1} 68%)`;
    case "dots":    return `radial-gradient(${mix(L.b2, "transparent", 45)} 1.7px, transparent 2px) 0 0 / 22px 22px, ${L.b1}`;
    case "grid":    return `linear-gradient(${mix(L.b2, "transparent", 28)} 1px, transparent 1px) 0 0 / 32px 32px, linear-gradient(90deg, ${mix(L.b2, "transparent", 28)} 1px, transparent 1px) 0 0 / 32px 32px, ${L.b1}`;
    case "stripes": return `repeating-linear-gradient(45deg, ${L.b1} 0 18px, ${mix(L.b2, L.b1, 22)} 18px 36px)`;
    case "anim":    return `linear-gradient(120deg, ${L.b1}, ${L.b2}, ${L.b1}, ${L.b2}) 0 0 / 300% 300%`;
    default:        return L.b1;
  }
}
const circleCss = L => L.cType === "grad" ? `linear-gradient(135deg, ${L.c1}, ${L.c2})` : L.c1;
// foto profilo: ognuno ha la sua, gli altri la chiedono una volta e la tengono (identificata da un codice)
S.photos = new Map();
try { for (const [h, d] of JSON.parse(localStorage.getItem("eco-photos") || "[]")) if (okPhoto(d)) S.photos.set(h, d); } catch (e) {}
function okPhoto(d) { return typeof d === "string" && d.length < 200000 && /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(d); }
const photoOf = L => L?.ph ? S.photos.get(L.ph) || "" : "";
function paintAvatar(el, L, name) {
  const ph = photoOf(L);
  el.textContent = ph ? "" : L.text || initials(name);
  el.style.background = ph ? `center / cover no-repeat url("${ph}")` : circleCss(L);
  el.style.color = L.tColor; el.dataset.shape = L.shape;
  el.classList.toggle("has-photo", !!ph);
  el.dataset.name = name || "";
}
function paintTile(t, L, name) {
  t.style.background = bgCss(L);
  t.style.setProperty("--ring", L.ring);
  t.classList.toggle("bg-anim", L.bType === "anim");
  t.dataset.size = L.size;
  paintAvatar(t.querySelector(".big"), L, name);
  t.querySelector(".st").textContent = L.status;
  paintPng(t, L);
}
// PNGTuber: in chiamata, al posto della foto, un'immagine "Ferma" e una "Parla" (cambia quando parli)
function paintPng(t, L) {
  const who = t.querySelector(".who"); if (!who) return;
  const idle = L.pt ? S.photos.get(L.pi) : "", talk = L.pt ? S.photos.get(L.pk) || idle : "";
  who.classList.toggle("pngt", !!idle);
  if (!idle) return;
  who.dataset.pa = L.pa || "bounce"; who.dataset.pz = L.pz || "none"; who.dataset.pf = L.pf ? "1" : "0";
  let a = who.querySelector(".png-i"), b = who.querySelector(".png-t"), z = who.querySelector(".png-z");
  if (!a) { a = document.createElement("img"); a.className = "png png-i"; a.alt = ""; b = document.createElement("img"); b.className = "png png-t"; b.alt = ""; z = document.createElement("img"); z.className = "png png-z"; z.alt = ""; who.prepend(a, b, z); }
  a.onload = () => { if (a.naturalHeight) who.style.setProperty("--ar", (a.naturalWidth / a.naturalHeight).toFixed(4)); };   // forma del personaggio: serve a sapere dove sono i "piedi"
  if (a.getAttribute("src") !== idle) a.src = idle; else if (a.complete) a.onload();
  if (b.getAttribute("src") !== talk) b.src = talk;
  if (L.pz === "sleep") sleepSprite(idle, !!L.pf).then(d => { if (d && z.getAttribute("src") !== d) z.src = d; });
}
// avatar piccoli nella stanza (HTML generato solo da valori controllati)
const miniAvatar = (L, name, extra = "") => photoOf(L)
  ? `<div class="avatar has-photo" data-name="${esc(name)}" style="background:center / cover no-repeat url('${photoOf(L)}');${extra}"></div>` :
  `<div class="avatar" style="background:${circleCss(L)};color:${L.tColor};${extra}">${esc(L.text || initials(name))}</div>`;
function loadLook(name) {
  try { const saved = JSON.parse(localStorage.getItem("eco-look") || "null"); if (saved) return cleanLook(saved, name); } catch (e) {}
  return defaultLook(name);
}

document.querySelectorAll(".app-name").forEach(e => e.textContent = APP_NAME);
// E-C-O: a ogni avvio una frase diversa (le iniziali in evidenza) con la battuta sotto
function acroNew() {
  // le frasi le scrivi tu in www/frasi.json (aggiungi o togli righe); se manca il file uso queste
  const L = (Array.isArray(window.ECO_FRASI) && window.ECO_FRASI.length ? window.ECO_FRASI : [
    { frase: "Era Cinque minuti… Ore dopo.", sotto: "Il classico \"dai, una chiamata veloce\"." },
    { frase: "Evitiamo Compiti Oggi.", sotto: "Il vero motivo per cui esiste Eco." },
    { frase: "Eccessivamente Caotici, Ovviamente.", sotto: "Lo diciamo noi, prima che lo dicano gli altri." },
    { frase: "Entra Che Ormai ci sei.", sotto: "Tanto riattaccare non è mai un'opzione." },
  ]);
  let i = Math.floor(Math.random() * L.length);
  const last = +localStorage.getItem("eco-acro"); if (L.length > 1 && i === last) i = (i + 1 + Math.floor(Math.random() * (L.length - 1))) % L.length;
  localStorage.setItem("eco-acro", i);
  // evidenzio da solo le iniziali: la prima parola che inizia con E, poi la prima con C, poi con O
  const want = ["e", "c", "o"]; let k = 0;
  const html = String(L[i].frase).split(/(\s+)/).map(w => {
    const t = esc(w);
    if (k < 3 && /\S/.test(w) && w[0].toLowerCase() === want[k]) { k++; return `<b>${esc(w[0])}</b>${esc(w.slice(1))}`; }
    return t;
  }).join("");
  $("acro").innerHTML = `<span>${html}</span>` + (L[i].sotto ? `<small>${esc(L[i].sotto)}</small>` : "");
}
acroNew();
if (/Electron/i.test(navigator.userAgent)) document.documentElement.classList.add("electron");   // versione PC
const IS_MOBILE = /Android|iPhone|iPad/i.test(navigator.userAgent);

// Dispositivi scelti (vengono ricordati)
const DEV = { mic: localStorage.getItem("eco-mic") || "", cam: localStorage.getItem("eco-cam") || "", spk: localStorage.getItem("eco-spk") || "" };
const gUM = c => navigator.mediaDevices.getUserMedia(c);
const BASE_AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const BASE_VIDEO = () => ({ width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } });
document.title = APP_NAME;

/* =====================================================================
   INTRO
   ===================================================================== */
(function intro() {
  const el = $("intro"), login = $("login"), logo = login.querySelector(".logo");
  if (localStorage.getItem("eco-just-updated")) {
    const v = localStorage.getItem("eco-just-updated"); localStorage.removeItem("eco-just-updated");
    if (v === APP_VERSION) { el.remove(); login.classList.remove("pre"); login.classList.add("quick"); setTimeout(() => { setWhere("home"); introMusic(); toast(`✨ Eco aggiornata alla ${APP_VERSION}!`); }, 0); return; }
  }
  setTimeout(bootSound, 0);                                                     // 🔔 suono d'avvio: solo quando c'è l'animazione dell'intro
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const timers = []; let done = false;
  const at = (ms, fn) => timers.push(setTimeout(fn, reduced ? 0 : ms));

  function shrink() {
    if (done) return; done = true;
    timers.forEach(clearTimeout);
    el.classList.remove("ring", "punch"); el.classList.add("go", "landed");
    const a = el.getBoundingClientRect();
    Object.assign(el.style, { left: a.left + "px", top: a.top + "px", width: a.width + "px", height: a.height + "px", borderRadius: "0px" });
    el.offsetWidth;
    const r = logo.getBoundingClientRect(), hs = logo.querySelector("svg")?.getBoundingClientRect().width || 44;
    el.style.setProperty("--hs", Math.round(hs) + "px");                           // il simbolo diventa grande ESATTAMENTE come quello del logo vero (44 o 34 px)
    el.classList.add("shrink", "small");
    Object.assign(el.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px",
      borderRadius: "24px", boxShadow: "0 10px 40px #6c5ce766" });
    setTimeout(() => { el.remove(); login.classList.remove("pre"); login.classList.add("enter"); setWhere("home"); introMusic(); }, reduced ? 0 : 1080);
  }
  at(500,  () => el.classList.add("go"));
  at(1650, () => el.classList.add("landed"));
  at(1950, () => { el.classList.add("ring"); navigator.vibrate?.([200, 90, 200, 450, 200, 90, 200]); });
  at(3950, () => { el.classList.remove("ring"); el.classList.add("punch"); });
  at(4400, shrink);
  el.addEventListener("click", shrink);
  $("skipIntro").addEventListener("click", e => {
    e.stopPropagation(); if (done) return; done = true;
    timers.forEach(clearTimeout);
    el.remove(); login.classList.remove("pre"); login.classList.add("quick");
    setWhere("home"); introMusic();
  });
})();

/* =====================================================================
   🎵 MUSICA D'INIZIO: una canzone a caso da www/musiche (lista in musiche/lista.js, fatta da musiche.js)
   Va in loop; sfuma quando entri in chiamata e riparte quando esci.
   La scritta "Eco" rimbalza sui BASSI: se c'è "canzone-bass.mp3" ascolto quella (muta, solo per l'app),
   altrimenti ascolto le note basse della canzone stessa.
   Sotto c'è il "lettore": nome, artista, onda in diretta, barra della durata e il tasto per silenziarla.
   ===================================================================== */
const IM = { a: null, b: null, VOL: 0.55, VOL0: 0.55, song: null, muted: localStorage.getItem("eco-im-muted") === "1", hist: new Array(96).fill(0) };   // 🔇 la musica silenziata resta silenziata anche la volta dopo
const imOn = () => localStorage.getItem("eco-intro-music") !== "0";
/* 🔔 SUONO D'AVVIO: www/suoni/AvvioEco.mp3, quando apri Eco (non quando parte nascosta con Windows).
   Si spegne in Impostazioni → «Suono d'avvio». Mentre suona, la musica dell'intro sta più bassa. */
const BOOT = { a: null, on: false, VOL: 0.6, DUCK: 0.25 };                     // VOL = volume del suono, DUCK = quanto resta la musica (25%)
const bootOn = () => localStorage.getItem("eco-boot-snd") !== "0";
function bootSound() {
  if (!bootOn() || S.hiddenPC || BOOT.a || document.hidden) return;
  const a = BOOT.a = new Audio("suoni/AvvioEco.mp3"); a.volume = BOOT.VOL;
  const end = () => { if (!BOOT.on) return; BOOT.on = false; imDuck(false); };
  a.onended = end; a.onerror = end;
  a.play().then(() => { BOOT.on = true; imDuck(true); setTimeout(end, 8000); }).catch(() => {});   // se il telefono non lo lascia partire da solo, pazienza
}
// la musica dell'intro "fa spazio" al suono d'avvio e poi torna al suo volume
function imDuck(on) {
  IM.VOL = on ? IM.VOL0 * BOOT.DUCK : IM.VOL0;
  const a = IM.a; if (!a || a.paused || IM.muted || IM.ending || IM.away) return;
  imFade(a, IM.VOL, on ? 300 : 1500);
}
document.documentElement.classList.toggle("np-space", imOn());         // spazio per il lettore già pronto prima dell'intro
// porta piano piano il volume di un audio a "to" in "ms" millisecondi
function imFade(a, to, ms, then) {
  clearInterval(a._fade); const from = a.volume, t0 = performance.now();
  a._fade = setInterval(() => {
    const k = Math.min(1, (performance.now() - t0) / ms); a.volume = Math.max(0, Math.min(1, from + (to - from) * k));
    if (k >= 1) { clearInterval(a._fade); then?.(); }
  }, 30);
}
async function imPick() {
  if (!window.ECO_MUSICHE) { try { await loadScript("musiche/lista.js"); } catch (e) {} }
  const L = (window.ECO_MUSICHE || []).filter(c => c.file && c.casuale !== false);   // quelle "solo a mano" (es. Eco Wrapped) non escono mai a caso
  if (!L.length) return null;
  const last = localStorage.getItem("eco-last-song");
  const pool = L.length > 1 ? L.filter(c => c.file !== last) : L;       // se ce ne sono più di una, non la stessa di prima
  const s = pool[Math.floor(Math.random() * pool.length)];
  localStorage.setItem("eco-last-song", s.file);
  return s;
}
async function introMusic(pick) {
  if (IM.a || IM.starting || !imOn() || S.hiddenPC || S.inCall) return;
  if (imAway()) { IM.later = true; return; }                            // app non visibile: parte quando torni
  IM.starting = true;
  const song = pick || await imPick().catch(() => null);
  IM.starting = false;
  if (!song || IM.a || S.inCall || S.hiddenPC || !imOn()) return;
  const a = IM.a = new Audio("musiche/" + song.file); a.volume = 0; IM.song = song;
  const b = IM.b = song.bassi ? new Audio("musiche/" + song.bassi) : null;
  imBeatSetup(a, b);
  IM.ending = false;
  $("npName").textContent = song.nome || "Senza nome"; $("npArt").textContent = song.artista || "";
  npPaintMute();
  // negli ultimi 3 secondi sfuma, poi riparte da capo (insieme ai bassi) salendo piano: un giro dopo l'altro
  a.ontimeupdate = () => {
    if (!IM.ending && !IM.muted && a.duration && a.duration - a.currentTime < 3) { IM.ending = true; imFade(a, 0, (a.duration - a.currentTime) * 1000); }
    if (b && !b.paused && !b.ended && Math.abs(b.currentTime - a.currentTime) > 0.12) b.currentTime = a.currentTime;   // bassi sempre a tempo
  };
  a.onended = () => { if (IM.a !== a) return; IM.ending = false; a.currentTime = 0; if (b) b.currentTime = 0; if (!IM.away) start().catch(() => {}); };
  const start = () => IM.muted ? Promise.resolve() : Promise.all([a.play(), b?.play().catch(() => {})]).then(() => { IM.ctx?.resume?.(); imFade(a, IM.VOL, 1500); });
  start().catch(() => {
    // il telefono non fa partire la musica da sola: parte al primo tocco
    const once = () => { document.removeEventListener("pointerdown", once, true); document.removeEventListener("keydown", once, true); if (IM.a === a && !S.inCall) start().catch(() => {}); };
    document.addEventListener("pointerdown", once, true); document.addEventListener("keydown", once, true);
  });
  log(`musica: ${song.nome} — ${song.artista}${b ? " (con i bassi)" : ""}`);
}
// --- 📱 app in sottofondo (telefono) o ridotta a icona (PC): la musica si ferma; quando torni riparte da dove era ---
function imAway() { return document.hidden || IM.paused; }
function imBackground(away) {
  IM.paused = away;
  const a = IM.a, b = IM.b;
  if (away) {
    if (!a || IM.away) return;
    IM.away = true;
    imFade(a, 0, 250, () => { if (IM.a === a && IM.away) { a.pause(); b?.pause(); } });
  } else {
    if (IM.away) {
      IM.away = false;
      if (a && IM.a === a && !S.inCall && !IM.muted) Promise.all([a.play(), b?.play().catch(() => {})]).then(() => { if (b) b.currentTime = a.currentTime; IM.ctx?.resume?.(); imFade(a, IM.VOL, 1000); }).catch(() => {});
    } else if (IM.later && !IM.a && !S.inCall) { IM.later = false; introMusic(); }
  }
}
document.addEventListener("visibilitychange", () => imBackground(document.hidden));
document.addEventListener("pause", () => imBackground(true));          // Android: l'app va in sottofondo
document.addEventListener("resume", () => imBackground(false));
function introMusicStop(ms = 1500) {
  const a = IM.a, b = IM.b; IM.later = false; if (!a) return; IM.a = IM.b = null; IM.song = null; IM.away = false;
  imFade(a, 0, ms, () => { for (const x of [a, b]) if (x) { x.pause(); x.removeAttribute("src"); x.load(); } try { IM.srcs?.forEach(n => n.disconnect()); } catch (e) {} IM.srcs = []; });
}
// --- 🔇 silenzia / riprendi (con dissolvenza; riprende da dove era) ---
function npPaintMute() {
  const m = IM.muted;
  $("npMute").classList.toggle("off", m); $("npMute").title = m ? "Fai ripartire la musica" : "Silenzia la musica";
  $("npMute").innerHTML = m ? '<svg viewBox="0 0 24 24"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="m23 9-6 6M17 9l6 6"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg>';
}
$("npMute").onclick = () => {
  const a = IM.a, b = IM.b; IM.muted = !IM.muted; npPaintMute();
  try { localStorage.setItem("eco-im-muted", IM.muted ? "1" : "0"); } catch (e) {}
  if (!a) return;
  if (IM.muted) imFade(a, 0, 1200, () => { if (IM.muted) { a.pause(); b?.pause(); } });
  else {
    if (b) b.currentTime = a.currentTime;
    Promise.all([a.play(), b?.play().catch(() => {})]).then(() => { IM.ctx?.resume?.(); imFade(a, IM.VOL, 1200); }).catch(() => {});
  }
};
// --- 🎶 scegli la canzone: tendina con tutte le musiche (nome, artista, durata) ---
IM.durs = new Map();
function imDur(file) {
  if (IM.durs.has(file)) return Promise.resolve(IM.durs.get(file));
  return new Promise(ok => {
    const x = new Audio(); x.preload = "metadata";
    const done = d => { x.onloadedmetadata = x.onerror = null; x.removeAttribute("src"); IM.durs.set(file, d); ok(d); };
    x.onloadedmetadata = () => done(isFinite(x.duration) ? x.duration : 0); x.onerror = () => done(0);
    x.src = "musiche/" + file;
  });
}
const imTime = d => d ? `${Math.floor(d / 60)}:${String(Math.floor(d % 60)).padStart(2, "0")}` : "…";
async function npList() {
  const box = $("npList");
  if (box.classList.contains("open")) { npListClose(); return; }
  if (!window.ECO_MUSICHE) { try { await loadScript("musiche/lista.js"); } catch (e) {} }
  const L = (window.ECO_MUSICHE || []).filter(c => c.file);
  box.innerHTML = `<div class="np-lt">🎶 Le musiche di Eco</div>` + (L.length ? L.map((c, i) => `<button class="np-li${IM.song?.file === c.file ? " sel" : ""}" data-i="${i}">
    <span class="np-ln"><b></b><small></small></span><span class="np-ld" data-f="">${imTime(IM.durs.get(c.file))}</span></button>`).join("") : `<div class="np-le">Nessuna canzone in www/musiche</div>`);
  box.querySelectorAll(".np-li").forEach(b => {
    const c = L[+b.dataset.i];
    b.querySelector("b").textContent = (IM.song?.file === c.file ? "▶ " : "") + (c.nome || c.file); b.querySelector("small").textContent = c.artista || "";
    imDur(c.file).then(d => { const el = b.querySelector(".np-ld"); if (el) el.textContent = imTime(d); });
    b.onclick = () => { npListClose(); npPlay(c); };
  });
  box.classList.remove("closing"); box.classList.add("open");
}
// si richiude scivolando di nuovo dietro al lettore
function npListClose() {
  const box = $("npList"); if (!box.classList.contains("open")) return;
  box.classList.remove("open"); box.classList.add("closing");
  clearTimeout(box._ct); box._ct = setTimeout(() => box.classList.remove("closing"), 450);
}
// passa a un'altra canzone: la vecchia sfuma, la nuova parte da capo
function npPlay(c) {
  if (IM.song?.file === c.file && IM.a) { if (IM.muted) $("npMute").click(); return; }
  localStorage.setItem("eco-last-song", c.file);
  IM.muted = false; npPaintMute(); try { localStorage.setItem("eco-im-muted", "0"); } catch (e) {}   // scegli una canzone = la vuoi sentire
  introMusicStop(400);
  setTimeout(() => introMusic(c), 420);
}
$("npPick").onclick = e => { e.stopPropagation(); npList(); };
$("npList").addEventListener("click", e => e.stopPropagation());
document.addEventListener("click", () => npListClose());
// --- la barra della durata (la puoi trascinare) ---
$("npSeek").addEventListener("pointerdown", () => IM.drag = true);
$("npSeek").addEventListener("pointerup", () => IM.drag = false);
$("npSeek").addEventListener("change", () => IM.drag = false);
$("npSeek").addEventListener("input", () => {
  const a = IM.a; if (!a?.duration) return;
  const t = +$("npSeek").value / 1000 * a.duration;
  a.currentTime = t; if (IM.b) IM.b.currentTime = Math.min(t, (IM.b.duration || t) - 0.05);
  if (IM.ending && a.duration - t > 3) { IM.ending = false; if (!IM.muted) imFade(a, IM.VOL, 600); }   // sei tornato indietro: niente sfumata finale
});
// --- la scritta Eco che rimbalza sui bassi + l'analisi per il lettore ---
function imBeatSetup(a, b) {
  try {
    IM.ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    const ctx = IM.ctx, an = IM.an ||= Object.assign(ctx.createAnalyser(), { fftSize: 1024, smoothingTimeConstant: 0 });
    const wv = IM.wv ||= Object.assign(ctx.createAnalyser(), { fftSize: 512, smoothingTimeConstant: 0 });
    IM.srcs = [];
    // la canzone va alle casse e all'analizzatore dell'onda
    const sa = ctx.createMediaElementSource(a); sa.connect(ctx.destination); sa.connect(wv); IM.srcs.push(sa);
    if (b) {
      // la traccia dei bassi entra solo nell'analizzatore: NON va alle casse, quindi non si sente
      const sb = ctx.createMediaElementSource(b); sb.connect(an); IM.srcs.push(sb);
    } else {
      // niente -bass: una copia della canzone passa da un filtro che tiene solo i bassi
      const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 140;
      sa.connect(lp); lp.connect(an); IM.srcs.push(lp);
    }
    IM.x = 1;
    if (!IM.raf) imBeatLoop();
  } catch (e) { log("musica (rimbalzo):", e.message); }
}
const npShow = () => !!IM.song && imOn() && !S.inCall && ($("login").classList.contains("active") || $("room").classList.contains("active"));
function imBeatLoop() {
  IM.raf = requestAnimationFrame(imBeatLoop);
  const els = [...document.querySelectorAll(".app-name")].filter(e => e.offsetParent !== null);
  const playing = IM.a && IM.an && !IM.a.paused;
  let target = 1;
  if (playing) {
    const d = IM.buf ||= new Float32Array(IM.an.fftSize); IM.an.getFloatTimeDomainData(d);
    let s = 0; for (let i = 0; i < d.length; i++) s += d[i] * d[i];
    const rms = Math.sqrt(s / d.length);
    // misura fissa in decibel (sempre la stessa, anche al secondo giro): -36 dB = fermo · 0 dB = bassi al massimo
    const lvl = Math.min(1, Math.max(0, (20 * Math.log10(rms + 1e-6) + 36) / 34));
    target = 1 + 0.13 * lvl * Math.min(1, IM.a.volume / IM.VOL);   // più forti i bassi → più grande (e sfuma con la musica)
  } else if (IM.x === 1 && !IM.a && !IM.song) {
    cancelAnimationFrame(IM.raf); IM.raf = 0;
    for (const e of document.querySelectorAll(".app-name")) e.style.scale = "";
    $("np").classList.add("hidden"); document.body.classList.remove("np-on"); return;
  }
  // stile FNF: al colpo di basso scatta grande, poi torna piano piano alla misura normale (niente rimbalzo all'indietro)
  const now = performance.now(), dt = Math.min(100, now - (IM.t || now)); IM.t = now;
  IM.x = 1 + (IM.x - 1) * Math.exp(-dt / 260);
  if (target > IM.x) IM.x = target;
  if (IM.x - 1 < 0.0005) IM.x = 1;
  for (const e of els) e.style.scale = IM.x.toFixed(4);
  npFrame(playing, (IM.x - 1) / 0.13);
}
// il lettore: colore che si schiarisce sui bassi, onda che scorre, barra della durata
function npFrame(playing, beat) {
  const np = $("np"), vis = npShow();
  np.classList.toggle("hidden", !vis); document.body.classList.toggle("np-on", vis); if (vis && np.offsetHeight) document.body.style.setProperty("--np-h", np.offsetHeight + "px");
  if (!vis) { $("npList").classList.remove("open", "closing"); return; }
  const nh = np.offsetHeight; if (nh && nh !== IM.nph) { IM.nph = nh; document.documentElement.style.setProperty("--nph", nh + "px"); }
  // dal colore dell'app al bianco, in base ai bassi
  const acc = IM.accRGB ||= (() => { const m = /#?([\da-f]{6})/i.exec(getComputedStyle(document.documentElement).getPropertyValue("--accent")) || [, "6c5ce7"]; return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)); })();
  const k = Math.max(0, Math.min(1, beat)) * 0.85, c = acc.map(v => Math.round(v + (255 - v) * k));
  np.style.setProperty("--npc", `rgb(${c.join(",")})`);
  // onda: nasce a destra, scorre verso sinistra e sparisce sfumando
  let amp = 0;
  if (playing && IM.wv) { const d = IM.wbuf ||= new Float32Array(IM.wv.fftSize); IM.wv.getFloatTimeDomainData(d); for (let i = 0; i < d.length; i++) amp = Math.max(amp, Math.abs(d[i])); amp = Math.min(1, amp * 1.6); }
  IM.hist.push(amp); IM.hist.shift();
  const cv = $("npWave"), dpr = devicePixelRatio || 1, W = cv.clientWidth * dpr, H = cv.clientHeight * dpr;
  if (W && H) {
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const g = cv.getContext("2d"), n = IM.hist.length, mid = H / 2;
    g.clearRect(0, 0, W, H);
    g.beginPath();
    for (let i = 0; i < n; i++) { const x = i / (n - 1) * W, y = mid + (i % 2 ? 1 : -1) * IM.hist[i] * mid * 0.92; i ? g.lineTo(x, y) : g.moveTo(x, y); }
    g.strokeStyle = "#22c55e"; g.lineWidth = 2 * dpr; g.lineJoin = "round"; g.stroke();
    g.globalCompositeOperation = "destination-out";
    const f = g.createLinearGradient(0, 0, W * 0.45, 0); f.addColorStop(0, "rgba(0,0,0,1)"); f.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = f; g.fillRect(0, 0, W * 0.45, H); g.globalCompositeOperation = "source-over";
  }
  const a = IM.a;
  if (a?.duration && !IM.drag) { $("npSeek").value = Math.round(a.currentTime / a.duration * 1000); $("npSeek").style.setProperty("--p", (a.currentTime / a.duration * 100).toFixed(2) + "%"); }
  else if (IM.drag) $("npSeek").style.setProperty("--p", (+$("npSeek").value / 10).toFixed(2) + "%");
}
function paintImSeg() { $("imSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === (imOn() ? "1" : "0"))); }
function paintBootSeg() { $("bootSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === (bootOn() ? "1" : "0"))); }
$("bootSeg").querySelectorAll("button").forEach(b => b.onclick = () => {
  localStorage.setItem("eco-boot-snd", b.dataset.v); paintBootSeg();
  if (b.dataset.v === "1") { const t = new Audio("suoni/AvvioEco.mp3"); t.volume = BOOT.VOL; t.play().catch(() => {}); }   // te lo faccio sentire
});
paintBootSeg();
$("imSeg").querySelectorAll("button").forEach(b => b.onclick = () => { localStorage.setItem("eco-intro-music", b.dataset.v); paintImSeg(); document.documentElement.classList.toggle("np-space", imOn()); if (b.dataset.v === "0") introMusicStop(800); else introMusic(); });
paintImSeg();

/* =====================================================================
   INGRESSO
   ===================================================================== */
$("nameInput").value = localStorage.getItem("eco-name") || "";
S.where = "intro";
setTimeout(() => startBackground(), 0);

function updateEntry() {
  const priv = $("pwInput").value.trim() !== "";
  $("pwHint").classList.toggle("priv", priv);
  $("pwHint").textContent = priv ? "🔒 Con password: entri in una stanza privata"
    : groupPw() ? "🌍 Senza password: entri nella generica del gruppo (usa la password salvata 🔒)" : "🌍 Senza password: entri nella chiamata generica";
  $("enterBtn").textContent = priv ? "Entra nella stanza privata" : "Entra nella chiamata generica";
}
$("pwInput").addEventListener("input", updateEntry);
updateEntry();

$("pwToggle").onclick = () => {
  const pw = $("pwInput"), willShow = pw.type === "password";
  pw.type = willShow ? "text" : "password";
  $("pwToggle").classList.toggle("on", willShow);
};
$("nameInput").addEventListener("keydown", e => { if (e.key === "Enter") $("enterBtn").click(); });
$("pwInput").addEventListener("keydown", e => { if (e.key === "Enter") $("enterBtn").click(); });

$("enterBtn").onclick = async () => {
  const name = $("nameInput").value.trim();
  if (!name) {
    const f = $("nameInput"); f.classList.remove("shake-x"); f.offsetWidth; f.classList.add("shake-x");
    f.focus(); toast("Scrivi prima il tuo nome"); return;
  }
  localStorage.setItem("eco-name", name);
  const nameChanged = name !== S.name;
  S.name = name; S.look = loadLook(name); S.color = S.look.c1;
  const oldKey = S.roomKey;
  await setRoom($("pwInput").value.trim());
  if (S.roomKeyActive && S.roomKey !== oldKey) {           // ero nella generica in sottofondo ma vado in un'altra stanza
    const k = S.roomKey, gen = S.isGeneric, pw = S.password, pv = S.priv;
    leaveRoom(); S.roomKey = k; S.isGeneric = gen; S.password = pw; S.priv = pv;
  }
  if (S.roomKeyActive && nameChanged) announce();
  enterRoom();
};

/* =====================================================================
   STANZA (presenza: chi c'è, chi è in chiamata)
   ---------------------------------------------------------------------
   • Il centralino PeerJS serve SOLO per trovarsi la prima volta (i "posti").
   • Appena sei collegato a qualcuno, tutto il resto passa tra voi:
     ognuno manda ogni 2,5 s il proprio stato e l'elenco di chi vede,
     e i messaggi per creare i collegamenti possono passare tramite un
     amico in comune. Così se il centralino si stacca non succede niente.
   • Se due di voi proprio non riescono a collegarsi, un amico collegato
     a entrambi fa da "ponte" per audio e video.
   ===================================================================== */
const PROTO = 3;                                   // versione del modo di parlarsi (le versioni vecchie non si capiscono)
const slotId = i => `${ID_PREFIX}-${S.roomKey}-${i}`;
const inRoom = id => typeof id === "string" && id.startsWith(`${ID_PREFIX}-${S.roomKey}-`);
const now = () => Date.now();
S.uid = Math.random().toString(36).slice(2, 10) + now().toString(36);   // chi sono (anche se cambio posto)
S.v = now(); S.gone = new Map(); S.relays = new Map(); S.myId = "";
// Solo per i test: ?block=2,3 fa finta che i posti 3 e 4 siano irraggiungibili direttamente
const TEST_BLOCK = new Set((new URLSearchParams(location.search).get("block") || "").split(",").filter(Boolean));
const blocked = id => TEST_BLOCK.has(slotOf(id));
const nameOf = p => p && p.name !== "…" ? p.name : "un amico";

function getInfo(id, create) {
  let info = S.peers.get(id);
  if (!info && create && id !== S.myId && inRoom(id)) {
    info = { id, uid: "", v: 0, name: "…", color: "#636e72", look: null, inCall: false, cam: true, mic: true, saver: false, pv: 0,
             conn: null, pc: null, dc: null, L: null, tx: null, stream: null, relayStream: null, relayVia: "", relayMap: new Map(),
             born: now(), lastDirect: 0, lastVia: 0, links: [], media: [], bad: [], linkBad: false, res: 0, q: 3 };
    S.peers.set(id, info);
  }
  return info;
}
const dcOpen   = p => p?.dc?.readyState === "open";
const anyOpen  = p => dcOpen(p) || !!p?.conn?.open;
const isDirect = p => anyOpen(p) && now() - p.lastDirect < 9000;
const mediaUp  = p => p?.pc?.connectionState === "connected";

function sendTo(p, msg) {
  if (dcOpen(p)) { try { p.dc.send(JSON.stringify(msg)); return true; } catch (e) {} }
  if (p?.conn?.open) { try { p.conn.send(msg); return true; } catch (e) {} }
  return false;
}
// manda un messaggio a qualcuno: direttamente, oppure tramite un amico che è collegato a lui
function relayFor(id) {
  for (const f of S.peers.values()) if (f.id !== id && isDirect(f) && f.links.includes(id)) return f;
  return null;
}
// Messaggi tramite il centralino: li uso solo per salutarsi e per il primo aggancio.
// Ogni messaggio è completo (gli indirizzi sono già dentro), così anche se il centralino ne perde qualcuno si riprova.
/* ---------------- Centralini: dove ci si saluta e ci si scambia il primo messaggio ----------------
   Uso più centralini pubblici e gratuiti INSIEME (ne basta uno che funzioni):
   • 4 "bacheche" MQTT (HiveMQ, EMQX, Mosquitto, Eclipse)
   • il centralino di PeerJS
   Tutto quello che passa da lì è CIFRATO con la chiave della stanza: chi gestisce
   i centralini vede solo lettere a caso. Dopo il primo aggancio si parla direttamente. */
const QS = new URLSearchParams(location.search);
const MQTT_URLS = QS.get("mqtt") ? QS.get("mqtt").split(",").filter(Boolean)
  : QS.get("signal") ? []                                             // test con centralino locale: niente bacheche
  : ["wss://broker.hivemq.com:8884/mqtt", "wss://broker.emqx.io:8084/mqtt", "wss://test.mosquitto.org:8081/mqtt", "wss://mqtt.eclipseprojects.io:443/mqtt"];
const NO_PEERJS = QS.get("nopeerjs") === "1";
S.hiddenPC = QS.get("nascosta") === "1";                              // PC avviato con Windows: nascosto                         // solo test
S.mq = []; S.seenN = new Map(); S.cryptoKey = null; S.topic = "";

// cifratura AES-GCM con la chiave della stanza (password, o "generica")
async function roomCrypto() {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("eco-cifra|" + (S.priv ? S.password : "generica")));
  S.cryptoKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  S.topic = "eco7k/" + (await sha("eco-bacheca|" + S.roomKey)).slice(0, 20);
}
async function seal(obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, S.cryptoKey, new TextEncoder().encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12); return out;
}
async function unseal(bytes) {
  try {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, S.cryptoKey, b.slice(12));
    return JSON.parse(new TextDecoder().decode(pt));
  } catch (e) { return null; }                                       // non è per noi (o è rovinato)
}
const b64 = u8 => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

/* Mini client MQTT 3.1.1 su WebSocket (solo quello che serve: collegarsi, iscriversi, pubblicare) */
class Mqtt {
  constructor(url) { this.url = url; this.host = url.split("/")[2]; this.ok = false; this.tries = 0; this.buf = new Uint8Array(0); this.pid = 1; this.open(); }
  open() {
    if (this.stopped) return;
    let ws; try { ws = new WebSocket(this.url, ["mqtt"]); } catch (e) { return this.retry(); }
    this.ws = ws; ws.binaryType = "arraybuffer";
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} }, 10000);
    ws.onopen = () => {
      const id = "eco" + Math.random().toString(36).slice(2, 12);
      this.send(0x10, [...this.str("MQTT"), 4, 0x02, 0, 60, ...this.str(id)]);
    };
    ws.onmessage = e => { const n = new Uint8Array(e.data), b = new Uint8Array(this.buf.length + n.length); b.set(this.buf); b.set(n, this.buf.length); this.buf = b; this.parse(); };
    ws.onclose = ws.onerror = () => {
      clearTimeout(t); clearInterval(this.ping);
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.ok && !this.subs) { log(`bacheca ${this.host}: collegamento perso`); renderRoom(); }
      this.ok = false; this.retry();
    };
    this._t = t;
  }
  retry() { if (this.stopped || this.rt) return; const w = Math.min(60000, 3000 * 2 ** this.tries++); this.rt = setTimeout(() => { this.rt = null; this.open(); }, w); }
  stop() { this.stopped = true; clearTimeout(this.rt); clearInterval(this.ping); try { this.ws?.close(); } catch (e) {} this.ok = false; }
  str(s) { const b = new TextEncoder().encode(s); return [b.length >> 8, b.length & 255, ...b]; }
  send(type, body) {
    const len = []; let n = body.length;
    do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; len.push(d); } while (n > 0);
    const pkt = new Uint8Array(1 + len.length + body.length); pkt[0] = type; pkt.set(len, 1); pkt.set(body, 1 + len.length);
    try { if (this.ws?.readyState === 1) this.ws.send(pkt); } catch (e) {}
  }
  parse() {
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      let mul = 1, len = 0, i = 1, d;
      do { if (i >= b.length) return; d = b[i++]; len += (d & 127) * mul; mul *= 128; } while (d & 128);
      if (b.length < i + len) return;
      const type = b[0] >> 4, body = b.subarray(i, i + len);
      this.buf = b.slice(i + len);
      if (type === 2) {                                                  // CONNACK
        clearTimeout(this._t);
        if (body[1] !== 0) { log(`bacheca ${this.host}: rifiutato (${body[1]})`); try { this.ws.close(); } catch (e) {} return; }
        this.ok = true; this.tries = 0;
        const sub = t => { const id = this.pid++; this.send(0x82, [id >> 8, id & 255, ...this.str(t), 0]); };
        this.ping = setInterval(() => this.send(0xC0, []), 30000);
        if (this.subs) { this.subs.forEach(sub); this.onUp?.(); continue; }   // client "ascolta la generica"
        log(`bacheca ${this.host}: collegato`);
        sub(S.topic + "/all"); sub(S.topic + "/u/" + S.myId.split("-").pop());
        busHello(); renderRoom();
      } else if (type === 3) {                                           // PUBLISH (QoS 0)
        const tl = (body[0] << 8) | body[1];
        if (this.onMsg) { this.onMsg(new TextDecoder().decode(body.slice(2, 2 + tl)), body.slice(2 + tl), !!(b[0] & 1)); continue; }
        busReceive(body.slice(2 + tl), this.host);
      }
    }
  }
  publish(topic, payload, retain) { if (this.ok) this.send(retain ? 0x31 : 0x30, [...this.str(topic), ...payload]); }
}

const peerjsUp = () => !!S.peer && !S.peer.destroyed && !S.peer.disconnected && !!S.peer.socket;
const srvUp = () => peerjsUp() || S.mq.some(m => m.ok);

// manda un messaggio tramite i centralini (a una persona, o a tutti se to è vuoto)
async function busSend(to, msg) {
  if (!S.cryptoKey || !S.myId) return false;
  const env = { f: S.myId, s: S.peer?.id || "", t: to || "", n: Math.random().toString(36).slice(2, 12), m: msg };
  const box = await seal(env);
  let sent = false;
  for (const m of S.mq) if (m.ok) { m.publish(S.topic + (to ? "/u/" + to.split("-").pop() : "/all"), box); sent = true; }
  if (peerjsUp()) {
    const x = b64(box);
    const pjSend = pid => { try { const c = S.peer.connect(pid, { metadata: { eco: 4, x }, serialization: "json" }); setTimeout(() => { try { c?.close(); } catch (e) {} }, 4000); sent = true; } catch (e) {} };
    if (to) { const pid = S.peers.get(to)?.pid; if (pid) pjSend(pid); }
    else if ((S.pjHellos = (S.pjHellos || 0) + 1) <= 3 || S.pjHellos % 4 === 0 || !S.mq.some(m => m.ok)) { let k = 0; for (let j = 0; j < MAX_SLOTS; j++) { const pid = slotId(j); if (pid !== S.peer.id) setTimeout(() => peerjsUp() && pjSend(pid), 150 * k++); } }
  }
  return sent;
}
const srvSend = (id, msg) => { if (!srvUp()) return false; busSend(id, msg); return true; };

async function busReceive(bytes, via) {
  const env = await unseal(bytes);
  if (!env || !inRoom(env.f) || env.f === S.myId || (env.t && env.t !== S.myId)) return;
  if (S.seenN.has(env.n)) return;                                    // arrivato anche da un altro centralino
  S.seenN.set(env.n, now());
  if (S.seenN.size > 600) for (const [k, t] of S.seenN) if (now() - t > 60000) S.seenN.delete(k);
  const info = getInfo(env.f, true); if (!info) return;
  if (env.s) info.pid = String(env.s);
  onSrvMsg(env.f, env.m);
}
// "ci sono!" a tutta la stanza
function busHello() { if (S.myId && srvUp()) busSend("", { t: "hello", st: helloState() }); }

function onSrvMsg(src, d) {
  if (!inRoom(src) || src === S.myId || blocked(src) || !d || typeof d !== "object") return;
  const info = getInfo(src, true); if (!info) return;
  info.lastSrv = now();
  if (d.t === "hello") {                                   // "ci sono": mi dice chi è; io rispondo
    if (!isDirect(info) && d.st && (d.st.uid !== info.uid || (+d.st.v || 0) > info.v)) { info.pv = +d.st.pv || 1; applyState(info, d.st); }
    if (!d.ack && !dcOpen(info)) srvSend(src, { t: "hello", ack: 1, st: helloState() });
    if (!mediaUp(info) && !dcOpen(info)) ensureLink(info);
    renderAll();
  } else onRemote(info, d);
}
const helloState = () => { const m = stateMsg(); delete m.peers; delete m.links; delete m.media; delete m.bad; return m; };
const canRoute = id => anyOpen(S.peers.get(id)) || !!relayFor(id) || srvUp();
function route(id, msg) {
  const p = S.peers.get(id);
  if (dcOpen(p) && mediaUp(p) && sendTo(p, msg)) return true;          // collegamento diretto sano
  // collegamento incerto (o assente): lo mando per tutte le strade che ho
  const direct = anyOpen(p) && sendTo(p, msg);
  if (direct && msg.t !== "sig") return true;
  const f = relayFor(id);
  if (f && sendTo(f, { t: "fwd", to: id, from: S.myId, m: msg })) return true;
  return srvSend(id, msg) || direct;
}

function stateMsg() {
  const all = [...S.peers.values()], direct = all.filter(isDirect);
  return { t: "state", pv: PROTO, uid: S.uid, v: S.v, fid: window.FR?.me?.id || "", name: S.name, color: S.look.c1, look: S.look,
    ghost: S.ghost ? 1 : 0, inCall: S.inCall, ce: S.inCall ? Math.max(0, Date.now() - S.roomStart) : 0, wk: wrShare(), sbl: 1, kid: KID.on, cam: S.cam && !S.noCamera, mic: S.mic, saver: S.saver, where: S.where, net: netType(), share: !!S.share, wb: !!S.wb?.open, shareSid: S.shareMs.id, dev: IS_MOBILE ? "telefono" : "PC", ver: APP_VERSION, upd: UPD.offer, md: mdShare(),
    links: direct.map(p => p.id),                                   // con chi sono collegato
    media: all.filter(mediaUp).map(p => p.id),                      // con chi il collegamento audio/video funziona
    bad:   all.filter(p => p.linkBad && !mediaUp(p)).map(p => p.id),// con chi non riesco a collegarmi
    peers: direct.filter(p => p.name !== "…").map(p => ({ id: p.id, uid: p.uid, v: p.v, name: p.name, color: p.color, look: p.look,
             inCall: p.inCall, cam: p.cam, mic: p.mic, saver: p.saver, where: p.where, net: p.net, share: p.share, dev: p.dev })) };
}
// qualcosa di mio è cambiato: lo dico subito a tutti
function announce() {
  S.v++; const m = stateMsg();
  for (const p of S.peers.values()) {
    if (dcOpen(p) && mediaUp(p)) sendTo(p, m);
    else { if (anyOpen(p)) sendTo(p, m); srvSend(p.id, { t: "hello", ack: 1, st: helloState() }); }   // collegamento incerto: lo mando anche così
  }
}

// 👥 gli avvisi «ha aperto Eco» / «è uscito» li mostro solo per gli AMICI (gli altri nella stanza generica restano nella lista, senza disturbare)
const isFriendInfo = info => { try { return !!(info?.fid && typeof frRel === "function" && frRel(info.fid) === "friend"); } catch (e) { return false; } };
function applyState(info, d) {
  const wasIn = info.inCall, isNew = info.name === "…";
  info.uid = String(d.uid || info.uid || "").slice(0, 40); info.v = +d.v || 0;
  info.name  = String(d.name || "Amico").slice(0, 16);
  info.fid   = /^[a-z0-9]{10}$/.test(d.fid || "") ? d.fid : "";          // il suo Eco ID (per "＋ Amico")
  info.color = safeColor(d.color);
  info.look  = cleanLook(d.look, info.name) || defaultLook(info.name);
  wantPhoto(info);
  info.inCall = !!d.inCall; info.kid = !!d.kid; info.cam = !!d.cam; info.mic = !!d.mic; info.saver = !!d.saver;
  info.where = ["intro", "home", "room", "custom"].includes(d.where) ? d.where : "room";
  info.net = ["wifi", "cellular", "ethernet"].includes(d.net) ? d.net : "";
  const wasWB = info.wb; info.wb = !!d.wb;
  if (info.wb && !wasWB && S.inCall && info.inCall && !isNew && !S.wb.open) { toast(`🖍️ ${info.name} ha aperto la lavagna (menu ⌃ → Lavagna)`); $("wbBadge").classList.remove("hidden"); }
  info.ver = /^[\d.]{1,10}$/.test(d.ver || "") ? d.ver : "";
  info.md = cleanMd(d.md);
  const okv = x => /^[\d.]{1,10}$/.test(x || "") ? x : null;
  info.upd = { pc: okv(d.upd?.pc), apk: okv(d.upd?.apk), web: okv(d.upd?.web), nat: +d.upd?.nat || 0 };
  const wasShare = info.share; info.share = !!d.share;
  info.shareSid = String(d.shareSid || "").slice(0, 64); info.dev = d.dev === "PC" ? "PC" : d.dev === "telefono" ? "telefono" : "";
  if (info.share && !wasShare && S.inCall && !isNew) toast(`🖥️ ${info.name} sta condividendo lo schermo`);
  if (isNew) { const open = info.where === "intro" || info.where === "home"; if (!open || isFriendInfo(info)) toast(open ? `${info.name} ha aperto ${APP_NAME}` : `${info.name} è nella stanza`); log(`[${info.name}] è nella stanza`); }
  if (wasIn !== info.inCall) {
    if (info.inCall && S.inCall && !isNew && anyOpen(info)) sendTo(info, stateMsg());     // gli dico subito da quanto dura la chiamata
    if (S.inCall && !isNew) toast(info.inCall ? `${info.name} è entrato in chiamata` : now() - (info.afkAt || 0) < 15000 ? `😴 ${info.name} era inattivo ed è uscito dalla chiamata` : `${info.name} ha lasciato la chiamata`);
    syncMedia(info);
  }
}

// un messaggio arrivato DIRETTAMENTE da rid
function onMsg(rid, d) {
  if (!d || typeof d !== "object") return;
  const info = getInfo(rid, true); if (!info) return;
  info.lastDirect = now();
  if (d.t === "state") return onState(info, d);
  if (d.t === "who") { sendTo(info, stateMsg()); return; }
  if (d.t === "fwd") {                                   // messaggio da passare (o passato) tramite un amico
    if (d.to === S.myId) { if (inRoom(d.from)) { const src = getInfo(d.from, true); if (src) onRemote(src, d.m); } }
    else { const dst = S.peers.get(d.to); if (anyOpen(dst)) sendTo(dst, d); }
    return;
  }
  onRemote(info, d);
}
// messaggi che possono arrivare sia diretti che tramite un amico
function onRemote(info, m) {
  if (!m) return;
  if (m.t === "sig") onSig(info, m);
  else if (m.t === "bye") { log(`[${nameOf(info)}] è uscito dalla stanza`); dropPeer(info.id, "bye"); }
  else if (m.t === "relay") onRelayMap(info, m);
  else if (m.t === "chat") onChat(info, m);
  else if (m.t === "photo?") { if (m.h && [S.look.ph, S.look.pi, S.look.pk].includes(m.h) && S.photos.get(m.h)) route(info.id, { t: "photo", h: m.h, d: S.photos.get(m.h) }); }
  else if (m.t === "photo") onPhoto(m);
  else if (m.t === "sbq") info.sbQuiet = m.on ? now() : 0;
  else if (m.t === "sbp") sbHearPlay(info, m);
  else if (m.t === "wb") onWB(info, m);
  else if (m.t === "wb?") onWBAsk(info);
  else if (m.t === "wbs") onWBState(info, m);
  else if (m.t === "force") onForce(info, m);
  else if (m.t === "fp") onFP(info, m);
  else if (m.t === "cv") onCV(info, m);
  else if (m.t === "vc") window.onVC?.(info, m);
  else if (m.t === "dd") onDD(info, m);
  else if (m.t === "cin") onCin(info, m);
  else if (m.t === "pn") pnRemote(info, m);
  else if (m.t === "pns") pnSampleRx(info, m);
  else if (m.t === "rec") onRecMsg(info, m);
  else if (m.t === "upd?" || m.t === "updc" || m.t === "upde" || m.t === "updx") onUpd(info, m);
  else if (m.t === "afk") { info.afkAt = now(); info.afkWarnAt = 0; if (S.inCall) toast(`😴 ${info.name} era inattivo${m.by ? ` e ${m.by} l'ha fatto uscire` : " ed è uscito dalla chiamata"}`); }
  else if (m.t === "afkw") onAfkW(info, m);
  else if (m.t === "rx") rxRemote(info, m);
  else if (m.t === "afkkick") afkKicked(info);
}

function onState(info, d) {
  info.pv = +d.pv || 1;
  info.sbl = !!d.sbl;
  info.ghost = !!d.ghost;                                                // PC nascosto che passa solo gli aggiornamenti: non lo mostro                                                    // sa suonare la soundboard da sé (col suo volume)
  try { wrGot(info, d); } catch (e) {}
  // ⏱️ cronometro uguale per tutti: parte da quando è entrato il PRIMO. Lui mi dice da quanto dura per lui
  // (durata, non l'ora: così non conta se gli orologi dei telefoni sono un po' diversi) e io tengo la più lunga.
  const ce = +d.ce;
  if (S.inCall && d.inCall && ce > 0 && ce < 7 * 864e5) { const st = Date.now() - ce; if (st < S.roomStart - 1500) S.roomStart = st; }
  applyState(info, d);
  const ids = a => Array.isArray(a) ? a.map(String).slice(0, MAX_SLOTS) : [];
  info.links = ids(d.links); info.media = ids(d.media); info.bad = ids(d.bad);
  const t = now();
  for (const e of Array.isArray(d.peers) ? d.peers.slice(0, MAX_SLOTS) : []) {   // chi vede lui
    const id = String(e?.id || "");
    if (id === S.myId || !inRoom(id) || e.uid === S.uid) continue;
    const g = S.gone.get(id); if (g && g.uid === e.uid) continue;           // è appena uscito: non lo rimetto
    const x = getInfo(id, true); if (!x) continue;
    x.lastVia = t;
    if (!isDirect(x) && (e.uid !== x.uid || (+e.v || 0) > x.v)) applyState(x, e);
  }
  dedupe();
  renderAll();
}

// la stessa persona su due posti (es. è rientrata): tengo il più recente. E me stesso su un posto vecchio: lo tolgo.
function dedupe() {
  const seen = new Map();
  for (const p of [...S.peers.values()]) {
    if (!p.uid) continue;
    if (p.uid === S.uid) { dropPeer(p.id, "dup"); continue; }
    const o = seen.get(p.uid);
    if (!o) { seen.set(p.uid, p); continue; }
    const score = q => q.v * 2 + (isDirect(q) ? 1 : 0);
    const [keep, drop] = score(p) > score(o) ? [p, o] : [o, p];
    seen.set(p.uid, keep); dropPeer(drop.id, "dup");
  }
}

function wantPhoto(info) {
  const L = info.look || {};
  for (const h of [L.ph, L.pt && L.pi, L.pt && L.pk]) {
    if (!h || S.photos.has(h)) continue;
    S.phAsk ||= new Map();
    if (now() - (S.phAsk.get(h) || 0) < 8000) continue;
    S.phAsk.set(h, now());
    setTimeout(() => route(info.id, { t: "photo?", h }), 50);
  }
}
async function onPhoto(m) {
  if (!okPhoto(m.d) || typeof m.h !== "string" || S.photos.has(m.h)) return;
  if ((await sha(m.d)).slice(0, 12) !== m.h) return;          // deve essere proprio la foto annunciata
  S.photos.set(m.h, m.d); savePhotoCache(); renderAll();
}
function savePhotoCache() {
  const keep = [...S.photos].filter(([h, d]) => d.length < 60000).slice(-30);   // le immagini grandi non le tengo da parte
  try { localStorage.setItem("eco-photos", JSON.stringify(keep)); } catch (e) {}
}
function dropPeer(rid, why) {
  const info = S.peers.get(rid); if (!info) return;
  S.peers.delete(rid);
  if (info.uid) S.gone.set(rid, { uid: info.uid, t: now() });
  for (const k of [...S.relays.keys()]) if (k.split(">").includes(rid)) stopRelay(k);
  closeLink(info);
  try { info.conn?.close(); } catch (e) {}
  for (const p of S.peers.values()) if (p.relayVia === rid) { p.relayStream = null; p.relayVia = ""; }
  if (info.name !== "…" && why !== "dup" && (isFriendInfo(info) || (S.inCall && info.inCall))) toast(`${info.name} è uscito`);   // amici, o chi era in chiamata con me
  if (why === "timeout") log(`[${nameOf(info)}] non risponde più: lo tolgo`);
  if (S.inCall) applyAllLimits();
  renderAll();
}

/* ---------------- Collegamento diretto (dati + audio/video) ----------------
   Uno per ogni amico. I messaggi per crearlo passano dal canale che c'è già
   (o tramite un amico), NON dal centralino: così non si perdono. */
// Il collegamento lo inizia sempre chi ha l'ID più piccolo (l'altro glielo chiede con "want"):
// se lo iniziano tutti e due insieme, a volte uno dei due si blocca.
const starter = info => S.myId < info.id;
function ensureLink(info, force) {
  if (!S.myId) return null;
  if (info.pc && info.pc.signalingState !== "closed") return info.pc;
  if (!force && !canRoute(info.id)) return null;
  if (!force && !starter(info)) {
    if (now() - (info.wantAt || 0) > 4000) { info.wantAt = now(); route(info.id, { t: "sig", want: 1 }); }
    return null;
  }
  closeLink(info);
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const L = { sid: Math.random().toString(36).slice(2, 10), remoteSid: "", makingOffer: false, ignoreOffer: false, cands: [], born: now(), discSince: 0 };
  info.pc = pc; info.L = L; info.tx = {}; info.stream = null; info.relayMap = new Map();
  const label = `[collegamento ${nameOf(info)}]`;
  watchPc(pc, label);
  const dc = pc.createDataChannel("eco", { negotiated: true, id: 0, ordered: true });
  info.dc = dc;
  // chi inizia prepara già i "canali" per audio e video in tutti e due i versi: dopo basta accenderli
  if (starter(info)) for (const kind of ["audio", "video"]) info.tx[kind] = pc.addTransceiver(kind, { direction: "sendrecv" });
  dc.onopen = () => { if (info.dc !== dc) return; log(label, "COLLEGATO direttamente"); info.lastDirect = now(); info.linkBad = false; sendTo(info, stateMsg()); renderAll(); };
  dc.onmessage = e => { if (info.dc !== dc) return; let d; try { d = JSON.parse(e.data); } catch (x) { return; } onMsg(info.id, d); };
  dc.onclose = () => { if (info.dc === dc) { info.closedAt = now(); renderAll(); } };   // ha chiuso l'app (o il collegamento)
  // gli indirizzi trovati entro 1,5 s vanno dentro la descrizione; quelli trovati dopo li mando a parte
  pc.onicecandidate = e => { if (e.candidate && L.trickle && info.pc === pc && !blocked(info.id)) route(info.id, { t: "sig", sid: L.sid, c: e.candidate.toJSON() }); };
  pc.onnegotiationneeded = async () => {
    if (info.pc !== pc) return;
    // sto ancora rispondendo all'altro (es. ho appena aggiunto lo schermo condiviso): prima mando la risposta,
    // poi rifaccio la richiesta. Se no la mia offerta sovrascriveva la risposta e l'altro restava "non raggiungibile".
    if (L.answering) { L.negLater = true; return; }
    if (pc.signalingState !== "stable") return;
    try {
      L.makingOffer = true;
      await pc.setLocalDescription();
      await gathered(pc);
      const ok = route(info.id, { t: "sig", sid: L.sid, d: descOut(pc, info) });
      L.trickle = true;
      log(label, `mando offer (${L.sid})`, ok ? "" : "— NESSUNA STRADA");
    } catch (e) { log(label, "errore offerta:", e.message); }
    finally { L.makingOffer = false; }
  };
  pc.ontrack = e => onTrack(info, pc, e);
  pc.onconnectionstatechange = () => {
    if (info.pc !== pc) return;
    if (pc.connectionState === "connected") { info.linkBad = false; if (info.L) info.L.restarted = false; if (S.inCall) setTimeout(() => applyLimits(info), 300); }
    renderAll();
  };
  syncMedia(info);
  return pc;
}
function gathered(pc, ms = 1500) {
  return new Promise(res => {
    if (pc.iceGatheringState === "complete") return res();
    const t = setTimeout(res, ms);
    pc.addEventListener("icegatheringstatechange", () => { if (pc.iceGatheringState === "complete") { clearTimeout(t); res(); } });
  });
}
function descOut(pc, info) {
  const d = pc.localDescription.toJSON();
  if (blocked(info.id)) d.sdp = d.sdp.split("\r\n").filter(l => !l.startsWith("a=candidate")).join("\r\n");   // solo test
  return d;
}
function closeLink(info) {
  const pc = info.pc;
  info.pc = null; info.dc = null; info.L = null; info.tx = null; info.stream = null;
  for (const k of [...S.relays.keys()]) if (S.relays.get(k).pc === pc) S.relays.delete(k);
  try { pc?.close(); } catch (e) {}
  removeMeter(info.id);
}

// "Perfect negotiation": se ci si chiama a vicenda nello stesso momento, chi ha l'ID più grande cede
async function onSig(info, m) {
  if (m.c && blocked(info.id)) return;
  if (m.kick) {                                            // all'altro è cambiata la rete: rifaccio la strada
    if (starter(info) && info.pc) { log(`[collegamento ${nameOf(info)}] ha cambiato rete: cerco la nuova strada`); try { info.pc.restartIce(); } catch (e) {} }
    return;
  }
  if (m.want) {                                            // l'altro mi chiede di iniziare il collegamento
    if (!starter(info) || (info.pc && now() - info.L.born < 3000)) return;
    if (!mediaUp(info)) { log(`[collegamento ${nameOf(info)}] mi chiede di collegarci: inizio`); closeLink(info); ensureLink(info, true); }
    return;
  }
  const desc = m.d && typeof m.d === "object" ? m.d : null;
  let pc = info.pc;
  if (desc?.type === "offer" && pc && info.L.remoteSid && m.sid !== info.L.remoteSid) {
    log(`[collegamento ${nameOf(info)}] l'altro ha ricominciato il collegamento: ricomincio anch'io`);
    closeLink(info); pc = null;
  }
  if (!pc) { if (desc?.type !== "offer") return; pc = ensureLink(info, true); if (!pc) return; }
  const L = info.L;
  if (desc && !L.remoteSid) L.remoteSid = m.sid;
  if (L.remoteSid && m.sid !== L.remoteSid) return;                 // messaggio di un collegamento vecchio
  const polite = S.myId > info.id;
  if (desc && desc.sdp === L.lastSdp) return;                       // arrivato due volte (da due strade)
  if (desc) L.lastSdp = desc.sdp;
  if (desc) log(`[collegamento ${nameOf(info)}] ricevuto ${desc.type} (${m.sid}) stato=${pc.signalingState} offrendo=${L.makingOffer}`);
  try {
    if (desc) {
      const collision = desc.type === "offer" && (L.makingOffer || pc.signalingState !== "stable");
      L.ignoreOffer = !polite && collision;
      if (L.ignoreOffer) return;
      if (desc.type === "answer" && pc.signalingState !== "have-local-offer") return;
      await pc.setRemoteDescription(desc);
      const cl = (desc.sdp.match(/^a=candidate:.*$/gm) || []).map(l => { const f = l.split(" "); return `${f[7]}/${f[2].toLowerCase()} ${maskIp(f[4]) || (f[4].endsWith(".local") ? "mDNS" : f[4])}`; });
      log(`[collegamento ${nameOf(info)}] indirizzi dell'altro (${cl.length}): ${[...new Set(cl)].slice(0, 8).join(", ") || "nessuno nella descrizione"}`);
      for (const c of L.cands.splice(0)) if (c.sid === L.remoteSid) { try { await pc.addIceCandidate(c.c); } catch (e) {} }
      if (desc.type === "offer" && !starter(info)) {         // uso i canali audio/video preparati dall'altro, in tutti e due i versi
        for (const tr of pc.getTransceivers()) {
          const kind = tr.receiver.track?.kind;
          if (kind && !info.tx[kind] && tr.mid != null) { tr.direction = "sendrecv"; info.tx[kind] = tr; }
        }
        syncMedia(info);
      }
      if (desc.type === "offer") {
        L.answering = true;
        try {
          await pc.setLocalDescription();
          await gathered(pc);
          if (pc.localDescription?.type === "answer") route(info.id, { t: "sig", sid: L.sid, d: descOut(pc, info) });
          L.trickle = true;
        } finally {
          L.answering = false;
          if (L.negLater) { L.negLater = false; setTimeout(() => { if (info.pc === pc && pc.signalingState === "stable") pc.onnegotiationneeded?.(); }, 50); }
        }
      }
    } else if (m.c) {
      if (!pc.remoteDescription) { L.cands.push({ sid: m.sid, c: m.c }); return; }
      try { await pc.addIceCandidate(m.c); } catch (e) { if (!L.ignoreOffer) log(`[collegamento ${nameOf(info)}] indirizzo scartato`); }
    }
  } catch (e) { log(`[collegamento ${nameOf(info)}] errore:`, e.message); }
}

// mando (o smetto di mandare) audio e video a questo amico: solo se siamo in chiamata tutti e due
function syncMedia(info) {
  const pc = info.pc; if (!pc || pc.signalingState === "closed") return;
  const want = S.inCall && info.inCall && !!S.local;
  for (const kind of ["audio", "video"]) {
    const track = !want ? null : kind === "audio" && sbOut() ? sbOut() : kind === "video" && fxOut() ? fxOut() : S.local.getTracks().find(t => t.kind === kind) || null;
    const tr = info.tx[kind];
    if (tr && tr.sender.track !== track) tr.sender.replaceTrack(track).catch(() => {});
  }
  // schermo condiviso: un canale in più (la fotocamera continua a funzionare)
  const scr = want && S.share ? S.share : null;
  if (!info.tx.screen) { if (scr) info.tx.screen = pc.addTransceiver(scr, { direction: "sendonly", streams: [S.shareMs] }); }
  else if (info.tx.screen.sender.track !== scr) info.tx.screen.sender.replaceTrack(scr).catch(() => {});
  if (want) setTimeout(() => applyLimits(info), 600);
}

function onTrack(info, pc, e) {
  if (info.pc !== pc) return;
  e.track.onmute = e.track.onunmute = () => renderGrid();
  const sid = e.streams[0]?.id, of = sid && info.relayMap.get(sid);
  if (sid && sid === info.shareSid) {                       // il suo schermo condiviso
    info.shareStream = e.streams[0];
    renderAll(); return;
  }
  if (of) {                                                  // audio/video di un altro amico, arrivato tramite ponte
    const x = S.peers.get(of); if (!x) return;
    x.relayStream = e.streams[0]; x.relayVia = info.id;
    if (!mediaUp(x)) addMeter(x.id, x.relayStream);
    renderAll(); return;
  }
  info.stream ||= new MediaStream();
  for (const t of info.stream.getTracks()) if (t.kind === e.track.kind && t !== e.track) info.stream.removeTrack(t);
  if (!info.stream.getTracks().includes(e.track)) info.stream.addTrack(e.track);
  if (e.track.kind === "audio") addMeter(info.id, info.stream);
  renderAll();
}

/* ---------------- Ponte: se A e B non riescono a collegarsi, io (collegato a tutti e due) passo i loro video ---------------- */
function planRelays() {
  const want = new Set();
  if (S.inCall) {
    const mine = [...S.peers.values()].filter(p => p.inCall && mediaUp(p) && p.stream);
    for (const X of mine) for (const Y of mine) {
      if (X === Y || X.media.includes(Y.id) || Y.media.includes(X.id)) continue;        // si vedono già da soli
      if (!X.bad.includes(Y.id) && !Y.bad.includes(X.id)) continue;                        // non hanno (ancora) problemi
      // fa da ponte il primo (ID più piccolo) tra quelli in chiamata collegati a tutti e due
      const who = [S.myId, ...[...S.peers.values()].filter(F => F.inCall && F.media.includes(X.id) && F.media.includes(Y.id)).map(F => F.id)].sort();
      if (who[0] === S.myId) want.add(X.id + ">" + Y.id);
    }
  }
  for (const [k, r] of [...S.relays]) {
    const X = S.peers.get(r.x), Y = S.peers.get(r.y);
    if (!want.has(k) || !X || !Y || Y.pc !== r.pc || X.stream !== r.src) stopRelay(k);
  }
  for (const k of want) if (!S.relays.has(k)) startRelay(k);
}
function startRelay(k) {
  const [xid, yid] = k.split(">"), X = S.peers.get(xid), Y = S.peers.get(yid);
  if (!X?.stream || !Y?.pc || !dcOpen(Y)) return;
  const ms = new MediaStream(X.stream.getTracks());
  sendTo(Y, { t: "relay", of: xid, sid: ms.id });               // prima dico a Y di chi sono questi video…
  const tx = ms.getTracks().map(t => Y.pc.addTransceiver(t, { direction: "sendonly", streams: [ms] }));   // …poi li mando
  S.relays.set(k, { x: xid, y: yid, pc: Y.pc, src: X.stream, tx });
  log(`faccio da ponte: ${X.name} → ${Y.name}`);
  setTimeout(() => {                                             // il ponte manda video più leggero
    for (const tr of tx) if (tr.sender.track?.kind === "video") {
      const p = tr.sender.getParameters(); if (!p.encodings?.length) p.encodings = [{}];
      Object.assign(p.encodings[0], { maxBitrate: 700_000, maxFramerate: 24 });
      tr.sender.setParameters(p).catch(() => {});
    }
  }, 1500);
}
function stopRelay(k) {
  const r = S.relays.get(k); if (!r) return;
  S.relays.delete(k);
  for (const tr of r.tx) { try { tr.sender.replaceTrack(null); tr.direction = "inactive"; } catch (e) {} }
  const Y = S.peers.get(r.y);
  if (Y) sendTo(Y, { t: "relay", of: r.x, stop: true });
  log(`smetto di fare da ponte: ${nameOf(S.peers.get(r.x))} → ${nameOf(Y)}`);
}
function onRelayMap(M, m) {
  const X = getInfo(String(m.of || ""), true); if (!X) return;
  if (m.stop) { if (X.relayVia === M.id) { X.relayStream = null; X.relayVia = ""; renderAll(); } return; }
  M.relayMap.set(String(m.sid), X.id);
}

/* ---------------- Battito: ogni 2,5 s mando il mio stato e controllo gli altri ---------------- */
function tick() {
  if (!S.myId) return;
  const t = now(), m = stateMsg();
  for (const p of S.peers.values()) if (anyOpen(p)) sendTo(p, m);
  for (const [id, g] of S.gone) if (t - g.t > 15000) S.gone.delete(id);
  for (const p of [...S.peers.values()]) {
    // c'è ancora? sì se mi parla direttamente (ultimi 15 s) o se un amico mi ha detto di vederlo (ultimi 7 s)
    const directAlive = anyOpen(p) && t - p.lastDirect < 15000, viaAlive = t - p.lastVia < 7000;
    const srvAlive = t - (p.lastSrv || 0) < 15000 && (p.lastSrv || 0) > (p.closedAt || 0);   // mi ha salutato dopo l'ultima chiusura
    if (!directAlive && !viaAlive && !srvAlive && t - p.born > 15000) { dropPeer(p.id, "timeout"); continue; }
    if (!p.pc) { ensureLink(p); continue; }
    const st = p.pc.connectionState, L = p.L;
    if (st === "connected") { L.discSince = 0; continue; }
    if (st === "disconnected") L.discSince ||= t; else L.discSince = 0;
    // collegamento caduto: chi l'ha iniziato prova subito a ritrovare la strada (senza ricominciare da zero)
    if (L.discSince && t - L.discSince > 3000 && !L.restarted && S.myId < p.id && canRoute(p.id)) {
      L.restarted = true; log(`[collegamento ${nameOf(p)}] caduto: cerco un'altra strada`);
      try { p.pc.restartIce(); } catch (e) {}
    }
    const stuck = st === "failed" || (L.discSince && t - L.discSince > 10000) || ((st === "new" || st === "connecting") && t - L.born > 12000);
    if (!stuck) continue;
    if (!p.linkBad) { p.linkBad = true; log(`[collegamento ${nameOf(p)}] non riesco a collegarmi direttamente (${st})`); logPairs(p.pc, `[collegamento ${nameOf(p)}]`); }
    // ritento con un collegamento nuovo (lo fa solo uno dei due, per non pestarsi i piedi)
    if (S.myId < p.id && t - L.born > 20000 && canRoute(p.id)) { closeLink(p); ensureLink(p); }
  }
  dedupe();
  planRelays();
  renderAll();
}

async function enterRoom() {
  const title = S.isGeneric ? "🌍 Chiamata generica" : "🔒 Stanza privata";
  $("roomLabel").textContent = S.isGeneric ? (S.priv ? "Solo il vostro gruppo (password salvata)" : "Aperta a tutto il gruppo") : "Solo chi ha la password";
  $("roomTitle").textContent = title;
  $("callTitle").textContent = title;
  $("roomType").className = "room-type " + (S.priv ? "priv" : "gen");
  $("roomType").textContent = S.isGeneric && S.priv ? "Protetta dalla password del gruppo" : S.priv ? "Serve la password per entrare" : "Si entra liberamente";
  $("pwPill").style.display = S.priv ? "" : "none";
  $("roomPwShown").textContent = "•".repeat(Math.max(S.password.length, 8));
  $("togglePwRoom").textContent = "mostra";
  paintAvatar($("meAvatar"), S.look, S.name);
  $("retryBtn").classList.add("hidden");
  show("room"); renderRoom();
  if (S.roomKeyActive) return;                     // ero già collegato in sottofondo: niente da fare
  await connectRoom();
}
// Mi collego alla stanza (anche in sottofondo, senza mostrarla)
async function connectRoom(background) {
  S.peers.clear(); S.absent.clear(); S.pending.clear(); S.gone.clear(); S.relays.clear(); S.seenN.clear();
  S.roomKeyActive = true;
  // chi sono in questa stanza (non dipende più dal centralino)
  S.myId = `${ID_PREFIX}-${S.roomKey}-${QS.get("id") || Math.random().toString(36).slice(2, 10)}`;
  await roomCrypto();
  log(`entro nella stanza ${S.priv ? "privata" : "generica"} · ${navigator.userAgent.includes("Electron") ? "PC" : "telefono/browser"} · v${APP_VERSION}`);
  S.mq.forEach(m => m.stop());
  S.mq = MQTT_URLS.map(u => new Mqtt(u));
  S.pjTries = 0; S.pjNext = 0;
  if (!NO_PEERJS) peerjsStart();
  clearInterval(S.discLoop);
  S.discLoop = setInterval(() => busHello(), 6000);               // ogni 6 s saluto (per chi è arrivato e non mi ha sentito)
  setTimeout(busHello, 3000);
  clearInterval(S.tickLoop);
  S.tickLoop = setInterval(tick, 2500);
  clearInterval(S.watchLoop);
  S.watchLoop = setInterval(() => {                 // centralino PeerJS: se è giù riprovo ogni tanto, con calma
    if (NO_PEERJS || !S.roomKeyActive) return;
    const p = S.peer;
    if (p && p.disconnected && !p.destroyed && now() - (S.discSince || now()) > 30000) {
      log("centralino PeerJS non risponde, lo lascio stare per un po'");
      try { p.destroy(); } catch (e) {} S.peer = null;
    }
    if (!S.peer && now() > S.pjNext) peerjsStart();
  }, 5000);
  clearInterval(S.whoLoop);
  S.whoLoop = setInterval(() => {                 // se di qualcuno non so ancora il nome, glielo richiedo
    for (const p of S.peers.values()) if (p.name === "…" && anyOpen(p)) sendTo(p, { t: "who" });
  }, 2000);
  renderRoom();
}
$("retryBtn").onclick = () => enterRoom();

// Appena apro l'app (se mi ricordo il nome), mi faccio vedere nella generica come "sta aprendo l'app" / "è nell'app"
async function startBackground(ghost) {
  const name = (localStorage.getItem("eco-name") || "").trim();
  if (!name || S.roomKeyActive || (S.hiddenPC && !ghost)) return;          // PC nascosto nella barra delle icone: gli amici non mi vedono
  S.ghost = !!ghost;                                                        // 👻 "fantasma": collegato solo per passare gli aggiornamenti, invisibile
  await setRoom("");
  S.name = name; S.look = loadLook(name); S.color = S.look.c1;
  log("mi collego alla generica in sottofondo (gli amici vedono che ho aperto l'app)");
  connectRoom(true);
}

// Centralino PeerJS: prendo un "posto" (casella postale) libero. Se non va, riprovo più tardi con calma.
function peerjsStart() {
  if (S.pjBusy || !S.roomKeyActive) return;
  S.pjBusy = true;
  claimSlot().then(() => { S.pjTries = 0; discover(); })
    .catch(e => {
      const wait = Math.min(120000, 10000 * 2 ** S.pjTries++);
      S.pjNext = now() + wait;
      log(`centralino PeerJS non raggiungibile (${e.type || e.message}), riprovo tra ${Math.round(wait / 1000)} s — intanto uso le bacheche`);
    })
    .finally(() => { S.pjBusy = false; renderRoom(); });
}
function claimSlot() {
  return new Promise((resolve, reject) => {
    let i = 0;
    const tryNext = () => {
      if (!S.roomKeyActive) return reject(new Error("uscito"));
      if (i >= MAX_SLOTS) return reject(new Error("pieno"));
      const p = new Peer(slotId(i), { ...SIGNAL, debug: 3, logFunction: peerjsLog, config: { iceServers: [] } });
      let settled = false;
      const giveUp = setTimeout(() => { if (!settled) { settled = true; p.destroy(); reject(new Error("timeout")); } }, 12000);
      p.on("open", () => { if (settled) return; settled = true; clearTimeout(giveUp); S.peer = p; S.slot = i; S.discSince = 0; S.openAt = now(); wirePeer(p);
        log(`centralino PeerJS OK · casella ${i + 1}`); resolve(); });
      p.on("error", err => {
        if (settled) return;
        settled = true; clearTimeout(giveUp); p.destroy();
        if (err.type === "unavailable-id") { i++; tryNext(); }   // casella occupata: provo la prossima
        else reject(err);
      });
    };
    tryNext();
  });
}
function scheduleReconnect(p) {
  if (S.recoTimer || p.destroyed || S.peer !== p) return;
  if (now() - (S.openAt || 0) > 30000) S.recoTries = 0;
  const wait = Math.min(20000, 1500 * 2 ** (S.recoTries || 0));
  S.recoTries = (S.recoTries || 0) + 1;
  log(`centralino PeerJS perso, riprovo tra ${Math.round(wait / 1000)} s`);
  S.recoTimer = setTimeout(() => { S.recoTimer = null; try { if (!p.destroyed && p.disconnected) p.reconnect(); } catch (e) {} }, wait);
}
function wirePeer(p) {
  p.on("connection", conn => {                             // un messaggio cifrato da un amico tramite PeerJS
    const md = conn.metadata;
    if (md && md.eco >= 4 && typeof md.x === "string") { try { busReceive(unb64(md.x), "peerjs"); } catch (e) {} }
    else { S.oldSeen = now(); renderRoom(); }               // versioni vecchie
    setTimeout(() => { try { conn.close(); } catch (e) {} }, 300);
  });
  p.on("call", call => { try { call.close(); } catch (e) {} });
  p.on("disconnected", () => {
    if (p.destroyed || S.peer !== p) return;
    S.discSince ||= now(); renderRoom();
    scheduleReconnect(p);
  });
  p.on("open", () => { if (S.discSince) { log("centralino PeerJS di nuovo OK"); S.discSince = 0; renderRoom(); } S.openAt = now(); });
  p.on("error", err => {
    if (["peer-unavailable", "unavailable-id", "network", "disconnected"].includes(err.type)) return;
    log("errore centralino PeerJS:", err.type, err.message || "");
  });
}
// saluto tutti (bacheche + caselle PeerJS)
function discover() { busHello(); }

function whereText(p) {
  if (p.inCall) return p.where === "custom" ? "In chiamata · si sta personalizzando" : "In chiamata";
  return { intro: "Sta aprendo l'app", home: "È nell'app", custom: "Si sta personalizzando", room: "Nella stanza" }[p.where] || "Nella stanza";
}
function netType() {
  const t = navigator.connection?.type;
  return t === "wifi" || t === "cellular" || t === "ethernet" ? t : /Electron/.test(navigator.userAgent) ? "ethernet" : "";
}
function onNetChange() {
  if (!S.myId) return;
  log("la mia rete è cambiata:", netType() || "?", "— rifaccio i collegamenti");
  announce();
  for (const p of S.peers.values()) {
    if (!p.pc) continue;
    if (starter(p)) { try { p.pc.restartIce(); } catch (e) {} }
    else route(p.id, { t: "sig", kick: 1 });
  }
}
navigator.connection?.addEventListener?.("change", () => { clearTimeout(S.netT); S.netT = setTimeout(onNetChange, 1500); });
addEventListener("online", () => { clearTimeout(S.netT); S.netT = setTimeout(onNetChange, 1500); });
window.ecoFirewall = r => {
  S.fw = r;
  if (!r.skip) log("firewall di Windows:", r.unknown ? "non riesco a controllarlo" : r.ok ? "OK" : `PROBLEMA (permessi ${r.allow}, blocchi ${r.block})`);
  renderRoom();
};
function renderRoom() {
  const list = [...S.peers.values()].filter(p => p.name !== "…" && !p.ghost);
  const inCall = list.filter(p => p.inCall);
  const n = inCall.length + (S.inCall ? 1 : 0);
  if (S.roomKeyActive && !srvUp() && !list.some(isDirect)) $("liveText").textContent = "Cerco i centralini…";
  else if (srvUp() || list.length) {
    $("liveText").textContent = n ? `Chiamata in corso · ${n} dentro`
      : list.length ? "Nessuno in chiamata · entra per primo" : "Sei solo qui per ora";
  }
  $("liveBox").querySelector(".dot").style.display = n ? "" : "none";          // nascosto davvero: se no lascia il buco e la scritta non è allineata
  $("joinText").textContent = S.inCall ? "Torna alla chiamata" : "Entra in chiamata";
  const stack = (S.inCall ? [{ name: S.name, look: S.look }] : []).concat(inCall);
  $("inCallStack").innerHTML = stack.map(p => miniAvatar(p.look || defaultLook(p.name), p.name)).join("");
  $("inCallStack").style.display = stack.length ? "" : "none";
  const via = p => !isDirect(p) ? (p.linkBad ? " · solo tramite amici" : " · mi sto collegando…") : "";
  $("friendList").innerHTML = list.length
    ? list.map(p => `
      <div class="friend">
        ${miniAvatar(p.look || defaultLook(p.name), p.name, `--st:${p.inCall ? "var(--green)" : p.where === "room" || p.where === "custom" ? "var(--yellow)" : "#74b9ff"}`)}
        <div><div class="name">${esc(p.name)}</div><div class="status">${whereText(p)}${p.net === "cellular" ? " · 📶 dati mobili" : ""}${p.pv && p.pv < PROTO ? " · ⚠️ ha Eco vecchia" : ""}${via(p)}${p.look?.status ? " · " + esc(p.look.status) : ""}</div></div>
        ${window.frPeerChip ? frPeerChip(p) : ""}${p.inCall ? '<span class="tag">in chiamata</span>' : ""}
      </div>`).join("")
    : `<div class="empty">Gli amici compaiono qui appena aprono ${APP_NAME} ed entrano ${S.isGeneric ? "nella chiamata generica" + (S.priv ? " (con la stessa password del gruppo)" : "") : "con la stessa password"}.</div>`;
  window.frRender?.();                                       // 👥 amici: anche il conto "In questa stanza"
  const bad = list.filter(p => p.linkBad && !mediaUp(p));
  if (bad.length) $("friendList").insertAdjacentHTML("afterbegin", `<div class="warn">
    <b>⚠️ Non riesco a collegarmi direttamente con ${esc(bad.map(p => p.name).join(", "))}.</b>
    ${bad.some(p => p.net === "cellular") ? `<br>📶 ${esc(bad.filter(p => p.net === "cellular").map(p => p.name).join(", "))} sta usando i <b>dati mobili</b>: chiedigli di collegarsi al Wi‑Fi (e di spegnere il passaggio automatico ai dati mobili).<br>` : ""}
    La rete di uno dei due blocca il collegamento diretto (succede spesso con i dati mobili).
    In chiamata, se un amico è collegato a tutti e due, farà da ponte e vi vedrete lo stesso. Intanto riprovo da solo.</div>`);
  if (now() - (S.oldSeen || 0) < 40000) $("friendList").insertAdjacentHTML("afterbegin", `<div class="warn">
    <b>⚠️ Qualcuno sta usando una versione vecchia di Eco.</b> Ditegli di aggiornarla, altrimenti non vi vedete.</div>`);
  if (S.fw && !S.fw.ok && !S.fw.unknown) $("friendList").insertAdjacentHTML("afterbegin", `<div class="warn">
    <b>⚠️ Il firewall di Windows ${S.fw.block ? "sta BLOCCANDO" : "non ha ancora dato il permesso a"} Eco.</b>
    Così gli amici sulla tua stessa rete non riescono a raggiungerti bene. Chiudi Eco, fai doppio clic su <b>Eco Firewall.bat</b>, premi "Sì" e riapri Eco.</div>`);
  const old = list.filter(p => p.pv && p.pv < PROTO);
  if (old.length) $("friendList").insertAdjacentHTML("afterbegin", `<div class="warn">
    <b>⚠️ ${esc(old.map(p => p.name).join(", "))} ${old.length === 1 ? "ha" : "hanno"} una versione vecchia di Eco.</b>
    Ditegli di aggiornarla, altrimenti in chiamata non vi vedete.</div>`);
  $("diag").textContent = `${APP_NAME} ${APP_VERSION} · centralini: ${[peerjsUp() ? "PeerJS ✓" : "PeerJS ✗", ...S.mq.map(m => m.host.split(".").slice(-2, -1)[0] + (m.ok ? " ✓" : " ✗"))].join(", ")}`
    + ` · amici collegati direttamente: ${list.filter(mediaUp).length}/${list.length}`
    + (S.relays.size ? ` · faccio da ponte: ${S.relays.size}` : "");
}

$("togglePwRoom").onclick = () => {
  const vis = $("togglePwRoom").textContent === "mostra";
  $("roomPwShown").textContent = vis ? S.password : "•".repeat(Math.max(S.password.length, 8));
  $("togglePwRoom").textContent = vis ? "nascondi" : "mostra";
};

// esco dalla stanza: lo dico a tutti (anche a chi raggiungo solo tramite amici), poi chiudo
function leaveRoom() {
  for (const p of S.peers.values()) route(p.id, { t: "bye" });
  const peers = [...S.peers.values()], old = S.peer;
  S.peers.clear(); S.relays.clear();
  [S.discLoop, S.whoLoop, S.watchLoop, S.tickLoop].forEach(clearInterval);
  S.slot = -1; S.myId = ""; S.roomKeyActive = false; S.peer = null;
  S.mq.forEach(m => m.stop()); S.mq = [];
  setTimeout(() => { for (const p of peers) { closeLink(p); try { p.conn?.close(); } catch (e) {} } try { old?.destroy(); } catch (e) {} }, 400);
}
$("exitBtn").onclick = () => {
  if (S.inCall) leaveCall(true);
  if (!S.isGeneric) { leaveRoom(); show("login"); setTimeout(startBackground, 600); }
  else show("login");
  $("login").classList.add("quick");
};
addEventListener("beforeunload", () => { for (const p of S.peers.values()) if (anyOpen(p)) sendTo(p, { t: "bye" }); try { S.peer?.destroy(); } catch (e) {} });

/* =====================================================================
   CHIAMATA
   ===================================================================== */
async function getMedia() {
  const audio = { ...BASE_AUDIO, ...(DEV.mic ? { deviceId: { exact: DEV.mic } } : {}) };
  const video = { ...BASE_VIDEO(), ...(DEV.cam ? { deviceId: { exact: DEV.cam } } : { facingMode: S.facing }) };
  S.noCamera = false;
  try { return await gUM({ audio, video }); } catch (e) {}
  // il dispositivo scelto non c'è più (es. cuffie scollegate): usiamo quelli predefiniti
  if (DEV.mic || DEV.cam) { try { return await gUM({ audio: BASE_AUDIO, video: { ...BASE_VIDEO(), facingMode: S.facing } }); } catch (e) {} }
  // niente fotocamera (o permesso negato solo per lei): entriamo con il microfono
  const s = await gUM({ audio: BASE_AUDIO });
  S.noCamera = true; return s;
}

/* ---------- Cambio di microfono / fotocamera / altoparlante ---------- */
async function replaceLocalTrack(kind, track) {
  const old = kind === "audio" ? S.local.getAudioTracks()[0] : S.local.getVideoTracks()[0];
  for (const p of S.peers.values()) {
    const tr = p.tx?.[kind];
    if (tr && tr.sender.track && !(kind === "audio" && sbOut())) await tr.sender.replaceTrack(track).catch(() => {});
  }
  if (old) { S.local.removeTrack(old); old.stop(); }
  S.local.addTrack(track);
  if (kind === "audio" && S.sbMix) sbMixer();               // la soundboard usa il microfono nuovo
  for (const p of S.peers.values()) syncMedia(p);           // a chi non avevo ancora mandato questo tipo
}
async function switchMic(id) {
  if (!S.local) return;
  const s = await gUM({ audio: { ...BASE_AUDIO, ...(id ? { deviceId: { exact: id } } : {}) } });
  const t = s.getAudioTracks()[0]; t.enabled = S.mic;
  await replaceLocalTrack("audio", t);
  addMeter("me", S.local);
}
async function switchCam(id) {
  if (!S.local) return;
  if (S.noCamera) { toast("Esci e rientra in chiamata per usare la fotocamera"); return; }
  const cur = S.local.getVideoTracks()[0];
  if (cur) cur.stop();                         // su Windows una fotocamera la può usare una sola app alla volta
  const s = await gUM({ video: { ...BASE_VIDEO(), ...(id ? { deviceId: { exact: id } } : { facingMode: S.facing }) } });
  const t = s.getVideoTracks()[0]; t.enabled = S.cam; t.contentHint = "motion";
  await replaceLocalTrack("video", t);
  S.facing = t.getSettings().facingMode === "environment" ? "environment" : "user";
  renderGrid(); applyAllLimits();
}
function applySpeaker() {
  if (!("setSinkId" in HTMLMediaElement.prototype)) return;
  $("grid").querySelectorAll(".tile:not(.me-tile) audio").forEach(v => {
    const want = DEV.spk || "default";
    if (v._sink !== want) { v._sink = want; v.setSinkId(want).catch(() => {}); }
  });
}
async function fillDevices() {
  let list = [];
  try { list = await navigator.mediaDevices.enumerateDevices(); } catch (e) {}
  const fill = (sel, kind, current, fallback) => {
    const items = list.filter(d => d.kind === kind && d.deviceId);
    sel.innerHTML = items.length
      ? items.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `${fallback} ${i + 1}`)}</option>`).join("")
      : `<option value="">Nessuno trovato</option>`;
    sel.disabled = !items.length;
    if (current && items.some(d => d.deviceId === current)) sel.value = current;
  };
  fill($("selMic"), "audioinput", S.local?.getAudioTracks()[0]?.getSettings().deviceId || DEV.mic, "Microfono");
  fill($("selCam"), "videoinput", S.local?.getVideoTracks()[0]?.getSettings().deviceId || DEV.cam, "Fotocamera");
  const spkOk = "setSinkId" in HTMLMediaElement.prototype && list.some(d => d.kind === "audiooutput");
  $("spkWrap").classList.toggle("hidden", !spkOk);
  if (spkOk) fill($("selSpk"), "audiooutput", DEV.spk || "default", "Altoparlante");
}
$("selMic").onchange = async e => {
  DEV.mic = e.target.value; localStorage.setItem("eco-mic", DEV.mic);
  try { await switchMic(DEV.mic); toast(S.local ? "Microfono cambiato" : "Microfono scelto: lo userai in chiamata"); } catch (err) { toast("Non riesco a usare questo microfono"); fillDevices(); }
};
$("selCam").onchange = async e => {
  DEV.cam = e.target.value; localStorage.setItem("eco-cam", DEV.cam);
  try { await switchCam(DEV.cam); toast(S.local ? "Fotocamera cambiata" : "Fotocamera scelta: la userai in chiamata"); }
  catch (err) { toast("Non riesco a usare questa fotocamera (forse la usa un'altra app)"); try { await switchCam(""); } catch (e2) {} fillDevices(); }
};
$("selSpk").onchange = e => {
  DEV.spk = e.target.value; localStorage.setItem("eco-spk", DEV.spk);
  applySpeaker(); toast("Uscita audio cambiata");
};
$("devBtn").onclick = e => { e.stopPropagation(); toggleSettings(false, "set"); };
$("miDev").onclick = e => { e.stopPropagation(); toggleSettings(false, "dev"); };
navigator.mediaDevices?.addEventListener?.("devicechange", () => { if ($("devSheet").classList.contains("open")) fillDevices(); });

$("joinBtn").onclick = joinCall;
async function joinCall() {
  if (S.inCall) { show("call"); return; }
  if (!S.myId) { toast("Aspetta di essere collegato alla stanza"); return; }
  try { S.local = await getMedia(); }
  catch (e) { toast("Serve il permesso per il microfono"); return; }
  S.local.getAudioTracks().forEach(t => t.enabled = S.mic);
  S.local.getVideoTracks().forEach(t => { t.enabled = S.cam; t.contentHint = "motion"; });
  S.inCall = true; S.callStart = S.roomStart = Date.now();
  introMusicStop(1500);                                                // la musica d'inizio sfuma via
  S.dataBase = new WeakMap(); S.dataDone = 0; S.dataLive = new Map(); S.dataUsed = 0;
  ensureAudioCtx(); addMeter("me", S.local);
  announce();
  for (const p of S.peers.values()) { syncMedia(p); if (p.stream) addMeter(p.id, p.stream); }
  navigator.wakeLock?.request("screen").then(l => S.wake = l).catch(() => {});
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "videoinput");
    $("flipBtn").classList.toggle("hidden", !IS_MOBILE || cams.length < 2 || S.noCamera);
  } catch (e) {}
  $("micBtn").classList.toggle("off", !S.mic);
  $("camBtn").classList.toggle("off", !S.cam || S.noCamera);
  $("saverBtn").classList.toggle("on", S.saver);
  show("call"); renderAll(); startLoops();
  syncTitleBar(); nativeScreen()?.setInCall?.({ on: true }).catch(() => {}); callBeacon(); watchPaint();
  S.spkOn = spkPref(); setTimeout(spkApply, 300);
  toast(S.noCamera ? "Sei in chiamata (solo audio: fotocamera non disponibile)" : "Sei in chiamata");
}

function leaveCall(silent) {
  S.privRoom = null; setTimeout(() => { try { backPillSync(); } catch (e) {} }, 0);
  if (typeof CIN !== "undefined" && CIN.on) cinQuit();
  if (UPD.pendingApply) { const f = UPD.pendingApply; UPD.pendingApply = null; setTimeout(f, 800); }
  if (S.share) stopShare(true);
  for (const x of [...S.sbPlaying]) { try { x.stop(); } catch (e) {} }
  S.sbOn = false; closeSB();
  closeWB(); S.wb.strokes = []; S.wb.byId.clear(); S.wb.asked = false; $("wbBadge").classList.add("hidden");
  closeMore(); closeChat(); S.chat = []; S.unread = 0; renderChat(); updateBadge();
  if (!silent) setTimeout(() => { if (!S.inCall) introMusic(); }, 1200);   // uscito dalla chiamata: riparte la musica (dopo il suono di uscita)
  S.inCall = false; callOutClose(); callBeaconOff(); fpQuit(); cvQuit(); ddQuit(); nativeScreen()?.audioReset?.().catch(() => {}); W.sig = "x"; setTimeout(watchPaint, 500);
  for (const p of S.peers.values()) syncMedia(p);          // smetto di mandare audio e video
  planRelays();                                             // e di fare da ponte
  S.local?.getTracks().forEach(t => t.stop()); S.local = null;
  for (const id of [...S.meters.keys()]) removeMeter(id);
  stopLoops();
  try { S.wake?.release(); } catch (e) {}
  $("grid").innerHTML = ""; $("sheet").classList.remove("open");
  closeSettings();
  announce();
  syncTitleBar(); nativeScreen()?.setInCall?.({ on: false }).catch(() => {});
  if (S.mini) ecoMini(false);
  if (String(S.password || "").startsWith("1a1-")) {                       // 📞 chiamata a due finita: niente stanza vuota con "Entra in chiamata"
    leaveRoom(); S.password = "";
    if (!silent) { show("login"); $("login").classList.add("quick"); setTimeout(startBackground, 600); }
    return;
  }
  if (!silent) { show("room"); renderAll(); }
}
$("hangBtn").onclick = () => leaveCall(false);

/* ---------------- Pulsanti in chiamata ---------------- */
$("micBtn").onclick = () => {
  S.mic = !S.mic;
  S.local?.getAudioTracks().forEach(t => t.enabled = S.mic);
  $("micBtn").classList.toggle("off", !S.mic);
  announce(); renderGrid();
  toast(S.mic ? "Microfono attivo" : "Microfono disattivato");
};
$("camBtn").onclick = () => {
  if (IS_MOBILE && S.share) { toast("Mentre condividi lo schermo la fotocamera resta spenta"); return; }
  if (S.noCamera) { toast("Fotocamera non disponibile"); return; }
  S.cam = !S.cam;
  if (IS_MOBILE && S.inCall) setTimeout(() => spkApply(), 50);
  S.local?.getVideoTracks().forEach(t => t.enabled = S.cam);
  $("camBtn").classList.toggle("off", !S.cam);
  announce(); renderGrid();
  toast(S.cam ? "Fotocamera attiva" : "Fotocamera spenta");
};
$("flipBtn").onclick = async () => {
  if (!S.local || S.noCamera) return;
  const next = S.facing === "user" ? "environment" : "user";
  try {
    S.local.getVideoTracks()[0]?.stop();
    const s = await gUM({ video: { ...BASE_VIDEO(), facingMode: { exact: next } } });
    const nt = s.getVideoTracks()[0]; nt.enabled = S.cam; nt.contentHint = "motion";
    await replaceLocalTrack("video", nt);
    S.facing = next; DEV.cam = ""; localStorage.removeItem("eco-cam");
    renderGrid(); applyAllLimits();
  } catch (e) { toast("Non riesco a cambiare fotocamera"); try { await switchCam(""); } catch (e2) {} }
};

function toggleSaver() {
  S.saver = !S.saver;
  $("saverBtn").classList.toggle("on", S.saver);
  $("saverBtnHome").classList.toggle("on", S.saver);
  announce();          // così anche gli altri ti mandano il video più leggero
  applyAllLimits(); updateQualityUI();
  toast(S.saver ? "Risparmio dati attivo · vale per tutti i video" : "Qualità massima");
}
$("saverBtn").onclick = toggleSaver;
$("saverBtnHome").onclick = toggleSaver;

$("qualityBtn").onclick = e => { e.stopPropagation(); $("sheet").classList.toggle("open"); };
document.addEventListener("click", e => {
  if (!$("sheet").contains(e.target)) $("sheet").classList.remove("open");
  if (!$("devSheet").contains(e.target)) closeSettings();
});

/* =====================================================================
   QUALITÀ ADATTIVA
   Limiti massimi per ogni amico, in base a quanti siete e al risparmio
   dati. Sotto questi limiti WebRTC si adatta da solo alla rete.
   ===================================================================== */
function limitsFor(info) {
  const others = [...S.peers.values()].filter(p => p.inCall).length;
  const h = S.local?.getVideoTracks()[0]?.getSettings?.().height || 720;
  let t;

  if (S.saver || info.saver) t = { h: 360,  br: 400_000,   fps: 20, abr: 32_000 };
  else if (others <= 2)      t = { h: 1080, br: 2_500_000, fps: 30, abr: 128_000 };
  else if (others <= 4)      t = { h: 720,  br: 1_200_000, fps: 30, abr: 96_000 };
  else                       t = { h: 540,  br: 700_000,   fps: 24, abr: 64_000 };
  if (S.share && t.h > 540) { t.h = 540; t.br = Math.min(t.br, 600_000); }   // mentre condivido, la fotocamera va più leggera
  t.scale = Math.max(1, h / t.h);
  return t;
}
async function applyLimits(info) {
  if (!info?.pc || !info.tx) return;
  const t = limitsFor(info);
  // qualcuno condivide lo schermo? allora lo schermo viene prima delle fotocamere:
  // le fotocamere hanno priorità bassa, e se la rete è stretta scendono di qualità per lasciare spazio
  const shareOn = shareActive(), tight = shareOn && info.bwe > 0 && info.bwe < 700_000;
  for (const s of [info.tx.audio?.sender, info.tx.video?.sender]) {
    if (!s?.track) continue;
    const p = s.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    if (s.track.kind === "video") Object.assign(p.encodings[0], !shareOn ? { maxBitrate: t.br, maxFramerate: t.fps, scaleResolutionDownBy: t.scale, priority: "medium", networkPriority: "medium" }
      : { maxBitrate: Math.min(t.br, tight ? 200_000 : 600_000), maxFramerate: Math.min(t.fps, tight ? 12 : 20), scaleResolutionDownBy: Math.max(t.scale, tight ? 2 : 1.5), priority: "low", networkPriority: "low" });
    else Object.assign(p.encodings[0], { maxBitrate: t.abr, priority: "high", networkPriority: "high" });
    try { await s.setParameters(p); } catch (e) {}
  }
  const ss = info.tx.screen?.sender;                         // lo schermo: prima di tutto fluido (30 fps), la nitidezza si adatta
  if (ss?.track) {
    const p = ss.getParameters(); if (!p.encodings?.length) p.encodings = [{}];
    const st = ss.track.getSettings?.() || {}, h = st.height || 1080, w = st.width || 1920;
    const save = S.saver || info.saver, maxH = save ? 480 : 720;
    const scale = Math.max(1, Math.min(h, w) > 0 ? Math.max(h / maxH, w / (maxH * 16 / 9)) : 1);
    Object.assign(p.encodings[0], save ? { maxBitrate: 900_000, maxFramerate: 24, scaleResolutionDownBy: scale } : { maxBitrate: 2_800_000, maxFramerate: 40, scaleResolutionDownBy: scale }, { priority: "high", networkPriority: "high" });
    p.degradationPreference = "maintain-framerate";
    try { await ss.setParameters(p); } catch (e) { try { delete p.degradationPreference; await ss.setParameters(p); } catch (e2) {} }
  }
}
function applyAllLimits() { for (const p of S.peers.values()) if (p.tx) applyLimits(p); }
const shareActive = () => !!S.share || [...S.peers.values()].some(p => p.inCall && p.share);
// quando inizia/finisce una condivisione (o la rete cambia) ricalcolo le priorità
setInterval(() => {
  if (!S.inCall) return;
  const on = shareActive(), sig = on + ":" + [...S.peers.values()].map(p => p.bwe && p.bwe < 700_000 ? 1 : 0).join("");
  if (sig !== S.prioSig) { S.prioSig = sig; applyAllLimits(); }
}, 3000);

// Dati consumati in chiamata (inviati + ricevuti, da tutti i collegamenti)
S.dataBase = new WeakMap(); S.dataDone = 0; S.dataLive = new Map();
async function countData() {
  const live = new Map();
  for (const p of S.peers.values()) {
    const pc = p.pc; if (!pc || pc.signalingState === "closed") continue;
    let tot = 0; try { (await pc.getStats()).forEach(r => { if (r.type === "transport") tot += (r.bytesSent || 0) + (r.bytesReceived || 0); }); } catch (e) { continue; }
    if (!S.dataBase.has(pc)) S.dataBase.set(pc, tot);              // conto solo da quando sono in chiamata
    live.set(pc, tot - S.dataBase.get(pc));
  }
  for (const [pc, v] of S.dataLive) if (!live.has(pc)) S.dataDone += v;   // collegamento chiuso: tengo quello che aveva consumato
  S.dataLive = live;
  const b = S.dataDone + [...live.values()].reduce((a, v) => a + v, 0);
  S.dataUsed = b;
}
const fmtData = b => b < 1e6 ? `${Math.round(b / 1e3)} KB` : b < 1e9 ? `${(b / 1e6).toFixed(b < 1e8 ? 1 : 0)} MB` : `${(b / 1e9).toFixed(2)} GB`;
async function pollStats() {
  countData();
  let worst = 3, myH = 0, recvMin = 0, rtts = [], losses = [];
  for (const info of S.peers.values()) {
    const pc = info.pc; if (!pc || !info.inCall || !mediaUp(info)) continue;
    let st; try { st = await pc.getStats(); } catch (e) { continue; }
    let inH = 0, lost = 0, recv = 0, rtt = null;
    st.forEach(r => {
      if (r.type === "candidate-pair" && r.nominated && r.availableOutgoingBitrate) info.bwe = r.availableOutgoingBitrate;   // quanta banda c'è verso di lui
      if (r.type === "inbound-rtp" && r.kind === "video") inH = r.frameHeight || 0;
      if (r.type === "inbound-rtp") { lost += r.packetsLost || 0; recv += r.packetsReceived || 0; }
      if (r.type === "outbound-rtp" && r.kind === "video") myH = Math.max(myH, r.frameHeight || 0);
      if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded" && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime;
    });
    const dl = Math.max(0, lost - (info._lost || 0)), dr = Math.max(0, recv - (info._recv || 0));
    info._lost = lost; info._recv = recv;
    const lossPct = dl + dr > 0 ? dl / (dl + dr) * 100 : 0;
    info.res = info.cam ? inH : 0;
    info.q = lossPct > 8 || rtt > 0.4 ? 1 : lossPct > 2 || rtt > 0.2 ? 2 : 3;
    worst = Math.min(worst, info.q);
    if (inH) recvMin = recvMin ? Math.min(recvMin, inH) : inH;
    if (rtt != null) rtts.push(rtt * 1000);
    losses.push(lossPct);
  }
  S.net = worst; S.myRes = myH; S.recvRes = recvMin;
  S.rtt = rtts.length ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : null;
  S.loss = losses.length ? Math.max(...losses) : 0;
  updateQualityUI(); updateTileLabels();
}

function updateQualityUI() {
  const others = [...S.peers.values()].filter(p => p.inCall && (mediaUp(p) || p.relayStream)).length;
  const color = S.net === 3 ? "var(--green)" : S.net === 2 ? "var(--yellow)" : "var(--red)";
  $("bars").style.setProperty("--qc", color);
  [...$("bars").children].forEach((b, i) => b.classList.toggle("on", i < (S.net === 3 ? 4 : S.net === 2 ? 3 : 1)));
  $("qLabel").textContent = S.saver ? "Risparmio" : others ? resLabel(S.myRes) : "Solo tu";
  $("sMine").textContent  = !S.cam || S.noCamera ? "Spento" : others ? resLabel(S.myRes) : "—";
  $("sRecv").textContent  = S.recvRes ? resLabel(S.recvRes) : "—";
  const anyInfo = [...S.peers.values()].find(p => p.inCall && mediaUp(p));
  $("sAudio").textContent = anyInfo ? `Opus · fino a ${Math.round(limitsFor(anyInfo).abr / 1000)} kbps` : "—";
  $("sConn").textContent  = !others ? "In attesa di amici"
    : `${["", "Scarsa", "Media", "Ottima"][S.net]}${S.rtt != null ? ` · ${S.rtt} ms` : ""}`;
}

/* ---------------- Chi sta parlando ---------------- */
function ensureAudioCtx() {
  if (!S.audioCtx) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) S.audioCtx = new AC(); }
  S.audioCtx?.resume?.().catch(() => {});
  return S.audioCtx;
}
function addMeter(id, stream) {
  if (!S.audioCtx || !stream?.getAudioTracks().length) return;
  removeMeter(id);
  try {
    const src = S.audioCtx.createMediaStreamSource(stream), an = S.audioCtx.createAnalyser();
    an.fftSize = 512; src.connect(an);
    S.meters.set(id, { src, an, buf: new Uint8Array(an.fftSize), level: 0 });
  } catch (e) {}
}
function removeMeter(id) { const m = S.meters.get(id); if (m) { try { m.src.disconnect(); } catch (e) {} S.meters.delete(id); } }
function pollSpeaking() {
  for (const [id, m] of S.meters) {
    m.an.getByteTimeDomainData(m.buf);
    let sum = 0; for (const v of m.buf) { const x = (v - 128) / 128; sum += x * x; }
    m.level = m.level * 0.6 + Math.sqrt(sum / m.buf.length) * 0.4;
    const pp = S.peers.get(id);
    const quiet = id === "me" ? S.sbPlaying?.size > 0 : !!pp?.sbQuiet && now() - pp.sbQuiet < 20000;   // suono della soundboard: non conta come voce
    const muted = (id === "me" ? !S.mic : !pp?.mic) || quiet;
    document.querySelector(`.tile[data-id="${CSS.escape(id)}"]`)?.classList.toggle("speaking", m.level > 0.035 && !muted);
    if (id === "me") $("micLevel").style.width = (muted ? 0 : Math.min(100, m.level * 600)) + "%";
    const look = id === "me" ? S.look : S.peers.get(id)?.look;
    const big = document.querySelector(`.tile[data-id="${CSS.escape(id)}"] .big`);
    if (big) big.style.transform = look?.pulse && !muted ? `scale(${(1 + Math.min(0.3, Math.max(0, m.level - 0.02) * 4)).toFixed(3)})` : "";
  }
}

function startLoops() {
  stopLoops();
  S.loops.push(setInterval(() => {
    const s = Math.max(0, Math.floor((Date.now() - S.roomStart) / 1000));
    $("timer").textContent = `${String(s / 60 | 0).padStart(2, "0")}:${String(s % 60).padStart(2, "0")} · ${fmtData(S.dataUsed || 0)}`;
  }, 1000));
  S.loops.push(setInterval(pollStats, 2000));
  S.loops.push(setInterval(pollSpeaking, 150));
}
function stopLoops() { S.loops.forEach(clearInterval); S.loops = []; }

/* =====================================================================
   DISEGNO DEI RIQUADRI VIDEO
   ===================================================================== */
// immagine trasparente: sul telefono, senza, i video ancora vuoti mostrano un riquadro grigio con il tasto "play"
const NO_POSTER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
function streamOf(p) {
  if (mediaUp(p) && p.stream) return { st: p.stream, via: "" };
  if (p.relayStream) return { st: p.relayStream, via: nameOf(S.peers.get(p.relayVia)) };
  return { st: null, via: "" };
}
// 🧊 "fotogramma congelato": quando il video di un riquadro cambia (filtro sì/no, fotocamera girata…)
// copio l'ultima immagine sopra e la faccio sparire piano appena il video nuovo ha la sua (invece del nero)
function tileFreeze(t, v, next) {
  if (!next || !v.srcObject || !v.videoWidth || v.readyState < 2) return;
  try {
    t.querySelector(".tile-freeze")?.remove();
    const c = document.createElement("canvas"); c.className = "tile-freeze";
    c.width = Math.min(640, v.videoWidth); c.height = Math.round(c.width * v.videoHeight / v.videoWidth);
    c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
    c.style.objectFit = getComputedStyle(v).objectFit;
    v.after(c);
    let done = false;
    const go = () => { if (done) return; done = true; c.style.opacity = "0"; setTimeout(() => c.remove(), 320); };
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => setTimeout(go, 30)); else v.addEventListener("loadeddata", go, { once: true });
    setTimeout(go, 2500);                                                        // paracadute
  } catch (e) {}
}
function renderGrid() {
  if (!S.inCall) return;
  const grid = $("grid");
  if (S.share && (!S.shareStream || S.shareStream.getVideoTracks()[0] !== S.share)) S.shareStream = new MediaStream([S.share]);
  const dev = d => d === "telefono" ? "dal telefono" : d === "PC" ? "dal PC" : "";
  const list = IS_MOBILE && S.share ? [] : [{ id: "me", name: S.name + " (tu)", raw: S.name, look: S.look, cam: S.cam && !S.noCamera, mic: S.mic, stream: fxOut() ? FX.stream : S.local, me: true }];
  const shares = [];
  if (S.share) shares.push({ id: "me#s", name: `Il tuo schermo · ${IS_MOBILE ? "dal telefono" : "dal PC"}`, raw: S.name, look: S.look, cam: true, mic: true, stream: S.shareStream, me: true, share: true });
  for (const p of S.peers.values()) if (p.inCall && p.name !== "…") {
    const { st, via } = streamOf(p);
    const phoneShare = p.share && p.dev === "telefono" && p.shareStream && mediaUp(p);
    if (!phoneShare) list.push({ id: p.id, name: p.name, raw: p.name, look: p.look || defaultLook(p.name), cam: p.cam, mic: p.mic, stream: st, via, bad: p.linkBad, cell: p.net === "cellular" });
    if (p.share && p.shareStream && mediaUp(p)) shares.push({ id: p.id + "#s", name: `Schermo di ${p.name}${dev(p.dev) ? " · " + dev(p.dev) : ""}`, raw: p.name, look: p.look || defaultLook(p.name), cam: true, mic: true, stream: p.shareStream, share: true, noAudio: !phoneShare, audio: phoneShare ? st : null });
  }
  const all = [...shares, ...list];
  const ids = new Set(all.map(x => x.id));
  grid.querySelectorAll(".tile").forEach(t => { if (!ids.has(t.dataset.id)) t.remove(); });
  let area = $("shareArea");
  if (!area) { area = document.createElement("div"); area.id = "shareArea"; area.className = "share-area"; area.innerHTML = `<div class="share-title" id="shareTitle"></div>`; grid.appendChild(area); }
  for (const x of all) {
    let t = grid.querySelector(`.tile[data-id="${CSS.escape(x.id)}"]`);
    if (!t) {
      t = document.createElement("div"); t.className = "tile"; t.dataset.id = x.id;
      t.innerHTML = `<video autoplay playsinline muted poster="${NO_POSTER}"></video>${x.me || x.noAudio ? "" : "<audio autoplay></audio>"}<div class="who"><div class="avatar big"></div><div class="st"></div></div><div class="res"></div><div class="nm"><span class="mut">${MIC_OFF}</span><span class="nmt"></span></div>`;
      const v = t.querySelector("video");
      v.muted = true;                         // il video è sempre muto: l'audio va nel suo elemento (così parte sempre)
      v.onloadeddata = v.onresize = () => renderGrid();
      (x.share ? area : grid).appendChild(t);
      if (x.me) t.classList.add("me-tile");
    }
    const v = t.querySelector("video"), a = t.querySelector("audio");
    if (v.srcObject !== x.stream) { tileFreeze(t, v, x.stream); v.srcObject = x.stream || null; }
    const aud = x.audio || x.stream;
    if (a && a.srcObject !== aud) a.srcObject = aud || null;
    if (a && Math.abs(a.volume - S.callVol) > 0.001) a.volume = S.callVol;
    if (x.stream && v.paused) v.play().catch(() => {});
    if (a && aud && a.paused) a.play().catch(() => {});
    // il video si vede solo quando arrivano davvero le immagini, altrimenti il cerchio
    const vt = x.stream?.getVideoTracks()[0];
    const frames = x.me ? !!vt : !!vt && !vt.muted && v.videoWidth > 0 && v.readyState >= 2;
    paintTile(t, x.look, x.raw);
    const camOn = !!x.cam && !!x.stream && frames;
    if (camOn || x.share) { t.style.background = x.share ? "#0d1017" : "#000"; t.classList.remove("bg-anim"); }   // col video acceso lo sfondo non serve
    t.querySelector(".nmt").textContent = x.share ? "🖥️ " + x.name
      : x.name + (x.me ? "" : !x.stream ? (x.bad ? (x.cell ? " · non raggiungibile (è sui dati mobili)" : " · non raggiungibile") : " · collegamento…") : x.via ? ` · tramite ${x.via}` : "");
    t.querySelector(".mut").style.display = x.mic ? "none" : "";
    t.classList.toggle("cam-off", !x.share && (!x.cam || !x.stream || !frames));
    t.classList.toggle("mirror", !!x.me && !x.share && S.facing === "user");
    t.classList.toggle("sharing", !!x.share);
    paintActs(t, x);
    t.classList.toggle("share-wait", !!x.share && !frames);
  }
  // ordine: io per primo, poi gli altri; gli schermi stanno tutti nella loro area
  [...shares, ...list].forEach((x, i) => { const t = grid.querySelector(`.tile[data-id="${CSS.escape(x.id)}"]`); if (t) t.style.order = i; });
  const theirShares = shares.filter(x => !x.me).length;
  S.pipShare = !!theirShares; pipShapeSync();                       // finestrella larga per lo schermo
  if (S.mini) {
    const others = list.filter(x => !x.me).length, n = others || 1;
    if (theirShares) {                                          // qualcuno trasmette: nella finestrella si vede lo schermo, non le facce
      grid.className = "grid mini-grid mini-share";
      grid.style.gridTemplateColumns = "minmax(0,1fr)"; grid.style.gridTemplateRows = "minmax(0,1fr)";
      area.style.display = "grid"; area.style.gridColumn = "1"; area.style.gridRow = "1"; area.style.gridTemplateColumns = theirShares > 1 && innerWidth >= innerHeight ? "repeat(2,minmax(0,1fr))" : "minmax(0,1fr)";
      applySpeaker(); updateTileLabels(); updateQualityUI(); return;
    }
    grid.className = "grid mini-grid" + (others ? "" : " alone");
    const land = innerWidth >= innerHeight;
    const c = n === 1 ? 1 : n === 2 ? (land ? 2 : 1) : n <= 4 ? 2 : 3;
    grid.style.gridTemplateColumns = `repeat(${c}, minmax(0,1fr))`; grid.style.gridTemplateRows = "";
    area.style.display = "none";
  } else layoutGrid(grid, list.length, area, shares.length);
  applySpeaker(); updateTileLabels(); updateQualityUI();
}
// Disposizione: con uno schermo condiviso → persone a sinistra (2 colonne), schermo grande a destra.
// Telefono in orizzontale → tutti in fila. Telefono in verticale → schermo sopra, persone sotto.
function layoutGrid(grid, n, area, k) {
  const land = innerWidth > innerHeight, wide = innerWidth >= 900;
  grid.style.gridTemplateColumns = ""; grid.style.gridTemplateRows = "";
  // forma dello schermo condiviso (larghezza/altezza): l'area prende la stessa forma, così non resta spazio vuoto
  const sv = k === 1 ? area.querySelector(".tile video") : null;
  const ar = sv?.videoWidth && sv.videoHeight ? sv.videoWidth / sv.videoHeight : 0;
  const cs = getComputedStyle(grid), gap = parseFloat(cs.columnGap) || 8;
  const GW = grid.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  const GH = grid.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
  area.style.display = k ? "grid" : "none"; area.style.gridColumn = ""; area.style.gridRow = "";
  if (k) {
    // 🖥️ come il cinema: in alto "chi sta condividendo", lo schermo grande, le persone in colonna di lato (a destra o a sinistra, lo scegli in Impostazioni)
    const sh = [...area.querySelectorAll(".tile")].map(t => t.dataset.id), who = sh.filter(id => !/^me#/.test(id)).map(id => S.peers.get(String(id).replace(/#s$/, ""))?.name).filter(Boolean);
    $("shareTitle").innerHTML = `<span>🖥️</span><b>${sh.length > 1 ? `${sh.length} schermi condivisi` : who.length ? `${esc(who[0])} sta condividendo lo schermo` : "Stai condividendo il tuo schermo"}</b>`;
    area.style.gridTemplateRows = "auto";
    const bigR = bigSide() === "right";
    // l'area degli schermi: 1 → tutto · 2 → uno sopra l'altro (o affiancati in verticale) · 3-4 → 2×2 · di più → 3 per riga
    const side = land || wide;
    const sc = k === 1 ? 1 : k === 2 ? (side ? 1 : 2) : k <= 4 ? 2 : 3;
    area.style.gridTemplateColumns = `repeat(${sc}, minmax(0,1fr))`;
    grid.className = "grid has-share";
    if (!n) {                                            // solo schermi (es. condivido dal telefono e sono solo)
      grid.style.gridTemplateColumns = "minmax(0,1fr)"; grid.style.gridTemplateRows = "minmax(0,1fr)";
      area.style.gridColumn = "1"; area.style.gridRow = "1";
    } else if (land && !wide) {                          // telefono in orizzontale: persone in colonna a sinistra (senza nomi), schermo grande
      const L = n <= 3 ? 1 : 2, R = Math.max(1, Math.ceil(n / L));
      const col = Math.round(Math.min(innerWidth * (L === 1 ? 0.24 : 0.36), (innerHeight - 120) / R * (L === 1 ? 1.25 : 1) * L));
      const aw = ar ? Math.min(GW - col - gap, (GH - 34) * ar) : 0;
      grid.className = "grid has-share strip" + (aw ? " fit" : "");
      const pc = `repeat(${L}, minmax(0,${Math.round(col / L)}px))`, ac = aw ? Math.floor(aw) + "px" : "minmax(0,1fr)";
      grid.style.gridTemplateColumns = bigR ? `${pc} ${ac}` : `${ac} ${pc}`;
      grid.style.gridTemplateRows = `repeat(${R}, minmax(0,1fr))`;
      area.style.gridColumn = bigR ? `${L + 1}` : "1"; area.style.gridRow = `1 / ${R + 1}`;
    } else if (side) {                                   // schermo grande + colonna delle persone (come nel cinema)
      const L = n <= 4 ? 1 : n <= 8 ? 2 : 3, R = Math.max(1, Math.ceil(n / L));
      const colW = Math.round(Math.min(360, Math.max(230, innerWidth * 0.27)) * (L === 1 ? 1 : L === 2 ? 1.5 : 1.9));
      const aw = ar ? Math.min(GW - colW - gap, (GH - 34) * ar) : 0;
      grid.className = "grid has-share" + (aw ? " fit" : "");
      const pc = `repeat(${L}, minmax(0,${Math.round(colW / L)}px))`, ac = aw ? Math.floor(aw) + "px" : "minmax(0,1fr)";
      grid.style.gridTemplateColumns = bigR ? `${pc} ${ac}` : `${ac} ${pc}`;
      grid.style.gridTemplateRows = `repeat(${R}, minmax(0,1fr))`;
      area.style.gridColumn = bigR ? `${L + 1}` : "1"; area.style.gridRow = `1 / ${R + 1}`;
    } else {                                             // telefono in verticale: schermi sopra, persone sotto
      const L = n <= 1 ? 1 : 2, R = Math.max(1, Math.ceil(n / L));
      grid.style.gridTemplateColumns = `repeat(${L}, minmax(0,1fr))`;
      const ah = ar ? Math.min(GH * 0.62, GW / ar) : 0;          // alto quanto serve alla forma dello schermo
      grid.style.gridTemplateRows = ah ? `${Math.floor(ah)}px repeat(${R}, minmax(0,1fr))` : `minmax(0,${k > 2 ? 2 : 1.5}fr) repeat(${R}, minmax(0,1fr))`;
      area.style.gridColumn = "1 / -1"; area.style.gridRow = "1";
    }
    return;
  }
  grid.className = "grid n" + Math.min(n, 9) + (land && !wide ? " land" : "");
  if (land && !wide) {                                   // telefono girato: in fila
    const c = n <= 4 ? n : n <= 6 ? 3 : 4;
    grid.style.gridTemplateColumns = `repeat(${c}, minmax(0,1fr))`;
  }
}
addEventListener("resize", () => { clearTimeout(S.rsT); S.rsT = setTimeout(renderGrid, 120); });
// se il telefono ha bloccato la riproduzione automatica, riparte al primo tocco
document.addEventListener("pointerdown", () => {
  document.querySelectorAll("#grid video, #grid audio").forEach(m => { if (m.srcObject && m.paused) m.play().catch(() => {}); });
  S.audioCtx?.resume?.().catch(() => {});
}, true);
function updateTileLabels() {
  $("grid").querySelectorAll(".tile").forEach(t => {
    const id = t.dataset.id;
    const h = id === "me" ? S.myRes : S.peers.get(id)?.res;
    t.querySelector(".res").textContent = resLabel(h);
    t.querySelector(".res").style.visibility = h ? "visible" : "hidden";
  });
}
function renderAll() { renderRoom(); renderGrid(); }

/* =====================================================================
   SCHERMATA "PERSONALIZZA"
   ===================================================================== */
let czFrom = "room", czSpeakTimer = null, czSendTimer = null;
function openCustom(from) {
  czFrom = from;
  buildCustom(); show("custom");
}
$("settingsBtn").onclick = e => { e.stopPropagation(); toggleSettings(true); };
$("customFromCall").onclick = e => { e.stopPropagation(); openCustom($("call").classList.contains("active") ? "call" : "room"); };
$("czBack").onclick = () => { stopCzSpeak(); show(czFrom); renderAll(); ecoProfilePush(); musicBackCheck(); };   // venivi da EcoMusic? ci torni

function saveLook() {
  localStorage.setItem("eco-look", JSON.stringify(S.look));
  S.color = S.look.c1;
  paintAvatar($("meAvatar"), S.look, S.name);
  updateCustom(); renderAll();
  clearTimeout(czSendTimer);                       // agli amici lo mandiamo al massimo 4 volte al secondo
  czSendTimer = setTimeout(() => announce(), 250);
}
function setLook(changes) { S.look = cleanLook({ ...S.look, ...changes }, S.name); saveLook(); }

function buildCustom() {
  // temi rapidi
  $("czThemes").innerHTML = "";
  THEMES.forEach(th => {
    const L = cleanLook({ ...defaultLook(S.name), ...th.look }, S.name);
    const b = document.createElement("button");
    b.innerHTML = `<i style="background:${circleCss(L)};box-shadow:0 0 0 3px ${L.b1}"></i>${esc(th.name)}`;
    b.onclick = () => setLook({ ...defaultLook(S.name), ...th.look, text: S.look.text, status: S.look.status, pulse: S.look.pulse });
    $("czThemes").appendChild(b);
  });
  const dice = document.createElement("button");
  dice.innerHTML = "🎲 Sorprendimi";
  dice.onclick = () => {
    const r = a => a[Math.random() * a.length | 0];
    setLook({ cType: r(CTYPES), c1: r(PAL.c1), c2: r(PAL.c2), tColor: Math.random() < .7 ? "#ffffff" : r(PAL.tColor),
              bType: r(BTYPES), b1: r(PAL.b1.slice(0, 8)), b2: r(PAL.b2), ring: r(PAL.ring) });
  };
  $("czThemes").appendChild(dice);
  // tavolozze di colori + selettore libero
  document.querySelectorAll("#custom .sw").forEach(row => {
    const k = row.dataset.k; row.innerHTML = "";
    PAL[k].forEach(c => {
      const b = document.createElement("button"); b.style.background = c; b.dataset.c = c; b.title = c;
      b.onclick = () => setLook({ [k]: c }); row.appendChild(b);
    });
    const pick = document.createElement("span"); pick.className = "pick"; pick.title = "Scegli un colore qualsiasi";
    const inp = document.createElement("input"); inp.type = "color";
    inp.oninput = () => setLook({ [k]: inp.value });
    pick.appendChild(inp); row.appendChild(pick);
  });
  document.querySelectorAll("#custom .seg").forEach(g => g.querySelectorAll("button").forEach(b => {
    b.onclick = () => setLook({ [g.dataset.k]: b.dataset.v });
  }));
  $("czText").value = S.look.text;
  $("czStatusIn").value = S.look.status;
  updateCustom();
}
function updateCustom() {
  if (!$("custom").classList.contains("active") && !$("czThemes").children.length) return;
  const L = S.look;
  paintPhotoPrev(); paintPngSlots();
  paintTile($("czTile"), L, S.name);
  $("czName").textContent = S.name + " (tu)";
  document.querySelectorAll("#custom .sw").forEach(row => {
    const v = L[row.dataset.k]; let found = false;
    row.querySelectorAll("button").forEach(b => { const on = b.dataset.c.toLowerCase() === v.toLowerCase(); b.classList.toggle("sel", on); found ||= on; });
    const pick = row.querySelector(".pick"); pick.classList.toggle("sel", !found);
    pick.querySelector("input").value = v;
  });
  document.querySelectorAll("#custom .seg").forEach(g => g.querySelectorAll("button").forEach(b => b.classList.toggle("sel", L[g.dataset.k] === b.dataset.v)));
  $("czC2").style.display = L.cType === "grad" ? "" : "none";
  $("czB2").style.display = L.bType === "solid" ? "none" : "";
  $("czPulse").checked = L.pulse;
}
$("czText").addEventListener("input", e => {
  const t = circleText(e.target.value);
  if (e.target.value !== t) e.target.value = t;            // solo lettere, massimo 2, in maiuscolo
  setLook({ text: t });
});
$("czStatusIn").addEventListener("input", e => setLook({ status: e.target.value }));
$("czPulse").onchange = e => setLook({ pulse: e.target.checked });
$("czReset").onclick = () => {
  S.look = { ...defaultLook(S.name), ph: S.look.ph }; saveLook();   // la foto resta
  $("czText").value = ""; $("czStatusIn").value = ""; toast("Aspetto ripristinato");
};

// anteprima: finta voce, per vedere bordo e pulsazione
function stopCzSpeak() {
  clearInterval(czSpeakTimer); czSpeakTimer = null;
  $("czTile").classList.remove("speaking"); $("czAvatar").style.transform = ""; $("czSpeak").classList.remove("on");
}
$("czSpeak").onclick = () => {
  if (czSpeakTimer) return stopCzSpeak();
  $("czSpeak").classList.add("on"); let t = 0;
  czSpeakTimer = setInterval(() => {
    t++; const talking = Math.sin(t / 5) > -0.3;
    const lvl = talking ? 0.04 + Math.random() * 0.06 : 0;
    $("czTile").classList.toggle("speaking", talking);
    $("czAvatar").style.transform = S.look.pulse && talking ? `scale(${(1 + Math.min(0.3, (lvl - 0.02) * 4)).toFixed(3)})` : "";
  }, 120);
};

/* ---------- registro visibile in Impostazioni ---------- */
$("logDetails").addEventListener("toggle", () => { if ($("logDetails").open) $("logBox").textContent = LOG.slice(-120).join("\n") || "(ancora vuoto)"; });
$("copyLog").onclick = async e => {
  e.stopPropagation();
  const text = LOG.join("\n");
  try { await navigator.clipboard.writeText(text); toast("Registro copiato: incollalo a Claude"); }
  catch (err) { const r = document.createRange(); r.selectNodeContents($("logBox")); getSelection().removeAllRanges(); getSelection().addRange(r); toast("Seleziona e copia il testo"); }
};

/* =====================================================================
   MENU "ALTRO" (freccia in su) · CHAT · CONDIVISIONE SCHERMO
   ===================================================================== */
function closeMore() { $("moreSheet").classList.remove("open"); $("gamesSheet")?.classList.remove("open"); $("moreBtn").classList.remove("on"); }
$("moreBtn").onclick = e => {
  e.stopPropagation();
  const open = !$("moreSheet").classList.contains("open");
  closeSettings(); $("sheet").classList.remove("open"); closeMore();
  if (!open) return;
  $("miShareTxt").textContent = S.share ? "Smetti di condividere" : "Condividi schermo";
  $("miShare").classList.toggle("on", !!S.share);
  $("miShare").classList.toggle("dis", !canShare());
  $("moreSheet").classList.add("open"); $("moreBtn").classList.add("on");
};
$("moreSheet").addEventListener("click", e => e.stopPropagation());
$("gamesSheet").addEventListener("click", e => e.stopPropagation());
document.addEventListener("click", e => { if (!$("moreSheet").contains(e.target) && !$("gamesSheet").contains(e.target)) closeMore(); });
$("miLook").onclick = () => { closeMore(); openCustom("call"); };
$("miChat").onclick = () => { closeMore(); openChat(); };
$("miShare").onclick = () => { closeMore(); S.share ? stopShare() : startShare(); };
$("flipBtn").addEventListener("click", () => closeMore());

/* ---------- Chat: i messaggi vanno direttamente a chi è in chiamata (cifrati come il resto) ---------- */
S.chat = []; S.unread = 0; S.chatSeen = new Set();
S.shareMs = new MediaStream();            // "etichetta" fissa del mio schermo condiviso (gli altri la riconoscono da qui)
function openChat() {
  $("chatPanel").classList.add("open"); $("call").classList.add("chat-on");
  S.unread = 0; updateBadge(); renderChat();
  if (!IS_MOBILE) setTimeout(() => $("chatInput").focus(), 50);
}
function closeChat() { $("chatPanel").classList.remove("open"); $("call").classList.remove("chat-on"); }
$("chatClose").onclick = closeChat;
$("chatPanel").addEventListener("click", e => e.stopPropagation());
function updateBadge() {
  for (const id of ["chatBadge", "chatBadge2"]) { const b = $(id); b.textContent = S.unread > 9 ? "9+" : S.unread; b.classList.toggle("hidden", !S.unread); }
}
function renderChat() {
  const box = $("chatList");
  if (!S.chat.length) { box.innerHTML = '<div class="chat-empty">Nessun messaggio. Scrivi qualcosa! 👋</div>'; return; }
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.innerHTML = "";
  for (const m of S.chat) {
    const el = document.createElement("div"); el.className = "msg" + (m.me ? " me" : "");
    if (!m.me) { const w = document.createElement("div"); w.className = "who"; w.textContent = m.name; w.style.color = m.color || "var(--accent2)"; el.appendChild(w); }
    const t = document.createElement("div"); t.className = "txt"; t.textContent = m.text; el.appendChild(t);
    const tm = document.createElement("div"); tm.className = "tm"; tm.textContent = new Date(m.ts).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" }); el.appendChild(tm);
    box.appendChild(el);
  }
  if (atEnd || S.chat[S.chat.length - 1]?.me) box.scrollTop = box.scrollHeight;
}
function addChat(m) {
  if (S.chatSeen.has(m.id)) return;
  S.chatSeen.add(m.id); S.chat.push(m);
  if (S.chat.length > 300) S.chat.shift();
  renderChat();
}
$("chatForm").onsubmit = e => {
  e.preventDefault();
  let text = $("chatInput").value.trim().slice(0, 500);
  if (!text || !S.inCall) return;
  if (kidInCall()) text = kidClean(text);                               // c'è un bambino: le parolacce partono già coperte
  const msg = { t: "chat", id: Math.random().toString(36).slice(2, 12), text, ts: now() };
  wrCount("msg");
  let sent = 0;
  for (const p of S.peers.values()) if (p.inCall && route(p.id, msg)) sent++;
  addChat({ ...msg, me: true, name: S.name });
  $("chatInput").value = "";
  if (!sent && ![...S.peers.values()].some(p => p.inCall)) toast("Sei solo in chiamata: il messaggio non lo legge nessuno");
};
function onChat(info, m) {
  if (!S.inCall || typeof m.text !== "string" || !m.id) return;
  let text = m.text.slice(0, 500);
  if (kidInCall()) text = kidClean(text);                               // anche se l'altro ha una Eco vecchia
  addChat({ id: String(m.id).slice(0, 20), text, ts: +m.ts || now(), name: info.name, color: info.look?.c1 || info.color });
  if (!$("chatPanel").classList.contains("open")) {
    S.unread++; updateBadge();
    toast(`💬 ${info.name}: ${text.length > 60 ? text.slice(0, 60) + "…" : text}`);
  }
}

/* ---------- Condivisione schermo (dal PC). Al posto della fotocamera mando lo schermo. ---------- */
const nativeScreen = () => window.Capacitor?.Plugins?.EcoScreen;
const canShare = () => IS_MOBILE ? !!nativeScreen() : !!navigator.mediaDevices?.getDisplayMedia;
// Telefono: Android cattura lo schermo e mi manda le immagini; le disegno su una tela e la trasmetto come video
async function phoneScreenTrack() {
  const P = nativeScreen();
  const cv = document.createElement("canvas"); cv.width = 540; cv.height = 960;
  const g = cv.getContext("2d"); g.fillStyle = "#000"; g.fillRect(0, 0, cv.width, cv.height);
  let lastImg = null, busy = false;
  const onFrame = await P.addListener("frame", f => {
    if (busy) return; busy = true;                     // se il telefono è lento salto qualche immagine
    const img = new Image();
    img.onload = () => { if (cv.width !== f.w || cv.height !== f.h) { cv.width = f.w; cv.height = f.h; } g.drawImage(img, 0, 0); lastImg = img; busy = false; };
    img.onerror = () => { busy = false; };
    img.src = "data:image/jpeg;base64," + f.data;
  });
  const onStop = await P.addListener("stopped", () => stopShare());
  try { await P.start({ maxSide: 720, fps: 30, q: 50 }); }
  catch (e) { onFrame.remove(); onStop.remove(); return null; }
  const keep = setInterval(() => { if (lastImg) g.drawImage(lastImg, 0, 0, cv.width, cv.height); }, 1000);   // schermo fermo: ridisegno ogni tanto
  const tr = cv.captureStream(30).getVideoTracks()[0];
  tr._cleanup = () => { clearInterval(keep); onFrame.remove(); onStop.remove(); P.stop().catch(() => {}); };
  return tr;
}
async function startShare() {
  if (!canShare()) { toast(IS_MOBILE ? "Per condividere dal telefono aggiorna Eco (Eco Telefono.bat)" : "Condivisione schermo non disponibile"); return; }
  if (!S.inCall) return;
  let tr;
  if (IS_MOBILE) {
    tr = await phoneScreenTrack();
    if (!tr) return;
  } else {
    let st;
    // lo schermo da solo (insieme all'audio, su Windows, l'immagine restava nera)
    try { st = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 }, width: { max: 1920 }, height: { max: 1080 } }, audio: false }); }
    catch (e) { if (e.name !== "NotAllowedError" && e.name !== "AbortError") { log("condivisione schermo non riuscita:", e.name, e.message); toast("Non riesco a condividere lo schermo"); } return; }
    tr = st.getVideoTracks()[0]; if (!tr) return;
    // l'audio del PC lo prendo a parte, solo se hai spuntato la casella
    if (IS_ELECTRON && localStorage.getItem("eco-share-audio") === "1") pcAudioTrack().then(at => { if (at && S.share === tr) shareAudioOn(at); else if (at) at.stop(); });
  }
  tr.contentHint = "motion";                          // meglio fluido che nitidissimo: tiene i fotogrammi alti
  tr.onended = () => stopShare();                    // se smetti dal sistema
  S.share = tr; S.shareStream = null;
  if (IS_MOBILE && S.local) { S.camBeforeShare = S.cam; S.cam = false; S.local.getVideoTracks().forEach(t => t.enabled = false); $("camBtn").classList.add("off"); }
  for (const p of S.peers.values()) syncMedia(p);
  $("sharePill").classList.remove("hidden");
  announce(); applyAllLimits(); renderGrid();
  log("condivido lo schermo:", tr.label || "");
  toast(IS_MOBILE ? "Stai condividendo lo schermo: puoi aprire altre app" : "Stai condividendo lo schermo");
}
function stopShare(silent) {
  if (!S.share) return;
  const tr = S.share; S.share = null; S.shareStream = null;
  if (IS_MOBILE && S.camBeforeShare != null) {             // torna la fotocamera com'era prima
    S.cam = S.camBeforeShare; S.camBeforeShare = null;
    S.local?.getVideoTracks().forEach(t => t.enabled = S.cam); $("camBtn").classList.toggle("off", !S.cam || S.noCamera);
  }
  try { tr.onended = null; tr._cleanup?.(); tr.stop(); } catch (e) {}
  shareAudioOff();
  for (const p of S.peers.values()) syncMedia(p);
  $("sharePill").classList.add("hidden");
  if (!silent) { announce(); applyAllLimits(); renderGrid(); toast("Condivisione finita"); }
}
$("shareStop").onclick = () => stopShare();

// scelta dello schermo o della finestra (la chiama il PC: Electron)
window.ecoPickScreen = list => new Promise(resolve => {
  const wrap = $("screenPick"), grid = $("pickGrid");
  let type = "screen";
  const draw = () => {
    grid.innerHTML = "";
    const items = list.filter(x => x.id.startsWith(type));
    if (!items.length) grid.innerHTML = '<div class="cz-hint">Niente da mostrare qui</div>';
    for (const x of items) {
      const b = document.createElement("button");
      const img = document.createElement("img"); img.src = x.thumb; b.appendChild(img);
      const sp = document.createElement("span"); sp.textContent = x.name; b.appendChild(sp);
      b.onclick = () => done(x.id);
      grid.appendChild(b);
    }
    wrap.querySelectorAll(".pick-tabs button").forEach(t => t.classList.toggle("sel", t.dataset.t === type));
  };
  $("pickAudio").checked = localStorage.getItem("eco-share-audio") === "1";
  $("pickAudio").onchange = () => localStorage.setItem("eco-share-audio", $("pickAudio").checked ? "1" : "0");
  const done = id => { wrap.classList.remove("show"); setTimeout(() => wrap.classList.add("hidden"), 220); resolve(id && $("pickAudio").checked ? id + "|audio" : id); };
  wrap.querySelectorAll(".pick-tabs button").forEach(t => t.onclick = () => { type = t.dataset.t; draw(); });
  $("pickCancel").onclick = () => done(null);
  draw(); wrap.classList.remove("hidden"); wrap.offsetWidth; wrap.classList.add("show");     // compare sfumando (non di colpo)
});

/* =====================================================================
   IMPOSTAZIONI GENERALI: tema e password della chiamata generica
   ===================================================================== */
function applyTheme(t) {
  document.documentElement.classList.toggle("light", t === "light");
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "light" ? "#f3f4f8" : "#0f1115");
  $("themeSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === t));
  syncTitleBar();
}
// sul PC i pulsanti della finestra (— ☐ ✕) devono essere scuri sul tema chiaro: lo dico a Electron col titolo
function syncTitleBar() {
  const light = document.documentElement.classList.contains("light") && !$("call").classList.contains("active");
  document.title = APP_NAME + (light ? "​" : "") + (S.inCall ? "‌" : "") + (S.wantBig ? "⁠" : "");
}
$("themeSeg").querySelectorAll("button").forEach(b => b.onclick = () => {
  localStorage.setItem("eco-theme", b.dataset.v); applyTheme(b.dataset.v);
});
applyTheme(localStorage.getItem("eco-theme") || "dark");
new MutationObserver(syncTitleBar).observe($("call"), { attributes: true, attributeFilter: ["class"] });

function groupPw() { return localStorage.getItem("eco-gpw") || ""; }
// 💻📱 il mio altro dispositivo ha cambiato nome/aspetto/foto: li rimetto in tutta l'app
window.ecoAcctRefresh = () => {
  const name = (localStorage.getItem("eco-name") || "").trim(); if (!name) return;
  S.name = name; S.look = loadLook(name); S.color = S.look.c1; S.thumbKey = "";
  try { const d = localStorage.getItem("eco-photo"); if (okPhoto(d) && S.look.ph) { S.photos.set(S.look.ph, d); savePhotoCache(); } } catch (e) {}
  if ($("nameInput") && document.activeElement !== $("nameInput")) $("nameInput").value = name;
  try { paintAvatar($("meAvatar"), S.look, S.name); } catch (e) {}
  try { if ($("custom").classList.contains("active")) { buildCustom(); } } catch (e) {}
  try { renderAll(); } catch (e) {}
  if (S.myId) try { announce(); } catch (e) {}
  ecoProfilePush();
};
function fillGeneral() {
  try { window.acPaint?.(); } catch (e) {}
  $("gpwInput").value = groupPw();
  $("gpwHint").textContent = groupPw()
    ? "🔒 La generica la trova solo chi ha questa password. Non te la chiede più: la usa da sola. Gli amici devono mettere la stessa."
    : "Se la metti, la chiamata generica diventa privata per il vostro gruppo. Te la chiede solo una volta.";
  $("gpwSave").textContent = groupPw() && $("gpwInput").value === groupPw() ? "Togli" : "Salva";
}
$("gpwInput").oninput = () => { $("gpwSave").textContent = groupPw() && !$("gpwInput").value ? "Togli" : "Salva"; };
$("gpwSave").onclick = async () => {
  let v = $("gpwInput").value.trim();
  if ($("gpwSave").textContent === "Togli") v = "";
  if (v === groupPw()) { fillGeneral(); return; }
  if (v) localStorage.setItem("eco-gpw", v); else localStorage.removeItem("eco-gpw");
  fillGeneral(); updatePwHint(); watchApply();
  toast(v ? "Password della generica salvata 🔒" : "Password della generica tolta");
  // se sono nella generica, ci rientro con la nuova password (in chiamata: vale dalla prossima volta)
  if (S.roomKeyActive && S.isGeneric) {
    if (S.inCall) { toast("Vale dalla prossima volta che entri nella generica"); return; }
    const inRoomScreen = $("room").classList.contains("active");
    leaveRoom();
    await setRoom("");
    if (inRoomScreen) enterRoom(); else connectRoom(true);
  }
};
// sceglie la stanza: password scritta → stanza privata; niente → generica (con la password del gruppo, se c'è)
async function setRoom(typed) {
  S.isGeneric = !typed;
  S.password = typed || groupPw();
  S.priv = S.password !== "";
  S.roomKey = S.priv ? (await sha("eco-privata|" + S.password)).slice(0, 24) : "generica";
}
function updatePwHint() { updateEntry(); }


/* =====================================================================
   SOUNDBOARD (suoni di Myinstants)
   Il suono si mescola alla mia voce: lo sentono tutti in chiamata,
   e nessuno sa chi l'ha fatto partire.
   ===================================================================== */
const IS_ELECTRON = /Electron/.test(navigator.userAgent);
const MI = "https://www.myinstants.com";
const SB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
S.sbCache = new Map(); S.sbPlaying = new Set(); S.sbTab = "trend"; S.sbLists = {};
// un solo volume della soundboard (quello che senti tu): la barra nel pannello dei suoni e quella nel menu sono la stessa
const SB_BASE = 0.8;                                                     // livello "pieno" dei suoni (100%)
S.sbGains = new Set();
if (localStorage.getItem("eco-sbhear") === null && localStorage.getItem("eco-sb-vol") !== null) localStorage.setItem("eco-sbhear", localStorage.getItem("eco-sb-vol"));

// scarica una pagina o un suono di Myinstants (PC: tramite Electron · telefono: tramite Android)
async function webGet(url, bin) {
  const CH = window.Capacitor?.Plugins?.CapacitorHttp;
  if (IS_MOBILE && CH) {
    const r = await CH.get({ url, headers: { "User-Agent": SB_UA }, responseType: bin ? "arraybuffer" : "text" });
    if (r.status >= 400) throw new Error("HTTP " + r.status);
    return bin ? unb64(r.data).buffer : String(r.data);
  }
  const u = IS_ELECTRON ? "eco://web/?u=" + encodeURIComponent(url) : QS.get("mi") ? QS.get("mi") + url.slice(MI.length) : url;
  const r = await fetch(u);
  if (!r.ok) throw new Error("HTTP " + r.status);
  return bin ? r.arrayBuffer() : r.text();
}
function parseInstants(html) {
  const doc = new DOMParser().parseFromString(html, "text/html"), out = [];
  for (const el of doc.querySelectorAll("div.instant")) {
    const a = el.querySelector("a.instant-link"), b = el.querySelector("button.small-button");
    const m = /play\('([^']+\.mp3)'/.exec(b?.getAttribute("onclick") || "");
    if (!a || !m) continue;
    const col = el.querySelector(".circle")?.getAttribute("style")?.match(/background-color:\s*(#[0-9a-f]{3,6}|rgb\([^)]+\))/i)?.[1];
    out.push({ t: a.textContent.trim().slice(0, 60), mp3: (m[1].startsWith("http") ? "" : MI) + m[1], c: col || "" });
  }
  return out;
}
const sbFavs = () => { try { return JSON.parse(localStorage.getItem("eco-sb-fav") || "[]"); } catch (e) { return []; } };
const SB_COLORS = ["#ff4d5e", "#fdcb6e", "#00b894", "#0984e3", "#6c5ce7", "#e84393", "#e17055", "#00cec9"];

function openSB() {
  closeChat();
  $("sbPanel").classList.add("open"); $("call").classList.add("chat-on");
  sbHearPaint();
  sbShow(S.sbTab);
}
function closeSB() { $("sbPanel").classList.remove("open"); if (!$("chatPanel").classList.contains("open")) $("call").classList.remove("chat-on"); }
$("miSB").onclick = () => { closeMore(); openSB(); };
$("sbClose").onclick = closeSB;
$("sbPanel").addEventListener("click", e => e.stopPropagation());
const _openChat = openChat; openChat = function () { closeSB(); _openChat(); };
$("sbPanel").querySelectorAll(".sb-tabs button").forEach(b => b.onclick = () => sbShow(b.dataset.t));
$("sbForm").onsubmit = e => {
  e.preventDefault();
  const q = $("sbQuery").value.trim(); if (!q) return;
  S.sbQ = q; S.sbLists.search = null; $("sbTabSearch").classList.remove("hidden"); sbShow("search");
};
$("sbVol").oninput = () => sbHearSet($("sbVol").value / 100);
$("sbStop").onclick = () => { for (const s of [...S.sbPlaying]) { try { s.stop(); } catch (e) {} } };

async function sbShow(tab) {
  S.sbTab = tab;
  $("sbPanel").querySelectorAll(".sb-tabs button").forEach(b => b.classList.toggle("sel", b.dataset.t === tab));
  const grid = $("sbGrid");
  const kid = typeof kidInCall === "function" && kidInCall();
  if (kid) { grid.innerHTML = '<div class="sb-msg"></div>'; grid.firstChild.textContent = kidSbMsg(kid) + ". Torna quando non c'è più 🙂"; return; }
  if (tab === "fav") return sbDraw(sbFavs(), "Nessun preferito. Tocca la ⭐ su un suono per salvarlo qui.");
  if (S.sbLists[tab]) return sbDraw(S.sbLists[tab]);
  grid.innerHTML = '<div class="sb-msg">Carico i suoni da Myinstants…</div>';
  try {
    const url = tab === "search" ? `${MI}/it/search/?name=${encodeURIComponent(S.sbQ || "")}` : `${MI}/it/index/it/`;
    S.sbLists[tab] = parseInstants(await webGet(url));
    if (S.sbTab === tab) sbDraw(S.sbLists[tab], tab === "search" ? `Nessun suono trovato per "${S.sbQ}"` : "");
  } catch (e) {
    log("soundboard: non riesco a caricare Myinstants:", e.message);
    if (S.sbTab === tab) grid.innerHTML = '<div class="sb-msg">Non riesco a raggiungere Myinstants 😕<br>Controlla internet e riprova.</div>';
  }
}
function sbDraw(list, empty) {
  const grid = $("sbGrid"); grid.innerHTML = "";
  if (!list.length) { grid.innerHTML = `<div class="sb-msg"></div>`; grid.firstChild.textContent = empty || "Niente qui"; return; }
  const favs = new Set(sbFavs().map(f => f.mp3));
  list.forEach((snd, i) => {
    const it = document.createElement("button"); it.className = "sb-item"; it.dataset.mp3 = snd.mp3;
    const c = document.createElement("div"); c.className = "sb-btn"; c.style.background = snd.c || SB_COLORS[i % SB_COLORS.length];
    const n = document.createElement("div"); n.className = "sb-name"; n.textContent = snd.t;
    const st = document.createElement("span"); st.className = "sb-star" + (favs.has(snd.mp3) ? " on" : ""); st.textContent = "⭐";
    st.onclick = e => {
      e.stopPropagation();
      let f = sbFavs(); const had = f.some(x => x.mp3 === snd.mp3);
      f = had ? f.filter(x => x.mp3 !== snd.mp3) : [snd, ...f].slice(0, 60);
      localStorage.setItem("eco-sb-fav", JSON.stringify(f)); st.classList.toggle("on", !had);
      if (S.sbTab === "fav") sbDraw(f, "Nessun preferito. Tocca la ⭐ su un suono per salvarlo qui.");
    };
    it.append(st, c, n);
    it.onclick = () => sbPlay(snd, it);
    grid.appendChild(it);
  });
}

// il "mixer": voce + suoni → quello che mando agli altri
// 📱 Telefono "all'orecchio": i suoni che sento io (soundboard, giochi, la mia voce con l'effetto) devono uscire
// dalla capsula come le voci degli amici, non dall'altoparlante. Android manda nella capsula solo l'audio delle chiamate,
// quindi li faccio passare da una mini-chiamata con me stesso (dentro il telefono, niente internet).
const LB = {};
async function callOut(ctx) {
  if (!hasSpk() || !S.inCall || !window.RTCPeerConnection) return ctx.destination;      // PC / browser: va bene così
  if (LB.ctx === ctx && LB.dest) return LB.dest;
  if (LB.ctx === ctx && LB.pending) return LB.pending.catch(() => ctx.destination);
  LB.ctx = ctx;
  LB.pending = (async () => {
    const dest = ctx.createMediaStreamDestination();
    const a = new RTCPeerConnection(), b = new RTCPeerConnection();
    a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate).catch(() => {});
    b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate).catch(() => {});
    const got = new Promise((ok, ko) => { b.ontrack = e => ok(e.streams[0] || new MediaStream([e.track])); setTimeout(() => ko(new Error("tempo scaduto")), 4000); });
    a.addTrack(dest.stream.getAudioTracks()[0], dest.stream);
    const o = await a.createOffer(); await a.setLocalDescription(o); await b.setRemoteDescription(o);
    const an = await b.createAnswer(); await b.setLocalDescription(an); await a.setRemoteDescription(an);
    const el = new Audio(); el.srcObject = await got; el.play().catch(() => {});
    Object.assign(LB, { a, b, el, dest });
    return dest;
  })();
  try { return await LB.pending; }
  catch (e) { log("suoni all'orecchio:", e.message); callOutClose(); return ctx.destination; }
}
function callOutClose() {
  try { LB.a?.close(); LB.b?.close(); } catch (e) {}
  if (LB.el) { LB.el.pause(); LB.el.srcObject = null; }
  for (const k of Object.keys(LB)) delete LB[k];
}

function sbMixer() {
  const ctx = ensureAudioCtx(); if (!ctx) return null;
  if (!S.sbMix || S.sbMix.ctx !== ctx) { S.sbMix = { ctx, dest: ctx.createMediaStreamDestination(), micTrack: null, src: null, vin: ctx.createGain(), vout: ctx.createGain() }; S.sbMix.vin.connect(S.sbMix.vout); S.sbMix.vout.connect(S.sbMix.dest); }
  const m = S.sbMix, mic = S.local?.getAudioTracks()[0] || null;
  if (m.micTrack !== mic) {
    try { m.src?.disconnect(); } catch (e) {}
    m.src = mic ? ctx.createMediaStreamSource(new MediaStream([mic])) : null;
    m.src?.connect(m.vin); m.micTrack = mic;                           // la voce passa dall'effetto (se c'è) prima di uscire
  }
  return m;
}
const sbOut = () => S.sbOn && S.sbMix ? S.sbMix.dest.stream.getAudioTracks()[0] : null;
// mentre suona mando a tutti "voce + suono", poi torno alla voce normale
function sbRoute(on) {
  S.sbOn = on || VOX.id !== "none" || !!S.shareAud;                    // il mix serve anche per "cambia voce" e l'audio del PC
  for (const p of S.peers.values()) if (anyOpen(p)) sendTo(p, { t: "sbq", on });   // "non illuminare il mio cerchio"
  for (const p of S.peers.values()) syncMedia(p);
}
async function sbPlay(snd, el) {
  if (!S.inCall) { toast("Entra in chiamata per far sentire i suoni"); return; }
  const kid = kidInCall(); if (kid) { toast(kidSbMsg(kid)); return; }
  const ctx = ensureAudioCtx(); if (!ctx) return;
  wrCount("snd", String(snd.t || "?").slice(0, 40));
  let buf = S.sbCache.get(snd.mp3);
  if (!buf) {
    el?.classList.add("load");
    try { buf = await ctx.decodeAudioData(await webGet(snd.mp3, true)); S.sbCache.set(snd.mp3, buf); if (S.sbCache.size > 40) S.sbCache.delete(S.sbCache.keys().next().value); }
    catch (e) { toast("Non riesco a scaricare questo suono"); log("soundboard:", e.message); return; }
    finally { el?.classList.remove("load"); }
  }
  // 🔊 Ognuno suona i suoni DA SÉ, col suo "Volume soundboard": io mando solo "suona questo".
  // Se in chiamata c'è qualcuno con una Eco vecchia (che non lo sa fare), lo mischio alla mia voce come prima.
  const old = [...S.peers.values()].some(p => p.inCall && !p.sbl);
  const src = ctx.createBufferSource(), g = ctx.createGain();
  src.buffer = buf;
  if (old) {
    const m = sbMixer(); if (!m) return;
    g.gain.value = SB_BASE; src.connect(g); g.connect(m.dest);
    const me = ctx.createGain(); me.gain.value = S.sbHear; g.connect(me); me.connect(await callOut(ctx)); sbLive(me, 1, src);
    if (!S.sbOn) sbRoute(true);
  } else {
    g.gain.value = SB_BASE * S.sbHear; src.connect(g); g.connect(await callOut(ctx)); sbLive(g, SB_BASE, src);
    for (const p of S.peers.values()) if (p.inCall && anyOpen(p)) sendTo(p, { t: "sbp", mp3: snd.mp3, n: String(snd.t || "").slice(0, 60), v: SB_BASE });
    sbMom(buf, SB_BASE);
  }
  S.sbPlaying.add(src); el?.classList.add("play");
  src.onended = () => {
    S.sbPlaying.delete(src); el?.classList.remove("play");
    try { g.disconnect(); } catch (e) {}
    if (old) setTimeout(() => { if (!S.sbPlaying.size && S.sbOn && !S.shareAud) sbRoute(false); }, 400);
  };
  src.start();
}
// un amico ha premuto un suono: lo suono io, col MIO volume della soundboard
async function sbHearPlay(info, m) {
  if (!S.inCall || !info.inCall || kidInCall()) return;
  const url = String(m.mp3 || "");
  if (!/^https:\/\/www\.myinstants\.com\/[\w\-./%]+\.mp3$/i.test(url)) return;          // solo suoni di MyInstants, niente altro
  const ctx = ensureAudioCtx(); if (!ctx) return;
  let buf = S.sbCache.get(url);
  if (!buf) { try { buf = await ctx.decodeAudioData(await webGet(url, true)); S.sbCache.set(url, buf); if (S.sbCache.size > 40) S.sbCache.delete(S.sbCache.keys().next().value); } catch (e) { log("soundboard (amico):", e.message); return; } }
  const v = SB_BASE;                                                     // il volume lo decido io, non chi ha premuto
  const src = ctx.createBufferSource(), g = ctx.createGain(); src.buffer = buf; g.gain.value = v * S.sbHear;
  src.connect(g); g.connect(await callOut(ctx)); sbLive(g, v, src);
  info.sbQuiet = now(); src.onended = () => { info.sbQuiet = 0; try { g.disconnect(); } catch (e) {} };
  src.start(); sbMom(buf, v);
}
// i suoni che stanno suonando seguono subito la barra del volume
function sbLive(g, base, src) {
  const o = { g, base }; S.sbGains.add(o);
  src.addEventListener("ended", () => S.sbGains.delete(o));
}
function sbHearSet(v) {
  S.sbHear = Math.max(0, Math.min(1, v)); localStorage.setItem("eco-sbhear", Math.round(S.sbHear * 100));
  for (const o of S.sbGains) { try { o.g.gain.setTargetAtTime(o.base * S.sbHear, o.g.context.currentTime, 0.03); } catch (e) {} }
  sbHearPaint();
}
// se sto salvando i momenti, il suono finisce anche nella clip
function sbMom(buf, v) {
  if (!MOM.on || !MOM.actx || !MOM.dest) return;
  try { const s2 = MOM.actx.createBufferSource(), g2 = MOM.actx.createGain(); s2.buffer = buf; g2.gain.value = v; s2.connect(g2); g2.connect(MOM.dest); s2.start(); } catch (e) {}
}

/* =====================================================================
   FOTO PROFILO: scelta, ritaglio rotondo, 384×384 (nitida anche ingrandita, ~25 KB)
   ===================================================================== */
function paintPhotoPrev() { paintAvatar($("phPrev"), S.look, S.name); $("phRemove").style.display = S.look.ph ? "" : "none"; }
// 🔒 sul SITO la foto profilo si mette solo dopo aver acceduto con Google (nell'app per PC e telefono resta libera)
const siteLocked = () => { try { return location.protocol === "https:" && !window.ecoPC && !window.Capacitor?.isNativePlatform?.() && !localStorage.getItem("eco-google"); } catch (e) { return false; } };
const siteLockMsg = () => toast("🔒 Sul sito la foto profilo si mette solo dopo aver acceduto con Google");
$("phFile").onclick = e => { if (siteLocked()) { e.preventDefault(); siteLockMsg(); } };
$("phShot").addEventListener("click", e => { if (siteLocked()) { e.stopImmediatePropagation(); siteLockMsg(); } }, true);
$("phFile").onchange = e => {
  const f = e.target.files?.[0]; e.target.value = "";
  if (!f) return;
  const img = new Image();
  img.onload = () => openCrop(img);
  img.onerror = () => toast("Non riesco ad aprire questa immagine");
  img.src = URL.createObjectURL(f);
};
$("phRemove").onclick = () => { localStorage.removeItem("eco-photo"); setLook({ ph: "" }); paintPhotoPrev(); toast("Foto tolta"); };

function openCrop(img) {
  const cv = $("cropCv"), g = cv.getContext("2d"), N = cv.width;
  const base = N / Math.min(img.width, img.height);              // con zoom 1 l'immagine copre il quadrato
  let zoom = 1, x = 0, y = 0;                                     // spostamento dal centro (in pixel della tela)
  const clamp = () => {
    const w = img.width * base * zoom, h = img.height * base * zoom;
    x = Math.max(-(w - N) / 2, Math.min((w - N) / 2, x)); y = Math.max(-(h - N) / 2, Math.min((h - N) / 2, y));
  };
  const draw = (out = g, size = N, mask = true) => {
    const k = size / N, w = img.width * base * zoom * k, h = img.height * base * zoom * k;
    out.fillStyle = "#000"; out.fillRect(0, 0, size, size);
    out.drawImage(img, (size - w) / 2 + x * k, (size - h) / 2 + y * k, w, h);
    if (mask) {                                                   // il cerchio: quello che si vedrà
      out.save(); out.fillStyle = "#000a"; out.beginPath(); out.rect(0, 0, size, size); out.arc(size / 2, size / 2, size / 2 - 4, 0, Math.PI * 2, true); out.fill("evenodd");
      out.strokeStyle = "#fff"; out.lineWidth = 3; out.beginPath(); out.arc(size / 2, size / 2, size / 2 - 4, 0, Math.PI * 2); out.stroke(); out.restore();
    }
  };
  $("cropZoom").value = 100;
  $("cropZoom").oninput = () => { zoom = $("cropZoom").value / 100; clamp(); draw(); };
  let drag = null;
  cv.onpointerdown = e => { drag = { px: e.clientX, py: e.clientY, x, y }; cv.setPointerCapture(e.pointerId); };
  cv.onpointermove = e => {
    if (!drag) return;
    const k = N / cv.getBoundingClientRect().width;
    x = drag.x + (e.clientX - drag.px) * k; y = drag.y + (e.clientY - drag.py) * k; clamp(); draw();
  };
  cv.onpointerup = cv.onpointercancel = () => { drag = null; };
  cv.onwheel = e => { e.preventDefault(); zoom = Math.max(1, Math.min(4, zoom * (e.deltaY < 0 ? 1.08 : 0.93))); $("cropZoom").value = zoom * 100; clamp(); draw(); };
  const close = () => { $("phCrop").classList.add("hidden"); URL.revokeObjectURL(img.src); };
  $("cropCancel").onclick = close;
  $("cropOk").onclick = async () => {
    const out = document.createElement("canvas"); out.width = out.height = 384;   // abbastanza grande da ingrandirla bene
    draw(out.getContext("2d"), 384, false);
    let d = out.toDataURL("image/jpeg", 0.8);
    if (d.length > 120000) d = out.toDataURL("image/jpeg", 0.6);
    const h = (await sha(d)).slice(0, 12);
    S.photos.set(h, d); savePhotoCache();
    localStorage.setItem("eco-photo", d);
    setLook({ ph: h }); paintPhotoPrev(); close();
    toast("Foto profilo aggiornata 📷");
  };
  draw();
  $("phCrop").classList.remove("hidden");
}
// la mia foto: sempre disponibile per chi me la chiede
(() => { try { const d = localStorage.getItem("eco-photo"), h = JSON.parse(localStorage.getItem("eco-look") || "{}").ph; if (okPhoto(d) && h) S.photos.set(h, d); } catch (e) {} })();

/* =====================================================================
   LAVAGNA condivisa (chi è in chiamata disegna sulla stessa)
   I segni viaggiano direttamente tra voi, in coordinate 0..1 (uguali su ogni schermo).
   ===================================================================== */
const WB_RATIO = 4 / 3;
const WB_COLORS = ["#111111", "#e53935", "#fb8c00", "#fdd835", "#43a047", "#1e88e5", "#8e24aa", "#ffffff"];
S.wb = { strokes: [], byId: new Map(), open: false, color: "#111111", w: 7, eraser: false, cur: null, out: [], tags: new Map(), tool: "pen", fill: false, bg: "white" };
const WB_KINDS = ["pen", "hl", "ln", "ar", "rc", "el", "tx"], WB_BGS = ["white", "grid", "lines", "dark"];

// manda a chi è in chiamata, solo per strade dirette (o tramite un amico): mai dai centralini
function sendLive(msg, only) {
  for (const p of S.peers.values()) {
    if (!p.inCall || (only && p.id !== only)) continue;
    if (dcOpen(p)) sendTo(p, msg);
    else { const f = relayFor(p.id); if (f) sendTo(f, { t: "fwd", to: p.id, from: S.myId, m: msg }); }
  }
}

(() => {
  const box = $("wbColors");
  WB_COLORS.forEach(c => {
    const b = document.createElement("button"); b.style.background = c; b.dataset.c = c;
    if (c === S.wb.color) b.classList.add("sel");
    b.onclick = () => { S.wb.color = c; S.wb.eraser = false; wbTools(); };
    box.appendChild(b);
  });
  const pk = document.createElement("label"); pk.className = "wb-pick"; pk.title = "Un colore qualsiasi";
  const inp = document.createElement("input"); inp.type = "color"; inp.value = "#ff00aa";
  inp.oninput = () => { S.wb.color = inp.value; S.wb.eraser = false; wbTools(); };
  pk.appendChild(inp); box.appendChild(pk);
  $("wbSizes").querySelectorAll("button").forEach(b => b.onclick = () => { S.wb.w = +b.dataset.w; wbTools(); });
  $("wbToolBox").querySelectorAll("[data-tool]").forEach(b => b.onclick = () => { S.wb.tool = b.dataset.tool; S.wb.eraser = false; wbTools(); });
  $("wbFill").onclick = () => { S.wb.fill = !S.wb.fill; wbTools(); };
  $("wbBg").onclick = () => { wbSetBg(WB_BGS[(WB_BGS.indexOf(S.wb.bg) + 1) % WB_BGS.length]); sendLive({ t: "wb", o: "bg", v: S.wb.bg }); };
  $("wbSave").onclick = () => wbSave();
  if (IS_MOBILE) $("wbSave").style.display = "none";
})();
function wbSetBg(v) {
  S.wb.bg = WB_BGS.includes(v) ? v : "white";
  const bd = $("wbBoard"); WB_BGS.forEach(x => bd.classList.toggle("bg-" + x, x === S.wb.bg && x !== "white"));
  $("wbBg").textContent = { white: "⬜", grid: "▦", lines: "☰", dark: "⬛" }[S.wb.bg];
}
// salva la lavagna come immagine (sfondo compreso)
function wbSave() {
  const cv = $("wbCv"), o = document.createElement("canvas"); o.width = cv.width; o.height = cv.height;
  const g = o.getContext("2d"), W = o.width, H = o.height;
  g.fillStyle = S.wb.bg === "dark" ? "#1d3b2a" : "#ffffff"; g.fillRect(0, 0, W, H);
  if (S.wb.bg === "grid" || S.wb.bg === "lines") {
    const st = (S.wb.bg === "grid" ? 24 : 28) * (devicePixelRatio || 1);
    g.strokeStyle = S.wb.bg === "grid" ? "#0000001a" : "#9ec5ff"; g.lineWidth = 1;
    for (let y = st; y < H; y += st) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
    if (S.wb.bg === "grid") for (let x = st; x < W; x += st) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); }
  }
  g.drawImage(cv, 0, 0);
  const a = document.createElement("a"); a.href = o.toDataURL("image/png"); a.download = `lavagna-eco-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.png`;
  document.body.appendChild(a); a.click(); a.remove();
  toast("💾 Lavagna salvata");
}
function wbTools() {
  $("wbToolBox").querySelectorAll("[data-tool]").forEach(b => b.classList.toggle("sel", !S.wb.eraser && b.dataset.tool === S.wb.tool));
  $("wbFill").classList.toggle("sel", S.wb.fill);
  $("wbColors").querySelectorAll("button").forEach(b => b.classList.toggle("sel", !S.wb.eraser && b.dataset.c === S.wb.color));
  $("wbSizes").querySelectorAll("button").forEach(b => b.classList.toggle("sel", +b.dataset.w === S.wb.w));
  $("wbEraser").classList.toggle("sel", S.wb.eraser);
}
$("wbEraser").onclick = () => { S.wb.eraser = !S.wb.eraser; wbTools(); };
$("wbClose").onclick = () => closeWB();
$("wbPanel").addEventListener("click", e => e.stopPropagation());

function openWB() {
  if (FP.panel) fpHide();
  if (CV.panel) cvHide();
  S.wb.open = true; $("wbPanel").classList.add("open"); $("wbBadge").classList.add("hidden");
  $("call").classList.add("wb-on"); spkUpdate(true);
  wbFit();
  if (!S.wb.asked) { S.wb.asked = true; sendLive({ t: "wb?" }); }     // chi c'era già mi manda i disegni
  announce();
}
function closeWB() { S.wb.open = false; $("wbPanel").classList.remove("open"); $("call").classList.remove("wb-on"); spkUpdate(); announce(); }

// la lavagna ha sempre la stessa forma (4:3) e si adatta allo spazio
function wbFit() {
  if (!S.wb.open) return;
  const area = $("wbArea"), r = area.getBoundingClientRect();
  const aw = r.width - 24, ah = r.height - 18;
  let w = aw, h = aw / WB_RATIO; if (h > ah) { h = ah; w = ah * WB_RATIO; }
  const bd = $("wbBoard"); bd.style.width = Math.max(50, w) + "px"; bd.style.height = Math.max(40, h) + "px";
  const cv = $("wbCv"), dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  wbRedraw();
}
addEventListener("resize", () => { clearTimeout(S.wbT); S.wbT = setTimeout(wbFit, 100); });

function wbDrawShape(g, s) {
  const W = g.canvas.width, H = g.canvas.height, p = s.p, a = p[0], b = p[p.length - 1];
  const x1 = a[0] * W, y1 = a[1] * H, x2 = b[0] * W, y2 = b[1] * H, lw = Math.max(1, s.w / 1000 * W);
  g.save(); g.strokeStyle = s.c; g.fillStyle = s.c; g.lineWidth = lw; g.lineCap = "round"; g.lineJoin = "round";
  if (s.k === "hl") {
    g.globalAlpha = 0.35; g.lineWidth = lw * 3.2; g.lineCap = "square";
    g.beginPath(); g.moveTo(p[0][0] * W, p[0][1] * H); for (let i = 1; i < p.length; i++) g.lineTo(p[i][0] * W, p[i][1] * H);
    if (p.length === 1) g.lineTo(p[0][0] * W + 0.1, p[0][1] * H);
    g.stroke();
  } else if (s.k === "ln" || s.k === "ar") {
    g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
    if (s.k === "ar") {
      const ang = Math.atan2(y2 - y1, x2 - x1), L = Math.max(12, lw * 3.5);
      g.beginPath(); g.moveTo(x2, y2); g.lineTo(x2 - L * Math.cos(ang - 0.45), y2 - L * Math.sin(ang - 0.45)); g.lineTo(x2 - L * Math.cos(ang + 0.45), y2 - L * Math.sin(ang + 0.45)); g.closePath(); g.fill();
    }
  } else if (s.k === "rc") {
    g.beginPath(); g.rect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)); s.f ? g.fill() : g.stroke();
  } else if (s.k === "el") {
    g.beginPath(); g.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.abs(x2 - x1) / 2 + 0.1, Math.abs(y2 - y1) / 2 + 0.1, 0, 0, Math.PI * 2); s.f ? g.fill() : g.stroke();
  } else if (s.k === "tx") {
    g.font = `700 ${Math.max(12, (s.w * 2.2 + 14) / 1000 * W * 1.6)}px system-ui, sans-serif`; g.textBaseline = "middle";
    g.fillText(s.t || "", x1, y1);
  }
  g.restore();
}
function wbDrawSeg(g, s, from) {
  if (s.k && s.k !== "pen") return wbDrawShape(g, s);
  const W = g.canvas.width, H = g.canvas.height, p = s.p;
  g.save();
  g.globalCompositeOperation = s.e ? "destination-out" : "source-over";
  g.strokeStyle = s.c; g.fillStyle = s.c; g.lineCap = "round"; g.lineJoin = "round";
  g.lineWidth = Math.max(1, s.w / 1000 * W * (s.e ? 3 : 1));
  if (p.length === 1 || from === 0 && p.length === 1) {
    g.beginPath(); g.arc(p[0][0] * W, p[0][1] * H, g.lineWidth / 2, 0, Math.PI * 2); g.fill();
  } else {
    g.beginPath();
    const i0 = Math.max(0, from - 1);
    g.moveTo(p[i0][0] * W, p[i0][1] * H);
    for (let i = i0 + 1; i < p.length; i++) g.lineTo(p[i][0] * W, p[i][1] * H);
    g.stroke();
  }
  g.restore();
}
function wbRedraw() {
  const cv = $("wbCv"), g = cv.getContext("2d");
  g.clearRect(0, 0, cv.width, cv.height);
  for (const s of S.wb.strokes) wbDrawSeg(g, s, 0);
}
function wbAdd(s) {
  if (S.wb.byId.has(s.id)) return null;
  S.wb.strokes.push(s); S.wb.byId.set(s.id, s);
  if (S.wb.strokes.length > 3000) { const old = S.wb.strokes.shift(); S.wb.byId.delete(old.id); }
  return s;
}
const r4 = v => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;

// disegno io
(() => {
  const cv = $("wbCv");
  const pt = e => { const r = cv.getBoundingClientRect(); return [r4((e.clientX - r.left) / r.width), r4((e.clientY - r.top) / r.height)]; };
  const newId = () => S.myId.slice(-6) + Math.random().toString(36).slice(2, 8);
  const shape = k => ["ln", "ar", "rc", "el"].includes(k);
  const redrawSoon = () => { if (!S.wb.raf) S.wb.raf = requestAnimationFrame(() => { S.wb.raf = 0; wbRedraw(); }); };
  cv.onpointerdown = e => {
    if (!S.inCall) return;
    const k = S.wb.eraser ? "pen" : S.wb.tool;
    if (k === "tx") { wbTextAt(pt(e)); return; }
    cv.setPointerCapture(e.pointerId);
    const s = { id: newId(), by: "me", c: S.wb.eraser ? "#000" : S.wb.color, w: S.wb.w, e: S.wb.eraser, k, f: S.wb.fill && (k === "rc" || k === "el"), p: [pt(e)] };
    if (shape(k)) { s.p.push(s.p[0]); wbAdd(s); S.wb.cur = s; redrawSoon(); return; }          // le forme le mando quando lasci
    wbAdd(s); S.wb.cur = s; S.wb.sent = 1;
    if (k === "hl") redrawSoon(); else wbDrawSeg(cv.getContext("2d"), s, 0);
    sendLive({ t: "wb", o: "b", id: s.id, c: s.c, w: s.w, e: s.e, k, p: s.p.slice() });
  };
  cv.onpointermove = e => {
    const s = S.wb.cur; if (!s) return;
    const q = pt(e);
    if (shape(s.k)) { s.p[1] = q; redrawSoon(); return; }
    const l = s.p[s.p.length - 1];
    if (Math.abs(q[0] - l[0]) + Math.abs(q[1] - l[1]) < 0.002) return;
    s.p.push(q);
    if (s.k === "hl") redrawSoon(); else wbDrawSeg(cv.getContext("2d"), s, s.p.length - 1);
    if (!S.wb.flushT) S.wb.flushT = setTimeout(wbFlush, 40);
  };
  cv.onpointerup = cv.onpointercancel = () => {
    const s = S.wb.cur; if (!s) return;
    if (shape(s.k)) sendLive({ t: "wb", o: "b", id: s.id, c: s.c, w: s.w, k: s.k, f: s.f, p: s.p.slice() });
    else wbFlush();
    S.wb.cur = null;
  };
  // testo: tocchi dove vuoi scrivere, scrivi, Invio
  function wbTextAt(q) {
    const t = $("wbText"); t.value = ""; t.style.display = "block";
    t.style.left = Math.min(q[0] * 100, 70) + "%"; t.style.top = q[1] * 100 + "%";
    setTimeout(() => t.focus(), 30);
    const done = ok => {
      t.onkeydown = t.onblur = null; t.style.display = "none";
      const txt = t.value.trim().slice(0, 80); if (!ok || !txt) return;
      const s = { id: newId(), by: "me", c: S.wb.color, w: S.wb.w, k: "tx", t: txt, p: [q] };
      wbAdd(s); wbRedraw();
      sendLive({ t: "wb", o: "b", id: s.id, c: s.c, w: s.w, k: "tx", tx: txt, p: s.p });
    };
    t.onkeydown = ev => { if (ev.key === "Enter") done(true); else if (ev.key === "Escape") done(false); };
    setTimeout(() => { t.onblur = () => done(true); }, 300);
  }
})();
function wbFlush() {
  clearTimeout(S.wb.flushT); S.wb.flushT = null;
  const s = S.wb.cur; if (!s || S.wb.sent >= s.p.length) return;
  sendLive({ t: "wb", o: "p", id: s.id, p: s.p.slice(S.wb.sent) });
  S.wb.sent = s.p.length;
}
$("wbUndo").onclick = () => {
  for (let i = S.wb.strokes.length - 1; i >= 0; i--) {
    const s = S.wb.strokes[i];
    if (s.by === "me") { S.wb.strokes.splice(i, 1); S.wb.byId.delete(s.id); sendLive({ t: "wb", o: "u", id: s.id }); wbRedraw(); return; }
  }
  toast("Non hai segni da annullare");
};
$("wbClear").onclick = () => {
  if (!S.wb.strokes.length) return;
  if (!confirmTwice("wbClear", "Tocca di nuovo 🗑️ per cancellare tutto (per tutti)")) return;
  wbClearAll(); sendLive({ t: "wb", o: "x" });
  toast("Lavagna cancellata");
};
function confirmTwice(key, msg) {
  S.ct ||= {};
  if (now() - (S.ct[key] || 0) < 2500) { S.ct[key] = 0; return true; }
  S.ct[key] = now(); toast(msg); return false;
}
function wbClearAll() { S.wb.strokes = []; S.wb.byId.clear(); wbRedraw(); }

// segni degli altri
function onWB(info, m) {
  if (!S.inCall) return;
  const pts = Array.isArray(m.p) ? m.p.filter(q => Array.isArray(q) && q.length === 2).slice(0, 2000).map(q => [r4(+q[0] || 0), r4(+q[1] || 0)]) : [];
  const g = $("wbCv").getContext("2d");
  if (m.o === "b" && typeof m.id === "string" && pts.length) {
    const k = WB_KINDS.includes(m.k) ? m.k : "pen";
    const s = wbAdd({ id: m.id.slice(0, 24), by: info.id, c: /^#[0-9a-f]{6}$/i.test(m.c) ? m.c : "#111111", w: Math.min(40, Math.max(1, +m.w || 7)), e: !!m.e, k, f: !!m.f, t: k === "tx" ? String(m.tx || "").slice(0, 80) : "", p: pts });
    if (s && S.wb.open) { if (k === "hl") wbRedraw(); else wbDrawSeg(g, s, 0); }
    wbTag(info, pts[pts.length - 1]);
  } else if (m.o === "p") {
    const s = S.wb.byId.get(m.id); if (!s || s.by !== info.id || !pts.length) return;
    const from = s.p.length; s.p.push(...pts);
    if (S.wb.open) { if (s.k === "hl") wbRedraw(); else wbDrawSeg(g, s, from); }
    wbTag(info, pts[pts.length - 1]);
  } else if (m.o === "u") {
    const s = S.wb.byId.get(m.id); if (!s || s.by !== info.id) return;
    S.wb.strokes.splice(S.wb.strokes.indexOf(s), 1); S.wb.byId.delete(s.id); if (S.wb.open) wbRedraw();
  } else if (m.o === "x") {
    wbClearAll(); if (S.wb.open) toast(`${info.name} ha cancellato la lavagna`);
  } else if (m.o === "bg") {
    wbSetBg(m.v);
  }
  if (!S.wb.open && (m.o === "b")) $("wbBadge").classList.remove("hidden");
}
// chi entra dopo: gli mando tutti i segni (a pacchetti)
function onWBAsk(info) {
  if (!S.wb.strokes.length) return;
  if (S.wb.bg !== "white") sendLive({ t: "wb", o: "bg", v: S.wb.bg }, info.id);
  const all = S.wb.strokes.map(s => ({ id: s.id, by: s.by === "me" ? S.myId : s.by, c: s.c, w: s.w, e: s.e, k: s.k, f: s.f, tx: s.t, p: s.p }));
  for (let i = 0; i < all.length; i += 40) sendLive({ t: "wbs", s: all.slice(i, i + 40) }, info.id);
}
function onWBState(info, m) {
  if (!Array.isArray(m.s)) return;
  let added = 0;
  for (const x of m.s.slice(0, 200)) {
    if (!x || typeof x.id !== "string" || !Array.isArray(x.p)) continue;
    const by = x.by === S.myId ? "me" : String(x.by || info.id);
    const k = WB_KINDS.includes(x.k) ? x.k : "pen";
    if (wbAdd({ id: x.id.slice(0, 24), by, c: /^#[0-9a-f]{6}$/i.test(x.c) ? x.c : "#111111", w: Math.min(40, Math.max(1, +x.w || 7)), e: !!x.e, k, f: !!x.f, t: k === "tx" ? String(x.tx || "").slice(0, 80) : "",
                p: x.p.filter(q => Array.isArray(q) && q.length === 2).slice(0, 4000).map(q => [r4(+q[0] || 0), r4(+q[1] || 0)]) })) added++;
  }
  if (added && S.wb.open) wbRedraw();
}
// etichetta col nome dove sta disegnando un amico
function wbTag(info, q) {
  if (!S.wb.open || !q) return;
  let t = S.wb.tags.get(info.id);
  if (!t) { t = document.createElement("div"); t.className = "wb-tag"; $("wbTags").appendChild(t); S.wb.tags.set(info.id, t); }
  t.textContent = info.name; t.style.background = info.look?.c1 || "#6c5ce7";
  t.style.left = q[0] * 100 + "%"; t.style.top = q[1] * 100 + "%"; t.style.opacity = 1;
  clearTimeout(t._h); t._h = setTimeout(() => { t.style.opacity = 0; }, 1500);
}

/* =====================================================================
   FOTO PROFILO INGRANDITA: clic (mouse) o tieni premuto (telefono)
   ===================================================================== */
(() => {
  let hold = null;
  const target = e => e.target.closest?.(".avatar.has-photo");
  document.addEventListener("pointerdown", e => {
    const av = target(e); if (!av) return;
    if (e.pointerType === "mouse") { if (e.button === 0) { e.preventDefault(); e.stopPropagation(); openPhoto(av); } return; }
    const x0 = e.clientX, y0 = e.clientY;
    hold = { av, x0, y0, t: setTimeout(() => { hold = null; navigator.vibrate?.(15); openPhoto(av); }, 380) };
  }, true);
  const cancel = e => { if (hold && (e.type !== "pointermove" || Math.hypot(e.clientX - hold.x0, e.clientY - hold.y0) > 10)) { clearTimeout(hold.t); hold = null; } };
  ["pointerup", "pointercancel", "pointermove"].forEach(ev => document.addEventListener(ev, cancel, true));
  document.addEventListener("contextmenu", e => { if (target(e)) e.preventDefault(); }, true);   // niente menu del telefono sulla foto
})();
function photoUrlOf(el) { const m = /url\("?([^")]+)"?\)/.exec(el.style.background || el.style.backgroundImage || ""); return m ? m[1] : ""; }
function openPhoto(av) {
  const url = photoUrlOf(av); if (!url) return;
  const pv = $("photoView"), img = $("pvImg"), r = av.getBoundingClientRect();
  img.src = url; $("pvName").textContent = av.dataset.name || "";
  const place = (x, y, w, h, rad) => Object.assign(img.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px", borderRadius: rad });
  img.style.transition = "none"; place(r.left, r.top, r.width, r.height, "50%");
  pv.classList.remove("hidden"); pv._from = av;
  img.offsetWidth;                                                  // parte dal cerchio…
  const size = Math.min(innerWidth * 0.86, innerHeight * 0.7, 520);
  img.style.transition = "";
  requestAnimationFrame(() => {
    pv.classList.add("open");
    place((innerWidth - size) / 2, (innerHeight - size) / 2 - 20, size, size, "28px");   // …e diventa grande
    $("pvName").style.top = ((innerHeight + size) / 2) + "px";
  });
}
function closePhoto() {
  const pv = $("photoView"); if (pv.classList.contains("hidden") || !pv.classList.contains("open")) return;
  const img = $("pvImg"), av = pv._from;
  pv.classList.remove("open");
  const r = av && document.contains(av) ? av.getBoundingClientRect() : null;
  if (r && r.width) Object.assign(img.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px", borderRadius: "50%" });
  else Object.assign(img.style, { opacity: 0, transform: "scale(.8)" });
  setTimeout(() => { pv.classList.add("hidden"); img.style.opacity = ""; img.style.transform = ""; }, 380);
}
$("pvX").onclick = closePhoto;
$("photoView").querySelector(".pv-back").onclick = closePhoto;
addEventListener("keydown", e => { if (e.key === "Escape") closePhoto(); });

/* =====================================================================
   SILENZIARE GLI ALTRI (max 2 volte al minuto a testa) e CHIUDERE LE TRASMISSIONI
   ===================================================================== */
const MUTE_LIMIT = 2, MUTE_WINDOW = 60000;
S.muteLog = []; S.mutedBy = new Map();
const mutesLeft = () => { S.muteLog = S.muteLog.filter(t => now() - t < MUTE_WINDOW); return MUTE_LIMIT - S.muteLog.length; };
function forceMute(id) {
  const p = S.peers.get(id); if (!p) return;
  if (!p.mic) { toast(`${p.name} ha già il microfono spento`); return; }
  if (mutesLeft() <= 0) { toast(`Puoi silenziare solo ${MUTE_LIMIT} volte al minuto: aspetta ${Math.ceil((MUTE_WINDOW - (now() - S.muteLog[0])) / 1000)} s`); return; }
  S.muteLog.push(now());
  sendLive({ t: "force", what: "mute" }, id);
  toast(`🔇 Hai silenziato ${p.name} (te ne restano ${mutesLeft()} questo minuto)`);
}
function forceUnshare(id) {
  const p = S.peers.get(id); if (!p) return;
  sendLive({ t: "force", what: "unshare" }, id);
  toast(`Hai chiuso la trasmissione di ${p.name}`);
}
function onForce(info, m) {
  if (!S.inCall || !info.inCall) return;
  if (m.what === "mute") {
    const log = (S.mutedBy.get(info.id) || []).filter(t => now() - t < MUTE_WINDOW);   // anche io controllo il limite
    if (log.length >= MUTE_LIMIT || !S.mic) return;
    log.push(now()); S.mutedBy.set(info.id, log);
    S.mic = false; S.local?.getAudioTracks().forEach(t => t.enabled = false);
    $("micBtn").classList.add("off"); announce(); renderGrid();
    toast(`🔇 ${info.name} ti ha silenziato il microfono (puoi riattivarlo)`);
  } else if (m.what === "unshare" && S.share) {
    stopShare(); toast(`✕ ${info.name} ha chiuso la tua trasmissione`);
  }
}
// pulsanti sui riquadri degli altri (sul telefono compaiono toccando il riquadro)
const FX_ICON = `<svg viewBox="0 0 24 24"><circle cx="12" cy="13" r="7.5"/><path d="M9.2 12h.01M14.8 12h.01"/><path d="M9.5 15.5c1.4 1.1 3.6 1.1 5 0"/><path d="M5.5 7.5 4 3.5l4 2M18.5 7.5 20 3.5l-4 2"/></svg>`;
const VOX_ICON = `<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21"/><path d="M2.5 9v4M21.5 9v4"/></svg>`;
function paintActs(t, x) {
  let box = t.querySelector(".acts");
  if (!box) { box = document.createElement("div"); box.className = "acts"; t.appendChild(box); }
  const key = x.me ? (x.share ? "" : `me|${FX.id}|${VOX.id}`) : x.share ? "s" : x.mic ? "pm" : "p";
  if (box.dataset.k === key) return;
  box.dataset.k = key; box.innerHTML = "";
  if (!key) return;
  if (x.me) {                                   // la mia telecamera: filtro faccia e cambia voce
    for (const [ico, tip, on, fn] of [[FX_ICON, "Filtro faccia", FX.id !== "none", openFxSheet], [VOX_ICON, "Cambia voce", VOX.id !== "none", openVoxSheet]]) {
      const b = document.createElement("button"); b.className = "ico" + (on ? " on" : ""); b.title = tip; b.innerHTML = ico;
      b.onclick = e => { e.stopPropagation(); fn(); }; box.appendChild(b);
    }
    return;
  }
  if (key === "p" || key === "pm") {                 // amico: ℹ️ informazioni (+ silenzia se ha il microfono acceso)
    const i = document.createElement("button"); i.className = "ico"; i.title = "Informazioni"; i.innerHTML = INFO_ICON;
    i.onclick = e => { e.stopPropagation(); openPeerInfo(x.id); }; box.appendChild(i);
    if (key === "p") return;
  }
  const b = document.createElement("button");
  if (key === "pm") { b.innerHTML = MIC_OFF + "<span>Silenzia</span>"; b.onclick = e => { e.stopPropagation(); forceMute(x.id); }; }
  else { b.innerHTML = "✕ <span>Chiudi trasmissione</span>"; b.onclick = e => { e.stopPropagation(); forceUnshare(x.id.replace(/#s$/, "")); }; }
  box.appendChild(b);
}
$("grid").addEventListener("click", e => {
  const t = e.target.closest(".tile"); if (!t || e.target.closest(".acts") || e.target.closest(".avatar.has-photo")) return;
  $("grid").querySelectorAll(".tile.show-acts").forEach(o => { if (o !== t) o.classList.remove("show-acts"); });
  t.classList.toggle("show-acts"); clearTimeout(t._sa); t._sa = setTimeout(() => t.classList.remove("show-acts"), 4000);
});

// ================= 🌈 SFONDO DELLA CHIAMATA: i colori delle telecamere, grandi e sfocati =================
// Invece del nero, dietro ogni riquadro c'è una copia ingrandita e sfocata di quello che mostra (tipo "luce ambiente").
const AMB = { on: localStorage.getItem("eco-ambient") !== "0" };
function ambPaintSeg() { $("ambSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === (AMB.on ? "1" : "0"))); }
$("ambSeg").querySelectorAll("button").forEach(b => b.onclick = () => { AMB.on = b.dataset.v === "1"; localStorage.setItem("eco-ambient", AMB.on ? "1" : "0"); ambPaintSeg(); ambTick(); });
ambPaintSeg();
// 📺 video grande (cinema e schermo condiviso) a sinistra o a destra
function bigSide() { return localStorage.getItem("eco-big-side") === "right" ? "right" : "left"; }
function bigPaint() { document.documentElement.classList.toggle("big-right", bigSide() === "right"); $("bigSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === bigSide())); }
$("bigSeg").querySelectorAll("button").forEach(b => b.onclick = () => {
  if (b.dataset.v === bigSide()) return;
  slideSwap(() => { localStorage.setItem("eco-big-side", b.dataset.v); bigPaint(); renderGrid(); try { cinFit(); } catch (e) {} });
});
// ↔️ prima mi segno dove sono le cose, cambio, e poi le faccio scivolare dal posto vecchio a quello nuovo (piano all'inizio e alla fine)
function slideSwap(change) {
  const grid = $("grid");
  const els = [...grid.querySelectorAll(":scope > .tile, :scope > #shareArea, #shareArea > .tile"), $("cinLeft"), $("cinSide")].filter(e => e && e.offsetParent);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || !els.length) { change(); return; }
  const before = new Map(els.map(e => [e, e.getBoundingClientRect()]));
  change();
  // durante lo scivolamento ridisegno lo sfondo a ogni fotogramma: la luce segue le persone e lo schermo mentre si spostano
  const t0 = performance.now(), follow = () => { try { ambTick(); } catch (e) {} if (performance.now() - t0 < 700) requestAnimationFrame(follow); };
  requestAnimationFrame(follow);
  for (const e of els) {
    if (e.parentElement?.id === "shareArea") continue;                          // si muove già insieme alla sua area
    const a = before.get(e), r = e.getBoundingClientRect(); if (!a || !r.width || !r.height) continue;
    const dx = a.left - r.left, dy = a.top - r.top, sx = a.width / r.width, sy = a.height / r.height;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) continue;
    e.animate([{ transformOrigin: "0 0", transform: `translate(${dx}px,${dy}px) scale(${sx},${sy})` }, { transformOrigin: "0 0", transform: "none" }],
      { duration: 560, easing: "cubic-bezier(.65,0,.35,1)" });
  }
}
bigPaint();
function ambLook(id) { const me = id === "me" || id === S.myId; return (me ? S.look : S.peers.get(String(id).replace(/#s$/, ""))?.look) || defaultLook("?"); }
// 🖥️ luce attorno allo schermo condiviso: i colori vengono dal video stesso (come una TV con le luci dietro)
function shareGlowTick() {
  const area = $("shareArea");
  if (!area || !AMB.on || !S.inCall || document.hidden || document.documentElement.classList.contains("mini") || area.style.display === "none") { area?.querySelectorAll(".share-glow").forEach(c => c.remove()); return; }   // "Nero" in Impostazioni: niente luce
  const tiles = [...area.querySelectorAll(".tile")], keep = new Set();
  for (const t of tiles) {
    const v = t.querySelector("video"), id = t.dataset.id; keep.add(id);
    let c = area.querySelector(`canvas.share-glow[data-for="${CSS.escape(id)}"]`);
    if (!c) { c = document.createElement("canvas"); c.className = "share-glow"; c.dataset.for = id; c.width = 48; c.height = 27; area.prepend(c); }
    c.style.left = t.offsetLeft + "px"; c.style.top = t.offsetTop + "px"; c.style.width = t.offsetWidth + "px"; c.style.height = t.offsetHeight + "px";
    // solo quando c'è davvero un fotogramma; se lo schermo è fermo tengo l'ultimo (niente spegni/accendi).
    // e mischio piano col precedente: se l'immagine cambia, la luce cambia morbida, senza scatti
    if (v?.videoWidth && v.readyState >= 2) {
      try { const g = c.getContext("2d"); g.globalAlpha = c.classList.contains("on") ? 0.35 : 1; g.drawImage(v, 0, 0, c.width, c.height); g.globalAlpha = 1; c.classList.add("on"); } catch (e) {}
    }
  }
  area.querySelectorAll(".share-glow").forEach(c => { if (!keep.has(c.dataset.for)) c.remove(); });
}
setInterval(shareGlowTick, 120);
function ambTick() {
  const call = $("call"), want = AMB.on && S.inCall && call.classList.contains("active") && !document.documentElement.classList.contains("mini") && !document.hidden;
  let cv = $("ambient");
  if (!want) { if (cv) cv.classList.remove("on"); return; }
  if (!cv) { cv = document.createElement("canvas"); cv.id = "ambient"; call.prepend(cv); }
  // misuro la tela VERA (è un po' più grande della chiamata per non vedere i bordi sfocati): così la luce è centrata sotto ogni riquadro
  let R = cv.getBoundingClientRect(); if (!R.width) R = call.getBoundingClientRect(); if (!R.width) return;
  const W = 160, H = Math.max(40, Math.round(160 * R.height / R.width));          // piccolissimo: tanto poi è sfocato
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const g = cv.getContext("2d", { willReadFrequently: true }), sx = W / R.width, sy = H / R.height;
  g.globalAlpha = 0.35; g.fillStyle = "#000"; g.fillRect(0, 0, W, H); g.globalAlpha = 1;   // sfuma piano verso il nuovo fotogramma
  // ogni riquadro "si prende" lo spazio attorno a sé fino a METÀ strada dal vicino (o fino al bordo dello schermo):
  // prima ognuno era disegnato più grande e quello dopo copriva quello prima, così il passaggio di colore era spostato a sinistra
  const T = [...$("grid").querySelectorAll(".tile")].map(t => ({ t, r: t.getBoundingClientRect() })).filter(o => o.r.width && o.t.offsetParent !== null)
    .map(o => ({ t: o.t, x0: (o.r.left - R.left) * sx, y0: (o.r.top - R.top) * sy, x1: (o.r.right - R.left) * sx, y1: (o.r.bottom - R.top) * sy }));
  for (const o of T) {
    let L = 0, Rr = W, U = 0, D = H;
    for (const q of T) {
      if (q === o) continue;
      const vOver = q.y0 < o.y1 && q.y1 > o.y0, hOver = q.x0 < o.x1 && q.x1 > o.x0;
      if (vOver && q.x1 <= o.x0) L = Math.max(L, (q.x1 + o.x0) / 2);
      if (vOver && q.x0 >= o.x1) Rr = Math.min(Rr, (q.x0 + o.x1) / 2);
      if (hOver && q.y1 <= o.y0) U = Math.max(U, (q.y1 + o.y0) / 2);
      if (vOver && q.x1 <= o.x0) o.nbL = true;
      if (vOver && q.x0 >= o.x1) o.nbR = true;
      if (hOver && q.y1 <= o.y0) o.nbU = true;
      if (hOver && q.y0 >= o.y1) o.nbD = true;
      if (hOver && q.y0 >= o.y1) D = Math.min(D, (q.y0 + o.y1) / 2);
    }
    U = Math.max(U, o.y0 - Math.max(6, (D - o.y1)) * 0.6);                         // sopra si ferma prima (prima arrivava fino in cima allo schermo)
    o.reg = [L, U, Rr, D];
  }
  for (const o of T) {
    const t = o.t, cx = (o.x0 + o.x1) / 2, cy = (o.y0 + o.y1) / 2, [L, U, Rr, D] = o.reg;
    const w = 2 * Math.max(cx - L, Rr - cx), h = 2 * Math.max(cy - U, D - cy);      // grande abbastanza da riempire la sua zona, centrato sul riquadro
    const x = cx - w / 2, y = cy - h / 2, v = t.querySelector("video");
    g.save(); g.beginPath(); g.rect(L, U, Rr - L, D - U); g.clip();
    // l'ultimo fotogramma buono di ogni riquadro: se per un attimo il video "non è pronto" (es. schermo condiviso fermo,
    // Windows smette di mandare fotogrammi) uso quello, invece di passare ai colori del profilo e poi tornare indietro
    const live = v && v.videoWidth && v.readyState >= 2 && getComputedStyle(v).display !== "none";
    let snap = AMB.snap?.get(t.dataset.id);
    if (live && !t.classList.contains("cam-off")) {
      if (!snap) { snap = document.createElement("canvas"); snap.width = 64; snap.height = 36; (AMB.snap ||= new Map()).set(t.dataset.id, snap); }
      try { snap.getContext("2d").drawImage(v, 0, 0, 64, 36); snap.ok = true; } catch (e) {}
    }
    const useSnap = !live && snap?.ok && (t.classList.contains("sharing") || !t.classList.contains("cam-off"));
    if ((live || useSnap) && !t.classList.contains("cam-off")) {
      g.save(); if (t.classList.contains("mirror")) { g.translate(cx * 2, 0); g.scale(-1, 1); }
      try { g.drawImage(live ? v : snap, x, y, w, h); } catch (e) {}
      g.restore();
    } else if (t.classList.contains("sharing")) {
      // schermo condiviso che non ha ancora mandato un'immagine: scuro, MAI i colori del profilo (prima si vedeva arancione da tutte e due le parti)
      g.fillStyle = "#16171c"; g.fillRect(x, y, w, h);
    } else {
      // telecamera spenta: i colori del suo sfondo, del cerchio e (se c'è) del PNGTuber
      const Lk = ambLook(t.dataset.id), gr = g.createLinearGradient(x, y, x + w, y + h);
      gr.addColorStop(0, Lk.b1 || "#2d313a"); gr.addColorStop(1, Lk.bType === "solid" ? Lk.b1 || "#2d313a" : Lk.b2 || Lk.b1 || "#2d313a");
      g.fillStyle = gr; g.fillRect(x, y, w, h);
      const g2 = g.createLinearGradient(x, y, x + w, y + h); g2.addColorStop(0, Lk.c1 || "#6c5ce7"); g2.addColorStop(1, Lk.cType === "grad" ? Lk.c2 || Lk.c1 : Lk.c1 || "#6c5ce7");
      g.globalAlpha = 0.5; g.fillStyle = g2; g.fillRect(x, y, w, h); g.globalAlpha = 1;      // un po' del colore del suo cerchio: più vivace
      const png = [...t.querySelectorAll(".who.pngt img.png")].find(i => i.complete && i.naturalWidth && getComputedStyle(i).display !== "none");
      const tw = o.x1 - o.x0, th = o.y1 - o.y0;
      if (png) { const s = Math.min(tw / png.naturalWidth, th / png.naturalHeight) * 0.9; try { g.drawImage(png, cx - png.naturalWidth * s / 2, cy - png.naturalHeight * s / 2, png.naturalWidth * s, png.naturalHeight * s); } catch (e) {} }
      else { g.fillStyle = Lk.c1 || "#6c5ce7"; g.beginPath(); g.arc(cx, cy, Math.min(tw, th) * 0.36, 0, 7); g.fill(); }
    }
    g.restore();
  }
  ambEven(g, T, W, H);
  cv.classList.add("on");
}
// ⚖️ stessa luminosità e stessa "forza" di colore per tutti: se uno ha colori più forti, la sua luce "entrava" nella metà
// dell'altro e il passaggio di colore sembrava spostato (non al centro tra i riquadri). Così si vede proprio sulla fessura.
function ambEven(g, T, W, H) {
  if (T.length < 2) return;
  let img; try { img = g.getImageData(0, 0, W, H); } catch (e) { return; }
  const d = img.data, st = [];
  // per ognuno: quanto è luminoso e quanto è "forte" il suo colore (quanto si allontana dal grigio)
  // conto SOLO la striscia vicino a chi gli sta accanto: è lì che i due colori si mescolano.
  // (prima contavo tutto il riquadro, cerchio compreso: cambiando la forma della finestra cambiava il bilanciamento e il passaggio si spostava)
  const sw = Math.max(3, Math.round(W * 0.035));
  for (const o of T) {
    const [L, U, R, D] = o.reg.map(Math.round), x0 = Math.max(0, L), x1 = Math.min(W, R), y0 = Math.max(0, U), y1 = Math.min(H, D);
    const near = (x, y) => (o.nbL && x < x0 + sw) || (o.nbR && x >= x1 - sw) || (o.nbU && y < y0 + sw) || (o.nbD && y >= y1 - sw);
    let sl = 0, sc = 0, n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      if (!near(x, y)) continue;
      const i = (y * W + x) * 4, r = d[i], gg = d[i + 1], b = d[i + 2], l = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
      sl += l; sc += Math.hypot(r - l, gg - l, b - l); n++;
    }
    st.push(n ? { l: sl / n, c: sc / n } : { l: 0, c: 0 });
  }
  const ok = st.filter(v => v.l > 4); if (ok.length < 2) return;
  const mL = ok.reduce((a, v) => a + v.l, 0) / ok.length, mC = ok.reduce((a, v) => a + v.c, 0) / ok.length;
  T.forEach((o, k) => {
    const v = st[k]; if (v.l <= 4) return;
    const fl = Math.max(0.45, Math.min(2.2, mL / v.l)), fc = v.c > 2 ? Math.max(0.45, Math.min(2.2, mC / v.c)) : 1;
    if (Math.abs(fl - 1) < 0.04 && Math.abs(fc - 1) < 0.04) return;
    const [L, U, R, D] = o.reg.map(Math.round);
    for (let y = Math.max(0, U); y < Math.min(H, D); y++) for (let x = Math.max(0, L); x < Math.min(W, R); x++) {
      const i = (y * W + x) * 4, l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      for (let c = 0; c < 3; c++) d[i + c] = Math.max(0, Math.min(255, (l + (d[i + c] - l) * fc) * fl));
    }
  });
  g.putImageData(img, 0, 0);
}
setInterval(ambTick, 90);

// ================= ℹ️ INFORMAZIONI DI UN AMICO (dalla sua telecamera in chiamata) =================
// le mie medaglie e i miei numeri, da mandare agli altri (solo quello che serve per mostrarli)
function mdShare() {
  return { got: MD_ALL.filter(i => MD.got[i.id]).map(i => i.id), total: Math.round(MD.total || 0), best: Math.round(Math.max(MD.best || 0, mdCur || 0)), maxP: MD.maxP || 1, calls: MD.calls || 0 };
}
function cleanMd(d) {
  if (!d || typeof d !== "object") return null;
  const n = v => Math.max(0, Math.min(1e9, Math.round(+v || 0)));
  return { got: (Array.isArray(d.got) ? d.got : []).filter(id => MD_ALL.some(i => i.id === id)).slice(0, 60), total: n(d.total), best: n(d.best), maxP: Math.min(99, n(d.maxP) || 1), calls: n(d.calls) };
}
const INFO_ICON = `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><path d="M12 7.5h.01"/></svg>`;
function openPeerInfo(id) {
  const p = S.peers.get(id); if (!p) return;
  const md = p.md, got = new Set(md?.got || []);
  const st = (lbl, v) => `<div class="md-stat"><span>${lbl}</span><b>${v}</b></div>`;
  $("piCard").innerHTML = `<button class="pi-x" id="piX" title="Chiudi">✕</button>
    <div class="pi-head">${miniAvatar(p.look || defaultLook(p.name), p.name, "width:64px;height:64px;font-size:24px")}<div><h2></h2><small>${p.dev === "telefono" ? "📱 Telefono" : p.dev === "PC" ? "💻 PC" : ""}${p.ver ? " · Eco " + esc(p.ver) : ""}</small></div></div>
    ${md ? `<div class="pi-stats">${st("🏅 Medaglie", `${got.size}/${MD_ALL.length}`)}${st("⏱️ Chiamata più lunga", fmtDur(md.best))}${st("📅 Tempo totale", fmtDur(md.total))}${st("👥 Record persone", md.maxP > 1 ? md.maxP : "—")}</div>
      ${MEDALS.map(g => `<div class="pi-g"><h3>${g.title}</h3><div class="pi-meds">${g.items.map(i0 => { const it = { ...i0, g: g.g }, ok = got.has(it.id); return `<div class="pi-med${ok ? " got" : ""}" title="${esc(it.n + " — " + it.d)}">${medalHTML(it, !ok)}<span>${esc(it.n)}</span></div>`; }).join("")}</div></div>`).join("")}`
      : `<div class="cz-hint">${esc(p.name)} ha una versione vecchia di Eco: le sue medaglie si vedranno quando si aggiorna.</div>`}`;
  $("piCard").querySelector("h2").textContent = p.name;
  $("piX").onclick = closePeerInfo;
  $("pinfo").classList.add("open");
}
function closePeerInfo() { $("pinfo").classList.remove("open"); }
$("pinfo").addEventListener("click", e => { if (e.target === $("pinfo")) closePeerInfo(); });

/* =====================================================================
   CHI PARLA: riquadrino trascinabile (con la lavagna aperta e nella mini-finestra)
   Mostra una sola persona: quella che parla (resta l'ultima finché non parla un altro).
   ===================================================================== */
S.spkId = null; S.spkSince = 0;
function loudest() {
  let best = null, lv = 0.035;
  for (const [id, m] of S.meters) {
    if (id === "me") continue;
    const p = S.peers.get(id); if (!p?.mic || !p.inCall) continue;
    if (m.level > lv) { lv = m.level; best = id; }
  }
  return best;
}
function spkUpdate(force) {
  const box = $("spk"), want = S.inCall && (S.wb.open || S.mini);
  box.classList.toggle("on", !!want && !S.mini);
  if (!want) return;
  const others = [...S.peers.values()].filter(p => p.inCall && p.name !== "…");
  const l = loudest();
  if (l && l !== S.spkId && (force || now() - S.spkSince > 1200)) { S.spkId = l; S.spkSince = now(); }
  if (!S.spkId || !S.peers.get(S.spkId)?.inCall) S.spkId = others[0]?.id || null;
  const p = S.spkId && S.peers.get(S.spkId);
  const st = p ? streamOf(p).st : S.local;
  const v = box.querySelector("video");
  if (v.srcObject !== st) { v.srcObject = st || null; v.play?.().catch(() => {}); }
  const look = p ? p.look || defaultLook(p.name) : S.look, name = p ? p.name : S.name + " (tu)";
  paintAvatar(box.querySelector(".avatar"), look, p ? p.name : S.name);
  box.querySelector(".sn").textContent = name;
  const vt = st?.getVideoTracks()[0];
  box.classList.toggle("cam", !!(p ? p.cam : S.cam) && !!vt && !vt.muted && (!p || v.videoWidth > 0));
  box.classList.toggle("talk", !!p && l === p.id);
}
setInterval(() => { if (S.inCall && (S.wb.open || S.mini)) spkUpdate(); }, 300);
// si trascina con il dito o con il mouse (e resta dentro lo schermo)
(() => {
  const box = $("spk"); let d = null;
  box.addEventListener("pointerdown", e => {
    if (e.target.closest(".avatar.has-photo") && e.pointerType === "mouse") return;
    const r = box.getBoundingClientRect(), pr = $("call").getBoundingClientRect();
    d = { dx: e.clientX - r.left, dy: e.clientY - r.top, pr }; box.setPointerCapture(e.pointerId); box.style.cursor = "grabbing";
  });
  box.addEventListener("pointermove", e => {
    if (!d) return;
    const w = box.offsetWidth, h = box.offsetHeight;
    const x = Math.max(8, Math.min(d.pr.width - w - 8, e.clientX - d.pr.left - d.dx));
    const y = Math.max(8, Math.min(d.pr.height - h - 8, e.clientY - d.pr.top - d.dy));
    Object.assign(box.style, { left: x + "px", top: y + "px", right: "auto", bottom: "auto" });
  });
  const end = () => { d = null; box.style.cursor = ""; };
  box.addEventListener("pointerup", end); box.addEventListener("pointercancel", end);
})();

/* =====================================================================
   MINI-FINESTRA: se esci dall'app durante la chiamata, Eco diventa piccola
   (PC: finestrella sempre davanti con ⤢ per tornare grande · telefono: Picture-in-Picture)
   ===================================================================== */
window.ecoMini = (on, kind) => {
  S.mini = !!on && S.inCall;
  const h = document.documentElement;
  h.classList.toggle("mini", S.mini); h.classList.toggle("pip", S.mini && kind === "pip");
  S.miniKind = S.mini ? kind || "pc" : "";
  try { cinCompactSync(); } catch (e) {}
  if (S.mini && kind === "pip") S.hadPip = true;
  if (!S.mini) setTimeout(fixZoomAfterPip, 300), setTimeout(fixZoomAfterPip, 1200);
  if (S.mini) { closeMore(); closeSettings(); if (!$("call").classList.contains("active")) show("call"); }
  else {
    S.wantBig = false; syncTitleBar();
    // tornando grande: zoom al 100% e ricalcolo dello schermo (sul telefono dopo la finestrella restava ingrandito)
    const vp = document.querySelector('meta[name="viewport"]');
    if (vp) { const c = vp.content; vp.content = c + ", width=device-width"; setTimeout(() => { vp.content = c; }, 50); }
    scrollTo(0, 0);
    // uscendo dalla finestrella lo schermo torna grande "a rate": ridispongo cinema e pulsanti più volte,
    // se no restavano sistemati per la misura piccola (pulsanti spostati come se il cinema non ci fosse)
    for (const t of [80, 300, 700, 1300, 2200]) setTimeout(() => { if (S.mini) return; try { cinCompactSync(); if (typeof CIN !== "undefined" && CIN.panel) cinFit(); renderGrid(); } catch (e) {} }, t);
  }
  renderGrid(); spkUpdate();
};
$("miniBig").onclick = e => { e.stopPropagation(); S.wantBig = true; syncTitleBar(); };   // Electron mi rimette grande
setInterval(() => { if (S.mini && S.callStart) { const t = Math.max(0, Math.floor((Date.now() - S.roomStart) / 1000)); $("miniT").textContent = `${APP_NAME} · ${String(t / 60 | 0).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`; } }, 1000);
nativeScreen()?.addListener?.("pip", e => ecoMini(!!e?.on, "pip"));
// se Android non avvisa che la finestrella è tornata grande, me ne accorgo dalla misura
addEventListener("resize", () => { if (S.mini && S.miniKind === "pip" && (innerHeight >= 560 || innerWidth >= 560)) ecoMini(false); pipGuess(); fixZoomAfterPip(); clearTimeout(S.cinRsT); S.cinRsT = setTimeout(() => { if (!S.mini && typeof CIN !== "undefined" && CIN.panel) { try { cinCompactSync(); cinFit(); } catch (e) {} } }, 150); });
// rete di sicurezza: se il telefono è entrato nella finestrella ma l'avviso non è arrivato, me ne accorgo dalla grandezza
function pipGuess() {
  if (!IS_MOBILE || window.ecoPC || !S.inCall || S.mini || document.hidden) return;
  if (innerWidth > 0 && innerWidth < 420 && innerHeight < 480) ecoMini(true, "pip");
}
setInterval(pipGuess, 800);
// Rete di sicurezza: ricordo quanto è larga l'app (in verticale e in orizzontale). Se dopo la finestrella
// Android me la restituisce "ingrandita" (più stretta di prima), la rimpicciolisco io alla misura giusta.
S.vw0 = {};
function fixZoomAfterPip() {
  if (!IS_MOBILE || S.mini) return;
  const h = document.documentElement, o = screen.orientation?.type?.startsWith("landscape") || innerWidth > innerHeight ? "l" : "p";
  const w = innerWidth;                                                   // (lo zoom che metto io non cambia questa misura)
  if (!S.hadPip) { if (!S.vw0[o] || w > S.vw0[o]) S.vw0[o] = w; return; }
  const ref = S.vw0[o];
  if (ref && w < ref * 0.88) { h.style.zoom = (w / ref).toFixed(4); log(`dopo la finestrella l'app era ingrandita: la riporto alla misura giusta (${Math.round(w)} → ${Math.round(ref)})`); }
  else { h.style.zoom = ""; if (!S.vw0[o] || w > S.vw0[o]) S.vw0[o] = w; }
}
setTimeout(fixZoomAfterPip, 500);
nativeScreen()?.addListener?.("hangup", () => { if (S.inCall) { leaveCall(); toast("Sei uscito dalla chiamata"); } });   // dalla notifica

/* =====================================================================
   PNGTUBER: due immagini, "Ferma" e "Parla"
   ===================================================================== */
// prepara l'immagine: tiene la trasparenza; GIF piccole restano animate così come sono
function readPng(file) {
  return new Promise((ok, ko) => {
    const fr = new FileReader();
    fr.onerror = () => ko(new Error("lettura"));
    fr.onload = () => {
      const raw = String(fr.result);
      if (file.type === "image/gif" && raw.length < 190000) return ok(raw);     // GIF animata: la lascio com'è
      const img = new Image();
      img.onerror = () => ko(new Error("immagine"));
      img.onload = () => {
        for (const side of [384, 288, 200]) {
          const k = Math.min(1, side / Math.max(img.width, img.height));
          const cv = document.createElement("canvas"); cv.width = Math.max(1, Math.round(img.width * k)); cv.height = Math.max(1, Math.round(img.height * k));
          cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
          for (const [type, q] of [["image/png"], ["image/webp", 0.88], ["image/webp", 0.7]]) {
            const d = cv.toDataURL(type, q);
            if (d.startsWith("data:" + type) && d.length < 190000) return ok(d);
          }
        }
        ko(new Error("troppo grande"));
      };
      img.src = raw;
    };
    fr.readAsDataURL(file);
  });
}
async function setPng(which, file) {
  try {
    const d = await readPng(file), h = (await sha(d)).slice(0, 12);
    S.photos.set(h, d);
    localStorage.setItem(which === "i" ? "eco-png-i" : "eco-png-t", d);
    setLook(which === "i" ? { pi: h, pt: true } : { pk: h, pt: true });
    paintPngSlots(); toast(which === "i" ? "Immagine \"Ferma\" impostata" : "Immagine \"Parla\" impostata");
  } catch (e) { toast("Questa immagine è troppo grande o non si apre: provane un'altra"); }
}
$("ptIdleF").onchange = e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setPng("i", f); };
$("ptTalkF").onchange = e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setPng("t", f); };
$("ptPaSeg").querySelectorAll("button").forEach(b => b.onclick = () => { setLook({ pa: b.dataset.v }); paintPngSlots(); });
$("ptPzSeg").querySelectorAll("button").forEach(b => b.onclick = () => { setLook({ pz: b.dataset.v }); paintPngSlots(); });
$("ptPf").onchange = () => { setLook({ pf: $("ptPf").checked }); paintPngSlots(); };
$("ptOn").onchange = () => {
  if ($("ptOn").checked && !S.look.pi) { $("ptOn").checked = false; toast("Prima scegli l'immagine \"Ferma\""); return; }
  setLook({ pt: $("ptOn").checked });
};
function paintPngSlots() {
  $("ptOn").checked = !!S.look.pt;
  $("ptPaSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === (S.look.pa || "bounce")));
  $("ptPzSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === (S.look.pz || "none")));
  $("ptPf").checked = !!S.look.pf; $("ptPfWrap").style.display = S.look.pz === "sleep" ? "" : "none";
  $("ptAnim").classList.toggle("off", !(S.look.pt && S.look.pi));            // senza PNGTuber gli effetti non servono
  for (const [id, h, emo] of [["ptIdle", S.look.pi, "😐"], ["ptTalk", S.look.pk, "🗣️"]]) {
    const d = h && S.photos.get(h), box = $(id);
    box.innerHTML = "";
    if (d) { const im = document.createElement("img"); im.src = d; im.alt = ""; box.appendChild(im); }
    else { const sp = document.createElement("span"); sp.textContent = emo; box.appendChild(sp); }
  }
}
// le mie immagini PNGTuber: sempre pronte per chi me le chiede
(() => { try { const L = JSON.parse(localStorage.getItem("eco-look") || "{}");
  for (const [k, h] of [["eco-png-i", L.pi], ["eco-png-t", L.pk]]) { const d = localStorage.getItem(k); if (h && okPhoto(d)) S.photos.set(h, d); } } catch (e) {} })();

// ================= MEDAGLIE =================
// il tempo conta solo quando in chiamata c'è almeno un'altra persona
const MEDALS = [
  { g: "people", title: "👥 Compagnia", hint: "Quante persone insieme nella stessa chiamata (tu compreso).", items: [
    { id: "p2", v: 2, tier: "bronze", n: "In due", d: "Una chiamata con un amico" },
    { id: "p4", v: 4, tier: "silver", n: "Quartetto", d: "4 persone in chiamata insieme" },
    { id: "p5", v: 5, tier: "gold", n: "Banda", d: "5 persone in chiamata insieme" },
    { id: "p7", v: 7, tier: "plat", n: "Festa grande", d: "7 persone in chiamata insieme" }] },
  { g: "single", title: "⏱️ Maratona", hint: "Quanto dura una singola chiamata.", items: [
    { id: "s5", v: 300, tier: "bronze", n: "Due chiacchiere", d: "Una chiamata di 5 minuti" },
    { id: "s15", v: 900, tier: "bronze", n: "Quarto d'ora", d: "Una chiamata di 15 minuti" },
    { id: "s30", v: 1800, tier: "silver", n: "Mezz'ora", d: "Una chiamata di 30 minuti" },
    { id: "s60", v: 3600, tier: "silver", n: "Un'ora piena", d: "Una chiamata di 1 ora" },
    { id: "s120", v: 7200, tier: "gold", n: "Inarrestabili", d: "Una chiamata di 2 ore" },
    { id: "s180", v: 10800, tier: "plat", n: "Leggende", d: "Una chiamata di 3 ore" }] },
  { g: "total", title: "📅 Veterano", hint: "Tempo totale passato in chiamata, sommando tutte le chiamate.", items: [
    { id: "t1", v: 3600, tier: "bronze", n: "Primo passo", d: "1 ora in chiamata in totale" },
    { id: "t5", v: 18000, tier: "silver", n: "Abituale", d: "5 ore in chiamata in totale" },
    { id: "t10", v: 36000, tier: "gold", n: "Veterano", d: "10 ore in chiamata in totale" },
    { id: "t24", v: 86400, tier: "plat", n: "Un giorno intero", d: "24 ore in chiamata in totale" }] },
];
const MD_ALL = MEDALS.flatMap(g => g.items.map(i => ({ ...i, g: g.g })));
const mdLoad = () => { try { return JSON.parse(localStorage.getItem("eco-medals")) || {}; } catch { return {}; } };
const MD = Object.assign({ got: {}, total: 0, best: 0, maxP: 1, calls: 0 }, mdLoad());
let mdCur = 0, mdLast = 0, mdWas = false, mdQueue = [];
function mdSave() { try { localStorage.setItem("eco-medals", JSON.stringify(MD)); } catch {} }
function fmtDur(s) {
  s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
  return h ? `${h} h ${m ? m + " min" : ""}`.trim() : m ? `${m} min` : `${s} s`;
}
const mdBadge = it => it.g === "people" ? `${it.v}<small>👥</small>` : it.v >= 3600 ? `${it.v / 3600}<small>${it.v === 3600 ? "ORA" : "ORE"}</small>` : `${it.v / 60}<small>MIN</small>`;
function medalHTML(it, locked) { return `<div class="medal ${it.tier}${locked ? " locked" : ""}"><div class="rb"></div><div class="dk"><div>${mdBadge(it)}</div></div></div>`; }
function mdValue(it) {
  const o = MD.own?.[it.id]; if (o) return o.v;                     // medaglia azzerata: conta solo da quando l'hai azzerata
  return it.g === "people" ? MD.maxP : it.g === "single" ? Math.max(MD.best, mdCur) : MD.total;
}
function mdCheck() {
  for (const it of MD_ALL) if (!MD.got[it.id] && mdValue(it) >= it.v) { MD.got[it.id] = Date.now(); if (MD.own) delete MD.own[it.id]; mdQueue.push(it); }
  mdSave(); mdPaintCount();
  if (mdQueue.length && !S.mdNoteOn) mdPopNext();
}
// ogni 2 secondi, mentre sei in chiamata
function mdTick() {
  const t = Date.now();
  if (!S.inCall) { if (mdWas) { mdWas = false; mdCur = 0; } mdLast = 0; return; }
  if (!mdWas) { mdWas = true; mdCur = 0; MD.calls++; }
  const others = [...S.peers.values()].filter(p => p.inCall && p.name !== "…").length;
  if (others > 0) {
    const dt = mdLast ? Math.min(10, (t - mdLast) / 1000) : 0; // niente salti se il telefono dormiva
    mdCur += dt; MD.total += dt; MD.best = Math.max(MD.best, mdCur);
    MD.maxP = Math.max(MD.maxP, others + 1);
    for (const [id, o] of Object.entries(MD.own || {})) {             // medaglie azzerate
      const g = MD_ALL.find(i => i.id === id)?.g;
      if (g === "people") o.v = Math.max(o.v, others + 1);
      else if (g === "single") o.v = Math.max(o.v, mdCur - (o.call === MD.calls ? o.off : 0));
      else if (g === "total") o.v += dt;
    }
    mdLast = t;
  } else mdLast = 0;
  mdCheck();
}
setInterval(mdTick, 2000);

// ================= 🎁 ECO WRAPPED (BETA): la tua settimana su Eco =================
// Conto solo NUMERI (minuti, quante chiamate, quale suono...), in tutte le stanze anche private:
// niente nomi delle stanze, niente password, niente messaggi. Agli amici mando solo minuti e numero di chiamate.
const WR_DAYS = ["Lunedì", "Martedì", "Mercoledì", "Giovedì", "Venerdì", "Sabato", "Domenica"];
function wrWeekId(d = new Date()) {
  const m = new Date(d.getFullYear(), d.getMonth(), d.getDate() - (d.getDay() + 6) % 7);
  return `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, "0")}-${String(m.getDate()).padStart(2, "0")}`;
}
const wrBlank = w => ({ w, calls: 0, secs: 0, best: 0, bestDay: 0, maxP: 1, days: [0, 0, 0, 0, 0, 0, 0], late: -1, fr: {}, snd: {}, msg: 0, mom: 0, games: 0 });
const wrLoad = k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
let WK = wrLoad("eco-wk") || wrBlank(wrWeekId());
const WR_FR = wrLoad("eco-wk-fr") || {};                                 // gli ultimi numeri ricevuti dagli amici
let wrCur = 0, wrLast = 0, wrWas = false, wrCounted = false, wrSaveT = 0;
function wrRoll() {                                                      // è iniziata una settimana nuova? archivio la vecchia
  const id = wrWeekId(); if (WK.w === id) return;
  try { localStorage.setItem("eco-wk-prev", JSON.stringify(WK)); } catch {}
  WK = wrBlank(id); wrSave(true);
}
function wrSave(now) {
  clearTimeout(wrSaveT);
  const go = () => { try { localStorage.setItem("eco-wk", JSON.stringify(WK)); localStorage.setItem("eco-wk-fr", JSON.stringify(WR_FR)); } catch {} };
  now ? go() : wrSaveT = setTimeout(go, 3000);
}
function wrTick() {
  wrRoll();
  const t = Date.now();
  if (!S.inCall) { wrWas = false; wrCur = 0; wrLast = 0; return; }
  if (!wrWas) { wrWas = true; wrCur = 0; wrCounted = false; }
  const others = [...S.peers.values()].filter(p => p.inCall && p.name !== "…");
  if (!others.length) { wrLast = 0; return; }
  if (!wrCounted) { wrCounted = true; WK.calls++; }                      // conta come chiamata solo se c'era almeno un amico
  const dt = wrLast ? Math.min(10, (t - wrLast) / 1000) : 0; wrLast = t;
  const d = new Date(), day = (d.getDay() + 6) % 7;
  wrCur += dt; WK.secs += dt; WK.days[day] += dt;
  if (wrCur > WK.best) { WK.best = wrCur; WK.bestDay = day; }
  WK.maxP = Math.max(WK.maxP, others.length + 1);
  const h = d.getHours(), late = (h < 6 ? h + 24 : h) * 60 + d.getMinutes();   // dopo mezzanotte conta come "più tardi"
  if (h >= 21 || h < 6) WK.late = Math.max(WK.late, late);
  for (const p of others) { const k = p.uid || p.name; const f = WK.fr[k] ||= { n: p.name, s: 0 }; f.n = p.name; f.s += dt; f.look = p.look || null; }
  wrSave();
}
setInterval(wrTick, 2000);
function wrCount(k, sub) { try { wrRoll(); if (sub) WK[k][sub] = (WK[k][sub] || 0) + 1; else WK[k]++; wrSave(); } catch (e) {} }
function wrShare() {
  try {
    const P = wrLoad("eco-wk-prev");                                     // anche la settimana scorsa: serve al podio del lunedì
    return { w: WK.w, s: Math.round(WK.secs), c: WK.calls, p: P?.w ? { w: P.w, s: Math.round(P.secs), c: P.calls } : null };
  } catch (e) { return null; }
}
function wrGot(info, d) {                                                // numeri di un amico (dal suo stato)
  const k = d.uid || info.name; if (!k || !d.wk || typeof d.wk !== "object") return;
  const n = v => Math.max(0, Math.min(1e7, Math.round(+v || 0)));
  if (!/^\d{4}-\d\d-\d\d$/.test(String(d.wk.w))) return;
  const old = WR_FR[k], okw = w => /^\d{4}-\d\d-\d\d$/.test(String(w));
  let prev = d.wk.p && okw(d.wk.p.w) ? { w: d.wk.p.w, s: n(d.wk.p.s), c: n(d.wk.p.c) } : old?.prev || null;
  if (!prev && old && old.w < d.wk.w) prev = { w: old.w, s: old.s, c: old.c };          // è cambiata settimana: tengo quella vecchia
  WR_FR[k] = { n: String(d.name || info.name || "?").slice(0, 40), look: d.look || null, w: d.wk.w, s: n(d.wk.s), c: n(d.wk.c), prev, t: Date.now() };
  // stessa persona salvata con un'altra chiave (Eco vecchia senza codice, telefono reinstallato…): tolgo i doppioni
  const nm = WR_FR[k].n.trim().toLowerCase();
  for (const o of Object.keys(WR_FR)) if (o !== k && String(WR_FR[o].n || "").trim().toLowerCase() === nm) delete WR_FR[o];
  const ks = Object.keys(WR_FR); if (ks.length > 60) delete WR_FR[ks.sort((a, b) => WR_FR[a].t - WR_FR[b].t)[0]];
  wrSave();
}

// ---------- le "storie" ----------
const WR = { i: 0, slides: [], timer: 0, t0: 0, left: 0, paused: false };
const wrFmtTime = m => { m %= 1440; return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
function wrRange(w) {
  const [y, mo, d] = w.split("-").map(Number), a = new Date(y, mo - 1, d), b = new Date(y, mo - 1, d + 6);
  const M = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];
  return a.getMonth() === b.getMonth() ? `${a.getDate()} – ${b.getDate()} ${M[b.getMonth()]}` : `${a.getDate()} ${M[a.getMonth()]} – ${b.getDate()} ${M[b.getMonth()]}`;
}
function wrPodium(W = WK) {
  const me = { n: S.name || localStorage.getItem("eco-name") || "Tu", look: S.look || loadLook(localStorage.getItem("eco-name") || ""), s: W.secs, me: 1 };
  const fr = Object.values(WR_FR).sort((a, b) => b.t - a.t)        // i più recenti per primi: in caso di doppioni vincono loro
    .map(f => f.w === W.w ? { n: f.n, look: f.look, s: f.s } : f.prev?.w === W.w ? { n: f.n, look: f.look, s: f.prev.s } : null).filter(f => f && f.s > 0);
  // una persona = un posto sul podio (anche se per sbaglio è salvata due volte), e io non compaio come "amico"
  const seen = new Set([String(me.n).trim().toLowerCase()]), uniq = [];
  for (const f of fr) { const key = String(f.n).trim().toLowerCase(); if (seen.has(key)) continue; seen.add(key); uniq.push(f); }
  return [me, ...uniq].sort((a, b) => b.s - a.s).slice(0, 3);
}
function wrBuild(PW) {
  wrRoll(); wrTick();
  const W = PW || WK, s = [];
  s.push({ k: "intro", h: `<div class="wr-kick">${PW ? "La tua settimana su Eco" : "Questa settimana (finora)"}</div><div class="wr-logo">Eco<br>Wrapped</div><div class="wr-sub">${wrRange(W.w)}</div><div class="wr-tap">tocca per iniziare ›</div>` });
  s.push(W.calls
    ? { k: "calls", h: `<div class="wr-q">Quante chiamate hai fatto?</div><div class="wr-big" data-n="${W.calls}">0</div><div class="wr-sub">${W.calls === 1 ? "chiamata" : "chiamate"} questa settimana</div><div class="wr-pill">⏱️ ${fmtDur(W.secs)} in totale</div>` }
    : { k: "calls", h: `<div class="wr-q">Quante chiamate hai fatto?</div><div class="wr-big">0</div><div class="wr-sub">Questa settimana ancora niente… 👀<br>Chiama qualcuno!</div>` });
  if (W.best > 30) s.push({ k: "best", h: `<div class="wr-q">La tua chiamata più lunga</div><div class="wr-big wr-dur">${fmtDur(W.best)}</div><div class="wr-sub">di ${WR_DAYS[W.bestDay].toLowerCase()}${W.maxP > 2 ? `<br>e una volta eravate in ${W.maxP}! 👥` : ""}</div>` });
  const mx = Math.max(...W.days);
  if (mx > 30) {
    const top = W.days.indexOf(mx);
    s.push({ k: "days", h: `<div class="wr-q">Il tuo giorno da chiamate</div><div class="wr-big wr-day">${WR_DAYS[top]}</div><div class="wr-bars">${W.days.map((v, i) => `<div class="wr-bar${i === top ? " top" : ""}"><i style="--h:${Math.max(4, v / mx * 100)}%"></i><span>${WR_DAYS[i][0]}</span></div>`).join("")}</div><div class="wr-sub">${fmtDur(mx)} in chiamata quel giorno</div>` });
  }
  const bf = Object.values(W.fr).sort((a, b) => b.s - a.s)[0];
  if (bf && bf.s > 30) s.push({ k: "friend", h: `<div class="wr-q">Il tuo compagno di chiamate</div><div class="wr-av">${miniAvatar(bf.look || defaultLook(bf.n), bf.n, "width:130px;height:130px;font-size:52px")}</div><div class="wr-big wr-name"></div><div class="wr-sub">${fmtDur(bf.s)} insieme <svg class="wr-heart" viewBox="0 0 24 24"><defs><linearGradient id="wrH" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f0abfc"/><stop offset="1" stop-color="#ec4899"/></linearGradient></defs><path fill="url(#wrH)" d="M12 21s-7.5-4.6-9.6-9.2C.9 8.6 2.8 4.5 6.6 4.5c2.2 0 3.6 1.2 5.4 3.2 1.8-2 3.2-3.2 5.4-3.2 3.8 0 5.7 4.1 4.2 7.3C19.5 16.4 12 21 12 21z"/></svg></div>`, name: bf.n });
  const snd = Object.entries(W.snd).sort((a, b) => b[1] - a[1])[0];
  const tiles = [["📨", W.msg, W.msg === 1 ? "messaggio" : "messaggi"], ["🔊", Object.values(W.snd).reduce((a, b) => a + b, 0), "suoni"], ["🎬", W.mom, W.mom === 1 ? "momento salvato" : "momenti salvati"], ["🎮", W.games, W.games === 1 ? "partita" : "partite"]];
  if (tiles.some(t => t[1])) s.push({ k: "nums", h: `<div class="wr-q">La settimana in numeri</div><div class="wr-grid">${tiles.map(([e, n, l]) => `<div class="wr-tile"><span>${e}</span><b data-n="${n}">0</b><small>${l}</small></div>`).join("")}</div>${snd ? `<div class="wr-pill">Suono preferito: <b class="wr-snd"></b> × ${snd[1]}</div>` : ""}`, snd: snd?.[0] });
  if (W.late >= 0) s.push({ k: "late", h: `<div class="wr-q">Nottambulo 🌙</div><div class="wr-big wr-dur">${wrFmtTime(W.late)}</div><div class="wr-sub">${W.late >= 24 * 60 ? "eri ancora in chiamata dopo mezzanotte!" : "l'ora più tarda in cui eri in chiamata"}</div>` });
  const P = wrPodium(W), slot = (p, pl) => p ? `<div class="wr-pod p${pl}${p.me ? " wr-me" : ""}"><div class="wr-pav">${miniAvatar(p.look || defaultLook(p.n), p.n, "width:100%;height:100%;font-size:26px")}${pl === 1 ? '<span class="wr-crown">👑</span>' : ""}</div><b class="wr-pn" data-name="${esc(p.n)}"></b><small>${fmtDur(p.s)}</small><div class="wr-step"><span>${pl}</span></div></div>`
    : `<div class="wr-pod p${pl} empty"><div class="wr-pav">?</div><b>—</b><small>&nbsp;</small><div class="wr-step"><span>${pl}</span></div></div>`;
  s.push({ k: "podium", h: `<div class="wr-q">Il podio della settimana</div><div class="wr-sub" style="margin-top:-6px">chi è stato più tempo in chiamata</div><div class="wr-podium">${slot(P[1], 2)}${slot(P[0], 1)}${slot(P[2], 3)}</div><div class="wr-note">Con gli ultimi numeri che i tuoi amici hanno mandato a Eco</div>` });
  s.push({ k: "outro", h: `<div class="wr-logo sm">Eco<br>Wrapped</div><div class="wr-sub">Grazie per questa settimana <svg class="wr-heart" viewBox="0 0 24 24"><defs><linearGradient id="wrH" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f0abfc"/><stop offset="1" stop-color="#ec4899"/></linearGradient></defs><path fill="url(#wrH)" d="M12 21s-7.5-4.6-9.6-9.2C.9 8.6 2.8 4.5 6.6 4.5c2.2 0 3.6 1.2 5.4 3.2 1.8-2 3.2-3.2 5.4-3.2 3.8 0 5.7 4.1 4.2 7.3C19.5 16.4 12 21 12 21z"/></svg><br>Ci vediamo alla prossima!</div><div class="wr-btns"><button class="wr-b" id="wrAgain">↺ Rivedi</button><button class="wr-b main" id="wrDone">Chiudi</button></div>` });
  return s;
}
function wrOpen(PW) {
  WR.slides = wrBuild(PW); WR.i = 0;
  const el = $("wrapped");
  el.innerHTML = `<div class="wr-bg"><i></i><i></i><i></i></div><div class="wr-prog">${WR.slides.map(() => "<span><i></i></span>").join("")}</div>
    <button class="wr-x" id="wrX" title="Chiudi">✕</button><div class="wr-stage" id="wrStage"></div>`;
  el.classList.remove("hidden"); requestAnimationFrame(() => el.classList.add("on"));
  wrMusicStart();
  $("wrX").onclick = e => { e.stopPropagation(); wrClose(); };
  const st = $("wrStage");
  let downT = 0;
  st.onpointerdown = () => { downT = Date.now(); wrPause(true); };
  st.onpointerup = e => {
    wrPause(false);
    if (Date.now() - downT > 350) return;                              // tenere premuto = pausa, non cambia pagina
    if (e.target.closest("button")) return;
    const r = st.getBoundingClientRect(); wrGo(WR.i + (e.clientX - r.left < r.width * 0.3 ? -1 : 1));
  };
  st.onpointercancel = () => wrPause(false);
  st.oncontextmenu = e => e.preventDefault();                          // tenendo premuto sulle foto il telefono apriva il suo menu (e il Wrapped ripartiva)
  st.ondragstart = e => e.preventDefault();
  WR.key = e => { if (e.key === "Escape") wrClose(); else if (e.key === "ArrowRight" || e.key === " ") wrGo(WR.i + 1); else if (e.key === "ArrowLeft") wrGo(WR.i - 1); };
  document.addEventListener("keydown", WR.key);
  wrShow();
}
const WR_MS = 6500;
function wrShow() {
  const sl = WR.slides[WR.i], st = $("wrStage");
  st.innerHTML = `<div class="wr-slide k-${sl.k}">${sl.h}</div>`;
  st.querySelector(".wr-name") && (st.querySelector(".wr-name").textContent = sl.name);
  st.querySelector(".wr-snd") && (st.querySelector(".wr-snd").textContent = sl.snd);
  st.querySelectorAll(".wr-pn").forEach(b => b.textContent = b.dataset.name);
  st.querySelectorAll("[data-n]").forEach(b => {                       // numeri che salgono
    const n = +b.dataset.n, t0 = performance.now(), D = Math.min(1400, 400 + n * 60);
    const f = t => { const k = Math.min(1, (t - t0) / D); b.textContent = Math.round(n * (1 - Math.pow(1 - k, 3))); if (k < 1 && b.isConnected) requestAnimationFrame(f); };
    requestAnimationFrame(f);
  });
  $("wrAgain") && ($("wrAgain").onclick = e => { e.stopPropagation(); WR.i = 0; wrShow(); });
  $("wrDone") && ($("wrDone").onclick = e => { e.stopPropagation(); wrClose(); });
  $("wrapped").querySelectorAll(".wr-prog span").forEach((p, i) => { p.className = i < WR.i ? "done" : ""; p.firstChild.style.animation = "none"; });
  const cur = $("wrapped").querySelectorAll(".wr-prog span")[WR.i];
  clearTimeout(WR.timer); WR.paused = false;
  // anche l'ultima pagina va avanti da sola: alla fine il Wrapped si chiude (come in EcoMusic Wrapped)
  void cur.firstChild.offsetWidth; cur.className = "run"; cur.firstChild.style.animation = "";
  WR.left = WR_MS; WR.t0 = Date.now(); WR.timer = setTimeout(() => wrGo(WR.i + 1), WR_MS);
}
function wrGo(i) { if (i < 0) i = 0; if (i >= WR.slides.length) { wrClose(); return; } WR.i = i; wrShow(); }
function wrPause(on) {
  const cur = $("wrapped").querySelectorAll(".wr-prog span")[WR.i]; if (!cur || cur.className !== "run" && cur.className !== "run paused") return;
  if (on && !WR.paused) { WR.paused = true; clearTimeout(WR.timer); WR.left -= Date.now() - WR.t0; cur.classList.add("paused"); }
  else if (!on && WR.paused) { WR.paused = false; cur.classList.remove("paused"); WR.t0 = Date.now(); WR.timer = setTimeout(() => wrGo(WR.i + 1), Math.max(200, WR.left)); }
}
function wrClose() {
  if ($("wrapped").classList.contains("hidden")) return;
  clearTimeout(WR.timer); wrMusicStop(); document.removeEventListener("keydown", WR.key);
  const el = $("wrapped"); el.classList.remove("on"); setTimeout(() => { el.classList.add("hidden"); el.innerHTML = ""; }, 350);
}

// ---------- 🎶 musica di Eco Wrapped ----------
// Se nella cartella musiche c'è "wrapped.mp3" suona quella; altrimenti Eco "suona" da solo una base fatta apposta
// (accordi sognanti, basso, arpeggio e batteria a 100 BPM), generata al momento: niente file da scaricare.
const WRM = { ctx: null, out: null, timer: 0, next: 0, step: 0, file: null, ducked: false };
const mtof = m => 440 * Math.pow(2, (m - 69) / 12);
const WRM_CH = [[51, 55, 58, 62], [48, 51, 55, 58], [56, 60, 63, 67], [58, 62, 65, 70]];   // Mib7+ · Dom7 · Lab7+ · Sib
const WRM_BASS = [39, 36, 32, 34], WRM_ARP = [0, 2, 1, 3, 2, 0, 3, 1, 0, 2, 3, 2, 1, 3, 2, 1];
function wrmNoise(c) { const b = c.createBuffer(1, c.sampleRate * 0.5, c.sampleRate), d = b.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; return b; }
function wrmNote(c, dest, type, f, t, dur, vol, cut) {
  const o = c.createOscillator(), g = c.createGain(); o.type = type; o.frequency.value = f;
  let n = o; if (cut) { const fl = c.createBiquadFilter(); fl.type = "lowpass"; fl.frequency.value = cut; o.connect(fl); n = fl; }
  n.connect(g); g.connect(dest);
  g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + Math.min(0.02, dur / 4)); g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
  o.start(t); o.stop(t + dur + 0.05);
}
function wrmSched() {
  const c = WRM.ctx, spb = 60 / 100, s16 = spb / 4; if (!c) return;
  while (WRM.next < c.currentTime + 0.25) {
    const st = WRM.step, t = WRM.next, bar = Math.floor(st / 16), ch = bar % 4, inBar = st % 16, drums = bar >= 2;
    if (inBar === 0) {                                                  // accordo lungo (pad) con "respiro" a ogni battito
      const pg = c.createGain(); pg.connect(WRM.pad);
      for (let b = 0; b < 4; b++) { pg.gain.setValueAtTime(drums ? 0.35 : 1, t + b * spb); pg.gain.linearRampToValueAtTime(1, t + b * spb + spb * 0.6); }
      for (const m of WRM_CH[ch]) for (const det of [-6, 6]) { const o = c.createOscillator(); o.type = "sawtooth"; o.frequency.value = mtof(m); o.detune.value = det; const g = c.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.035, t + 0.4); g.gain.setValueAtTime(0.035, t + 4 * spb - 0.3); g.gain.linearRampToValueAtTime(0, t + 4 * spb + 0.2); o.connect(g); g.connect(pg); o.start(t); o.stop(t + 4 * spb + 0.3); }
    }
    if (bar >= 1) wrmNote(c, WRM.arp, "triangle", mtof(WRM_CH[ch][WRM_ARP[inBar] % 4] + 12), t, s16 * 1.6, 0.12);
    if ([0, 6, 8, 11, 14].includes(inBar)) wrmNote(c, WRM.mix, "triangle", mtof(WRM_BASS[ch]), t, s16 * (inBar === 0 || inBar === 8 ? 3.5 : 1.8), 0.32, 900);
    if (drums) {
      if (inBar % 8 === 0 || inBar === 10) {                            // cassa
        const o = c.createOscillator(), g = c.createGain(); o.frequency.setValueAtTime(140, t); o.frequency.exponentialRampToValueAtTime(42, t + 0.12);
        g.gain.setValueAtTime(0.9, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.35); o.connect(g); g.connect(WRM.mix); o.start(t); o.stop(t + 0.4);
      }
      const hit = (len, ft, fq, vol) => { const s = c.createBufferSource(); s.buffer = WRM.noise; const f = c.createBiquadFilter(); f.type = ft; f.frequency.value = fq; const g = c.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + len); s.connect(f); f.connect(g); g.connect(WRM.mix); s.start(t); s.stop(t + len + 0.02); };
      if (inBar === 4 || inBar === 12) hit(0.22, "bandpass", 1800, 0.45);   // rullante / battimani
      if (inBar % 2 === 0) hit(0.05, "highpass", 8000, inBar % 4 === 2 ? 0.16 : 0.08); // charleston
    }
    WRM.step++; WRM.next += s16;
  }
}
function wrMusicStart() {
  // la musica della home si ferma piano (e riparte quando chiudi)
  if (IM.a && !IM.a.paused) { WRM.ducked = true; const a = IM.a, b = IM.b; imFade(a, 0, 600, () => { if (WRM.ducked) { a.pause(); b?.pause(); } }); }
  const f = new Audio("musiche/wrapped.mp3"); f.loop = true; f.volume = 0;
  f.oncanplay = () => { if (WRM.file !== f) return; f.oncanplay = null; f.play().then(() => imFade(f, 0.6, 1500)).catch(() => {}); };
  f.onerror = () => { if (WRM.file === f) { WRM.file = null; wrmSynth(); } };
  WRM.file = f;
}
function wrmSynth() {
  try {
    const c = WRM.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const master = WRM.out = c.createGain(); master.gain.setValueAtTime(0, c.currentTime); master.gain.linearRampToValueAtTime(0.5, c.currentTime + 2);
    const comp = c.createDynamicsCompressor(); master.connect(comp); comp.connect(c.destination);
    WRM.mix = c.createGain(); WRM.mix.connect(master);
    WRM.pad = c.createBiquadFilter(); WRM.pad.type = "lowpass"; WRM.pad.frequency.value = 1600; WRM.pad.connect(WRM.mix);
    WRM.arp = c.createGain(); WRM.arp.connect(WRM.mix);
    const dl = c.createDelay(); dl.delayTime.value = 0.45; const fb = c.createGain(); fb.gain.value = 0.35;   // eco sull'arpeggio (ovviamente 😄)
    WRM.arp.connect(dl); dl.connect(fb); fb.connect(dl); dl.connect(WRM.mix);
    WRM.noise = wrmNoise(c); WRM.step = 0; WRM.next = c.currentTime + 0.1;
    c.resume?.(); wrmSched(); WRM.timer = setInterval(wrmSched, 60);
  } catch (e) {}
}
function wrMusicStop() {
  const f = WRM.file; WRM.file = null;
  if (f) imFade(f, 0, 700, () => { f.pause(); f.removeAttribute("src"); f.load(); });
  const c = WRM.ctx; WRM.ctx = null;
  if (c) { try { WRM.out.gain.cancelScheduledValues(c.currentTime); WRM.out.gain.setValueAtTime(WRM.out.gain.value, c.currentTime); WRM.out.gain.linearRampToValueAtTime(0, c.currentTime + 0.7); } catch (e) {} setTimeout(() => { clearInterval(WRM.timer); c.close?.(); }, 800); }
  if (WRM.ducked) {
    WRM.ducked = false; const a = IM.a, b = IM.b;
    if (a && !S.inCall && !IM.muted && !document.hidden) setTimeout(() => Promise.all([a.play(), b?.play().catch(() => {})]).then(() => { if (b) b.currentTime = a.currentTime; imFade(a, IM.VOL, 1500); }).catch(() => {}), 500);
  }
}
$("tsWrapped").onclick = () => wrOpen();
function wrLastWeekId() { const d = new Date(); d.setDate(d.getDate() - 7); return wrWeekId(d); }
// piccola notifica in alto (dentro l'app), dal lunedì finché non la guardi; ✕ = non adesso (ricompare alla prossima apertura)
function wrPill() {
  const P = wrLoad("eco-wk-prev"), l = $("login"), el = $("wrPill");
  const ok = P && P.w === wrLastWeekId() && P.secs > 0 && localStorage.getItem("eco-wr-seen") !== P.w && !WR.noteNo
    && !l.classList.contains("pre") && !UPD.heroOn && !S.inCall && $("wrapped").classList.contains("hidden");
  el.classList.toggle("show", !!ok);
}
$("wrPill").onclick = () => { const P = wrLoad("eco-wk-prev"); if (!P) return; localStorage.setItem("eco-wr-seen", P.w); wrPill(); wrOpen(P); };
$("wrPillX").onclick = e => { e.stopPropagation(); WR.noteNo = true; wrPill(); };
setInterval(() => { try { wrRoll(); wrPill(); } catch (e) {} }, 1500);

const mdShowOn = () => localStorage.getItem("eco-md-show") !== "0";
// medaglia nuova: piccola notifica in alto (tocca per vedere le medaglie). In chiamata si può spegnere dalle Impostazioni.
function mdPopNext() {
  if (S.mini) { S.mdNoteOn = true; clearTimeout(S.mdNoteW); S.mdNoteW = setTimeout(mdPopNext, 1500); return; }   // nella finestrella aspetto
  const it = mdQueue.shift(); if (!it) { S.mdNoteOn = false; return; }
  if (S.inCall && !mdShowOn()) { mdQueue = []; S.mdNoteOn = false; return; }
  S.mdNoteOn = true;
  const el = document.createElement("div"); el.className = "md-note";
  el.innerHTML = `${medalHTML(it, false)}<div><small>Nuova medaglia!</small><b>${esc(it.n)}</b><span>${esc(it.d)}</span></div>`;
  el.onclick = () => { el.remove(); openMedals($("call").classList.contains("active") ? "call" : "room"); };
  document.body.appendChild(el);
  try { navigator.vibrate?.([40, 30, 80]); } catch {}
  setTimeout(() => { el.classList.add("out"); setTimeout(() => { el.remove(); mdPopNext(); }, 380); }, 4500);
  if ($("medals").classList.contains("active")) renderMedals();
}
function paintMdShowSeg() { $("mdShowSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === (mdShowOn() ? "1" : "0"))); }
$("mdShowSeg").querySelectorAll("button").forEach(b => b.onclick = () => { localStorage.setItem("eco-md-show", b.dataset.v); paintMdShowSeg(); });
paintMdShowSeg();
function mdPaintCount() {
  const n = Object.keys(MD.got).filter(k => MD_ALL.some(i => i.id === k)).length;
  $("mdCount").textContent = n || "";
}
function renderMedals() {
  const n = MD_ALL.filter(i => MD.got[i.id]).length;
  $("mdSub").textContent = `Ne hai sbloccate ${n} su ${MD_ALL.length}${n === MD_ALL.length ? " — tutte! 👑" : ""}`;
  const st = (lbl, v) => `<div class="md-stat"><span>${lbl}</span><b>${v}</b></div>`;
  $("mdStats").innerHTML = st("🏅 Medaglie", `${n}/${MD_ALL.length}`) + st("⏱️ Chiamata più lunga", fmtDur(Math.max(MD.best, mdCur))) +
    st("📅 Tempo totale", fmtDur(MD.total)) + st("👥 Record persone", MD.maxP > 1 ? MD.maxP : "—");
  const date = ts => new Date(ts).toLocaleDateString("it-IT", { day: "numeric", month: "short", year: "numeric" });
  $("mdGroups").innerHTML = MEDALS.map(g => `<div class="md-group"><h3>${g.title}</h3><div class="cz-hint">${g.hint}</div><div class="md-grid">` +
    g.items.map(i0 => {
      const it = { ...i0, g: g.g }, got = MD.got[it.id], val = mdValue(it), pct = Math.min(100, val / it.v * 100);
      const prog = it.g === "people" ? `record: ${val} su ${it.v}` : `${fmtDur(val)} su ${fmtDur(it.v)}`;
      return `<div class="md-card${got ? " got" : ""}" data-id="${it.id}">${medalHTML(it, !got)}<div class="nm">${it.n}</div><div class="ds">${it.d}</div>` +
        (got ? `<div class="dt">✓ ${date(got)}</div>` : `<div class="md-bar"><i style="width:${pct}%"></i></div><div class="pg">${prog}</div>`) + `</div>`;
    }).join("") + `</div></div>`).join("");
}
let mdFrom = "room";
function openMedals(from) { mdFrom = from; renderMedals(); show("medals"); clearInterval(S.mdRT); S.mdRT = setInterval(() => $("medals").classList.contains("active") ? renderMedals() : clearInterval(S.mdRT), 5000); }
$("medalsBtn").onclick = e => { e.stopPropagation(); openMedals("room"); };
$("miMedals").onclick = () => { closeMore(); openMedals("call"); };
$("mdBack").onclick = () => { clearInterval(S.mdRT); show(mdFrom === "call" && S.inCall ? "call" : "room"); renderAll(); };
$("mdReset").onclick = () => {
  if (!confirmTwice("mdReset", "Sicuro? Premi di nuovo per azzerare tutte le medaglie")) return;
  Object.assign(MD, { got: {}, total: 0, best: 0, maxP: 1, calls: 0, own: {} }); mdCur = 0; mdQueue = [];
  mdSave(); mdPaintCount(); renderMedals(); toast("Medaglie azzerate 🔄");
};
mdPaintCount();

// ================= AVVISO "QUALCUNO È NELLA CHIAMATA GENERICA" =================
// Chi è in chiamata nella generica lascia sulle bacheche un biglietto cifrato ("ci sono io": nome + fotina),
// rinnovato ogni 20 s. Il biglietto "resta" (retained): chi si collega dopo lo trova subito.
// Uscendo dalla chiamata lo cancello. Telefono (servizio Android) e PC (Eco nella barra delle icone)
// leggono i biglietti anche ad app chiusa e mostrano la notifica con le foto una sopra l'altra.
const DEV_ID = localStorage.getItem("eco-dev") || (() => { const d = Math.random().toString(36).slice(2, 12); localStorage.setItem("eco-dev", d); return d; })();
const notifyOn = () => localStorage.getItem("eco-notify") !== "0";
// la fotina del biglietto: foto profilo (o il cerchio colorato con l'iniziale), 128 px
async function myThumb() {
  const key = (S.look.ph || "") + "|" + S.look.c1 + S.look.c2 + S.look.cType + S.look.tColor + (S.look.text || "") + S.name;
  if (S.thumbKey === key) return S.thumb;
  const N = 128, cv = document.createElement("canvas"); cv.width = cv.height = N; const g = cv.getContext("2d");
  const ph = photoOf(S.look);
  let ok = false;
  if (ph) {
    try {
      const im = new Image(); im.src = ph; await im.decode();
      const m = Math.min(im.naturalWidth, im.naturalHeight);
      g.drawImage(im, (im.naturalWidth - m) / 2, (im.naturalHeight - m) / 2, m, m, 0, 0, N, N); ok = true;
    } catch (e) {}
  }
  if (!ok) {
    if (S.look.cType === "grad") { const gr = g.createLinearGradient(0, 0, N, N); gr.addColorStop(0, S.look.c1); gr.addColorStop(1, S.look.c2 || S.look.c1); g.fillStyle = gr; }
    else g.fillStyle = S.look.c1 || "#6c5ce7";
    g.fillRect(0, 0, N, N);
    g.fillStyle = S.look.tColor || "#fff"; g.font = "700 58px system-ui, sans-serif"; g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText((S.look.text || initials(S.name)).slice(0, 2), N / 2, N / 2 + 3);
  }
  S.thumbKey = key; S.thumb = cv.toDataURL("image/jpeg", 0.75);
  return S.thumb;
}
const beaconTopic = () => S.topic + "/call/" + DEV_ID;
async function callBeacon() {
  clearInterval(S.beaconT);
  const send = async () => {
    if (!S.inCall || !S.isGeneric || !S.cryptoKey) return;
    const box = await seal({ t: "call", d: DEV_ID, u: S.uid, nm: S.name, c: S.look.c1, ph: await myThumb(), ts: Date.now() });
    for (const m of S.mq) m.publish(beaconTopic(), box, true);
  };
  send(); S.beaconT = setInterval(send, 20000);
}
function callBeaconOff() {
  clearInterval(S.beaconT);
  if (S.isGeneric) for (const m of S.mq) m.publish(beaconTopic(), [], true);   // vuoto = biglietto tolto
}
addEventListener("beforeunload", () => { if (S.inCall) callBeaconOff(); });
// dove stanno i biglietti della generica e con che chiave sono cifrati (dipende dalla password del gruppo)
async function genericTarget() {
  const pw = groupPw();
  const roomKey = pw ? (await sha("eco-privata|" + pw)).slice(0, 24) : "generica";
  const raw = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("eco-cifra|" + (pw || "generica"))));
  return { topic: "eco7k/" + (await sha("eco-bacheca|" + roomKey)).slice(0, 20) + "/call", key: b64(raw) };
}

// disegna le foto una sopra l'altra, come WhatsApp: la prima sopra a tutte, la seconda sotto la prima…
async function stackFaces(list, D = 120) {
  const max = 6, show = list.slice(0, max), extra = list.length - show.length;
  const step = Math.round(D * 0.68), gap = Math.round(D * 0.06), n = show.length + (extra > 0 ? 1 : 0);
  const cv = document.createElement("canvas"); cv.width = D + step * (n - 1) + gap * 2; cv.height = D + gap * 2;
  const g = cv.getContext("2d");
  const imgs = await Promise.all(show.map(m => new Promise(r => { const im = new Image(); im.onload = () => r(im); im.onerror = () => r(null); im.src = m.ph || ""; })));
  const circle = (x, draw) => {
    const cx = gap + x + D / 2, cy = gap + D / 2;
    g.save(); g.globalCompositeOperation = "destination-out";            // spazio vuoto intorno (come lo stacco di WhatsApp)
    g.beginPath(); g.arc(cx, cy, D / 2 + gap, 0, 7); g.fill(); g.restore();
    g.save(); g.beginPath(); g.arc(cx, cy, D / 2, 0, 7); g.clip(); draw(cx - D / 2, gap); g.restore();
  };
  // disegno dall'ultima alla prima: così la prima finisce sopra
  if (extra > 0) circle(step * show.length, (x, y) => { g.fillStyle = "#3a3f4b"; g.fillRect(x, y, D, D); g.fillStyle = "#fff"; g.font = `700 ${D * 0.36}px system-ui,sans-serif`; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText("+" + extra, x + D / 2, y + D / 2 + 2); });
  for (let i = show.length - 1; i >= 0; i--) circle(step * i, (x, y) => {
    if (imgs[i]) g.drawImage(imgs[i], x, y, D, D);
    else { g.fillStyle = show[i].c || "#6c5ce7"; g.fillRect(x, y, D, D); g.fillStyle = "#fff"; g.font = `700 ${D * 0.45}px system-ui,sans-serif`; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(initials(show[i].nm), x + D / 2, y + D / 2 + 2); }
  });
  return cv.toDataURL("image/png");
}
const whoText = names => names.length === 1 ? `${names[0]} è in chiamata` : names.length === 2 ? `${names[0]} e ${names[1]} sono in chiamata`
  : `${names.slice(0, -1).join(", ")} e ${names[names.length - 1]} sono in chiamata`;

// ---- PC (e browser di prova): ascolto io i biglietti, la notifica la mostra Windows ----
const W = { members: new Map(), mq: [], sig: "" };
async function watchStart() {
  W.mq.forEach(m => m.stop()); W.mq = []; W.members.clear(); watchPaint();
  if (!notifyOn() || !(window.ecoPC || QS.get("watch"))) return;
  const t = await genericTarget();
  W.topic = t.topic; W.key = await crypto.subtle.importKey("raw", unb64(t.key), "AES-GCM", false, ["decrypt"]);
  W.mq = MQTT_URLS.map(u => { const m = Object.assign(Object.create(Mqtt.prototype), { url: u, host: u.split("/")[2], ok: false, tries: 0, buf: new Uint8Array(0), pid: 1, subs: [t.topic + "/+"], onMsg: watchMsg }); m.open(); return m; });
}
async function watchMsg(topic, payload, retained) {
  const k = topic.split("/").pop();
  if (!payload.length) { W.members.delete(k); return watchPaint(); }
  let j; try { const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: payload.slice(0, 12) }, W.key, payload.slice(12)); j = JSON.parse(new TextDecoder().decode(pt)); } catch (e) { return; }
  if (!j || j.t !== "call" || j.d === DEV_ID) return;
  if (retained && Math.abs(Date.now() - (+j.ts || 0)) > 45000) return;      // biglietto vecchio rimasto lì
  const m = W.members.get(k) || { first: Date.now() };
  Object.assign(m, { nm: String(j.nm || "Amico").slice(0, 16), c: String(j.c || ""), ph: okPhoto(j.ph) ? j.ph : "", last: Date.now() });
  W.members.set(k, m); watchPaint();
}
setInterval(() => { let ch = false; for (const [k, m] of W.members) if (Date.now() - m.last > 50000) { W.members.delete(k); ch = true; } if (ch) watchPaint(); }, 10000);
async function watchPaint() {
  const list = [...W.members.values()].sort((a, b) => a.first - b.first);
  const show = list.length && !S.inCall;
  const sig = show ? list.map(m => m.nm + (m.ph || "").length).join("|") : "";
  if (sig === W.sig) return; W.sig = sig;
  if (!show) { window.ecoPC?.notifyClear(); return; }
  const img = await stackFaces(list);
  const o = { title: "Chiamata generica", body: whoText(list.map(m => m.nm)), image: img, icon: list[0].ph || img, n: list.length };
  W.last = o;
  window.ecoPC?.notify(o);
}

// ---- telefono: lo fa il servizio Android (funziona anche ad app chiusa) ----
async function watchNative() {
  const P = nativeScreen(); if (!P?.setWatch) return;
  const t = await genericTarget();
  P.setWatch({ on: notifyOn(), topic: t.topic, key: t.key, dev: DEV_ID }).catch(() => {});
  if (notifyOn() && !localStorage.getItem("eco-batt")) { localStorage.setItem("eco-batt", "1"); P.askBattery?.().catch(() => {}); }
}
/* ← FUORI DALLA CHIAMATA SENZA USCIRE: la freccia in alto a sinistra (o il triangolo del telefono) ti riporta dov'eri.
   La chiamata continua; in alto c'è la pillola «📞 Torna alla chiamata». */
function callAway() {
  if (!S.inCall || !$("call").classList.contains("active")) return false;
  closeMore?.(); closeSettings?.();
  let to = S.callFrom && S.callFrom !== "call" && $(S.callFrom) ? S.callFrom : "room";
  if (S.privRoom && S.privFrom && $(S.privFrom) && (to === "room" || to === "login")) to = S.privFrom;   // chiamata con un amico: torni da dove l'hai chiamato
  show(to); if (to === "room") renderRoom();
  return true;
}
function backPillSync() {
  const b = $("backToCall"); if (!b) return;
  const on = !!S.inCall && !$("call").classList.contains("active") && !document.documentElement.classList.contains("mini");
  b.classList.toggle("on", on);
}
setInterval(() => { backPillSync(); const t = $("btcTime"); if (t && S.inCall && S.callStart) { const s = Math.floor((Date.now() - S.callStart) / 1000); t.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; } }, 1000);
$("callBack").onclick = () => callAway();
$("backToCall").onclick = () => { if (S.inCall) { show("call"); renderAll(); } };
// il triangolo "indietro" del telefono: prima prova a uscire dalla schermata della chiamata (true = fatto)
window.ecoBack = () => { try { if ($("modal")?.classList.contains("on")) return false; return callAway(); } catch (e) { return false; } };
function watchApply() { if (window.ecoPC || QS.get("watch")) watchStart(); else watchNative(); }
setTimeout(watchApply, 1500);

// tocco sulla notifica: apro la generica (e con "Entra" entro subito in chiamata)
async function ecoOpenGeneric(join) {
  if (S.inCall) { show("call"); return; }
  if (!S.isGeneric || !$("room").classList.contains("active")) {
    const name = localStorage.getItem("eco-name"); if (!name) return;
    $("intro")?.classList.remove("active");
    $("nameInput").value = name; $("pwInput").value = "";
    await $("enterBtn").onclick();
  }
  if (join) setTimeout(() => joinCall(), 1200);
}
window.ecoOpenGeneric = ecoOpenGeneric;
nativeScreen()?.addListener?.("action", e => { if (e?.action === "update" || e?.action === "updshow") updFromNote(e.action); else if (!e?.action || e.action === "open" || e.action === "join") ecoOpenGeneric(e?.join); });
nativeScreen()?.takeAction?.().then(r => { if (r?.action === "update" || r?.action === "updshow") updFromNote(r.action); else if (r?.action === "open" || r?.action === "join") ecoOpenGeneric(r.action === "join"); }).catch(() => {});
// tocco sulla notifica "Eco X è pronta": "Aggiorna ora" parte da solo, il tocco normale mostra la schermata
function updFromNote(a) {
  UPD.waitNo = false;
  if (a === "update") updNow();
  if (S.hiddenPC) window.ecoHidden?.(false);
}
window.ecoPC?.onAction?.(a => a === "update" || a === "updshow" ? updFromNote(a) : ecoOpenGeneric(a === "join"));

// impostazione: avvisi sì/no
function paintNotifySeg() { $("notifySeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === (notifyOn() ? "1" : "0"))); }
$("notifySeg").querySelectorAll("button").forEach(b => b.onclick = () => {
  localStorage.setItem("eco-notify", b.dataset.v); paintNotifySeg(); watchApply();
  toast(b.dataset.v === "1" ? "Ti avviso quando qualcuno è nella generica 🔔" : "Avvisi spenti");
});
paintNotifySeg();

// PC: Eco nascosta nella barra delle icone → per gli amici è "chiusa" (resta solo l'ascolto degli avvisi)
window.ecoHidden = h => {
  S.hiddenPC = !!h;
  if (h) { introMusicStop(400); if (S.inCall) return; if (S.roomKeyActive) leaveRoom(); show("login"); setTimeout(updGhost, 1500); }
  else if (S.ghost) { S.ghost = false; const m = stateMsg(); for (const p of S.peers.values()) if (anyOpen(p)) sendTo(p, m); renderAll?.(); }
  else setTimeout(startBackground, 300);
};

// ---- azzerare UNA medaglia: tasto destro (PC) o tenendo premuto (telefono) ----
function mdResetOne(id) {
  const it = MD_ALL.find(i => i.id === id); if (!it || !MD.got[id]) return;
  delete MD.got[id];
  MD.own ||= {};
  MD.own[id] = { v: 0, off: mdCur, call: S.inCall ? MD.calls : -1 };   // si riparte da zero per questa medaglia
  mdSave(); mdPaintCount(); renderMedals();
  toast(`Medaglia "${it.n}" azzerata: puoi riguadagnarla 💪`);
}
function mdCtxClose() { $("mdCtx").classList.add("hidden"); }
function mdAskOpen(id) {
  const it = MD_ALL.find(i => i.id === id); if (!it) return;
  S.mdAskId = id;
  $("mdAskMedal").innerHTML = medalHTML(it, false);
  $("mdAskD").textContent = `"${it.n}" tornerà bloccata e dovrai riguadagnarla da capo.`;
  $("mdAsk").classList.remove("hidden");
  try { navigator.vibrate?.(30); } catch {}
}
const mdAskClose = () => $("mdAsk").classList.add("hidden");
$("mdAskNo").onclick = mdAskClose;
$("mdAsk").querySelector(".md-ask-back").onclick = mdAskClose;
$("mdAskYes").onclick = () => { mdAskClose(); mdResetOne(S.mdAskId); };
$("mdCtxDel").onclick = () => { mdCtxClose(); mdResetOne(S.mdCtxId); };
addEventListener("pointerdown", e => { if (!$("mdCtx").contains(e.target)) mdCtxClose(); }, true);
addEventListener("keydown", e => { if (e.key === "Escape") { mdCtxClose(); mdAskClose(); } });
$("medals").addEventListener("scroll", mdCtxClose, true);
// PC: tasto destro → menu "Azzera medaglia"
$("mdGroups").addEventListener("contextmenu", e => {
  const card = e.target.closest(".md-card.got"); e.preventDefault();
  if (!card || S.mdTouch) return;                                     // sul telefono ci pensa il "tieni premuto"
  S.mdCtxId = card.dataset.id;
  const m = $("mdCtx"); m.classList.remove("hidden");
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.min(e.clientX, innerWidth - w - 8) + "px";
  m.style.top = Math.min(e.clientY, innerHeight - h - 8) + "px";
});
// telefono: tieni premuto ~0,6 s → "Eliminare questa medaglia?"
$("mdGroups").addEventListener("pointerdown", e => {
  S.mdTouch = e.pointerType === "touch";
  const card = e.target.closest(".md-card.got"); if (!card || !S.mdTouch) return;
  const x0 = e.clientX, y0 = e.clientY;
  card.classList.add("pressing");
  const end = () => { clearTimeout(S.mdLp); card.classList.remove("pressing"); removeEventListener("pointerup", end); removeEventListener("pointercancel", end); removeEventListener("pointermove", mv); };
  const mv = ev => { if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > 10) end(); };
  addEventListener("pointerup", end); addEventListener("pointercancel", end); addEventListener("pointermove", mv);
  S.mdLp = setTimeout(() => { end(); mdAskOpen(card.dataset.id); }, 600);
});
$("mdResetHint").textContent = (IS_MOBILE ? "Tieni premuta una medaglia per eliminarla. " : "Tasto destro su una medaglia per azzerarla. ") + "Questo pulsante le toglie tutte (va premuto due volte).";

// ================= GIOCHI =================
$("miGames").onclick = e => {
  e.stopPropagation();
  $("gsWB").classList.toggle("live", !$("wbBadge").classList.contains("hidden"));
  $("gsFP").classList.toggle("live", FP.on && FP.phase !== "end" && !FP.panel);
  $("gsCV").classList.toggle("live", CV.on && CV.phase !== "end" && !CV.panel);
  $("gsVC")?.classList.toggle("live", typeof VC !== "undefined" && VC.on && VC.phase !== "end" && !VC.panel);
  $("gsDD").classList.toggle("live", DD.on && DD.phase !== "end" && !DD.panel);
  $("gsCin").classList.toggle("live", CIN.on && !CIN.panel);
  $("gsPiano").classList.toggle("live", PN.liveAt > Date.now() - 15000 && !PN.open);
  $("moreSheet").classList.remove("open"); $("gamesSheet").classList.add("open"); $("moreBtn").classList.add("on");
};
// 🎮 c'è un gioco in corso che non stai guardando? notifica in alto + pallino verde sul pulsante del menu.
//    💬 messaggi non letti in chat → pallino rosso (ha la precedenza)
function liveGame() {
  const G = [
    [typeof CIN !== "undefined" && CIN.on && !CIN.panel, "cin", CIN?.kind === "tw" ? "🟣" : "🎬", CIN?.kind === "tw" ? "Twitch insieme" : CIN?.kind === "yt" ? "YouTube insieme" : "Modalità cinema", () => cinStart(), CIN?.gid],
    [FP.on && FP.phase !== "end" && !FP.panel, "fp", "🗿", "Faccia di Pietra", () => fpStart(), FP.gid],
    [CV.on && CV.phase !== "end" && !CV.panel, "cv", "🎤", "Choicer Voicer", () => cvStart(), CV.gid],
    [typeof VC !== "undefined" && VC.on && VC.phase !== "end" && !VC.panel, "vc", "🎵", "Valuta la canzone", () => vcStart(), typeof VC !== "undefined" ? VC.gid : ""],
    [typeof DD !== "undefined" && DD.on && DD.phase !== "end" && !DD.panel, "dd", "✏️", "Disegna e indovina", () => ddStart(), DD?.gid],
    [!$("wbBadge").classList.contains("hidden"), "wb", "🖍️", "Lavagna", () => openWB(), "wb"],
    [typeof PN !== "undefined" && PN.liveAt > Date.now() - 15000 && !PN.open, "pn", "🎹", `Piano · ${typeof PN !== "undefined" ? PN.liveBy : ""} sta suonando`, () => pnOpen(), "pn"],
  ];
  const g = G.find(x => x[0]); return g ? { id: g[1], ico: g[2], name: g[3], open: g[4], key: g[1] + ":" + (g[5] || "") } : null;
}
function gameNoteTick() {
  const g = S.inCall ? liveGame() : null;
  const r = $("moreRadar");
  r.classList.toggle("hidden", !S.inCall || (!g && !S.unread));
  r.classList.toggle("red", !!S.unread);
  const show = !!g && S.gnNo !== g.key && !document.querySelector(".more-sheet.open");
  if (show) { $("gnIco").textContent = g.ico; $("gnName").textContent = g.name; S.gnCur = g; }
  $("gameNote").classList.toggle("show", show);
}
$("gameNote").onclick = e => { if (e.target.closest("#gnX")) return; const g = S.gnCur; $("gameNote").classList.remove("show"); if (g) { closeMore(); g.id === "cin" ? g.open() : cinFx(g.open); } };
$("gnX").onclick = e => { e.stopPropagation(); S.gnNo = S.gnCur?.key; $("gameNote").classList.remove("show"); };
setInterval(gameNoteTick, 600);
$("gsBack").onclick = () => { $("gamesSheet").classList.remove("open"); $("moreSheet").classList.add("open"); };
$("gsWB").onclick = () => { closeMore(); openWB(); };
$("gsFP").onclick = () => { closeMore(); cinFx(fpStart); };
$("gsCV").onclick = () => { closeMore(); cinFx(cvStart); };
$("gsDD").onclick = () => { closeMore(); cinFx(ddStart); };
$("gsCin").onclick = () => { closeMore(); cinStart(); };
$("gsPiano").onclick = () => { closeMore(); cinFx(pnOpen); };

/* ---------------- 🗿 FACCIA DI PIETRA (chi ride perde) ----------------
   1. Ognuno sceglie un'immagine e preme "Sono pronto".
   2. Quando sono tutti pronti, ordine a caso: per ognuno si vede NOME e sotto la sua IMMAGINE.
   3. Ogni telefono/PC controlla SOLO la sua persona (microfono + fotocamera, niente esce dal dispositivo):
      se ride, lo dice agli altri. Alla fine: quante volte ha riso ognuno.
   Chi guarda la PROPRIA immagine non viene contato. */
const FP_SHOW = +QS.get("fpms") || 12000;                                   // quanto resta ogni immagine
const FP = { on: false, gid: "", host: "", phase: "", players: new Map(), order: [], idx: -1, myImg: "", laughs: new Map(), byImg: [], panel: false };
const fpSend = (m, only) => sendLive({ t: "fp", gid: FP.gid, ...m }, only);
const fpName = id => id === S.myId ? S.name : (S.peers.get(id)?.name || "Amico");
const fpLook = id => id === S.myId ? S.look : (S.peers.get(id)?.look || defaultLook(fpName(id)));
const fpOkImg = d => typeof d === "string" && d.length < 3000000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(d);
function fpEnsure(id) { if (!FP.players.has(id)) FP.players.set(id, { id, ready: false, spect: false, img: "", parts: [] }); return FP.players.get(id); }
const fpHere = id => id === S.myId || !!S.peers.get(id)?.inCall;
const fpActive = () => [...FP.players.values()].filter(p => !p.spect && fpHere(p.id));
function fpReset(gid, host) {
  clearTimeout(FP.hostT); clearTimeout(FP.dogT); clearTimeout(FP.goT);
  Object.assign(FP, { on: true, gid, host, phase: "pick", players: new Map(), order: [], idx: -1, myImg: "", laughs: new Map(), byImg: [] });
  fpEnsure(S.myId);
  for (const p of S.peers.values()) if (p.inCall && p.name !== "…") fpEnsure(p.id);
}
// avvio io una partita nuova (divento io quello che "dà il via")
function fpStart() {
  if (!S.inCall) return;
  gamePanelFor("fp");
  if (FP.on && FP.phase !== "end") { fpShowPanel(); return; }
  fpReset(Math.random().toString(36).slice(2, 10), S.myId);
  fpSend({ k: "open", host: S.myId });
  fpShowPanel();
}
function fpShowPanel() {
  if (!FP.panel && !CIN.fxBusy) setTimeout(cinFxIn, 0);
  if (S.wb.open) closeWB();
  FP.panel = true; $("gamePanel").classList.add("open"); $("call").classList.add("game-on");
  const me = FP.players.get(S.myId); if (me?.spect && FP.phase === "pick") { me.spect = false; fpSend({ k: "ready", on: false }); }
  fpPaint(); ldStart();
}
function fpHide() { FP.panel = false; $("gamePanel").classList.remove("open"); $("call").classList.remove("game-on"); if (FP.phase !== "show") ldStop(); }
function fpQuit() { clearTimeout(FP.hostT); clearTimeout(FP.dogT); clearTimeout(FP.goT); FP.on = false; fpHide(); ldStop(); }
// chi entra in chiamata mentre si scelgono le immagini viene invitato
setInterval(() => {
  if (!FP.on || FP.host !== S.myId || FP.phase !== "pick") return;
  for (const p of S.peers.values()) if (p.inCall && p.name !== "…" && !FP.players.has(p.id)) { fpEnsure(p.id); fpSend({ k: "open", host: S.myId }, p.id); }
  fpMaybeGo();
}, 3000);

function onFP(info, m) {
  if (!S.inCall || typeof m.gid !== "string") return;
  if (m.k === "open") {
    if (FP.on && FP.gid === m.gid) return;
    gamePanelFor("fp");
    fpReset(m.gid, String(m.host || info.id)); fpEnsure(info.id);
    fpSend({ k: "hi" });                                             // eccomi: chi è già pronto mi rimanda la sua immagine
    toast(`🗿 ${info.name} ha avviato Faccia di Pietra!`);
    fpShowPanel(); return;
  }
  if (!FP.on || m.gid !== FP.gid) return;
  const p = fpEnsure(info.id);
  if (m.k === "hi") {
    const me = FP.players.get(S.myId);
    if (me?.ready && me.img) fpSendImg(me.img, info.id);
    if (me) fpSend({ k: "ready", on: !!me.ready, sp: me.spect ? 1 : 0 }, info.id);
    if (FP.phase !== "pick" && FP.host === S.myId) fpSend({ k: "go", order: FP.order, idx: FP.idx }, info.id);
  } else if (m.k === "ready") {
    p.ready = !!m.on; p.spect = !!m.sp; if (!m.on) { p.img = ""; p.parts = []; }
    fpPaint(); fpMaybeGo();
  } else if (m.k === "img") {
    const n = Math.min(80, +m.n || 0), i = +m.i;
    if (!n || !(i >= 0 && i < n) || typeof m.d !== "string") return;
    if (p.parts.length !== n) p.parts = new Array(n).fill(null);
    p.parts[i] = m.d;
    if (p.parts.every(x => x != null)) { const d = p.parts.join(""); p.parts = []; if (fpOkImg(d)) p.img = d; fpPaint(); fpMaybeGo(); }
  } else if (m.k === "go") {
    if (Array.isArray(m.order)) fpGo(m.order.filter(x => typeof x === "string").slice(0, 20), +m.idx >= 0 ? +m.idx : -1);
  } else if (m.k === "show") {
    if (FP.phase === "intro" || FP.phase === "show") fpShow(+m.idx || 0);
  } else if (m.k === "laugh") {
    const n = +m.n || 0, prev = FP.laughs.get(info.id) || 0;
    if (n > prev) { FP.laughs.set(info.id, n); FP.byImg[+m.idx || 0] = (FP.byImg[+m.idx || 0] || 0) + (n - prev); fpLaughPop(info.id); fpPaintScores(); }
  } else if (m.k === "end") {
    if (FP.phase !== "end") fpEnd();
  }
}

// --- scelta dell'immagine ---
async function fpCompress(file) {
  const url = URL.createObjectURL(file);
  try {
    const im = new Image(); im.src = url; await im.decode();
    let max = 1280, q = 0.82, out = "";
    for (let t = 0; t < 5; t++) {
      const sc = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight));
      const cv = document.createElement("canvas"); cv.width = Math.max(1, Math.round(im.naturalWidth * sc)); cv.height = Math.max(1, Math.round(im.naturalHeight * sc));
      const g = cv.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, cv.width, cv.height); g.drawImage(im, 0, 0, cv.width, cv.height);
      out = cv.toDataURL("image/jpeg", q);
      if (out.length < 450000) break;
      max *= 0.75; q -= 0.08;
    }
    return out;
  } finally { URL.revokeObjectURL(url); }
}
function fpSendImg(d, only) {
  const CH = 48000, n = Math.ceil(d.length / CH);
  for (let i = 0; i < n; i++) fpSend({ k: "img", n, i, d: d.slice(i * CH, (i + 1) * CH) }, only);
}
function fpReady(on) {
  const me = fpEnsure(S.myId);
  if (on && !FP.myImg) { toast("Prima scegli un'immagine"); return; }
  me.spect = false; me.ready = on; me.img = on ? FP.myImg : "";
  if (on) fpSendImg(me.img);
  fpSend({ k: "ready", on });
  fpPaint(); fpMaybeGo();
}
function fpSpectate() {
  const me = fpEnsure(S.myId); me.spect = true; me.ready = false; me.img = "";
  fpSend({ k: "ready", on: false, sp: 1 }); fpPaint(); fpMaybeGo();
}
// chi ha avviato la partita dà il via quando sono tutti pronti (e ha ricevuto tutte le immagini)
function fpMaybeGo() {
  if (!FP.on || FP.host !== S.myId || FP.phase !== "pick") return;
  const act = fpActive();
  if (!act.length || !act.every(p => p.ready && p.img)) { clearTimeout(FP.goT); return; }
  clearTimeout(FP.goT);
  FP.goT = setTimeout(() => {
    const a2 = fpActive(); if (FP.phase !== "pick" || !a2.length || !a2.every(p => p.ready && p.img)) return;
    const order = a2.map(p => p.id);
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    fpSend({ k: "go", order }); fpGo(order);
  }, 1200);
}

// --- la partita ---
function fpGo(order, atIdx = -1) {
  if (!order.length) return;
  clearTimeout(FP.dogT);
  FP.order = order; FP.phase = "intro"; FP.laughs = new Map(); FP.byImg = []; LD.count = 0;
  if (!FP.panel) fpShowPanel(); else fpPaint();
  ldStart();
  if (atIdx >= 0) { fpShow(atIdx); return; }
  if (FP.host === S.myId) {
    let i = 0;
    const step = () => {
      if (!FP.on || FP.phase === "end") return;
      if (i < FP.order.length) { fpSend({ k: "show", idx: i }); fpShow(i); i++; FP.hostT = setTimeout(step, FP_SHOW); }
      else { fpSend({ k: "end" }); fpEnd(); }
    };
    FP.hostT = setTimeout(step, 4000);
  } else fpWatchdog(4000 + 5000, 0);
}
// se chi ha avviato la partita sparisce, vado avanti da solo
function fpWatchdog(ms, next) {
  clearTimeout(FP.dogT);
  if (FP.host === S.myId) return;
  FP.dogT = setTimeout(() => { if (!FP.on || FP.phase === "end") return; if (next < FP.order.length) fpShow(next); else fpEnd(); }, ms);
}
function fpShow(idx) {
  if (!FP.on || idx < 0 || idx >= FP.order.length) return;
  FP.phase = "show"; FP.idx = idx;
  fpWatchdog(FP_SHOW + 5000, idx + 1);
  fpPaint();
}
function fpEnd() {
  clearTimeout(FP.hostT); clearTimeout(FP.dogT);
  FP.phase = "end"; ldStop(); fpPaint();
}
function fpOwner() { return FP.order[FP.idx]; }
// una risata MIA (dal rilevatore)
function fpOnLaugh() {
  if (!FP.on) return;
  if (FP.phase === "pick") { const el = $("fpTest"); if (el) { el.textContent = "✅ Risata rilevata! Funziona"; el.classList.add("hit"); clearTimeout(S.fpTT); S.fpTT = setTimeout(() => { el.textContent = fpTestText(); el.classList.remove("hit"); }, 2500); } return; }
  if (FP.phase !== "show" || fpOwner() === S.myId) return;
  const n = (FP.laughs.get(S.myId) || 0) + 1;
  FP.laughs.set(S.myId, n); FP.byImg[FP.idx] = (FP.byImg[FP.idx] || 0) + 1;
  fpSend({ k: "laugh", n, idx: FP.idx });
  fpLaughPop(S.myId); fpPaintScores();
  try { navigator.vibrate?.(80); } catch {}
}
function fpLaughPop(id) {
  if (!FP.panel || FP.phase !== "show") return;
  const el = document.createElement("div"); el.className = "fp-pop";
  el.style.top = `calc(40% + ${$("gamePanel").querySelectorAll(".fp-pop").length * 64}px)`;   // se ridono in tanti, una sotto l'altra
  el.textContent = id === S.myId ? "😂 Hai riso!" : `😂 ${fpName(id)} ha riso!`;
  $("gamePanel").appendChild(el); setTimeout(() => el.remove(), 1700);
}

// --- disegno ---
const fpAv = id => { const L = fpLook(id), ph = photoOf(L); return `<div class="avatar" style="background:${ph ? `center/cover url('${ph}')` : circleCss(L)};color:${L.tColor || "#fff"}">${ph ? "" : esc(L.text || initials(fpName(id)))}</div>`; };
const fpTestText = () => LD.mode === "none" ? "Non riesco a usare né microfono né fotocamera" : `Prova: fai una risata per vedere se ti sento (${LD.mode === "both" ? "🎤 + 📷" : LD.mode === "mic" ? "solo 🎤" : "solo 📷"})`;
function fpChips(withCount) {
  const ids = FP.phase === "pick" ? [...FP.players.keys()].filter(fpHere) : FP.order;
  return ids.map(id => {
    const p = FP.players.get(id) || {};
    const cls = withCount ? "" : p.spect ? " sp" : p.ready ? " ok" : "";
    const tail = withCount ? `<b>😂 ${FP.laughs.get(id) || 0}</b>` : p.spect ? " · guarda" : p.ready ? " ✓" : " · sceglie…";
    return `<span class="fp-chip${cls}">${fpAv(id)}${esc(fpName(id))}${tail}</span>`;
  }).join("");
}
function fpPaintScores() { const el = $("fpScores"); if (el) el.innerHTML = fpChips(true); }
function fpPaint() {
  const g = $("gamePanel"); if (!FP.panel) return;
  const X = `<button class="fp-x" id="fpX" title="Chiudi">✕</button>`;
  if (FP.phase === "pick") {
    const me = FP.players.get(S.myId) || {};
    const act = fpActive(), ready = act.filter(p => p.ready).length;
    g.innerHTML = X + `<div class="fp-card lobby">
      <div class="fp-title">🗿 Faccia di Pietra</div>
      <div class="fp-rules">Scegli un'immagine che fa ridere: si mostrano una alla volta, <b>chi ride perde!</b><br><small>Eco ti ascolta e ti guarda per capire se ridi (niente viene registrato o inviato).</small></div>
      <label class="fp-pick" id="fpPick">${FP.myImg ? `<img src="${FP.myImg}" alt="">` : `<span>📷 Tocca qui per scegliere la tua immagine</span>`}<input type="file" accept="image/*" id="fpFile"></label>
      <div class="fp-src"><button class="fp-btn alt" id="fpGal">🖼️ Galleria</button><button class="fp-btn alt" id="fpShot">📸 Scatta</button></div>
      ${me.ready ? `<button class="fp-btn alt" id="fpUnready">Cambia immagine</button>` : `<button class="fp-btn" id="fpReady" ${FP.myImg ? "" : "disabled"}>✅ Sono pronto</button>`}
      ${me.spect ? "" : `<button class="fp-link" id="fpSpect">Non gioco, guardo e basta</button>`}
      <div class="fp-players">${fpChips(false)}</div>
      <div class="fp-rules">${ready} di ${act.length} pronti${FP.host === S.myId ? "" : ` · la partita parte da sola quando tutti sono pronti`}</div>
      <div class="fp-test" id="fpTest">${fpTestText()}</div>
      <div class="fp-meter" id="fpMeter"></div>
    </div>`;
    const fpUse = async f => { try { FP.myImg = await fpCompress(f); } catch (err) { toast("Questa immagine non riesco ad aprirla"); } if (me.ready) fpReady(false); fpPaint(); };
    $("fpFile").onchange = e => { const f = e.target.files?.[0]; if (f) fpUse(f); };
    $("fpGal").onclick = () => $("fpFile").click();
    $("fpShot").onclick = () => shotOpen(f => fpUse(f));             // una foto al volo con la fotocamera
    $("fpReady") && ($("fpReady").onclick = () => fpReady(true));
    $("fpUnready") && ($("fpUnready").onclick = () => fpReady(false));
    $("fpSpect") && ($("fpSpect").onclick = () => fpSpectate());
  } else if (FP.phase === "intro") {
    g.innerHTML = X + `<div class="fp-card"><div class="fp-title">Si parte! 🗿</div>
      <div class="fp-rules">L'ordine è: ${FP.order.map((id, i) => `<b>${i + 1}. ${esc(fpName(id))}</b>`).join(" · ")}</div>
      <div class="fp-count" id="fpCount">3</div><div class="fp-rules">Restate seri… 😐</div></div>`;
    let c = 3; clearInterval(S.fpCd); S.fpCd = setInterval(() => { c--; const el = $("fpCount"); if (!el || c <= 0) return clearInterval(S.fpCd); el.textContent = c; }, 1100);
  } else if (FP.phase === "show") {
    const id = fpOwner(), img = FP.players.get(id)?.img;
    const mine = id === S.myId;
    g.innerHTML = X + `<div class="fp-show">
      <div class="fp-name">${esc(fpName(id).toUpperCase())}</div>
      <div class="fp-img">${img ? `<img src="${img}" alt="">` : `<div class="wait">L'immagine sta arrivando…</div>`}</div>
      <div class="fp-bar"><i style="animation-duration:${FP_SHOW}ms"></i></div>
      <div class="fp-foot">${mine ? "È la tua immagine: guarda le facce degli altri 😏" : `Immagine ${FP.idx + 1} di ${FP.order.length} · non ridere! ${LD.mode === "both" ? "🎤📷" : LD.mode === "mic" ? "🎤" : LD.mode === "cam" ? "📷" : ""}`}</div>
      <div class="fp-players" id="fpScores">${fpChips(true)}</div>
    </div>`;
  } else if (FP.phase === "end") {
    const ids = FP.order.slice().sort((a, b) => (FP.laughs.get(a) || 0) - (FP.laughs.get(b) || 0));
    const min = Math.min(...ids.map(id => FP.laughs.get(id) || 0));
    let best = -1, bestN = 0; FP.byImg.forEach((n, i) => { if ((n || 0) > bestN) { bestN = n; best = i; } });
    g.innerHTML = X + `<div class="fp-card">
      <div class="fp-title">Risultati 🗿</div>
      <div class="fp-res">${ids.map(id => { const n = FP.laughs.get(id) || 0, win = n === min;
        return `<div class="fp-row${win ? " win" : ""}">${fpAv(id)}<div class="nm">${esc(fpName(id))}${id === S.myId ? " (tu)" : ""}<small>${win ? "🏆 Faccia di pietra!" : n === 1 ? "ha riso una volta" : `ha riso ${n} volte`}</small></div><div class="n">😂 ${n}</div></div>`; }).join("")}</div>
      ${best >= 0 ? `<div class="fp-fun">🤣 Immagine più divertente: quella di <b>${esc(fpName(FP.order[best]))}</b> (${bestN} ${bestN === 1 ? "risata" : "risate"})</div>` : `<div class="fp-fun">Nessuno ha riso… siete di pietra! 🗿</div>`}
      <div class="fp-btns"><button class="fp-btn alt" id="fpClose">Chiudi</button><button class="fp-btn" id="fpAgain">🔁 Nuovo round</button></div>
    </div>`;
    $("fpClose").onclick = () => fpQuit();
    $("fpAgain").onclick = () => fpStart();
  }
  $("fpX").onclick = () => {
    if (FP.phase === "pick" && !FP.players.get(S.myId)?.spect) fpSpectate();
    if (FP.phase === "end") cinFx(fpQuit); else cinFx(fpHide);
    if (FP.phase !== "end") toast("🗿 La partita continua: la riapri da Giochi");
  };
}

/* ---------------- RILEVATORE DI RISATE ----------------
   Microfono: la risata è fatta di "ha-ha-ha": tanti colpetti di voce corti, a ritmo regolare (3-7 al secondo),
   e tutti uguali tra loro (stessa vocale), spesso con la voce più acuta del solito. Quando parli invece le
   sillabe sono irregolari e cambiano sempre suono. Fotocamera: faccia felice con la bocca aperta.
   Le due cose insieme decidono: se la fotocamera ti vede serio, un rumore "ritmato" non conta. */
const LD = { on: false, mode: "none", count: 0 };
async function ldStart(stream) {
  if (LD.on) return;
  Object.assign(LD, { on: true, hist: [], k: 0, cand: null, lvl: 0, floor: -60, f0hist: [], face: [], faceSeen: 0, lastLaugh: 0, lastAudio: null, mode: "none" });
  const src = stream || S.local;
  // microfono (una copia: funziona anche se ti sei mutato)
  try {
    const tr = src?.getAudioTracks()[0];
    if (tr) {
      const t2 = tr.clone(); t2.enabled = true; LD.atr = t2;
      const ctx = (ensureAudioCtx(), S.audioCtx) || new AudioContext(); LD.ctx = ctx;
      LD.src = ctx.createMediaStreamSource(new MediaStream([t2]));
      LD.an = ctx.createAnalyser(); LD.an.fftSize = 2048; LD.an.smoothingTimeConstant = 0;
      LD.src.connect(LD.an);
      LD.td = new Float32Array(2048); LD.fd = new Float32Array(1024); LD.sr = ctx.sampleRate;
      LD.aT = setInterval(ldAudioTick, 20);
      LD.mode = "mic";
    }
  } catch (e) { log("risate: microfono non disponibile " + e.message); }
  fpPaintTest();
  // fotocamera (se è accesa)
  LD.vsrc = src;
  faceLoad().then(() => { if (LD.on) ldFaceLoop(); }).catch(e => log("risate: riconoscimento volto non disponibile " + (e?.message || e)));
}
function ldStop() {
  if (!LD.on) return;
  LD.on = false; clearInterval(LD.aT); clearTimeout(LD.fT);
  try { LD.src?.disconnect(); } catch (e) {}
  try { LD.atr?.stop(); } catch (e) {}
  if (LD.vid) { LD.vid.srcObject = null; }
}
function fpPaintTest() { const el = $("fpTest"); if (el && !el.classList.contains("hit")) el.textContent = fpTestText(); }

// 16 bande (150-5000 Hz), in dB, centrate: descrivono il "colore" del suono
function ldBands(fd, sr) {
  const out = new Float32Array(16), bin = sr / 2 / fd.length;
  let m = 0;
  for (let b = 0; b < 16; b++) {
    const lo = 150 * Math.pow(5000 / 150, b / 16), hi = 150 * Math.pow(5000 / 150, (b + 1) / 16);
    let s = 0, n = 0;
    for (let k = Math.floor(lo / bin); k <= Math.ceil(hi / bin) && k < fd.length; k++) { s += Math.max(fd[k], -120); n++; }
    out[b] = n ? s / n : -120; m += out[b];
  }
  m /= 16; for (let b = 0; b < 16; b++) out[b] -= m;
  return out;
}
// altezza della voce (autocorrelazione, a metà campioni per risparmiare)
function ldPitch(td, sr) {
  const N = 1024, x = new Float32Array(N); for (let i = 0; i < N; i++) x[i] = td[i * 2];
  const r = sr / 2, minL = Math.floor(r / 600), maxL = Math.floor(r / 85);
  let e0 = 0; for (let i = 0; i < N; i++) e0 += x[i] * x[i];
  if (e0 < 1e-6) return 0;
  let best = 0, bl = 0;
  for (let l = minL; l <= maxL; l++) { let s = 0; for (let i = 0; i < N - l; i++) s += x[i] * x[i + l]; s /= e0; if (s > best) { best = s; bl = l; } }
  return best > 0.45 ? r / bl : 0;
}
function ldAudioTick() {
  const an = LD.an; if (!an) return;
  an.getFloatTimeDomainData(LD.td);
  let s = 0; for (let i = 0; i < LD.td.length; i++) s += LD.td[i] * LD.td[i];
  const db = 10 * Math.log10(s / LD.td.length + 1e-12), t = performance.now();
  LD.floor = db < LD.floor ? LD.floor * 0.7 + db * 0.3 : LD.floor + 0.03;          // rumore di fondo
  LD.lvl = db - LD.floor;
  let spec = null, f0 = 0;
  if (db > Math.max(LD.floor + 8, -60)) { an.getFloatFrequencyData(LD.fd); spec = ldBands(LD.fd, LD.sr); f0 = ldPitch(LD.td, LD.sr); }
  LD.hist.push({ t, db, spec, f0 });
  while (LD.hist.length && t - LD.hist[0].t > 3200) LD.hist.shift();
  if (f0 && !LD.lastAudio && (LD.k % 4 === 0)) { LD.f0hist.push(f0); if (LD.f0hist.length > 400) LD.f0hist.shift(); }   // com'è la tua voce di solito
  if (++LD.k % 5 === 0) ldAnalyze();                                                    // ogni 100 ms
  ldDecide();
}
const ldMed = a => { if (!a.length) return 0; const b = a.slice().sort((x, y) => x - y); return b[b.length >> 1]; };
const ldCos = (a, b) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / (Math.sqrt(na * nb) + 1e-9); };
// cerca i "colpi" della risata: picchi di volume a ritmo regolare (ha-ha-ha), anche se tra uno e l'altro la voce non si spegne del tutto
function ldAnalyze() {
  const H = LD.hist, n = H.length, now = performance.now(); if (n < 25) return;
  const e = H.map((h, i) => (H[Math.max(0, i - 1)].db + 2 * h.db + H[Math.min(n - 1, i + 1)].db) / 4);
  const peaks = [];
  for (let i = 2; i < n - 2; i++) {
    if (!(e[i] >= e[i - 1] && e[i] >= e[i + 1] && e[i] >= e[i - 2] && e[i] >= e[i + 2])) continue;
    if (e[i] < LD.floor + 12) continue;
    let lmin = e[i], rmin = e[i];
    for (let j = i - 1; j >= Math.max(0, i - 14); j--) lmin = Math.min(lmin, e[j]);
    for (let j = i + 1; j <= Math.min(n - 1, i + 14); j++) rmin = Math.min(rmin, e[j]);
    if (e[i] - lmin < 4.5 || e[i] - rmin < 3) continue;                                 // dev'esserci un "buco" prima e dopo
    let sp = null; const f0s = [];
    for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) { if (!sp && H[j].spec) sp = H[j].spec; if (H[j].f0) f0s.push(H[j].f0); }
    const pk = { t: H[i].t, e: e[i], spec: sp, f0: ldMed(f0s), voiced: f0s.length > 0 };
    const last = peaks[peaks.length - 1];
    if (last && pk.t - last.t < 110) { if (pk.e > last.e) peaks[peaks.length - 1] = pk; continue; }
    peaks.push(pk);
  }
  if (!peaks.length || now - peaks[peaks.length - 1].t > 700) { LD.cand = null; return; }
  const chain = [peaks[peaks.length - 1]];
  for (let i = peaks.length - 2; i >= 0; i--) { const d = chain[0].t - peaks[i].t; if (d < 110 || d > 520) break; chain.unshift(peaks[i]); }
  if (chain.length < 2) { LD.cand = null; return; }
  const iv = []; for (let i = 1; i < chain.length; i++) iv.push(chain[i].t - chain[i - 1].t);
  const m = iv.reduce((a, b) => a + b, 0) / iv.length;
  const cv = iv.length > 1 ? Math.sqrt(iv.reduce((a, b) => a + (b - m) ** 2, 0) / iv.length) / m : 0.3;
  let sim = 0, ns = 0; for (let i = 1; i < chain.length; i++) if (chain[i].spec && chain[i - 1].spec) { sim += ldCos(chain[i].spec, chain[i - 1].spec); ns++; }
  sim = ns ? sim / ns : 0;
  const voiced = chain.filter(p => p.voiced).length / chain.length;
  const base = LD.f0hist.length > 30 ? ldMed(LD.f0hist) : 0, f0 = ldMed(chain.map(p => p.f0).filter(Boolean));
  const high = base && f0 ? Math.max(0, Math.min(1, (f0 / base - 1) / 0.3)) : 0.5;
  const clip = v => Math.max(0, Math.min(1, v));
  // ridendo la voce sale (più acuta di quando parli) e i colpi sono tutti uguali: sono le due cose che contano di più
  const score = 0.33 * clip((sim - 0.6) / 0.32) + 0.22 * clip(1 - cv / 0.6) + 0.3 * high + 0.15 * clip((chain.length - 2) / 3);
  LD.cand = { t: now, n: chain.length, score, sim, cv, m, voiced, high };
  if (chain.length >= 3 && m >= 110 && m <= 450 && sim >= 0.55 && cv <= 0.62 && voiced >= 0.2 && (high >= 0.25 || sim >= 0.85) && score >= 0.45) LD.lastAudio = { t: now, score, n: chain.length };
}
function ldLearn() {}

// decisione finale: microfono + fotocamera
function ldDecide() {
  const t = performance.now();
  const faceOk = t - LD.faceSeen < 1500;
  const recent = LD.face.filter(f => t - f.t < 1800);
  const maxHappy = recent.reduce((a, f) => Math.max(a, f.happy), 0);
  let why = "";
  const A = LD.lastAudio && t - LD.lastAudio.t < 800 ? LD.lastAudio : null;
  if (A) {
    if (!faceOk) { if (A.score >= 0.64) why = "voce"; }                               // non ti vedo: decide il microfono (più severo)
    else if (maxHappy >= 0.3 || A.score >= 0.8) why = "voce+faccia";                   // ti vedo: ci vuole anche la faccia da risata
  }
  // faccia molto felice e voce che "sobbalza" anche poco
  if (!why && faceOk && maxHappy >= 0.6 && LD.cand && t - LD.cand.t < 900 && LD.cand.n >= 2) why = "faccia+voce";
  // risata muta: faccia felice con la bocca aperta (basta poco: sul telefono la fotocamera "guarda" più lentamente)
  const big = recent.filter(f => f.happy >= 0.7 && f.open >= 0.09);
  if (!why && faceOk && big.length >= 1 && t - big[big.length - 1].t < 900 && (big.length >= 2 || big[0].happy >= 0.9)) why = "faccia";
  // sorriso enorme che dura (in "chi ride perde" conta anche quello)
  const grin = LD.face.filter(f => t - f.t < 1600 && f.happy >= 0.93);
  if (!why && faceOk && grin.length >= 2 && grin[grin.length - 1].t - grin[0].t >= 600) why = "sorriso";
  if (!why) return;
  LD.lastAudio = null;
  const fresh = t - LD.lastLaugh > 2500;            // una risata lunga conta una volta sola
  LD.lastLaugh = t;
  if (fresh) {
    LD.count++;
    const c = LD.cand;
    log(`risate: SÌ (${why}) · colpi ${c?.n || 0} ritmo ${c ? Math.round(c.m) : 0}ms cv ${c?.cv?.toFixed(2)} uguali ${c?.sim?.toFixed(2)} acuta ${c?.high?.toFixed(2)} punteggio ${c?.score?.toFixed(2)} · felice ${maxHappy.toFixed(2)}`);
    fpOnLaugh();
  }
}
// ogni secondo, mentre si gioca, scrivo nel registro cosa sente/vede (serve per regolarlo)
setInterval(() => {
  if (!LD.on || !LD.cand || performance.now() - LD.cand.t > 1000) return;
  const c = LD.cand, f = LD.face[LD.face.length - 1];
  log(`risate: forse? colpi ${c.n} ritmo ${Math.round(c.m)}ms cv ${c.cv.toFixed(2)} uguali ${c.sim.toFixed(2)} voce ${c.voiced.toFixed(2)} acuta ${c.high.toFixed(2)} punteggio ${c.score.toFixed(2)} · felice ${f && performance.now() - f.t < 1500 ? f.happy.toFixed(2) + " bocca " + f.open.toFixed(2) : "non ti vedo"}`);
}, 1000);

// riconoscimento del volto (face-api, caricato solo quando serve)
const loadScript = src => new Promise((ok, ko) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => ko(new Error("non trovo " + src)); document.head.appendChild(s); });
let faceReady = null;
function faceLoad() {
  return faceReady ||= (async () => {
    if (!window.faceapi) await loadScript("lib/face-api.js");
    if (!window.ECO_FACE) await loadScript("lib/eco-faccia.js");
    const tf = faceapi.tf;
    try { await tf.setBackend("webgl"); } catch (e) { await tf.setBackend("cpu"); }
    await tf.ready();
    for (const [net, k] of [[faceapi.nets.tinyFaceDetector, "tiny"], [faceapi.nets.faceLandmark68TinyNet, "lm"], [faceapi.nets.faceExpressionNet, "ex"]]) {
      const d = ECO_FACE[k];
      await net.loadFromWeightMap(tf.io.decodeWeights(unb64(d.b).buffer, d.m));
    }
    LD.opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.45 });
  })();
}
async function ldFaceLoop() {
  if (!LD.on) return;
  const t0 = performance.now();
  try {
    const vt = LD.vsrc?.getVideoTracks()[0];
    const camOn = !!vt && vt.readyState === "live" && vt.enabled && (LD.vsrc !== S.local || (S.cam && !S.noCamera));
    if (camOn) {
      if (!LD.vid) { LD.vid = document.createElement("video"); LD.vid.muted = true; LD.vid.playsInline = true; }
      if (LD.vid.srcObject?.getVideoTracks()[0] !== vt) { LD.vid.srcObject = new MediaStream([vt]); LD.vid.play().catch(() => {}); }
      if (LD.vid.readyState >= 2) {
        const r = await faceapi.detectSingleFace(LD.vid, LD.opts).withFaceLandmarks(true).withFaceExpressions();
        if (r) {
          const p = r.landmarks.positions, d = (a, b) => Math.hypot(p[a].x - p[b].x, p[a].y - p[b].y);
          LD.face.push({ t: performance.now(), happy: r.expressions.happy, open: d(62, 66) / (d(48, 54) + 1e-6) });
          if (LD.face.length > 30) LD.face.shift();
          LD.faceSeen = performance.now();
          ldDecide();
        }
      }
    }
    const m = (LD.an ? "mic" : "") + (camOn ? "cam" : "");
    const mode = m === "miccam" ? "both" : m || "none";
    if (mode !== LD.mode) { LD.mode = mode; fpPaintTest(); }
  } catch (e) { }
  LD.fT = setTimeout(ldFaceLoop, Math.max(60, 200 - (performance.now() - t0)));   // circa 5 volte al secondo
}

// prova del rilevatore: quanto ti sento e quanto sorridi, in diretta
setInterval(() => {
  const el = $("fpMeter"); if (!el || !LD.on || FP.phase !== "pick") return;
  const lv = Math.max(0, Math.min(1, (LD.lvl || 0) / 35)), f = LD.face[LD.face.length - 1], seen = f && performance.now() - f.t < 1500;
  el.innerHTML = `<span>🎤</span><i><b style="width:${Math.round(lv * 100)}%"></b></i><span>📷 ${seen ? (f.happy >= 0.6 ? "😄" : "😐") + " " + Math.round(f.happy * 100) + "%" : LD.mode === "both" || LD.mode === "cam" ? "cerco la faccia…" : "spenta"}</span>`;
}, 150);

// audio del PC insieme allo schermo: lo mescolo nell'audio che mando (come la soundboard), senza farlo risuonare da me
function shareAudioOn(at) {
  const m = sbMixer(); if (!m) return;
  try { S.shareAudSrc = m.ctx.createMediaStreamSource(new MediaStream([at])); S.shareAudSrc.connect(m.dest); } catch (e) { return; }
  S.shareAud = at; if (!S.sbOn) sbRoute(true);
  toast("🔊 Gli altri sentono anche l'audio del PC");
}
function shareAudioOff() {
  if (!S.shareAud) return;
  try { S.shareAudSrc?.disconnect(); } catch (e) {}
  try { S.shareAud.stop(); } catch (e) {}
  S.shareAud = null; S.shareAudSrc = null;
  if (!S.sbPlaying.size && S.sbOn) sbRoute(false);
}

/* ---------------- ✏️ DISEGNA E INDOVINA (tipo skribbl.io) ----------------
   Un solo giro: tutti disegnano una volta, in ordine a caso.
   Chi disegna sceglie 1 parola tra 3; gli altri vedono i trattini e scrivono le risposte.
   Chi indovina per primo prende più punti (e più sei veloce, più punti). Chi disegna prende punti per ogni amico che indovina.
   Chi ha avviato il gioco fa da "arbitro": tiene il tempo, conta i punti e passa il turno. */
const DD_WORDS = ["gatto","cane","pizza","sole","luna","casa","albero","macchina","bicicletta","aereo","nave","treno","pesce","banana","mela","gelato","torta","cappello","occhiali","scarpa",
  "orologio","telefono","computer","chitarra","pianoforte","tamburo","pallone","porta","finestra","letto","sedia","tavolo","lampada","ombrello","fiore","montagna","spiaggia","vulcano","nuvola","pioggia",
  "neve","arcobaleno","stella","razzo","astronauta","robot","fantasma","drago","unicorno","dinosauro","serpente","ragno","farfalla","ape","elefante","giraffa","leone","coniglio","pinguino","balena",
  "squalo","tartaruga","polpo","granchio","gallina","mucca","maiale","cavallo","scimmia","orso","volpe","gufo","pappagallo","zebra","canguro","coccodrillo","rana","lumaca","topo","pipistrello",
  "panino","hamburger","spaghetti","uovo","formaggio","carota","pomodoro","fragola","anguria","ananas","ciambella","biscotto","caffè","latte","pane","patatine","popcorn","caramella","cioccolato","limone",
  "re","regina","pirata","ninja","cowboy","mago","strega","zombie","vampiro","sirena","calciatore","dottore","pompiere","poliziotto","cuoco","pagliaccio","fantino","sub","cuffie","microfono",
  "televisione","videogioco","joystick","telecomando","batteria","lampadina","chiave","lucchetto","forbici","matita","libro","zaino","scuola","lavagna","compiti","sveglia","specchio","spazzolino","doccia","vasca",
  "tenda","fuoco","campeggio","barca","faro","ponte","castello","piramide","torre","semaforo","autobus","elicottero","moto","skateboard","monopattino","sci","piscina","tuffo","calcio","basket",
  "corona","spada","scudo","tesoro","mappa","bussola","ancora","cactus","foglia","fungo","ragnatela","scheletro","cervello","cuore","occhio","naso","bocca","dente","mano","piede",
  "pupazzo di neve","babbo natale","albero di natale","zucca","regalo","palloncino","candela","fuochi d'artificio","selfie","emoji"];
const DD = { on: false, gid: "", host: "", phase: "", players: new Map(), order: [], ti: -1, drawer: "", word: "", mask: [], choices: [], guessed: new Map(), pts: new Map(), strokes: [], sids: new Map(), chat: [], dur: 80, panel: false };
const ddSend = (m, only) => sendLive({ t: "dd", gid: DD.gid, ...m }, only);
const ddName = id => id === S.myId ? (S.name || "Tu") : S.peers.get(id)?.name || "Amico";
const ddNorm = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
function ddLev(a, b) { const m = a.length, n = b.length; if (Math.abs(m - n) > 2) return 9; let p = Array.from({ length: n + 1 }, (_, j) => j); for (let i = 1; i <= m; i++) { const q = [i]; for (let j = 1; j <= n; j++) q[j] = Math.min(p[j] + 1, q[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = q; } return p[n]; }
function ddEnsure(id) { if (!DD.players.has(id)) DD.players.set(id, { id }); if (!DD.pts.has(id)) DD.pts.set(id, 0); }
function ddReset(gid, host) {
  clearInterval(DD.hostT); clearTimeout(DD.pickT); clearTimeout(DD.nextT);
  Object.assign(DD, { on: true, gid, host, phase: "lobby", players: new Map(), order: [], ti: -1, drawer: "", word: "", mask: [], choices: [], guessed: new Map(), pts: new Map(), strokes: [], sids: new Map(), chat: [], lay: "" });
  ddEnsure(S.myId);
  for (const p of S.peers.values()) if (p.inCall && p.name !== "…") ddEnsure(p.id);
}
function ddStart() {
  if (!S.inCall) return;
  if (DD.on && DD.phase !== "end") { ddShowPanel(); return; }
  gamePanelFor("dd");
  ddReset(Math.random().toString(36).slice(2, 10), S.myId);
  ddSend({ k: "open", host: S.myId });
  ddShowPanel();
}
function ddShowPanel() { if (!DD.panel && !CIN.fxBusy) setTimeout(cinFxIn, 0); gamePanelFor("dd"); DD.panel = true; DD.lay = ""; $("gamePanel").classList.add("open"); $("call").classList.add("game-on"); ddPaint(); }
function ddHide() { DD.panel = false; $("gamePanel").classList.remove("open"); $("call").classList.remove("game-on"); }
function ddQuit() { clearInterval(DD.hostT); clearTimeout(DD.pickT); clearTimeout(DD.nextT); DD.on = false; ddHide(); }
// l'arbitro aggiunge chi entra in chiamata mentre si è ancora nella sala d'attesa
setInterval(() => {
  if (!DD.on || DD.host !== S.myId || DD.phase !== "lobby") return;
  for (const p of S.peers.values()) if (p.inCall && p.name !== "…" && !DD.players.has(p.id)) { ddEnsure(p.id); ddSend({ k: "open", host: S.myId }, p.id); }
  ddSend({ k: "pl", ids: [...DD.players.keys()] }); if (DD.panel) ddPaintSide();
}, 3000);

function onDD(info, m) {
  if (!S.inCall || typeof m.gid !== "string") return;
  if (m.k === "open") {
    if (DD.on && DD.gid === m.gid) return;
    // due partite aperte insieme (es. premuto in due nello stesso momento): restiamo tutti in UNA sola
    if (DD.on && DD.phase !== "end") {
      const mineGoing = DD.phase !== "lobby", theirsGoing = !!m.st;
      const keepMine = mineGoing && !theirsGoing ? true : theirsGoing && !mineGoing ? false : DD.gid < m.gid;
      if (keepMine) { ddSend({ k: "open", host: DD.host, st: DD.phase !== "lobby" ? 1 : 0 }, info.id); return; }
    }
    gamePanelFor("dd"); ddReset(m.gid, String(m.host || info.id)); ddEnsure(info.id);
    ddSend({ k: "hi" });
    toast(`✏️ ${info.name} ha avviato Disegna e indovina!`);
    ddShowPanel(); return;
  }
  if (!DD.on || m.gid !== DD.gid) return;
  const ti = +m.ti;
  if (m.k === "hi") { ddEnsure(info.id); if (DD.host === S.myId) ddSend({ k: "pl", ids: [...DD.players.keys()] }); if (DD.panel) ddPaintSide(); }
  else if (m.k === "pl" && info.id === DD.host) { for (const id of m.ids || []) ddEnsure(String(id)); if (DD.panel) ddPaintSide(); }
  else if (m.k === "turn" && info.id === DD.host) { DD.order = (m.order || []).map(String); for (const id of DD.order) ddEnsure(id); ddTurn(ti, String(m.drawer)); }
  else if (m.k === "word" && ti === DD.ti && info.id === DD.drawer) ddGo(String(m.w || "").slice(0, 40), +m.dur || 80);
  else if (m.k === "hint" && ti === DD.ti && info.id === DD.host) { const i = +m.i; if (DD.mask[i] === "_") { DD.mask[i] = DD.word[i] || "_"; ddPaintWord(); } }
  else if (m.k === "st" && ti === DD.ti && info.id === DD.drawer) ddStroke(m);
  else if (m.k === "clr" && ti === DD.ti && info.id === DD.drawer) { DD.strokes = []; DD.sids.clear(); ddRedraw(); }
  else if (m.k === "msg" && ti === DD.ti) ddChat(info.id, String(m.x || "").slice(0, 60));
  else if (m.k === "got" && ti === DD.ti) { if (DD.host === S.myId) ddHostGot(info.id); }
  else if (m.k === "sc" && info.id === DD.host) ddScores(m);
  else if (m.k === "end" && ti === DD.ti && info.id === DD.host) ddEnd(String(m.w || ""), m.g || {});
  else if (m.k === "fin" && info.id === DD.host) ddFin(m.tot || {});
}

// --- l'arbitro ---
function ddBegin() {
  if (DD.host !== S.myId || DD.phase !== "lobby") return;
  const ids = [...DD.players.keys()].filter(fpHere);
  if (ids.length < 2) { toast("Serve almeno un altro amico in chiamata"); return; }
  DD.order = ids.sort(() => Math.random() - 0.5);
  ddHostTurn(0);
  clearInterval(DD.hostT); DD.hostT = setInterval(ddHostTick, 500);
}
function ddHostTurn(ti) {
  if (ti >= DD.order.length) { const tot = Object.fromEntries(DD.pts); ddSend({ k: "fin", tot }); ddFin(tot); clearInterval(DD.hostT); return; }
  const drawer = DD.order[ti];
  if (!fpHere(drawer)) { ddHostTurn(ti + 1); return; }                       // è uscito: salto il suo turno
  ddSend({ k: "turn", ti, drawer, order: DD.order }); ddTurn(ti, drawer);
  DD.hostPickBy = Date.now() + 22000;
}
function ddHostTick() {
  if (!DD.on || DD.host !== S.myId) { clearInterval(DD.hostT); return; }
  const now = Date.now();
  if (DD.phase === "choose" && now > DD.hostPickBy) ddHostEnd();               // non ha scelto: turno saltato
  if (DD.phase !== "draw") return;
  if (!fpHere(DD.drawer)) { ddHostEnd(); return; }
  const left = DD.until - now, frac = 1 - left / (DD.dur * 1000);
  // aiutini: a metà tempo e a 3/4 scopro una lettera
  for (const [f, k] of [[0.5, "h1"], [0.75, "h2"]]) if (frac >= f && !DD[k]) {
    DD[k] = true; const free = DD.mask.map((c, i) => c === "_" ? i : -1).filter(i => i >= 0);
    if (free.length > 2) { const i = free[Math.floor(Math.random() * free.length)]; ddSend({ k: "hint", ti: DD.ti, i }); DD.mask[i] = DD.word[i]; ddPaintWord(); }
  }
  const guessers = DD.order.filter(id => id !== DD.drawer && fpHere(id));
  if (left <= 0 || (guessers.length && guessers.every(id => DD.guessed.has(id)))) ddHostEnd();
}
function ddHostGot(id) {
  if (DD.phase !== "draw" || id === DD.drawer || DD.guessed.has(id)) return;
  const rank = DD.guessed.size, left = Math.max(0, DD.until - Date.now()) / (DD.dur * 1000);
  const p = Math.max(60, 300 - rank * 70) + Math.round(150 * left);         // il primo prende di più, e più sei veloce più prendi
  DD.guessed.set(id, p); DD.pts.set(id, (DD.pts.get(id) || 0) + p);
  DD.pts.set(DD.drawer, (DD.pts.get(DD.drawer) || 0) + 50);                  // chi disegna: 50 per ogni amico che indovina
  const m = { k: "sc", ti: DD.ti, tot: Object.fromEntries(DD.pts), g: Object.fromEntries(DD.guessed), who: id };
  ddSend(m); ddScores(m);
}
function ddHostEnd() {
  if (DD.phase !== "draw" && DD.phase !== "choose") return;
  const g = Object.fromEntries(DD.guessed); if (DD.guessed.size) g[DD.drawer] = DD.guessed.size * 50;
  ddSend({ k: "end", ti: DD.ti, w: DD.word || "", g }); ddEnd(DD.word || "", g);
  clearTimeout(DD.nextT); DD.nextT = setTimeout(() => ddHostTurn(DD.ti + 1), 5500);
}

// --- per tutti ---
function ddTurn(ti, drawer) {
  clearTimeout(DD.pickT);
  Object.assign(DD, { phase: "choose", ti, drawer, word: "", mask: [], choices: [], guessed: new Map(), strokes: [], sids: new Map(), chat: [], h1: false, h2: false, gained: null });
  if (drawer === S.myId) {
    const pool = [...DD_WORDS]; DD.choices = [];
    while (DD.choices.length < 3) DD.choices.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    DD.pickT = setTimeout(() => { if (DD.phase === "choose" && DD.drawer === S.myId) ddPick(DD.choices[0]); }, 15000);
  }
  if (!DD.panel) ddShowPanel(); else ddPaint();
}
function ddPick(w) {
  if (DD.phase !== "choose" || DD.drawer !== S.myId) return;
  clearTimeout(DD.pickT);
  ddSend({ k: "word", ti: DD.ti, w, dur: DD.dur }); ddGo(w, DD.dur);
}
function ddGo(w, dur) {
  DD.word = w; DD.dur = dur; DD.until = Date.now() + dur * 1000; DD.phase = "draw";
  DD.mask = [...w].map(c => c === " " ? " " : c === "'" ? "'" : "_");
  ddPaint();
}
function ddScores(m) {
  for (const [id, v] of Object.entries(m.tot || {})) DD.pts.set(id, +v || 0);
  for (const [id, v] of Object.entries(m.g || {})) DD.guessed.set(id, +v || 0);
  if (m.who) { ddChat(m.who, "", true, DD.guessed.get(m.who)); if (m.who === S.myId) toast(`🎉 Indovinato! +${DD.guessed.get(S.myId)} punti`); }
  ddPaintSide(); ddPaintInput();
}
function ddEnd(w, g) { DD.phase = "reveal"; DD.word = w; DD.gained = g; ddPaint(); }
function ddFin(tot) { for (const [id, v] of Object.entries(tot)) DD.pts.set(id, +v || 0); DD.phase = "end"; clearInterval(DD.hostT); if (!DD.panel) ddShowPanel(); else ddPaint(); }
// una risposta sbagliata ma "vicina" alla parola (una o due lettere di differenza)
function ddClose(x) {
  const a = ddNorm(x), b = ddNorm(DD.word); if (!a || !b || a === b) return false;
  return b.length > 3 && ddLev(a, b) <= (b.length > 6 ? 2 : 1);
}
function ddChat(id, x, got, pts) {
  const c = { id, x, got, pts, close: !got && ddClose(x) };
  DD.chat.push(c); if (DD.chat.length > 40) DD.chat.shift();
  ddChatRow(c);
}
function ddChatRow(c) {
  const box = $("ddChat"); if (!box) return;
  const d = document.createElement("div"); d.className = "dd-msg" + (c.got ? " got" : c.close ? " close" : "");
  if (c.got) d.textContent = `✅ ${ddName(c.id)} ha indovinato la parola${c.pts ? ` (+${c.pts})` : ""}`;
  else { const b = document.createElement("b"); b.textContent = ddName(c.id) + ": "; d.append(b, c.x); }
  box.appendChild(d); box.scrollTop = box.scrollHeight;
}
function ddGuess() {
  const inp = $("ddIn"); if (!inp) return;
  const raw = inp.value.trim(); inp.value = ""; if (!raw || DD.phase !== "draw" || DD.drawer === S.myId || DD.guessed.has(S.myId)) return;
  const a = ddNorm(raw), b = ddNorm(DD.word);
  if (a === b) { ddSend({ k: "got", ti: DD.ti }); if (DD.host === S.myId) ddHostGot(S.myId); inp.blur(); return; }
  if (b.length > 3 && ddLev(a, b) === 1) toast("🔥 Quasi! Ci sei vicino");
  ddSend({ k: "msg", ti: DD.ti, x: raw.slice(0, 60) }); ddChat(S.myId, raw.slice(0, 60));
}

// --- il disegno ---
const DD_COLORS = ["#111111", "#ffffff", "#9ca3af", "#ef4444", "#f97316", "#facc15", "#22c55e", "#3b82f6", "#8b5cf6", "#ec4899", "#8b5a2b", "#0ea5e9"];
function ddCanvasFit() {
  const cv = $("ddCv"), area = $("ddArea"); if (!cv || !area) return;
  const r = area.getBoundingClientRect(); if (!r.width || !r.height) return;
  // stessa forma su ogni telefono e PC (quella della Lavagna): si ingrandisce o rimpicciolisce, ma non si stira mai
  let w = r.width, h = w / WB_RATIO; if (h > r.height) { h = r.height; w = h * WB_RATIO; }
  const bd = $("ddPaper"); bd.style.width = Math.floor(w) + "px"; bd.style.height = Math.floor(h) + "px";
  const dpr = devicePixelRatio || 1, W = Math.round(w * dpr), H = Math.round(h * dpr);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; ddRedraw(); }
}
function ddLine(g, cv, s, from) {
  const W = cv.width, H = cv.height, p = s.p;
  g.strokeStyle = s.c; g.lineWidth = s.w / 1000 * W; g.lineCap = g.lineJoin = "round";
  g.beginPath();
  const st = Math.max(0, from - 2); g.moveTo(p[st] / 1000 * W, p[st + 1] / 1000 * H);
  if (p.length === 2) g.lineTo(p[0] / 1000 * W + 0.01, p[1] / 1000 * H);
  for (let i = st + 2; i < p.length; i += 2) g.lineTo(p[i] / 1000 * W, p[i + 1] / 1000 * H);
  g.stroke();
}
function ddRedraw() {
  const cv = $("ddCv"); if (!cv) return;
  const g = cv.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, cv.width, cv.height);
  for (const s of DD.strokes) ddLine(g, cv, s, 0);
}
function ddStroke(m) {
  const p = (m.p || []).map(v => Math.max(0, Math.min(1000, +v || 0))); if (!p.length) return;
  let s = DD.sids.get(m.sid);
  if (!s) { s = { c: /^#[0-9a-f]{6}$/i.test(m.c) ? m.c : "#111111", w: Math.max(2, Math.min(80, +m.w || 8)), p: [] }; DD.sids.set(m.sid, s); DD.strokes.push(s); }
  const from = s.p.length; s.p.push(...p);
  const cv = $("ddCv"); if (cv) ddLine(cv.getContext("2d"), cv, s, from);
}
function ddDrawSetup() {
  const cv = $("ddCv"); if (!cv) return;
  ddCanvasFit();
  if (DD.drawer !== S.myId || DD.phase !== "draw") return;
  let cur = null, q = [];
  const pt = e => { const r = cv.getBoundingClientRect(); return [Math.round((e.clientX - r.left) / r.width * 1000), Math.round((e.clientY - r.top) / r.height * 1000)]; };
  const flush = () => { if (cur && q.length) { ddSend({ k: "st", ti: DD.ti, sid: cur.sid, c: cur.c, w: cur.w, p: q }); q = []; } };
  cv.onpointerdown = e => {
    e.preventDefault(); cv.setPointerCapture(e.pointerId);
    const sid = Math.random().toString(36).slice(2, 8), c = DD.tool === "er" ? "#ffffff" : DD.col, w = DD.tool === "er" ? DD.size * 3 : DD.size;
    cur = { sid, c, w }; const p = pt(e); q = [...p];
    ddStroke({ sid, c, w, p });
    clearInterval(DD.flushT); DD.flushT = setInterval(flush, 60);
  };
  cv.onpointermove = e => { if (!cur) return; const p = pt(e); q.push(...p); ddStroke({ sid: cur.sid, p }); };
  const up = () => { if (!cur) return; flush(); clearInterval(DD.flushT); cur = null; };
  cv.onpointerup = up; cv.onpointercancel = up; cv.onpointerleave = up;
}
DD.col = "#111111"; DD.size = 8; DD.tool = "pen";

// --- disegno della finestra ---
function ddPaint() {
  if (!DD.panel) return;
  const g = $("gamePanel"), meDraw = DD.drawer === S.myId;
  const X = `<button class="fp-x" id="ddX" title="Chiudi">✕</button>`;
  const lay = `${DD.phase}|${DD.ti}|${meDraw}`;
  if (DD.lay !== lay) {
    DD.lay = lay;
    if (DD.phase === "lobby") {
      g.innerHTML = X + `<div class="fp-card"><div class="fp-title">✏️ Disegna e indovina</div>
        <div class="fp-rules">Tutti disegnano una volta. Chi disegna sceglie una parola tra 3, gli altri scrivono le risposte: <b>chi indovina per primo prende più punti!</b> Chi disegna prende punti per ogni amico che indovina.</div>
        <div class="dd-side" id="ddSide"></div>
        ${DD.host === S.myId ? `<button class="fp-btn" id="ddGo">▶ Inizia</button>` : `<div class="fp-wait">Aspettiamo che ${esc(ddName(DD.host))} inizi…</div>`}</div>`;
      $("ddGo") && ($("ddGo").onclick = ddBegin);
    } else if (DD.phase === "end") {
      const L = [...DD.pts].filter(([id]) => DD.players.has(id)).sort((a, b) => b[1] - a[1]);
      g.innerHTML = X + `<div class="fp-card"><div class="fp-title">🏆 Classifica</div>
        ${L.length ? `<div class="dd-win">${esc(ddName(L[0][0]))} ha vinto con ${L[0][1]} punti!</div>` : ""}
        <div class="dd-rank">${L.map(([id, v], i) => `<div class="${id === S.myId ? "me" : ""}"><span>${["🥇", "🥈", "🥉"][i] || i + 1 + "."}</span><b>${esc(ddName(id))}</b><i>${v}</i></div>`).join("")}</div>
        <button class="fp-btn" id="ddAgain">🔁 Un'altra partita</button></div>`;
      $("ddAgain").onclick = () => { DD.on = false; ddStart(); };
    } else {
      const choosing = DD.phase === "choose";
      const chatBox = `<div class="dd-chat" id="ddChat"></div>` + (meDraw ? "" : `<div class="dd-in" id="ddInBox"><input id="ddIn" placeholder="Scrivi la parola…" maxlength="60" autocomplete="off" enterkeyhint="send"><button class="dd-send" id="ddSendBtn" title="Invia"><svg viewBox="0 0 24 24"><path d="M22 2 11 13"/><path d="m22 2-7 20-4-9-9-4z"/></svg></button></div>`);
      g.innerHTML = X + `<div class="dd${choosing ? " choosing" : ""}">
        <div class="dd-bar"><b class="wb-title">✏️ Disegna e indovina</b><span class="dd-chip">Turno ${DD.ti + 1}/${DD.order.length}</span><span class="dd-chip">✏️ ${esc(ddName(DD.drawer))}</span><span class="dd-chip dd-time" id="ddTime"></span></div>
        ${choosing ? "" : `<div class="dd-word" id="ddWord"></div>`}
        <div class="dd-main">
          ${choosing
            ? `<div class="dd-area dd-choose">${meDraw ? `<div><b>Cosa disegni?</b><div class="dd-pick">${DD.choices.map(w => `<button data-w="${esc(w)}">${esc(w)}</button>`).join("")}</div><small>Hai 15 secondi per scegliere</small></div>` : `<div class="dd-wait">🤔 <b>${esc(ddName(DD.drawer))}</b> sta scegliendo la parola…</div>`}</div>`
            : `<div class="dd-area" id="ddArea"><div class="wb-board dd-paper" id="ddPaper"><canvas id="ddCv"></canvas><div class="dd-over" id="ddOver"></div></div></div>`}
          <div class="dd-col"><div class="dd-side" id="ddSide"></div>${choosing ? "" : chatBox}</div>
        </div>
        ${meDraw && DD.phase === "draw" ? `<div class="wb-bar dd-tools" id="ddTools"><div class="wb-colors">${DD_COLORS.map(c => `<button class="dd-c${c === DD.col && DD.tool !== "er" ? " sel" : ""}" data-c="${c}" style="background:${c}"></button>`).join("")}</div>
          <div class="wb-sizes">${[4, 8, 16, 30].map(w => `<button class="dd-s${w === DD.size ? " sel" : ""}" data-w="${w}"><i style="width:${Math.max(4, w / 1.6)}px;height:${Math.max(4, w / 1.6)}px"></i></button>`).join("")}</div>
          <button class="wb-tool dd-t${DD.tool === "er" ? " sel" : ""}" id="ddEr" title="Gomma">🧽</button><button class="wb-tool dd-t" id="ddClr" title="Cancella tutto">🗑️</button></div>` : ""}
      </div>`;
      g.querySelectorAll(".dd-choose .dd-pick button").forEach(b => b.onclick = () => ddPick(b.dataset.w));
      if ($("ddIn")) { $("ddIn").onkeydown = e => { if (e.key === "Enter") ddGuess(); }; $("ddSendBtn").onclick = ddGuess; }
      for (const c of DD.chat) ddChatRow(c);
      $("ddTools")?.querySelectorAll(".dd-c").forEach(b => b.onclick = () => { DD.col = b.dataset.c; DD.tool = "pen"; $("ddTools").querySelectorAll(".dd-c,#ddEr").forEach(x => x.classList.toggle("sel", x === b)); });
      $("ddTools")?.querySelectorAll(".dd-s").forEach(b => b.onclick = () => { DD.size = +b.dataset.w; $("ddTools").querySelectorAll(".dd-s").forEach(x => x.classList.toggle("sel", x === b)); });
      if ($("ddEr")) { $("ddEr").onclick = () => { DD.tool = "er"; $("ddTools").querySelectorAll(".dd-c,#ddEr").forEach(x => x.classList.toggle("sel", x.id === "ddEr")); }; $("ddClr").onclick = () => { DD.strokes = []; DD.sids.clear(); ddRedraw(); ddSend({ k: "clr", ti: DD.ti }); }; }
      requestAnimationFrame(() => { ddDrawSetup(); ddRedraw(); });
    }
    $("ddX").onclick = () => { if (DD.phase === "end") cinFx(ddQuit); else { cinFx(ddHide); toast("✏️ Il gioco continua: lo riapri da Giochi"); } };
  }
  ddPaintWord(); ddPaintSide(); ddPaintOver(); ddPaintInput();
}
function ddPaintWord() {
  const el = $("ddWord"); if (!el) return;
  if (DD.phase === "choose") el.textContent = DD.drawer === S.myId ? "Scegli cosa disegnare" : `${ddName(DD.drawer)} sta scegliendo…`;
  else if (DD.phase === "reveal" || DD.drawer === S.myId || DD.guessed.has(S.myId)) el.innerHTML = `<b>${esc(DD.word.toUpperCase() || "—")}</b>`;
  else el.innerHTML = DD.mask.map(c => c === " " ? "<i class='sp'></i>" : `<span>${esc(c === "_" ? "_" : c.toUpperCase())}</span>`).join("") + `<small>${[...DD.word].filter(c => c !== " " && c !== "'").length} lettere</small>`;
}
function ddPaintSide() {
  const el = $("ddSide"); if (!el) return;
  const ids = DD.phase === "lobby" ? [...DD.players.keys()] : DD.order.filter(id => DD.players.has(id));
  el.innerHTML = ids.slice().sort((a, b) => (DD.pts.get(b) || 0) - (DD.pts.get(a) || 0)).map(id => {
    const me = id === S.myId, L = me ? S.look : S.peers.get(id)?.look || defaultLook(ddName(id));
    const dr = id === DD.drawer && DD.phase !== "lobby", ok = DD.guessed.has(id), st = dr ? "✏️" : ok ? "✅" : fpHere(id) ? "" : "💤";
    return `<div class="dd-p${me ? " me" : ""}${ok ? " ok" : ""}${dr ? " dr" : ""}" data-id="${esc(me ? "me" : id)}" style="--ring:${L.ring || "#2ecc71"}">${miniAvatar(L, ddName(id), "width:28px;height:28px;font-size:12px")}<b>${esc(ddName(id))}</b><span>${st} ${DD.pts.get(id) || 0}</span></div>`;
  }).join("");
}
function ddPaintOver() {
  const el = $("ddOver"); if (!el) return;
  if (DD.phase === "reveal") {
    const g = DD.gained || {}, L = Object.entries(g).sort((a, b) => b[1] - a[1]);
    el.className = "dd-over on"; el.innerHTML = `<div><small>La parola era</small><b class="dd-big">${esc(DD.word.toUpperCase() || "—")}</b>${L.length ? L.map(([id, v]) => `<div class="dd-gain">${esc(ddName(id))} <i>+${v}</i></div>`).join("") : "<div class='dd-gain'>Nessuno l'ha indovinata 😅</div>"}</div>`;
  } else { el.className = "dd-over"; el.innerHTML = ""; }
}
function ddPaintInput() {
  const inp = $("ddIn"); if (!inp) return;
  const off = DD.phase !== "draw" || DD.guessed.has(S.myId);
  inp.disabled = off; inp.placeholder = DD.guessed.has(S.myId) ? "✅ Indovinata! Aspetta gli altri…" : DD.phase === "draw" ? "Scrivi la parola…" : "…";
}
setInterval(() => {
  if (!DD.on || !DD.panel) return;
  const el = $("ddTime"); if (el) { const s = DD.phase === "draw" ? Math.max(0, Math.ceil((DD.until - Date.now()) / 1000)) : ""; el.textContent = s === "" ? "" : `⏱️ ${s}`; el.classList.toggle("low", s !== "" && s <= 10); }
  ddCanvasFit();
}, 250);
window.addEventListener("resize", () => { if (DD.panel) ddCanvasFit(); });
// chi parla si illumina (come la sua telecamera in chiamata)
setInterval(() => {
  if (!DD.on || !DD.panel) return;
  document.querySelectorAll(".dd-side .dd-p").forEach(r => r.classList.toggle("talk", !!document.querySelector(`.tile[data-id="${CSS.escape(r.dataset.id)}"]`)?.classList.contains("speaking")));
}, 150);
if (window.ResizeObserver) new ResizeObserver(() => { if (DD.panel) ddCanvasFit(); }).observe($("gamePanel"));
// =====================================================================
// 🎬 MODALITÀ CINEMA: un video (YouTube o un link .mp4) che tutti guardano INSIEME, allo stesso punto.
// Come funziona la sincronia:
//  · chi preme ▶ non fa partire subito: chi ha aperto il cinema ("regista") dice a tutti "preparatevi al punto X";
//    ognuno si posiziona lì e carica il video; quando TUTTI sono pronti il regista dice "via tra 0,8 s" e ognuno
//    parte nello stesso istante (tenendo conto di quanto ci mette il messaggio ad arrivare, misurato col ping);
//  · mentre guardate, ogni 2 s il regista dice a che punto è: chi è sfasato si rimette in pari;
//  · se a qualcuno si blocca il video per caricare, tutti si fermano e si riparte insieme.
// =====================================================================
const CIN = { on: false, panel: false, gid: "", host: "", kind: "", vid: "", url: "", P: null, acked: new Set(), rtt: 80, prepId: 0, ready: new Set(), playing: false, pos: 0, at: 0, muteFix: false };
// icona "video online" disegnata col tratto, come le altre icone di Eco (contorno rosso + triangolo pieno)
const YT_ICON = `<svg class="cin-plat cin-plat-yt" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5" width="19" height="14" rx="4.5"/><path d="M10.2 9.2v5.6l4.6-2.8z" fill="currentColor" stroke-width="1.4"/></svg>`;
const TW_ICON = `<svg class="cin-plat cin-plat-tw" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 3h16v11l-4.5 4.5H12l-3 3v-3H4z"/><path d="M11 7.5v4M15.5 7.5v4"/></svg>`;
const FILM_ICON = `<svg class="cin-plat" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/></svg>`;
function cinParse(u) {
  u = String(u || "").trim();
  let m = u.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/i);
  if (m) { const t = u.match(/[?&](?:t|start)=(\d+)/); return { kind: "yt", vid: m[1], url: "https://youtu.be/" + m[1], start: t ? +t[1] : 0 }; }
  if (/^https:\/\/\S+\.(mp4|webm|m4v|mov)(\?\S*)?$/i.test(u)) return { kind: "file", vid: "", url: u, start: 0 };
  m = u.match(/tiktok\.com\/@([\w.-]{1,40})\/(?:video|photo)\/(\d{15,21})/i);
  if (m) return { kind: "tk", vid: m[2], user: m[1], url: `https://www.tiktok.com/@${m[1]}/video/${m[2]}`, start: 0 };
  // Twitch: solo le dirette (twitch.tv/nomecanale)
  m = u.match(/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/([a-z0-9_]{3,25})\/?(?:[?#].*)?$/i);
  if (m && !/^(videos|directory|clip|clips|search|settings|downloads|p|jobs|turbo|subscriptions|inventory|wallet|drops)$/i.test(m[1])) return { kind: "tw", vid: m[1].toLowerCase(), url: "https://twitch.tv/" + m[1].toLowerCase(), start: 0 };
  return null;
}
const cinIsHost = () => CIN.host === S.myId || !S.peers.get(CIN.host)?.inCall && [S.myId, ...[...S.peers.values()].filter(p => p.inCall).map(p => p.id)].sort()[0] === S.myId;
const cinOthers = () => [...S.peers.values()].filter(p => p.inCall && anyOpen(p));
function cinSend(o, to) {
  const m = { t: "cin", gid: CIN.gid, ...o };
  if (to) { const p = S.peers.get(to); if (p && anyOpen(p)) sendTo(p, m); return; }
  for (const p of cinOthers()) sendTo(p, m);
}
function cinToHost(o) { if (cinIsHost()) onCinLocal(o); else cinSend(o, S.peers.get(CIN.host)?.inCall ? CIN.host : [...S.peers.values()].filter(p => p.inCall).map(p => p.id).sort()[0]); }
// telefono: durante il cinema di YouTube, Android non deve aprire l'app YouTube quando tocchi "Altri video"
function cinNative() { const yt = !!(CIN.on && CIN.kind === "yt"); if (CIN.natYt !== yt) { CIN.natYt = yt; nativeScreen()?.setCinema?.({ yt }).catch?.(() => {}); } }
setTimeout(() => { if (IS_ANDROID) nativeScreen()?.addListener?.("ytOpen", d => { if (CIN.on) cinSwitchTo(String(d?.id || ""), "link (telefono)"); }); }, 1500);   // (IS_ANDROID esiste solo più avanti: lo guardo dopo)
setInterval(() => { if (IS_ANDROID) cinNative(); }, 1000);
// 📱 forma del picture-in-picture: 16:9 se c'è uno schermo condiviso o il cinema (se no il video resta una striscia con le bande nere), 3:4 per le facce
function pipShapeSync() {
  const wide = !!S.pipShare || !!(typeof CIN !== "undefined" && CIN.panel && CIN.kind !== "tk");   // TikTok è verticale: finestrella alta
  if (wide !== S.pipWide) { S.pipWide = wide; nativeScreen()?.setPipShape?.({ wide }).catch(() => {}); }
}
function cinTheme() { if (!(CIN.on && CIN.panel)) $("call")?.classList.remove("cin-full"); const on = CIN.on && CIN.panel; document.documentElement.classList.toggle("cin-yt", on && CIN.kind === "yt"); document.documentElement.classList.toggle("cin-tw", on && CIN.kind === "tw"); document.documentElement.classList.toggle("cin-tk", on && CIN.kind === "tk"); cinCompactSync(); pipShapeSync(); }
/* 📱 cinema "compatto" (telefono girato, o finestra del PC piccolissima): il video prende tutta l'altezza a sinistra,
   i pulsanti della chiamata vanno sotto alle persone e "Fine per tutti" / ✕ salgono in alto vicino al segnale */
function cinCompactSync() {
  const call = $("call"), top = $("cinTop"); if (!call || !top) return;
  const on = !!(CIN.panel && call.classList.contains("cin-on")) && !S.mini
    && matchMedia("(orientation:landscape) and (min-width:761px)").matches && (IS_MOBILE || innerHeight < 680);
  call.classList.toggle("cin-compact", on);
  const bar = $("cinBar"), btns = ["cinChatB", "cinEnd", "cinX"].map(id => $(id)).filter(Boolean);
  if (on) { [...top.children].forEach(c => !btns.includes(c) && c.remove()); btns.forEach(b => b.parentNode !== top && top.appendChild(b)); }
  else { btns.forEach(b => b.parentNode === top && (bar ? bar.appendChild(b) : b.remove())); top.innerHTML = ""; }
  const ctl = document.querySelector("#call > .controls"), side = $("cinSide");
  if (!ctl) return;
  if (!on || !side) { ctl.style.left = ctl.style.width = ""; side?.style.removeProperty("padding-bottom"); return; }
  const r = side.getBoundingClientRect(), cr = call.getBoundingClientRect();
  ctl.style.left = Math.round(r.left - cr.left) + "px"; ctl.style.width = Math.round(r.width) + "px";
  side.style.paddingBottom = ctl.offsetHeight + "px";
}
// ✨ dissolvenza tra chiamata e cinema: quello che c'è sfuma via, poi compare il nuovo (niente cambi di colpo)
const cinFxEls = () => [$("grid"), $("gamePanel")].filter(Boolean);
const cinFxOff = () => S.mini || matchMedia("(prefers-reduced-motion: reduce)").matches;
function cinFxIn() {
  if (cinFxOff() || performance.now() - (CIN.fxInAt || 0) < 300) return;     // non due volte di fila
  CIN.fxInAt = performance.now();
  for (const e of cinFxEls()) e.animate([{ opacity: 0, transform: "scale(.985)" }, { opacity: 1, transform: "none" }], { duration: 380, easing: "cubic-bezier(.2,.7,.2,1)" });
}
function cinFx(fn) {
  if (cinFxOff() || CIN.fxBusy) { fn(); return; }
  CIN.fxBusy = true;
  const out = cinFxEls().map(e => e.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, easing: "ease-in", fill: "forwards" }));
  setTimeout(() => { try { fn(); } finally { out.forEach(a => a.cancel()); CIN.fxBusy = false; cinFxIn(); } }, 200);
}
function cinStart() { if (!S.inCall) return; cinFx(cinStart0); }
function cinStart0() {
  if (!S.inCall) return;
  if (CIN.on) { cinShow(); return; }
  gamePanelFor("cin"); CIN.panel = true;
  $("gamePanel").classList.add("open"); $("call").classList.add("game-on");
  $("gamePanel").innerHTML = `<button class="fp-x" id="cinX" title="Chiudi">✕</button><div class="fp-card cin-pick">
    <div class="fp-title">🎬 Modalità cinema</div>
    <div class="fp-rules">Incolla il link di un video di <b>YouTube</b>, di <b>TikTok</b>, di una diretta di <b>Twitch</b> (o di un file .mp4): lo guardate tutti insieme, allo stesso punto. Play, pausa e salti valgono per tutti.</div>
    <div class="cin-in"><input id="cinUrl" placeholder="https://youtube.com/watch?v=…" autocomplete="off" enterkeyhint="go"><button class="fp-btn" id="cinGo">▶ Guardiamo</button></div>
    <button class="cin-ytbtn" id="cinYtOpen">${YT_ICON}<span>Apri YouTube in Eco</span></button>
    <button class="cin-ytbtn cin-twbtn" id="cinTwOpen">${TW_ICON}<span>Apri Twitch in Eco</span></button>
    <button class="cin-ytbtn cin-tkbtn" id="cinTkOpen">${TK_ICON}<span>Apri TikTok in Eco</span></button>
    <div class="cin-tip">🎧 Meglio con le cuffie: se no il video finisce nel microfono e gli altri lo sentono due volte.</div></div>`;
  $("cinX").onclick = () => cinFx(cinHide);
  const go = () => {
    const v = cinParse($("cinUrl").value);
    if (!v) { toast(/twitch\.tv\/(videos|clip)|clips\.twitch/i.test($("cinUrl").value) ? "Di Twitch per ora si possono guardare solo le dirette: incolla il link del canale" : "Questo link non lo riconosco: serve un video di YouTube o TikTok, una diretta di Twitch o un file .mp4"); return; }
    cinPick(v);
  };
  $("cinGo").onclick = go; $("cinUrl").onkeydown = e => { if (e.key === "Enter") go(); };
  $("cinYtOpen").onclick = () => ytxOpen();
  $("cinTwOpen").onclick = () => twxOpen();
  $("cinTkOpen").onclick = () => tkOpen();
  if (!IS_MOBILE) setTimeout(() => $("cinUrl")?.focus(), 100);
}
// parte il cinema per tutti con questo video
function cinPick(v) {
  if (v.kind === "tk") { tkOpen({ id: v.vid, user: v.user, name: v.user, desc: "", av: "", cover: "", likes: 0, comments: 0, shares: 0, music: "", by: "" }); return; }
  CIN.gid = Math.random().toString(36).slice(2, 10); CIN.host = S.myId; CIN.acked.clear();
  cinLoad(v.kind, v.vid, v.url, v.start, false);
  cinSend(cinLoadMsg({ pos: v.start, playing: false }));
}

/* ---------- 📺 YOUTUBE IN ECO ----------
   Una specie di YouTube dentro Eco: cerchi, scorri i video e tocchi quello da guardare insieme.
   La ricerca la fa il "motore" (PC) o Android (telefono): la pagina da sola non può chiamare YouTube. */
const YTX = { q: "", items: [], ids: new Set(), cont: "", busy: false, seq: 0 };
const YTX_CHIPS = [["🔥 Del momento", "video virali"], ["🎵 Musica", "musica nuova"], ["🎮 Gaming", "gaming ita"], ["⛏️ Minecraft", "minecraft ita"], ["😂 Meme", "meme ita"], ["🎬 Trailer", "trailer ufficiale ita"], ["🎧 Lo-fi", "lofi"], ["⚽ Calcio", "highlights serie a"]];
async function ytxCall(q) {
  let txt = null;
  if (window.ecoPC?.ytSearch) txt = await window.ecoPC.ytSearch(q);
  else if (window.Capacitor?.Plugins?.CapacitorHttp) {
    const body = { context: { client: { clientName: "WEB", clientVersion: "2.20251120.01.00", hl: "it", gl: "IT" } }, ...q };
    const r = await window.Capacitor.Plugins.CapacitorHttp.request({ url: "https://www.youtube.com/youtubei/v1/search?prettyPrint=false", method: "POST", headers: { "Content-Type": "application/json" }, data: body });
    if (r && r.status === 200) return typeof r.data === "string" ? JSON.parse(r.data) : r.data;
    return null;
  } else throw new Error("qui non posso cercare: aggiorna Eco");
  return txt ? JSON.parse(txt) : null;
}
// dalla risposta di YouTube tengo solo i video normali (titolo, canale, durata, visualizzazioni)
function ytxParse(j) {
  const vids = [], seen = new Set(); let cont = "";
  const txt = t => t?.simpleText || (t?.runs || []).map(r => r.text).join("") || "";
  const walk = o => {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (o.videoRenderer?.videoId) {
      const v = o.videoRenderer, id = String(v.videoId);
      if (/^[\w-]{11}$/.test(id) && !seen.has(id)) {
        seen.add(id);
        const live = JSON.stringify(v.badges || "").includes("LIVE") || !v.lengthText;
        vids.push({ id, t: txt(v.title).slice(0, 140), c: txt(v.ownerText || v.longBylineText).slice(0, 60), len: txt(v.lengthText), views: txt(v.shortViewCountText || v.viewCountText), when: txt(v.publishedTimeText), av: v.channelThumbnailSupportedRenderers?.channelThumbnailWithLinkRenderer?.thumbnail?.thumbnails?.[0]?.url || "", live });
      }
      return;
    }
    if (o.continuationCommand?.token) cont = String(o.continuationCommand.token);
    for (const k in o) if (k !== "videoRenderer") walk(o[k]);
  };
  walk(j?.contents || j?.onResponseReceivedCommands || j);
  return { vids, cont };
}
function ytxOpen() {
  if (!S.inCall) return;
  const g = $("gamePanel");
  g.innerHTML = `<div class="ytx">
    <div class="ytx-top"><button class="ytx-back" id="ytxBack" title="Indietro">←</button>
      <span class="ytx-brand">${YT_ICON}<b>YouTube</b><small>in Eco</small></span>
      <form class="ytx-s" id="ytxForm"><input id="ytxQ" type="search" placeholder="Cerca un video…" autocomplete="off" enterkeyhint="search"><button type="submit" title="Cerca">🔍</button></form>
      <button class="cin-x" id="ytxX" title="Chiudi">✕</button></div>
    <div class="ytx-chips" id="ytxChips">${YTX_CHIPS.map((c, i) => `<button data-i="${i}">${c[0]}</button>`).join("")}</div>
    <div class="ytx-list" id="ytxList"></div></div>`;
  $("ytxBack").onclick = () => cinStart();
  $("ytxX").onclick = () => cinFx(cinHide);
  $("ytxForm").onsubmit = e => { e.preventDefault(); const q = $("ytxQ").value.trim(); if (q) { $("ytxQ").blur(); ytxSearch(q); } };
  $("ytxChips").onclick = e => { const b = e.target.closest("button[data-i]"); if (!b) return; $("ytxQ").value = ""; ytxSearch(YTX_CHIPS[+b.dataset.i][1], b); };
  $("ytxList").onscroll = () => { const l = $("ytxList"); if (l.scrollTop + l.clientHeight > l.scrollHeight - 600) ytxMore(); };
  $("ytxList").onclick = e => { const c = e.target.closest("[data-v]"); if (c) ytxPlay(c.dataset.v); };
  const rec = ytxRecent();
  if (rec.length) { $("ytxList").innerHTML = `<div class="ytx-h">Visti di recente in Eco</div><div class="ytx-grid">${rec.map(ytxCard).join("")}</div><div class="ytx-h">Del momento</div><div class="ytx-grid" id="ytxGrid"></div>`; ytxSearch(YTX_CHIPS[0][1], $("ytxChips").firstChild, true); }
  else ytxSearch(YTX_CHIPS[0][1], $("ytxChips").firstChild);
  if (!IS_MOBILE) setTimeout(() => $("ytxQ")?.focus(), 100);
}
const ytxThumb = id => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
function ytxCard(v) {
  return `<button class="ytx-card" data-v="${esc(v.id)}"><span class="ytx-th"><img loading="lazy" src="${ytxThumb(v.id)}" alt="" onerror="this.style.opacity=0">${v.live ? `<i class="live">LIVE</i>` : v.len ? `<i>${esc(v.len)}</i>` : ""}</span>
    <span class="ytx-meta">${v.av && /^https:\/\/yt\d\.ggpht\.com\//.test(v.av) ? `<img class="ytx-av" loading="lazy" src="${esc(v.av)}" alt="" onerror="this.style.opacity=0">` : `<span class="ytx-av ytx-av0">${esc((v.c || "?")[0].toUpperCase())}</span>`}
      <span class="ytx-tx"><b>${esc(v.t || "Video")}</b><small>${esc(v.c || "")}</small><small>${esc([v.views, v.when].filter(Boolean).join(" · "))}</small></span></span></button>`;
}
async function ytxSearch(q, chip, keepTop) {
  const seq = ++YTX.seq; Object.assign(YTX, { q, items: [], ids: new Set(), cont: "", busy: true });
  document.querySelectorAll("#ytxChips button").forEach(b => b.classList.toggle("on", b === chip));
  const list = $("ytxList"); if (!list) return;
  if (!keepTop) list.innerHTML = `<div class="ytx-grid" id="ytxGrid"></div>`;
  const grid = $("ytxGrid"); grid.innerHTML = `<div class="ytx-load"><span class="uh-spin"></span>Cerco…</div>`;
  if (!keepTop) list.scrollTop = 0;
  try {
    const j = await ytxCall({ query: q }); if (seq !== YTX.seq || !$("ytxGrid")) return;
    const r = ytxParse(j); YTX.cont = r.cont;
    if (!r.vids.length) { grid.innerHTML = `<div class="ytx-load">Nessun video trovato 🤷</div>`; return; }
    grid.innerHTML = ""; ytxAdd(r.vids);
  } catch (e) { if (seq === YTX.seq && $("ytxGrid")) $("ytxGrid").innerHTML = `<div class="ytx-load">😕 Non riesco a raggiungere YouTube. Controlla internet e riprova.</div>`; log("youtube in eco:", e.message); }
  finally { if (seq === YTX.seq) YTX.busy = false; }
}
function ytxAdd(vids) { const fresh = vids.filter(v => !YTX.ids.has(v.id)); fresh.forEach(v => { YTX.ids.add(v.id); YTX.items.push(v); }); $("ytxGrid")?.insertAdjacentHTML("beforeend", fresh.map(ytxCard).join("")); }
async function ytxMore() {
  if (YTX.busy || !YTX.cont) return;
  const seq = YTX.seq; YTX.busy = true;
  try { const r = ytxParse(await ytxCall({ continuation: YTX.cont })); if (seq !== YTX.seq) return; YTX.cont = r.cont; ytxAdd(r.vids); }
  catch (e) { YTX.cont = ""; } finally { if (seq === YTX.seq) YTX.busy = false; }
}
function ytxRecent() { try { const a = JSON.parse(localStorage.getItem("eco-yt-recent") || "[]"); return Array.isArray(a) ? a.filter(v => v && /^[\w-]{11}$/.test(v.id)).slice(0, 8) : []; } catch (e) { return []; } }
function ytxRemember(v) {
  if (!v || !/^[\w-]{11}$/.test(v.id)) return;
  const old = ytxRecent().find(x => x.id === v.id) || {};
  const a = [{ ...old, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x)) }, ...ytxRecent().filter(x => x.id !== v.id)].slice(0, 8);
  try { localStorage.setItem("eco-yt-recent", JSON.stringify(a)); } catch (e) {}
}
/* ---------- 🟣 TWITCH IN ECO: chi è in diretta adesso + ricerca canali ---------- */
const TWX = { items: [], ids: new Set(), cont: "", busy: false, seq: 0, game: null };
const TWX_CHIPS = [["🔥 Live in Italia", null], ["💬 Chiacchiere", "Just Chatting"], ["🚗 GTA VI", "Grand Theft Auto VI"], ["⛏️ Minecraft", "Minecraft"], ["🔫 Fortnite", "Fortnite"], ["🎯 Valorant", "VALORANT"], ["🎵 Musica", "Music"], ["⚽ EA FC", "EA Sports FC 26"]];
const TWX_F = "title viewersCount previewImageURL(width:440,height:248) broadcaster{login displayName profileImageURL(width:50)} game{displayName}";
// le domande a Twitch: solo queste quattro, costruite qui (niente testo libero se non la ricerca, messo tra virgolette)
function twxQuery(o) {
  const after = o.after && /^[\w=+\/-]{1,400}$/.test(o.after) ? `,after:${JSON.stringify(o.after)}` : "";
  if (o.k === "live") return `query{streams(first:30${after},options:{languages:[IT]}){edges{cursor node{${TWX_F}}} pageInfo{hasNextPage}}}`;
  if (o.k === "game") return `query{game(name:${JSON.stringify(String(o.game).slice(0, 60))}){streams(first:30${after},options:{languages:["it"]}){edges{cursor node{${TWX_F}}} pageInfo{hasNextPage}}}}`;
  if (o.k === "search") return `query{searchFor(userQuery:${JSON.stringify(String(o.q).replace(/[\u0000-\u001f]/g, " ").slice(0, 60))},platform:"web",target:{index:CHANNEL}){channels{edges{item{...on User{login displayName profileImageURL(width:50) followers{totalCount} stream{viewersCount title previewImageURL(width:440,height:248) game{displayName}}}}}}}}`;
  if (o.k === "users") return `query{users(logins:${JSON.stringify((o.logins || []).filter(l => /^[a-z0-9_]{3,25}$/.test(l)).slice(0, 12))}){login displayName profileImageURL(width:50) stream{viewersCount title previewImageURL(width:440,height:248) game{displayName}}}}`;
  return "";
}
async function twxCall(o) {
  const query = twxQuery(o); if (!query) return null;
  if (window.ecoPC?.twGql) { const t = await window.ecoPC.twGql(query); return t ? JSON.parse(t) : null; }
  if (window.Capacitor?.Plugins?.CapacitorHttp) {
    const r = await window.Capacitor.Plugins.CapacitorHttp.request({ url: "https://gql.twitch.tv/gql", method: "POST", headers: { "Client-Id": "kimne78kx3ncx6brgo4mv6wki5h1ko", "Content-Type": "text/plain" }, data: JSON.stringify({ query }) });
    if (r && r.status === 200) return typeof r.data === "string" ? JSON.parse(r.data) : r.data;
    return null;
  }
  throw new Error("qui non posso cercare: aggiorna Eco");
}
const twxNum = n => (+n || 0).toLocaleString("it-IT");
const twxOkImg = u => typeof u === "string" && /^https:\/\/static-cdn\.jtvnw\.net\//.test(u) ? u : "";
// trasformo una diretta (o un canale) nella scheda da mostrare
function twxItem(login, name, av, st, followers) {
  if (!/^[a-z0-9_]{3,25}$/i.test(login || "")) return null;
  return { id: login.toLowerCase(), name: String(name || login).slice(0, 40), av: twxOkImg(av), live: !!st, t: String(st?.title || "").slice(0, 140), game: String(st?.game?.displayName || "").slice(0, 50),
    viewers: st?.viewersCount || 0, prev: twxOkImg(st?.previewImageURL), followers: followers ?? null };
}
function twxCard(v) {
  if (!v.live) return `<button class="ytx-card twx-off" data-tw="${esc(v.id)}"><span class="ytx-th twx-offth">${v.av ? `<img loading="lazy" src="${esc(v.av.replace("50x50", "300x300"))}" alt="" onerror="this.style.opacity=0">` : ""}<i class="off">OFFLINE</i></span>
    <span class="ytx-meta"><span class="ytx-tx"><b>${esc(v.name)}</b><small>${v.followers != null ? twxNum(v.followers) + " follower" : "Non è in diretta"}</small></span></span></button>`;
  const prev = v.prev ? v.prev + "?t=" + Math.floor(Date.now() / 120000) : "";
  return `<button class="ytx-card" data-tw="${esc(v.id)}"><span class="ytx-th">${prev ? `<img loading="lazy" src="${esc(prev)}" alt="" onerror="this.style.opacity=0">` : ""}<i class="live twx-live">LIVE</i><i class="twx-v">${twxNum(v.viewers)} spettatori</i></span>
    <span class="ytx-meta">${v.av ? `<img class="ytx-av" loading="lazy" src="${esc(v.av)}" alt="" onerror="this.style.opacity=0">` : `<span class="ytx-av ytx-av0">${esc(v.name[0].toUpperCase())}</span>`}
      <span class="ytx-tx"><b>${esc(v.t || v.name)}</b><small>${esc(v.name)}</small><small>${esc(v.game)}</small></span></span></button>`;
}
function twxOpen() {
  if (!S.inCall) return;
  $("gamePanel").innerHTML = `<div class="ytx twx">
    <div class="ytx-top"><button class="ytx-back" id="twxBack" title="Indietro">←</button>
      <span class="ytx-brand">${TW_ICON}<b>Twitch</b><small>in Eco</small></span>
      <form class="ytx-s" id="twxForm"><input id="twxQ" type="search" placeholder="Cerca un canale…" autocomplete="off" enterkeyhint="search"><button type="submit" title="Cerca">🔍</button></form>
      <button class="cin-x" id="twxX" title="Chiudi">✕</button></div>
    <div class="ytx-chips" id="twxChips">${TWX_CHIPS.map((c, i) => `<button data-i="${i}">${c[0]}</button>`).join("")}</div>
    <div class="ytx-list" id="twxList"><div id="twxRec"></div><div class="ytx-h" id="twxH">Live in Italia</div><div class="ytx-grid" id="twxGrid"></div></div></div>`;
  $("twxBack").onclick = () => cinStart();
  $("twxX").onclick = () => cinFx(cinHide);
  $("twxForm").onsubmit = e => { e.preventDefault(); const q = $("twxQ").value.trim(); if (q) { $("twxQ").blur(); twxLoad({ k: "search", q }, null, `Canali per “${q}”`); } };
  $("twxChips").onclick = e => { const b = e.target.closest("button[data-i]"); if (!b) return; $("twxQ").value = ""; const c = TWX_CHIPS[+b.dataset.i]; twxLoad(c[1] ? { k: "game", game: c[1] } : { k: "live" }, b, c[1] ? c[0].replace(/^\S+\s/, "") + " · in diretta" : "Live in Italia"); };
  $("twxList").onscroll = () => { const l = $("twxList"); if (l.scrollTop + l.clientHeight > l.scrollHeight - 600) twxMore(); };
  $("twxList").onclick = e => { const c = e.target.closest("[data-tw]"); if (c) twxPlay(c.dataset.tw); };
  twxRecentLoad();
  twxLoad({ k: "live" }, $("twxChips").firstChild, "Live in Italia");
  if (!IS_MOBILE) setTimeout(() => $("twxQ")?.focus(), 100);
}
function twxParse(j, kind) {
  const d = j?.data || {}, out = []; let cont = "";
  if (kind === "search") (d.searchFor?.channels?.edges || []).forEach(e => { const u = e.item; const it = u && twxItem(u.login, u.displayName, u.profileImageURL, u.stream, u.followers?.totalCount); if (it) out.push(it); });
  else if (kind === "users") (d.users || []).forEach(u => { const it = u && twxItem(u.login, u.displayName, u.profileImageURL, u.stream); if (it) out.push(it); });
  else { const st = kind === "game" ? d.game?.streams : d.streams;
    (st?.edges || []).forEach(e => { const n = e.node, b = n?.broadcaster; const it = b && twxItem(b.login, b.displayName, b.profileImageURL, n); if (it) out.push(it); if (e.cursor) cont = e.cursor; });
    if (!st?.pageInfo?.hasNextPage) cont = ""; }
  if (kind === "search") out.sort((a, b) => b.live - a.live || b.viewers - a.viewers);
  return { items: out, cont };
}
async function twxLoad(o, chip, title) {
  const seq = ++TWX.seq; Object.assign(TWX, { items: [], ids: new Set(), cont: "", busy: true, last: o });
  document.querySelectorAll("#twxChips button").forEach(b => b.classList.toggle("on", b === chip));
  if (!$("twxGrid")) return;
  $("twxH").textContent = title; $("twxRec").style.display = o.k === "search" ? "none" : "";
  $("twxGrid").innerHTML = `<div class="ytx-load"><span class="uh-spin"></span>Cerco…</div>`;
  try {
    const r = twxParse(await twxCall(o), o.k); if (seq !== TWX.seq || !$("twxGrid")) return;
    TWX.cont = r.cont;
    if (!r.items.length) { $("twxGrid").innerHTML = `<div class="ytx-load">${o.k === "search" ? "Nessun canale trovato 🤷" : "Nessuno in diretta qui adesso 😴"}</div>`; return; }
    $("twxGrid").innerHTML = ""; twxAdd(r.items);
  } catch (e) { if (seq === TWX.seq && $("twxGrid")) $("twxGrid").innerHTML = `<div class="ytx-load">😕 Non riesco a raggiungere Twitch. Controlla internet e riprova.</div>`; log("twitch in eco:", e.message); }
  finally { if (seq === TWX.seq) TWX.busy = false; }
}
function twxAdd(items) { const fresh = items.filter(v => !TWX.ids.has(v.id)); fresh.forEach(v => { TWX.ids.add(v.id); TWX.items.push(v); }); $("twxGrid")?.insertAdjacentHTML("beforeend", fresh.map(twxCard).join("")); }
async function twxMore() {
  if (TWX.busy || !TWX.cont || !TWX.last || TWX.last.k === "search") return;
  const seq = TWX.seq; TWX.busy = true;
  try { const r = twxParse(await twxCall({ ...TWX.last, after: TWX.cont }), TWX.last.k); if (seq !== TWX.seq) return; TWX.cont = r.cont; twxAdd(r.items); }
  catch (e) { TWX.cont = ""; } finally { if (seq === TWX.seq) TWX.busy = false; }
}
// canali guardati di recente: chiedo a Twitch chi di loro è in diretta adesso
function twxRecent() { try { const a = JSON.parse(localStorage.getItem("eco-tw-recent") || "[]"); return Array.isArray(a) ? a.filter(l => /^[a-z0-9_]{3,25}$/.test(l)).slice(0, 8) : []; } catch (e) { return []; } }
function twxRemember(l) { if (!/^[a-z0-9_]{3,25}$/.test(l)) return; try { localStorage.setItem("eco-tw-recent", JSON.stringify([l, ...twxRecent().filter(x => x !== l)].slice(0, 8))); } catch (e) {} }
async function twxRecentLoad() {
  const rec = twxRecent(); if (!rec.length) return;
  try {
    const r = twxParse(await twxCall({ k: "users", logins: rec }), "users"); if (!$("twxRec") || !r.items.length) return;
    r.items.sort((a, b) => b.live - a.live);
    TWX.recent = r.items;
    $("twxRec").innerHTML = `<div class="ytx-h">Guardati di recente in Eco</div><div class="ytx-grid">${r.items.map(twxCard).join("")}</div>`;
  } catch (e) {}
}
function twxPlay(id) {
  const v = TWX.items.find(x => x.id === id) || TWX.recent?.find(x => x.id === id);
  if (v && !v.live) { toast(`📴 ${v.name} non è in diretta adesso`); return; }
  cinPick({ kind: "tw", vid: id, url: "https://twitch.tv/" + id, start: 0 });
}
function ytxPlay(id) {
  const v = YTX.items.find(x => x.id === id) || ytxRecent().find(x => x.id === id) || { id };
  ytxRemember({ ...v, live: false });
  cinPick({ kind: "yt", vid: id, url: "https://youtu.be/" + id, start: 0 });
}
function cinShow() {
  gamePanelFor("cin"); CIN.panel = true;
  $("gamePanel").classList.add("open"); $("call").classList.add("game-on", "cin-on"); cinTheme();
  if (!$("cinStage")) cinBuild(); else cinGridIn();
  if (CIN.kind === "tw" && !CIN.P) cinTW();
  cinChatSync(); cinFit();
}
// le telecamere di chi parla vanno a destra del video (sul telefono: sotto)
function cinGridIn() { const side = $("cinSide"), g = $("grid"); if (side && g.parentElement !== side) { CIN.gridHome ||= { parent: g.parentElement, next: g.nextSibling }; side.insertBefore(g, side.firstChild); } }
function cinGridOut() { const g = $("grid"), h = CIN.gridHome; if (g && h && g.parentElement !== h.parent) h.parent.insertBefore(g, h.next && h.next.parentNode === h.parent ? h.next : null); CIN.gridHome = null; }
function cinHide() {                                                    // chiudo solo per me (il film continua per gli altri)
  cinGridOut();
  CIN.panel = false; $("gamePanel").classList.remove("open"); $("call").classList.remove("game-on", "cin-on", "cin-chat"); cinTheme();
  if (CIN.P?.live) { try { CIN.P.destroy(); } catch (e) {} CIN.P = null; $("gamePanel").innerHTML = ""; }   // diretta: la spengo, riaprendo riparte
  else if (CIN.P?.ready) { try { CIN.P.mute(); } catch (e) {} }               // resto in pari ma senza audio
  if (!CIN.on) $("gamePanel").innerHTML = "";
  renderGrid();
}
function cinQuit() {
  CIN.on = false; clearInterval(CIN.hbT); clearInterval(CIN.uiT); clearTimeout(CIN.goT); clearTimeout(CIN.prepT);
  try { CIN.P?.destroy?.(); } catch (e) {} CIN.P = null;
  if (CIN.panel) cinHide();
  cinGridOut(); $("gamePanel").innerHTML = ""; cinTheme();
}
function cinLoad(kind, vid, url, pos, playing) {
  const wasCinema = CIN.on && CIN.panel && !!$("cinStage");
  try { CIN.P?.destroy?.(); } catch (e) {}
  Object.assign(CIN, { on: true, kind, vid, url, P: null, ytLive: false, switching: false, playing: false, pos: pos || 0, at: performance.now(), wantPlay: !!playing });
  gamePanelFor("cin"); CIN.panel = true;
  $("gamePanel").classList.add("open"); $("call").classList.add("game-on", "cin-on");
  cinBuild(); cinTheme();
  clearInterval(CIN.hbT); clearInterval(CIN.uiT);
  CIN.hbT = setInterval(cinBeat, 2000);
  CIN.uiT = setInterval(cinUi, 250);
  if (!wasCinema) cinFxIn();
}
function cinBuild() {
  cinGridOut();                                   // prima rimetto a posto le persone: se no rifacendo il pannello le cancellerei
  const g = $("gamePanel");
  g.innerHTML = `<div class="cin">
    <div class="cin-body">
      <div class="cin-left" id="cinLeft">
    <div class="cin-bar" id="cinBar"><span class="cin-ico">🎬</span>${CIN.kind === "yt" ? YT_ICON : CIN.kind === "tw" ? TW_ICON : CIN.kind === "tk" ? TK_ICON : FILM_ICON}<b>${CIN.kind === "yt" ? "YouTube" : CIN.kind === "tw" ? "Twitch" : CIN.kind === "tk" ? "TikTok" : "Video"} insieme</b><span class="cin-who" id="cinWho"></span>
      <button class="cin-chatb" id="cinChatB" hidden title="Mostra/nascondi la chat">💬 Chat</button><button class="cin-end" id="cinEnd">⏹ Fine per tutti</button><button class="cin-x" id="cinX" title="Chiudi (solo per te)">✕</button></div>
        <button class="cin-fullx" id="cinFullX" title="Esci dallo schermo intero">⤡</button>
        <div class="cin-stage" id="cinStage"><div id="cinPlayer"></div>
          <div class="cin-wait" id="cinWait"><span class="uh-spin"></span>Aspetto che tutti siano pronti…</div></div>
        <div class="cin-note" id="cinNote"></div>
      </div>
      <div class="cin-side" id="cinSide"><div class="cin-chat" id="cinChat" hidden></div></div>
    </div></div>`;
  $("cinX").onclick = () => cinFx(cinHide);
  $("cinFullX").onclick = () => cinFull(false);
  $("cinChatB").onclick = () => { CIN.chatOn = !cinChatWanted(); try { localStorage.setItem("eco-cin-chat", CIN.chatOn ? "1" : "0"); } catch (e) {} cinChatSync(); };
  $("cinEnd").onclick = () => { cinSend({ k: "end" }); cinFx(cinQuit); toast("🎬 Cinema chiuso per tutti"); };
  cinGridIn(); cinWho(); cinChatSync(); cinFit(); requestAnimationFrame(cinFit); setTimeout(cinFit, 300);
  if (CIN.kind === "yt") cinYT(); else if (CIN.kind === "tw") cinTW(); else if (CIN.kind === "tk") tkBuild(); else cinFile();
}
/* ⛶ SCHERMO INTERO: sul telefono, dentro Eco, lo schermo intero "vero" non funziona (Android lo annulla subito).
   Allora quando premi il tasto ⛶ del video lo faccio io: il video occupa tutta Eco. Ripremendolo (o con ⤡) torna com'era. */
function cinFull(on) {
  const call = $("call"); if (!call) return;
  on = !!on && !!CIN.panel && call.classList.contains("cin-on");
  if (call.classList.contains("cin-full") === on) return;
  call.classList.toggle("cin-full", on);
  CIN.fullAt = performance.now();
  setTimeout(cinFit, 60);
}
function cinFullReq() {                                         // il video ha chiesto lo schermo intero
  if (!IS_MOBILE || !CIN.panel) return false;
  if (performance.now() - (CIN.fullAt || 0) < 700) return true;   // lo stesso tocco arriva due volte
  cinFull(!$("call").classList.contains("cin-full"));
  return true;
}
window.ecoFullReq = () => { try { cinFullReq(); } catch (e) {} };  // dall'app Android (APK nuovo)
for (const ev of ["fullscreenchange", "webkitfullscreenchange"]) document.addEventListener(ev, () => {
  const el = document.fullscreenElement || document.webkitFullscreenElement;
  if (!el || !$("cinStage")?.contains(el)) return;
  if (cinFullReq()) { try { (document.exitFullscreen || document.webkitExitFullscreen)?.call(document); } catch (e) {} }
});
function cinWho() { if (CIN.kind === "tk") { tkPaintTop(); return; } const n = [...S.peers.values()].filter(p => p.inCall).length; if ($("cinWho")) $("cinWho").textContent = n ? `· ${CIN.kind === "tw" ? "in diretta" : "in sincronia"} con ${n === 1 ? "1 amico" : n + " amici"}` : "· aspetto gli amici"; }
const cinClock = s => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s % 60).padStart(2, "0"); };
const cinDur = () => { try { return CIN.P?.dur() || 0; } catch (e) { return 0; } };
function cinErr(t) { const n = $("cinNote"); if (n) { n.textContent = t; n.classList.toggle("on", !!t); } }
// lo schermo del video ha SEMPRE le proporzioni del video (16:9 per YouTube)
function cinFit() {
  const L = $("cinLeft"), st = $("cinStage"); if (!L || !st) return;
  cinCompactSync();
  const tall = matchMedia("(max-width:760px),(orientation:portrait)").matches;      // telefono: il video sopra, largo quanto lo schermo
  const ar = CIN.ar || 16 / 9, W = L.clientWidth, extra = ($("cinNote")?.offsetHeight || 0) + ($("cinBar")?.offsetHeight || 0) + 14;
  const chat = $("call").classList.contains("cin-chat");
  const H = tall ? Math.max(120, $("gamePanel").clientHeight * (chat ? 0.4 : CIN.kind === "tk" ? 0.72 : 0.5)) : L.clientHeight - extra;   // TikTok è verticale: sul telefono prende quasi tutto
  if (W < 50 || H < 50) return;
  let w = W, h = w / ar; if (h > H) { h = H; w = h * ar; }
  st.style.width = Math.floor(w) + "px"; st.style.height = Math.floor(h) + "px";
  if ($("cinBar")) $("cinBar").style.width = Math.floor(w) + "px";             // la scritta sta sopra al video, allineata al suo bordo sinistro
}
addEventListener("resize", () => { if (CIN.panel) cinFit(); });
// ---------- i due lettori, con lo stesso "telecomando" ----------
function cinFile() {
  const v = document.createElement("video"); v.src = CIN.url; v.controls = true; v.playsInline = true; v.preload = "auto";
  $("cinPlayer").replaceWith(v); v.id = "cinPlayer";
  CIN.P = { time: () => v.currentTime || 0, dur: () => v.duration || 0, playing: () => !v.paused && !v.ended, buffering: () => !v.paused && v.readyState < 3, ended: () => v.ended,
    play: () => v.play().catch(() => cinErr("👆 Tocca ▶ per far partire il video")), pause: () => v.pause(), seek: t => { v.currentTime = t; },
    rate: r => { v.playbackRate = r; }, muted: () => v.muted, mute: () => { v.muted = true; }, unmute: () => { v.muted = false; },
    canPlayAt: () => v.readyState >= 3, destroy: () => { v.pause(); v.removeAttribute("src"); v.load(); }, ready: false };
  v.addEventListener("loadedmetadata", () => { CIN.ar = v.videoWidth && v.videoHeight ? v.videoWidth / v.videoHeight : 16 / 9; cinFit(); CIN.P.ready = true; cinAfterReady(); }, { once: true });
  v.addEventListener("ended", () => { CIN.playing = false; });
  v.onerror = () => cinErr("😕 Questo video non si riesce ad aprire");
}
// Twitch: è una DIRETTA, quindi siete già tutti allo stesso punto. Niente sincronizzazione:
// ognuno apre il canale e lo guarda (play/pausa/volume sono i comandi di Twitch).
function cinTW() {
  CIN.ar = 16 / 9; cinFit();
  const f = document.createElement("iframe");
  const parent = /^[\w.-]+$/.test(location.hostname) && location.hostname ? location.hostname : "eco-chiamate.app";
  f.src = `https://player.twitch.tv/?channel=${encodeURIComponent(CIN.vid)}&parent=${parent}&autoplay=true&muted=false`;
  f.allow = "autoplay; fullscreen"; f.allowFullscreen = true; f.id = "cinPlayer";
  $("cinPlayer").replaceWith(f);
  CIN.P = { time: () => 0, dur: () => 0, playing: () => false, buffering: () => false, play: () => {}, pause: () => {}, seek: () => {}, rate: () => {}, muted: () => false,
    mute: () => {}, unmute: () => {}, canPlayAt: () => true, destroy: () => f.remove(), ready: true, live: true };
  try { twxRemember(CIN.vid); } catch (e) {}
  cinChatSync();
}
/* ---------- 💬 LA CHAT VERA (di Twitch o di una diretta YouTube) accanto al video ----------
   La chat è quella del sito: la leggono tutti; per scriverci devi aver fatto l'accesso a quel sito dentro Eco. */
const cinChatAvail = () => CIN.kind === "tw" || CIN.kind === "yt" && CIN.ytLive;
const cinChatWanted = () => CIN.chatOn ?? (localStorage.getItem("eco-cin-chat") !== "0");
const cinParent = () => /^[\w.-]+$/.test(location.hostname) && location.hostname ? location.hostname : "eco-chiamate.app";
function cinChatSrc() {
  if (CIN.kind === "tw") return `https://www.twitch.tv/embed/${encodeURIComponent(CIN.vid)}/chat?parent=${cinParent()}&darkpopout`;
  return `https://www.youtube.com/live_chat?v=${encodeURIComponent(CIN.vid)}&embed_domain=${cinParent()}&dark_theme=1`;
}
const cinCanLogin = site => site === "tw" ? !!(window.ecoPC?.webLogin || nativeScreen()?.webLogin) : !!window.ecoPC?.webLogin;
async function cinLoginState(site) {
  try { if (window.ecoPC?.webLoginState) return !!(await window.ecoPC.webLoginState())[site]; if (site === "tw" && nativeScreen()?.webLoginState) return !!(await nativeScreen().webLoginState()).tw; } catch (e) {}
  return false;
}
function cinCamsSync() {
  const g = $("grid"); if (!g) return;
  const cams = [...g.querySelectorAll(".tile")].filter(t => !t.classList.contains("cam-off")).length;
  $("cinSide")?.classList.toggle("cin-all", $("call").classList.contains("cin-chat") && cams <= 2);
}
function cinChatSync() {
  const box = $("cinChat"), btn = $("cinChatB"); if (!box || !btn) return;
  const avail = cinChatAvail(), on = avail && cinChatWanted();
  btn.hidden = !avail; btn.classList.toggle("on", on);
  $("call").classList.toggle("cin-chat", on);
  box.hidden = !on;
  if (!on) { if (box.firstChild) box.innerHTML = ""; delete box.dataset.src; cinFit(); return; }   // riaprendo, la ricreo da capo
  const src = cinChatSrc(), site = CIN.kind;
  if (box.dataset.src !== src) {
    box.dataset.src = src;
    box.innerHTML = `<div class="cin-chat-top"><span>${site === "tw" ? TW_ICON : YT_ICON}<b>Chat di ${site === "tw" ? "Twitch" : "YouTube"}</b></span>
      <span class="cin-chat-btns"><button class="cin-cookie" id="cinCookie" title="Accetta i cookie della chat">🍪</button><button class="cin-login" id="cinLogin" hidden></button></span></div><iframe id="cinChatF" allow="clipboard-write" src="${esc(src)}"></iframe>`;
    $("cinLogin").onclick = cinLoginGo;
    $("cinCookie").onclick = () => cinCookiePop();
    cinLoginShow();
    // sul telefono il riquadro della chat è piccolo e il pulsante dei cookie resta fuori: la prima volta apro la chat in grande
    if (IS_MOBILE && !localStorage.getItem("eco-cookie-" + site)) setTimeout(() => { if ($("cinChatF") && !$("cinCookiePop")) cinCookiePop(true); }, 1200);
  }
  cinCamsSync(); cinFit(); setTimeout(cinFit, 60);
}
async function cinLoginShow() {
  const b = $("cinLogin"); if (!b) return;
  const site = CIN.kind;
  if (!cinCanLogin(site)) { b.hidden = false; b.disabled = true; b.textContent = "solo lettura"; return; }
  const ok = await cinLoginState(site); if (!$("cinLogin")) return;
  b.hidden = false; b.disabled = ok; b.textContent = ok ? "✓ Connesso" : `Accedi per scrivere`;
}
async function cinLoginGo() {
  const site = CIN.kind;
  try {
    let ok = false;
    if (window.ecoPC?.webLogin) ok = await window.ecoPC.webLogin(site);
    else if (site === "tw" && nativeScreen()?.webLogin) ok = !!(await nativeScreen().webLogin({ site })).ok;
    if (ok) { toast(`✅ Accesso a ${site === "tw" ? "Twitch" : "YouTube"} fatto: ora puoi scrivere in chat`); cinChatReload(); }
  } catch (e) { toast(/implement/i.test(e?.message || "") ? "Per accedere serve l'app di Eco aggiornata (APK nuovo)" : "Accesso non riuscito"); }
  cinLoginShow();
}
// 🍪 la chat in grande, a tutto schermo: così il banner dei cookie del sito si vede tutto e "Accetta" si può premere
function cinCookiePop(first) {
  const site = CIN.kind, name = site === "tw" ? "Twitch" : "YouTube";
  $("cinCookiePop")?.remove();
  const d = document.createElement("div"); d.id = "cinCookiePop"; d.className = "cin-cookie-pop" + (site === "tw" ? " tw" : " yt");
  d.innerHTML = `<div class="ccp-card"><div class="ccp-top"><b>🍪 ${first ? `${name} vuole i cookie per la chat` : `Cookie della chat di ${name}`}</b>
      <small>Se qui sotto compare il messaggio dei cookie, premi <b>Accetta</b>, poi premi <b>Fatto</b>.</small></div>
    <iframe allow="clipboard-write" src="${esc(cinChatSrc())}"></iframe>
    <div class="ccp-bot"><button class="ccp-no" id="ccpNo">Non ora</button><button class="ccp-ok" id="ccpOk">Fatto ✓</button></div></div>`;
  document.body.appendChild(d);
  const close = ok => { try { localStorage.setItem("eco-cookie-" + site, ok ? "1" : "later"); } catch (e) {} d.remove(); if (ok) cinChatReload(); };
  $("ccpOk").onclick = () => close(true); $("ccpNo").onclick = () => close(false);
}
function cinChatReload() { const f = $("cinChatF"); if (f) f.src = f.src; }
window.ecoPC?.onYtOpen?.(id => { if (CIN.on) cinSwitchTo(String(id), "link"); });
window.ecoPC?.onWebLogin?.(s => { if (s?.ok) { toast("✅ Accesso fatto: ora puoi scrivere in chat"); cinChatReload(); } cinLoginShow(); });
let ytLoading = null;
function ytApi() {
  if (window.YT?.Player) return Promise.resolve();
  return ytLoading ||= new Promise((ok, no) => {
    window.onYouTubeIframeAPIReady = () => ok();
    const s = document.createElement("script"); s.src = "https://www.youtube.com/iframe_api"; s.onerror = () => { ytLoading = null; no(new Error("YouTube non risponde")); };
    document.head.appendChild(s);
    setTimeout(() => { if (!window.YT?.Player) { ytLoading = null; no(new Error("YouTube non risponde")); } }, 15000);
  });
}
async function cinYT() {
  CIN.ar = 16 / 9; cinFit();
  try { await ytApi(); } catch (e) { cinErr("😕 Non riesco a raggiungere YouTube: controlla internet"); return; }
  if (!CIN.on || !$("cinPlayer")) return;
  // con i comandi di YouTube: Eco guarda cosa premi (play, pausa, salti) e lo fa fare a tutti
  const vars = { controls: 1, fs: 1, rel: 0, playsinline: 1, iv_load_policy: 3, modestbranding: 1, start: Math.floor(CIN.pos || 0) };
  if (/^https?:/.test(location.origin)) vars.origin = location.origin;
  let p;
  p = new YT.Player("cinPlayer", { width: "100%", height: "100%", videoId: CIN.vid, playerVars: vars, events: {
    onReady: () => {
      CIN.P = { time: () => p.getCurrentTime?.() || 0, dur: () => p.getDuration?.() || 0, playing: () => p.getPlayerState?.() === 1, buffering: () => p.getPlayerState?.() === 3, state: () => p.getPlayerState?.(), vidNow: () => { try { return p.getVideoData?.()?.video_id || ""; } catch (e) { return ""; } },
        play: () => p.playVideo(), pause: () => p.pauseVideo(), seek: t => p.seekTo(t, true), rate: () => {}, muted: () => !!p.isMuted?.(),
        mute: () => p.mute(), unmute: () => p.unMute(), canPlayAt: () => p.getPlayerState?.() !== 3 && p.getPlayerState?.() !== -1,
        destroy: () => p.destroy(), ready: true };
      cinAfterReady();
      try { const d = p.getVideoData?.(); CIN.ytLive = !!(d?.isLive || p.getDuration?.() === 0); cinChatSync(); } catch (e) {}
      try { const d = p.getVideoData?.(); if (d?.title) ytxRemember({ id: CIN.vid, t: String(d.title).slice(0, 140), c: String(d.author || "").slice(0, 60) }); } catch (e) {}
    },
    onStateChange: e => { if (e.data === 0) { CIN.playing = false; cinUi(); } },
    onError: e => cinErr(e.data === 101 || e.data === 150 ? "😕 Chi ha caricato questo video non lo fa vedere fuori da YouTube: provane un altro"
      : e.data === 153 ? "😕 YouTube non ha accettato Eco: chiudi Eco del tutto (icona vicino all'orologio → Esci) e riaprila" : "😕 YouTube non riesce a far partire questo video"),
  } });
}
// appena il mio lettore è pronto: mi preparo al punto giusto (e se il film sta già andando, raggiungo gli altri)
function cinAfterReady() {
  if (CIN.P?.live) return;
  if (CIN.pendPrep) { const x = CIN.pendPrep; CIN.pendPrep = null; cinPrepare(x.id, x.pos); return; }
  cinPrepare(0, CIN.pos).then(() => { if (CIN.wantPlay) { CIN.wantPlay = false; cinPlayAt(cinNowPos(), 0); } });
}
const cinNowPos = () => CIN.playing ? CIN.pos + (performance.now() - CIN.at) / 1000 : CIN.pos;
// mi metto al punto "pos" e carico abbastanza da poter partire subito
async function cinPrepare(id, pos) {
  if (!CIN.P?.ready) { CIN.pendPrep = { id, pos }; return; }
  const tok = CIN.tok = (CIN.tok || 0) + 1, P0 = CIN.P;          // se nel frattempo cambia video, questa preparazione non vale più
  CIN.applying = true; CIN.cmdAt = performance.now(); clearTimeout(CIN.goT);
  CIN.P.pause(); CIN.P.rate(1); CIN.P.seek(pos); CIN.playing = false; CIN.pos = pos; CIN.at = performance.now();
  if (CIN.kind === "yt" || CIN.kind === "tk") {
    // YouTube (e TikTok) caricano davvero solo se partono: lo faccio partire muto un attimo, poi torno al punto giusto
    const wasMuted = P0.muted(); P0.mute(); P0.play();
    const t0 = performance.now();
    while (performance.now() - t0 < 8000 && !P0.playing() && tok === CIN.tok) await sleepMs(80);
    if (tok !== CIN.tok) return;
    P0.pause(); P0.seek(pos); await sleepMs(120); if (!wasMuted && !(CIN.kind === "tk" && TK.muted)) P0.unmute();
  } else {
    const t0 = performance.now(); while (performance.now() - t0 < 8000 && !P0.canPlayAt() && tok === CIN.tok) await sleepMs(80);
  }
  if (tok !== CIN.tok || CIN.P !== P0) return;
  CIN.applying = false; CIN.cmdAt = performance.now();
  if (id) cinToHost({ k: "ready", id });
}
// parto esattamente "fra delay ms" dal punto pos
function cinPlayAt(pos, delay) {
  clearTimeout(CIN.goT);
  const go = () => { if (!CIN.P?.ready) return; CIN.P.seek(pos); CIN.P.play(); CIN.playing = true; CIN.pos = pos; CIN.at = CIN.cmdAt = performance.now(); $("cinWait")?.classList.remove("on"); };
  if (delay > 15) CIN.goT = setTimeout(go, delay); else go();
}
// ---------- io premo i tasti ----------
function cinUserToggle() { if (!CIN.P?.ready) return; if (CIN.playing) cinUserPause(); else cinToHost({ k: "req", pos: CIN.P.time() }); }
function cinUserPause() { const pos = CIN.P.time(); cinPauseAt(pos); cinSend({ k: "pause", pos }); }
function cinUserSeek(pos) { if (CIN.playing) cinToHost({ k: "req", pos }); else { cinPauseAt(pos); cinSend({ k: "pause", pos }); } }
function cinPauseAt(pos) { clearTimeout(CIN.goT); CIN.playing = false; CIN.pos = pos; CIN.at = CIN.cmdAt = performance.now(); if (CIN.P?.ready) { CIN.P.pause(); CIN.P.seek(pos); } $("cinWait")?.classList.remove("on"); }
// ---------- il regista ----------
function onCinLocal(m) { onCin({ id: S.myId, name: S.name, inCall: true, self: true }, { ...m, gid: CIN.gid }); }
function cinHostPrep(pos) {
  const id = ++CIN.prepId; CIN.ready = new Set(); CIN.waitIds = new Set(cinOthers().map(p => p.id).concat(S.myId));
  cinSend({ k: "prep", id, pos }); $("cinWait")?.classList.add("on");
  cinPrepare(id, pos);
  clearTimeout(CIN.prepT); CIN.prepT = setTimeout(() => cinHostGo(id, pos), CIN.kind === "tk" ? 5000 : 9000);   // TikTok: video corti, aspetto meno   // chi non risponde in 9 s, lo aspetto dopo
}
function cinHostGo(id, pos) {
  if (id !== CIN.prepId || CIN.goneId === id) return; CIN.goneId = id; clearTimeout(CIN.prepT);
  const d = CIN.kind === "tk" ? 500 : 900; cinSend({ k: "go", id, pos, d }); cinPlayAt(pos, d);
}
// ogni 2 s: il regista dice dov'è; gli altri misurano il ritardo dei messaggi (ping)
function cinBeat() {
  if (!CIN.on) return;
  cinWho(); cinCamsSync();
  if (cinIsHost()) {
    for (const p of cinOthers()) {
      if (!CIN.acked.has(p.id)) sendTo(p, { t: "cin", gid: CIN.gid, ...cinLoadMsg() });
      else if (CIN.playing && CIN.P?.ready) sendTo(p, { t: "cin", gid: CIN.gid, k: "hb", pos: CIN.P.time() });
    }
  } else cinToHost({ k: "ping", t: performance.now() });
  // mi si è bloccato il video per caricare? fermo tutti e si riparte insieme
  if (CIN.playing && CIN.P?.ready && CIN.P.buffering()) {
    if ((CIN.bufN = (CIN.bufN || 0) + 1) >= 2 && performance.now() - (CIN.stallAt || 0) > 6000) { CIN.stallAt = performance.now(); cinToHost({ k: "stall", pos: CIN.P.time() }); }
  } else CIN.bufN = 0;
}
// guardo il lettore 4 volte al secondo: se hai premuto play/pausa o sei saltato in un altro punto
// (coi comandi di YouTube), lo dico a tutti. Subito dopo un mio comando non guardo: non è un tuo clic.
// hai cliccato un altro video DENTRO il lettore (es. "Altri video" alla fine o in pausa)? Lo metto per tutti
function cinSwitchTo(id, from) {
  if (!/^[\w-]{11}$/.test(id) || id === CIN.vid || CIN.switching || !S.inCall) return;
  CIN.switching = true;
  toast("▶ Cambio video per tutti");
  ytxRemember({ id });
  cinPick({ kind: "yt", vid: id, url: "https://youtu.be/" + id, start: 0 });
  log("cinema: altro video scelto", from || "nel lettore", id);
}
function cinUi() {
  const P = CIN.P;
  if (CIN.kind === "yt" && P?.ready && P.vidNow) { const id = P.vidNow(); if (id && id !== CIN.vid) { cinSwitchTo(id); return; } }
  if (!P?.ready || CIN.applying || P.live) return;
  if (performance.now() - (CIN.cmdAt || 0) < 1200 || performance.now() - (CIN.userAt || 0) < 1500) { CIN.lastT = P.time(); return; }
  const t = P.time(), on = P.playing(), buf = P.buffering();
  if (CIN.kind === "tk" && P.dur() > 1 && (CIN.lastT || 0) > P.dur() - 2 && t < 2) { CIN.pos = t; CIN.at = performance.now(); CIN.lastT = t; return; }   // è ripartito da capo (loop)
  const mark = () => { CIN.userAt = performance.now(); CIN.lastT = t; };
  if (!CIN.playing && on) { mark(); P.pause(); CIN.pos = t; CIN.at = performance.now(); cinToHost({ k: "req", pos: t }); return; }                 // hai premuto ▶
  if (CIN.playing && !on && !buf && !P.ended?.()) {                                                      // hai premuto ⏸
    if (CIN.kind === "yt" && P.state?.() === 0) { CIN.playing = false; return; }                        // finito
    mark(); cinPauseAt(t); cinSend({ k: "pause", pos: t }); return;
  }
  if (CIN.playing && on && Math.abs(t - cinNowPos()) > 1.6) { mark(); cinToHost({ k: "req", pos: t }); return; }   // salto mentre va
  if (!CIN.playing && !on && Math.abs(t - CIN.pos) > 1) { mark(); CIN.pos = t; CIN.at = performance.now(); cinSend({ k: "pause", pos: t }); return; }  // salto da fermo
  CIN.lastT = t;
}
function onCin(info, m) {
  if (!info.self && (!S.inCall || !info.inCall)) return;
  if (m.k === "load") {
    const v = m.kind === "yt" ? (/^[\w-]{11}$/.test(m.vid) ? m : null) : m.kind === "tw" ? (/^[a-z0-9_]{3,25}$/i.test(m.vid) ? m : null) : m.kind === "tk" ? (m.tk && Array.isArray(m.tk.q) ? m : null) : cinParse(m.url);
    if (!v) return;
    sendTo(info, { t: "cin", gid: m.gid, k: "ack" });
    if (CIN.on && CIN.gid === m.gid) return;
    CIN.gid = String(m.gid); CIN.host = String(m.host || info.id); CIN.acked.clear();
    if (m.kind === "tk") tkFromLoad(m.tk);
    cinLoad(m.kind, m.kind === "yt" ? m.vid : m.kind === "tw" ? String(m.vid).toLowerCase() : m.kind === "tk" ? (TK.q[TK.i]?.id || "") : "", m.kind === "yt" ? "https://youtu.be/" + m.vid : m.kind === "tw" ? "https://twitch.tv/" + m.vid : m.kind === "tk" ? "" : v.url, (+m.pos || 0) + (m.playing ? CIN.rtt / 2000 : 0), !!m.playing);
    if (m.kind === "tk") tkHello();
    toast(`🎬 ${info.name} ha aperto il cinema`);
    return;
  }
  if (m.gid !== CIN.gid || !CIN.on) return;
  const host = cinIsHost();
  if (/^tk/.test(m.k)) { if (CIN.kind === "tk") onTk(info, m, host); return; }
  switch (m.k) {
    case "ack": CIN.acked.add(info.id); break;
    case "end": cinFx(cinQuit); toast(`🎬 ${info.name} ha chiuso il cinema`); break;
    case "ping": sendTo(info, { t: "cin", gid: CIN.gid, k: "pong", t: m.t }); break;
    case "pong": { const r = performance.now() - (+m.t || 0); if (r > 0 && r < 5000) CIN.rtt = CIN.rtt * 0.7 + r * 0.3; break; }
    case "req": if (host) { if (CIN.playing) { cinPauseAt(CIN.P?.time() || CIN.pos); cinSend({ k: "pause", pos: CIN.pos }); } cinHostPrep(Math.max(0, +m.pos || 0)); } break;
    case "stall": if (host && CIN.playing) { const pos = Math.max(0, (CIN.P?.time() || +m.pos || 0) - 0.5); cinPauseAt(pos); cinSend({ k: "pause", pos }); cinHostPrep(pos); } break;
    case "ready": if (host && m.id === CIN.prepId) { CIN.ready.add(info.id); if ([...CIN.waitIds].every(i => CIN.ready.has(i) || !(i === S.myId || S.peers.get(i)?.inCall))) cinHostGo(m.id, CIN.pos); } break;
    case "prep": if (!info.self) { $("cinWait")?.classList.add("on"); cinPrepare(m.id, Math.max(0, +m.pos || 0)); } break;
    case "go": if (!info.self) cinPlayAt(Math.max(0, +m.pos || 0), Math.max(0, (+m.d || 0) - CIN.rtt / 2)); break;
    case "pause": if (!info.self) cinPauseAt(Math.max(0, +m.pos || 0)); break;
    case "hb": {
      if (info.self || !CIN.playing || !CIN.P?.ready || CIN.applying) break;
      const want = (+m.pos || 0) + CIN.rtt / 2000, cur = CIN.P.time(), D = CIN.kind === "tk" ? CIN.P.dur() : 0;
      let drift = cur - want; if (D > 1) { drift = ((drift % D) + D) % D; if (drift > D / 2) drift -= D; }
      CIN.pos = want; CIN.at = performance.now();
      if (Math.abs(drift) > 0.45) { CIN.P.seek(want); CIN.cmdAt = performance.now(); }                       // troppo sfasato: salto al punto giusto
      else if (CIN.kind === "file" && Math.abs(drift) > 0.08) { CIN.P.rate(drift > 0 ? 0.95 : 1.05); setTimeout(() => CIN.P?.rate(1), Math.min(1800, Math.abs(drift) / 0.05 * 1000)); }   // poco: accelero/rallento appena
      break;
    }
  }
}


/* ---------------- 🎤 CHOICER VOICER (imita il suono) ----------------
   1. Ognuno sceglie un suono da Myinstants e preme "Sono pronto".
   2. Per ogni suono (ordine a caso): si vede NOME + il pulsante per ascoltarlo quante volte vuoi.
   3. A turno, TUTTI lo imitano: chi tocca preme "Pronto", parte il 3-2-1 e registra.
   4. Il telefono/PC di chi imita confronta la sua voce col suono originale (forma dell'onda,
      volume nel tempo, altezza della voce, "colore" del suono) e dà un punteggio da 0 a 100.
   5. Alla fine: classifica con i punti totali. */
const CV = { on: false, gid: "", host: "", phase: "", players: new Map(), order: [], si: -1, turns: [], ti: -1, pts: new Map(), res: [], panel: false, buf: new Map(), feat: new Map() };
const cvSend = (m, only) => sendLive({ t: "cv", gid: CV.gid, ...m }, only);
const cvActive = () => [...CV.players.values()].filter(p => !p.spect && fpHere(p.id));
const cvOkSnd = s => s && typeof s.t === "string" && typeof s.mp3 === "string" && /^https:\/\/www\.myinstants\.com\/[\w\-./%]+\.mp3$/i.test(s.mp3) ? { t: s.t.slice(0, 60), mp3: s.mp3 } : null;
function cvEnsure(id) { if (!CV.players.has(id)) CV.players.set(id, { id, ready: false, spect: false, snd: null }); return CV.players.get(id); }
function cvReset(gid, host) {
  clearTimeout(CV.hostT); clearTimeout(CV.dogT); clearTimeout(CV.goT);
  Object.assign(CV, { on: true, gid, host, phase: "pick", players: new Map(), order: [], si: -1, turns: [], ti: -1, pts: new Map(), res: [], mySnd: null, list: null, q: "" });
  cvEnsure(S.myId);
  for (const p of S.peers.values()) if (p.inCall && p.name !== "…") cvEnsure(p.id);
}
function gamePanelFor(which) {
  wrCount("games");
  if (S.wb.open) closeWB();
  if (which !== "fp" && FP.on) fpQuit();
  if (which !== "cv" && CV.on) cvQuit();
  if (which !== "vc" && typeof VC !== "undefined" && VC.on) vcQuit();
  if (which !== "dd" && typeof DD !== "undefined" && DD.on) ddQuit();
  if (which !== "cin" && typeof CIN !== "undefined" && CIN.panel) cinHide();
  if (which !== "cin") $("call").classList.remove("cin-on", "cin-chat", "cin-full");
  if (which !== "pn" && typeof PN !== "undefined" && PN.open) pnClose();
}
function cvStart() {
  if (!S.inCall) return;
  if (CV.on && CV.phase !== "end") { cvShowPanel(); return; }
  gamePanelFor("cv");
  cvReset(Math.random().toString(36).slice(2, 10), S.myId);
  cvSend({ k: "open", host: S.myId });
  cvShowPanel();
}
function cvShowPanel() {
  if (!CV.panel && !CIN.fxBusy) setTimeout(cinFxIn, 0);
  gamePanelFor("cv");
  CV.panel = true; $("gamePanel").classList.add("open"); $("call").classList.add("game-on");
  cvPaint();
}
function cvHide() { CV.panel = false; $("gamePanel").classList.remove("open"); $("call").classList.remove("game-on"); }
function cvQuit() { clearTimeout(CV.hostT); clearTimeout(CV.dogT); clearTimeout(CV.goT); cvStopRec(); cvStopPlay(); CV.on = false; cvHide(); }
setInterval(() => {
  if (!CV.on || CV.host !== S.myId || CV.phase !== "pick") return;
  for (const p of S.peers.values()) if (p.inCall && p.name !== "…" && !CV.players.has(p.id)) { cvEnsure(p.id); cvSend({ k: "open", host: S.myId }, p.id); }
  cvMaybeGo();
}, 3000);

function onCV(info, m) {
  if (!S.inCall || typeof m.gid !== "string") return;
  if (m.k === "open") {
    if (CV.on && CV.gid === m.gid) return;
    gamePanelFor("cv");
    cvReset(m.gid, String(m.host || info.id)); cvEnsure(info.id);
    cvSend({ k: "hi" });
    toast(`🎤 ${info.name} ha avviato Choicer Voicer!`);
    cvShowPanel(); return;
  }
  if (!CV.on || m.gid !== CV.gid) return;
  const p = cvEnsure(info.id);
  if (m.k === "hi") {
    const me = CV.players.get(S.myId);
    if (me) cvSend({ k: "ready", on: !!me.ready, sp: me.spect ? 1 : 0, snd: me.ready ? me.snd : null }, info.id);
    if (CV.phase !== "pick" && CV.host === S.myId) cvSend({ k: "go", order: CV.order, turns: CV.turns }, info.id);
  } else if (m.k === "ready") {
    p.ready = !!m.on; p.spect = !!m.sp; p.snd = m.on ? cvOkSnd(m.snd) : null;
    if (p.snd) cvLoad(p.snd);
    cvPaint(); cvMaybeGo();
  } else if (m.k === "go") {
    if (Array.isArray(m.order) && Array.isArray(m.turns)) cvGo(m.order.filter(x => typeof x === "string").slice(0, 12), m.turns.filter(x => typeof x === "string").slice(0, 12));
  } else if (m.k === "sound") { cvSound(+m.si || 0);
  } else if (m.k === "turn") { cvTurn(+m.si || 0, +m.ti || 0);
  } else if (m.k === "rec") { if (CV.si === +m.si && CV.ti === +m.ti) { CV.recBy = info.id; CV.recAt = Date.now(); CV.recMs = Math.min(9000, +m.ms || 3000); cvPaint(); }
  } else if (m.k === "live") {
    if (CV.si === +m.si && CV.ti === +m.ti && CV.recBy === info.id && Array.isArray(m.e)) {
      CV.live = { by: info.id, e: m.e.slice(0, 120).map(v => Math.max(0, Math.min(1, (+v || 0) / 99))), p: +m.p || 0 };
      const cv = $("cvWave"), snd = CV.players.get(CV.order[CV.si])?.snd, ref = snd && CV.feat.get(snd.mp3);
      if (cv) cvDrawWave(cv, ref?.env, CV.live.e, CV.live.p, 120, cvColor(info.id));
    }
  } else if (m.k === "score") { cvGotScore(info.id, +m.si, +m.ti, +m.pts, m.env);
  } else if (m.k === "end") { if (CV.phase !== "end") cvEnd(); }
}

// --- suoni ---
async function cvLoad(snd) {
  if (CV.buf.has(snd.mp3)) return CV.buf.get(snd.mp3);
  const pr = (async () => {
    const ctx = ensureAudioCtx();
    const b = await ctx.decodeAudioData(await webGet(snd.mp3, true));
    CV.feat.set(snd.mp3, cvFeatures(b.getChannelData(0).slice(0, Math.min(b.length, b.sampleRate * 8)), b.sampleRate));
    if (CV.panel) cvPaint();
    return b;
  })();
  CV.buf.set(snd.mp3, pr);
  pr.catch(() => CV.buf.delete(snd.mp3));
  return pr;
}
async function cvPlay(snd) {
  cvStopPlay();
  try {
    const b = await cvLoad(snd), ctx = ensureAudioCtx();
    const src = ctx.createBufferSource(); src.buffer = b; src.connect(await callOut(ctx));   // lo senti solo tu
    src.start(0, 0, Math.min(b.duration, 8)); CV.playing = src;
    src.onended = () => { if (CV.playing === src) CV.playing = null; };
  } catch (e) { toast("Non riesco a scaricare questo suono"); }
}
function cvStopPlay() { try { CV.playing?.stop(); } catch (e) {} CV.playing = null; }
async function cvSearch(q) {
  CV.q = q; CV.list = null; cvPaint();
  try { CV.list = parseInstants(await webGet(q ? `${MI}/it/search/?name=${encodeURIComponent(q)}` : `${MI}/it/index/it/`)).slice(0, 30); }
  catch (e) { CV.list = []; toast("Non riesco a raggiungere Myinstants"); }
  if (CV.phase === "pick") cvPaint();
}
function cvReady(on) {
  const me = cvEnsure(S.myId);
  if (on && !CV.mySnd) { toast("Prima scegli un suono"); return; }
  me.spect = false; me.ready = on; me.snd = on ? CV.mySnd : null;
  cvSend({ k: "ready", on, snd: me.snd });
  cvPaint(); cvMaybeGo();
}
function cvSpectate() { const me = cvEnsure(S.myId); me.spect = true; me.ready = false; me.snd = null; cvSend({ k: "ready", on: false, sp: 1 }); cvPaint(); cvMaybeGo(); }
function cvMaybeGo() {
  if (!CV.on || CV.host !== S.myId || CV.phase !== "pick") return;
  const act = cvActive();
  clearTimeout(CV.goT);
  if (!act.length || !act.every(p => p.ready && p.snd)) return;
  CV.goT = setTimeout(() => {
    const a2 = cvActive(); if (CV.phase !== "pick" || !a2.length || !a2.every(p => p.ready && p.snd)) return;
    const shuf = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
    const order = shuf(a2.map(p => p.id)), turns = shuf(a2.map(p => p.id));
    cvSend({ k: "go", order, turns }); cvGo(order, turns);
  }, 1200);
}

// --- partita (chi l'ha avviata dà i tempi) ---
function cvGo(order, turns) {
  if (!order.length) return;
  CV.order = order; CV.turns = turns; CV.phase = "intro"; CV.pts = new Map(); CV.res = [];
  for (const id of order) { const s = CV.players.get(id)?.snd; if (s) cvLoad(s); }
  if (!CV.panel) cvShowPanel(); else cvPaint();
  if (CV.host === S.myId) { clearTimeout(CV.hostT); CV.hostT = setTimeout(() => cvHostSound(0), 3500); }
  else cvDog(15000, () => cvSound(0));
}
function cvDog(ms, fn) { clearTimeout(CV.dogT); if (CV.host !== S.myId) CV.dogT = setTimeout(() => { if (CV.on && CV.phase !== "end") fn(); }, ms); }
function cvHostSound(si) {
  if (!CV.on || CV.phase === "end") return;
  if (si >= CV.order.length) { cvSend({ k: "end" }); cvEnd(); return; }
  cvSend({ k: "sound", si }); cvSound(si);
  CV.hostT = setTimeout(() => cvHostTurn(si, 0), 6000);            // 6 secondi per ascoltarlo un paio di volte
}
function cvHostTurn(si, ti) {
  if (!CV.on || CV.phase === "end") return;
  if (ti >= CV.turns.length) { CV.hostT = setTimeout(() => cvHostSound(si + 1), 4500); return; }
  cvSend({ k: "turn", si, ti }); cvTurn(si, ti);
  // se chi tocca non preme "Pronto" entro 40 s, o non manda il punteggio, si va avanti
  CV.hostT = setTimeout(() => { cvGotScore(CV.turns[ti], si, ti, 0, null, true); }, 40000);
}
function cvSound(si) {
  if (si < 0 || si >= CV.order.length) return;
  cvStopRec(); CV.phase = "sound"; CV.si = si; CV.ti = -1; CV.recBy = null; CV.last = null;
  CV.res[si] ||= new Map();
  cvDog(60000, () => cvSound(si + 1 < CV.order.length ? si + 1 : (cvEnd(), si)));
  cvPaint();
}
function cvTurn(si, ti) {
  if (si !== CV.si) cvSound(si);
  CV.phase = "turn"; CV.ti = ti; CV.recBy = null; CV.live = null; cvPaint();
  cvDog(70000, () => cvTurn(si, ti + 1 < CV.turns.length ? ti + 1 : ti));
}
function cvGotScore(by, si, ti, pts, env, timeout) {
  if (!CV.on || si !== CV.si) return;
  const r = CV.res[si] ||= new Map();
  if (r.has(by)) return;
  pts = Math.max(0, Math.min(100, Math.round(+pts || 0)));
  r.set(by, { pts, env: Array.isArray(env) ? env.slice(0, 64).map(v => Math.max(0, Math.min(1, +v || 0))) : null, skip: !!timeout });
  CV.pts.set(by, (CV.pts.get(by) || 0) + pts);
  if (timeout && CV.host === S.myId) cvSend({ k: "score", si, ti, pts: 0 });
  CV.last = by; CV.phase = "score"; CV.recBy = null; cvPaint();
  if (CV.host === S.myId) { clearTimeout(CV.hostT); CV.hostT = setTimeout(() => cvHostTurn(si, ti + 1), 4000); }
}
function cvEnd() { clearTimeout(CV.hostT); clearTimeout(CV.dogT); cvStopRec(); CV.phase = "end"; cvPaint(); }

// --- registrare la mia imitazione ---
async function cvGoRec() {
  if (CV.phase !== "turn" || CV.turns[CV.ti] !== S.myId || CV.rec) return;
  const snd = CV.players.get(CV.order[CV.si])?.snd; if (!snd) return;
  let ref = CV.feat.get(snd.mp3);
  if (!ref) { try { await cvLoad(snd); ref = CV.feat.get(snd.mp3); } catch (e) {} }
  const refDur = ref ? ref.dur : 3;
  const ms = Math.round(Math.min(9000, Math.max(1800, refDur * 1000 * 1.35 + 600)));
  cvStopPlay();
  CV.rec = { phase: "count", ms }; CV.recBy = S.myId; CV.recMs = ms;
  cvSend({ k: "rec", si: CV.si, ti: CV.ti, ms });
  cvPaint();
  for (const n of ["3", "2", "1"]) { const el = $("cvCount"); if (el) el.textContent = n; await sleepMs(650); if (!CV.rec) return; }
  const tr = S.local?.getAudioTracks()[0]; if (!tr) { toast("Serve il microfono"); CV.rec = null; return; }
  const t2 = tr.clone(); t2.enabled = true;
  const ctx = ensureAudioCtx(), src = ctx.createMediaStreamSource(new MediaStream([t2]));
  const proc = ctx.createScriptProcessor(4096, 1, 1), chunks = [];
  const mute = ctx.createGain(); mute.gain.value = 0;
  proc.onaudioprocess = e => { if (CV.rec?.phase === "rec") chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
  src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  Object.assign(CV.rec, { phase: "rec", t0: performance.now(), src, proc, t2, chunks, sr: ctx.sampleRate });
  CV.recAt = Date.now(); cvPaint();
  const live = setInterval(() => cvDrawLive(), 80);
  await sleepMs(ms);
  clearInterval(live);
  const r = CV.rec; if (!r) return;
  cvStopRec();
  const n = chunks.reduce((a, c) => a + c.length, 0), all = new Float32Array(n); let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
  const mine = cvFeatures(all, r.sr);
  const { pts, env } = cvCompare(ref, mine);
  log(`choicer voicer: registrati ${(n / r.sr).toFixed(1)} s, suono originale ${ref ? ref.dur.toFixed(1) + " s" : "mancante"}, punti ${pts}`);
  cvSend({ k: "score", si: CV.si, ti: CV.ti, pts, env });
  cvGotScore(S.myId, CV.si, CV.ti, pts, env);
}
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
function cvStopRec() {
  const r = CV.rec; CV.rec = null; if (!r) return;
  try { r.src?.disconnect(); r.proc?.disconnect(); } catch (e) {}
  try { r.t2?.stop(); } catch (e) {}
}
// mentre registro: disegno la mia voce sopra l'onda del suono originale
function cvDrawLive() {
  const cv = $("cvWave"), r = CV.rec; if (!cv || !r || r.phase !== "rec") return;
  const sr = r.sr, all = r.chunks; const N = 120, perSlot = r.ms / 1000 * sr / N, env = [];
  let i = 0, acc = 0, cnt = 0;
  for (const c of all) for (let k = 0; k < c.length; k++) { acc += c[k] * c[k]; cnt++; if (cnt >= perSlot) { env.push(Math.sqrt(acc / cnt)); acc = 0; cnt = 0; i++; } }
  const snd = CV.players.get(CV.order[CV.si])?.snd, ref = snd && CV.feat.get(snd.mp3);
  const e = env.map(v => Math.max(0, Math.min(1, (20 * Math.log10(v + 1e-6) + 55) / 50))), prog = (performance.now() - r.t0) / r.ms;
  cvDrawWave(cv, ref ? ref.env : null, e, prog, N, cvColor(S.myId));
  if ((r.sent = (r.sent || 0) + 1) % 2 === 0) cvSend({ k: "live", si: CV.si, ti: CV.ti, p: +prog.toFixed(3), e: e.map(v => Math.round(v * 99)) });   // gli altri vedono la mia onda mentre la faccio
}

/* analisi del suono: ogni 20 ms → volume, "colore" (8 bande), altezza (se è una voce/nota) */
function cvFeatures(x, sr) {
  // porto a 8000 campioni al secondo (media dei campioni vicini)
  const k = Math.max(1, Math.round(sr / 8000)), n = Math.floor(x.length / k), y = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < k; j++) s += x[i * k + j]; y[i] = s / k; }
  const R = sr / k, hop = Math.round(R * 0.02), win = hop * 2, F = [];
  const bandsHz = [200, 350, 550, 800, 1150, 1600, 2300, 3200];
  for (let s = 0; s + win <= n; s += hop) {
    let e = 0; for (let i = s; i < s + win; i++) e += y[i] * y[i];
    const db = 10 * Math.log10(e / win + 1e-12);
    // bande con Goertzel
    const gz = f => { const w = 2 * Math.PI * f / R, c = 2 * Math.cos(w); let s1 = 0, s2 = 0; for (let i = s; i < s + win; i++) { const s0 = y[i] + c * s1 - s2; s2 = s1; s1 = s0; } return s1 * s1 + s2 * s2 - c * s1 * s2; };
    const bands = bandsHz.map(f => 10 * Math.log10((gz(f * 0.84) + gz(f) + gz(f * 1.18)) / 3 + 1e-12));   // 3 punti per banda: più stabile col rumore
    const bm = bands.reduce((a, b) => a + b, 0) / bands.length; for (let b = 0; b < bands.length; b++) bands[b] -= bm;
    // altezza (autocorrelazione 80-800 Hz)
    let best = 0; const e0 = e + 1e-12, L0 = Math.floor(R / 1000), L1 = Math.floor(R / 60), ac = new Float32Array(L1 + 2);
    for (let l = L0; l <= L1; l++) { let a = 0; for (let i = s; i < s + win - l; i++) a += y[i] * y[i + l]; ac[l] = a / e0; if (ac[l] > best) best = ac[l]; }
    let f0 = 0;                                                    // il primo picco quasi alto come il migliore: evita gli errori di ottava
    if (best > 0.5) for (let l = L0 + 1; l < L1; l++) if (ac[l] >= best * 0.86 && ac[l] >= ac[l - 1] && ac[l] >= ac[l + 1]) { f0 = R / l; break; }
    F.push({ db, bands, f0 });
  }
  if (!F.length) return { fr: [], dur: 0, env: [] };
  const mx = Math.max(...F.map(f => f.db));
  let a = F.findIndex(f => f.db > mx - 30), b = F.length - 1; while (b > a && F[b].db < mx - 30) b--;
  const fr = a < 0 ? [] : F.slice(a, b + 1);
  for (let i = 0; i < fr.length; i++) {                          // "colore" mediato su 3 fotogrammi
    const p = fr[Math.max(0, i - 1)].bands, q = fr[Math.min(fr.length - 1, i + 1)].bands;
    fr[i].sb = fr[i].bands.map((v, k) => (p[k] + v + q[k]) / 3);
  }
  const vf = fr.filter(f => f.f0).map(f => Math.log2(f.f0) * 12), med = vf.length ? vf.slice().sort((p, q) => p - q)[vf.length >> 1] : 0;
  for (const f of fr) { f.e = Math.max(0, Math.min(1, (f.db - mx + 40) / 40)); f.p = f.f0 ? Math.log2(f.f0) * 12 - med : null; }
  // 64 punti per disegnare l'onda (volume nel tempo)
  const env = []; for (let i = 0; i < 64; i++) { const j = Math.floor(i / 64 * fr.length); env.push(fr[j] ? fr[j].e : 0); }
  return { fr, dur: fr.length * 0.02, env, voiced: fr.length ? vf.length / fr.length : 0 };
}
// confronto con allineamento elastico (DTW): conta la forma, non il tempo esatto
function cvCompare(ref, me) {
  if (!ref || !ref.fr.length || !me.fr.length) return { pts: 0, env: me?.env || [] };
  const A = ref.fr, B = me.fr, n = A.length, m = B.length;
  const useP = ref.voiced > 0.3;
  const dist = (a, b) => {
    let d = Math.abs(a.e - b.e) * 1.0;
    let dot = 0, na = 0, nb = 0; for (let i = 0; i < 8; i++) { dot += a.sb[i] * b.sb[i]; na += a.sb[i] ** 2; nb += b.sb[i] ** 2; }
    const both = a.p != null && b.p != null;
    d += (1 - dot / (Math.sqrt(na * nb) + 1e-9)) * (both ? 0.2 : 0.6);   // due voci diverse hanno "colori" diversi: conta di più la melodia
    if (useP) d += both ? Math.min(1, Math.abs(a.p - b.p) / 6) * 0.8 : (a.p != null) !== (b.p != null) ? 0.35 : 0;
    return d;
  };
  const band = Math.max(Math.abs(n - m) + 5, Math.round(Math.max(n, m) * 0.3));
  let prev = new Float64Array(m + 1).fill(Infinity), cur = new Float64Array(m + 1), len = new Float64Array(m + 1), plen = new Float64Array(m + 1);
  prev[0] = 0;
  for (let i = 1; i <= n; i++) {
    cur.fill(Infinity); len.fill(0);
    const jc = Math.round(i * m / n), j0 = Math.max(1, jc - band), j1 = Math.min(m, jc + band);
    for (let j = j0; j <= j1; j++) {
      const c = dist(A[i - 1], B[j - 1]);
      let best = prev[j - 1], bl = plen[j - 1];
      if (prev[j] < best) { best = prev[j]; bl = plen[j]; }
      if (cur[j - 1] < best) { best = cur[j - 1]; bl = len[j - 1]; }
      cur[j] = best + c; len[j] = bl + 1;
    }
    [prev, cur] = [cur, prev]; [plen, len] = [len, plen];
  }
  const avg = prev[m] / Math.max(1, plen[m]);
  const durR = Math.min(n, m) / Math.max(n, m);
  const sim = Math.exp(-avg * 1.6);                                // 0 (diversissimo) … 1 (uguale)
  const raw = sim * (0.55 + 0.45 * durR);
  const pts = Math.round(Math.max(0, Math.min(1, (raw - 0.22) / 0.62)) * 100);
  return { pts, env: me.env };
}
// slots: quanti punti avrà l'onda alla fine (mentre registri cresce da sinistra a destra, senza allungarsi)
// il colore dell'onda di chi imita: verde se ha la telecamera accesa, altrimenti i colori del suo sfondo
function cvColor(id) {
  const me = id === S.myId, p = me ? null : S.peers.get(id);
  const cam = me ? S.cam && !S.noCamera : !!p?.cam;
  if (cam) return null;
  const L = (me ? S.look : p?.look) || defaultLook(me ? S.name : p?.name || "?");
  const lift = hex => {                                   // gli sfondi sono scuri: li schiarisco quanto basta per vederli
    const m = /^#?([\da-f]{6})$/i.exec(hex || ""); if (!m) return "#22c55e";
    let [r, g, b] = [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16) / 255);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
    let h = 0, sa = 0;
    if (d) { sa = d / (1 - Math.abs(2 * l - 1)); h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h = (h * 60 + 360) % 360; }
    return `hsl(${Math.round(h)} ${Math.round(Math.max(sa, d ? 0.55 : 0) * 100)}% ${Math.round(Math.max(l, 0.62) * 100)}%)`;
  };
  const a = lift(L.b1), b = L.bType === "solid" ? a : lift(L.b2 || L.b1);
  return [a, b];
}
function cvDrawWave(cv, ref, mine, prog, slots, cols) {
  const g = cv.getContext("2d"), W = cv.width = cv.clientWidth * (devicePixelRatio || 1), H = cv.height = cv.clientHeight * (devicePixelRatio || 1);
  g.clearRect(0, 0, W, H);
  const draw = (arr, col, total) => {
    if (!arr?.length) return;
    const X = i => i / Math.max(1, (total || arr.length) - 1) * W;
    g.beginPath(); g.moveTo(0, H / 2);
    arr.forEach((v, i) => g.lineTo(X(i), H / 2 - v * H * 0.45));
    for (let i = arr.length - 1; i >= 0; i--) g.lineTo(X(i), H / 2 + arr[i] * H * 0.45);
    g.closePath(); g.fillStyle = col; g.fill();
  };
  draw(ref, "#ffffff40");
  let col = "#22c55ecc";
  if (cols) { col = g.createLinearGradient(0, 0, W, 0); col.addColorStop(0, cols[0]); col.addColorStop(1, cols[1]); g.globalAlpha = 0.9; }
  if (mine?.length) draw(mine.length > 1 ? mine : [0, 0], col, slots);
  g.globalAlpha = 1;
  if (prog != null) { g.fillStyle = "#fff"; g.fillRect(Math.min(1, prog) * W - 1, 0, 2, H); }
}

// --- disegno ---
function cvChips(withPts) {
  const ids = CV.phase === "pick" ? [...CV.players.keys()].filter(fpHere) : CV.turns;
  return ids.map(id => {
    const p = CV.players.get(id) || {};
    const cls = withPts ? (CV.recBy === id ? " ok" : "") : p.spect ? " sp" : p.ready ? " ok" : "";
    const tail = withPts ? `<b>⭐ ${CV.pts.get(id) || 0}</b>` : p.spect ? " · guarda" : p.ready ? " ✓" : " · sceglie…";
    return `<span class="fp-chip${cls}">${fpAv(id)}${esc(fpName(id))}${tail}</span>`;
  }).join("");
}
function cvPaint() {
  const g = $("gamePanel"); if (!CV.panel) return;
  const X = `<button class="fp-x" id="cvX" title="Chiudi">✕</button>`;
  if (CV.phase === "pick") {
    const me = CV.players.get(S.myId) || {}, act = cvActive(), ready = act.filter(p => p.ready).length;
    if (!CV.list && !CV.loading) { CV.loading = true; cvSearch("").finally(() => CV.loading = false); }
    g.innerHTML = X + `<div class="fp-card">
      <div class="fp-title">🎤 Choicer Voicer</div>
      <div class="fp-rules">Scegli un suono da Myinstants. Poi, per ogni suono, <b>tutti</b> devono imitarlo: più la tua voce segue l'onda del suono originale, più punti fai!</div>
      ${CV.mySnd ? `<div class="cv-pick"><button class="cv-play" id="cvMinePlay">▶</button><b>${esc(CV.mySnd.t)}</b></div>` : ""}
      ${me.ready ? `<button class="fp-btn alt" id="cvUnready">Cambia suono</button>` : `<button class="fp-btn" id="cvReady" ${CV.mySnd ? "" : "disabled"}>✅ Sono pronto</button>`}
      ${me.ready ? "" : `<form class="sb-search cv-search" id="cvSearchF"><input id="cvQ" placeholder="Cerca un suono su Myinstants…" value="${esc(CV.q || "")}"><button>Cerca</button></form>
      <div class="cv-list" id="cvList">${CV.list == null ? `<div class="fp-rules">Carico i suoni…</div>` : CV.list.length ? CV.list.map((s, i) => `<div class="cv-row${CV.mySnd?.mp3 === s.mp3 ? " sel" : ""}"><button class="cv-play" data-i="${i}">▶</button><span>${esc(s.t)}</span><button class="cv-choose" data-i="${i}">${CV.mySnd?.mp3 === s.mp3 ? "✓ Scelto" : "Scegli"}</button></div>`).join("") : `<div class="fp-rules">Nessun suono trovato</div>`}</div>`}
      ${me.spect ? "" : `<button class="fp-link" id="cvSpect">Non gioco, guardo e basta</button>`}
      <div class="fp-players">${cvChips(false)}</div>
      <div class="fp-rules">${ready} di ${act.length} pronti · la partita parte da sola quando tutti sono pronti</div>
    </div>`;
    $("cvSearchF") && ($("cvSearchF").onsubmit = e => { e.preventDefault(); cvSearch($("cvQ").value.trim()); });
    g.querySelectorAll(".cv-row .cv-play").forEach(b => b.onclick = () => cvPlay(CV.list[+b.dataset.i]));
    g.querySelectorAll(".cv-choose").forEach(b => b.onclick = () => { CV.mySnd = cvOkSnd(CV.list[+b.dataset.i]); if (!CV.mySnd) return toast("Questo suono non si può usare"); cvLoad(CV.mySnd); cvPaint(); });
    $("cvMinePlay") && ($("cvMinePlay").onclick = () => cvPlay(CV.mySnd));
    $("cvReady") && ($("cvReady").onclick = () => cvReady(true));
    $("cvUnready") && ($("cvUnready").onclick = () => cvReady(false));
    $("cvSpect") && ($("cvSpect").onclick = () => cvSpectate());
  } else if (CV.phase === "intro") {
    g.innerHTML = X + `<div class="fp-card"><div class="fp-title">Si parte! 🎤</div>
      <div class="fp-rules">Ordine dei suoni: ${CV.order.map((id, i) => `<b>${i + 1}. ${esc(fpName(id))}</b>`).join(" · ")}<br>Ordine per imitare: ${CV.turns.map(id => esc(fpName(id))).join(" → ")}</div>
      <div class="fp-rules">Ascolta bene ogni suono: poi tocca a voi! 👂</div></div>`;
  } else if (CV.phase === "sound" || CV.phase === "turn" || CV.phase === "score") {
    const owner = CV.order[CV.si], snd = CV.players.get(owner)?.snd, turnId = CV.turns[CV.ti];
    const mine = CV.phase === "turn" && turnId === S.myId, r = CV.res[CV.si], last = CV.last && r?.get(CV.last);
    let action = "";
    if (CV.phase === "sound") action = `<div class="fp-rules">Ascoltatelo bene… tra poco si imita! 👂</div>`;
    else if (CV.phase === "turn" && CV.recBy) action = `<div class="cv-turn">${CV.recBy === S.myId ? (CV.rec?.phase === "count" ? `<div class="fp-count" id="cvCount">3</div>` : `<b>🔴 Imita adesso!</b>`) : `🔴 <b>${esc(fpName(CV.recBy))}</b> sta imitando…`}</div>`;
    else if (mine) action = `<div class="cv-turn"><b>🎤 Tocca a te!</b> Ascolta quanto vuoi, poi premi Pronto</div><button class="fp-btn" id="cvGo">🎙️ Pronto</button>`;
    else if (CV.phase === "turn") action = `<div class="cv-turn">Tocca a <b>${esc(fpName(turnId))}</b>…</div>`;
    else if (last) action = `<div class="cv-score">${esc(fpName(CV.last))}: <b>${last.skip ? "saltato" : last.pts + " punti"}</b> ${last.pts >= 80 ? "🔥" : last.pts >= 60 ? "👏" : last.pts >= 35 ? "🙂" : "😅"}</div>`;
    g.innerHTML = X + `<div class="fp-show cv-show">
      <div class="fp-name">${esc(fpName(owner).toUpperCase())}</div>
      <div class="fp-rules">${esc(snd?.t || "")} · suono ${CV.si + 1} di ${CV.order.length}</div>
      <button class="cv-big" id="cvListen" ${CV.recBy ? "disabled" : ""}>▶ Ascolta</button>
      <canvas class="cv-wave" id="cvWave"></canvas>
      ${action}
      <div class="fp-players">${cvChips(true)}</div>
    </div>`;
    $("cvListen").onclick = () => snd && cvPlay(snd);
    $("cvGo") && ($("cvGo").onclick = () => cvGoRec());
    const ref = snd && CV.feat.get(snd.mp3);
    requestAnimationFrame(() => { const cv = $("cvWave"); if (!cv) return;
      const lv = CV.phase === "turn" && CV.recBy && CV.recBy !== S.myId && CV.live?.by === CV.recBy ? CV.live : null;
      if (lv) cvDrawWave(cv, ref?.env, lv.e, lv.p, 120, cvColor(CV.recBy));
      else cvDrawWave(cv, ref?.env, CV.phase === "score" ? last?.env : null, null, null, CV.phase === "score" ? cvColor(CV.last) : null); });
  } else if (CV.phase === "end") {
    const ids = CV.turns.slice().sort((a, b) => (CV.pts.get(b) || 0) - (CV.pts.get(a) || 0));
    const top = Math.max(...ids.map(id => CV.pts.get(id) || 0));
    g.innerHTML = X + `<div class="fp-card">
      <div class="fp-title">Risultati 🎤</div>
      <div class="fp-res">${ids.map(id => { const n = CV.pts.get(id) || 0, win = n === top && n > 0;
        return `<div class="fp-row${win ? " win" : ""}">${fpAv(id)}<div class="nm">${esc(fpName(id))}${id === S.myId ? " (tu)" : ""}<small>${win ? "🏆 Il miglior imitatore!" : `media ${Math.round(n / Math.max(1, CV.order.length))} punti a suono`}</small></div><div class="n">⭐ ${n}</div></div>`; }).join("")}</div>
      <div class="fp-btns"><button class="fp-btn alt" id="cvClose">Chiudi</button><button class="fp-btn" id="cvAgain">🔁 Nuovo round</button></div>
    </div>`;
    $("cvClose").onclick = () => cvQuit();
    $("cvAgain").onclick = () => cvStart();
  }
  $("cvX").onclick = () => {
    if (CV.phase === "pick" && !CV.players.get(S.myId)?.spect) cvSpectate();
    if (CV.phase === "end") cinFx(cvQuit); else { cinFx(cvHide); toast("🎤 La partita continua: la riapri da Giochi"); }
  };
}

// ---- 🔈 volume della chiamata (le voci degli amici): da 0 (zitti del tutto) a 100 ----
S.callVol = Math.max(0, Math.min(1, +(localStorage.getItem("eco-callvol") ?? 100) / 100));
S.sbHear = Math.max(0, Math.min(1, +(localStorage.getItem("eco-sbhear") ?? 100) / 100));
function callVolPaint() {
  const v = Math.round(S.callVol * 100), r = $("callVol");
  r.value = v; r.style.setProperty("--p", v + "%");
  $("callVolN").textContent = v ? v + "%" : "Muto";
  $("callVolIco").textContent = v === 0 ? "🔇" : v < 40 ? "🔈" : v < 75 ? "🔉" : "🔊";
}
$("callVol").oninput = () => {
  S.callVol = $("callVol").value / 100; localStorage.setItem("eco-callvol", $("callVol").value);
  document.querySelectorAll(".tile audio").forEach(a => a.volume = S.callVol);
  callVolPaint();
};
$("callVolIco").onclick = () => {
  if (S.callVol > 0) { S.callVolWas = S.callVol; $("callVol").value = 0; } else $("callVol").value = Math.round((S.callVolWas || 1) * 100);
  $("callVol").oninput();
};
callVolPaint();
// 🎺 volume della soundboard (i suoni che senti tu, tuoi e degli amici)
function sbHearPaint() {
  const v = Math.round(S.sbHear * 100), r = $("sbHear");
  r.value = v; r.style.setProperty("--p", v + "%");
  $("sbHearN").textContent = v ? v + "%" : "Muto";
  $("sbHearIco").textContent = v === 0 ? "🔇" : "🎺";
  if ($("sbVol")) $("sbVol").value = v;                                  // la barra nel pannello dei suoni è la stessa
}
$("sbHear").oninput = () => sbHearSet($("sbHear").value / 100);
$("sbHearIco").onclick = () => {
  if (S.sbHear > 0) { S.sbHearWas = S.sbHear; $("sbHear").value = 0; } else $("sbHear").value = Math.round((S.sbHearWas || 1) * 100);
  $("sbHear").oninput();
};
sbHearPaint();

// ---- 🔊 vivavoce / 📱 all'orecchio (solo telefono Android) ----
const hasSpk = () => !!nativeScreen()?.setSpeaker;
const spkPref = () => localStorage.getItem("eco-spk") !== "0";
async function spkApply() {
  if (!hasSpk() || !S.inCall) return;
  let r = null;
  // il sensore di prossimità (schermo che si spegne avvicinando il telefono all'orecchio) solo se la MIA telecamera è spenta:
  // in videochiamata bastava un dito vicino alla fotocamera davanti per spegnere lo schermo
  try { r = await nativeScreen().setSpeaker({ on: S.spkOn, hq: hqPref(), prox: !(S.cam && !S.noCamera) }); S.headset = !!r?.headset; } catch (e) {}
  if (r?.hq && !S.hqToast) { S.hqToast = 1; toast(r.kind === "bluetooth" ? "🎧 Cuffie in alta qualità (parli col microfono del telefono)" : "🎧 Cuffie in alta qualità"); }
  const lbl = S.headset ? "Cuffie" : S.spkOn ? "Vivavoce" : "All'orecchio";
  $("miSpkTxt").textContent = lbl; $("miSpk").classList.toggle("on", S.spkOn);
}
const hqPref = () => localStorage.getItem("eco-hq") !== "0";
function spkPaintSeg() {
  $("spkSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === (spkPref() ? "1" : "0")));
  $("hqSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === (hqPref() ? "1" : "0")));
}
if (hasSpk()) {
  $("miSpk").classList.remove("hidden"); $("spkSetWrap").style.display = "";
  $("miSpk").onclick = () => { S.spkOn = !S.spkOn; spkApply(); toast(S.spkOn ? "🔊 Vivavoce" : "📱 All'orecchio: avvicina il telefono"); };
  $("spkSeg").querySelectorAll("button").forEach(b => b.onclick = () => { localStorage.setItem("eco-spk", b.dataset.v); spkPaintSeg(); });
  $("hqSeg").querySelectorAll("button").forEach(b => b.onclick = () => { localStorage.setItem("eco-hq", b.dataset.v); spkPaintSeg(); S.hqToast = 0; spkApply(); });
  spkPaintSeg();
  // Android a volte rimette l'audio dove vuole lui: ogni tanto lo riporto dove hai scelto
  setInterval(() => { if (S.inCall) spkApply(); }, 4000);
}

// audio che esce dal PC (Windows): richiesta "desktop" separata, tengo solo l'audio.
// Provo con la cancellazione dell'eco: così le voci degli amici che escono dalle casse non tornano indietro a loro.
async function pcAudioTrack() {
  const tries = [
    { audio: { mandatory: { chromeMediaSource: "desktop" }, echoCancellation: true, noiseSuppression: false, autoGainControl: false }, video: { mandatory: { chromeMediaSource: "desktop", maxWidth: 160, maxHeight: 90, maxFrameRate: 1 } } },
    { audio: { mandatory: { chromeMediaSource: "desktop" } }, video: { mandatory: { chromeMediaSource: "desktop", maxWidth: 160, maxHeight: 90, maxFrameRate: 1 } } },
  ];
  for (const c of tries) {
    try {
      const st = await navigator.mediaDevices.getUserMedia(c);
      st.getVideoTracks().forEach(t => t.stop());
      const at = st.getAudioTracks()[0];
      if (at) { log("audio del PC preso", JSON.stringify(at.getSettings?.() || {})); return at; }
    } catch (e) { log("audio del PC non disponibile:", e.name, e.message); }
  }
  toast("Non riesco a prendere l'audio del PC: condivido solo lo schermo");
  return null;
}

// ================= 😴 "SEI ANCORA LÌ?" =================
// In chiamata: se per tanti minuti non parli e non tocchi niente, ti chiedo se ci sei.
// Vale anche con l'app in sottofondo (fuori dall'app arriva una notifica del telefono/PC).
// Non ti butta fuori da solo: dopo 10 secondi dall'avviso sono gli amici che possono farti uscire.
const afkMin = () => { const v = localStorage.getItem("eco-afk"); return v == null ? 5 : +v || 0; };
S.afkLast = Date.now();
const afkActive = () => { S.afkLast = Date.now(); if (S.afkEl || S.afkDeadline) afkHide(); };
for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) addEventListener(ev, afkActive, { capture: true, passive: true });
document.addEventListener("visibilitychange", () => { if (!document.hidden) afkActive(); });      // tornare nell'app = ci sei
const AFK_WAIT = () => (+QS.get("afkwait") || 10) * 1000;         // dopo quanto gli amici possono farti uscire
function afkHide() {
  const was = !!S.afkDeadline;
  clearInterval(S.afkT); S.afkEl?.remove(); S.afkEl = null; S.afkDeadline = 0;
  nativeScreen()?.notifyAfk?.({ cancel: true }).catch(() => {});
  try { S.afkNote?.close(); } catch (e) {} S.afkNote = null;
  if (was && S.inCall) sendLive({ t: "afkw", on: false });         // agli amici: "ci sono di nuovo"
}
function afkBeep() {
  try { const ctx = ensureAudioCtx(), o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = 880; g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
    o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.4); } catch (e) {}
  try { navigator.vibrate?.([200, 100, 200]); } catch {}
}
// voce "vera": leggo il microfono adesso (in sottofondo il misuratore può restare fermo all'ultimo valore)
function afkVoice() {
  const m = S.meters.get("me"); if (!m || !S.mic || S.audioCtx?.state !== "running") return false;
  m.an.getByteTimeDomainData(m.buf);
  let sum = 0, h = 0; for (let i = 0; i < m.buf.length; i++) { const x = (m.buf[i] - 128) / 128; sum += x * x; h = (h * 31 + m.buf[i]) | 0; }
  const fresh = h !== S.afkHash; S.afkHash = h;
  return fresh && Math.sqrt(sum / m.buf.length) > 0.045;
}
// L'avviso NON ti butta fuori da solo: dopo 10 secondi sono gli amici che possono decidere di farti uscire.
function afkWarn() {
  if (S.afkDeadline) return;
  const wait = AFK_WAIT(), secs = Math.round(wait / 1000);
  S.afkDeadline = Date.now();                                                    // = quando è comparso l'avviso
  const el = document.createElement("div"); el.className = "afk";
  el.innerHTML = `<b>Sei ancora lì? 😴</b><p id="afkP">Non parli e non tocchi niente da un po'. Tra poco gli amici potranno farti uscire dalla chiamata.</p><div class="n" id="afkN">${secs}</div><i><u id="afkBar" style="width:100%"></u></i><button id="afkOk">👋 Sono qui!</button>`;
  document.body.appendChild(el); S.afkEl = el;
  $("afkOk").onclick = afkActive;
  afkBeep();
  sendLive({ t: "afkw", on: true, ago: 0 });
  // fuori dall'app: notifica vera del telefono / di Windows
  if (document.hidden || !document.hasFocus()) {
    nativeScreen()?.notifyAfk?.({ secs, text: "Gli amici possono farti uscire dalla chiamata. Tocca per restare." }).catch(() => {});
    if (window.ecoPC && "Notification" in window) { try { S.afkNote = new Notification("Sei ancora lì? 😴", { body: "Gli amici possono farti uscire dalla chiamata. Clicca qui per restare.", requireInteraction: true }); S.afkNote.onclick = () => { afkActive(); window.ecoPC?.show?.(); }; } catch (e) {} }
  }
  let lastBeep = Date.now(), lastSay = Date.now();
  clearInterval(S.afkT);
  S.afkT = setInterval(() => {
    const ago = Date.now() - S.afkDeadline, left = Math.max(0, Math.ceil((wait - ago) / 1000));
    const n = $("afkN"), b = $("afkBar"), p = $("afkP");
    if (n) n.textContent = left ? left : "👀"; if (b) b.style.width = (left / secs * 100) + "%";
    if (!left && p && !p.dataset.done) { p.dataset.done = 1; p.textContent = "Adesso gli amici possono farti uscire dalla chiamata. Tocca qui se ci sei!"; }
    if (Date.now() - lastBeep > 15000) { lastBeep = Date.now(); afkBeep(); }
    if (Date.now() - lastSay > 4000) { lastSay = Date.now(); sendLive({ t: "afkw", on: true, ago }); }   // ripeto: così lo sa anche chi entra dopo
  }, 1000);
}
// un amico ti ha fatto uscire (vale solo se l'avviso è ancora lì da almeno 10 secondi)
function afkKicked(info) {
  if (!S.afkDeadline || Date.now() - S.afkDeadline < AFK_WAIT() - 1500) return;
  afkHide();
  if (!S.inCall) return;
  sendLive({ t: "afk", by: info?.name || "" });            // agli altri: "si era addormentato"
  leaveCall(true); show("room"); renderAll();
  toast(`😴 ${info?.name || "Un amico"} ti ha fatto uscire dalla chiamata perché eri inattivo`);
  log("uscito dalla chiamata per inattività (deciso da " + (info?.name || "?") + ")");
}
setInterval(() => {
  if (!S.inCall) { S.afkLast = Date.now(); if (S.afkDeadline) afkHide(); return; }
  if (afkVoice() || S.share) S.afkLast = Date.now();       // parli (o stai condividendo lo schermo)
  if (S.afkDeadline) { if (Date.now() - S.afkLast < 3000) afkHide(); return; }
  const m = afkMin();
  if (m && Date.now() - S.afkLast > m * 60000) afkWarn();
}, 1000);
// --- dalla parte degli amici: sul suo riquadro "😴 Inattivo", e dopo 10 secondi il pulsante "Fai uscire" ---
function onAfkW(info, m) {
  if (m.on) { info.afkWarnAt = now() - Math.max(0, +m.ago || 0); info.afkSeen = now(); }
  else { info.afkWarnAt = 0; info.afkToast = false; }
  afkTiles();
}
function afkTiles() {
  for (const p of S.peers.values()) {
    if (p.afkWarnAt && (!p.inCall || now() - (p.afkSeen || 0) > 15000)) { p.afkWarnAt = 0; p.afkToast = false; }   // è uscito o non ne so più niente
    const t = $("grid")?.querySelector(`.tile[data-id="${CSS.escape(p.id)}"]`);
    const ready = !!p.afkWarnAt && now() - p.afkWarnAt >= AFK_WAIT();
    if (ready && !p.afkToast && S.inCall) { p.afkToast = true; toast(`😴 ${p.name} non risponde: puoi farlo uscire dal suo riquadro`); }
    if (!t) continue;
    let b = t.querySelector(".afk-pill");
    if (!p.afkWarnAt) { b?.remove(); continue; }
    if (!b) { b = document.createElement("button"); b.className = "afk-pill"; t.appendChild(b); }
    b.classList.toggle("ready", ready); b.disabled = !ready;
    b.textContent = ready ? "😴 Fai uscire" : `😴 Inattivo · ${Math.max(1, Math.ceil((AFK_WAIT() - (now() - p.afkWarnAt)) / 1000))}`;
    b.onclick = e => { e.stopPropagation(); if (!b.classList.contains("ready")) return; sendLive({ t: "afkkick" }, p.id); b.textContent = "😴 Lo faccio uscire…"; b.disabled = true; };
  }
}
setInterval(afkTiles, 1000);
function paintAfkSeg() { $("afkSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", +b.dataset.v === afkMin())); }
$("afkSeg").querySelectorAll("button").forEach(b => b.onclick = () => { localStorage.setItem("eco-afk", b.dataset.v); paintAfkSeg(); });
paintAfkSeg();

// PNGTuber che dorme: l'immagine "Ferma" girata sdraiata (una volta sola, poi la ricordo)
const SLEEP_CACHE = new Map();
function sleepSprite(src, flip) {
  const k = (flip ? "f" : "n") + src.length + src.slice(-40);
  if (!SLEEP_CACHE.has(k)) SLEEP_CACHE.set(k, new Promise(ok => {
    const im = new Image();
    im.onload = () => {
      const w = im.naturalWidth, h = im.naturalHeight, cv = document.createElement("canvas"); cv.width = h; cv.height = w;
      const g = cv.getContext("2d");
      g.translate(h / 2, w / 2); g.rotate(-Math.PI / 2); if (flip) g.scale(1, -1);      // sdraiato (testa a sinistra, o a destra se ribaltato)
      g.drawImage(im, -w / 2, -h / 2);
      ok(cv.toDataURL("image/png"));
    };
    im.onerror = () => ok("");
    im.src = src;
  }));
  return SLEEP_CACHE.get(k);
}

// ================= 📸 SCATTA UNA FOTO =================
// Per la foto profilo e per le immagini del PNGTuber. Fotocamera davanti/dietro, autoscatto.
const SHOT = { facing: "user" };
async function shotOpen(onPhoto) {
  SHOT.onPhoto = onPhoto;
  $("shot").classList.remove("hidden");
  $("shotTimer").checked = localStorage.getItem("eco-shot-timer") === "1";
  await shotStart();
}
async function shotStart() {
  shotStopStream();
  const v = $("shotVid");
  try {
    // in chiamata uso la fotocamera che è già accesa (il telefono non ne apre due insieme)
    const live = S.inCall && S.local?.getVideoTracks()[0];
    if (live && live.readyState === "live" && SHOT.facing === (S.facing || "user")) { SHOT.stream = new MediaStream([live.clone()]); }
    else SHOT.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: SHOT.facing, width: { ideal: 1280 }, height: { ideal: 1280 } }, audio: false });
    v.srcObject = SHOT.stream; v.classList.toggle("mirror", SHOT.facing === "user");
    await v.play().catch(() => {});
  } catch (e) { toast("Non riesco ad aprire la fotocamera"); shotClose(); }
}
function shotStopStream() { SHOT.stream?.getTracks().forEach(t => t.stop()); SHOT.stream = null; }
function shotClose() { clearInterval(SHOT.cd); $("shotCount").textContent = ""; shotStopStream(); $("shotVid").srcObject = null; $("shot").classList.add("hidden"); }
function shotTake() {
  const v = $("shotVid"), w = v.videoWidth, h = v.videoHeight; if (!w) return;
  const sz = Math.min(w, h), cv = document.createElement("canvas"); cv.width = cv.height = Math.min(sz, 1024);
  const g = cv.getContext("2d");
  if (SHOT.facing === "user") { g.translate(cv.width, 0); g.scale(-1, 1); }             // come la vedi nell'anteprima
  g.drawImage(v, (w - sz) / 2, (h - sz) / 2, sz, sz, 0, 0, cv.width, cv.height);
  $("shotFlash").classList.remove("go"); void $("shotFlash").offsetWidth; $("shotFlash").classList.add("go");
  cv.toBlob(b => { const cb = SHOT.onPhoto; setTimeout(() => { shotClose(); if (b && cb) cb(new File([b], "foto.jpg", { type: "image/jpeg" })); }, 250); }, "image/jpeg", 0.92);
}
$("shotGo").onclick = () => {
  if (SHOT.cd) return;
  if (!$("shotTimer").checked) return shotTake();
  let n = 3; $("shotCount").textContent = n;
  SHOT.cd = setInterval(() => { n--; if (n > 0) $("shotCount").textContent = n; else { clearInterval(SHOT.cd); SHOT.cd = 0; $("shotCount").textContent = ""; shotTake(); } }, 1000);
};
$("shotTimer").onchange = () => localStorage.setItem("eco-shot-timer", $("shotTimer").checked ? "1" : "0");
$("shotFlip").onclick = () => { SHOT.facing = SHOT.facing === "user" ? "environment" : "user"; shotStart(); };
$("shotCancel").onclick = shotClose;
$("phShot").onclick = () => shotOpen(f => { const img = new Image(); img.onload = () => openCrop(img); img.src = URL.createObjectURL(f); });
$("ptIdleShot").onclick = () => shotOpen(f => setPng("i", f));
$("ptTalkShot").onclick = () => shotOpen(f => setPng("t", f));

// ================= 📞 CHIAMATE A DUE COL NUMERO =================
// • Il tuo numero diventa un codice (PBKDF2, lento da indovinare): sulle bacheche lasci un biglietto cifrato
//   "eco7k/n/<codice>" con nome e fotina. Chi ha il tuo numero calcola lo stesso codice e ti trova.
// • Per chiamarti lascia un biglietto su "eco7k/r/<codice>" (cifrato con una chiave che sa solo chi ha il tuo numero):
//   dentro c'è la stanza segreta della chiamata. Il telefono squilla anche ad app chiusa (servizio Android).
// • Rispondi → entrate tutti e due in quella stanza privata. Rifiuti → gli arriva "ha rifiutato".
const NUMS = { cache: new Map() };
function normNum(s) {
  let n = String(s || "").replace(/[^\d+]/g, "");
  if (n.startsWith("00")) n = "+" + n.slice(2);
  if (!n.startsWith("+")) { n = n.replace(/^0+(?=3)/, ""); if (/^3\d{8,9}$/.test(n)) n = "+39" + n; else if (/^0\d{5,10}$/.test(n)) n = "+39" + n; else return ""; }
  return /^\+\d{8,15}$/.test(n) ? n : "";
}
// prefisso con bandiera: le bandiere le disegno io (su Windows le emoji delle bandiere non esistono)
const CCS = [
  ["IT", "Italia", "+39", { v: ["#009246", "#fff", "#ce2b37"] }], ["SM", "San Marino", "+378", { h: ["#fff", "#5eb6e4"] }], ["CH", "Svizzera", "+41", "ch"],
  ["FR", "Francia", "+33", { v: ["#0055a4", "#fff", "#ef4135"] }], ["DE", "Germania", "+49", { h: ["#000", "#dd0000", "#ffce00"] }], ["ES", "Spagna", "+34", { h: ["#aa151b", "#f1bf00", "#f1bf00", "#aa151b"] }],
  ["GB", "Regno Unito", "+44", "gb"], ["US", "Stati Uniti / Canada", "+1", "us"], ["AT", "Austria", "+43", { h: ["#ed2939", "#fff", "#ed2939"] }],
  ["BE", "Belgio", "+32", { v: ["#000", "#fae042", "#ed2939"] }], ["NL", "Paesi Bassi", "+31", { h: ["#ae1c28", "#fff", "#21468b"] }], ["PT", "Portogallo", "+351", "pt"],
  ["RO", "Romania", "+40", { v: ["#002b7f", "#fcd116", "#ce1126"] }], ["MD", "Moldavia", "+373", { v: ["#0046ae", "#ffd200", "#cc092f"] }], ["AL", "Albania", "+355", "al"],
  ["UA", "Ucraina", "+380", { h: ["#0057b7", "#ffd700"] }], ["PL", "Polonia", "+48", { h: ["#fff", "#dc143c"] }], ["HR", "Croazia", "+385", { h: ["#ff0000", "#fff", "#171796"] }],
  ["RS", "Serbia", "+381", { h: ["#c6363c", "#0c4076", "#fff"] }], ["MA", "Marocco", "+212", "ma"], ["TN", "Tunisia", "+216", "tn"], ["EG", "Egitto", "+20", { h: ["#ce1126", "#fff", "#000"] }],
  ["SN", "Senegal", "+221", { v: ["#00853f", "#fdef42", "#e31b23"] }], ["NG", "Nigeria", "+234", { v: ["#008751", "#fff", "#008751"] }], ["BR", "Brasile", "+55", "br"],
  ["AR", "Argentina", "+54", { h: ["#74acdf", "#fff", "#74acdf"] }], ["CN", "Cina", "+86", "cn"], ["IN", "India", "+91", { h: ["#ff9933", "#fff", "#138808"] }],
  ["BD", "Bangladesh", "+880", "bd"], ["CCF", "Filippine", "+63", "ph"],
];
const ccStar = (cx, cy, r, ri = r * 0.4) => { let d = ""; for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, q = i % 2 ? ri : r; d += (i ? "L" : "M") + (cx + Math.cos(a) * q).toFixed(2) + " " + (cy + Math.sin(a) * q).toFixed(2); } return d + "Z"; };
function flagSvg(f) {
  let b = "";
  if (f.v) b = f.v.map((c, i) => `<rect x="${i * 30 / f.v.length}" width="${30 / f.v.length + 0.1}" height="20" fill="${c}"/>`).join("");
  else if (f.h) b = f.h.map((c, i) => `<rect y="${i * 20 / f.h.length}" width="30" height="${20 / f.h.length + 0.1}" fill="${c}"/>`).join("");
  else b = {
    ch: `<rect width="30" height="20" fill="#da291c"/><path d="M13 4h4v4h4v4h-4v4h-4v-4H9V8h4z" fill="#fff"/>`,
    gb: `<rect width="30" height="20" fill="#012169"/><path d="M0 0 30 20M30 0 0 20" stroke="#fff" stroke-width="4"/><path d="M0 0 30 20M30 0 0 20" stroke="#c8102e" stroke-width="1.4"/><path d="M15 0v20M0 10h30" stroke="#fff" stroke-width="6"/><path d="M15 0v20M0 10h30" stroke="#c8102e" stroke-width="3.4"/>`,
    us: [...Array(13)].map((_, i) => `<rect y="${i * 20 / 13}" width="30" height="${20 / 13 + 0.05}" fill="${i % 2 ? "#fff" : "#b22234"}"/>`).join("") + `<rect width="13" height="10.8" fill="#3c3b6e"/>` + [...Array(9)].map((_, i) => `<circle cx="${2 + (i % 3) * 4.5}" cy="${2 + Math.floor(i / 3) * 3.4}" r=".7" fill="#fff"/>`).join(""),
    pt: `<rect width="12" height="20" fill="#006600"/><rect x="12" width="18" height="20" fill="#ff0000"/><circle cx="12" cy="10" r="4.2" fill="#ffcc00"/><circle cx="12" cy="10" r="2.4" fill="#fff" stroke="#ff0000" stroke-width="1"/>`,
    al: `<rect width="30" height="20" fill="#e41e20"/><path d="M15 4l2 2 3-2-1 4 3 1-3 2 1 3-3-1-2 3-2-3-3 1 1-3-3-2 3-1-1-4 3 2z" fill="#000"/>`,
    ma: `<rect width="30" height="20" fill="#c1272d"/><path d="${ccStar(15, 10.5, 5, 1.95)}" fill="none" stroke="#006233" stroke-width="1"/>`,
    tn: `<rect width="30" height="20" fill="#e70013"/><circle cx="15" cy="10" r="5.5" fill="#fff"/><circle cx="15.6" cy="10" r="3.6" fill="#e70013"/><circle cx="16.6" cy="10" r="2.9" fill="#fff"/><path d="${ccStar(16.4, 10, 1.9)}" fill="#e70013"/>`,
    br: `<rect width="30" height="20" fill="#009c3b"/><path d="M15 2.5 27 10 15 17.5 3 10z" fill="#ffdf00"/><circle cx="15" cy="10" r="4.4" fill="#002776"/>`,
    cn: `<rect width="30" height="20" fill="#de2910"/><path d="${ccStar(5.5, 5.5, 3)}" fill="#ffde00"/>` + [[10, 2.2], [12, 4.2], [12, 7.2], [10, 9.2]].map(([x, y]) => `<path d="${ccStar(x, y, 1)}" fill="#ffde00"/>`).join(""),
    bd: `<rect width="30" height="20" fill="#006a4e"/><circle cx="13.5" cy="10" r="5.5" fill="#f42a41"/>`,
    ph: `<rect width="30" height="10" fill="#0038a8"/><rect y="10" width="30" height="10" fill="#ce1126"/><path d="M0 0 17 10 0 20z" fill="#fff"/><circle cx="5.5" cy="10" r="2" fill="#fcd116"/>`,
  }[f] || "";
  return `<svg class="flag" viewBox="0 0 30 20">${b}</svg>`;
}
const CCF = { f: {} };
// trasforma le caselle "numero" in [bandiera + prefisso ▾][numero]
function phField(id) {
  const inp = $(id); if (!inp || CCF.f[id]) return;
  const wrap = document.createElement("div"); wrap.className = "ph-field";
  const btn = document.createElement("button"); btn.type = "button"; btn.className = "ph-cc";
  inp.parentNode.insertBefore(wrap, inp); wrap.append(btn, inp);
  CCF.f[id] = { cc: localStorage.getItem("eco-cc") || "+39", btn };
  phPaint(id);
  btn.onclick = e => { e.stopPropagation(); phList(id); };
  // se incolli un numero col +, il prefisso si sistema da solo
  inp.addEventListener("input", () => { const v = inp.value.trim(); if (/^(\+|00)\d{3,}/.test(v.replace(/[\s.\-()/]/g, ""))) phSet(id, v, true); });
}
function phPaint(id) { const F = CCF.f[id], c = CCS.find(x => x[2] === F.cc); F.btn.innerHTML = (c ? flagSvg(c[3]) : "🌍") + `<span>${F.cc}</span><svg class="car" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>`; F.btn.title = c ? c[1] : "Prefisso"; }
function phList(id) {
  let L = $("ccList");
  if (!L) { L = document.createElement("div"); L.id = "ccList"; L.className = "cc-list"; document.body.appendChild(L); L.addEventListener("click", e => e.stopPropagation()); document.addEventListener("click", () => L.classList.remove("open")); }
  if (L.classList.contains("open") && L.dataset.for === id) { L.classList.remove("open"); return; }
  const F = CCF.f[id];
  L.dataset.for = id;
  L.innerHTML = CCS.map(c => `<button data-cc="${c[2]}" class="${c[2] === F.cc ? "sel" : ""}">${flagSvg(c[3])}<span class="n">${c[1]}</span><span class="c">${c[2]}</span></button>`).join("") + `<div class="cc-hint">Non c'è il paese? Scrivi il numero col + davanti (es. +7…)</div>`;
  L.querySelectorAll("button").forEach(b => b.onclick = () => { F.cc = b.dataset.cc; localStorage.setItem("eco-cc", F.cc); phPaint(id); L.classList.remove("open"); $(id).focus(); });
  const r = F.btn.getBoundingClientRect();
  L.style.left = Math.max(8, Math.min(r.left, innerWidth - 268)) + "px";
  const below = innerHeight - r.bottom > 260;
  L.style.top = below ? r.bottom + 6 + "px" : ""; L.style.bottom = below ? "" : innerHeight - r.top + 6 + "px";
  L.classList.add("open");
  L.querySelector(".sel")?.scrollIntoView({ block: "center" });
}
// il numero completo (+39…) da quello che c'è scritto: spazi, trattini e punti non contano
function phVal(id) {
  const F = CCF.f[id], raw = $(id).value.trim();
  if (!F || /^(\+|00)/.test(raw)) return normNum(raw);
  let d = raw.replace(/\D/g, "");
  if (F.cc !== "+39" && F.cc !== "+378") d = d.replace(/^0/, "");     // in Italia lo 0 del fisso resta, negli altri paesi si toglie
  return d ? normNum(F.cc + d) : "";
}
// metti un numero completo nella casella: prefisso nel bottone, il resto nel campo
function phSet(id, full, typing) {
  const F = CCF.f[id]; if (!F) { $(id).value = full || ""; return; }
  let n = String(full || "").replace(/[^\d+]/g, ""); if (n.startsWith("00")) n = "+" + n.slice(2);
  const c = n.startsWith("+") ? CCS.filter(x => n.startsWith(x[2])).sort((a, b) => b[2].length - a[2].length)[0] : null;
  if (c) { F.cc = c[2]; phPaint(id); $(id).value = n.slice(c[2].length); }
  else if (!typing) $(id).value = n;
}
phField("clMyNum"); phField("clAddNum");
async function numDerive(num) {
  if (NUMS.cache.has(num)) return NUMS.cache.get(num);
  const saved = JSON.parse(localStorage.getItem("eco-numcache") || "{}");
  let bits;
  if (saved[num]) bits = unb64(saved[num]);
  else {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(num), "PBKDF2", false, ["deriveBits"]);
    bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode("eco-numeri-v1"), iterations: 60000 }, base, 384));
    saved[num] = b64(bits); try { localStorage.setItem("eco-numcache", JSON.stringify(saved)); } catch (e) {}
  }
  const code = [...bits.slice(0, 16)].map(x => x.toString(16).padStart(2, "0")).join("");
  const raw = bits.slice(16, 48);
  const r = { code, raw, key: await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]) };
  NUMS.cache.set(num, r); return r;
}
async function sealWith(key, obj) { const iv = crypto.getRandomValues(new Uint8Array(12)); const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(obj)))); const o = new Uint8Array(12 + ct.length); o.set(iv); o.set(ct, 12); return o; }
async function openWith(key, u8) { try { const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: u8.slice(0, 12) }, key, u8.slice(12)); return JSON.parse(new TextDecoder().decode(pt)); } catch (e) { return null; } }

// bacheche solo per i numeri (sempre accese mentre l'app è aperta)
const PH = { mq: [], subs: new Set(), handlers: new Map() };
function phStart() {
  if (PH.mq.length) return;
  PH.mq = MQTT_URLS.map(u => { const m = Object.assign(Object.create(Mqtt.prototype), { url: u, host: u.split("/")[2], ok: false, tries: 0, buf: new Uint8Array(0), pid: 1, subs: [...PH.subs], onMsg: phMsg, onUp: () => { phResub(m); window.frUp?.(); } }); m.open(); return m; });
}
function phResub(m) { for (const t of PH.subs) if (!m.subs.includes(t)) { m.subs.push(t); const id = m.pid++; m.send(0x82, [id >> 8, id & 255, ...m.str(t), 0]); } }
function phSub(topic, fn) {
  PH.handlers.set(topic, fn);
  if (PH.subs.has(topic)) return; PH.subs.add(topic);
  for (const m of PH.mq) { if (m.ok) { m.subs.push(topic); const id = m.pid++; m.send(0x82, [id >> 8, id & 255, ...m.str(topic), 0]); } else if (!m.subs.includes(topic)) m.subs.push(topic); }
}
function phUnsub(topic) { PH.handlers.delete(topic); PH.subs.delete(topic); for (const m of PH.mq) { m.subs = m.subs.filter(x => x !== topic); if (m.ok) { const id = m.pid++; m.send(0xA2, [id >> 8, id & 255, ...m.str(topic)]); } } }
function phPub(topic, payload, retain) { for (const m of PH.mq) m.publish(topic, payload, retain); }
const phSeen = new Map();
let phGen = 0;
function phMsg(topic, payload, retained) {
  const h = PH.handlers.get(topic) || [...PH.handlers].find(([k]) => k.includes("+") && mqttMatch(k, topic))?.[1];
  if (!h) return;
  // stesso messaggio da più bacheche: lo passo una volta sola (ma chi si iscrive di nuovo lo riceve di nuovo)
  const k = (h.__g ||= ++phGen) + ":" + topic + ":" + payload.length + ":" + (payload[12] || 0) + (payload[20] || 0) + (payload[payload.length - 1] || 0);
  if (phSeen.has(k) && Date.now() - phSeen.get(k) < 4000) return; phSeen.set(k, Date.now());
  if (phSeen.size > 300) phSeen.clear();
  h(payload, retained, topic);
}
// "eco7f/s/+/abc" va bene per "eco7f/s/xyz/abc"
const mqttMatch = (f, t) => { const a = f.split("/"), b = t.split("/"); if (a.length !== b.length && a[a.length - 1] !== "#") return false; return a.every((x, i) => x === "#" || x === "+" || x === b[i]); };

// --- il mio numero ---
const myNum = () => localStorage.getItem("eco-num") || "";
async function myNumPublish() {
  const n = myNum(); if (!n || !S.name) return;
  phStart();
  const d = await numDerive(n);
  phPub("eco7k/n/" + d.code, await sealWith(d.key, { t: "me", nm: S.name, ph: await myThumb(), fid: window.FR?.me?.id || "", ts: Date.now() }), true);
  phSub("eco7k/r/" + d.code, (p, ret) => onRing(d, p, ret));               // chi mi chiama
  // telefono: anche ad app chiusa
  nativeScreen()?.setWatch && genericTarget().then(t => nativeScreen().setWatch({ on: notifyOn(), topic: t.topic, key: t.key, dev: DEV_ID, ringTopic: "eco7k/r/" + d.code, ringKey: b64(d.raw) }).catch(() => {}));
}
setTimeout(() => { if (myNum()) myNumPublish(); }, 2500);
setInterval(() => { if (myNum()) myNumPublish(); }, 20 * 60000);

// --- contatti ---
const loadContacts = () => { try { return JSON.parse(localStorage.getItem("eco-contacts") || "[]"); } catch (e) { return []; } };
const saveContacts = l => { try { localStorage.setItem("eco-contacts", JSON.stringify(l)); } catch (e) {} };
// 📞 la rubrica di Eco: si apre dal Test, dalla stanza o da dentro una chiamata (allora l'amico entra nella TUA chiamata)
const CL = { from: "tests" };
function openCalls(from) {
  CL.from = from || "tests";
  $("clInv").classList.toggle("hidden", !(CL.from === "call" && S.inCall));
  phSet("clMyNum", myNum()); paintCalls(); show("calls"); phStart(); clLookupAll();
}
// 🧪 Test (Impostazioni → Funzioni in prova)
let testsFrom = "room";
$("testsBtn").onclick = () => { testsFrom = S.inCall ? "call" : "room"; closeSettings(); show("tests"); };
$("tsBack").onclick = () => { show(testsFrom === "call" && S.inCall ? "call" : "room"); renderAll(); };
$("tsCalls").onclick = () => openCalls("tests");
$("roomCallBtn").onclick = () => openCalls("room");
// 📇 invito a mettere il proprio numero: senza, gli amici non ti trovano nella rubrica
function numNudgeSync() { $("numNudge").classList.add("hidden"); }   // 📇 le chiamate col numero ora stanno in 🧪 Test (BETA): niente invito in home
$("numNudgeGo").onclick = () => { openCalls("room"); setTimeout(() => { $("clMyNum").focus(); $("clMyNum").scrollIntoView({ block: "center" }); }, 150); };
$("numNudgeX").onclick = () => { localStorage.setItem("eco-num-nudge", "no"); numNudgeSync(); };
setTimeout(numNudgeSync, 1000);
$("miCallFriend").onclick = () => { $("moreSheet").classList.remove("open"); openCalls("call"); };
$("clBack").onclick = () => { if (CL.from === "call" && S.inCall) show("call"); else if (CL.from === "room") show("room"); else show("tests"); renderAll(); };
$("clMySave").onclick = async () => {
  const n = phVal("clMyNum");
  if (!n) { toast("Numero non valido (es. +39 333 123 4567)"); return; }
  localStorage.setItem("eco-num", n); phSet("clMyNum", n);
  toast("Numero salvato ✅ Ora gli amici che ce l'hanno ti trovano"); await myNumPublish(); paintCalls(); numNudgeSync();
};
$("clAdd").onclick = () => {
  const n = phVal("clAddNum"), nm = $("clAddName").value.trim() || n;
  if (!n) { toast("Numero non valido"); return; }
  const l = loadContacts(); if (!l.some(c => c.n === n)) l.unshift({ n, nm, on: false });
  saveContacts(l); $("clAddNum").value = ""; $("clAddName").value = ""; paintCalls(); clLookup(n);
};
$("clBook").onclick = async () => {
  const P = nativeScreen();
  if (!P?.getContacts) { toast("La rubrica si legge solo dal telefono: qui aggiungi i numeri a mano"); return; }
  let r; try { r = await P.getContacts(); } catch (e) { toast("Serve il permesso per leggere la rubrica"); return; }
  const l = loadContacts(), have = new Set(l.map(c => c.n)), mine = myNum();
  let added = 0;
  for (const x of r.list || []) { const n = normNum(x.p); if (n && n !== mine && !have.has(n)) { have.add(n); l.push({ n, nm: String(x.n || n).slice(0, 40), on: false, book: 1 }); added++; } }
  saveContacts(l); paintCalls();
  const before = loadContacts().filter(c => c.book && c.on).length;
  toast(`📒 Cerco chi ha Eco tra i tuoi ${(r.list || []).length} contatti… (può volerci un po')`);
  $("clBook").disabled = true;
  await clLookupAll(false);                               // ricontrollo tutti: chi prima non c'era, magari nel frattempo ha messo il numero
  setTimeout(() => {                                      // le ultime risposte arrivano entro qualche secondo
    $("clBook").disabled = false;
    const found = loadContacts().filter(c => c.book && c.on).length;
    toast(found ? `📒 ${found} amici della rubrica hanno Eco${found > before ? ` (${found - before} nuovi)` : ""}` : "📒 Nessuno della tua rubrica ha ancora Eco");
  }, 8000);
};
$("clSearch").oninput = () => paintCalls();
// chi di questi ha Eco? (guardo se c'è il biglietto del suo numero)
async function clLookup(n) {
  const d = await numDerive(n), t = "eco7k/n/" + d.code;
  phSub(t, async p => {
    const j = p.length ? await openWith(d.key, p) : null;
    const l = loadContacts(), c = l.find(x => x.n === n); if (!c) return;
    if (j?.t === "me") { c.on = true; c.eco = String(j.nm || "").slice(0, 16); c.ph = okPhoto(j.ph) ? j.ph : ""; c.fid = /^[a-z0-9]{10}$/.test(j.fid || "") ? j.fid : ""; c.seen = Date.now(); saveContacts(l); paintCallsSoon(); window.frSuggest?.(); }
  });
  setTimeout(() => phUnsub(t), 15000);
}
async function clLookupAll(onlyNew) {
  const l = loadContacts();
  for (const c of l) { if (onlyNew && c.checked) continue; c.checked = Date.now(); await clLookup(c.n); }   // uno alla volta: il codice è lento apposta
  saveContacts(loadContacts().map(c => ({ ...c, checked: c.checked || Date.now() })));
}
let paintT = 0; const paintCallsSoon = () => { clearTimeout(paintT); paintT = setTimeout(paintCalls, 200); };
function paintCalls() {
  const q = $("clSearch").value.trim().toLowerCase(), l = loadContacts().filter(c => (c.on || !c.book) && (!q || (c.nm + " " + c.n + " " + (c.eco || "")).toLowerCase().includes(q)));   // dalla rubrica solo chi ha Eco
  const row = c => {
    const L = defaultLook(c.nm || "?"), ph = c.ph;
    const av = ph ? `<div class="avatar" style="background:center/cover url('${ph}')"></div>` : `<div class="avatar" style="background:${circleCss(L)};color:${L.tColor}">${esc(initials(c.nm || "?"))}</div>`;
    return `<div class="cl-item ${c.on ? "on" : "off"}">${av}<div class="nm"><b>${esc(c.nm)}</b><small>${c.on ? `✓ Su Eco${c.eco && c.eco !== c.nm ? " come " + esc(c.eco) : ""}` : esc(c.n)}</small></div>
      ${c.on ? `<button class="cl-call" data-n="${esc(c.n)}" title="Chiama">📞</button>` : ""}<button class="cl-del" data-n="${esc(c.n)}" title="Togli">✕</button></div>`;
  };
  const on = l.filter(c => c.on), off = l.filter(c => !c.on);
  $("clList").innerHTML = (on.length ? `<div class="cl-sec">Su Eco (${on.length})</div>` + on.map(row).join("") : `<div class="cz-hint">Nessun amico trovato ancora. Aggiungi dei numeri o cerca nella rubrica: vedrai qui chi ha Eco.</div>`)
    + (off.length ? `<div class="cl-sec">Non ancora su Eco</div>` + off.slice(0, 200).map(row).join("") : "");
  $("clList").querySelectorAll(".cl-call").forEach(b => b.onclick = () => callStart(b.dataset.n, CL.from === "call" && S.inCall));
  $("clList").querySelectorAll(".cl-del").forEach(b => b.onclick = () => { saveContacts(loadContacts().filter(c => c.n !== b.dataset.n)); paintCalls(); });
  $("clMyHint").textContent = myNum() ? `Gli amici ti trovano col ${myNum()}. Il numero non viene mostrato a nessuno: sulle bacheche c'è solo un codice.` : "Scrivi il tuo numero: serve perché gli amici che ce l'hanno ti trovino e ti possano chiamare.";
}

// --- squillo ---
let ringTone = null;
function ringToneStart(out) {
  ringToneStop();
  const ctx = ensureAudioCtx(); let on = true;
  const beep = () => { if (!on) return; const t = ctx.currentTime;
    for (const [f, d] of out ? [[425, 0]] : [[880, 0], [660, 0.18], [880, 0.36]]) { const o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = f; g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(out ? 0.12 : 0.3, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + (out ? 1 : 0.16)); o.connect(g).connect(ctx.destination); o.start(t + d); o.stop(t + d + (out ? 1.05 : 0.2)); }
    try { if (!out) navigator.vibrate?.([500, 300, 500]); } catch {} };
  beep(); const iv = setInterval(beep, out ? 3000 : 1800);
  ringTone = () => { on = false; clearInterval(iv); };
}
function ringToneStop() { ringTone?.(); ringTone = null; }
function ringShow(name, ph, sub, out) {
  const L = defaultLook(name);
  const av = $("ringAv"); av.textContent = ph ? "" : initials(name); av.style.background = ph ? `center/cover url('${ph}')` : circleCss(L); av.style.color = L.tColor;
  $("ringName").textContent = name; $("ringSub").textContent = sub;
  $("ring").classList.toggle("out", !!out); $("ring").classList.remove("hidden");
}
function ringHide() { $("ring").classList.add("hidden"); ringToneStop(); }

// chiamo io
const CALL = {};
async function callStart(n, inv) {
  if (CALL.id) return;
  const c = loadContacts().find(x => x.n === n); if (!c) return;
  if (!myNum()) { toast("Prima salva il tuo numero (così l'amico vede chi lo chiama)"); }
  const d = await numDerive(n);
  return callStartTo({ nm: c.nm, ph: c.ph, n, key: d.key, ringT: "eco7k/r/" + d.code }, inv);
}
// 👥 chiamo qualcuno: c = { nm, ph, key (chiave per il suo biglietto), ringT (dove squilla) }
async function callStartTo(c, inv) {
  if (CALL.id) return;
  const d = { key: c.key };
  // inv: lo invito nella chiamata dove sono adesso (stessa stanza), se no apro una stanza nuova solo per noi due
  const id = Math.random().toString(36).slice(2, 12), room = inv ? String(S.password || "") : "1a1-" + b64(crypto.getRandomValues(new Uint8Array(12))).replace(/[^a-z0-9]/gi, "");
  const rkRaw = crypto.getRandomValues(new Uint8Array(32)), rk = await crypto.subtle.importKey("raw", rkRaw, "AES-GCM", false, ["encrypt", "decrypt"]);
  const rt = "eco7k/x/" + Math.random().toString(36).slice(2, 14);
  Object.assign(CALL, { id, room, n: c.n, name: c.nm, ringT: c.ringT, rt, inv: !!inv });
  phStart();
  phSub(rt, async p => {
    const j = await openWith(rk, p); if (!j || j.id !== id) return;
    if (j.t === "ringing") {                                              // 🔔 il suo Eco (o il suo telefono) ha ricevuto la chiamata
      if (CALL.answered || CALL.rang) return; CALL.rang = true; clearTimeout(CALL.slow);
      $("ringSub").textContent = "Sta squillando…"; log?.(`📞 da ${c.nm} squilla`);
    }
    else if (j.t === "answer") {
      if (CALL.answered) return; CALL.answered = true;
      callClearRing(); clearTimeout(CALL.slow); ringToneStop(); log?.(`📞 ${c.nm} ha risposto`);
      if (inv) { ringHide(); toast(`📞 ${c.nm} ha risposto!`); return; }
      ringConnecting(`${c.nm} ha risposto! Ti collego…`);
      await goPrivateCall(room, c.nm);                                    // entro solo adesso: prima niente fotocamera e microfono accesi per niente
    }
    else if (j.t === "reject") { callEnd(`${c.nm} ha rifiutato la chiamata`); }
  });
  const ring = { t: "ring", id, nm: S.name, ph: await myThumb(), room, rt, rk: b64(rkRaw), ts: Date.now(), ...(inv ? { inv: 1 } : {}) };
  CALL.pub = async () => { ring.ts = Date.now(); phPub(CALL.ringT, await sealWith(d.key, ring), true); };
  await CALL.pub(); CALL.rep = setInterval(() => CALL.id === id && CALL.pub(), 15000);   // rinnovo (il biglietto scade dopo 45 s)
  ringShow(c.nm, c.ph, "Sto cercando di chiamarlo…", true); ringToneStart(true);
  // niente "squilla" dopo un po': non ha Eco aperto (né il telefono acceso); continuo a provare fino a 50 s
  CALL.slow = setTimeout(() => { if (CALL.id === id && !CALL.rang && !CALL.answered) $("ringSub").textContent = c.off ? "Non è su Eco adesso… continuo a provare" : "Non risponde ancora… continuo a provare"; }, 9000);
  $("ringNo").onclick = () => callEnd("Chiamata annullata");
  log?.(`📞 chiamo ${c.nm}${inv ? " (invito nella mia chiamata)" : ""}`);
  CALL.giveUp = setTimeout(() => { log?.(`📞 ${c.nm} non ha risposto`); callEnd(`${c.nm} non risponde`); }, 50000);
  if (inv) { show("call"); renderAll(); }                                 // resto nella mia chiamata: lui arriva qui
  // se no aspetto qui la risposta (vedi "answer"): entrare subito accendeva fotocamera, microfono e video per niente
}
function callClearRing() { clearInterval(CALL.rep); clearTimeout(CALL.giveUp); clearTimeout(CALL.slow); if (CALL.ringT) phPub(CALL.ringT, new Uint8Array(0), true); }
function callEnd(msg) {
  if (!CALL.id) return;
  callClearRing(); if (CALL.rt) phUnsub(CALL.rt);
  const inv = CALL.inv;
  ringHide(); for (const k of Object.keys(CALL)) delete CALL[k];
  if (!inv && S.inCall && ![...S.peers.values()].some(p => p.inCall)) leaveCall(false);   // (dalla chiamata a due si torna dov'eri: vedi leaveCall)
  if (msg) toast(msg);
}
// 📞 "Ti collego…": la schermata della chiamata resta sopra finché non sono davvero dentro (niente stanza d'attesa in vista)
function ringConnecting(msg) {
  $("ring").classList.add("out", "conn"); $("ring").classList.remove("hidden"); $("ringSub").textContent = msg;
  clearInterval(RING.connT); const t0 = Date.now();
  RING.connT = setInterval(() => { if (S.inCall || Date.now() - t0 > 20000) { clearInterval(RING.connT); $("ring").classList.remove("conn"); ringHide(); if (!S.inCall) toast("😕 Non riesco a collegarmi: riprova"); } }, 250);
}
// entro nella stanza segreta della chiamata a due
async function goPrivateCall(room, name, keepTitle) {
  if (room.startsWith("1a1-")) S.before1a1 = document.querySelector(".screen.active")?.id || "login";   // da dove venivo (per tornarci)
  if (S.inCall) leaveCall(true);
  S.privFrom = document.querySelector(".screen.active")?.id || "login"; S.privRoom = room;
  const nm = localStorage.getItem("eco-name"); if (!nm) return;
  $("intro")?.classList.remove("active");
  $("nameInput").value = nm; $("pwInput").value = room;
  await $("enterBtn").onclick();
  $("pwInput").value = "";
  if (!keepTitle) { const title = `📞 Chiamata con ${name}`; $("roomTitle").textContent = title; $("callTitle").textContent = title; }
  setTimeout(() => { if (!S.inCall) joinCall(); }, 400);
}

// mi chiamano
async function onRing(d, p, retained) {
  if (!p.length) { if (RING.id) { ringHide(); RING.id = null; toast("Chiamata persa"); } return; }
  const j = await openWith(d.key, p);
  if (!j || j.t !== "ring" || Math.abs(Date.now() - (+j.ts || 0)) > 45000) return;
  if (RING.id === j.id || RING.done?.has(j.id) || CALL.id) return;
  RING.id = j.id; RING.j = j;
  const nm = String(j.nm || "Un amico").slice(0, 16), ph = okPhoto(j.ph) ? j.ph : "";
  ringShow(nm, ph, j.inv ? "ti invita nella sua chiamata 📞" : "ti sta chiamando su Eco 📞"); ringToneStart(false);
  ringReply(j, "ringing");                                                   // 🔔 a chi chiama: "sta squillando"
  if (document.hidden || !document.hasFocus()) {
    if (window.ecoPC && "Notification" in window) { try { const no = new Notification(`📞 ${nm} ti sta chiamando`, { body: "Clicca per rispondere", requireInteraction: true }); no.onclick = () => window.ecoPC?.show?.(); RING.note = no; } catch (e) {} window.ecoPC?.show?.(); }
  }
  $("ringYes").onclick = () => ringAnswer(j);
  $("ringNo").onclick = () => ringReject(j);
  clearTimeout(RING.t); RING.t = setTimeout(() => { if (RING.id === j.id) { ringHide(); RING.id = null; } }, 45000);
}
const RING = { done: new Set() };
async function ringReply(j, t) {
  try { const rk = await crypto.subtle.importKey("raw", unb64(j.rk), "AES-GCM", false, ["encrypt"]); phStart(); phPub(String(j.rt), await sealWith(rk, { t, id: j.id }), false); } catch (e) {}
}
async function ringAnswer(j) {
  RING.done.add(j.id); RING.id = null; ringToneStop(); try { RING.note?.close(); } catch (e) {}
  if (j.inv) ringHide(); else { ringShow(String(j.nm || "Amico").slice(0, 16), okPhoto(j.ph) ? j.ph : "", "", true); ringConnecting("Ti collego…"); }
  await ringReply(j, "answer");
  await goPrivateCall(String(j.room ?? ""), String(j.nm || "Amico").slice(0, 16), !!j.inv);
}
async function ringReject(j) {
  RING.done.add(j.id); RING.id = null; ringHide(); try { RING.note?.close(); } catch (e) {}
  await ringReply(j, "reject");
}
// dal telefono: risposto/aperto toccando la notifica
function ringFromNative(action, data) {
  let j; try { j = JSON.parse(data || "{}"); } catch (e) { return; }
  if (!j.id || (!j.room && !j.inv)) return;
  if (action === "answer") ringAnswer(j);
  else if (action === "ring") { if (!RING.done.has(j.id)) { RING.id = null; onRingShow(j); } }
}
function onRingShow(j) {
  RING.id = j.id; RING.j = j; ringReply(j, "ringing");
  const nm = String(j.nm || "Un amico").slice(0, 16);
  ringShow(nm, okPhoto(j.ph) ? j.ph : "", j.inv ? "ti invita nella sua chiamata 📞" : "ti sta chiamando su Eco 📞"); ringToneStart(false);
  $("ringYes").onclick = () => ringAnswer(j); $("ringNo").onclick = () => ringReject(j);
}
nativeScreen()?.addListener?.("action", e => { if (e?.action === "answer" || e?.action === "ring") ringFromNative(e.action, e.data); });
nativeScreen()?.takeAction?.().then(r => { if (r?.action === "answer" || r?.action === "ring") setTimeout(() => ringFromNative(r.action, r.data), 1500); }).catch(() => {});
// quando la chiamata a due finisce e l'altro se ne va, chiudo tutto
setInterval(() => { if (!CALL.id) return; if (S.inCall) CALL.joined = true; else if (CALL.joined) callEnd(); }, 2000);
// 📞 chiamata a due: se l'altro riattacca (resto solo per 5 s), la chiamata finisce anche per me
setInterval(() => {
  if (!S.inCall || !String(S.password || "").startsWith("1a1-")) { S.p1a1 = 0; return; }
  const other = [...S.peers.values()].some(p => p.inCall);
  if (other) S.p1a1 = Date.now(); else if (S.p1a1 && Date.now() - S.p1a1 > 5000) { S.p1a1 = 0; toast("📞 Chiamata finita"); leaveCall(false); }
}, 1000);

// ================= 😎 FILTRI FACCIA =================
// La fotocamera passa da una tela: disegno il video e sopra il filtro che segue la faccia (face-api, 68 punti).
// Il riconoscimento gira in un "lavoratore" a parte (lib/eco-fx-worker.js), così il video resta fluido.
// Agli altri arriva il video della tela, quindi vedono il filtro.
const FILTERS = [{ id: "none", n: "Nessuno", e: "🚫" }, { id: "dog", n: "Cane", e: "🐶" }, { id: "cat", n: "Gatto", e: "🐱" }];
const FX = { id: "none" };
// il filtro "prende il posto" della fotocamera solo quando ha già disegnato il primo fotogramma vero (se no si vede nero)
const fxOut = () => FX.id !== "none" && FX.drawn && FX.track?.readyState === "live" ? FX.track : null;
function paintFxGrid() {
  $("fxGrid").innerHTML = FILTERS.map(f => `<button data-id="${f.id}" class="${FX.id === f.id ? "sel" : ""}"><span>${f.e}</span>${f.n}</button>`).join("");
  $("fxGrid").querySelectorAll("button").forEach(b => b.onclick = () => fxSet(b.dataset.id, b));
}
const SHEETS_FXV = ["fxSheet", "voxSheet"];
function fxvClose() { for (const id of SHEETS_FXV) $(id).classList.remove("open"); }
function openFxSheet() { fxvClose(); $("moreSheet").classList.remove("open"); paintFxGrid(); $("fxSheet").classList.add("open"); }
function openVoxSheet() { fxvClose(); $("moreSheet").classList.remove("open"); paintVox(); $("voxSheet").classList.add("open"); }
for (const id of SHEETS_FXV) { $(id).addEventListener("click", e => e.stopPropagation()); $(id).querySelector("[data-back]").onclick = () => $(id).classList.remove("open"); }
document.addEventListener("click", e => { for (const id of SHEETS_FXV) if (!$(id).contains(e.target)) $(id).classList.remove("open"); });
async function fxSet(id, btn) {
  if (id !== "none" && (!S.cam || S.noCamera)) { toast("Accendi la fotocamera per usare i filtri"); return; }
  if (id === "none") { fxStop(); paintFxGrid(); return; }
  btn?.classList.add("load");
  try { if (!fxWorker()) { await faceLoad(); await fxSpritesHere(); } } catch (e) { toast("Non riesco a caricare i filtri"); btn?.classList.remove("load"); return; }
  FX.id = id; fxStart(); paintFxGrid();
  toast(`${FILTERS.find(f => f.id === id).e} Filtro ${FILTERS.find(f => f.id === id).n}`);
}
// il lavoratore che riconosce la faccia (se il dispositivo non lo supporta, lo faccio qui come prima)
function fxWorker() {
  if (FX.wk) return true;
  if (FX.noWk || typeof Worker === "undefined") return false;
  try {
    const wk = FX.wk = new Worker("lib/eco-fx-worker.js");
    const fail = why => {
      try { wk.terminate(); } catch (e) {} if (FX.wk === wk) FX.wk = null; FX.busy = false;
      if (IS_MOBILE) {
        // sul telefono il riconoscimento "nella pagina" blocca tutta l'app: piuttosto spengo il filtro
        log("filtri: lavoratore non va (" + why + ") → filtro spento"); FX.wkFails = (FX.wkFails || 0) + 1;
        if (FX.id !== "none") { fxStop(); paintFxGrid?.(); toast("😕 Il filtro non è partito su questo telefono, riprova"); }
        return;
      }
      log("filtri: lavoratore non va (" + why + "), uso la pagina"); FX.noWk = true;
      faceLoad().catch(() => {}); fxSpritesHere().catch(() => {}); if (FX.id !== "none" && FX.vid) fxDetect();
    };
    wk.onmessage = e => {
      const m = e.data;
      if (m.ready) { FX.wkOk = true; log("filtri: riconoscimento a parte (" + m.ready + ")"); }
      else if (m.spr) { const o = {}; for (const [k, v] of Object.entries(m.spr)) o[k] = { c: v.bmp, ax: v.ax, ay: v.ay }; FX.spr = o; }
      else if (m.fail) fail(m.fail);
      else if (m.err) log("filtri:", m.err);
      else if ("pts" in m) {
        FX.busy = false;
        const took = performance.now() - FX.sent; FX.took = FX.took ? FX.took * 0.8 + took * 0.2 : took;   // quanto ci mette questo dispositivo
        if (!m.pts) { if (!m.lm) FX.tg && performance.now() - FX.seen > 400 && (FX.tg = null); FX.nLm = 99; return; }
        const P = []; for (let i = 0; i < 68; i++) P.push([m.ox + m.pts[i * 2] / m.sc, m.oy + m.pts[i * 2 + 1] / m.sc]);
        // col ritaglio i punti escono sempre, anche senza faccia: se sono strani rifaccio la ricerca completa
        if (m.lm && !fxSane(P, m.cw)) { FX.nLm = 99; return; }
        fxGot(P, m.t0);
      }
    };
    wk.onerror = e => { e.preventDefault?.(); fail(e.message || "errore"); };
    wk.postMessage({ init: 1 });
    // paracadute: se il riconoscimento non è pronto in 15 secondi, lo faccio fare alla pagina (più lento ma va)
    setTimeout(() => { if (FX.wk === wk && !FX.wkOk) fail("non si è avviato in tempo"); }, 15000);
    return true;
  } catch (e) { FX.noWk = true; return false; }
}
// i punti trovati nel ritaglio hanno senso? (faccia di dimensione giusta, dentro il ritaglio)
function fxSane(P, cw) {
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
  for (const [x, y] of P) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const w = x1 - x0, h = y1 - y0;
  return w > cw * 0.45 && w < cw * 1.1 && h > cw * 0.4 && h < cw * 1.2;
}
function fxGot(P, t0) {
  const now = performance.now();
  if (!FX.lm || now - FX.seen > 700) { FX.lm = P.map(p => p.slice()); FX.vel = [0, 0]; }
  else if (FX.tg && t0 && FX.tgT) {
    // quanto si sta muovendo la faccia (px/ms), così posso "anticipare" e il filtro non resta indietro
    const c = a => a.reduce((s, p) => [s[0] + p[0] / 68, s[1] + p[1] / 68], [0, 0]), a = c(FX.tg), b = c(P), dt = Math.max(8, t0 - FX.tgT);
    const vx = (b[0] - a[0]) / dt, vy = (b[1] - a[1]) / dt;
    FX.vel = [FX.vel[0] * 0.5 + vx * 0.5, FX.vel[1] * 0.5 + vy * 0.5];
  }
  FX.tg = P; FX.tgT = t0 || now; FX.seen = now;
}
// 📱 pausa tra una ricerca della faccia e l'altra. Sul PC quasi niente; sul telefono di più,
// e se il telefono ci mette tanto (è lento) aspetto ancora di più: così non si blocca tutto.
const FX_WEAK = IS_MOBILE && ((navigator.hardwareConcurrency || 8) <= 4 || (navigator.deviceMemory || 8) <= 3);
function fxGap() {
  if (!IS_MOBILE) return 30;
  const base = FX_WEAK ? 180 : 110;
  return Math.min(600, Math.max(base, (FX.took || 0) * 1.5));                // mai più del 40% del tempo a cercare facce
}
function fxStart() {
  if (FX.cv) { for (const p of S.peers.values()) syncMedia(p); renderGrid(); return; }
  FX.cv = document.createElement("canvas"); FX.g = FX.cv.getContext("2d", { alpha: false });
  FX.vid = document.createElement("video"); FX.vid.muted = true; FX.vid.playsInline = true;
  FX.cv.width = 640; FX.cv.height = 480;
  FX.track = FX.cv.captureStream(IS_MOBILE ? (FX_WEAK ? 20 : 24) : 30).getVideoTracks()[0];   // PC 30 al secondo; telefono 20-24 (pesa molto meno)
  FX.stream = new MediaStream([FX.track]);
  FX.lm = FX.tg = null; FX.seen = 0; FX.busy = false; FX.sent = 0; FX.lastDraw = 0; FX.nLm = 99; FX.vel = [0, 0]; FX.tok = (FX.tok || 0) + 1; FX.drawn = false; FX.slow = 0; FX.tickAt = 0; FX.took = 0;
  // disegno a ogni fotogramma della fotocamera; se la pagina è nascosta (niente fotogrammi) un orologio di riserva
  FX.drawT = setInterval(() => {
    const now = performance.now();
    if (IS_MOBILE && FX.tickAt && now - FX.tickAt > 250 && !document.hidden) {        // l'orologio è arrivato con molto ritardo: il telefono fa fatica
      FX.slow = (FX.slow || 0) + 1;
      if (FX.slow >= 12) { log("filtri: telefono troppo lento, spengo il filtro"); fxStop(); paintFxGrid?.(); toast("😮‍💨 Il filtro è troppo pesante per questo telefono: l'ho spento"); return; }
    } else if (FX.slow) FX.slow = Math.max(0, FX.slow - 0.25);
    FX.tickAt = now;
    if (now - FX.lastDraw > 90) { fxDraw(); fxArm(); }
  }, 40);
  if (FX.noWk) fxDetect();
  for (const p of S.peers.values()) syncMedia(p);
  renderGrid();
}
function fxArm() {
  const v = FX.vid; if (!v?.requestVideoFrameCallback || FX.armed) return;
  FX.armed = true; const tok = FX.tok;
  v.requestVideoFrameCallback(() => { FX.armed = false; if (tok !== FX.tok || !FX.vid) return; fxDraw(); fxArm(); });
}
function fxStop() {
  // prima rimetto la fotocamera normale (il riquadro "congela" l'ultimo fotogramma col filtro), POI spengo il filtro: niente nero
  FX.id = "none";
  for (const p of S.peers.values()) syncMedia(p);
  renderGrid();
  const tr = FX.track, vid = FX.vid;
  clearInterval(FX.drawT); clearTimeout(FX.detT); FX.tok = (FX.tok || 0) + 1; FX.armed = false;
  FX.cv = FX.track = FX.stream = FX.vid = null; FX.drawn = false;
  setTimeout(() => { try { tr?.stop(); } catch (e) {} if (vid) vid.srcObject = null; }, 400);
}
function fxSrcTrack() { return S.local?.getVideoTracks()[0]; }
function fxDraw() {
  const vt = fxSrcTrack(), v = FX.vid; if (!vt || !v) return;
  if (v.srcObject?.getVideoTracks()[0] !== vt) { v.srcObject = new MediaStream([vt]); v.play().catch(() => {}); FX.armed = false; FX.tok++; }
  if (v.readyState < 2 || !v.videoWidth) return;
  const now = performance.now(), dt = Math.min(200, now - (FX.lastDraw || now)); FX.lastDraw = now;
  const W = v.videoWidth, H = v.videoHeight, sc = Math.min(1, (IS_MOBILE ? (FX_WEAK ? 400 : 480) : 640) / Math.max(W, H)), cw = Math.round(W * sc), ch = Math.round(H * sc);
  if (FX.cv.width !== cw || FX.cv.height !== ch) { FX.cv.width = cw; FX.cv.height = ch; }
  const g = FX.g; g.drawImage(v, 0, 0, cw, ch);
  if (!FX.drawn) { FX.drawn = true; setTimeout(() => { for (const p of S.peers.values()) syncMedia(p); renderGrid(); }, 60); }   // primo fotogramma pronto: ora lo mostro e lo mando
  // i punti si muovono morbidi verso l'ultima posizione trovata (niente tremolio, niente salti)
  if (FX.tg && FX.lm) {
    // obiettivo = ultima posizione trovata + un pizzico di anticipo sul movimento; ci arrivo in fretta ma senza tremolare
    const ahead = Math.min(80, now - FX.tgT), px = (FX.vel?.[0] || 0) * ahead, py = (FX.vel?.[1] || 0) * ahead;
    const k = 1 - Math.exp(-dt / 22);
    for (let i = 0; i < 68; i++) { FX.lm[i][0] += (FX.tg[i][0] + px - FX.lm[i][0]) * k; FX.lm[i][1] += (FX.tg[i][1] + py - FX.lm[i][1]) * k; }
  }
  if (FX.lm && now - FX.seen < 1200) { g.save(); g.scale(cw / W, ch / H); fxPaint(g, FX.lm, FX.id); g.restore(); }
  // mando un fotogramma piccolo al lavoratore (uno alla volta)
  if (FX.busy && now - FX.sent > 2000) FX.busy = false;
  if (FX.wk && FX.wkOk && !FX.busy && now - FX.sent >= fxGap()) {
    FX.busy = true; FX.sent = now;
    const T = FX.tg && now - FX.seen < 300 && FX.nLm < 12 ? FX.tg : null;
    let job;
    if (T) {
      // so già dov'è la faccia: ritaglio solo lei (112×112) e cerco i punti, senza rifare tutta la ricerca
      FX.nLm++;
      let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (const [x, y] of T) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      const side = Math.max(x1 - x0, y1 - y0) * 1.25, cx = (x0 + x1) / 2 + (FX.vel?.[0] || 0) * 30, cy = (y0 + y1) / 2 - (y1 - y0) * 0.06 + (FX.vel?.[1] || 0) * 30;
      const sx = Math.round(cx - side / 2), sy = Math.round(cy - side / 2), sw = Math.max(16, Math.round(side)), sc = 112 / sw;
      job = createImageBitmap(v, sx, sy, sw, sw, { resizeWidth: 112, resizeHeight: 112, resizeQuality: "medium" }).then(b => ({ bmp: b, sc, ox: sx, oy: sy, lm: 1, cw: sw }));
    } else {
      FX.nLm = 0;
      const s = Math.min(1, 320 / Math.max(W, H));
      job = createImageBitmap(v, { resizeWidth: Math.round(W * s), resizeHeight: Math.round(H * s), resizeQuality: "low" }).then(b => ({ bmp: b, sc: s }));
    }
    job.then(j => { if (!FX.wk) { j.bmp.close(); FX.busy = false; return; } j.t0 = now; FX.wk.postMessage(j, [j.bmp]); })
      .catch(() => { FX.busy = false; });
  }
}
// piano B: riconoscimento nella pagina (dispositivi senza lavoratori)
async function fxDetect() {
  if (FX.id === "none" || !FX.vid) return;
  const t0 = performance.now();
  try {
    await faceLoad();
    if (FX.vid.readyState >= 2) {
      const r = await faceapi.detectSingleFace(FX.vid, new faceapi.TinyFaceDetectorOptions({ inputSize: 160, scoreThreshold: 0.35 })).withFaceLandmarks(true);
      if (r) fxGot(r.landmarks.positions.map(p => [p.x, p.y]));
    }
  } catch (e) {}
  FX.detT = setTimeout(fxDetect, Math.max(40, 120 - (performance.now() - t0)));
}

// i disegni pelosi li prepara il lavoratore (lib/eco-fx-sprites.js) e me li manda pronti: la pagina non si blocca
function fxSprites() { return FX.spr || null; }
async function fxSpritesHere() { if (FX.spr) return; if (!window.ecoFxSprites) await loadScript("lib/eco-fx-sprites.js"); FX.spr ||= ecoFxSprites(); }
// incolla un disegno: w = larghezza in "unità faccia" (100 = distanza tra gli occhi)
function fxBlit(g, s, w) { const h = w * s.c.height / s.c.width; g.drawImage(s.c, -s.ax * w, -s.ay * h, w, h); }
function fxPaint(g, P, id) {
  const spr = fxSprites(); if (!spr) return;
  const avg = idx => idx.reduce((a, i) => [a[0] + P[i][0] / idx.length, a[1] + P[i][1] / idx.length], [0, 0]);
  const eL = avg([36, 37, 38, 39, 40, 41]), eR = avg([42, 43, 44, 45, 46, 47]);
  const d = Math.hypot(eR[0] - eL[0], eR[1] - eL[1]), ang = Math.atan2(eR[1] - eL[1], eR[0] - eL[0]);
  const nose = P[30], brow = avg([19, 24]);
  const mouthOpen = Math.hypot(P[62][0] - P[66][0], P[62][1] - P[66][1]) / d;
  const U = d / 100;
  const at = (pt, fn) => { g.save(); g.translate(pt[0], pt[1]); g.rotate(ang); g.scale(U, U); fn(); g.restore(); };
  const top = [brow[0] + Math.sin(ang) * d * 0.9, brow[1] - Math.cos(ang) * d * 0.9];
  const t = performance.now() / 1000;
  if (id === "dog") {
    if (mouthOpen > 0.24) at(P[66], () => {                                        // linguona
      const L = Math.min(95, 40 + mouthOpen * 120);
      const gr = g.createLinearGradient(0, -10, 0, L); gr.addColorStop(0, "#c94a68"); gr.addColorStop(0.4, "#ff7d99"); gr.addColorStop(1, "#ff94ab");
      g.beginPath(); g.moveTo(-26, -8); g.bezierCurveTo(-32, L * 0.7, -22, L, 0, L); g.bezierCurveTo(22, L, 32, L * 0.7, 26, -8); g.closePath(); g.fillStyle = gr; g.fill();
      g.strokeStyle = "rgba(170,40,70,.7)"; g.lineWidth = 3; g.beginPath(); g.moveTo(0, 6); g.quadraticCurveTo(1, L * 0.5, 0, L * 0.78); g.stroke();
      g.fillStyle = "rgba(255,255,255,.35)"; g.beginPath(); g.ellipse(-10, L * 0.55, 6, 12, 0.2, 0, Math.PI * 2); g.fill();
    });
    at(nose, () => { g.translate(0, -2); fxBlit(g, spr.dogNose, 150); });
    at(top, () => {
      for (const s of [-1, 1]) {
        g.save(); g.translate(s * 86, 40);
        const wig = Math.sin(t * 2.2 + (s > 0 ? 0 : 1.3)) * 0.035;
        g.rotate(s * (s < 0 ? 0.62 : 0.34) + wig); if (s < 0) g.scale(-1, 1);
        fxBlit(g, spr.dogEar, 128); g.restore();
      }
    });
  } else if (id === "cat") {
    at(nose, () => { g.translate(0, 2); fxBlit(g, spr.catNose, 300); });
    at(top, () => {
      for (const s of [-1, 1]) {
        g.save(); g.translate(s * 70, 36);
        g.rotate(s * 0.3 + Math.sin(t * 1.7 + s) * 0.03); if (s < 0) g.scale(-1, 1);
        fxBlit(g, spr.catEar, 92); g.restore();
      }
    });
  }
}
// se la fotocamera si spegne, il filtro si toglie (la riaccendi e lo scegli di nuovo)
setInterval(() => { if (FX.id !== "none" && (!S.inCall || !S.cam)) fxStop(); }, 1500);

// ================= 🎙️ CAMBIA VOCE =================
// Preset già pronti; in ognuno puoi regolare qualcosa (le regolazioni restano salvate).
const NOTE_IT = ["Do", "Do#", "Re", "Re#", "Mi", "Fa", "Fa#", "Sol", "Sol#", "La", "La#", "Si"];
const VOICES = [
  { id: "none", n: "Normale", e: "🙂" },
  { id: "high", n: "Voce acuta", e: "🐿️", p: [{ k: "semi", n: "Quanto acuta", min: 2, max: 12, def: 8, u: " semitoni" }] },
  { id: "deep", n: "Vocione", e: "🧔", p: [{ k: "semi", n: "Quanto grave", min: 2, max: 12, def: 5, u: " semitoni" }] },
  { id: "tune", n: "Autotune", e: "🎤", p: [
    { k: "speed", n: "Quanto è robotico", min: 0, max: 100, def: 85, u: "%" },
    { k: "key", n: "Tonalità", opts: NOTE_IT, def: 0 },
    { k: "scale", n: "Scala", opts: ["Maggiore", "Minore", "Tutte le note"], def: 0 },
    { k: "semi", n: "Altezza", min: -12, max: 12, def: 0, u: " semitoni" }] },
  { id: "robot", n: "Robot", e: "🤖", p: [{ k: "hz", n: "Ronzio", min: 20, max: 160, def: 55, u: " Hz" }, { k: "metal", n: "Metallo", min: 0, max: 100, def: 40, u: "%" }] },
  { id: "monster", n: "Mostro", e: "👹", p: [{ k: "semi", n: "Quanto grave", min: 4, max: 14, def: 9, u: " semitoni" }, { k: "rough", n: "Ruvidità", min: 0, max: 100, def: 60, u: "%" }] },
  { id: "alien", n: "Alieno", e: "👽", p: [{ k: "semi", n: "Altezza", min: -6, max: 10, def: 5, u: " semitoni" }, { k: "wob", n: "Tremolio", min: 0, max: 100, def: 50, u: "%" }] },
  { id: "echo", n: "Eco", e: "🏔️", p: [{ k: "ms", n: "Ritardo", min: 80, max: 600, def: 260, step: 10, u: " ms" }, { k: "fb", n: "Ripetizioni", min: 0, max: 85, def: 42, u: "%" }] },
  { id: "radio", n: "Radio", e: "📻", p: [{ k: "crunch", n: "Gracchio", min: 0, max: 100, def: 50, u: "%" }] },
];
const VOX = { id: "none", nodes: [], prm: (() => { try { return JSON.parse(localStorage.getItem("eco-vox") || "{}"); } catch (e) { return {}; } })() };
const voxP = (id, k) => { const d = VOICES.find(v => v.id === id)?.p?.find(q => q.k === k); const v = VOX.prm[id]?.[k]; return v ?? d?.def ?? 0; };
function paintVox() {
  $("voxGrid").innerHTML = VOICES.map(v => `<button data-id="${v.id}" class="${VOX.id === v.id ? "sel" : ""}"><span>${v.e}</span>${v.n}</button>`).join("");
  $("voxGrid").querySelectorAll("button").forEach(b => b.onclick = () => voxSet(b.dataset.id));
  $("voxHear").checked = !!VOX.hear;
  paintVoxPrm();
}
// le regolazioni del preset scelto
function paintVoxPrm() {
  const v = VOICES.find(x => x.id === VOX.id), box = $("voxPrm");
  if (!v?.p) { box.innerHTML = ""; box.style.display = "none"; return; }
  box.style.display = "";
  const fmt = (q, val) => q.opts ? q.opts[val] : (q.min < 0 && val > 0 ? "+" : "") + val + (q.u || "");
  box.innerHTML = `<div class="vx-head"><b>${v.e} ${v.n}</b><button id="voxReset">Ripristina</button></div>` + v.p.map(q => {
    const val = voxP(v.id, q.k);
    return q.opts
      ? `<label class="vx-row"><span>${q.n}</span><select data-k="${q.k}">${q.opts.map((o, i) => `<option value="${i}"${i === val ? " selected" : ""}>${o}</option>`).join("")}</select></label>`
      : `<label class="vx-row"><span>${q.n} <b data-v="${q.k}">${fmt(q, val)}</b></span><input type="range" data-k="${q.k}" min="${q.min}" max="${q.max}" step="${q.step || 1}" value="${val}"></label>`;
  }).join("");
  box.querySelectorAll("[data-k]").forEach(el => {
    const q = v.p.find(z => z.k === el.dataset.k);
    el.oninput = el.onchange = () => {
      const val = Number(el.value);
      (VOX.prm[v.id] ||= {})[q.k] = val;
      const b = box.querySelector(`[data-v="${q.k}"]`); if (b) b.textContent = fmt(q, val);
      try { localStorage.setItem("eco-vox", JSON.stringify(VOX.prm)); } catch (e) {}
      if (!voxLive()) { clearTimeout(VOX.rt); VOX.rt = setTimeout(() => voxWire().catch(() => {}), 120); }
    };
  });
  $("voxReset").onclick = () => { delete VOX.prm[v.id]; try { localStorage.setItem("eco-vox", JSON.stringify(VOX.prm)); } catch (e) {} paintVoxPrm(); voxWire().catch(() => {}); };
}
$("voxHear").onchange = () => { VOX.hear = $("voxHear").checked; voxWire(); };
// il motore: sposta l'altezza della voce (due "testine" che leggono un po' più veloce o più lente)
// e, per l'autotune, sente che nota stai facendo e la tira sulla nota giusta più vicina.
const PITCH_WORKLET = `class EcoVoce extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: "ratio", defaultValue: 1 }, { name: "tune", defaultValue: 0 }, { name: "speed", defaultValue: 0.85 }, { name: "key", defaultValue: 0 }, { name: "scale", defaultValue: 0 }, { name: "wob", defaultValue: 0 }]; }
  constructor() {
    super(); this.N = 8192; this.buf = new Float32Array(this.N); this.w = 0; this.win = 1600; this.ph = 0;
    this.dN = 2048; this.db = new Float32Array(this.dN); this.dw = 0; this.acc = 0; this.ac = 0; this.cnt = 0; this.corr = 1; this.t = 0;
    this.lin = new Float32Array(1024); this.dd = new Float32Array(512);
    this.sets = [[0, 2, 4, 5, 7, 9, 11], [0, 2, 3, 5, 7, 8, 10], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]];
  }
  read(d) { let p = this.w - 1 - d; while (p < 0) p += this.N; const i = Math.floor(p), f = p - i; return this.buf[i % this.N] * (1 - f) + this.buf[(i + 1) % this.N] * f; }
  detect(key, scale, speed) {
    const fs = sampleRate / 4, Wn = 300, tmin = Math.floor(fs / 900), tmax = Math.min(Math.floor(fs / 70), 400), L = Wn + tmax, x = this.lin, d = this.dd;
    let st = this.dw - L; while (st < 0) st += this.dN;
    let e = 0; for (let i = 0; i < L; i++) x[i] = this.db[(st + i) % this.dN]; for (let i = 0; i < Wn; i++) e += x[i] * x[i];
    if (e / Wn < 2e-5) { this.corr += (1 - this.corr) * 0.05; return; }
    let run = 0, best = -1; d[0] = 1;
    for (let tau = 1; tau <= tmax; tau++) { let s = 0; for (let j = 0; j < Wn; j++) { const q = x[j] - x[j + tau]; s += q * q; } run += s; d[tau] = run > 0 ? s * tau / run : 1; }
    for (let tau = tmin; tau < tmax; tau++) if (d[tau] < 0.2) { while (tau + 1 < tmax && d[tau + 1] < d[tau]) tau++; best = tau; break; }
    if (best < 1) return;
    const a = d[best - 1], c = d[best + 1], den = a - 2 * d[best] + c, tf = best + (den ? (a - c) / (2 * den) : 0);
    const midi = 69 + 12 * Math.log2(fs / tf / 440), set = this.sets[scale] || this.sets[2], r0 = Math.round(midi);
    let tgt = r0, bd = 99;
    for (let n = r0 - 2; n <= r0 + 2; n++) { const pc = ((n - key) % 12 + 12) % 12; if (set.includes(pc) && Math.abs(n - midi) < bd) { bd = Math.abs(n - midi); tgt = n; } }
    const rc = Math.pow(2, (tgt - midi) / 12);
    this.corr += (rc - this.corr) * (0.03 + speed * speed * 0.97);
  }
  process(inp, out, prm) {
    const x = inp[0] && inp[0][0], o = out[0], W = this.win, tune = prm.tune[0] > 0.5, wob = prm.wob[0], base = prm.ratio[0];
    for (let n = 0; n < o[0].length; n++) {
      const s = x ? x[n] : 0;
      this.buf[this.w] = s; this.w = (this.w + 1) % this.N;
      if (tune) { this.acc += s; if (++this.ac === 4) { this.db[this.dw] = this.acc / 4; this.dw = (this.dw + 1) % this.dN; this.acc = 0; this.ac = 0; } }
      let r = base * (tune ? this.corr : 1);
      if (wob > 0) { this.t += 1 / sampleRate; r *= Math.pow(2, wob * Math.sin(2 * Math.PI * 6 * this.t) / 12); }
      this.ph = (this.ph + (1 - r) + W) % W;
      const d1 = this.ph, d2 = (this.ph + W / 2) % W, g1 = Math.sin(Math.PI * d1 / W) ** 2, g2 = Math.sin(Math.PI * d2 / W) ** 2;
      const y = this.read(d1) * g1 + this.read(d2) * g2;
      for (const ch of o) ch[n] = y;
    }
    if (tune && (this.cnt += o[0].length) >= 256) { this.cnt = 0; this.detect(prm.key[0] | 0, prm.scale[0] | 0, prm.speed[0]); }
    return true;
  }
}
registerProcessor("eco-voce", EcoVoce);`;
async function voxPitchNode(ctx, ratio, extra = {}) {
  if (!VOX.wl || VOX.wlCtx !== ctx) { await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([PITCH_WORKLET], { type: "application/javascript" }))); VOX.wl = true; VOX.wlCtx = ctx; }
  const n = new AudioWorkletNode(ctx, "eco-voce", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  n.parameters.get("ratio").value = ratio;
  for (const [k, v] of Object.entries(extra)) n.parameters.get(k).value = v;
  return n;
}
// regolazioni che cambio al volo senza ricostruire niente (niente scatti mentre muovi il cursore)
function voxLive() {
  const L = VOX.live; if (!L || L.id !== VOX.id) return false;
  const id = VOX.id, st = s => Math.pow(2, s / 12);
  try {
    if (id === "high") L.p.parameters.get("ratio").value = st(voxP(id, "semi"));
    else if (id === "deep") L.p.parameters.get("ratio").value = st(-voxP(id, "semi"));
    else if (id === "tune") { const P = L.p.parameters; P.get("ratio").value = st(voxP(id, "semi")); P.get("speed").value = voxP(id, "speed") / 100; P.get("key").value = voxP(id, "key"); P.get("scale").value = voxP(id, "scale"); }
    else if (id === "alien") { L.p.parameters.get("ratio").value = st(voxP(id, "semi")); L.p.parameters.get("wob").value = voxP(id, "wob") / 100 * 1.5; }
    else if (id === "robot") { L.osc.frequency.value = voxP(id, "hz"); L.ws.curve = voxCurve(voxP(id, "metal") / 100 * 8); }
    else if (id === "monster") { L.p.parameters.get("ratio").value = st(-voxP(id, "semi")); L.ws.curve = voxCurve(voxP(id, "rough") / 100 * 10); }
    else if (id === "echo") { L.dl.delayTime.value = voxP(id, "ms") / 1000; L.fb.gain.value = voxP(id, "fb") / 100; }
    else if (id === "radio") L.ws.curve = voxCurve(2 + voxP(id, "crunch") / 100 * 20);
    else return false;
    return true;
  } catch (e) { return false; }
}
async function voxSet(id) {
  if (!S.inCall) { toast("Entra in chiamata per cambiare voce"); return; }
  VOX.id = id; paintVox();
  try { await voxWire(); } catch (e) { log("cambia voce:", e.message); toast("Questo effetto qui non funziona"); VOX.id = "none"; await voxWire(); paintVox(); }
  sbRoute(S.sbPlaying.size > 0);
  renderGrid();
  const v = VOICES.find(x => x.id === VOX.id); if (id !== "none") toast(`${v.e} Voce: ${v.n}`);
}
async function voxWire() {
  const m = sbMixer(); if (!m) return;
  const ctx = m.ctx;
  try { m.vin.disconnect(); } catch (e) {}
  for (const n of VOX.nodes) { try { n.stop?.(); } catch (e) {} try { n.disconnect(); } catch (e) {} }
  VOX.nodes = []; VOX.live = null;
  try { m.vout.disconnect(); } catch (e) {} m.vout.connect(m.dest);
  if (VOX.hear && VOX.id !== "none") m.vout.connect(await callOut(ctx));
  const keep = n => (VOX.nodes.push(n), n);
  const chain = list => { let a = m.vin; for (const n of list) { a.connect(n); a = n; } a.connect(m.vout); };
  const id = VOX.id, P = k => voxP(id, k), st = s => Math.pow(2, s / 12);
  if (id === "none") { m.vin.connect(m.vout); return; }
  const L = VOX.live = { id };
  if (id === "high") chain([L.p = keep(await voxPitchNode(ctx, st(P("semi"))))]);
  else if (id === "deep") chain([L.p = keep(await voxPitchNode(ctx, st(-P("semi"))))]);
  else if (id === "tune") {
    L.p = keep(await voxPitchNode(ctx, st(P("semi")), { tune: 1, speed: P("speed") / 100, key: P("key"), scale: P("scale") }));
    const hp = keep(ctx.createBiquadFilter()); hp.type = "highpass"; hp.frequency.value = 70;
    chain([hp, L.p]);
  }
  else if (id === "monster") { L.p = keep(await voxPitchNode(ctx, st(-P("semi")))); const lp = keep(ctx.createBiquadFilter()); lp.type = "lowpass"; lp.frequency.value = 2200; L.ws = keep(ctx.createWaveShaper()); L.ws.curve = voxCurve(P("rough") / 100 * 10); chain([L.p, L.ws, lp]); }
  else if (id === "robot") {
    const ring = keep(ctx.createGain()); ring.gain.value = 0;
    L.osc = keep(ctx.createOscillator()); L.osc.frequency.value = P("hz"); L.osc.connect(ring.gain); L.osc.start();
    L.ws = keep(ctx.createWaveShaper()); L.ws.curve = voxCurve(P("metal") / 100 * 8);
    chain([ring, L.ws]);
  } else if (id === "alien") {
    L.p = keep(await voxPitchNode(ctx, st(P("semi")), { wob: P("wob") / 100 * 1.5 }));
    const ring = keep(ctx.createGain()); ring.gain.value = 0.5;
    const osc = keep(ctx.createOscillator()); osc.frequency.value = 30; const og = keep(ctx.createGain()); og.gain.value = 0.5; osc.connect(og); og.connect(ring.gain); osc.start();
    chain([L.p, ring]);
  } else if (id === "echo") {
    const dl = L.dl = keep(ctx.createDelay(1)), fb = L.fb = keep(ctx.createGain()), wet = keep(ctx.createGain());
    dl.delayTime.value = P("ms") / 1000; fb.gain.value = P("fb") / 100; wet.gain.value = 0.7;
    m.vin.connect(m.vout); m.vin.connect(dl); dl.connect(fb); fb.connect(dl); dl.connect(wet); wet.connect(m.vout);
  } else if (id === "radio") {
    const hp = keep(ctx.createBiquadFilter()), lp = keep(ctx.createBiquadFilter()), gn = keep(ctx.createGain());
    L.ws = keep(ctx.createWaveShaper());
    hp.type = "highpass"; hp.frequency.value = 550; lp.type = "lowpass"; lp.frequency.value = 3000; L.ws.curve = voxCurve(2 + P("crunch") / 100 * 20); gn.gain.value = 0.8;
    chain([hp, lp, L.ws, gn]);
  }
}
function voxCurve(k) { const n = 1024, c = new Float32Array(n); for (let i = 0; i < n; i++) { const x = i * 2 / n - 1; c[i] = (1 + k) * x / (1 + k * Math.abs(x)); } return c; }
// uscendo dalla chiamata la voce torna normale
setInterval(() => { if (!S.inCall && (VOX.id !== "none" || VOX.hear)) { VOX.id = "none"; VOX.hear = false; voxWire(); } }, 2000);

// ================= 🧒 MODALITÀ BAMBINI =================
// Chi la attiva: le parolacce in chat vengono coperte (c****) e, finché è in chiamata, NESSUNO può usare la soundboard.
const KID = { on: localStorage.getItem("eco-kid") === "1" };
// pezzi di parola: basta che la parola inizi così (cazzo, cazzata, incazzato…)
const KID_STEMS = ["cazz", "incazz", "scazz", "minchi", "merd", "stronz", "puttan", "troi", "zoccol", "bastard", "coglion", "vaffancul", "fancul",
  "froc", "ricchion", "pompin", "segaiol", "scopar", "scopat", "fuck", "motherfuck", "shit", "bitch", "asshol", "cunt", "nigg", "porcodi", "diocan", "dioporc"];
// parole intere (da sole possono essere anche normali dentro altre parole: "culo" sì, "calcolo" no)
const KID_WORDS = new Set(["culo", "culi", "figa", "fighe", "fica", "fiche", "sega", "seghe", "negro", "negra", "negri", "negre", "dick", "dicks", "pussy", "tette", "mona", "pirla", "cagare", "cagata", "cagate", "ritardato", "ritardata", "mongoloide"]);
// bestemmie e frasi di più parole
const KID_RX = [/\bdio\s*(cane|porco|maiale|bestia|boia|merda|ladro|serpente|lupo)\b/giu, /\bporc[oa]\s*(dio|madonna)\b/giu, /\bmadonna\s*(puttana|troia|maiala|zoccola|porca|cane|ladra)\b/giu];
const kidNorm = w => w.toLowerCase().replace(/[0@4]/g, c => ({ "0": "o", "@": "a", "4": "a" })[c]).replace(/[1!]/g, "i").replace(/3/g, "e").replace(/[5$]/g, "s").replace(/(\p{L})\1{2,}/gu, "$1$1");
const kidMask = w => w[0] + "*".repeat(Math.max(2, [...w].length - 1));
function kidClean(text) {
  let t = String(text);
  for (const rx of KID_RX) t = t.replace(rx, m => m.replace(/\p{L}+/gu, kidMask));
  return t.replace(/[\p{L}\d@$!]+/gu, w => {
    const n = kidNorm(w), n2 = n.replace(/(\p{L})\1+/gu, "$1");
    if (KID_WORDS.has(n) || KID_WORDS.has(n2) || KID_STEMS.some(s => n.startsWith(s) || n2.startsWith(s.replace(/(\p{L})\1+/gu, "$1")))) return kidMask(w);
    return w;
  });
}
// c'è qualcuno (anche io) con la modalità bambini in chiamata? → il suo nome
function kidInCall() {
  if (!S.inCall) return null;
  if (KID.on) return "tu";
  for (const p of S.peers.values()) if (p.inCall && p.kid) return p.name;
  return null;
}
const kidSbMsg = who => who === "tu" ? "🧒 Hai la Modalità bambini: la soundboard è spenta" : `🧒 ${who} ha la Modalità bambini: niente soundboard`;
function paintKidSeg() { $("kidSeg").querySelectorAll("button").forEach(b => b.classList.toggle("sel", b.dataset.v === (KID.on ? "1" : "0"))); }
$("kidSeg").querySelectorAll("button").forEach(b => b.onclick = () => {
  KID.on = b.dataset.v === "1"; localStorage.setItem("eco-kid", KID.on ? "1" : "0"); paintKidSeg();
  const m = stateMsg(); for (const p of S.peers.values()) if (anyOpen(p)) sendTo(p, m);    // gli altri lo sanno subito
  if (KID.on) { S.chat.forEach(c => c.text = kidClean(c.text)); renderChat(); }
  toast(KID.on ? "🧒 Modalità bambini attiva" : "Modalità bambini spenta");
});
paintKidSeg();
// se entra qualcuno con la modalità bambini, i suoni che stanno andando si fermano
let kidWas = null;
setInterval(() => {
  const k = kidInCall();
  if (k && S.sbPlaying?.size) { for (const s of [...S.sbPlaying]) { try { s.stop(); } catch (e) {} } toast(kidSbMsg(k)); }
  if (k !== kidWas) { kidWas = k; if ($("sbPanel").classList.contains("open")) sbShow(S.sbTab); }
}, 1000);

// ================= 🎬 SALVA IL MOMENTO =================
// Da quando lo accendi, Eco tiene in memoria solo gli ULTIMI 30 SECONDI della chiamata (facce/schermi + audio di tutti).
// Premi "Salva" → esce un MP4 vero (H.264 + AAC) con esattamente quei 30 secondi: si apre e si scorre in ogni lettore.
// Gli altri vedono un pallino rosso: sanno che puoi salvare.
const MOM = { on: false, W: 1280, H: 720, FPS: 24, MAXB: 450e6 };     // registra quanto vuoi (oltre ~450 MB salva da solo un pezzo e continua)
$("miMoment").onclick = () => { closeMore(); MOM.on ? momSave() : momStart(); };
$("momentSave").onclick = () => momSave();
$("momentStop").onclick = () => momStop();
const momNow = () => Math.round((performance.now() - MOM.p0) * 1000);           // microsecondi da quando ho acceso
// quali "codec" sa fare questo dispositivo: provo prima quelli che si aprono ovunque
async function momPick() {
  const W = MOM.W, H = MOM.H;
  let v = null, a = null;
  for (const [mux, codec] of [["avc", "avc1.640028"], ["avc", "avc1.4D0028"], ["avc", "avc1.42002A"], ["vp9", "vp09.00.31.08"]]) {
    const cfg = { codec, width: W, height: H, bitrate: 2_500_000, framerate: MOM.FPS, latencyMode: "realtime", ...(mux === "avc" ? { avc: { format: "avc" } } : {}) };
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) { v = { mux, cfg }; break; } } catch (e) {}
  }
  for (const [mux, codec] of [["aac", "mp4a.40.2"], ["opus", "opus"]]) {
    const cfg = { codec, sampleRate: 48000, numberOfChannels: 2, bitrate: 128_000 };
    try { if ((await AudioEncoder.isConfigSupported(cfg)).supported) { a = { mux, cfg }; break; } } catch (e) {}
  }
  return { v, a };
}
async function momStart() {
  if (!S.inCall || MOM.on) return;
  if (!window.VideoEncoder || !window.MediaStreamTrackProcessor) { toast("Su questo dispositivo non si può registrare"); return; }
  const pick = await momPick().catch(() => ({}));
  if (!pick.v) { toast("Su questo dispositivo non si può registrare"); return; }
  try { if (!window.Mp4Muxer) await loadScript("lib/mp4-muxer.js"); } catch (e) { toast("Non riesco a preparare la registrazione"); return; }
  log(`momento: video ${pick.v.cfg.codec}, audio ${pick.a?.cfg.codec || "nessuno"}`);
  Object.assign(MOM, { on: true, p0: performance.now(), t0: Date.now(), bytes: 0, panelT: 0, vbuf: [], abuf: [], vcfg: null, acfg: null, vmux: pick.v.mux, amux: pick.a?.mux || null, nFrame: 0, aOff: null });
  MOM.cv = document.createElement("canvas"); MOM.cv.width = MOM.W; MOM.cv.height = MOM.H; MOM.g = MOM.cv.getContext("2d");
  // video: disegno la chiamata e la comprimo subito (in memoria restano solo i pezzi già compressi)
  MOM.venc = new VideoEncoder({
    output: (c, meta) => { if (meta?.decoderConfig) MOM.vcfg = meta.decoderConfig; const d = new Uint8Array(c.byteLength); c.copyTo(d); MOM.vbuf.push({ key: c.type === "key", ts: c.timestamp, dur: c.duration || Math.round(1e6 / MOM.FPS), d }); MOM.bytes += d.length; },
    error: e => { log("momento (video):", e.message); },
  });
  MOM.venc.configure(pick.v.cfg);
  MOM.drawT = setInterval(momFrame, 1000 / MOM.FPS);
  // audio: un "mixer" a parte (48 kHz) con la voce di tutti, compresso anche lui
  if (pick.a) {
    MOM.actx = new AudioContext({ sampleRate: 48000 }); MOM.dest = MOM.actx.createMediaStreamDestination(); MOM.dest.channelCount = 2; MOM.srcs = new Map();
    MOM.aenc = new AudioEncoder({
      output: (c, meta) => { if (meta?.decoderConfig) MOM.acfg = meta.decoderConfig; const d = new Uint8Array(c.byteLength); c.copyTo(d); MOM.abuf.push({ ts: c.timestamp + MOM.aOff, dur: c.duration, d }); },
      error: e => { log("momento (audio):", e.message); },
    });
    MOM.aenc.configure(pick.a.cfg);
    MOM.audT = setInterval(momAudio, 2000); momAudio();
    momAudioPump(MOM.dest.stream.getAudioTracks()[0]);
  }
  MOM.chipT = setInterval(momChip, 1000);
  $("momentChip").classList.remove("hidden"); momChip();
  sendLive({ t: "rec", on: true });
  toast("🎬 Registro! Premi 💾 Salva quando vuoi: salva tutto da adesso (anche i giochi)");
}
// legge l'audio mixato e lo passa al compressore
async function momAudioPump(track) {
  const rd = new MediaStreamTrackProcessor({ track }).readable.getReader(); MOM.ard = rd;
  try {
    while (MOM.on) {
      const { value: ad, done } = await rd.read(); if (done) break;
      if (MOM.aOff === null) MOM.aOff = momNow() - ad.timestamp;               // allineo l'orologio dell'audio a quello del video
      if (MOM.aenc?.state === "configured" && MOM.aenc.encodeQueueSize < 20) MOM.aenc.encode(ad);
      ad.close();
    }
  } catch (e) { if (MOM.on) log("momento (audio):", e.message); }
}
function momFrame() {
  if (!MOM.on) return;
  momDraw();
  if (MOM.venc.state !== "configured" || MOM.venc.encodeQueueSize > 4) return;   // se il PC è indietro salto un fotogramma
  const f = new VideoFrame(MOM.cv, { timestamp: momNow() });
  MOM.venc.encode(f, { keyFrame: MOM.nFrame++ % MOM.FPS === 0 });                 // un fotogramma "completo" ogni secondo: posso tagliare preciso
  f.close();
}
const momClock = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
function momChip() {
  if (!MOM.on) return;
  const age = Math.round((Date.now() - MOM.t0) / 1000);
  $("momentTxt").textContent = `Registro ${momClock(age)}`;
  // tanta memoria usata (registrazioni lunghissime): salvo da solo questo pezzo e continuo
  if (MOM.bytes > MOM.MAXB && !MOM.saving) { toast("🎬 Registrazione lunga: salvo questo pezzo e continuo"); momSave(); }
}
function momStop() {
  if (!MOM.on) return;
  MOM.on = false; clearInterval(MOM.drawT); clearInterval(MOM.audT); clearInterval(MOM.chipT);
  try { MOM.ard?.cancel(); } catch (e) {}
  for (const x of [MOM.venc, MOM.aenc]) try { x?.close(); } catch (e) {}
  for (const s of MOM.srcs?.values() || []) try { s.disconnect(); } catch (e) {}
  try { MOM.actx?.close(); } catch (e) {}
  MOM.vbuf = []; MOM.abuf = []; MOM.venc = MOM.aenc = MOM.actx = null;
  $("momentChip").classList.add("hidden");
  sendLive({ t: "rec", on: false });
}
async function momSave() {
  wrCount("mom");
  if (!MOM.on || MOM.saving) return;
  MOM.saving = true; $("momentSave").disabled = true;
  try {
    try { await MOM.venc.flush(); } catch (e) {}                                   // gli ultimi fotogrammi
    try { await MOM.aenc?.flush(); } catch (e) {}
    MOM.nFrame = 0;                                                                // dopo il flush riparto con un fotogramma completo
    // salvo TUTTO da quando hai premuto (o dall'ultimo salvataggio), poi ricomincio un pezzo nuovo
    const V = MOM.vbuf, end = momNow(), nV = V.length, nA = MOM.abuf.length;
    const s = V.findIndex(c => c.key);
    if (s < 0 || !MOM.vcfg) { toast("Non c'è ancora niente da salvare"); return; }
    const vids = V.slice(s, nV), t0 = vids[0].ts, auds = MOM.abuf.slice(0, nA).filter(c => c.ts >= t0 && c.ts <= end);
    const M = window.Mp4Muxer, withA = !!(MOM.acfg && auds.length);
    const mux = new M.Muxer({
      target: new M.ArrayBufferTarget(), fastStart: "in-memory", firstTimestampBehavior: "offset",
      video: { codec: MOM.vmux, width: MOM.W, height: MOM.H },
      ...(withA ? { audio: { codec: MOM.amux, numberOfChannels: MOM.acfg.numberOfChannels || 2, sampleRate: MOM.acfg.sampleRate || 48000 } } : {}),
    });
    vids.forEach((c, i) => mux.addVideoChunkRaw(c.d, c.key ? "key" : "delta", c.ts - t0, i + 1 < vids.length ? vids[i + 1].ts - c.ts : c.dur, i === 0 ? { decoderConfig: MOM.vcfg } : undefined));
    if (withA) auds.forEach((c, i) => mux.addAudioChunkRaw(c.d, "key", c.ts - t0, c.dur, i === 0 ? { decoderConfig: MOM.acfg } : undefined));
    mux.finalize();
    const blob = new Blob([mux.target.buffer], { type: "video/mp4" });
    const secs = Math.round((vids[vids.length - 1].ts - t0) / 1e6);
    V.splice(0, nV); MOM.abuf.splice(0, nA); MOM.bytes = V.reduce((a, c) => a + c.d.length, 0); MOM.t0 = Date.now();   // pezzo nuovo
    await momDeliver(blob, secs);
  } catch (e) { log("momento:", e.message); toast("Non riesco a salvarlo 😕"); }
  finally { MOM.saving = false; $("momentSave").disabled = false; }
}
const momLen = s => s < 60 ? `${s} secondi` : `${Math.floor(s / 60)} min${s % 60 ? " " + (s % 60) + " s" : ""}`;
async function momDeliver(blob, secs) {
  const name = `eco-momento-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.mp4`;
  const P = nativeScreen();
  if (P?.saveVideo) {
    const b = await new Promise(ok => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(",")[1]); fr.readAsDataURL(blob); });
    await P.saveVideo({ data: b, name, mime: "video/mp4" }); toast(`🎬 ${momLen(secs)} salvati nella Galleria (Film/Eco)`);
  } else {
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast(`🎬 ${momLen(secs)} salvati`);
  }
}
// il video: ricopio quello che c'è nella griglia della chiamata (facce, schermi, PNGTuber, foto, nomi)
const momImgs = new Map();
function momImg(src) { let i = momImgs.get(src); if (!i) { i = new Image(); i.src = src; momImgs.set(src, i); if (momImgs.size > 40) momImgs.delete(momImgs.keys().next().value); } return i.complete && i.naturalWidth ? i : null; }
function momDraw() {
  const g = MOM.g, W = MOM.W, H = MOM.H, grid = $("grid"); g.fillStyle = "#0b0d12"; g.fillRect(0, 0, W, H);
  // la zona da registrare: le telecamere + il gioco o la lavagna aperti (come li vedi tu)
  const panels = [$("gamePanel"), $("wbPanel")].filter(p => p.classList.contains("open") && p.getBoundingClientRect().width);
  const rs = [grid, ...panels].map(e => e.getBoundingClientRect()).filter(r => r.width && r.height);
  if (!rs.length) return;
  const R = { left: Math.min(...rs.map(r => r.left)), top: Math.min(...rs.map(r => r.top)), right: Math.max(...rs.map(r => r.right)), bottom: Math.max(...rs.map(r => r.bottom)) };
  R.width = R.right - R.left; R.height = R.bottom - R.top;
  const sc = Math.min(W / R.width, H / R.height), ox = (W - R.width * sc) / 2, oy = (H - R.height * sc) / 2;
  const map = r => [ox + (r.left - R.left) * sc, oy + (r.top - R.top) * sc, r.width * sc, r.height * sc];
  for (const t of grid.querySelectorAll(".tile")) {
    const r = t.getBoundingClientRect(); if (!r.width || t.offsetParent === null) continue;
    const [x, y, w, h] = map(r);
    g.save(); g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, h, 14); else g.rect(x, y, w, h); g.clip();
    g.fillStyle = "#1a1d26"; g.fillRect(x, y, w, h);
    const v = t.querySelector("video"), showV = v && v.videoWidth && !t.classList.contains("cam-off") && getComputedStyle(v).display !== "none";
    if (showV) {
      const fit = getComputedStyle(v).objectFit === "contain" ? Math.min : Math.max, s = fit(w / v.videoWidth, h / v.videoHeight), vw = v.videoWidth * s, vh = v.videoHeight * s;
      if (t.classList.contains("mirror")) { g.translate(x + w / 2, 0); g.scale(-1, 1); g.drawImage(v, -vw / 2, y + (h - vh) / 2, vw, vh); }
      else g.drawImage(v, x + (w - vw) / 2, y + (h - vh) / 2, vw, vh);
    } else {
      // PNGTuber: disegno l'immagine che si vede adesso, dove si vede (anche mentre saltella)
      const png = [...t.querySelectorAll(".who.pngt img.png")].find(i => i.complete && i.naturalWidth && getComputedStyle(i).display !== "none");
      const av = t.querySelector(".who .big");
      if (png) {
        const [px, py, pw, ph] = map(png.getBoundingClientRect()), s = Math.min(pw / png.naturalWidth, ph / png.naturalHeight);
        const iw = png.naturalWidth * s, ih = png.naturalHeight * s;
        g.drawImage(png, px + (pw - iw) / 2, py + (ph - ih) / 2, iw, ih);
      } else if (av && av.offsetParent !== null) {
        const [ax, ay, aw, ah] = map(av.getBoundingClientRect()), cs = getComputedStyle(av), cx = ax + aw / 2, cy = ay + ah / 2, rr = Math.min(aw, ah) / 2;
        const url = (cs.backgroundImage.match(/url\("?(.*?)"?\)/) || [])[1], img = url && momImg(url);
        g.save(); g.beginPath(); g.arc(cx, cy, rr, 0, 7); g.clip();
        if (img) { const s = Math.max(aw / img.naturalWidth, ah / img.naturalHeight); g.drawImage(img, cx - img.naturalWidth * s / 2, cy - img.naturalHeight * s / 2, img.naturalWidth * s, img.naturalHeight * s); }
        else {
          g.fillStyle = cs.backgroundColor && cs.backgroundColor !== "rgba(0, 0, 0, 0)" ? cs.backgroundColor : "#6c5ce7"; g.fillRect(ax, ay, aw, ah);
          const txt = (av.textContent || "").trim();
          if (txt) { g.fillStyle = cs.color || "#fff"; g.font = `700 ${Math.round(rr * 0.8)}px system-ui,sans-serif`; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(txt, cx, cy + 2); }
        }
        g.restore();
      }
    }
    g.restore();
    const nm = t.querySelector(".nm")?.textContent?.trim();
    if (nm) { g.font = "600 16px system-ui,sans-serif"; const tw = g.measureText(nm).width; g.fillStyle = "#000a"; g.fillRect(x + 8, y + h - 34, tw + 16, 24); g.fillStyle = "#fff"; g.textAlign = "left"; g.textBaseline = "middle"; g.fillText(nm, x + 16, y + h - 22); }
  }
  // 🎮 giochi e lavagna: li "ridisegno" come si vedono (ogni 2 fotogrammi, il resto lo riuso)
  if (panels.length) {
    const now = performance.now();
    if (!MOM.pcv || now - MOM.panelT > 80) {
      MOM.panelT = now;
      if (!MOM.pcv) { MOM.pcv = document.createElement("canvas"); MOM.pg = MOM.pcv.getContext("2d"); }
      if (MOM.pcv.width !== W || MOM.pcv.height !== H) { MOM.pcv.width = W; MOM.pcv.height = H; }
      MOM.pg.clearRect(0, 0, W, H);
      for (const p of panels) try { momPaintDom(MOM.pg, p, map, sc); } catch (e) {}
    }
    g.drawImage(MOM.pcv, 0, 0);
  } else MOM.pcv = null;
  g.font = "700 14px system-ui,sans-serif"; g.fillStyle = "#ffffffaa"; g.textAlign = "right"; g.textBaseline = "alphabetic"; g.fillText("Eco · " + new Date().toLocaleString("it-IT"), W - 12, H - 12);
}
// piccolo "pittore" di pagina: sfondi, bordi, immagini, lavagne (canvas) e scritte di un pezzo dell'app
const momClear = c => !c || c === "transparent" || /rgba\([^)]*,\s*0\)$/.test(c);
function momPaintDom(g, root, map, sc) {
  const info = new Map();                                              // per ogni elemento: trasparenza e zona visibile ereditate
  const all = [root, ...root.querySelectorAll("*")];
  for (const el of all) {
    if (el.closest("svg") && el.tagName.toLowerCase() !== "svg") continue;
    const par = info.get(el.parentElement) || { a: 1, clip: null };
    const cs = getComputedStyle(el);
    if (cs.display === "none") { info.set(el, { a: 0, clip: par.clip }); continue; }
    const a = par.a * (+cs.opacity || 0);
    const r = el.getBoundingClientRect();
    let clip = par.clip;
    if (cs.overflow !== "visible" && r.width) { const [x, y, w, h] = map(r); clip = clip ? momInter(clip, [x, y, w, h]) : [x, y, w, h]; }
    info.set(el, { a, clip });
    if (a < 0.02 || !r.width || !r.height || cs.visibility === "hidden") continue;
    const [x, y, w, h] = map(r);
    if (clip && (x > clip[0] + clip[2] || y > clip[1] + clip[3] || x + w < clip[0] || y + h < clip[1])) continue;
    g.save(); g.globalAlpha = a;
    if (clip) { g.beginPath(); g.rect(...clip); g.clip(); }
    const rad = Math.min(w / 2, h / 2, (parseFloat(cs.borderTopLeftRadius) || 0) * sc);
    const box = () => { g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, h, rad); else g.rect(x, y, w, h); };
    if (!momClear(cs.backgroundColor)) { g.fillStyle = cs.backgroundColor; box(); g.fill(); }
    const grad = cs.backgroundImage.match(/(rgba?\([^)]*\)|#[0-9a-f]{3,8})/gi);   // sfumature: uso i loro colori
    if (cs.backgroundImage.startsWith("linear-gradient") && grad && grad.length > 1) {
      const lg = g.createLinearGradient(x, y, x + w, y + h); grad.forEach((c, i) => { try { lg.addColorStop(i / (grad.length - 1), c); } catch (e) {} });
      g.fillStyle = lg; box(); g.fill();
    }
    const bw = parseFloat(cs.borderTopWidth) || 0;
    if (bw > 0 && !momClear(cs.borderTopColor) && cs.borderTopStyle !== "none") { g.lineWidth = Math.max(1, bw * sc); g.strokeStyle = cs.borderTopColor; box(); g.stroke(); }
    const tag = el.tagName;
    if (tag === "CANVAS" || (tag === "IMG" && el.complete && el.naturalWidth) || (tag === "VIDEO" && el.videoWidth)) {
      if (rad) { box(); g.clip(); }
      if (tag === "IMG" && cs.objectFit === "cover") { const s = Math.max(w / el.naturalWidth, h / el.naturalHeight); g.drawImage(el, x + (w - el.naturalWidth * s) / 2, y + (h - el.naturalHeight * s) / 2, el.naturalWidth * s, el.naturalHeight * s); }
      else if (tag === "IMG" && cs.objectFit === "contain") { const s = Math.min(w / el.naturalWidth, h / el.naturalHeight); g.drawImage(el, x + (w - el.naturalWidth * s) / 2, y + (h - el.naturalHeight * s) / 2, el.naturalWidth * s, el.naturalHeight * s); }
      else try { g.drawImage(el, x, y, w, h); } catch (e) {}
    } else if (tag === "INPUT" && el.type !== "range") {
      const t = el.value || el.placeholder || ""; if (t) { g.fillStyle = el.value ? cs.color : "#ffffff66"; g.font = momFont(cs, sc); g.textBaseline = "middle"; g.textAlign = "left"; g.fillText(t, x + (parseFloat(cs.paddingLeft) || 0) * sc, y + h / 2, w); }
    } else {
      // scritte che stanno proprio dentro questo elemento (riga per riga, come vanno a capo sullo schermo)
      for (const n of el.childNodes) {
        if (n.nodeType !== 3 || !n.textContent.trim()) continue;
        const rg = document.createRange(); rg.selectNodeContents(n);
        const lines = [...rg.getClientRects()].filter(q => q.width > 0); if (!lines.length) continue;
        g.font = momFont(cs, sc); g.fillStyle = cs.color; g.textBaseline = "middle"; g.textAlign = "left";
        const words = n.textContent.replace(/\s+/g, " ").trim().split(" ");
        let wi = 0;
        lines.forEach((q, li) => {
          const [lx, ly, lw, lh] = map(q);
          let line = words[wi++] || "";
          if (li === lines.length - 1) line = [line, ...words.slice(wi)].join(" "), wi = words.length;
          else while (wi < words.length && g.measureText(line + " " + words[wi]).width <= lw * 1.04) line += " " + words[wi++];
          g.fillText(line, lx, ly + lh / 2);
        });
      }
    }
    g.restore();
  }
}
const momInter = (a, b) => { const x = Math.max(a[0], b[0]), y = Math.max(a[1], b[1]); return [x, y, Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - x), Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - y)]; };
const momFont = (cs, sc) => `${cs.fontStyle} ${cs.fontWeight} ${Math.max(6, parseFloat(cs.fontSize) * sc).toFixed(1)}px ${cs.fontFamily}`;
// l'audio: la mia voce (con effetti e suoni) + quella di tutti gli altri
function momAudio() {
  if (!MOM.on || !MOM.actx) return;
  const want = new Map();
  const mine = sbOut() || S.local?.getAudioTracks()[0]; if (mine && S.mic) want.set("me:" + mine.id, mine);
  for (const p of S.peers.values()) if (p.inCall) for (const st of [p.stream, p.relayStream, p.shareStream]) { const a = st?.getAudioTracks()[0]; if (a) want.set(p.id + ":" + a.id, a); }
  for (const [k, n] of MOM.srcs) if (!want.has(k)) { try { n.disconnect(); } catch (e) {} MOM.srcs.delete(k); }
  for (const [k, a] of want) if (!MOM.srcs.has(k)) { try { const n = MOM.actx.createMediaStreamSource(new MediaStream([a])); n.connect(MOM.dest); MOM.srcs.set(k, n); } catch (e) {} }
  if (MOM.actx.state === "suspended") MOM.actx.resume().catch(() => {});
}
setInterval(() => { if (MOM.on && !S.inCall) momStop(); }, 2000);
// qualcun altro può salvare i momenti: lo mostro
function onRecMsg(info, m) {
  info.recOn = !!m.on;
  const who = [...S.peers.values()].filter(p => p.recOn && p.inCall).map(p => p.name);
  $("momentThem").classList.toggle("hidden", !who.length);
  $("momentThem").innerHTML = `<span class="dot"></span>${esc(who.join(", "))} può salvare i momenti`;
  if (m.on) toast(`🎬 ${info.name} ha attivato "Salva il momento"`);
}

// ================= 🎁 AGGIORNAMENTO TRA AMICI =================
// Chi ha una versione più nuova la passa direttamente agli amici collegati (niente internet, niente file da mandare).
// • Telefono → telefono: l'app installata (Android controlla da solo che sia firmata come la tua).
// • PC di Gabry → telefono: Eco.apk appena creata.  • PC → PC: i file dell'app firmati con la chiave di Gabry.
const IS_ANDROID = !!nativeScreen()?.apkInfo;
const myPlat = () => IS_ELECTRON ? "pc" : IS_ANDROID ? "apk" : null;
const vNewer = (x, y) => { const A = String(x).split(".").map(Number), B = String(y).split(".").map(Number); for (let i = 0; i < Math.max(A.length, B.length); i++) { if ((A[i] || 0) !== (B[i] || 0)) return (A[i] || 0) > (B[i] || 0); } return false; };
// si passano agli amici solo le versioni "pubblicate" da Gabry (firmate con la sua chiave): le versioni di prova no
const UPD_PUB_KEY = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEvhFvH0zZnn8qy3W0HKcGiJy5VZnWZ/mjcUNQKiGSEUENzY+wRyAeXDgwthoaMX/lcV9XsN5s8bX/5Faf2TnG/g==";
async function updStampOk(v, sha, stamp) {
  try {
    const k = await crypto.subtle.importKey("spki", unb64(UPD_PUB_KEY), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, k, unb64(stamp), new TextEncoder().encode(`eco-pubblica|apk|${v}|${sha}`));
  } catch (e) { return false; }
}
async function updInit() {
  try {
    if (window.ecoPC?.updInfo) {
      const i = await window.ecoPC.updInfo();
      const pc = i.pc && !vNewer(APP_VERSION, i.pc) ? i.pc : null;
      UPD.offer = { pc, apk: i.apk?.v || null, web: pc && i.nat ? pc : null, nat: +i.nat || 0 };    // ai telefoni passo anche solo le "pagine"
      const oo = JSON.stringify(UPD.offer); if (oo !== UPD.offerLog) { UPD.offerLog = oo; log("aggiornamento: offro", oo); }
      if (i.ann?.v && i.ann.v !== UPD.ann?.v) { UPD.ann = i.ann; annPublish(); }
      updGhost();
      UPD.apkSize = i.apk?.size || 0; UPD.apkSha = i.apk?.sha || ""; UPD.apkStamp = i.apk?.stamp || "";
    } else if (IS_ANDROID) {
      // il mio telefono la passa solo se questa versione è arrivata come "pubblicata"
      const ni = await nativeScreen().nativeInfo?.().catch(() => null);
      UPD.myNat = +ni?.nat || 0;
      if (ni?.ann && vNewer(ni.ann, APP_VERSION)) annSet(ni.ann);
      const web = ni?.web === APP_VERSION && ni.webSig ? APP_VERSION : null;
      if (web) { UPD.webSize = ni.webSize; UPD.webSig = ni.webSig; }
      const pub = JSON.parse(localStorage.getItem("eco-pub") || "null");
      if (pub && pub.v === APP_VERSION && await updStampOk(pub.v, pub.sha, pub.stamp)) {
        const i = await nativeScreen().apkInfo(); UPD.offer = { pc: null, apk: APP_VERSION, web, nat: UPD.myNat }; UPD.apkSize = i.size; UPD.apkStamp = pub.stamp; UPD.apkSha = pub.sha;
      } else UPD.offer = { pc: null, apk: null, web, nat: UPD.myNat };
    }
  } catch (e) { log("aggiornamento:", e.message); }
}
// sul PC ricontrollo ogni tanto: se pubblichi col file .bat mentre Eco è aperta, gli amici la vedono senza riavviare
if (window.ecoPC?.updInfo) setInterval(() => updInit(), 60000);
setTimeout(updInit, 1500);
setTimeout(() => annStart().catch(() => {}), 2500);
// qualcuno collegato ha una versione più nuova per il mio dispositivo?
setInterval(() => updLook(), 4000);
// 🛟 aggiornamento bloccato a metà (chi me lo passava è sparito, Eco sul PC si è riavviata…):
// prima restavo "occupato a ricevere" per sempre e non chiedevo più. Ora dopo 25 s senza pezzi nuovi lascio perdere e riprovo da solo.
function updStallCheck() {
  const r = UPD.rx; if (!r) return;
  const from = S.peers.get(r.from), gone = !from || !dcOpen(from);
  if (Date.now() - (r.last || r.t) < (gone ? 6000 : 25000)) return;
  log("aggiornamento bloccato a metà: riprovo", r.kind, r.v, gone ? "(chi me lo passava è sparito)" : "(niente pezzi da 25 s)");
  try { if (from && !gone) sendTo(from, { t: "updx" }); } catch (e) {}
  UPD.rx = null; updClose();
  if (UPD.heroOn) updHeroClose();
  UPD.autoGo = true;                                               // avevi già detto sì: riparto appena trovo chi me la passa
}
function updLook() {
  updStallCheck();
  const plat = myPlat(); if (!plat || UPD.rx || UPD.el || (UPD.heroOn && !UPD.heroWait) || UPD.done || $("login").classList.contains("pre")) return;   // aspetto la fine dell'intro
  let best = null;
  for (const p of S.peers.values()) {
    if (!dcOpen(p)) continue;
    const w = p.upd?.web, a = p.upd?.[plat];
    // 🔎 segnalino per capire perché un aggiornamento non parte (una volta sola per amico e versione)
    const nv = [w, a].filter(x => x && vNewer(x, APP_VERSION)).sort((x, y) => vNewer(x, y) ? -1 : 1)[0];
    if (nv && !UPD.seen?.has(p.id + nv)) {
      (UPD.seen ||= new Set()).add(p.id + nv);
      log(`aggiornamento: ${p.name} ha la ${nv} (pagine ${w || "-"}, ${plat} ${a || "-"}, motore suo ${p.upd?.nat ?? "?"} / mio ${UPD.myNat || "?"})` +
        (plat === "apk" && w && p.upd.nat !== UPD.myNat ? " → pagine NO: motore diverso" : "") + (UPD.asked.has(p.id + nv) ? " → già chiesto" : ""));
    }
    if (plat === "apk" && w && UPD.myNat && p.upd.nat === UPD.myNat && vNewer(w, APP_VERSION) && !UPD.asked.has(p.id + w) && (!best || vNewer(w, best.v))) best = { p, v: w, kind: "web" };
    else if (a && vNewer(a, APP_VERSION) && !UPD.asked.has(p.id + a) && (!best || vNewer(a, best.v))) best = { p, v: a, kind: plat };
  }
  if (best) { if (UPD.heroWait) updHeroClose(); log(`aggiornamento: lo chiedo a ${best.p.name} (${best.kind} ${best.v})`); updOffer(best.p, best.v, best.kind); return; }
  const ann = localStorage.getItem("eco-ann");
  if (ann && vNewer(ann, APP_VERSION) && !UPD.heroOn && !UPD.waitNo && updHeroWanted() && performance.now() > 9000) updHeroWait(ann);
}
function updBox(html) { UPD.el?.remove(); const el = document.createElement("div"); el.className = "upd"; el.innerHTML = html; document.body.appendChild(el); UPD.el = el; return el; }
function updClose() { UPD.el?.remove(); UPD.el = null; }
function updOffer(p, v, plat) {
  if (UPD.autoGo) { UPD.autoGo = false; UPD.asked.add(p.id + v); if (updHeroWanted()) { updHero(p, v, plat); updAsk(p, v, plat); } else updAsk(p, v, plat); return; }
  if (updHeroWanted()) { updHero(p, v, plat); return; }
  const el = updBox(`<div class="ic">🎁</div><div class="tx"><b>${esc(p.name)} ha Eco ${esc(v)}</b><small>Tu hai la ${APP_VERSION}. Te la passa direttamente, senza internet.</small></div><button id="updGo">Aggiorna</button><button class="x" id="updNo">✕</button>`);
  el.querySelector("#updNo").onclick = () => { UPD.asked.add(p.id + v); updClose(); };
  el.querySelector("#updGo").onclick = () => { UPD.asked.add(p.id + v); updAsk(p, v, plat); };
}
async function updAsk(p, v, plat) {
  UPD.rx = { from: p.id, kind: plat, v, parts: [], got: 0, n: 0, t: Date.now() };
  if (UPD.heroOn) updHeroProgress();
  else {
    updBox(`<div class="ic">⏬</div><div class="tx"><b>Ricevo Eco ${esc(v)} da ${esc(p.name)}…</b><small id="updTxt">Inizio…</small><div class="bar"><i id="updBar"></i></div></div><button class="x" id="updNo">✕</button>`);
    UPD.el.querySelector("#updNo").onclick = () => { sendTo(p, { t: "updx" }); UPD.rx = null; updClose(); };
  }
  const fail = () => { toast("Non riesco a preparare l'aggiornamento"); UPD.rx = null; updClose(); updHeroClose(); };
  if (plat === "apk") { try { await nativeScreen().apkBegin(); } catch (e) { fail(); return; } }
  if (plat === "web") { try { await nativeScreen().webBegin(); } catch (e) { fail(); return; } }
  UPD.rx.chain = Promise.resolve();
  sendTo(p, { t: "upd?", kind: plat });
}
function onUpd(info, m) {
  if (m.t === "upd?") { log(`aggiornamento: ${info.name} mi chiede la mia (${m.kind})`); if (m.kind === "apk" || m.kind === "pc" || m.kind === "web") updSend(info, m.kind); return; }
  if (m.t === "updx") { if (UPD.tx?.to === info.id) UPD.tx.stop = true; return; }
  const r = UPD.rx; if (!r || r.from !== info.id || m.kind !== r.kind) return;
  if (m.t === "updc") {
    r.n = +m.n || 0; r.got++; r.last = Date.now();
    if (r.kind === "apk") { const d = String(m.d || ""); r.chain = r.chain.then(() => nativeScreen().apkChunk({ data: d })); }
    else if (r.kind === "web") { const d = String(m.d || ""); r.chain = r.chain.then(() => nativeScreen().webChunk({ data: d })); }
    else r.parts[+m.i] = String(m.d || "");
    const pc = Math.round(r.got / Math.max(1, r.n) * 100);
    const b = $("updBar"), t = $("updTxt"); if (b) b.style.width = pc + "%"; if (t) t.textContent = pc + "%";
    const hb = $("uhBar"), ht = $("uhPct"), hx = $("uhTxt"); if (hb) hb.style.width = pc + "%"; if (ht) ht.textContent = pc + "%";
    if (hx) hx.textContent = pc < 100 ? "Ricevo la nuova Eco…" : "Quasi fatto…";
  } else if (m.t === "upde") {
    UPD.rx = null; updFinish(r, m, info);
  }
}
async function updFinish(r, m, info) {
  const t = { set textContent(x) { const a = $("updTxt"), b = $("uhTxt"); if (a) a.textContent = x; if (b) b.textContent = x; } };
  try {
    if (r.kind === "web") {
      await r.chain;
      t.textContent = "Controllo la firma di Gabry…";
      const res = await nativeScreen().webFinish({ sig: String(m.sig || "") });
      log(`aggiornamento al volo ricevuto da ${info.name}: ${res?.v} (${res?.files} file)`);
      updReady(res?.v || r.v, () => { localStorage.setItem("eco-just-updated", res?.v || r.v); nativeScreen().webApply(); });
      return;
    }
    if (r.kind === "apk") {
      await r.chain;
      if (t) t.textContent = "Controllo che sia arrivata intera…";
      const sha = String(m.sha || ""), stamp = String(m.stamp || "");
      if (!(await updStampOk(r.v, sha, stamp))) throw new Error("questa versione non è stata pubblicata da Gabry");
      localStorage.setItem("eco-pub", JSON.stringify({ v: r.v, sha, stamp }));     // dopo l'aggiornamento potrò passarla anch'io
      const res = await nativeScreen().apkFinish({ sha });
      if (res?.needPermission) {
        const el = updBox(`<div class="ic">🔐</div><div class="tx"><b>Ultimo passo</b><small>Android ti chiede di permettere a Eco di installare app: attivalo, torna qui e premi Installa.</small></div><button id="updInst">Installa</button>`);
        el.querySelector("#updInst").onclick = () => nativeScreen().apkInstall().catch(e => toast("Non riesco: " + e.message));
      } else updBox(`<div class="ic">📲</div><div class="tx"><b>Installa la nuova Eco</b><small>Conferma su "Aggiorna" nella finestra di Android.</small></div><button class="x" id="updNo">✕</button>`).querySelector("#updNo").onclick = updClose;
    } else {
      if (t) t.textContent = "Controllo la firma…";
      const res = await window.ecoPC.updPcInstall(r.parts.join(""), String(m.sig || ""));
      if (!res?.ok) throw new Error(res?.err || "non valida");
      log(`aggiornamento ricevuto da ${info.name}`);
      // la finestra resta aperta: ricarico la pagina con la versione nuova (se è cambiato anche il "motore", riparte da sola)
      if (window.ecoPC.updLive) { updReady(res.v, () => { localStorage.setItem("eco-just-updated", res.v); res.live ? window.ecoPC.updLive(res.v) : window.ecoPC.updRestart(); }); return; }
      const el = updBox(`<div class="ic">✅</div><div class="tx"><b>Eco ${esc(res.v)} pronta!</b><small>Riavvia per usarla${S.inCall ? " (uscirai dalla chiamata)" : ""}.</small></div><button id="updRe">Riavvia</button><button class="x" id="updNo">Dopo</button>`);
      el.querySelector("#updRe").onclick = () => window.ecoPC.updRestart();
      el.querySelector("#updNo").onclick = updClose;
    }
    log(`aggiornamento ricevuto da ${info.name}`);
  } catch (e) { log("aggiornamento non riuscito:", e.message); if (UPD.heroOn) { updHeroFail(e.message); return; } updBox(`<div class="ic">⚠️</div><div class="tx"><b>Aggiornamento non riuscito</b><small>${esc(e.message || "")}</small></div><button class="x" id="updNo">✕</button>`).querySelector("#updNo").onclick = updClose; }
}
// ---------- ✨ schermata "Mi devo aggiornare!" (all'avvio, sotto il logo) ----------
function updHeroWanted() { const l = $("login"); return l.classList.contains("active") && !l.classList.contains("pre") && !S.inCall; }
function updHero(p, v, kind) {
  UPD.heroOn = true; UPD.heroWait = false; UPD.heroFrom = { p, v, kind };
  const h = $("updHero"), l = $("login");
  h.innerHTML = `<div class="uh-title">Mi devo aggiornare! ✨</div>
    <div class="uh-sub">C'è <b>Eco ${esc(v)}</b> · tu hai la ${APP_VERSION}</div>
    <div class="uh-prog"><div class="uh-in"><div class="uh-bar"><i id="uhBar"></i></div><div class="uh-row"><span id="uhTxt">Inizio…</span><b id="uhPct">0%</b></div></div></div>
    <div class="uh-act"><button class="btn uh-go" id="uhGo">Aggiorna</button></div>
    <button class="uh-later" id="uhLater">Più tardi</button>`;
  l.classList.add("updating"); h.classList.remove("hidden");
  $("uhGo").onclick = () => { UPD.asked.add(p.id + v); updAsk(p, v, kind); };
  $("uhLater").onclick = () => { UPD.asked.add(p.id + v); if (UPD.rx) { sendTo(p, { t: "updx" }); UPD.rx = null; } updHeroClose(); };
}
function updHeroProgress() { $("updHero").classList.add("going"); $("uhGo").disabled = true; $("uhGo").textContent = "Mi sto aggiornando…"; $("uhLater").textContent = "Annulla"; }
function updHeroClose() { UPD.heroOn = false; UPD.heroWait = false; $("updHero").className = "upd-hero hidden"; $("login").classList.remove("updating"); }
// so che c'è una Eco nuova (annuncio firmato) ma nessun amico collegato ce l'ha ancora: aspetto
function updHeroWait(v) {
  UPD.heroOn = true; UPD.heroWait = true;
  const h = $("updHero"), l = $("login");
  h.innerHTML = `<div class="uh-title">Mi devo aggiornare! ✨</div>
    <div class="uh-sub">C'è <b>Eco ${esc(v)}</b> · tu hai la ${APP_VERSION}</div>
    <div class="uh-act"><button class="btn uh-go" id="uhGo" disabled><span class="uh-spin"></span>Cerco chi me la passa…</button></div>
    <button class="uh-later" id="uhLater">Più tardi</button>`;
  l.classList.add("updating"); h.className = "upd-hero wait";
  $("uhLater").onclick = () => { UPD.waitNo = true; updHeroClose(); };
}
// PC nascosto che ha una versione da passare: si collega "da fantasma" (gli amici non lo vedono, ma possono aggiornarsi)
function updGhost() { if (S.hiddenPC && !S.roomKeyActive && UPD.offer?.pc) startBackground(true); }
// "Aggiorna ora" dalla notifica: appena trovo chi ce l'ha, parto da solo
function updNow() { UPD.autoGo = true; UPD.waitNo = false; UPD.asked.clear(); if (UPD.heroWait) updHeroClose(); setTimeout(updLook, 300); }

// ---------- 📣 annuncio sulla bacheca (firmato da Gabry): lo vedono anche Eco nascoste e telefoni in tasca ----------
const ANN = {};
async function annChan() {
  if (ANN.topic) return ANN;
  const t = await genericTarget();
  ANN.topic = t.topic + "/upd"; ANN.key = await crypto.subtle.importKey("raw", unb64(t.key), "AES-GCM", false, ["encrypt", "decrypt"]);
  return ANN;
}
async function annOk(v, sig) {
  try {
    const k = await crypto.subtle.importKey("spki", unb64(UPD_PUB_KEY), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, k, unb64(sig), new TextEncoder().encode("eco-annuncio|" + v));
  } catch (e) { return false; }
}
async function annStart() {
  const a = await annChan(); phStart(); phSub(a.topic, annMsg);
}
async function annPublish() {                                           // il PC di chi ha pubblicato lo appende (resta lì)
  const a = await annChan(); phStart();
  const box = await sealWith(a.key, { t: "upd", v: UPD.ann.v, nat: UPD.ann.nat, sig: UPD.ann.sig });
  setTimeout(() => phPub(a.topic, box, true), 3000);
}
async function annMsg(payload) {
  const j = await openWith(ANN.key, payload);
  if (!j || j.t !== "upd" || !/^[\d.]{1,10}$/.test(String(j.v)) || !vNewer(j.v, APP_VERSION) || !(await annOk(j.v, String(j.sig || "")))) return;
  annSet(j.v);
}
function annSet(v) {
  if (localStorage.getItem("eco-ann") !== v) localStorage.setItem("eco-ann", v);
  // PC nascosto o finestra chiusa: notifica di Windows con "Aggiorna ora" (una volta per versione)
  if (window.ecoPC?.notifyUpd && (S.hiddenPC || document.hidden) && localStorage.getItem("eco-ann-shown") !== v) {
    localStorage.setItem("eco-ann-shown", v); window.ecoPC.notifyUpd(v);
  }
}
function updHeroFail(msg) {
  const h = $("updHero"); h.classList.remove("going"); h.classList.add("fail");
  $("uhTxt").textContent = "Non è riuscito: " + (msg || "riprova"); $("uhGo").disabled = false; $("uhGo").textContent = "Riprova";
  $("uhGo").onclick = () => { const f = UPD.heroFrom; h.classList.remove("fail"); updAsk(f.p, f.v, f.kind); };
  $("uhLater").textContent = "Più tardi";
}
// aggiornamento pronto: schermata finale e poi (se non sei in chiamata) si applica da solo, senza chiudere l'app
function updReady(v, apply) {
  UPD.done = true;
  if (UPD.heroOn) {
    const h = $("updHero"); h.classList.add("done");
    $("uhTxt").textContent = "Fatto! Riparto con la nuova Eco…"; $("uhPct").textContent = "✓"; $("uhBar").style.width = "100%";
    setTimeout(apply, 1100); return;
  }
  if (!S.inCall) {
    updBox(`<div class="ic">✨</div><div class="tx"><b>Eco ${esc(v)} pronta!</b><small>La metto subito, non devi fare niente…</small></div>`);
    setTimeout(apply, 1500); return;
  }
  // in chiamata non ti butto fuori: si applica appena esci (o subito, se vuoi)
  UPD.pendingApply = apply;
  const el = updBox(`<div class="ic">✨</div><div class="tx"><b>Eco ${esc(v)} pronta!</b><small>La metto quando esci dalla chiamata.</small></div><button id="updRe">Adesso</button><button class="x" id="updNo">Dopo</button>`);
  el.querySelector("#updRe").onclick = () => { leaveCall(true); apply(); };
  el.querySelector("#updNo").onclick = updClose;
}

// mando la mia versione a chi me la chiede (a pezzi, senza intasare la chiamata)
async function updSend(p, kind) {
  if (UPD.tx && Date.now() - UPD.tx.at < 180000) return;      // una alla volta (ma se una è rimasta appesa da 3 minuti, la lascio perdere)
  UPD.tx = { to: p.id, stop: false, at: Date.now() };
  // aspetto che il canale si svuoti, ma se si chiude o resta pieno 30 s, smetto (prima potevo restare qui per sempre)
  const wait = async () => { const t0 = Date.now(); while (p.dc && p.dc.bufferedAmount > 1_000_000) { if (p.dc.readyState !== "open" || Date.now() - t0 > 30000) throw new Error("collegamento perso"); await sleepMs(60); } };
  try {
    if (kind === "web" && IS_ANDROID) {
      // il mio telefono passa il pacchetto che ha ricevuto (firmato da Gabry), un pezzo alla volta
      const size = UPD.webSize, CH = 120000, n = Math.ceil(size / CH);
      for (let i = 0; i < n && !UPD.tx.stop; i++) { const d = (await nativeScreen().webRead({ offset: i * CH, length: CH })).data; await wait(); if (!sendTo(p, { t: "updc", kind, i, n, d })) throw new Error("collegamento perso"); }
      if (!UPD.tx.stop) sendTo(p, { t: "upde", kind, sig: UPD.webSig });
    } else if (kind === "pc" || kind === "web") {
      const b = await window.ecoPC?.updPcGet?.(); if (!b) throw new Error("niente da mandare");
      const CH = 120000, n = Math.ceil(b.text.length / CH);
      for (let i = 0; i < n && !UPD.tx.stop; i++) { await wait(); if (!sendTo(p, { t: "updc", kind, i, n, d: b.text.slice(i * CH, (i + 1) * CH) })) throw new Error("collegamento perso"); }
      if (!UPD.tx.stop) sendTo(p, { t: "upde", kind, sig: b.sig });
    } else {
      const size = UPD.apkSize, RAW = 90000, n = Math.ceil(size / RAW), all = new Uint8Array(size);
      for (let i = 0; i < n && !UPD.tx.stop; i++) {
        const d = window.ecoPC ? await window.ecoPC.updApkRead(i * RAW, RAW) : (await nativeScreen().apkRead({ offset: i * RAW, length: RAW })).data;
        all.set(unb64(d), i * RAW);
        await wait(); if (!sendTo(p, { t: "updc", kind, i, n, d })) throw new Error("collegamento perso");
      }
      if (!UPD.tx.stop) { const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", all))].map(x => x.toString(16).padStart(2, "0")).join(""); sendTo(p, { t: "upde", kind, sha, stamp: UPD.apkStamp, v: UPD.offer.apk }); }
    }
    if (!UPD.tx.stop) { toast(`🎁 Ho passato Eco a ${p.name}`); log(`aggiornamento: passato a ${p.name} (${kind})`); }
  } catch (e) { log("aggiornamento (invio):", e.message); }
  UPD.tx = null;
}

/* ---------------- 🎹 PIANO (e altri strumenti) ----------------
   Suoni con la tastiera sullo schermo (anche con più dita) o con i tasti del PC.
   Come la soundboard: agli amici mando solo "nota X giù / su" e ognuno la suona da sé → qualità piena, quasi zero ritardo.
   Gli strumenti sono "disegnati" col suono (niente file da scaricare). In più puoi caricare un TUO suono
   (dal telefono o dal PC): lo suono più acuto o più grave a seconda del tasto. Agli amici lo mando una volta sola. */
const PN = { open: false, base: 48, inst: "piano", sus: false, voices: new Map(), held: new Map(), ptr: new Map(), keys: new Map(),
  samples: new Map(), mine: [], sent: new Map(), rx: new Map(), liveAt: 0, liveBy: "", ks: new Map() };
const PN_INST = [["piano", "🎹", "Pianoforte"], ["guitar", "🎸", "Chitarra"], ["flute", "🪈", "Flauto"], ["box", "🎶", "Carillon"], ["synth", "🎛️", "Synth"]];
const PN_NAMES = ["Do", "Do#", "Re", "Re#", "Mi", "Fa", "Fa#", "Sol", "Sol#", "La", "La#", "Si"];
const PN_LOW = "zsxdcvgbhnjm,l.;/", PN_HIGH = "q2w3er5t6y7ui9o0p";
const pnHz = n => 440 * Math.pow(2, (n - 69) / 12);
const pnIsBlack = n => [1, 3, 6, 8, 10].includes(((n % 12) + 12) % 12);

// --- piccolo magazzino per i tuoi suoni (sono troppo grandi per le impostazioni normali) ---
function pnDb() {
  return PN.db ||= new Promise((ok, ko) => { const r = indexedDB.open("eco-piano", 1); r.onupgradeneeded = () => r.result.createObjectStore("snd", { keyPath: "id" }); r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); });
}
async function pnDbAll() { try { const db = await pnDb(); return await new Promise(ok => { const q = db.transaction("snd").objectStore("snd").getAll(); q.onsuccess = () => ok(q.result || []); q.onerror = () => ok([]); }); } catch (e) { return []; } }
async function pnDbPut(o) { const db = await pnDb(); await new Promise((ok, ko) => { const t = db.transaction("snd", "readwrite"); t.objectStore("snd").put(o); t.oncomplete = ok; t.onerror = () => ko(t.error); }); }
async function pnDbDel(id) { const db = await pnDb(); await new Promise(ok => { const t = db.transaction("snd", "readwrite"); t.objectStore("snd").delete(id); t.oncomplete = ok; t.onerror = ok; }); }

// --- l'uscita: volume del piano + un "limitatore" così con tante note insieme non gracchia ---
async function pnOut() {
  const ctx = ensureAudioCtx(); if (!ctx) return null;
  if (PN.ctx !== ctx || !PN.master) {
    PN.ctx = ctx; PN.master = ctx.createGain(); PN.master.gain.value = +(localStorage.getItem("eco-pn-vol") ?? 0.8);
    const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -14; comp.knee.value = 12; comp.ratio.value = 6; comp.attack.value = 0.003; comp.release.value = 0.2;
    PN.master.connect(comp); PN.comp = comp; PN.outTo = null;
  }
  const dest = await callOut(ctx);
  if (PN.outTo !== dest) { try { PN.comp.disconnect(); } catch (e) {} PN.comp.connect(dest); PN.outTo = dest; }
  return PN.master;
}
// rumore bianco (per il "soffio" del flauto, il martelletto del piano e la corda della chitarra)
function pnNoise(ctx, sec) { const b = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * sec), ctx.sampleRate), d = b.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; return b; }
// chitarra: corda pizzicata (Karplus-Strong), preparata una volta per nota
function pnGuitarBuf(ctx, n) {
  const k = ctx.sampleRate + ":" + n; if (PN.ks.has(k)) return PN.ks.get(k);
  const sr = ctx.sampleRate, f = pnHz(n), N = Math.max(2, Math.round(sr / f)), len = Math.round(sr * 2.6);
  const b = ctx.createBuffer(1, len, sr), y = b.getChannelData(0);
  let last = 0; for (let i = 0; i < N; i++) { const r = Math.random() * 2 - 1; last = last * 0.5 + r * 0.5; y[i] = last * 0.9; }   // pizzico un po' morbido
  const damp = 0.996 - Math.max(0, n - 60) * 0.0004;
  for (let i = N; i < len; i++) y[i] = (y[i - N] + y[i - N + 1 < i ? i - N + 1 : i - N]) * 0.5 * damp;
  PN.ks.set(k, b); if (PN.ks.size > 80) PN.ks.delete(PN.ks.keys().next().value);
  return b;
}
// suona una nota: restituisce { stop } per quando lasci il tasto
function pnVoice(inst, n, out, smp) {
  const ctx = PN.ctx, t = ctx.currentTime, f = pnHz(n), v = 0.55;
  const g = ctx.createGain(); g.gain.value = 0; g.connect(out);
  const nodes = [];
  const osc = (type, fr, gain, det = 0) => { const o = ctx.createOscillator(); o.type = type; o.frequency.value = fr; o.detune.value = det; const og = ctx.createGain(); og.gain.value = gain; o.connect(og); nodes.push(o); return og; };
  let rel = 0.12, end = 0;
  if (inst === "piano") {
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.setValueAtTime(Math.min(9000, f * 10), t); lp.frequency.exponentialRampToValueAtTime(Math.max(400, f * 2.2), t + 1.2); lp.connect(g);
    osc("triangle", f, 0.7).connect(lp); osc("sine", f * 2, 0.28, 3).connect(lp); osc("sine", f * 3, 0.09, -4).connect(lp); osc("sine", f, 0.35, 6).connect(lp);
    const hb = ctx.createBufferSource(); hb.buffer = PN.noise ||= pnNoise(ctx, 0.05); const hf = ctx.createBiquadFilter(); hf.type = "bandpass"; hf.frequency.value = Math.min(6000, f * 4); const hg = ctx.createGain(); hg.gain.value = 0.12; hb.connect(hf); hf.connect(hg); hg.connect(g); nodes.push(hb);
    const dur = Math.max(0.9, Math.min(4.5, 4.2 - (n - 48) * 0.05));
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v, t + 0.005); g.gain.exponentialRampToValueAtTime(v * 0.35, t + 0.25); g.gain.exponentialRampToValueAtTime(0.0005, t + dur); end = t + dur; rel = 0.18;
  } else if (inst === "guitar") {
    const s = ctx.createBufferSource(); s.buffer = pnGuitarBuf(ctx, n); const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 3800; s.connect(lp); lp.connect(g); nodes.push(s);
    g.gain.setValueAtTime(v * 1.3, t); end = t + 2.6; rel = 0.35;
  } else if (inst === "flute") {
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = Math.min(7000, f * 5); lp.connect(g);
    const a = osc("sine", f, 0.85), b2 = osc("triangle", f * 2, 0.08); a.connect(lp); b2.connect(lp);
    const lfo = ctx.createOscillator(), lg = ctx.createGain(); lfo.frequency.value = 5.2; lg.gain.setValueAtTime(0, t); lg.gain.linearRampToValueAtTime(f * 0.007, t + 0.35); lfo.connect(lg); nodes.push(lfo);
    nodes.filter(o => o.frequency && o !== lfo).forEach(o => lg.connect(o.frequency));
    const br = ctx.createBufferSource(); br.buffer = PN.noise2 ||= pnNoise(ctx, 2); br.loop = true; const bf = ctx.createBiquadFilter(); bf.type = "bandpass"; bf.frequency.value = Math.min(8000, f * 2); bf.Q.value = 0.8; const bg = ctx.createGain(); bg.gain.setValueAtTime(0.09, t); bg.gain.exponentialRampToValueAtTime(0.02, t + 0.3); br.connect(bf); bf.connect(bg); bg.connect(g); nodes.push(br);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v * 0.8, t + 0.07); rel = 0.14;
  } else if (inst === "box") {
    osc("sine", f * 2, 0.75).connect(g); const h = osc("sine", f * 2 * 4.2, 0.18); const hg = ctx.createGain(); hg.gain.setValueAtTime(1, t); hg.gain.exponentialRampToValueAtTime(0.001, t + 0.35); h.connect(hg); hg.connect(g);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v * 0.8, t + 0.003); g.gain.exponentialRampToValueAtTime(0.0005, t + 2); end = t + 2; rel = 0.5;
  } else if (inst === "synth") {
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 5; lp.frequency.setValueAtTime(Math.min(8000, f * 8), t); lp.frequency.exponentialRampToValueAtTime(Math.min(3000, f * 3), t + 0.4); lp.connect(g);
    osc("sawtooth", f, 0.35, -8).connect(lp); osc("sawtooth", f, 0.35, 8).connect(lp); osc("square", f / 2, 0.15).connect(lp);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v * 0.6, t + 0.012); g.gain.linearRampToValueAtTime(v * 0.42, t + 0.25); rel = 0.2;
  } else if (inst === "custom" && smp) {
    const s = ctx.createBufferSource(); s.buffer = smp; s.playbackRate.value = Math.pow(2, (n - 60) / 12); s.connect(g); nodes.push(s);
    g.gain.setValueAtTime(v * 1.2, t); end = t + smp.duration / s.playbackRate.value; rel = 0.12;
  } else return null;
  nodes.forEach(o => o.start(t));
  const kill = at => { nodes.forEach(o => { try { o.stop(at); } catch (e) {} }); setTimeout(() => { try { g.disconnect(); } catch (e) {} }, Math.max(0, (at - ctx.currentTime) * 1000) + 100); };
  if (end) kill(end + 0.05);
  return { stop() { const now = ctx.currentTime; if (end && now >= end) return; g.gain.cancelScheduledValues(now); g.gain.setValueAtTime(Math.max(0.0001, g.gain.value), now); g.gain.setTargetAtTime(0, now, rel / 3); kill(now + rel * 2); } };
}
async function pnStart(who, n, inst, smp) {
  if (n < 12 || n > 108) return;
  const out = await pnOut(); if (!out) return;
  const k = who + ":" + n; PN.voices.get(k)?.stop();
  if (PN.voices.size > 32) { const first = PN.voices.keys().next().value; PN.voices.get(first)?.stop(); PN.voices.delete(first); }   // non più di 32 note insieme
  const vc = pnVoice(inst, n, out, smp); if (vc) PN.voices.set(k, vc);
}
function pnStop(who, n) { const k = who + ":" + n, vc = PN.voices.get(k); if (vc) { vc.stop(); PN.voices.delete(k); } }

// --- le MIE note ---
function pnCurSample() { return PN.inst.startsWith("c:") ? PN.samples.get(PN.inst.slice(2))?.buf : null; }
function pnInstKind() { return PN.inst.startsWith("c:") ? "custom" : PN.inst; }
function pnDown(n) {
  if (PN.held.has(n)) return;
  PN.held.set(n, true); PN.susHeld?.delete(n);
  const kind = pnInstKind(), c = kind === "custom" ? PN.inst.slice(2) : "";
  pnStart(S.myId, n, kind, pnCurSample());
  pnKeyPaint(n, true, "me"); pnBubble(n, "me");
  if (c) pnShareSample(c);
  for (const p of S.peers.values()) if (p.inCall && anyOpen(p)) sendTo(p, { t: "pn", k: 1, n, i: kind, c });
}
function pnUp(n) {
  if (!PN.held.has(n)) return;
  PN.held.delete(n); pnKeyPaint(n, false, "me");
  if (PN.sus) { (PN.susHeld ||= new Set()).add(n); return; }                         // pedale giù: la nota continua
  pnStop(S.myId, n);
  for (const p of S.peers.values()) if (p.inCall && anyOpen(p)) sendTo(p, { t: "pn", k: 0, n });
}
function pnPedal(on) {
  PN.sus = on; $("pnSus")?.classList.toggle("on", on);
  if (!on && PN.susHeld?.size) { for (const n of PN.susHeld) { if (PN.held.has(n)) continue; pnStop(S.myId, n); for (const p of S.peers.values()) if (p.inCall && anyOpen(p)) sendTo(p, { t: "pn", k: 0, n }); } PN.susHeld.clear(); }
}
function pnAllUp() { for (const n of [...PN.held.keys()]) pnUp(n); pnPedal(false); PN.ptr.clear(); for (const [, n] of PN.keys) pnUp(n); PN.keys.clear(); }

// --- note degli AMICI ---
function pnRemote(info, m) {
  if (!S.inCall || !info.inCall || kidInCall?.()) return;
  const n = Math.round(+m.n); if (!(n >= 12 && n <= 108)) return;
  if (m.k) {
    const kind = PN_INST.some(x => x[0] === m.i) ? m.i : m.i === "custom" ? "custom" : null; if (!kind) return;
    const smp = kind === "custom" ? PN.samples.get(String(m.c || ""))?.buf : null;
    if (kind === "custom" && !smp) return;                                              // il suono non mi è ancora arrivato
    pnStart(info.id, n, kind, smp);
    pnKeyPaint(n, true, info.id, info.name); pnBubble(n, info.id, info.name);
    PN.liveAt = Date.now(); PN.liveBy = info.name;
    if (!PN.open && !PN.toasted?.has(info.id)) { (PN.toasted ||= new Set()).add(info.id); toast(`🎹 ${info.name} sta suonando ${kind === "custom" ? "un suono suo" : PN_INST.find(x => x[0] === kind)[2].toLowerCase()}! Apri Giochi → Piano per suonare insieme`); }
    clearTimeout(PN.rt?.[info.id + n]); (PN.rt ||= {})[info.id + n] = setTimeout(() => { pnStop(info.id, n); pnKeyPaint(n, false, info.id); }, 12000);   // se si perde il "su"
    pnWho();
  } else { pnStop(info.id, n); pnKeyPaint(n, false, info.id); clearTimeout(PN.rt?.[info.id + n]); }
}

// --- i TUOI suoni: li carichi da un file, li tengo sul dispositivo e li mando agli amici quando li usi ---
async function pnLoadMine() {
  const all = await pnDbAll(); PN.mine = all.map(o => ({ id: o.id, nm: o.nm }));
  for (const o of all) if (!PN.samples.has(o.id)) PN.samples.set(o.id, { nm: o.nm, sr: o.sr, pcm: o.pcm, buf: pnPcmBuf(o.pcm, o.sr) });
}
function pnPcmBuf(pcm, sr) {
  const ctx = ensureAudioCtx(); if (!ctx) return null;
  const i16 = pcm instanceof Int16Array ? pcm : new Int16Array(pcm), b = ctx.createBuffer(1, i16.length, sr), d = b.getChannelData(0);
  for (let i = 0; i < i16.length; i++) d[i] = i16[i] / 32768;
  return b;
}
async function pnImport(file) {
  if (!file) return;
  if (file.size > 25e6) { toast("File troppo grande (massimo 25 MB)"); return; }
  if (PN.mine.length >= 8) { toast("Hai già 8 suoni tuoi: togline uno (✕) per aggiungerne un altro"); return; }
  const ctx = ensureAudioCtx(); if (!ctx) return;
  toast("🎵 Preparo il tuo suono…");
  try {
    const src = await ctx.decodeAudioData(await file.arrayBuffer());
    // tutto in un canale solo, tolgo il silenzio all'inizio, tengo al massimo 4 secondi, 22 kHz (basta e avanza)
    const SR = 22050, ch = src.numberOfChannels, L = src.length, mono = new Float32Array(L);
    for (let c = 0; c < ch; c++) { const d = src.getChannelData(c); for (let i = 0; i < L; i++) mono[i] += d[i] / ch; }
    let s0 = 0; while (s0 < L && Math.abs(mono[s0]) < 0.02) s0++;
    if (s0 >= L) { toast("Questo file sembra muto 🤔"); return; }
    const len = Math.min(L - s0, Math.round(src.sampleRate * 4));
    const off = new OfflineAudioContext(1, Math.max(1, Math.round(len * SR / src.sampleRate)), SR);
    const ib = off.createBuffer(1, len, src.sampleRate); ib.getChannelData(0).set(mono.subarray(s0, s0 + len));
    const bs = off.createBufferSource(); bs.buffer = ib; bs.connect(off.destination); bs.start();
    const rb = (await off.startRendering()).getChannelData(0);
    let peak = 0; for (const x of rb) peak = Math.max(peak, Math.abs(x));
    const gain = peak > 0 ? 0.9 / peak : 1, pcm = new Int16Array(rb.length);
    for (let i = 0; i < rb.length; i++) { pcm[i] = Math.max(-32767, Math.min(32767, Math.round(rb[i] * gain * 32767))); }
    const fadeN = Math.min(400, pcm.length); for (let i = 0; i < fadeN; i++) pcm[pcm.length - 1 - i] = Math.round(pcm[pcm.length - 1 - i] * i / fadeN);   // niente "clic" alla fine
    const id = Math.random().toString(36).slice(2, 10), nm = String(file.name || "Suono").replace(/\.[^.]+$/, "").slice(0, 18) || "Suono";
    await pnDbPut({ id, nm, sr: SR, pcm });
    await pnLoadMine(); PN.inst = "c:" + id; pnPaintIns();
    toast(`✅ "${nm}" pronto: il Do centrale (Do4) è il suono originale, a destra più acuto, a sinistra più grave`);
  } catch (e) { log("piano: suono non caricato:", e.message); toast("Non riesco a leggere questo file audio 😕"); }
}
async function pnDelMine(id) {
  await pnDbDel(id); PN.samples.delete(id); if (PN.inst === "c:" + id) PN.inst = "piano";
  await pnLoadMine(); pnPaintIns();
}
// mando il mio suono a chi non ce l'ha ancora (a pezzi, una volta sola per amico)
function pnShareSample(id) {
  const s = PN.samples.get(id); if (!s?.pcm) return;
  for (const p of S.peers.values()) {
    if (!p.inCall || !anyOpen(p)) continue;
    const got = PN.sent.get(p.id) || new Set(); if (got.has(id)) continue; got.add(id); PN.sent.set(p.id, got);
    const u8 = new Uint8Array((s.pcm instanceof Int16Array ? s.pcm : new Int16Array(s.pcm)).buffer.slice(0)), d = b64(u8), CH = 100000, n = Math.ceil(d.length / CH);
    for (let i = 0; i < n; i++) sendTo(p, { t: "pns", id, nm: s.nm, sr: s.sr, i, n, d: d.slice(i * CH, (i + 1) * CH) });
  }
}
function pnSampleRx(info, m) {
  const id = String(m.id || ""), n = +m.n, i = +m.i, sr = +m.sr;
  if (!/^[a-z0-9]{4,12}$/.test(id) || !(n >= 1 && n <= 8) || !(i >= 0 && i < n) || !(sr >= 8000 && sr <= 48000)) return;
  const k = info.id + ":" + id, r = PN.rx.get(k) || { parts: [], got: 0 }; PN.rx.set(k, r);
  if (r.parts[i] == null) { r.parts[i] = String(m.d || ""); r.got++; }
  if (r.got < n) return;
  PN.rx.delete(k);
  try {
    const u8 = unb64(r.parts.join("")); if (u8.length > 4.5 * 48000 * 2) return;
    const pcm = new Int16Array(u8.buffer, u8.byteOffset, u8.byteLength >> 1);
    PN.samples.set(id, { nm: String(m.nm || "Suono").slice(0, 18), sr, buf: pnPcmBuf(pcm, sr), from: info.id });
    const theirs = [...PN.samples.entries()].filter(([, v]) => v.from); if (theirs.length > 12) PN.samples.delete(theirs[0][0]);
  } catch (e) { log("piano: suono di un amico non valido"); }
}

// --- la schermata ---
function pnOpen() {
  if (!S.inCall) return;
  gamePanelFor("pn");
  PN.open = true; const g = $("gamePanel"); g.classList.add("open"); $("call").classList.add("game-on", "pn-on");
  g.innerHTML = `<div class="pn">
    <div class="pn-top"><span class="pn-t">🎹 <b>Piano</b><small id="pnWho">suonate insieme: gli amici sentono quello che suoni</small></span>
      <label class="pn-vol" title="Volume del piano (quello che senti tu)">🔊<input type="range" id="pnVol" min="0" max="100" value="${Math.round(+(localStorage.getItem("eco-pn-vol") ?? 0.8) * 100)}"></label>
      <button class="cin-x" id="pnX" title="Chiudi">✕</button></div>
    <div class="pn-ins" id="pnIns"></div>
    <div class="pn-ctl"><button class="pn-b" id="pnDown" title="Ottava più grave">◀</button><span class="pn-oct" id="pnOct"></span><button class="pn-b" id="pnUp" title="Ottava più acuta">▶</button>
      <button class="pn-b pn-sus" id="pnSus" title="Pedale: le note continuano anche quando lasci il tasto (sul PC: barra spaziatrice)">🦶 Pedale</button>
      ${IS_MOBILE ? "" : `<span class="pn-hint">Tastiera del PC: <b>Z S X D C…</b> e <b>Q 2 W 3 E…</b></span>`}</div>
    <div class="pn-lane" id="pnLane"></div>
    <div class="pn-kb" id="pnKb"></div>
    <input type="file" id="pnFile" accept="audio/*" hidden></div>`;
  $("pnX").onclick = () => cinFx(pnClose);
  $("pnVol").oninput = () => { const v = $("pnVol").value / 100; localStorage.setItem("eco-pn-vol", v); if (PN.master) PN.master.gain.value = v; };
  $("pnDown").onclick = () => { PN.base = Math.max(24, PN.base - 12); pnAllUp(); pnPaintKb(); };
  $("pnUp").onclick = () => { PN.base = Math.min(84, PN.base + 12); pnAllUp(); pnPaintKb(); };
  $("pnSus").onclick = () => pnPedal(!PN.sus);
  $("pnFile").onchange = () => { pnImport($("pnFile").files[0]); $("pnFile").value = ""; };
  pnKbEvents($("pnKb"));
  pnLoadMine().then(pnPaintIns); pnPaintIns(); pnPaintKb(); pnWho();
  pnOut();                                                         // preparo l'audio subito (così la prima nota non ritarda)
}
function pnClose() { pnAllUp(); PN.open = false; $("gamePanel").classList.remove("open"); $("call").classList.remove("game-on", "pn-on"); }
function pnWho() {
  const el = $("pnWho"); if (!el) return;
  el.textContent = PN.liveAt && Date.now() - PN.liveAt < 8000 ? `🎵 ${PN.liveBy} sta suonando` : "suonate insieme: gli amici sentono quello che suoni";
}
setInterval(() => { if (PN.open) pnWho(); }, 2000);
function pnPaintIns() {
  const el = $("pnIns"); if (!el) return;
  const chip = (id, e, nm, del) => `<button class="pn-i${PN.inst === id ? " on" : ""}" data-i="${esc(id)}"><span>${e}</span>${esc(nm)}${del ? `<i class="pn-del" data-del="${esc(id.slice(2))}" title="Togli">✕</i>` : ""}</button>`;
  el.innerHTML = PN_INST.map(x => chip(x[0], x[1], x[2])).join("") + PN.mine.map(m => chip("c:" + m.id, "🎵", m.nm, true)).join("")
    + `<button class="pn-i pn-add" id="pnAdd" title="Carica un suono dal telefono o dal PC">➕ Il tuo suono</button>`;
  el.onclick = e => {
    const d = e.target.closest("[data-del]"); if (d) { e.stopPropagation(); if (confirm("Togliere questo suono?")) pnDelMine(d.dataset.del); return; }
    if (e.target.closest("#pnAdd")) { $("pnFile").click(); return; }
    const b = e.target.closest("[data-i]"); if (!b) return;
    pnAllUp(); PN.inst = b.dataset.i; pnPaintIns();
    if (PN.inst.startsWith("c:")) pnShareSample(PN.inst.slice(2));
  };
}
// quanti tasti bianchi ci stanno: almeno 8, al massimo 3 ottave
function pnPaintKb() {
  const kb = $("pnKb"); if (!kb) return;
  const whites = Math.max(8, Math.min(22, Math.floor((kb.clientWidth || 600) / (IS_MOBILE ? 40 : 46))));
  const notes = []; let n = PN.base; while (notes.filter(x => !pnIsBlack(x)).length < whites) { notes.push(n); n++; }
  if (pnIsBlack(notes[notes.length - 1])) notes.pop();
  const W = 100 / whites, lab = n => PN_NAMES[n % 12] + (n % 12 === 0 ? Math.floor(n / 12) - 1 : "");   // sui tasti: il numero solo sui Do
  const keyOf = n => { const r = n - PN.base; if (r >= 0 && r < 12) return PN_LOW[r].toUpperCase(); if (r >= 12 && r - 12 < PN_HIGH.length) return PN_HIGH[r - 12].toUpperCase(); return ""; };   // il tasto del PC scritto sul tasto
  let wi = 0, html = "";
  for (const x of notes) {
    if (!pnIsBlack(x)) { html += `<div class="pn-k w" data-n="${x}" style="left:${wi * W}%;width:${W}%"><span>${IS_MOBILE ? "" : `<em>${keyOf(x)}</em>`}${lab(x)}</span></div>`; wi++; }
    else html += `<div class="pn-k b" data-n="${x}" style="left:${wi * W - W * 0.3}%;width:${W * 0.6}%">${IS_MOBILE ? "" : `<em>${keyOf(x)}</em>`}</div>`;
  }
  kb.innerHTML = html;
  $("pnOct").textContent = `${lab(PN.base)} – ${lab(notes[notes.length - 1]).replace(/\d+$/, "")}${Math.floor(notes[notes.length - 1] / 12) - 1}`;
  for (const n of PN.held.keys()) pnKeyPaint(n, true, "me");
}
function pnKeyPaint(n, on, who, name) {
  const k = document.querySelector(`#pnKb .pn-k[data-n="${n}"]`); if (!k) return;
  const set = k._who ||= new Set(); on ? set.add(who) : set.delete(who);
  k.classList.toggle("down", set.has("me")); k.classList.toggle("other", [...set].some(w => w !== "me"));
  if (on && who === "me") k.style.setProperty("--mc", pnColor("me"));
  if (on && who !== "me") { k.style.setProperty("--pc", pnColor(who)); k.title = name || ""; }
}
// il colore di chi suona = il colore del cerchio del suo "aspetto" (quello che ha scelto nel profilo)
const pnColor = id => {
  if (id === "me") return S.look?.c1 || "var(--accent)";
  const p = S.peers.get(id); if (p?.look?.c1) return p.look.c1;
  let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return `hsl(${h % 360} 85% 60%)`;
};
const pnLab = n => PN_NAMES[((n % 12) + 12) % 12] + (Math.floor(n / 12) - 1);
// 🫧 la nota che sale sopra la tastiera: si vede chi l'ha suonata e che nota è
function pnBubble(n, who, name) {
  const lane = $("pnLane"), kb = $("pnKb"); if (!lane || !kb) return;
  const k = kb.querySelector(`.pn-k[data-n="${n}"]`), W = kb.clientWidth;
  let x, edge = "";
  if (k) x = k.offsetLeft + k.offsetWidth / 2;
  else { const first = +kb.querySelector(".pn-k")?.dataset.n; edge = n < first ? "◀ " : ""; x = n < first ? 34 : W - 34; if (!edge) edge = "▶"; }
  const b = document.createElement("div"); b.className = "pn-bub" + (who === "me" ? " me" : "") + (edge === "◀ " ? " edge-l" : edge === "▶" ? " edge-r" : "");
  if (!edge) b.style.left = Math.max(30, Math.min(W - 30, x)) + "px";             // fuori dai tasti che vedi: attaccata al bordo
  b.style.setProperty("--c", pnColor(who));
  const txt = (who === "me" ? "" : `${name} · `) + pnLab(n);
  b.textContent = edge === "▶" ? txt + " ▶" : edge + txt;
  lane.appendChild(b); setTimeout(() => b.remove(), 1500);
  while (lane.childElementCount > 24) lane.firstChild.remove();
}
// tocchi e mouse: più dita insieme, e se scivoli sui tasti suoni quelli che attraversi
function pnKbEvents(kb) {
  const noteAt = (x, y) => { const el = document.elementFromPoint(x, y)?.closest?.(".pn-k"); return el && kb.contains(el) ? +el.dataset.n : null; };
  kb.addEventListener("pointerdown", e => { e.preventDefault(); ensureAudioCtx(); try { kb.setPointerCapture(e.pointerId); } catch (x) {} const n = noteAt(e.clientX, e.clientY); PN.ptr.set(e.pointerId, n); if (n != null) pnDown(n); });
  kb.addEventListener("pointermove", e => {
    if (!PN.ptr.has(e.pointerId)) return; const n = noteAt(e.clientX, e.clientY), old = PN.ptr.get(e.pointerId);
    if (n === old) return; PN.ptr.set(e.pointerId, n);
    if (old != null && ![...PN.ptr.values()].includes(old)) pnUp(old); if (n != null) pnDown(n);
  });
  const end = e => { if (!PN.ptr.has(e.pointerId)) return; const old = PN.ptr.get(e.pointerId); PN.ptr.delete(e.pointerId); if (old != null && ![...PN.ptr.values()].includes(old)) pnUp(old); };
  kb.addEventListener("pointerup", end); kb.addEventListener("pointercancel", end); kb.addEventListener("lostpointercapture", end);
  kb.addEventListener("contextmenu", e => e.preventDefault());
}
// tastiera del PC
document.addEventListener("keydown", e => {
  if (!PN.open || e.ctrlKey || e.metaKey || e.altKey || /input|textarea|select/i.test(e.target?.tagName || "")) return;
  const k = e.key.toLowerCase();
  if (k === " ") { e.preventDefault(); if (!e.repeat) pnPedal(true); return; }
  let n = null; const a = PN_LOW.indexOf(k), b = PN_HIGH.indexOf(k);
  if (a >= 0) n = PN.base + a; else if (b >= 0) n = PN.base + 12 + b;
  if (n == null) return; e.preventDefault(); if (e.repeat) return;
  PN.keys.set(k, n); pnDown(n);
});
document.addEventListener("keyup", e => {
  const k = e.key.toLowerCase();
  if (k === " " && PN.open) { pnPedal(false); return; }
  const n = PN.keys.get(k); if (n == null) return; PN.keys.delete(k); pnUp(n);
});
window.addEventListener("blur", () => { if (PN.open) pnAllUp(); });
addEventListener("resize", () => { if (PN.open) pnPaintKb(); });

/* ================= 🎉 REAZIONI VOLANTI =================
   Nel menu ⌃: tocchi un'emoji e compare in grande sullo schermo di tutti, col tuo nome sotto.
   🖼️ "Stickers": le tue foto salvate, da far volare come emoji. */
// 🎨 emoji "3D lucide" disegnate da me (stile tutto uguale): faccia con gradiente caldo, riflesso in alto, ombra morbida sotto
const RX_SVG = (() => {
  const D = `<defs>
<radialGradient id="f" cx="36%" cy="28%" r="78%"><stop offset="0" stop-color="#fff6b8"/><stop offset=".32" stop-color="#ffd84a"/><stop offset=".78" stop-color="#ffa81c"/><stop offset="1" stop-color="#e8780a"/></radialGradient>
<radialGradient id="fb" cx="36%" cy="28%" r="78%"><stop offset="0" stop-color="#f2fbff"/><stop offset=".3" stop-color="#a9e2ff"/><stop offset=".78" stop-color="#4fb0f5"/><stop offset="1" stop-color="#2a7fd6"/></radialGradient>
<radialGradient id="rim" cx="50%" cy="45%" r="55%"><stop offset=".72" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#7a2e00" stop-opacity=".28"/></radialGradient>
<radialGradient id="hl" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
<radialGradient id="sh" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#000" stop-opacity=".38"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>
<linearGradient id="dk" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6e3612"/><stop offset="1" stop-color="#3a1705"/></linearGradient>
<linearGradient id="mo" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5a1e08"/><stop offset="1" stop-color="#2e0c02"/></linearGradient>
<radialGradient id="tg" cx="50%" cy="35%" r="65%"><stop offset="0" stop-color="#ff9aa6"/><stop offset="1" stop-color="#e0344c"/></radialGradient>
<radialGradient id="gold" cx="35%" cy="25%" r="80%"><stop offset="0" stop-color="#fffbe0"/><stop offset=".35" stop-color="#ffe066"/><stop offset=".8" stop-color="#f0a818"/><stop offset="1" stop-color="#c47a00"/></radialGradient>
<radialGradient id="tear" cx="35%" cy="30%" r="75%"><stop offset="0" stop-color="#ffffff"/><stop offset=".35" stop-color="#9fe0ff"/><stop offset="1" stop-color="#2f8de0"/></radialGradient>
</defs>`;
  const shadow = `<ellipse cx="50" cy="95" rx="28" ry="3.6" fill="url(#sh)"/>`;
  const face = (g = "f") => `${shadow}<circle cx="50" cy="54" r="38" fill="url(#${g})"/><circle cx="50" cy="54" r="38" fill="url(#rim)"/>`;
  const shine = `<ellipse cx="37" cy="29" rx="17" ry="9" fill="url(#hl)" transform="rotate(-24 37 29)"/>`;
  const eye = (x, y = 47) => `<ellipse cx="${x}" cy="${y}" rx="4.6" ry="6.6" fill="url(#dk)"/><ellipse cx="${x - 1.4}" cy="${y - 2.6}" rx="1.5" ry="2" fill="#fff" opacity=".9"/>`;
  const grin = (y = 60, d = 26) => `<path d="M${50 - 23} ${y} Q50 ${y + d} ${50 + 23} ${y} Q50 ${y + 6} ${50 - 23} ${y}Z" fill="url(#mo)"/>
    <path d="M${50 - 21} ${y + 1} Q50 ${y + 7} ${50 + 21} ${y + 1} L${50 + 19} ${y + 5} Q50 ${y + 11} ${50 - 19} ${y + 5}Z" fill="#fff"/>
    <ellipse cx="50" cy="${y + d * 0.62}" rx="10" ry="${d * 0.2}" fill="url(#tg)"/>`;
  const happyEyes = `<path d="M29 47 Q36 38 43 47" fill="none" stroke="url(#dk)" stroke-width="5" stroke-linecap="round"/><path d="M57 47 Q64 38 71 47" fill="none" stroke="url(#dk)" stroke-width="5" stroke-linecap="round"/>`;
  const star = (cx, cy, r) => { let p = ""; for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? r * 0.48 : r; p += (i ? "L" : "M") + (cx + rr * Math.cos(a)).toFixed(1) + " " + (cy + rr * Math.sin(a)).toFixed(1); } return p + "Z"; };
  const drop = (x, y, s = 1, rot = 0) => `<path transform="translate(${x} ${y}) rotate(${rot}) scale(${s})" d="M0 -9 C4 -3 7 1 7 4.5 A7 7 0 0 1 -7 4.5 C-7 1 -4 -3 0 -9Z" fill="url(#tear)"/>`;
  const svg = body => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${D}${body}</svg>`;
  const E = {
    party: svg(`${face()}${shine}${happyEyes}${grin(58, 24)}
      <path d="M53 21 L86 2 L82 38Z" fill="#7c5cff"/><path d="M53 21 L86 2 L82 38Z" fill="url(#hl)" opacity=".25"/>
      <clipPath id="hat"><path d="M53 21 L86 2 L82 38Z"/></clipPath><g clip-path="url(#hat)"><path d="M58 10 L74 40 M67 5 L80 40 M76 0 L86 40" stroke="#ffd84a" stroke-width="3.4"/></g>
      <circle cx="86" cy="3" r="5" fill="url(#gold)"/>
      <rect x="8" y="16" width="6" height="3.4" rx="1" fill="#ff4f7b" transform="rotate(-30 11 18)"/><rect x="20" y="6" width="5" height="3.2" rx="1" fill="#3ec5ff" transform="rotate(25 22 8)"/>
      <rect x="90" y="48" width="6" height="3.2" rx="1" fill="#4ade80" transform="rotate(40 93 50)"/><circle cx="12" cy="36" r="2.4" fill="#ffd84a"/><circle cx="94" cy="64" r="2.2" fill="#ff4f7b"/>`),
    lol: svg(`${face()}${shine}<path d="M28 41 L38 46 L28 51" fill="none" stroke="url(#dk)" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M72 41 L62 46 L72 51" fill="none" stroke="url(#dk)" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>${grin(57, 30)}
      ${drop(15, 52, 1.15, -35)}${drop(85, 52, 1.15, 35)}`),
    sad: svg(`${face()}${shine}<path d="M28 37 Q35 31 42 35" fill="none" stroke="url(#dk)" stroke-width="3.6" stroke-linecap="round"/><path d="M72 37 Q65 31 58 35" fill="none" stroke="url(#dk)" stroke-width="3.6" stroke-linecap="round"/>
      ${eye(36, 48)}${eye(64, 48)}<path d="M37 76 Q50 64 63 76" fill="none" stroke="url(#mo)" stroke-width="5" stroke-linecap="round"/>${drop(31, 63, 1.3)}`),
    poo: svg(`${shadow}<defs>
      <radialGradient id="p" cx="34%" cy="22%" r="90%"><stop offset="0" stop-color="#e0a878"/><stop offset=".4" stop-color="#a3622f"/><stop offset=".85" stop-color="#6b3815"/><stop offset="1" stop-color="#4e260c"/></radialGradient>
      <linearGradient id="pd" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5a2c0e"/><stop offset="1" stop-color="#3a1a06"/></linearGradient></defs>
      <ellipse cx="50" cy="81.5" rx="43" ry="14.5" fill="url(#pd)"/><ellipse cx="50" cy="79" rx="42" ry="14" fill="url(#p)"/>
      <ellipse cx="50" cy="63.5" rx="34" ry="13" fill="url(#pd)"/><ellipse cx="50" cy="61" rx="33" ry="12.5" fill="url(#p)"/>
      <ellipse cx="50" cy="46.5" rx="24" ry="11" fill="url(#pd)"/><ellipse cx="50" cy="44" rx="23" ry="10.5" fill="url(#p)"/>
      <path d="M40 38 C40 26 50 18 64 15 C60 21 60 26 63 30 C66 35 62 40 56 40Z" fill="url(#p)"/>
      <ellipse cx="38" cy="39" rx="9" ry="3.2" fill="url(#hl)" opacity=".75" transform="rotate(-8 38 39)"/><ellipse cx="30" cy="56" rx="11" ry="3.6" fill="url(#hl)" opacity=".6" transform="rotate(-6 30 56)"/>
      <ellipse cx="24" cy="74" rx="10" ry="3.4" fill="url(#hl)" opacity=".5"/><ellipse cx="55" cy="22" rx="3" ry="2" fill="#fff" opacity=".6"/>
      <ellipse cx="39" cy="57" rx="8.5" ry="10" fill="#fff"/><ellipse cx="61" cy="57" rx="8.5" ry="10" fill="#fff"/>
      <ellipse cx="40.5" cy="59" rx="4.2" ry="5.2" fill="#1a0b02"/><ellipse cx="59.5" cy="59" rx="4.2" ry="5.2" fill="#1a0b02"/>
      <circle cx="39" cy="57" r="1.5" fill="#fff"/><circle cx="58" cy="57" r="1.5" fill="#fff"/>
      <path d="M31 73 Q50 74 69 73 Q66 92 50 92 Q34 92 31 73Z" fill="#2a0c02"/>
      <path d="M32.5 73.6 Q50 74.6 67.5 73.6 L66.6 78 Q50 79.6 33.4 78Z" fill="#fff"/>
      <ellipse cx="50" cy="87.5" rx="9" ry="3.6" fill="url(#tg)"/>`),
    love: svg(`${shadow}<defs><radialGradient id="h" cx="34%" cy="28%" r="80%"><stop offset="0" stop-color="#ffc2cb"/><stop offset=".35" stop-color="#ff4a64"/><stop offset=".85" stop-color="#d4002e"/><stop offset="1" stop-color="#a00020"/></radialGradient></defs>
      <path d="M50 90 C18 68 6 52 12 34 C18 16 42 14 50 32 C58 14 82 16 88 34 C94 52 82 68 50 90Z" fill="url(#h)"/>
      <ellipse cx="30" cy="31" rx="11" ry="6.5" fill="url(#hl)" transform="rotate(-35 30 31)"/><circle cx="72" cy="30" r="3" fill="#fff" opacity=".6"/>`),
    fire: svg(`${shadow}<defs><linearGradient id="fo" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#ffb21c"/><stop offset=".5" stop-color="#ff6a1a"/><stop offset="1" stop-color="#e5242b"/></linearGradient>
      <linearGradient id="fi" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#fffbe0"/><stop offset=".6" stop-color="#ffe066"/><stop offset="1" stop-color="#ffb21c"/></linearGradient></defs>
      <path d="M50 93 C25 93 14 75 20 56 C24 44 35 40 33 22 C46 29 52 40 50 52 C57 45 59 35 56 24 C72 35 84 53 80 71 C77 85 66 93 50 93Z" fill="url(#fo)"/>
      <path d="M50 92 C38 92 32 83 35 73 C37 66 43 63 44 55 C50 60 52 66 51 71 C55 68 57 63 57 59 C64 66 67 74 64 82 C62 88 57 92 50 92Z" fill="url(#fi)"/>
      <ellipse cx="33" cy="58" rx="5" ry="10" fill="url(#hl)" opacity=".55" transform="rotate(20 33 58)"/>`),
    stars: svg(`${face()}${shine}${grin(60, 26)}
      <path d="${star(34, 44, 15)}" fill="url(#gold)" stroke="#c47a00" stroke-width="1.2" stroke-linejoin="round" transform="rotate(-10 34 44)"/>
      <path d="${star(66, 44, 15)}" fill="url(#gold)" stroke="#c47a00" stroke-width="1.2" stroke-linejoin="round" transform="rotate(10 66 44)"/>
      <ellipse cx="29" cy="38" rx="4" ry="2.4" fill="#fff" opacity=".8"/><ellipse cx="61" cy="38" rx="4" ry="2.4" fill="#fff" opacity=".8"/>`),
    cold: svg(`${face("fb")}${shine}${eye(36, 45)}${eye(64, 45)}
      <rect x="29" y="58" width="42" height="15" rx="5" fill="#fff" stroke="#3a4a5a" stroke-width="2"/><path d="M29 65.5 H71 M36 58 V73 M43 58 V73 M50 58 V73 M57 58 V73 M64 58 V73" stroke="#9aa9b8" stroke-width="1.2"/>
      <path d="M30 80 L33 92 L36 81 L40 88 L43 83 L50 95 L55 84 L59 90 L63 82 L67 91 L70 79 Q50 86 30 80Z" fill="url(#tear)"/>`),
    wow: svg(`${face()}${shine}<path d="M27 33 Q35 26 43 31" fill="none" stroke="url(#dk)" stroke-width="3.6" stroke-linecap="round"/><path d="M73 33 Q65 26 57 31" fill="none" stroke="url(#dk)" stroke-width="3.6" stroke-linecap="round"/>
      <ellipse cx="36" cy="46" rx="6" ry="8" fill="#fff"/><ellipse cx="64" cy="46" rx="6" ry="8" fill="#fff"/>${eye(36, 47)}${eye(64, 47)}
      <ellipse cx="50" cy="71" rx="9" ry="11" fill="url(#mo)"/><ellipse cx="50" cy="77" rx="6" ry="3.6" fill="url(#tg)"/>`),
  };
  const out = {}; for (const k in E) out[k] = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(E[k].replace(/\s+/g, " "));
  return out;
})();
const RX = [
  { k: "party", n: "Festa", e: "🎉" }, { k: "lol", n: "Ridere", e: "😂" }, { k: "sad", n: "Triste", e: "😢" },
  { k: "poo", n: "Cacca", e: "💩" }, { k: "love", n: "Cuore", e: "❤️" }, { k: "fire", n: "Fuoco", e: "🔥" },
  { k: "stars", n: "Stelle", e: "🤩" }, { k: "cold", n: "Freddo", e: "🥶" }, { k: "wow", n: "Wow", e: "😮" },
];
const RXS = { last: 0, from: new Map(), live: [] };
// 🖼️ STICKERS: le foto che hai messo restano salvate su questo dispositivo (anche chiudendo Eco)
const STK_MAX = 60;
function stkList() {
  let l = []; try { l = JSON.parse(localStorage.getItem("eco-stickers") || "[]"); } catch (e) {}
  if (!Array.isArray(l)) l = [];
  try { const old = localStorage.getItem("eco-rx-photo"); if (old) { l.unshift({ id: "s" + Date.now().toString(36), d: old, a: 0 }); localStorage.removeItem("eco-rx-photo"); stkSave(l); } } catch (e) {}
  return l.filter(x => x && typeof x.d === "string");
}
function stkSave(l) {
  for (;;) { try { localStorage.setItem("eco-stickers", JSON.stringify(l)); return true; } catch (e) { if (!l.length) return false; l.pop(); toast("Memoria piena: ho tolto lo sticker più vecchio"); } }
}
function rxPaint() {
  const row = $("rxRow"); if (!row) return;
  const first = stkList()[0];
  row.innerHTML = RX.map(r => `<button class="rx-b" data-k="${r.k}" title="${r.n}"><span class="rx-i"><img src="${RX_SVG[r.k]}" alt="${r.e}"></span>${r.n}</button>`).join("")
    + `<button class="rx-b" data-k="stk" title="I tuoi stickers"><span class="rx-i">${first ? `<img class="${first.a ? "" : "ph"}" src="${esc(first.d)}">` : "🖼️"}</span>Stickers</button>`;
  row.querySelectorAll(".rx-b").forEach(b => b.onclick = e => { e.stopPropagation(); b.dataset.k === "stk" ? stkOpen() : rxSend(b.dataset.k); });
}
// la finestra degli stickers
function stkOpen() {
  $("stkWrap")?.remove();
  const w = document.createElement("div"); w.className = "pick-wrap stk-wrap"; w.id = "stkWrap";
  w.innerHTML = `<div class="pick stk"><div class="stk-head"><h4>🖼️ I tuoi stickers</h4><button class="stk-edit" id="stkEdit">✎ Modifica</button><button class="stk-x" id="stkX" title="Chiudi">✕</button></div>
    <p class="stk-hint" id="stkHint">Tocca uno sticker e vola sullo schermo di tutti. Le immagini con lo sfondo trasparente volano con la loro forma!</p>
    <div class="stk-grid" id="stkGrid"></div></div>`;
  document.body.appendChild(w);
  const close = () => { w.classList.remove("show"); setTimeout(() => w.remove(), 230); };
  w.onclick = e => { if (e.target === w) close(); };
  $("stkX").onclick = close;
  $("stkEdit").onclick = () => { w.classList.toggle("editing"); $("stkEdit").textContent = w.classList.contains("editing") ? "✓ Fatto" : "✎ Modifica"; stkGrid(); };
  stkGrid();
  requestAnimationFrame(() => w.classList.add("show"));
}
function stkGrid() {
  const g = $("stkGrid"); if (!g) return;
  const l = stkList(), edit = $("stkWrap")?.classList.contains("editing");
  g.innerHTML = `<button class="stk-add" id="stkAdd"><b>＋</b>Aggiungi</button>` + l.map(x => `<button class="stk-it${x.a ? " tr" : ""}" data-id="${esc(x.id)}"><img src="${esc(x.d)}">${edit ? `<i class="stk-del">✕</i>` : ""}</button>`).join("");
  $("stkAdd").onclick = stkAdd;
  g.querySelectorAll(".stk-it").forEach(b => b.onclick = () => {
    const id = b.dataset.id;
    if ($("stkWrap")?.classList.contains("editing")) { stkSave(stkList().filter(x => x.id !== id)); stkGrid(); rxPaint(); return; }
    const st = stkList().find(x => x.id === id); if (!st) return;
    if (!S.inCall) return toast("Gli stickers volano solo durante una chiamata");
    b.animate([{ transform: "scale(.85)" }, { transform: "scale(1.08)" }, { transform: "scale(1)" }], { duration: 260 });
    rxSend("photo", st);
  });
}
// aggiungere: anche più foto insieme. Se ha lo sfondo trasparente la tengo intera (forma sua), se no la ritaglio quadrata
function stkAdd() {
  const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*"; inp.multiple = true;
  inp.onchange = async () => {
    const files = [...(inp.files || [])].slice(0, 20); let ok = 0;
    for (const f of files) { const st = await stkMake(f).catch(() => null); if (!st) continue; const l = stkList(); l.unshift(st); if (l.length > STK_MAX) l.length = STK_MAX; if (stkSave(l)) ok++; }
    stkGrid(); rxPaint();
    toast(ok ? (ok === 1 ? "🖼️ Sticker aggiunto!" : `🖼️ ${ok} stickers aggiunti!`) : "Non sono riuscito ad aprire queste immagini");
  };
  inp.click();
}
function stkMake(f) {
  return new Promise((res, rej) => {
    const img = new Image(), url = URL.createObjectURL(f);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const iw = img.naturalWidth, ih = img.naturalHeight; if (!iw || !ih) return rej();
      // c'è trasparenza? (guardo una versione piccola)
      const t = document.createElement("canvas"); t.width = t.height = 48; const tg = t.getContext("2d"); tg.drawImage(img, 0, 0, 48, 48);
      const px = tg.getImageData(0, 0, 48, 48).data; let clear = 0; for (let i = 3; i < px.length; i += 4) if (px[i] < 200) clear++;
      const a = clear > 48 * 48 * 0.04;
      const S2 = 160, c = document.createElement("canvas"); c.width = c.height = S2; const g = c.getContext("2d");
      if (a) { const k = Math.min(S2 / iw, S2 / ih); g.drawImage(img, (S2 - iw * k) / 2, (S2 - ih * k) / 2, iw * k, ih * k); }
      else { const m = Math.min(iw, ih); g.drawImage(img, (iw - m) / 2, (ih - m) / 2, m, m, 0, 0, S2, S2); }
      let d = c.toDataURL("image/webp", 0.82); if (!d.startsWith("data:image/webp")) d = a ? c.toDataURL("image/png") : c.toDataURL("image/jpeg", 0.82);
      res({ id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), d, a: a ? 1 : 0 });
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(); };
    img.src = url;
  });
}
function rxSend(k, st) {
  if (!S.inCall) return;
  if (performance.now() - RXS.last < 350) return;                 // niente raffiche infinite
  RXS.last = performance.now();
  const m = { t: "rx", k };
  if (k === "photo") { if (!st?.d) return; m.d = st.d; if (st.a) m.a = 1; }
  else if (!RX.some(r => r.k === k)) return;
  rxFly(m, S.myId, "Tu");
  sendLive(m);
}
function rxRemote(info, m) {
  if (!S.inCall) return;                                       // (prima serviva anche sapere che lui era "in chiamata": a volte non lo sapevo ancora e la reazione si perdeva)
  const t = now(), arr = (RXS.from.get(info.id) || []).filter(x => t - x < 1000);
  if (arr.length >= 4) return; arr.push(t); RXS.from.set(info.id, arr);     // massimo 4 al secondo per persona
  if (m.k === "photo") { if (typeof m.d !== "string" || !/^data:image\/(webp|jpeg|png);base64,/.test(m.d) || m.d.length > 80000) return; }
  else if (!RX.some(r => r.k === m.k)) return;
  rxFly(m, info.id, info.name);
}
// il volo: UNA emoji grande, col nome sotto. Entra dal basso, si ferma un attimo al centro (ballando un po'), poi esce dall'alto
function rxFly(m, id, name) {
  if (document.hidden) return;
  if (m.k === "poo") rxSplat();
  const W = innerWidth, H = innerHeight, mini = document.documentElement.classList.contains("mini");
  const size = Math.round(Math.min(150, Math.max(84, Math.min(W, H) * 0.26)) * (mini ? 0.6 : 1));
  const el = document.createElement("div"); el.className = "rx-fly";
  el.style.setProperty("--s", size + "px");
  const em = document.createElement("div"); em.className = "rx-em";
  if (m.k === "photo") { em.classList.add(m.a ? "stk" : "ph"); const im = new Image(); im.src = m.d; em.appendChild(im); }
  else { const im = new Image(); im.src = RX_SVG[m.k]; im.alt = RX.find(r => r.k === m.k)?.e || ""; em.appendChild(im); }
  em.style.animationDelay = (-Math.random()).toFixed(2) + "s";
  el.appendChild(em);
  if (name) { const w = document.createElement("span"); w.className = "who"; w.textContent = name; el.appendChild(w); }
  document.body.appendChild(el);
  // se ne arrivano tante insieme si mettono un po' di lato, non una sopra l'altra
  RXS.live = RXS.live.filter(x => x.isConnected);
  if (RXS.live.length >= 10) RXS.live.shift().remove();
  RXS.live.push(el);
  const spread = Math.min(W * 0.32, 260), x = W / 2 - size / 2 + (RXS.live.length > 1 ? (Math.random() - 0.5) * 2 * spread : 0);
  const yMid = H / 2 - size / 2 - 14, rot = (Math.random() - 0.5) * 16;
  const a = el.animate([
    // sale dal basso veloce e frena al centro (con un piccolo rimbalzo), resta lì ~1,2 s, poi accelera verso l'alto e sparisce
    { transform: `translate(${x}px,${H + 20}px) scale(.55) rotate(${-rot}deg)`, opacity: 0, easing: "cubic-bezier(.2,.75,.35,1)" },
    { transform: `translate(${x}px,${yMid - 16}px) scale(1.12) rotate(${rot / 3}deg)`, opacity: 1, offset: 0.24, easing: "ease-in-out" },
    { transform: `translate(${x}px,${yMid}px) scale(1) rotate(0deg)`, opacity: 1, offset: 0.32, easing: "ease-in-out" },
    { transform: `translate(${x}px,${yMid - 8}px) scale(1.02) rotate(0deg)`, opacity: 1, offset: 0.72, easing: "cubic-bezier(.55,0,.8,.4)" },
    { transform: `translate(${x}px,${-size * 1.8}px) scale(.85) rotate(${rot}deg)`, opacity: 0 },
  ], { duration: 3200, fill: "both" });
  a.onfinish = () => el.remove();
  setTimeout(() => el.remove(), 3900);
}
// le emoji animate le carico appena apri il menu, così quando voli partono subito
$("moreBtn")?.addEventListener("click", () => { if (!RXS.painted) { RXS.painted = true; rxPaint(); } });

/* 💩💥 L'ABILITÀ DELLA CACCA: chi la manda "sporca" lo schermo a tutti. Schizzi marroni (alcuni con la faccina furba)
   spuntano dappertutto, colano un po' giù e poi spariscono. Ogni schizzo ha una forma diversa, inventata sul momento. */
function rxBlob(face) {
  const n = 9 + Math.floor(Math.random() * 4), pts = [];
  for (let i = 0; i < n; i++) { const a = i / n * Math.PI * 2, r = 30 + Math.random() * 13; pts.push([50 + Math.cos(a) * r, 52 + Math.sin(a) * r * 0.9]); }
  const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  let d = "M" + mid(pts[n - 1], pts[0]).map(v => v.toFixed(1)).join(" ");
  for (let i = 0; i < n; i++) { const p = pts[i], q = mid(p, pts[(i + 1) % n]); d += ` Q${p[0].toFixed(1)} ${p[1].toFixed(1)} ${q[0].toFixed(1)} ${q[1].toFixed(1)}`; }
  const faces = [
    `<path d="M33 46 Q39 40 45 46 M55 46 Q61 40 67 46" fill="none" stroke="#2a1004" stroke-width="3.6" stroke-linecap="round"/><path d="M38 58 Q50 70 62 58" fill="none" stroke="#2a1004" stroke-width="3.6" stroke-linecap="round"/>`,
    `<path d="M33 47 H44 M56 47 H67" stroke="#2a1004" stroke-width="3.6" stroke-linecap="round"/><path d="M40 60 Q52 67 62 56" fill="none" stroke="#2a1004" stroke-width="3.6" stroke-linecap="round"/>`,
    `<ellipse cx="40" cy="47" rx="5" ry="6" fill="#fff"/><ellipse cx="60" cy="47" rx="5" ry="6" fill="#fff"/><circle cx="41" cy="48" r="2.6" fill="#1a0b02"/><circle cx="61" cy="48" r="2.6" fill="#1a0b02"/><path d="M41 60 Q50 66 59 60" fill="none" stroke="#2a1004" stroke-width="3.4" stroke-linecap="round"/>`,
  ];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs>
    <radialGradient id="b" cx="35%" cy="28%" r="80%"><stop offset="0" stop-color="#d79a66"/><stop offset=".45" stop-color="#9a5a2a"/><stop offset="1" stop-color="#5a2c0e"/></radialGradient>
    <radialGradient id="w" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#fff" stop-opacity=".85"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs>
    <path d="${d}" fill="#3e1c06" transform="translate(0 2.5)"/><path d="${d}" fill="url(#b)"/>
    <ellipse cx="36" cy="33" rx="11" ry="5" fill="url(#w)" transform="rotate(-25 36 33)"/>${face ? faces[Math.floor(Math.random() * faces.length)] : ""}</svg>`;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg.replace(/\s+/g, " "));
}
function rxSplat() {
  if (performance.now() - (RXS.splatAt || 0) < 3000) return;          // una "bomba" ogni 3 secondi al massimo
  RXS.splatAt = performance.now();
  const W = innerWidth, H = innerHeight, mini = document.documentElement.classList.contains("mini");
  const cols = W > H ? 4 : 3, rows = W > H ? 3 : 4, cw = W / cols, ch = H / rows, base = Math.min(cw, ch) * (mini ? 0.75 : 0.95);
  const mk = (cls, x, y, size) => { const el = document.createElement("div"); el.className = cls; el.style.cssText = `left:${x - size / 2}px;top:${y - size / 2}px;width:${size}px;height:${size}px`; document.body.appendChild(el); return el; };
  let k = 0;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    if (Math.random() < 0.12) continue;                                // qualche buco, così non è una griglia
    const size = base * (0.6 + Math.random() * 0.55), x = (c + 0.2 + Math.random() * 0.6) * cw, y = (r + 0.2 + Math.random() * 0.6) * ch;
    const el = mk("rx-splat", x, y, size), im = new Image(); im.src = rxBlob(Math.random() < 0.65); el.appendChild(im);
    const rot = (Math.random() - 0.5) * 50, delay = k++ * 55 + Math.random() * 120, drip = 20 + Math.random() * 50;
    el.animate([
      { transform: `rotate(${rot}deg) scale(0)`, opacity: 1 },
      { transform: `rotate(${rot}deg) scale(1.28,1.1)`, opacity: 1, offset: 0.05 },
      { transform: `rotate(${rot}deg) scale(.9,1.04)`, opacity: 1, offset: 0.09 },
      { transform: `rotate(${rot}deg) scale(1)`, opacity: 1, offset: 0.13 },
      { transform: `translateY(${drip * 0.6}px) rotate(${rot}deg) scale(1,1.06)`, opacity: 1, offset: 0.78 },
      { transform: `translateY(${drip}px) rotate(${rot}deg) scale(.96,1.1)`, opacity: 0 },
    ], { duration: 4200, delay, fill: "both", easing: "ease-out" }).onfinish = function () { el.remove(); };
    setTimeout(() => el.remove(), 4200 + delay + 400);
    // goccioline che schizzano via dallo schizzo
    for (let i = 0; i < 2; i++) {
      const ds = 7 + Math.random() * 10, dr = mk("rx-drop", x, y, ds), a = Math.random() * Math.PI * 2, dist = size * (0.55 + Math.random() * 0.5);
      dr.animate([
        { transform: "translate(0,0) scale(.3)", opacity: 1 },
        { transform: `translate(${Math.cos(a) * dist}px,${Math.sin(a) * dist}px) scale(1)`, opacity: 1, offset: 0.12 },
        { transform: `translate(${Math.cos(a) * dist}px,${Math.sin(a) * dist + 30}px) scale(1)`, opacity: 1, offset: 0.75 },
        { transform: `translate(${Math.cos(a) * dist}px,${Math.sin(a) * dist + 50}px) scale(.8)`, opacity: 0 },
      ], { duration: 4000, delay: delay + 40, fill: "both", easing: "ease-out" }).onfinish = function () { dr.remove(); };
      setTimeout(() => dr.remove(), 4000 + delay + 500);
    }
  }
}

/* ================= 🎵 TIKTOK IN ECO (modalità cinema) =================
   Si scrolla INSIEME: il video che vede uno lo vedono tutti, play/pausa/salti valgono per tutti.
   Da dove vengono i video:
   • chi ha fatto l'accesso a TikTok in Eco "presta" il suo Per te (lo legge il suo PC/telefono e manda solo l'elenco dei video);
   • se l'hanno fatto in più di uno, i loro Per te si alternano (uno da Gabry, uno da Marco, …);
   • se non l'ha fatto nessuno: il Per te "da ospite" di TikTok (video popolari a caso).
   I video si vedono col lettore ufficiale di TikTok (www.tiktok.com/player/v1). */
const TK = { q: [], i: 0, mode: "fy", label: "", seq: 0, prov: new Map(), rr: 0, busy: false, reqs: new Map(), me: null, login: false, can: null, rid: 0, pend: new Map(), searchSeq: 0 };
const TK_ICON = `<svg class="cin-plat cin-plat-tk" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3v11.5a3.5 3.5 0 1 1-3.5-3.5"/><path d="M14 3c.4 2.6 2.2 4.4 5 4.7"/></svg>`;
const tkNum = n => { n = +n || 0; if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1).replace(".", ",") + "B"; if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(".", ",") + "M"; if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(".", ",") + "K"; return String(n); };
const tkHttps = u => typeof u === "string" && /^https:\/\/[^\s"'<>]+$/.test(u) && u.length < 1200 ? u : "";
function tkClean(x) {
  if (!x || !/^\d{15,21}$/.test(String(x.id)) || !/^[\w.-]{1,40}$/.test(String(x.user || ""))) return null;
  return { id: String(x.id), user: String(x.user), name: String(x.name || x.user).slice(0, 60), desc: String(x.desc || "").slice(0, 300), av: tkHttps(x.av), cover: tkHttps(x.cover),
    likes: +x.likes || 0, comments: +x.comments || 0, shares: +x.shares || 0, music: String(x.music || "").slice(0, 120), by: String(x.by || "").slice(0, 40), byId: String(x.byId || "").slice(0, 80) };
}
function tkCleanUser(u) { return u && /^[\w.-]{1,40}$/.test(String(u.user || "")) ? { user: String(u.user), name: String(u.name || u.user).slice(0, 60), av: tkHttps(u.av), followers: +u.followers || 0, verified: !!u.verified } : null; }

/* ---------- io posso leggere TikTok? (PC: sempre; telefono: solo con l'APK nuovo) ---------- */
async function tkCaps() {
  if (window.ecoPC?.ttFeed) { let login = false; try { login = !!(await window.ecoPC.webLoginState()).tt; } catch (e) {} return { can: true, login }; }
  const N = nativeScreen();
  if (N?.webLoginState) { try { const s = await N.webLoginState(); if ("tt" in s) return { can: true, login: !!s.tt }; } catch (e) {} }
  return { can: false, login: false };
}
// stesso "lettore di risposte" del PC (electron/main.js), per il telefono
function tkWalk(o, out, depth = 0) {
  if (!o || typeof o !== "object" || depth > 14) return;
  if (Array.isArray(o)) { for (const x of o) tkWalk(x, out, depth + 1); return; }
  const id = typeof o.id === "string" ? o.id : (typeof o.aweme_id === "string" ? o.aweme_id : "");
  if (/^\d{15,21}$/.test(id) && (o.author || o.authorId) && (o.video || o.stats || o.statistics || o.desc !== undefined) && !(o.imagePost || o.image_post_info)) {
    const a = typeof o.author === "object" ? o.author : { uniqueId: o.author }, st = o.stats || o.statistics || {}, v = o.video || {}, mu = o.music || {}, user = a.uniqueId || a.unique_id || "";
    if (user && !out.items.has(id)) out.items.set(id, { id, desc: o.desc || "", user, name: a.nickname || user, av: a.avatarThumb || a.avatar_thumb?.url_list?.[0] || "",
      cover: v.cover || v.originCover || v.cover?.url_list?.[0] || "", likes: st.diggCount ?? st.digg_count, comments: st.commentCount ?? st.comment_count, shares: st.shareCount ?? st.share_count,
      music: (mu.title || "") + (mu.authorName ? " · " + mu.authorName : "") });
  }
  const uid = o.uniqueId || o.unique_id;
  if (typeof uid === "string" && uid && (o.nickname || o.nickName) && !o.video && (o.avatarThumb || o.avatar_thumb || o.avatarMedium) && !out.users.has(uid))
    out.users.set(uid, { user: uid, name: o.nickname || o.nickName, av: o.avatarThumb || o.avatarMedium || o.avatar_thumb?.url_list?.[0] || "", followers: o.followerCount ?? o.follower_count, verified: !!(o.verified || o.custom_verify) });
  for (const k in o) if (o[k] && typeof o[k] === "object") tkWalk(o[k], out, depth + 1);
}
// leggo TikTok (Per te / canale / ricerca persone) dal MIO dispositivo
async function tkFetch(kind, q, more) {
  if (window.ecoPC?.ttFeed) {
    const r = await window.ecoPC.ttFeed({ kind, q, more: !!more });
    if (r?.captcha) tkCaptcha();
    return r || { items: [], users: [] };
  }
  const N = nativeScreen(); if (!N?.ttFeed) return { items: [], users: [] };
  const url = kind === "user" ? "https://www.tiktok.com/@" + encodeURIComponent(q) : kind === "search" ? "https://www.tiktok.com/search/user?q=" + encodeURIComponent(q) : "https://www.tiktok.com/foryou";
  const r = await N.ttFeed({ url, more: !!more, wait: 9000 });
  const out = { items: new Map(), users: new Map() };
  for (const c of r.chunks || []) { try { tkWalk(JSON.parse(c), out); } catch (e) {} }
  let pg = {}; try { pg = JSON.parse(typeof r.page === "string" && r.page.startsWith('"') ? JSON.parse(r.page) : r.page || "{}"); } catch (e) {}
  let me = null;
  if (pg.data) { try { const j = JSON.parse(pg.data); tkWalk(j, out); const u = j?.__DEFAULT_SCOPE__?.["webapp.app-context"]?.user; if (u?.uniqueId) me = { user: u.uniqueId, name: u.nickName || u.uniqueId, av: (u.avatarUri || [])[0] || "" }; } catch (e) {} }
  for (const l of pg.links || []) { const m = String(l).match(/@([\w.-]+)\/video\/(\d{15,21})/); if (m && !out.items.has(m[2])) out.items.set(m[2], { id: m[2], user: m[1], name: m[1], bare: 1 }); }
  // ai video con solo il link aggiungo titolo e copertina (servizio ufficiale di TikTok)
  const CH = window.Capacitor?.Plugins?.CapacitorHttp;
  if (CH) await Promise.all([...out.items.values()].filter(x => x.bare).slice(0, 10).map(async x => { try { const res = await CH.request({ url: "https://www.tiktok.com/oembed?url=" + encodeURIComponent(`https://www.tiktok.com/@${x.user}/video/${x.id}`), method: "GET" });
    const j = typeof res.data === "string" ? JSON.parse(res.data) : res.data; x.desc = j?.title || ""; x.name = j?.author_name || x.name; x.cover = j?.thumbnail_url || ""; } catch (e) {} }));
  if (pg.captcha) tkCaptcha();
  log(`tiktok (telefono) ${kind}${q ? " " + q : ""}: ${out.items.size} video, ${out.users.size} persone, risposte ${(r.chunks || []).length}${r.login ? " · con accesso" : ""}`);
  return { items: [...out.items.values()], users: [...out.users.values()], me: r.login ? me : null, login: !!r.login };
}
function tkCaptcha() {
  if (TK.capAt && performance.now() - TK.capAt < 60000) return; TK.capAt = performance.now();
  toast(window.ecoPC?.ttShow ? "🤖 TikTok vuole controllare che sei una persona: si apre la sua pagina, risolvi il controllo e chiudila" : "🤖 TikTok vuole controllare che sei una persona: riprova tra un po'");
  window.ecoPC?.ttShow?.();
}

/* ---------- aprire TikTok in Eco ---------- */
async function tkOpen(first) {
  if (!S.inCall) return;
  const caps = await tkCaps();
  if (!caps.can && !tkProviders().length) {
    toast(IS_MOBILE ? "🎵 Per TikTok in Eco serve qualcuno in chiamata dal PC, oppure l'app nuova (APK) sul telefono" : "🎵 TikTok in Eco non è disponibile qui"); return;
  }
  TK.q = []; TK.i = 0; TK.mode = "fy"; TK.label = ""; TK.seq = 0;
  if (first) TK.q.push(first);
  CIN.gid = Math.random().toString(36).slice(2, 10); CIN.host = S.myId; CIN.acked.clear();
  cinLoad("tk", first?.id || "", "", 0, false);
  cinSend(cinLoadMsg());
  await tkHello();
  tkFill(true);
}
function cinLoadMsg(o = {}) {
  const m = { k: "load", host: CIN.host, kind: CIN.kind, vid: CIN.vid, url: CIN.url, pos: cinNowPos(), playing: CIN.playing, ...o };
  if (CIN.kind === "tk") m.tk = { q: TK.q.slice(Math.max(0, TK.i - 2), TK.i + 30), off: Math.max(0, TK.i - 2), i: TK.i, mode: TK.mode, label: TK.label, seq: TK.seq };
  return m;
}
function tkFromLoad(t) {
  if (!t || !Array.isArray(t.q)) return;
  TK.q = t.q.map(tkClean).filter(Boolean); const off = +t.off || 0;
  TK.i = Math.max(0, Math.min(TK.q.length - 1, (+t.i || 0) - off)); TK.mode = t.mode === "user" ? "user" : "fy"; TK.label = String(t.label || "").slice(0, 40); TK.seq = +t.seq || 0;
}
// dico a tutti se posso "prestare" TikTok e se ho fatto l'accesso (e chi sono su TikTok, per il profilo)
async function tkHello() {
  const caps = await tkCaps(); TK.can = caps.can; TK.login = caps.login;
  TK.prov.set(S.myId, { id: S.myId, name: S.name, can: caps.can, login: caps.login, me: TK.me });
  cinSend({ k: "tkhi", can: caps.can, login: caps.login, me: caps.login ? TK.me : null });
  tkPaintTop();
}
const tkProviders = () => [...TK.prov.values()].filter(p => p.can && (p.id === S.myId || S.peers.get(p.id)?.inCall));
const tkLogged = () => tkProviders().filter(p => p.login);

/* ---------- 🧑‍✈️ il regista riempie la coda ----------
   Per te: un giro tra chi ha l'accesso (o chiunque possa leggere TikTok, da ospite). Canale: i suoi video. */
async function tkFill(first) {
  if (!cinIsHost() || TK.busy || CIN.kind !== "tk") return;
  if (TK.q.length - TK.i > 6 && !first) return;
  const logged = tkLogged(), all = tkProviders();
  let p, kind = TK.mode === "user" ? "user" : "fy", q = TK.mode === "user" ? TK.label : "";
  if (kind === "fy") { const pool = logged.length ? logged : all; if (!pool.length) { tkStatus("😕 Nessuno qui può aprire TikTok: serve qualcuno dal PC (o col telefono aggiornato)"); return; } p = pool[TK.rr++ % pool.length]; }
  else p = all.find(x => x.id === S.myId) || all[0];
  if (!p) return;
  TK.busy = true; tkStatus(TK.q.length ? "" : (kind === "fy" ? (logged.length ? `⏳ Prendo i video dal Per te di ${p.name}…` : "⏳ Prendo dei video da TikTok…") : `⏳ Prendo i video di @${q}…`));
  try {
    const r = await tkAsk(p.id, kind, q, TK.mode === "fy" ? TK.fyMore?.[p.id] : TK.userMore);
    if (TK.mode === "fy") { TK.fyMore = TK.fyMore || {}; TK.fyMore[p.id] = true; } else TK.userMore = true;
    const seen = new Set(TK.q.map(x => x.id));
    const by = kind === "fy" && p.login ? (p.id === S.myId ? S.name : p.name) : "";
    const add = (r.items || []).map(x => tkClean({ ...x, by, byId: by ? p.id : "" })).filter(x => x && !seen.has(x.id)).slice(0, 14);
    if (add.length) {
      // più persone con l'accesso: alterno i loro video (uno a testa)
      if (kind === "fy" && logged.length > 1 && TK.q.length > TK.i + 1) { const tail = TK.q.splice(TK.i + 1); const mix = []; while (tail.length || add.length) { if (tail.length) mix.push(tail.shift()); if (add.length) mix.push(add.shift()); } TK.q.push(...mix); }
      else TK.q.push(...add);
      cinSend({ k: "tkq", off: TK.i, q: TK.q.slice(TK.i, TK.i + 40), seq: TK.seq });
      if (!CIN.vid && TK.q.length) tkHostGo(0);
      tkStatus("");
    } else if (!TK.q.length) tkStatus(r.captcha ? "🤖 TikTok chiede un controllo: risolvilo nella finestra che si apre e riprova" : "😕 TikTok non mi ha dato video: riprova tra poco");
    tkPaintList();
  } catch (e) { tkStatus(TK.q.length ? "" : "😕 Non riesco a raggiungere TikTok"); }
  TK.busy = false;
  if (CIN.kind === "tk" && TK.q.length - TK.i <= 6 && tkProviders().length && (TK.fillN = (TK.fillN || 0) + 1) < 4) setTimeout(() => tkFill(), 1500); else TK.fillN = 0;
}
// chiedo a qualcuno (o a me) di leggere TikTok
function tkAsk(id, kind, q, more) {
  if (id === S.myId) return tkFetch(kind, q, more);
  const p = S.peers.get(id); if (!p || !anyOpen(p)) return Promise.reject(new Error("non c'è"));
  const rid = ++TK.rid;
  return new Promise((res, rej) => {
    TK.pend.set(rid, res);
    sendTo(p, { t: "cin", gid: CIN.gid, k: "tkreq", rid, kind, q, more: !!more });
    setTimeout(() => { if (TK.pend.delete(rid)) rej(new Error("tempo scaduto")); }, 25000);
  });
}
// il regista (o qualcuno) sceglie il video numero i: lo vedono tutti, poi si parte insieme
function tkNav(i) {
  if (CIN.kind !== "tk") return;
  i = Math.max(0, Math.min(TK.q.length - 1, i));
  if (i === TK.i && CIN.vid) return;
  if (cinIsHost()) tkHostGo(i); else cinToHost({ k: "tknav", i, id: TK.q[i]?.id });
}
function tkHostGo(i) {
  const it = TK.q[i]; if (!it) return;
  const dir = i >= TK.i ? 1 : -1;
  TK.i = i; TK.seq++;
  cinSend({ k: "tkgo", i, item: it, seq: TK.seq, dir });
  tkShow(it, dir);
  setTimeout(() => { if (CIN.vid === it.id) cinHostPrep(0); }, 400);
  if (TK.q.length - TK.i <= 6) tkFill();
}

/* ---------- il lettore ufficiale di TikTok, col "telecomando" del cinema ---------- */
function tkPlayer(id, box) {
  const f = document.createElement("iframe");
  // i comandi li disegno io (come l'app di TikTok: tocca = pausa, scorri = prossimo), così valgono per tutti
  f.src = `https://www.tiktok.com/player/v1/${id}?autoplay=0&loop=1&controls=0&progress_bar=0&play_button=0&volume_control=0&fullscreen_button=0&timestamp=0&music_info=0&description=0&rel=0&native_context_menu=0&closed_caption=0`;
  f.allow = "autoplay; fullscreen; encrypted-media"; f.className = "tk-frame"; f.id = "cinPlayer";
  box.appendChild(f);
  let st = -1, t = 0, tAt = performance.now(), d = 0, muted = false;
  const post = (type, value) => { try { f.contentWindow.postMessage(value === undefined ? { type, "x-tiktok-player": true } : { type, value, "x-tiktok-player": true }, "*"); } catch (e) {} };
  const P = { time: () => { const x = t + (st === 1 ? (performance.now() - tAt) / 1000 : 0); return d > 0 ? x % d : x; }, dur: () => d, playing: () => st === 1, buffering: () => st === 3, ended: () => st === 0, state: () => st,
    play: () => post("play"), pause: () => post("pause"), seek: v => { post("seekTo", Math.max(0, +v || 0)); t = +v || 0; tAt = performance.now(); }, rate: () => {}, muted: () => muted,
    mute: () => { post("mute"); muted = true; }, unmute: () => { post("unMute"); muted = false; }, canPlayAt: () => P.ready && st !== 3 && st !== -1,
    destroy: () => { removeEventListener("message", on); f.remove(); }, ready: false };
  const on = e => {
    if (e.source !== f.contentWindow) return;
    let m = e.data; if (typeof m === "string") { try { m = JSON.parse(m); } catch (err) { return; } }
    if (!m || typeof m !== "object") return;
    const v = m.value;
    switch (m.type) {
      case "onPlayerReady": if (!P.ready) { P.ready = true; if (CIN.P === P) cinAfterReady(); } break;
      case "onStateChange": st = +v; if (st === 1) tAt = performance.now(); break;
      case "onCurrentTime": if (v && typeof v === "object") { t = +v.currentTime || 0; d = +v.duration || d; tAt = performance.now(); } break;
      case "onMute": muted = !!v; break;
      case "onPlayerError": cinErr(+v?.errorCode === 1001 ? "😕 Questo video non c'è più: scorri al prossimo" : +v?.errorCode === 3002 ? "👆 Tocca il video per farlo partire" : "😕 TikTok non riesce a far partire questo video"); break;
    }
  };
  addEventListener("message", on);
  // se TikTok non dice "pronto" entro 6 s, provo lo stesso a comandarlo
  setTimeout(() => { if (!P.ready && CIN.P === P) { P.ready = true; cinAfterReady(); } }, 6000);
  return P;
}
// mostro il video "it" (con la scorrimento come su TikTok: dir 1 = sale dal basso, -1 = scende dall'alto)
function tkShow(it, dir = 1) {
  const st = $("tkHold"); if (!st || !it) return;
  try { CIN.P?.destroy?.(); } catch (e) {}
  CIN.P = null; CIN.vid = it.id; CIN.url = `https://www.tiktok.com/@${it.user}/video/${it.id}`; CIN.playing = false; CIN.pos = 0; CIN.at = performance.now(); cinErr("");
  CIN.tok = (CIN.tok || 0) + 1; CIN.applying = false; CIN.pendPrep = null; clearTimeout(CIN.goT);       // annullo le preparazioni del video di prima
  const old = st.querySelector(".tk-slide");
  const sl = document.createElement("div"); sl.className = "tk-slide";
  sl.innerHTML = `${it.cover ? `<img class="tk-cover" src="${esc(it.cover)}" alt="">` : ""}<div class="tk-pbox"></div><div class="tk-touch"></div><div class="tk-grad"></div><div class="tk-paused">▶</div>
    <div class="tk-info"><div class="tk-user">@${esc(it.user)}${it.name && it.name !== it.user ? ` <span>· ${esc(it.name)}</span>` : ""}</div>
      ${it.desc ? `<div class="tk-desc">${esc(it.desc)}</div>` : ""}${it.music ? `<div class="tk-music">♪ <span>${esc(it.music)}</span></div>` : ""}
      ${it.by ? `<div class="tk-by">✨ dal Per te di ${esc(it.by)}</div>` : ""}</div>
    <div class="tk-rail">
      <div class="tk-av">${it.av ? `<img src="${esc(it.av)}" alt="">` : `<b>${esc(it.user[0] || "?").toUpperCase()}</b>`}</div>
      <div class="tk-act"><i>${TKI.heart}</i><span>${tkNum(it.likes)}</span></div>
      <div class="tk-act"><i>${TKI.chat}</i><span>${tkNum(it.comments)}</span></div>
      <div class="tk-act"><i>${TKI.share}</i><span>${tkNum(it.shares)}</span></div>
      <div class="tk-disc">${it.av ? `<img src="${esc(it.av)}" alt="">` : ""}</div></div>`;
  st.appendChild(sl);
  CIN.P = tkPlayer(it.id, sl.querySelector(".tk-pbox")); TK.shownAt = performance.now(); tkStatus("");
  if (TK.muted) setTimeout(() => { try { CIN.P?.mute(); } catch (e) {} }, 1500);
  sl.querySelector(".tk-av").onclick = () => tkChannel(it.user);
  tkTouch(sl.querySelector(".tk-touch"));
  if (old) {
    const h = st.clientHeight || 600;
    old.animate([{ transform: "translateY(0)" }, { transform: `translateY(${-dir * h}px)` }], { duration: 380, easing: "cubic-bezier(.3,.7,.3,1)", fill: "forwards" }).onfinish = () => old.remove();
    sl.animate([{ transform: `translateY(${dir * h}px)` }, { transform: "translateY(0)" }], { duration: 380, easing: "cubic-bezier(.3,.7,.3,1)" });
    try { old.querySelector("iframe")?.remove(); } catch (e) {}
  }
  tkPaintList(); tkPaintTop();
}
const TKI = {
  heart: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 21s-7.5-4.6-9.6-9.2C.9 8.3 3 4.5 6.8 4.5c2.2 0 3.6 1.2 5.2 3 1.6-1.8 3-3 5.2-3 3.8 0 5.9 3.8 4.4 7.3C19.5 16.4 12 21 12 21z"/></svg>`,
  chat: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3C6.5 3 2 6.9 2 11.6c0 2.6 1.4 4.9 3.6 6.5L5 21.5l4-1.8c.9.2 1.9.3 3 .3 5.5 0 10-3.9 10-8.4S17.5 3 12 3z"/></svg>`,
  share: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M13.5 4.5v4C6.5 9 3.5 13.5 2.5 19c2.6-3.6 6-5.2 11-5.2v4.2L21 11z"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/></svg>`,
  up: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg>`,
  vol: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9.5h3.5L12.5 5v14l-5-4.5H4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  mute: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9.5h3.5L12.5 5v14l-5-4.5H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  down: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`,
};

/* ---------- l'interfaccia (dentro il pannello del cinema) ---------- */
function tkBuild() {
  CIN.ar = 9 / 16;
  const st = $("cinStage"); if (!st) return;
  st.classList.add("tk-stage");
  const hold = document.createElement("div"); hold.className = "tk-hold"; hold.id = "tkHold";
  $("cinPlayer").replaceWith(hold);
  // sopra: "Seguiti | Per te" come TikTok (qui: Per te / il canale che state guardando), la lente e il tuo profilo
  const top = document.createElement("div"); top.className = "tk-top"; top.id = "tkTop";
  top.innerHTML = `<button class="tk-ib tk-vol" id="tkVol" title="Audio (solo per te)"></button><div class="tk-tabs"><button class="tk-tab" id="tkTabCh" hidden></button><button class="tk-tab" id="tkTabFy">Per te</button></div>
    <button class="tk-ib tk-search" id="tkSearchB" title="Cerca">${TKI.search}</button><button class="tk-me" id="tkMeB" title="Il tuo profilo TikTok"></button>`;
  st.appendChild(top);
  // a destra del video (PC): le frecce su/giù come su tiktok.com
  const nav = document.createElement("div"); nav.className = "tk-nav"; nav.id = "tkNav";
  nav.innerHTML = `<button id="tkUp" title="Video precedente">${TKI.up}</button><button id="tkDown" title="Video successivo">${TKI.down}</button>`;
  st.appendChild(nav);
  const prog = document.createElement("div"); prog.className = "tk-prog"; prog.id = "tkProg"; prog.innerHTML = "<i></i>"; st.appendChild(prog);
  prog.onclick = e => { const d = CIN.P?.dur?.() || 0; if (!d) return; const r = prog.getBoundingClientRect(); cinUserSeek(Math.max(0, Math.min(d - 0.2, (e.clientX - r.left) / r.width * d))); };
  const volPaint = () => { const v = $("tkVol"); if (v) v.innerHTML = TK.muted ? TKI.mute : TKI.vol; };
  $("tkVol").onclick = () => { TK.muted = !TK.muted; try { TK.muted ? CIN.P?.mute() : CIN.P?.unmute(); } catch (e) {} volPaint(); };
  volPaint();
  cancelAnimationFrame(TK.raf);
  const tick = () => { if (CIN.kind !== "tk" || !$("tkProg")) return; const d = CIN.P?.dur?.() || 0, t = CIN.P?.time?.() || 0;
    $("tkProg").firstChild.style.width = d ? Math.min(100, t / d * 100) + "%" : "0%";
    $("tkHold")?.classList.toggle("paused", !!CIN.P?.ready && !CIN.playing && performance.now() - (TK.shownAt || 0) > 1500);
    TK.raf = requestAnimationFrame(tick); };
  TK.raf = requestAnimationFrame(tick);
  const stat = document.createElement("div"); stat.className = "tk-status"; stat.id = "tkStatus"; st.appendChild(stat);
  $("tkUp").onclick = () => tkNav(TK.i - 1); $("tkDown").onclick = () => tkNav(TK.i + 1);
  $("tkTabFy").onclick = () => { if (TK.mode !== "fy") tkSetMode("fy", ""); };
  $("tkTabCh").onclick = () => {};
  $("tkSearchB").onclick = () => tkSearchOpen();
  $("tkMeB").onclick = () => tkProfile();
  // scorrere: rotella, trascinare col dito, frecce della tastiera (sul video c'è un velo che "sente" i gesti al posto del lettore)
  st.addEventListener("wheel", e => { if (e.target.closest(".tk-sheet")) return; if (Math.abs(e.deltaY) < 25 || performance.now() - (TK.wheelAt || 0) < 650) return; TK.wheelAt = performance.now(); tkNav(TK.i + (e.deltaY > 0 ? 1 : -1)); e.preventDefault(); }, { passive: false });
  let y0 = null, t0 = 0;
  st.addEventListener("touchstart", e => { if (e.target.closest(".tk-top,.tk-rail,.tk-sheet,.tk-prog")) return; y0 = e.touches[0].clientY; t0 = performance.now(); }, { passive: true });
  st.addEventListener("touchend", e => { if (y0 == null) return; const dy = e.changedTouches[0].clientY - y0; y0 = null; if (Math.abs(dy) > 50 && performance.now() - t0 < 800) { TK.swipedAt = performance.now(); tkNav(TK.i + (dy < 0 ? 1 : -1)); } }, { passive: true });
  if (!TK.keyOn) { TK.keyOn = true; addEventListener("keydown", e => { if (CIN.kind !== "tk" || !CIN.panel || /INPUT|TEXTAREA/.test(document.activeElement?.tagName || "")) return; if (e.key === "ArrowDown") { tkNav(TK.i + 1); e.preventDefault(); } else if (e.key === "ArrowUp") { tkNav(TK.i - 1); e.preventDefault(); } }); }
  if (TK.q[TK.i]) tkShow(TK.q[TK.i], 1); else { CIN.vid = ""; tkStatus("⏳ Preparo TikTok…"); }
  tkPaintTop(); cinFit();
}
// tocco sul video = pausa/play per tutti (come su TikTok)
function tkTouch(el) {
  el.onclick = () => { if (performance.now() - (TK.swipedAt || 0) < 400) return; if (!CIN.P?.ready) return; cinUserToggle(); TK.shownAt = 0; };
}
function tkStatus(t) { const s = $("tkStatus"); if (s) { s.textContent = t; s.classList.toggle("on", !!t); } }
function tkPaintTop() {
  const fy = $("tkTabFy"), ch = $("tkTabCh"); if (!fy) return;
  fy.classList.toggle("on", TK.mode === "fy"); ch.hidden = TK.mode !== "user"; ch.classList.toggle("on", TK.mode === "user"); ch.textContent = "@" + TK.label;
  const me = $("tkMeB"); if (me) me.innerHTML = TK.login && TK.me?.av ? `<img src="${esc(TK.me.av)}" alt="">` : TK.login ? `<b>${esc((TK.me?.name || S.name || "?")[0]).toUpperCase()}</b>` : `<span>Accedi</span>`;
  const who = tkLogged().map(p => p.id === S.myId ? "te" : p.name);
  const w = $("cinWho"); if (w && CIN.kind === "tk") w.textContent = TK.mode === "user" ? ` · i video di @${TK.label}` : who.length ? ` · Per te di ${who.join(", ")}` : " · video a caso (nessuno ha fatto l'accesso)";
}
function tkPaintList() {}
// passare a un canale (per tutti) o tornare al Per te
function tkChannel(user) { if (!/^[\w.-]{1,40}$/.test(user)) return; tkSetMode("user", user); }
function tkSetMode(mode, label) {
  if (cinIsHost()) tkHostMode(mode, label); else cinToHost({ k: "tkmode", mode, label });
}
function tkHostMode(mode, label) {
  TK.mode = mode === "user" ? "user" : "fy"; TK.label = TK.mode === "user" ? label : ""; TK.userMore = false;
  TK.q = TK.q.slice(0, TK.i + 1); TK.seq++;
  // la coda nuova parte dal prossimo video: il video di adesso resta finché non arrivano quelli nuovi
  const keep = TK.q[TK.i]; TK.q = keep ? [keep] : []; TK.i = 0;
  cinSend({ k: "tkmode", mode: TK.mode, label: TK.label, keep: keep?.id || "", seq: TK.seq });
  tkPaintTop(); toast(TK.mode === "user" ? `🎵 Guardate i video di @${TK.label}` : "🎵 Tornate al Per te");
  TK.busy = false;
  tkFill(true).then(() => { if (TK.q.length > 1) tkHostGo(1); });
}

/* ---------- 🔍 ricerca (come TikTok: barra in alto, persone sotto) ---------- */
function tkSearchOpen() {
  const st = $("cinStage"); if (!st) return; $("tkSheet")?.remove();
  const sh = document.createElement("div"); sh.className = "tk-sheet"; sh.id = "tkSheet";
  let rec = []; try { rec = JSON.parse(localStorage.getItem("eco-tk-recent") || "[]").filter(u => /^[\w.-]{1,40}$/.test(u)).slice(0, 8); } catch (e) {}
  sh.innerHTML = `<div class="tk-sbar"><button class="tk-ib" id="tkSBack">‹</button><div class="tk-sin">${TKI.search}<input id="tkSIn" placeholder="Cerca un account" autocomplete="off" enterkeyhint="search"></div><button class="tk-sgo" id="tkSGo">Cerca</button></div>
    <div class="tk-sres" id="tkSRes">${rec.length ? `<div class="tk-sh">Recenti</div>` + rec.map(u => `<button class="tk-urow" data-u="${esc(u)}"><div class="tk-uav"><b>${esc(u[0].toUpperCase())}</b></div><div class="tk-un"><b>${esc(u)}</b></div></button>`).join("") : `<div class="tk-sempty">Cerca un canale da guardare insieme: i suoi video arrivano a tutti 🎵</div>`}</div>`;
  st.appendChild(sh);
  const close = () => sh.remove();
  $("tkSBack").onclick = close;
  const go = async () => {
    const q = $("tkSIn").value.trim().replace(/^@/, ""); if (!q) return;
    const seq = ++TK.searchSeq; $("tkSRes").innerHTML = `<div class="tk-sempty"><span class="uh-spin"></span> Cerco "${esc(q)}"…</div>`;
    let r = { users: [] };
    try { const me = TK.can ? S.myId : (tkProviders().find(p => p.id === CIN.host) || tkProviders()[0])?.id; if (!me) throw new Error(); r = await tkAsk(me, "search", q); } catch (e) {}
    if (seq !== TK.searchSeq || !$("tkSRes")) return;
    let users = (r.users || []).map(tkCleanUser).filter(Boolean);
    if (/^[\w.-]{2,24}$/.test(q) && !users.some(u => u.user.toLowerCase() === q.toLowerCase())) users.push({ user: q, name: "Apri @" + q, av: "", followers: 0 });
    $("tkSRes").innerHTML = users.length ? users.map(u => `<button class="tk-urow" data-u="${esc(u.user)}"><div class="tk-uav">${u.av ? `<img src="${esc(u.av)}" alt="">` : `<b>${esc(u.user[0].toUpperCase())}</b>`}</div>
      <div class="tk-un"><b>${esc(u.name)}${u.verified ? ' <i class="tk-ver">✓</i>' : ""}</b><span>@${esc(u.user)}${u.followers ? " · " + tkNum(u.followers) + " follower" : ""}</span></div></button>`).join("") : `<div class="tk-sempty">😕 Non ho trovato nessuno</div>`;
    tkRows();
  };
  const tkRows = () => sh.querySelectorAll(".tk-urow").forEach(b => b.onclick = () => {
    const u = b.dataset.u; try { const l = JSON.parse(localStorage.getItem("eco-tk-recent") || "[]").filter(x => x !== u); l.unshift(u); localStorage.setItem("eco-tk-recent", JSON.stringify(l.slice(0, 12))); } catch (e) {}
    close(); tkChannel(u);
  });
  tkRows();
  $("tkSGo").onclick = go; $("tkSIn").onkeydown = e => { if (e.key === "Enter") go(); };
  setTimeout(() => $("tkSIn")?.focus(), 60);
}
/* ---------- 👤 il tuo profilo: accedi / esci ---------- */
async function tkProfile() {
  const st = $("cinStage"); if (!st) return; $("tkSheet")?.remove();
  const caps = await tkCaps();
  const sh = document.createElement("div"); sh.className = "tk-sheet tk-prof"; sh.id = "tkSheet";
  const others = tkLogged().filter(p => p.id !== S.myId).map(p => esc(p.name));
  sh.innerHTML = `<div class="tk-sbar"><button class="tk-ib" id="tkSBack">‹</button><b class="tk-ptitle">Profilo</b></div><div class="tk-pbody">
    ${caps.login ? `<div class="tk-pav">${TK.me?.av ? `<img src="${esc(TK.me.av)}" alt="">` : `<b>${esc((TK.me?.name || S.name)[0]).toUpperCase()}</b>`}</div>
      <div class="tk-pname">${esc(TK.me?.name || "Accesso fatto")}</div>${TK.me?.user ? `<div class="tk-puser">@${esc(TK.me.user)}</div>` : ""}
      <p>✨ Il tuo <b>Per te</b> è nella coda: i tuoi amici vedono anche i video che TikTok consiglia a te${others.length ? ` (insieme a quelli di ${others.join(", ")})` : ""}.</p>
      <button class="tk-pbtn ghost" id="tkOut">Esci da TikTok</button>`
    : caps.can ? `<div class="tk-pav"><b>?</b></div><div class="tk-pname">Non hai fatto l'accesso</div>
      <p>Accedi con il tuo account TikTok: Eco userà il tuo <b>Per te</b> per i video di tutti. La password la scrivi sul sito di TikTok, Eco non la vede. Agli amici arriva solo l'elenco dei video.</p>
      ${others.length ? `<p class="tk-pnote">Adesso state guardando il Per te di ${others.join(", ")}.</p>` : `<p class="tk-pnote">Adesso nessuno ha fatto l'accesso: vedete video a caso.</p>`}
      <button class="tk-pbtn" id="tkIn">Accedi a TikTok</button>${window.ecoPC ? `<p class="tk-pnote">💡 Il modo più facile: si apre il <b>codice QR</b>. Sul telefono apri TikTok → <b>Profilo</b> → ☰ → icona del QR in alto → inquadralo. Niente password e niente puzzle.</p>` : ""}`
    : `<div class="tk-pav"><b>📱</b></div><div class="tk-pname">Serve l'app nuova</div><p>Per accedere a TikTok dal telefono serve l'ultima versione dell'app (APK). Intanto puoi guardare e scorrere insieme agli altri!</p>`}
  </div>`;
  st.appendChild(sh);
  $("tkSBack").onclick = () => sh.remove();
  if ($("tkIn")) $("tkIn").onclick = async () => {
    sh.remove(); let ok = false;
    try { ok = window.ecoPC?.webLogin ? await window.ecoPC.webLogin("tt") : !!(await nativeScreen()?.webLogin({ site: "tt" }))?.ok; } catch (e) {}
    if (!ok) { toast("Accesso a TikTok non completato"); return; }
    toast("✅ Fatto! Prendo il tuo Per te…");
    try { const r = await tkFetch("fy", "", false); if (r?.me) TK.me = r.me; } catch (e) {}
    await tkHello();
    if (cinIsHost()) { TK.rr = 0; tkFill(true); } else cinToHost({ k: "tkfill" });
  };
  if ($("tkOut")) $("tkOut").onclick = async () => {
    sh.remove();
    try { if (window.ecoPC?.ttLogout) await window.ecoPC.ttLogout(); else await nativeScreen()?.ttLogout?.(); } catch (e) {}
    TK.me = null; toast("👋 Sei uscito da TikTok"); tkHello();
  };
}

/* ---------- messaggi del cinema per TikTok ---------- */
async function onTk(info, m, host) {
  switch (m.k) {
    case "tkhi": { const was = TK.prov.get(info.id); TK.prov.set(info.id, { id: info.id, name: info.name, can: !!m.can, login: !!m.login, me: m.me ? tkCleanUser(m.me) : null }); tkPaintTop();
      if (host && m.can && (TK.q.length - TK.i <= 1 || (m.login && !was?.login))) { if (m.login) TK.rr = tkLogged().findIndex(p => p.id === info.id); tkFill(true); }
      if (!info.self && !TK.helloBack?.has(info.id)) { (TK.helloBack ||= new Set()).add(info.id); tkHello(); }   // rispondo, così sa di me anche lui
      break; }
    case "tkgo": if (!info.self && +m.seq >= TK.seq) { const it = tkClean(m.item); if (!it) break; TK.seq = +m.seq; let i = TK.q.findIndex(x => x.id === it.id); if (i < 0) { TK.q.splice(Math.min(TK.q.length, +m.i || 0), 0, it); i = TK.q.findIndex(x => x.id === it.id); } TK.i = i; tkShow(it, +m.dir < 0 ? -1 : 1); } break;
    case "tknav": if (host) { let i = +m.i; if (m.id) { const j = TK.q.findIndex(x => x.id === m.id); if (j >= 0) i = j; } tkHostGo(i); } break;
    case "tkq": if (!info.self) {
      // la coda del regista, dal video di adesso in poi: mi allineo al SUO ordine (così "il prossimo" è uguale per tutti)
      const list = (m.q || []).map(tkClean).filter(Boolean); if (!list.length) break;
      let at = TK.q.findIndex(x => x.id === list[0].id); if (at < 0) at = TK.q.length;
      TK.q = TK.q.slice(0, at).concat(list);
      const cur = TK.q.findIndex(x => x.id === CIN.vid); if (cur >= 0) TK.i = cur;
      break; }
    case "tkmode": if (host && info.id !== S.myId) tkHostMode(m.mode, String(m.label || "").replace(/[^\w.-]/g, "").slice(0, 40));
      else if (!info.self && !host) { TK.mode = m.mode === "user" ? "user" : "fy"; TK.label = String(m.label || "").slice(0, 40); TK.seq = +m.seq || TK.seq; const keep = TK.q.find(x => x.id === m.keep); TK.q = keep ? [keep] : []; TK.i = 0; tkPaintTop(); } break;
    case "tkfill": if (host) { TK.rr = 0; tkFill(true); } break;
    case "tkreq": {      // qualcuno mi chiede di leggere TikTok per lui
      if (!TK.can && !(await tkCaps()).can) { sendTo(info, { t: "cin", gid: CIN.gid, k: "tkres", rid: m.rid, items: [], users: [] }); break; }
      let r = { items: [], users: [] };
      try { r = await tkFetch(["fy", "user", "search"].includes(m.kind) ? m.kind : "fy", String(m.q || "").slice(0, 80), !!m.more); } catch (e) {}
      if (r.me) TK.me = r.me;
      sendTo(info, { t: "cin", gid: CIN.gid, k: "tkres", rid: m.rid, items: (r.items || []).slice(0, 16).map(tkClean).filter(Boolean), users: (r.users || []).slice(0, 16).map(tkCleanUser).filter(Boolean), captcha: !!r.captcha });
      break;
    }
    case "tkres": { const f = TK.pend.get(+m.rid); if (f) { TK.pend.delete(+m.rid); f({ items: m.items || [], users: m.users || [], captcha: !!m.captcha }); } break; }
  }
}
