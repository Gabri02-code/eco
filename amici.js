/* =====================================================================
   👥 AMICI DI ECO
   ---------------------------------------------------------------------
   • Eco ID: al primo avvio Eco crea una chiave personale segreta (ECDH P-256).
     Il tuo codice amico (ECO-XXXXX-XXXXX) è l'impronta della chiave pubblica:
     nessuno può fingersi te, anche se si chiama come te.
   • Amicizia = richiesta + accettazione. Ognuno scrive sulla bacheca, in una
     "casella" tutta sua verso l'altro, lo stato del rapporto (req / ok / no),
     CIFRATO con una chiave che hanno solo voi due (ECDH). Le caselle restano
     sulla bacheca ("retained"): funziona anche se l'altro è offline.
   • Stato (online, in chiamata, cosa ascolti): cifrato con la tua "chiave stato",
     che dai solo agli amici. Se togli un amico la chiave cambia.
   • Collega un dispositivo: un codice di 8 caratteri copia il tuo Eco ID sull'altro. Da lì in poi i
     dispositivi restano uguali da soli (profilo + impostazioni amici) tramite la casella a/.
   Argomenti sulle bacheche (prefisso eco7f/):
     c/<id>            biglietto pubblico (chiave pubblica + nome) per aggiungere col codice
     s/<a>/<b>         casella di b verso a (rapporto)
     p/<id>/<disp.>    stato di un tuo dispositivo
     r/<a>/<b>         squillo di b verso a
     l/<hash codice>   collegamento dispositivo (dura 3 minuti)
     a/<impronta>/<d.> 💻📱 il tuo account su ogni tuo dispositivo (profilo, amici), cifrato con l'Eco ID
   ===================================================================== */
const FR = window.FR = { me: null, slots: {}, pres: {}, keys: new Map(), raw: new Map(), alias: {}, set: { inv: false, song: true, join: true }, ov: {}, song: null, tab: "fr" };
const FR_B32 = "abcdefghijkmnpqrstuvwxyz23456789";
const FR_T = { card: id => "eco7f/c/" + id, slot: (to, from) => `eco7f/s/${to}/${from}`, pres: (id, dev) => `eco7f/p/${id}/${dev}`, ring: (to, from) => `eco7f/r/${to}/${from}` };
const frNow = () => Date.now();
const frLs = { get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} } };
const frCode = id => id ? ("ECO-" + id.slice(0, 5) + "-" + id.slice(5)).toUpperCase() : "…";
const frParse = t => { const m = String(t || "").toLowerCase().match(/eco[-\s]*([a-z0-9]{5})[-\s]*([a-z0-9]{5})/); return m && /^[a-z0-9]{10}$/.test(m[1] + m[2]) ? m[1] + m[2] : null; };
const ECO_SITE = "https://gabri02-code.github.io/eco/";   // il link amico punta al sito: nelle chat diventa blu
const frLink = id => `${ECO_SITE}#amico/${frCode(id)}`;
async function frIdOf(pubU8) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", pubU8));
  let bits = 0, v = 0, out = "";
  for (const b of h) { v = (v << 8) | b; bits += 8; while (bits >= 5 && out.length < 10) { out += FR_B32[(v >> (bits - 5)) & 31]; bits -= 5; } if (out.length >= 10) break; }
  return out;
}
const frName = () => S.name || localStorage.getItem("eco-name") || "Amico";

// ---------- 🔑 la mia identità ----------
async function frIdentity() {
  let s = frLs.get("eco-fid", null);
  if (!s) {
    const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    s = { pub: b64(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey))), priv: await crypto.subtle.exportKey("jwk", kp.privateKey), pk: b64(crypto.getRandomValues(new Uint8Array(16))), pkTs: frNow() };
    frLs.set("eco-fid", s);
  }
  const pub = unb64(s.pub);
  FR.me = { id: await frIdOf(pub), pub, pubB: s.pub, priv: await crypto.subtle.importKey("jwk", s.priv, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]) };
  FR.pk = s.pk; FR.pkTs = s.pkTs || 0;
  const st = frLs.get("eco-fr", {}); FR.slots = st.slots || {}; FR.alias = st.alias || {}; Object.assign(FR.set, st.set || {}); FR.ov = st.ov && typeof st.ov === "object" ? st.ov : {};
}
const frSave = () => frLs.set("eco-fr", { slots: FR.slots, alias: FR.alias, set: FR.set, ov: FR.ov });
function frSetPk(pk, ts) { FR.pk = pk; FR.pkTs = ts; const s = frLs.get("eco-fid", {}); s.pk = pk; s.pkTs = ts; frLs.set("eco-fid", s); }
// chiave che abbiamo solo io e l'altro (ECDH)
async function frPairKey(theirPubB64) {
  if (FR.keys.has(theirPubB64)) return FR.keys.get(theirPubB64);
  const pub = await crypto.subtle.importKey("raw", unb64(theirPubB64), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, FR.me.priv, 256);
  const raw = await crypto.subtle.digest("SHA-256", new Uint8Array([...new Uint8Array(bits), ...new TextEncoder().encode("eco-amici-v1")]));
  const k = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  FR.raw.set(theirPubB64, b64(new Uint8Array(raw)));               // 📱 al telefono serve la chiave per far squillare anche ad app chiusa
  FR.keys.set(theirPubB64, k); return k;
}
const frPresKey = async b => { const k = "pk:" + b; if (!FR.keys.has(k)) FR.keys.set(k, await crypto.subtle.importKey("raw", unb64(b), "AES-GCM", false, ["encrypt", "decrypt"])); return FR.keys.get(k); };

// ---------- 📮 le caselle (rapporto tra due persone) ----------
// pacchetto: [1][chiave pubblica di chi scrive (65)][chiave pubblica di chi riceve (65)][cifrato]
async function frPackSlot(theirPubB64, obj) {
  const box = await sealWith(await frPairKey(theirPubB64), obj), their = unb64(theirPubB64);
  const o = new Uint8Array(1 + 65 + 65 + box.length); o[0] = 1; o.set(FR.me.pub, 1); o.set(their, 66); o.set(box, 131); return o;
}
async function frPublishOut(id, st) {
  const s = FR.slots[id]; if (!s?.pub) return;
  const g = frGroup(id);
  s.out = { st, nm: frName(), ph: await myThumb().catch(() => ""), pk: g ? await frGroupPk(g) : FR.pk, ...(g ? { g: 1 } : {}), ts: frNow() };
  frSave(); phPub(FR_T.slot(id, FR.me.id), await frPackSlot(s.pub, s.out), true); frRender();
}
async function frOnSlot(p, retained, topic) {
  if (!p?.length || p[0] !== 1 || p.length < 160) return;
  const [, , to, from] = topic.split("/");
  const fromPub = p.slice(1, 66), toPub = p.slice(66, 131);
  if (await frIdOf(fromPub) !== from || await frIdOf(toPub) !== to) return;   // nessuno può scrivere al posto di un altro
  const mineIn = to === FR.me.id, mineOut = from === FR.me.id; if (!mineIn && !mineOut) return;
  const other = mineIn ? from : to, otherPub = b64(mineIn ? fromPub : toPub);
  if (other === FR.me.id) return;
  const j = await openWith(await frPairKey(otherPub), p.slice(131)); if (!j || !["req", "ok", "no"].includes(j.st)) return;
  const s = FR.slots[other] ||= { pub: otherPub }; s.pub = otherPub;
  const before = frRel(other), side = mineIn ? "in" : "out";
  if (s[side] && (s[side].ts || 0) >= (j.ts || 0)) return;
  const pkChanged = mineIn && s.in?.pk && typeof j.pk === "string" && j.pk !== s.in.pk;
  s[side] = { st: j.st, nm: String(j.nm || "").slice(0, 16), ph: okPhoto(j.ph) ? j.ph : (s[side]?.ph || ""), pk: typeof j.pk === "string" ? j.pk : "", ts: +j.ts || 0 };
  // la mia chiave stato più nuova (magari cambiata da un mio altro dispositivo)
  if (mineOut && s.out.pk && !j.g && s.out.ts > FR.pkTs) frSetPk(s.out.pk, s.out.ts);
  frSave();
  const after = frRel(other);
  if (after === "friend" && s.out?.st === "req") frPublishOut(other, "ok");              // ci siamo chiesti a vicenda: siamo amici
  if (!retained || frNow() - (j.ts || 0) < 120000) {
    const nm = frNick(other);
    if (before !== "in" && after === "in") { toast(`👋 ${nm} vuole essere tuo amico`); frNotify(`👋 ${nm} vuole essere tuo amico`, "Apri Eco per accettare"); }
    if (before === "out" && after === "friend") toast(`🎉 ${nm} ha accettato: ora siete amici`);
  }
  // mi ha dato una chiave stato nuova (es. mi ha messo un'eccezione): dimentico il suo stato vecchio e lo rileggo
  if (pkChanged && after === "friend") { frUnwatch(other); frWatch(other); }
  if (after === "friend") frWatch(other); else frUnwatch(other);
  frRender();
}
// che rapporto ho con lui?  friend · in (mi ha chiesto) · out (gli ho chiesto) · none
function frRel(id) {
  const s = FR.slots[id]; if (!s) return "none";
  const i = s.in, o = s.out, iw = i && i.st !== "no", ow = o && o.st !== "no";
  if (iw && ow) return "friend";
  if (iw) return o && o.ts > i.ts ? "none" : "in";
  if (ow) return i && i.ts > o.ts ? "none" : "out";
  return "none";
}
const frNick = id => FR.alias[id] || FR.slots[id]?.in?.nm || FR.slots[id]?.out?.nickHint || FR.slots[id]?.nm || "Un amico";
const frFriends = () => Object.keys(FR.slots).filter(id => frRel(id) === "friend");

// ---------- ➕ aggiungere ----------
async function frFetchCard(id, ms = 9000) {
  return new Promise(ok => {
    const t = FR_T.card(id); let done = false;
    phSub(t, async p => { if (done || !p?.length) return; try { const j = JSON.parse(new TextDecoder().decode(p)); if (j?.pub && await frIdOf(unb64(j.pub)) === id) { done = true; phUnsub(t); ok(j); } } catch (e) {} });
    setTimeout(() => { if (!done) { phUnsub(t); ok(null); } }, ms);
  });
}
async function frAdd(id, hintName) {
  if (!FR.me) return;
  if (!id) { toast("😕 Codice non valido (es. ECO-AB2CD-EF3GH)"); return; }
  if (id === FR.me.id) { toast("Questo è il tuo codice 😄"); return; }
  const r = frRel(id);
  if (r === "friend") { toast(`Siete già amici con ${frNick(id)}`); return; }
  if (r === "in") { frAccept(id); return; }
  let s = FR.slots[id];
  if (!s?.pub) {
    toast("🔎 Cerco questo amico…");
    const c = await frFetchCard(id);
    if (!c) { toast("😕 Non lo trovo: deve aprire Eco almeno una volta (con la versione nuova)"); return; }
    s = FR.slots[id] = { ...(FR.slots[id] || {}), pub: c.pub, nm: String(c.nm || hintName || "").slice(0, 16) };
  }
  await frPublishOut(id, "req");
  toast(`📨 Richiesta mandata a ${frNick(id)}`);
}
const frAccept = id => { frPublishOut(id, "ok"); toast(`🎉 Ora sei amico di ${frNick(id)}`); };
const frReject = id => { frPublishOut(id, "no"); };
async function frRemove(id) {
  await frPublishOut(id, "no"); frUnwatch(id);
  // cambio la mia chiave stato: chi ho tolto non vede più niente
  frSetPk(b64(crypto.getRandomValues(new Uint8Array(16))), frNow());
  for (const f of Object.keys(FR.slots)) { const r = frRel(f); if (r === "friend" || r === "out") await frPublishOut(f, FR.slots[f].out?.st || "ok"); }
  frPresPublish(true);
}

// ---------- 🟢 stato (online, in chiamata, cosa ascolto) ----------
let frPresLast = "", frPresT = 0;
function frPresFor(set) {
  const where = S.inCall ? "call" : "on";
  return set.inv ? { off: 1, ts: frNow() } : {
    ts: frNow(), w: where,
    room: S.inCall && set.join && S.roomKeyActive ? { g: !!S.isGeneric, pw: S.password || "", t: S.isGeneric ? "Chiamata generica" : "Stanza privata" } : null,
    song: set.song && FR.song && FR.song.playing ? FR.song : null,
  };
}
async function frPresPublish(force) {
  if (!FR.me) return;
  const o = frPresFor(FR.set), groups = frGroupsUsed();
  const key = JSON.stringify([o.w, o.room, o.song?.dz, o.song?.title, o.song?.playing, o.off, FR.pk, groups]);   // (anche il titolo: non tutte le canzoni hanno il codice Deezer)
  if (!force && key === frPresLast && frNow() - frPresT < 55000) return;
  frPresLast = key; frPresT = frNow();
  phPub(FR_T.pres(FR.me.id, DEV_ID), await sealWith(await frPresKey(FR.pk), o), true);
  // 👤 amici con impostazioni diverse: ognuno legge solo il messaggio del suo "gruppo" (con la sua chiave)
  for (const g of groups) phPub(FR_T.pres(FR.me.id, DEV_ID + "~" + g), await sealWith(await frPresKey(await frGroupPk(g)), frPresFor(frGroupSet(g))), true);
  // gruppi che non servono più: li svuoto
  const old = frLs.get("eco-fr-grp", []); for (const g of old) if (!groups.includes(g)) phPub(FR_T.pres(FR.me.id, DEV_ID + "~" + g), new Uint8Array(0), true);
  if (JSON.stringify(old) !== JSON.stringify(groups)) frLs.set("eco-fr-grp", groups);
}
/* 👤 PRIVACY PER AMICO: le 3 impostazioni di sopra valgono per tutti; su un amico puoi fare un'eccezione.
   Gli amici con eccezioni stanno in un "gruppo" (es. "o011" = non invisibile, vede la musica, può raggiungermi)
   con una chiave stato sua, ricavata da quella principale: leggono solo il messaggio del loro gruppo. */
const FR_K = ["inv", "song", "join"];
const frEff = id => { const o = FR.ov[id] || {}; return Object.fromEntries(FR_K.map(k => [k, k in o ? !!o[k] : !!FR.set[k]])); };
function frGroup(id) { const o = FR.ov[id]; if (!o || !FR_K.some(k => k in o)) return ""; const e = frEff(id); return "o" + FR_K.map(k => e[k] ? 1 : 0).join(""); }
const frGroupSet = g => Object.fromEntries(FR_K.map((k, i) => [k, g[i + 1] === "1"]));
const frGroupsUsed = () => [...new Set(frFriends().map(frGroup).filter(Boolean))].sort();
async function frGroupPk(g) { const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("eco-pres-gruppo|" + FR.pk + "|" + g))); return b64(h.slice(0, 16)); }
// cambio un'eccezione (o un'impostazione per tutti che cambia i gruppi): nuova chiave principale, così chi è
// passato in un gruppo "più chiuso" non può più leggere il messaggio di prima; ridò a ognuno la chiave giusta
let frOvT = 0;
function frOvChanged() {
  frSave(); clearTimeout(frOvT);
  frOvT = setTimeout(async () => {
    frSetPk(b64(crypto.getRandomValues(new Uint8Array(16))), frNow());
    for (const f of Object.keys(FR.slots)) { const r = frRel(f); if (r === "friend" || r === "out") await frPublishOut(f, FR.slots[f].out?.st || "ok"); }
    frPresPublish(true);
  }, 700);
}
const frWatched = new Set();
function frWatch(id) {
  if (frWatched.has(id)) return; frWatched.add(id);
  phSub(`eco7f/p/${id}/+`, async (p, ret, topic) => {
    const pk = FR.slots[id]?.in?.pk; if (!pk || !p?.length) return;
    const j = await openWith(await frPresKey(pk), p); if (!j) return;
    const dev = topic.split("/").pop(); (FR.pres[id] ||= {})[dev] = j; frRender();
  });
}
function frUnwatch(id) { if (!frWatched.has(id)) return; frWatched.delete(id); phUnsub(`eco7f/p/${id}/+`); delete FR.pres[id]; }
// lo stato "unito" dei suoi dispositivi: online se uno qualsiasi ha dato notizie da meno di 2,5 minuti
function frState(id) {
  const devs = Object.values(FR.pres[id] || {}).filter(d => !d.off && frNow() - (d.ts || 0) < 150000);
  if (!devs.length) { const last = Math.max(0, ...Object.values(FR.pres[id] || {}).map(d => d.ts || 0)); return { on: false, last }; }
  const call = devs.find(d => d.w === "call"), song = devs.filter(d => d.song).sort((a, b) => (b.song.at || 0) - (a.song.at || 0))[0]?.song;
  return { on: true, call: !!call, room: call?.room || null, song };
}

// ---------- 📞 chiamare un amico ----------
async function frCall(id) {
  const s = FR.slots[id]; if (!s?.pub || frRel(id) !== "friend") return;
  const on = frState(id).on;
  // anche se non è su Eco: il biglietto resta lì ~50 s. Se apre Eco gli squilla, e sul telefono gli arriva la chiamata anche ad app chiusa
  callStartTo({ nm: frNick(id), ph: s.in?.ph || "", key: await frPairKey(s.pub), ringT: FR_T.ring(id, FR.me.id), off: !on }, S.inCall);
}
async function frJoin(id) {
  const st = frState(id); if (!st.room) return;
  if (S.roomKeyActive && S.password === st.room.pw && S.isGeneric === st.room.g) { show("room"); if (!S.inCall) joinCall(); return; }
  toast(`📞 Raggiungo ${frNick(id)}…`);
  await goPrivateCall(st.room.pw, frNick(id), true);
}

// ---------- 🎧 "sta ascoltando" (da EcoMusic) ----------
window.frSongFromMusic = o => {
  FR.song = o && o.title ? { title: String(o.title).slice(0, 80), artist: String(o.artist || "").slice(0, 80), cover: String(o.cover || "").slice(0, 300), dz: o.dz || "", pos: +o.pos || 0, dur: +o.dur || 0, playing: !!o.playing, at: frNow() } : null;
  frPresPublish();
};
try { window.ecoPC?.onMusicNow?.(o => frSongFromMusic(o)); } catch (e) {}
setInterval(async () => { try { const r = await nativeScreen()?.musicNow?.(); if (r && "title" in r) frSongFromMusic(r.title ? r : null); } catch (e) {} }, 8000);
function frListen(id) {
  const s = frState(id).song; if (!s) return;
  const pos = s.playing ? (s.pos || 0) + (frNow() - (s.at || frNow())) / 1000 : s.pos || 0;
  const o = { dz: s.dz, title: s.title, artist: s.artist, at: Math.max(0, Math.round(pos)) };
  if (window.ecoPC?.openMusicTrack) { window.ecoPC.openMusicTrack(o); toast(`🎧 Apro EcoMusic: «${s.title}»`); return; }
  if (nativeScreen()?.openMusic) { nativeScreen().openMusic({ data: JSON.stringify(o) }).catch(() => toast("Serve l'app EcoMusic aggiornata")); return; }
  toast("EcoMusic si apre dal PC o dal telefono");
}

// ---------- 🖼️ disegno ----------
function frAv(id, extra) {
  const nm = frNick(id), ph = FR.slots[id]?.in?.ph, L = defaultLook(nm);
  return ph ? `<div class="avatar ${extra || ""}" style="background:center/cover url('${ph}')"></div>` : `<div class="avatar ${extra || ""}" style="background:${circleCss(L)};color:${L.tColor}">${esc(initials(nm))}</div>`;
}
const frAgo = t => { if (!t) return "Offline"; const m = Math.round((frNow() - t) / 60000); return m < 60 ? `Visto ${m} min fa` : m < 1440 ? `Visto ${Math.round(m / 60)} ore fa` : `Visto ${Math.round(m / 1440)} giorni fa`; };
function frRow(id, full) {
  const st = frState(id), nm = frNick(id);
  let sub = `<small>${frAgo(st.last)}</small>`, btn = "";
  if (st.on) {
    if (st.song) { sub = `<small class="song">🎵 Sta ascoltando ${esc(st.song.title)} · ${esc(st.song.artist)}</small>`; btn = `<button class="fr-b green" data-a="listen" data-id="${id}">Ascoltala anche tu</button>`; }
    else if (st.call) sub = `<small class="call">📞 In chiamata${st.room ? " · " + esc(st.room.t) : ""}</small>`;
    else sub = `<small class="ok">Online</small>`;
    if (st.call && st.room && !st.song) btn = `<button class="fr-b" data-a="join" data-id="${id}">Raggiungi</button>`;
    else if (!btn) btn = `<button class="fr-b" data-a="call" data-id="${id}" title="Chiama">📞 Chiama</button>`;
  } else btn = `<button class="fr-b" data-a="call" data-id="${id}" title="Chiama: anche se non è su Eco, gli squilla il telefono">📞 Chiama</button>`;
  return `<div class="fr-row${st.on ? "" : " off"}">${frAv(id, st.on ? (st.call ? "on call" : "on") : "")}<div class="nm"><b>${esc(nm)}</b>${sub}</div>${btn}${full ? `<button class="fr-b more" data-a="more" data-id="${id}" title="Altro">⋯</button>` : ""}</div>`;
}
function frReqRows() {
  const ins = Object.keys(FR.slots).filter(id => frRel(id) === "in");
  return ins.map(id => `<div class="fr-row fr-req">${frAv(id)}<div class="nm"><b>${esc(frNick(id))}</b><small>Vuole essere tuo amico</small></div><button class="fr-b green" data-a="ok" data-id="${id}">Accetta</button><button class="fr-b" data-a="no" data-id="${id}">✕</button></div>`).join("");
}
const frSort = ids => ids.sort((a, b) => { const A = frState(a), B = frState(b); return (B.on - A.on) || (!!B.song - !!A.song) || (B.call - A.call) || (B.last || 0) - (A.last || 0) || frNick(a).localeCompare(frNick(b)); });
let frRT = 0, frNatT = 0, frNatLast = "";
function frRender() { clearTimeout(frRT); frRT = setTimeout(() => { frRenderNow(); try { frListenPush(); } catch (e) {} }, 60); clearTimeout(frNatT); frNatT = setTimeout(frNative, 1500); }
// 📱 il telefono ascolta da solo (anche ad app chiusa) le chiamate degli amici e dice «sta ascoltando» quando suona EcoMusic
// 🎧 a EcoMusic: chi dei miei amici sta ascoltando cosa (fotine sulle copertine). PC: localStorage condiviso · telefono: file
let frLisSig = "", frLisAt = 0;
function frListenPush() {
  const list = [];
  for (const id of frFriends()) { const st = frState(id); if (st.on && st.song?.title) list.push({ id, nm: frNick(id), ph: FR.slots[id]?.in?.ph || "", dz: st.song.dz || "", title: st.song.title, artist: st.song.artist || "" }); }
  const sig = JSON.stringify(list.map(x => [x.id, x.dz, x.title, x.nm, x.ph.length]));
  if (sig === frLisSig && Date.now() - frLisAt < 50000) return;
  frLisSig = sig; frLisAt = Date.now();
  const json = JSON.stringify({ at: Date.now(), list });
  try { localStorage.setItem("eco-listen", json); } catch (e) {}
  try { nativeScreen()?.setListen?.({ json })?.catch?.(() => {}); } catch (e) {}
}
setInterval(() => { try { frListenPush(); } catch (e) {} }, 10000);
async function frNative() {
  const P = nativeScreen(); if (!P?.setFriends || !FR.me) return;
  const keys = {};
  for (const id of frFriends()) { const s = FR.slots[id]; if (!s?.pub) continue; await frPairKey(s.pub); const r = FR.raw.get(s.pub); if (r) keys[id] = r; }
  const cfg = JSON.stringify({ ring: `eco7f/r/${FR.me.id}/`, keys, pres: FR_T.pres(FR.me.id, DEV_ID), pk: FR.pk, song: !!FR.set.song, inv: !!FR.set.inv });
  if (cfg === frNatLast) return; frNatLast = cfg;
  P.setFriends({ cfg }).catch(() => {});
}
// scrivo una parte della pagina solo se è cambiata davvero: niente salti della pagina (e niente scorrimento "impazzito")
function frHTML(el, html) { if (!el || el._h === html) return; el._h = html; el.innerHTML = html; }
function frRenderNow() {
  if (!FR.me || !$("frHome")) return;
  const fr = frSort(frFriends()), on = fr.filter(id => frState(id).on), req = frReqRows();
  // schermata principale: richieste + amici online (massimo 5)
  $("frTabN").textContent = on.length ? `· ${on.length} online` : fr.length ? `· ${fr.length}` : "";
  frHTML($("frHome"), req + (on.length ? on.slice(0, 5).map(id => frRow(id)).join("") : fr.length ? `<div class="fr-empty">Nessun amico online adesso</div>` : req ? "" : `<div class="fr-empty">Non hai ancora amici su Eco.<br>Aggiungili col loro codice, dalla rubrica o da una chiamata 👇</div>`));
  $("frAll").textContent = fr.length > 5 || (fr.length && on.length < fr.length) ? `👥 Vedi tutti i tuoi amici (${fr.length})` : "👥 Vedi tutti i tuoi amici";
  // pagina amici
  $("frMyCode").textContent = frCode(FR.me.id);
  { const call = fr.filter(id => frState(id).call).length, nIn = Object.keys(FR.slots).filter(id => frRel(id) === "in").length;
    $("frStats") && (frHTML($("frStats"), `<span>👥 ${fr.length} ${fr.length === 1 ? "amico" : "amici"}</span>` + (on.length ? `<span class="s-on"><i></i>${on.length} online</span>` : "")
      + (call ? `<span class="s-call">📞 ${call} in chiamata</span>` : "") + (nIn ? `<span class="s-req">✉️ ${nIn} ${nIn === 1 ? "richiesta" : "richieste"}</span>` : ""))); }
  frHTML($("frReqs"), req ? `<div class="fr-sec">Richieste di amicizia</div><div class="fr-box">${req}</div>` : "");
  const outs = Object.keys(FR.slots).filter(id => frRel(id) === "out");
  frHTML($("frList"), (fr.length ? `<div class="fr-sec">I tuoi amici (${fr.length})</div><div class="fr-box">${fr.map(id => frRow(id, true)).join("")}</div>` : "")
    + (outs.length ? `<div class="fr-sec">Richieste mandate</div><div class="fr-box">${outs.map(id => `<div class="fr-row off">${frAv(id)}<div class="nm"><b>${esc(frNick(id))}</b><small>In attesa che accetti</small></div><button class="fr-b" data-a="cancel" data-id="${id}">Annulla</button></div>`).join("")}</div>` : ""));
  // chi è in chiamata / nella stanza con me (per aggiungerlo)
  const peers = [...S.peers.values()].filter(p => p.fid && p.fid !== FR.me.id && frRel(p.fid) !== "friend" && frRel(p.fid) === "none" && p.name !== "…");   // le richieste (fatte o ricevute) hanno già la loro sezione
  frHTML($("frCallers"), peers.length ? `<div class="fr-sec">${S.inCall ? "In chiamata con te" : "Nella stanza con te"}</div><div class="fr-box">${peers.map(p => `<div class="fr-row">${miniAvatar(p.look || defaultLook(p.name), p.name)}<div class="nm"><b>${esc(p.name)}</b><small>${frRel(p.fid) === "out" ? "Richiesta mandata" : frRel(p.fid) === "in" ? "Ti ha chiesto l'amicizia" : "Non ancora amici"}</small></div>${frRel(p.fid) === "none" ? `<button class="fr-b green" data-a="addpeer" data-id="${p.fid}" data-nm="${esc(p.name)}">＋ Amico</button>` : frRel(p.fid) === "in" ? `<button class="fr-b green" data-a="ok" data-id="${p.fid}">Accetta</button>` : ""}</div>`).join("")}</div>` : "");
  frSuggest(true);
  // il riquadro ⋯ aperto resta lì (lo stesso, senza ridisegnarlo: niente salti né scatti)
  if (FR.moreOpen && FR.moreBox) { const mb = $("frList").querySelector(`[data-a="more"][data-id="${FR.moreOpen}"]`); if (mb) mb.closest(".fr-row").after(FR.moreBox); else { FR.moreOpen = null; FR.moreBox = null; } }
  $("frInv").checked = !!FR.set.inv; $("frSong").checked = !!FR.set.song; $("frJoin").checked = !!FR.set.join;
  if (!$("friendList").classList.contains("hidden")) {} // la scheda "In questa stanza" la disegna renderRoom
  $("roomTabN").textContent = (() => { const n = [...S.peers.values()].filter(p => p.name !== "…" && !p.ghost).length; return n ? "· " + n : ""; })();
}
// 📇 persone che potresti conoscere (dalla rubrica: hanno Eco e il loro numero è nella tua rubrica)
window.frSuggest = function frSuggest(now) {
  if (!FR.me || !$("frSugg")) return; if (!now) return frRender();
  const l = loadContacts().filter(c => c.on && c.fid && c.fid !== FR.me.id && frRel(c.fid) === "none").slice(0, 20);
  $("frSugg").innerHTML = l.length ? `<div class="fr-sec">Persone che potresti conoscere</div><div class="fr-box">${l.map(c => { const L = defaultLook(c.nm || "?"); const av = c.ph ? `<div class="avatar" style="background:center/cover url('${c.ph}')"></div>` : `<div class="avatar" style="background:${circleCss(L)};color:${L.tColor}">${esc(initials(c.nm || "?"))}</div>`; return `<div class="fr-row">${av}<div class="nm"><b>${esc(c.nm)}</b><small>📇 Nella tua rubrica · su Eco${c.eco && c.eco !== c.nm ? " come " + esc(c.eco) : ""}</small></div><button class="fr-b green" data-a="addpeer" data-id="${c.fid}" data-nm="${esc(c.nm)}">＋ Amico</button></div>`; }).join("")}</div>` : "";
};
// "In questa stanza": ＋ accanto a chi non è ancora amico (lo chiama renderRoom)
window.frPeerChip = p => {
  if (!FR.me || !p.fid || p.fid === FR.me.id) return "";
  const r = frRel(p.fid);
  return r === "friend" ? `<span class="tag" style="background:#6c5ce722;color:#a29bfe">⭐ amico</span>` : r === "out" ? `<span class="tag" style="background:#ffffff12;color:var(--muted)">richiesta mandata</span>`
    : r === "in" ? `<button class="fr-b green" data-fa="ok" data-id="${p.fid}">Accetta</button>` : `<button class="fr-b green" data-fa="add" data-id="${p.fid}" data-nm="${esc(p.name)}">＋ Amico</button>`;
};
document.addEventListener("click", e => {
  const b = e.target.closest?.("[data-fa]"); if (!b) return;
  e.stopPropagation(); if (b.dataset.fa === "ok") frAccept(b.dataset.id); else frAdd(b.dataset.id, b.dataset.nm); setTimeout(() => renderRoom(), 300);
});
// tasti nelle liste
function frClick(e) {
  const b = e.target.closest?.("[data-a]"); if (!b) return; const id = b.dataset.id, a = b.dataset.a;
  if (a === "ok") frAccept(id); else if (a === "no") frReject(id); else if (a === "cancel") frPublishOut(id, "no");
  else if (a === "addpeer") frAdd(id, b.dataset.nm); else if (a === "call") frCall(id); else if (a === "join") frJoin(id); else if (a === "listen") frListen(id);
  else if (a === "more") frMore(id, b);
}
function frMoreAgain(id) { const mb = $("frList")?.querySelector(`[data-a="more"][data-id="${id}"]`); if (mb) frMore(id, mb, true); }
function frMore(id, b, keep) {
  const nm = frNick(id);
  const row = b.closest(".fr-row"); if (!keep && row.nextElementSibling?.dataset?.more) { row.nextElementSibling.remove(); FR.moreOpen = null; FR.moreBox = null; return; }
  document.querySelectorAll(".fr-more-box").forEach(x => x.remove());
  FR.moreOpen = id;
  const e = frEff(id), o = FR.ov[id] || {};
  const tg = (k, ico, c, t, d) => `<label class="fr-opt frp${k in o ? " ex" : ""}"><span class="fr-ico" style="--c:${c}">${ico}</span><span class="fr-txt"><b>${t}</b><small>${d}${k in o ? " · <i>solo per questo amico</i>" : " · come per tutti"}</small></span><input type="checkbox" class="fr-check${k === "inv" ? " red" : ""}" data-k="${k}"${e[k] ? " checked" : ""}></label>`;
  const box = document.createElement("div"); box.className = "fr-more-box";
  box.innerHTML = `<div class="frp-h">Solo per ${esc(nm)}</div>
    ${tg("inv", "🙈", "#ff4d5e", "Invisibile", "Ti vede offline")}
    ${tg("song", "🎧", "#2ecc71", "Vede cosa ascolto", "La canzone di EcoMusic")}
    ${tg("join", "📞", "#3b82f6", "Può raggiungermi", "Vede il tasto «Raggiungi»")}
    ${Object.keys(o).length ? `<button class="frp-reset" data-m="reset">↺ Come per tutti gli amici</button>` : ""}
    <div class="frp-ren" hidden><input maxlength="16" value="${esc(nm)}" placeholder="Soprannome"><button class="fr-b" data-m="renok">Salva</button></div>
    <div class="frp-acts"><button class="fr-b" data-m="ren">✏️ Rinomina</button><button class="fr-b red" data-m="del">Togli dagli amici</button></div>`;
  box.dataset.more = 1; box.dataset.id = id; row.after(box); FR.moreBox = box;
  box.querySelectorAll("input[type=checkbox]").forEach(c => c.onchange = () => {
    const k = c.dataset.k, v = c.checked, x = FR.ov[id] ||= {};
    if (v === !!FR.set[k]) delete x[k]; else x[k] = v;                     // uguale a "per tutti" = niente eccezione
    if (!Object.keys(x).length) delete FR.ov[id];
    frOvChanged(); frMoreAgain(id);
    toast(k === "inv" ? (v ? `🙈 ${nm} ti vede offline` : `🟢 ${nm} ti vede di nuovo`) : k === "song" ? (v ? `🎧 ${nm} vede cosa ascolti` : `🎧 ${nm} non vede più cosa ascolti`) : v ? `📞 ${nm} può raggiungerti in chiamata` : `📞 ${nm} non può più raggiungerti`);
  });
  if (box.querySelector('[data-m="reset"]')) box.querySelector('[data-m="reset"]').onclick = () => { delete FR.ov[id]; frOvChanged(); frMoreAgain(id); toast(`${nm}: come per tutti gli amici`); };
  const ren = box.querySelector(".frp-ren"), rin = ren.querySelector("input");
  const renOk = () => { const n = rin.value.trim(); if (n && n !== frNick(id)) FR.alias[id] = n.slice(0, 16); else if (!n) delete FR.alias[id]; frSave(); FR.moreOpen = null; FR.moreBox = null; frRender(); };
  box.querySelector('[data-m="ren"]').onclick = () => { ren.hidden = false; rin.focus(); rin.select(); };
  box.querySelector('[data-m="renok"]').onclick = renOk; rin.onkeydown = ev => { if (ev.key === "Enter") renOk(); else if (ev.key === "Escape") ren.hidden = true; };
  box.querySelector('[data-m="del"]').onclick = () => { if (confirm(`Togliere ${nm} dagli amici?\nNon vedrà più se sei online né cosa ascolti.`)) { frRemove(id); toast(`${nm} non è più tuo amico`); } };
}

// ---------- 🔗 collegare un dispositivo ----------
async function frLinkKey(code) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(code), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode("eco7f-collega"), iterations: 150000 }, base, 384));
  return { topic: "eco7f/l/" + [...bits.slice(0, 12)].map(x => x.toString(16).padStart(2, "0")).join(""), key: await crypto.subtle.importKey("raw", bits.slice(16, 48), "AES-GCM", false, ["encrypt", "decrypt"]) };
}
let frLinkStop = null;
async function frLinkShow(boxId) {
  frLinkStop?.();
  const B = $(typeof boxId === "string" ? boxId : "frLinkBox"); ["frLinkBox", "acLinkBox"].forEach(i => { if ($(i) && $(i) !== B) $(i).innerHTML = ""; });
  const code = Array.from(crypto.getRandomValues(new Uint8Array(8)), x => FR_B32[x & 31]).join("").toUpperCase();
  B.innerHTML = `<div class="fr-code">${code.slice(0, 4)} ${code.slice(4)}</div><div class="cz-hint">Sull'altro dispositivo: Impostazioni → 💻📱 PC e telefono → «Ho un codice» (oppure Amici → Collega un dispositivo). Vale 3 minuti.</div>`;
  const L = await frLinkKey(code.toLowerCase()), bundle = { t: "id", fid: frLs.get("eco-fid", null), alias: FR.alias, set: FR.set, ts: frNow(), acct: acLs(), prof: acProf() };
  phPub(L.topic, await sealWith(L.key, bundle), true);
  const ackT = L.topic + "/ok";
  phSub(ackT, async p => { const j = p?.length ? await openWith(L.key, p) : null; if (j?.t === "ok") { end(); B.innerHTML = `<div class="cz-hint" style="font-size:14px">✅ Collegato! Ora ${esc(String(j.dev || "l'altro dispositivo"))} è «te»: stesso nome, foto, aspetto e amici.</div>`; toast("✅ Dispositivo collegato"); acPublish(); } });
  const t = setTimeout(() => { end(); B.innerHTML = `<div class="cz-hint">Codice scaduto: tocca di nuovo «Mostra il codice».</div>`; }, 180000);
  const end = frLinkStop = () => { clearTimeout(t); phPub(L.topic, new Uint8Array(0), true); phUnsub(ackT); frLinkStop = null; };
}
// «Ho un codice»: una casella qui sotto (prompt() sul PC non esiste)
function frLinkEnter(boxId) {
  frLinkStop?.();
  const B = $(typeof boxId === "string" ? boxId : "frLinkBox"); ["frLinkBox", "acLinkBox"].forEach(i => { if ($(i) && $(i) !== B) $(i).innerHTML = ""; });
  B.innerHTML = `<div class="gpw" style="margin-top:8px"><input class="fr-code-in" maxlength="9" placeholder="Es. G3F9 72G2" autocomplete="off" spellcheck="false" style="text-transform:uppercase;letter-spacing:2px;font-weight:800"><button class="cz-open">Collega</button></div><div class="cz-hint" style="margin-top:6px">Lo vedi sull'altro dispositivo dopo «Mostra il codice» (8 caratteri).</div>`;
  const inp = B.querySelector("input"), go = () => frLinkDo(inp.value, B);
  B.querySelector("button").onclick = go; inp.onkeydown = e => { if (e.key === "Enter") go(); }; setTimeout(() => inp.focus(), 50);
}
async function frLinkDo(typed, B) {
  const code = String(typed || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (code.length !== 8) { toast(code ? "Il codice ha 8 caratteri" : "Scrivi il codice"); return; }
  const mine = frFriends().length;
  if (!confirm(mine ? `Questo dispositivo diventerà «te» come l'altro: avrai i suoi amici (al posto dei ${mine} di qui), il suo nome, la sua foto e il suo aspetto. Continuo?` : "Questo dispositivo diventerà «te» come l'altro: stesso nome, foto, aspetto e amici. Continuo?")) return;
  toast("🔗 Mi collego…");
  const L = await frLinkKey(code); let done = false;
  phSub(L.topic, async p => {
    if (done || !p?.length) return; const j = await openWith(L.key, p); if (j?.t !== "id" || !j.fid?.pub) return;
    done = true; phUnsub(L.topic);
    frLs.set("eco-fid", j.fid); frLs.set("eco-fr", { slots: {}, alias: j.alias || {}, set: j.set || FR.set });
    if (j.prof?.nm) acWriteProf(j.prof);                                     // 💻📱 anche nome, foto e aspetto dell'altro
    frLs.set("eco-acct", { pt: j.acct?.pt || 1, ft: j.acct?.ft || 1 });
    phPub(L.topic + "/ok", await sealWith(L.key, { t: "ok", dev: /Android|iPhone/.test(navigator.userAgent) ? "il telefono" : "il PC", ts: frNow() }), false);
    toast("✅ Collegato! Ricarico Eco…"); setTimeout(() => location.reload(), 1200);
  });
  if (B) B.innerHTML = `<div class="cz-hint" style="font-size:14px">🔗 Mi collego…</div>`;
  setTimeout(() => { if (!done) { phUnsub(L.topic); toast("😕 Codice sbagliato o scaduto"); if (B) B.innerHTML = `<div class="cz-hint">😕 Codice sbagliato o scaduto: chiedine uno nuovo con «Mostra il codice».</div>`; } }, 15000);
}

// ---------- 💻📱 UN ACCOUNT SOLO: i dispositivi collegati (stesso Eco ID) si tengono uguali ----------
// Dall'Eco ID (segreto, ce l'hanno solo i tuoi dispositivi) ricavo una casella cifrata: eco7f/a/<impronta>/<dispositivo>.
// Ognuno ci lascia profilo (nome, aspetto, foto) e impostazioni amici (soprannomi, privacy) con l'ora dell'ultima modifica:
// vince sempre la modifica più recente, in qualunque dispositivo l'hai fatta.
const AC = { topic: "", key: null, devs: frLs.get("eco-acct-devs", {}), sig: "", fsig: "", pubT: 0 };
const acLs = () => frLs.get("eco-acct", { pt: 1, ft: 1 });                 // pt = ultima modifica del profilo · ft = degli amici
const acKind = () => /Android|iPhone|iPad/.test(navigator.userAgent) ? "telefono" : "PC";
function acProf() { return { nm: localStorage.getItem("eco-name") || "", look: localStorage.getItem("eco-look") || "", ph: localStorage.getItem("eco-photo") || "" }; }
const acSigOf = p => p.nm + "|" + p.look + "|" + p.ph.length + p.ph.slice(-48);
const acFrSig = () => JSON.stringify([FR.alias, FR.set, FR.ov, FR.pkTs]);
function acWriteProf(p) {
  if (p.nm) localStorage.setItem("eco-name", String(p.nm).slice(0, 40));
  if (p.look) localStorage.setItem("eco-look", String(p.look).slice(0, 4000));
  if (p.ph && okPhoto(p.ph)) localStorage.setItem("eco-photo", p.ph); else if (!p.ph) localStorage.removeItem("eco-photo");
}
async function acKeys() {
  const d = frLs.get("eco-fid", null)?.priv?.d; if (!d) return false;
  const enc = x => new TextEncoder().encode(x);
  const a = new Uint8Array(await crypto.subtle.digest("SHA-256", enc("eco-account-topic|" + d))), b = await crypto.subtle.digest("SHA-256", enc("eco-account-key|" + d));
  AC.topic = "eco7f/a/" + [...a.slice(0, 12)].map(x => x.toString(16).padStart(2, "0")).join("");
  AC.key = await crypto.subtle.importKey("raw", b, "AES-GCM", false, ["encrypt", "decrypt"]);
  return true;
}
async function acPublish() {
  if (!AC.key) return; AC.pubT = frNow();
  const st = acLs(), p = acProf();
  phPub(`${AC.topic}/${DEV_ID}`, await sealWith(AC.key, { v: 1, dev: DEV_ID, kind: acKind(), seen: frNow(), pt: st.pt, prof: p.nm ? p : null, ft: st.ft, fr: { alias: FR.alias, set: FR.set, ov: FR.ov, pk: FR.pk, pkTs: FR.pkTs } }), true);
}
// cambio qualcosa qui (nome, aspetto, foto, soprannomi, privacy)? → lo segno e lo mando agli altri miei dispositivi
function acTick() {
  if (!AC.key) return;
  const sig = acSigOf(acProf()), fsig = acFrSig(); let ch = false;
  if (sig !== AC.sig) { AC.sig = sig; const st = acLs(); st.pt = frNow(); frLs.set("eco-acct", st); ch = true; }
  if (fsig !== AC.fsig) { AC.fsig = fsig; const st = acLs(); st.ft = frNow(); frLs.set("eco-acct", st); ch = true; }
  if (ch || frNow() - AC.pubT > 30 * 60000) acPublish();      // e ogni mezz'ora "ci sono"
}
async function acGot(p, retained, topic) {
  const dev = topic.split("/").pop(); if (dev === DEV_ID || !p?.length) return;
  const j = await openWith(AC.key, p); if (!j || j.dev !== dev) return;
  AC.devs[dev] = { kind: j.kind === "telefono" ? "telefono" : "PC", seen: +j.seen || 0 }; frLs.set("eco-acct-devs", AC.devs); acPaint();
  const st = acLs();
  if (j.prof?.nm && (+j.pt || 0) > st.pt) {
    acWriteProf(j.prof); st.pt = +j.pt; frLs.set("eco-acct", st); AC.sig = acSigOf(acProf());
    try { window.ecoAcctRefresh?.(); } catch (e) {}
    if (!retained) toast(`💻📱 Profilo aggiornato dal ${AC.devs[dev].kind}`);
  }
  if (j.fr && (+j.ft || 0) > st.ft) {
    FR.alias = j.fr.alias && typeof j.fr.alias === "object" ? j.fr.alias : FR.alias; Object.assign(FR.set, j.fr.set || {});
    if (j.fr.ov && typeof j.fr.ov === "object") FR.ov = j.fr.ov;
    if (typeof j.fr.pk === "string" && (+j.fr.pkTs || 0) > (FR.pkTs || 0)) frSetPk(j.fr.pk, +j.fr.pkTs);
    frSave(); st.ft = +j.ft; frLs.set("eco-acct", st); AC.fsig = acFrSig();
    try { $("frInv").checked = !!FR.set.inv; $("frSong").checked = FR.set.song !== false; $("frJoin").checked = FR.set.join !== false; } catch (e) {}
    frPresPublish(true); frRender();
  }
}
const acAgo = t => { const m = Math.round((frNow() - t) / 60000); return m < 2 ? "adesso" : m < 60 ? `${m} min fa` : m < 1440 ? `${Math.round(m / 60)} h fa` : `${Math.round(m / 1440)} g fa`; };
function acPaint() {
  const el = $("acStatus"); if (!el) return;
  const others = Object.values(AC.devs).filter(d => frNow() - d.seen < 60 * 86400000).sort((a, b) => b.seen - a.seen);
  el.innerHTML = others.length
    ? `✅ <b>Collegato</b>: stesso account su ${others.map(d => `${d.kind === "telefono" ? "📱" : "💻"} ${d.kind} <span style="opacity:.7">(attivo ${acAgo(d.seen)})</span>`).join(", ")} e su questo ${acKind()}. Nome, foto, aspetto e amici restano uguali da soli.`
    : `Collega il ${acKind() === "PC" ? "telefono" : "PC"} per avere <b>un account solo</b>, come in EcoMusic: stesso nome, foto, aspetto e amici, e le chiamate degli amici squillano su tutti e due.`;
}
window.acPaint = acPaint;

// ---------- 📋 link copiato (…/eco/#amico/ECO-… oppure il vecchio eco://amico/ECO-…) ----------
const FR_RE = /(?:eco:\/\/amico\/|\/eco\/#amico\/)(ECO-[A-Z0-9]{5}-[A-Z0-9]{5})/i;
let frClipLast = frLs.get("eco-fr-clip", "");
async function frClipCheck() {
  let t = "";
  try { t = await window.ecoPC?.clipText?.() || (await nativeScreen()?.clipText?.())?.text || ""; } catch (e) {}
  const m = String(t).match(FR_RE); if (!m || m[0] === frClipLast) return;
  frClipLast = m[0]; frLs.set("eco-fr-clip", m[0]);
  const id = frParse(m[1]); if (!id || id === FR.me?.id || frRel(id) === "friend") return;
  if (confirm(`👥 Hai copiato il link amico ${frCode(id)}.\nMandargli la richiesta di amicizia?`)) frAdd(id);
}
// 🔗 aperto da un link toccato (…/eco/#amico/ECO-…): appena Eco è pronta e hai un profilo, ti chiedo se mandare la richiesta
(function frHashOpen() {
  const m = location.hash.match(/^#amico\/(ECO-[A-Z0-9]{5}-[A-Z0-9]{5})/i); if (!m) return;
  const id = frParse(m[1]); try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {} if (!id) return;
  let n = 0; const t = setInterval(() => {
    if (++n > 600) { clearInterval(t); return; }                       // 10 minuti: il tempo di creare il profilo
    if (!FR.me || !localStorage.getItem("eco-name")) return;
    clearInterval(t); if (id === FR.me.id || frRel(id) === "friend") return;
    if (confirm(`👥 Hai aperto il link amico ${frCode(id)}.\nMandargli la richiesta di amicizia?`)) frAdd(id);
  }, 1000);
})();
addEventListener("focus", () => setTimeout(frClipCheck, 400));
document.addEventListener("visibilitychange", () => { if (!document.hidden) setTimeout(frClipCheck, 600); });

// ---------- 🔔 avviso fuori dall'app ----------
function frNotify(title, body) {
  try { if ((document.hidden || !document.hasFocus()) && window.ecoPC && "Notification" in window) { const n = new Notification(title, { body }); n.onclick = () => { window.ecoPC?.show?.(); frOpen(); }; } } catch (e) {}
  try { if (document.hidden) nativeScreen()?.notifyAfk?.({ text: title }); } catch (e) {}
}

// ---------- 🚪 aprire la pagina ----------
let frFrom = "room";
function frOpen(from) { frFrom = from || (S.inCall ? "call" : "room"); show("friends"); frRenderNow(); }
$("frAll").onclick = () => frOpen("room");
$("frBack").onclick = () => { show(frFrom === "call" && S.inCall ? "call" : S.roomKeyActive ? "room" : "login"); try { renderAll(); } catch (e) {} };
$("miFriends").onclick = () => { $("moreSheet").classList.remove("open"); frOpen("call"); };
$("frAddGo").onclick = () => { const v = $("frAddIn").value; const id = frParse(v); frAdd(id); if (id) $("frAddIn").value = ""; };
$("frAddIn").onkeydown = e => { if (e.key === "Enter") $("frAddGo").click(); };
$("frCopy").onclick = async () => {
  const msg = `👋 Aggiungimi su Eco! Tocca il link: ${frLink(FR.me.id)}  (se hai l'app, copialo e apri Eco; oppure scrivi il codice ${frCode(FR.me.id)})`;
  let ok = false; try { await navigator.clipboard.writeText(msg); ok = true; } catch (e) {}
  if (!ok) { try { const ta = document.createElement("textarea"); ta.value = msg; document.body.appendChild(ta); ta.select(); ok = document.execCommand("copy"); ta.remove(); } catch (e) {} }
  frClipLast = frLink(FR.me.id); toast(ok ? "🔗 Link copiato! Incollalo a chi vuoi" : "Il tuo codice: " + frCode(FR.me.id));
};
$("frInv").onchange = e => { FR.set.inv = e.target.checked; frSave(); if (frGroupsUsed().length) frOvChanged(); else frPresPublish(true); toast(FR.set.inv ? "🙈 Sei invisibile: gli amici ti vedono offline" : "🟢 Gli amici ti vedono di nuovo"); };
$("frSong").onchange = e => { FR.set.song = e.target.checked; frSave(); if (frGroupsUsed().length) frOvChanged(); else frPresPublish(true); };
$("frJoin").onchange = e => { FR.set.join = e.target.checked; frSave(); if (frGroupsUsed().length) frOvChanged(); else frPresPublish(true); };
$("frLinkShow").onclick = () => frLinkShow("frLinkBox"); $("frLinkEnter").onclick = () => frLinkEnter("frLinkBox");
$("acLinkShow").onclick = () => frLinkShow("acLinkBox"); $("acLinkEnter").onclick = () => frLinkEnter("acLinkBox");
for (const id of ["frHome", "frReqs", "frList", "frCallers", "frSugg"]) $(id).addEventListener("click", frClick);
// le due schede nella stanza: Amici | In questa stanza
$("frTabs").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return; FR.tab = b.dataset.t;
  $("frTabs").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
  $("frBox").classList.toggle("hidden", FR.tab !== "fr"); $("friendList").classList.toggle("hidden", FR.tab === "fr");
  frLs.set("eco-fr-tab", FR.tab);
});
if (frLs.get("eco-fr-tab", "fr") === "room") $("frTabs").querySelector('[data-t="room"]').click();

// ---------- ▶ avvio ----------
(async () => {
  try { await frIdentity(); } catch (e) { log?.("amici: niente Eco ID (" + e.message + ")"); return; }
  phStart();
  phSub(`eco7f/s/${FR.me.id}/+`, frOnSlot);                 // chi mi scrive
  phSub(`eco7f/s/+/${FR.me.id}`, frOnSlot);                 // cosa ho scritto io (anche dai miei altri dispositivi)
  phSub(`eco7f/r/${FR.me.id}/+`, async (p, ret, topic) => { // un amico mi chiama
    const from = topic.split("/").pop(); if (frRel(from) !== "friend") return;
    onRing({ key: await frPairKey(FR.slots[from].pub) }, p, ret);
  });
  const card = async () => phPub(FR_T.card(FR.me.id), new TextEncoder().encode(JSON.stringify({ v: 1, pub: FR.me.pubB, nm: frName(), ts: frNow() })), true);
  // appena una bacheca è collegata (e ogni volta che si ricollega): biglietto, le mie caselle, il mio stato
  let upT = 0;
  window.frUp = () => { clearTimeout(upT); upT = setTimeout(async () => {
    card();
    for (const id of Object.keys(FR.slots)) { const s = FR.slots[id]; if (s.out && s.pub) phPub(FR_T.slot(id, FR.me.id), await frPackSlot(s.pub, s.out), true); }
    frPresPublish(true);
  }, 400); };
  if (PH.mq.some(m => m.ok)) frUp();
  setInterval(card, 30 * 60000);
  for (const id of Object.keys(FR.slots)) if (frRel(id) === "friend") frWatch(id);
  setInterval(() => frPresPublish(), 20000);                 // cambia qualcosa? lo dico; e ogni minuto "ci sono"
  setInterval(frRender, 30000);                              // "visto X min fa" si aggiorna
  addEventListener("beforeunload", async () => { try { phPub(FR_T.pres(FR.me.id, DEV_ID), await sealWith(await frPresKey(FR.pk), { off: 1, ts: frNow() }), true); for (const g of frGroupsUsed()) phPub(FR_T.pres(FR.me.id, DEV_ID + "~" + g), await sealWith(await frPresKey(await frGroupPk(g)), { off: 1, ts: frNow() }), true); } catch (e) {} });
  frRender(); setTimeout(frClipCheck, 4000);
  if (await acKeys()) { AC.sig = acSigOf(acProf()); AC.fsig = acFrSig(); phSub(`${AC.topic}/+`, acGot); setTimeout(acPublish, 3000); setInterval(acTick, 2500); acPaint(); }
  if (S.name && myNum()) myNumPublish();                     // il biglietto del numero ora porta anche l'Eco ID
})();
// quando cambio stanza / entro o esco dalla chiamata: aggiorno subito lo stato
setInterval(() => { const k = (S.inCall ? 1 : 0) + "|" + S.password + "|" + S.roomKeyActive; if (k !== FR.lastWhere) { FR.lastWhere = k; frPresPublish(true); frRender(); } }, 1500);
