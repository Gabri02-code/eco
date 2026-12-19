/* ================= 🎧 EcoMusic =================
   • CATALOGO: Deezer (gratis, senza account): copertine, titoli puliti, artisti e feat.
   • CANZONE INTERA: la cerco su YouTube (lo fa il "motore" di Eco sul PC / Android sul telefono) e la suono col lettore di YouTube.
     Se YouTube non si raggiunge: anteprima di 30 secondi di Deezer.
   • Niente pubblicità di EcoMusic, niente account, niente abbonamento. */
"use strict";
const EM_VERSION = "0.35";
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = s => { s = Math.max(0, Math.floor(+s || 0)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
const ls = { get: (k, d) => { try { const v = localStorage.getItem("em-" + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }, set: (k, v) => { try { localStorage.setItem("em-" + k, JSON.stringify(v)); } catch (e) {} } };
if (window.ecoPC) document.documentElement.classList.add("pc");
function toast(t) { const el = $("toast"); el.textContent = t; el.classList.add("on"); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove("on"), 2600); }

const EM = { q: [], qi: -1, from: "", cur: null, src: "", playing: false, shuffle: ls.get("shuf", false), repeat: ls.get("rep", 0), vol: ls.get("vol", 0.8),
  yt: null, ytReady: false, recent: ls.get("recent", []), ytCache: ls.get("ytc2", {}), mode: "song", seq: 0,
  likedT: ls.get("likedT", []), likedA: ls.get("likedA", []), pls: ls.get("pls", []), lyr: null, lyrFor: "", tab: "queue", view: "home", list: null };

/* ---------- 📚 CATALOGO (Deezer) ----------
   Uso il "JSONP" di Deezer: funziona in Eco PC, sul telefono e anche in un browser normale, senza permessi speciali. */
let dzN = 0;
function dz(path, params = {}) {
  return new Promise((ok, no) => {
    const cb = "__dz" + (++dzN) + "_" + Date.now().toString(36), s = document.createElement("script");
    const qs = new URLSearchParams({ ...params, output: "jsonp", callback: cb });
    const end = () => { delete window[cb]; s.remove(); clearTimeout(t); };
    const t = setTimeout(() => { end(); no(new Error("Deezer non risponde")); }, 12000);
    window[cb] = j => { end(); j?.error ? no(new Error(j.error.message || "errore")) : ok(j); };
    s.onerror = () => { end(); no(new Error("Deezer non raggiungibile")); };
    s.src = `https://api.deezer.com/${path}?${qs}`;
    document.head.appendChild(s);
  });
}
// "Titolo (feat. A & B) [Remix]" → titolo pulito + artisti ospiti
function splitFeat(title) {
  const feats = []; let t = String(title || "");
  t = t.replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with|con)\s+([^\)\]]+)[\)\]]/gi, (m, who) => { feats.push(...who.split(/\s*(?:,|&| e | x | and )\s*/i)); return ""; });
  t = t.replace(/\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$/i, (m, who) => { feats.push(...who.split(/\s*(?:,|&| e | x | and )\s*/i)); return ""; });
  return { title: t.trim() || String(title || ""), feats: feats.map(s => s.trim()).filter(Boolean) };
}
function dzTrack(t) {
  if (!t || !t.id || t.readable === false) return null;
  const sp = splitFeat(t.title || t.title_short);
  const main = t.artist?.name || "";
  const contrib = (t.contributors || []).map(c => c.name).filter(n => n && n !== main);
  const feats = [...new Set([...sp.feats, ...contrib])].filter(n => n.toLowerCase() !== main.toLowerCase());
  return { id: "dz" + t.id, dz: t.id, title: sp.title, artist: main, artistId: t.artist?.id || 0, feats, album: t.album?.title || "",
    cover: t.album?.cover_xl || t.album?.cover_big || t.album?.cover_medium || "", coverS: t.album?.cover_medium || t.album?.cover_small || "",
    dur: +t.duration || 0, preview: t.preview || "", explicit: !!t.explicit_lyrics };
}
const artistsText = t => t.artist + (t.feats?.length ? ", " + t.feats.join(", ") : "");

/* ---------- 🔎 YouTube: trovo la canzone intera ---------- */
const ytCb = {}; let ytN = 0;
window.__emYT = (id, txt) => { const f = ytCb[id]; if (f) { delete ytCb[id]; f(txt); } };
async function ytSearchRaw(query) {
  if (window.EcoMusicNative?.ytSearch) return new Promise(ok => {      // 📱 app EcoMusic sul telefono
    const id = ++ytN, end = txt => { try { ok(txt ? JSON.parse(txt) : null); } catch (e) { ok(null); } };
    ytCb[id] = end; setTimeout(() => { if (ytCb[id]) { delete ytCb[id]; ok(null); } }, 20000);
    EcoMusicNative.ytSearch(query, id);
  });
  if (window.ecoPC?.ytSearch) { const txt = await window.ecoPC.ytSearch({ query }); return txt ? JSON.parse(txt) : null; }
  const CH = window.Capacitor?.Plugins?.CapacitorHttp;
  if (CH) {
    const r = await CH.request({ url: "https://www.youtube.com/youtubei/v1/search?prettyPrint=false", method: "POST", headers: { "Content-Type": "application/json" },
      data: { context: { client: { clientName: "WEB", clientVersion: "2.20251120.01.00", hl: "it", gl: "IT" } }, query } });
    return r?.status === 200 ? (typeof r.data === "string" ? JSON.parse(r.data) : r.data) : null;
  }
  return null;                                     // in un browser normale non posso cercare su YouTube
}
// 📝 altre richieste a YouTube fatte dal telefono/PC (la pagina da sola non può): "player" (per i sottotitoli) e "tt" (i sottotitoli)
function ytReq(kind, arg) {
  if (window.EcoMusicNative?.ytReq) return new Promise(ok => { const id = ++ytN; ytCb[id] = txt => ok(txt || ""); setTimeout(() => { if (ytCb[id]) { delete ytCb[id]; ok(""); } }, 20000); EcoMusicNative.ytReq(kind, arg, id); });
  if (window.ecoPC?.ytReq) return window.ecoPC.ytReq({ kind, arg }).then(x => x || "").catch(() => "");
  return Promise.resolve("");
}
const canYT = () => !!(window.EcoMusicNative?.ytSearch || window.ecoPC?.ytSearch || window.Capacitor?.Plugins?.CapacitorHttp);
function ytParse(j) {
  const out = [], txt = t => t?.simpleText || (t?.runs || []).map(r => r.text).join("") || "";
  const secs = s => String(s || "").split(":").reduce((a, b) => a * 60 + (+b || 0), 0);
  const walk = o => { if (!o || typeof o !== "object") return; if (Array.isArray(o)) return o.forEach(walk);
    if (o.videoRenderer?.videoId) { const v = o.videoRenderer; out.push({ id: v.videoId, t: txt(v.title), c: txt(v.ownerText || v.longBylineText), len: secs(txt(v.lengthText)), live: !v.lengthText }); return; }
    for (const k in o) walk(o[k]); };
  walk(j?.contents || j); return out;
}
const norm = s => String(s || "").toLowerCase().replace(/@/g, "a").replace(/\$/g, "s").replace(/€/g, "e").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const tight = s => norm(s).replace(/ /g, "");      // "okk@pp@" → "okkappa", "tha Supreme" → "thasupreme"
// scelgo il video giusto: DEVE esserci il titolo E l'artista (nel titolo o nel canale), poi durata, canale "- Topic", niente cover/live/remix
// 🔞 il titolo senza parolacce (per la ricerca di riserva)
const YT_SWEAR = /\b(f+u+c+k+\w*|f\*+c?k|sh[i*]t+\w*|b[i*]tch\w*|n[i*]gg[ae]\w*|cazz\w*|merd\w*|putt?an\w*|troi\w*|stronz\w*|fott\w*|vaffanc\w*)\b/gi;
const ytClean = title => norm(String(title || "").replace(YT_SWEAR, " "));
// 🔎 i titoli su YouTube a volte hanno le parolacce con l'asterisco ("f*ck 3x"): le rimetto come su Deezer
function ytUncensor(raw, title) {
  let s = String(raw || ""); if (!s.includes("*")) return s;
  for (const w of norm(title).split(" ")) {
    if (w.length < 3) continue;
    const mid = w.slice(1, -1).split("").map(c => `[${c}*]`).join("");
    s = s.replace(new RegExp(`(^|[^a-z0-9])${w[0]}${mid}\\*?${w.slice(-1)}(?=$|[^a-z0-9])`, "gi"), (m, pre) => pre + w);
  }
  return s;
}
// 🎤 artisti che su YouTube usano un altro nome (o un nome accorciato): "thasup" = "tha Supreme"
const ART_ALIAS = { thasupreme: ["thasup"], machinegunkelly: ["mgk"], sferaebbasta: ["sferaebbasta"], ilovemakonnen: ["makonnen"] };
function artIn(a, vC, vT) {
  if (vC.includes(a) || vT.includes(a)) return true;
  if ((ART_ALIAS[a] || []).some(x => vC.includes(x) || vT.includes(x))) return true;
  // il canale si chiama come l'inizio del nome dell'artista (almeno 5 lettere e più di metà nome): "thasup - Topic" → "thasup"
  const ch = vC.replace(/(topic|vevo|official|ufficiale|music)+$/, "");
  return ch.length >= 5 && a.startsWith(ch) && ch.length / a.length >= 0.55;
}
function ytPick(t, vids) {
  const tt = norm(t.title), tT = tight(t.title), arts = [t.artist, ...(t.feats || [])].map(tight).filter(a => a.length > 1);
  const bad = /\b(live|cover|karaoke|instrumental|strumentale|8d|slowed|reverb|nightcore|sped up|speed up|reaction|tutorial|remix|acoustic|acustica|piano|parody|parodia|mashup|bass boosted|type beat|fanmade|fan made|versione)\b/;
  let best = null, bs = -1e9;
  for (const v of vids) {
    if (v.live || !v.len) continue;
    const vt = norm(ytUncensor(v.t, t.title)), vT = vt.replace(/ /g, ""), vC = tight(v.c); let s = 0;
    // 1) il titolo deve esserci
    const words = tt.split(" ").filter(w => w.length > 1), hit = words.filter(w => vt.includes(w)).length;
    if (tT && vT.includes(tT)) s += 25; else if (words.length && hit / words.length >= 0.7) s += 8; else continue;
    // 2) e anche l'artista: niente canzoni con lo stesso nome cantate da altri
    const main = arts[0] && artIn(arts[0], vC, vT);
    const feat = arts.slice(1).some(a => artIn(a, vC, vT));
    if (main) s += 20; else if (feat) s += 8; else continue;
    if (/ topic$/.test(norm(v.c))) s += 18;          // "tha Supreme - Topic" = l'audio ufficiale
    if (/vevo$/.test(vC)) s += 8;
    if (t.dur) { const d = Math.abs(v.len - t.dur); s += d <= 2 ? 40 : d <= 6 ? 25 : d <= 15 ? 5 : -40; }
    if (/official audio|audio ufficiale|official music video|videoclip ufficiale|official video/.test(vt)) s += 8;
    const b = vt.match(bad); if (b && !norm(t.title + " " + t.album).includes(b[1])) continue;
    if (s > bs) { bs = s; best = v; }
  }
  return bs > 20 ? best : null;
}
// 🎬 il VIDEOCLIP UFFICIALE (per "Video"): caricato dall'artista o da VEVO, e lungo QUANTO la canzone (±2 s),
// così il video va a tempo con la musica. Niente "visualizer", "lyrics", audio o video di altri.
EM.vidCache = ls.get("vidc", {});
// ⚙️ impostazioni di EcoMusic
const SET_DEF = { lowq: false, blur: true, fade: true, radio: true, wrapped: true, anim: true };
EM.set = { ...SET_DEF, ...ls.get("set", {}) };
function setApply() {
  const c = document.body.classList; c.toggle("noblur", !EM.set.blur); c.toggle("lessanim", !EM.set.anim); c.toggle("lowq", !!EM.set.lowq);
  const n = document.querySelector(".np-vidnote .n"); if (n) n.textContent = EM.set.lowq ? "📶 Risparmio dati: niente video" : "🎬 Nessun video ufficiale lungo come la canzone";
}
function vidPick(t, vids) {
  if (!t.dur) return null;
  const tT = tight(t.title), words = norm(t.title).split(" ").filter(w => w.length > 1), arts = [t.artist, ...(t.feats || [])].map(tight).filter(a => a.length > 1);
  const bad = /\b(live|cover|karaoke|instrumental|strumentale|lyric|lyrics|testo|visualizer|visualiser|audio|8d|slowed|reverb|nightcore|sped up|reaction|remix|acoustic|piano|parody|mashup|fanmade|fan made|loop|1 hour|extended)\b/;
  let best = null, bs = -1e9;
  for (const v of vids) {
    if (v.live || !v.len || Math.abs(v.len - t.dur) > 2) continue;                      // stessa durata, o niente
    const vt = norm(ytUncensor(v.t, t.title)), vT = vt.replace(/ /g, ""), vC = tight(v.c);
    if (/ topic$/.test(norm(v.c))) continue;                                           // "- Topic" = solo la copertina ferma
    if (!(tT && vT.includes(tT)) && !(words.length && words.filter(w => vt.includes(w)).length / words.length >= 0.8)) continue;
    const b = vt.match(bad); if (b && !norm(t.title + " " + t.album).includes(b[1])) continue;
    const official = /official (music )?video|videoclip|video ufficiale|official mv|\bmv\b/.test(vt);
    const artCh = arts.some(a => vC.includes(a) || (vC.length > 2 && a.includes(vC)) || (ART_ALIAS[a] || []).some(x => vC.includes(x))) || /vevo$/.test(vC);  // il canale dell'artista (o VEVO)
    if (!artCh && !official) continue; if (!artCh && !arts.some(a => vT.includes(a))) continue;
    const sc = (artCh ? 30 : 0) + (official ? 25 : 0) + (/vevo$/.test(vC) ? 5 : 0) - Math.abs(v.len - t.dur) * 3;
    if (sc > bs) { bs = sc; best = v; }
  }
  return bs >= 25 ? best : null;
}
async function vidFind(t) {
  if (EM.set.lowq) return "";                                            // 📶 risparmio dati: niente video
  if (t.id in EM.vidCache) return EM.vidCache[t.id];
  if (!canYT() || !t.dur) return "";
  let v = null;
  for (const q of [`${t.artist} ${t.title} official video`, `${t.artist} ${t.title} videoclip`]) { const j = await ytSearchRaw(q); v = j && vidPick(t, ytParse(j)); if (v) break; }
  EM.vidCache[t.id] = v?.id || ""; const k = Object.keys(EM.vidCache); if (k.length > 400) delete EM.vidCache[k[0]]; ls.set("vidc", EM.vidCache);
  log(`🎬 video ufficiale di «${t.title}»: ${v ? v.id + " (" + v.c + ", " + v.len + " s)" : "nessuno con la stessa durata"}`);
  return v?.id || "";
}
// 🎬 "Video": la MUSICA resta sempre quella di EcoMusic (il lettore audio); il videoclip ufficiale gira in un secondo lettore, MUTO,
// che segue la musica (play, pausa, salti). Così il testo, il tempo e le transizioni contano sulla canzone e non sull'audio del video
// (intro parlate, effetti, versioni censurate…).
const isOffVid = () => !!(EM.cur && EM.yvId && EM.yvReady && EM.vidCache[EM.cur.id] === EM.yvId);
function vidPlayer() {
  if (EM.yv) return EM.yv;
  return EM.yv = ytApi().then(() => new Promise(ok => {
    const vars = { controls: 0, disablekb: 1, playsinline: 1, rel: 0, iv_load_policy: 3, modestbranding: 1, fs: 0, mute: 1 };
    if (/^https?:/.test(location.origin)) vars.origin = location.origin;
    const p = new YT.Player("ytVid", { width: "100%", height: "100%", playerVars: vars, events: {
      onReady: () => { try { p.mute(); } catch (e) {} EM.yvP = p; ok(p); },
      onStateChange: e => { if (e.data === 1 && !EM.yvReady && EM.yvId) { EM.yvReady = true; vidSync(true); placeVideo(); } },
      onError: e => { const t = EM.cur; if (t && EM.yvId && EM.vidCache[t.id] === EM.yvId) { log(`🎬 il video ufficiale di «${t.title}» non si può vedere (${e?.data}): resta la copertina`); EM.vidCache[t.id] = ""; ls.set("vidc", EM.vidCache); } vidStop(); placeVideo(); },
    } });
  }));
}
function vidStop() { EM.yvId = ""; EM.yvReady = false; try { EM.yvP?.stopVideo?.(); } catch (e) {} }
// tiene il video attaccato alla musica: stesso punto (scarto massimo ~0,3 s) e stesso play/pausa
function vidSync(force) {
  const p = EM.yvP; if (!p || !EM.yvId || !EM.yvReady) return;
  try {
    if (!$("np").classList.contains("open")) { if (p.getPlayerState?.() === 1) p.pauseVideo(); EM.yvAway = true; return; }   // schermata chiusa: il video si ferma (niente dati sprecati)
    if (EM.yvAway) { EM.yvAway = false; force = true; }
    const want = curTime(), st = p.getPlayerState?.();
    if (EM.playing && EM.src === "yt") { if (st !== 1 && st !== 3) p.playVideo(); } else if (st === 1) p.pauseVideo();
    const d = (p.getCurrentTime?.() || 0) - want;
    if (force || Math.abs(d) > 0.3) p.seekTo(Math.max(0, want + (EM.playing ? 0.12 : 0)), true);
  } catch (e) {}
}
setInterval(() => { if (EM.yvId) vidSync(false); }, 500);
async function vidApply() {
  const t = EM.cur;
  if (EM.mode !== "video" || !t || EM.src !== "yt") { vidStop(); placeVideo(); return; }
  if (!(t.id in EM.vidCache)) { $("np").classList.add("vidwait"); placeVideo(); }
  const seq = EM.seq, v = await vidFind(t); $("np").classList.remove("vidwait");
  if (seq !== EM.seq || EM.cur !== t || EM.mode !== "video") { placeVideo(); return; }
  if (!v) { vidStop(); placeVideo(); return; }
  if (v !== EM.yvId) {
    let p; try { p = await vidPlayer(); } catch (e) { placeVideo(); return; }
    if (seq !== EM.seq || EM.cur !== t || EM.mode !== "video") return;
    EM.yvId = v; EM.yvReady = false;
    try { p.mute(); p.loadVideoById(v, Math.max(0, curTime())); } catch (e) {}
  } else vidSync(true);
  placeVideo();
}
EM.ytLen = ls.get("ytlen", {});      // quanto dura il video di YouTube scelto (serve per scegliere il testo giusto)
const ytFindNow = {};
function ytFind(t) { if (EM.ytCache[t.id]) return Promise.resolve(EM.ytCache[t.id]); return ytFindNow[t.id] || (ytFindNow[t.id] = ytFind0(t).finally(() => delete ytFindNow[t.id])); }
async function ytFind0(t) {
  const qs = [`${t.artist} ${t.title} ${t.feats.slice(0, 1).join(" ")} audio`.trim(), `${t.artist} - ${t.title}`];
  // 🔞 con le parolacce YouTube (senza account) a volte non risponde: riprovo senza, aggiungendo l'album perché sia la canzone giusta
  const clean = ytClean(t.title);
  if (clean !== norm(t.title) && clean.length >= 2) qs.push(`${t.artist} ${clean} ${t.album || ""}`.trim());
  for (const al of ART_ALIAS[tight(t.artist)] || []) qs.push(`${al} ${t.title}`, ...(clean !== norm(t.title) ? [`${al} ${clean}`] : []));
  let v = null;
  const seen = [], how = [];
  let vi = -1;
  for (const [i, q] of qs.entries()) { const j = await ytSearchRaw(q); const L = j ? ytParse(j) : []; how.push(`"${q}" → ${j ? L.length + " risultati" : "nessuna risposta"}`); seen.push(...L.slice(0, 5)); v = j && ytPick(t, L); if (v) { vi = i; break; } }
  // 🔍 non l'ho trovata: scrivo nel registro cosa c'era su YouTube (per capire perché l'ho scartata)
  if (!v) log(`🔍 «${t.title}» di ${t.artist} (${t.dur || "?"} s) · ricerche: ${how.join(" · ")} · su YouTube c'era: ${seen.length ? seen.slice(0, 8).map(x => `"${x.t}" [${x.c}, ${x.len || "?"} s${x.live ? ", live" : ""}]`).join(" | ") : "niente"}`);
  else if (vi >= 2) log(`🔎 «${t.title}» trovata con la ricerca di riserva: "${qs[vi]}"`);
  if (v) { EM.ytCache[t.id] = v.id; const k = Object.keys(EM.ytCache); if (k.length > 400) delete EM.ytCache[k[0]]; ls.set("ytc2", EM.ytCache);
    if (v.len) { EM.ytLen[t.id] = v.len; const kl = Object.keys(EM.ytLen); if (kl.length > 400) delete EM.ytLen[kl[0]]; ls.set("ytlen", EM.ytLen); } }
  return v?.id || "";
}
let ytLoading = null;
function ytApi() {
  if (window.YT?.Player) return Promise.resolve();
  return ytLoading ||= new Promise((ok, no) => {
    window.onYouTubeIframeAPIReady = () => ok();
    const s = document.createElement("script"); s.src = "https://www.youtube.com/iframe_api"; s.onerror = () => { ytLoading = null; no(new Error("YouTube non risponde")); };
    document.head.appendChild(s); setTimeout(() => { if (!window.YT?.Player) { ytLoading = null; no(new Error("YouTube non risponde")); } }, 15000);
  });
}
async function ytPlayer() {
  if (EM.yt) return EM.yt;
  await ytApi();
  return EM.yt = await new Promise(ok => {
    const vars = { controls: 0, disablekb: 1, playsinline: 1, rel: 0, iv_load_policy: 3, modestbranding: 1, fs: 0 };
    if (/^https?:/.test(location.origin)) vars.origin = location.origin;
    const p = new YT.Player("ytPlayer", { width: "100%", height: "100%", playerVars: vars, events: {
      onReady: () => { p.setVolume(Math.round(EM.vol * 100)); ok(p); },
      onStateChange: e => { if (EM.src !== "yt") return; if (e.data === 0) onEnded(); else if (e.data === 1) { if (EM.startAt) { const a = EM.startAt; EM.startAt = 0; EM.yt.seekTo(a, true); EM.hold = { t: a, at: performance.now() }; }
          if (EM.pauseOnStart) { EM.pauseOnStart = false; EM.yt.pauseVideo(); fadeTok++; EM.fadeMul = 1; EM.fadeIn = 0; applyVol(); return; }
          setPlaying(true); } else if (e.data === 2) setPlaying(false); },
      onError: e => { if (EM.src === "yt" && EM.cur) { log(`YouTube errore ${e?.data} su «${EM.cur.title}»: passo all'anteprima`); delete EM.ytCache[EM.cur.id]; playPreview(EM.cur, true); } },
    } });
  });
}
function log(t) { try { console.log("[EcoMusic] " + t); } catch (e) {} }
setTimeout(() => log(`EcoMusic ${EM_VERSION} avviata`), 0);
addEventListener("error", e => log("ERRORE " + (e.message || e) + " @" + (e.lineno || "?")));
addEventListener("unhandledrejection", e => log("ERRORE (promessa) " + (e.reason?.message || e.reason)));

/* ---------- ▶ IL LETTORE ---------- */
const pv = $("pv");
pv.volume = EM.vol;
pv.addEventListener("ended", () => { if (EM.src === "pv") onEnded(); });
pv.addEventListener("play", () => { if (EM.src === "pv") setPlaying(true); });
pv.addEventListener("pause", () => { if (EM.src === "pv") setPlaying(false); });
function stopAll() { try { pv.pause(); } catch (e) {} try { EM.yt?.stopVideo?.(); } catch (e) {} }
// 📱 sul telefono: tocchi una canzone → si apre SUBITO la sua schermata (copertina, titolo, schede)
const touchUI = () => document.documentElement.classList.contains("app") || matchMedia("(hover: none)").matches;
function pickTrack(t, list, from) { playTrack(t, list, from); if (touchUI()) openNp(); }
async function playTrack(t, list, from, opt = {}) {
  if (!t) return;
  // cambi canzone tu (non finisce da sola): la vecchia sfuma e la nuova entra piano
  const smooth = !opt.noFade && EM.set.fade !== false && EM.playing && EM.cur && Date.now() - (EM.endAt || 0) > 2500;
  if (list) { EM.q = list.slice(); EM.qi = Math.max(0, EM.q.findIndex(x => x.id === t.id)); EM.from = from || ""; EM.loop = isMyList(EM.from); EM.qScroll = ""; if (EM.shuffle) shuffleQueue(); }
  const seq = ++EM.seq;
  EM.cur = t; paintNow(); remember(t);
  if (smooth) { await fadeTo(0, 220); if (seq !== EM.seq) return; }
  EM.src = ""; setPlaying(false); stopAll();
  if (opt.fadeIn || smooth) { EM.fadeIn = opt.fadeIn || 450; fadeTok++; EM.fadeMul = 0; } else if (!opt.keepFade) { fadeTok++; EM.fadeMul = 1; EM.fadeIn = 0; }
  if (opt.startAt != null) EM.startAt = Math.max(0.01, opt.startAt);
  EM.pauseOnStart = !!opt.paused;
  $("npSrc").innerHTML = `<span class="spin"></span>Cerco la canzone intera…`;
  // completo gli artisti (feat) con la scheda della canzone, se non li ho già
  if (!t.full && t.dz) dz("track/" + t.dz).then(j => { const n = dzTrack(j); if (n && EM.cur?.id === t.id) { t.feats = n.feats; t.full = true; if (!t.dur) t.dur = n.dur; paintNow(); } }).catch(() => {});
  // 📥 c'è il suo file nella cartella Offline? Suono quello (anche senza internet)
  const lf = offFileFor(t);
  if (lf) {
    EM.src = "pv"; pv.src = lf.url; applyVol();
    // il punto da cui partire (Wrapped, amico) appena il file dice quanto è lungo
    const at = EM.startAt; EM.startAt = 0; if (at) pv.addEventListener("loadedmetadata", () => { if (seq === EM.seq) try { pv.currentTime = at; } catch (e) {} }, { once: true });
    if (EM.pauseOnStart) { EM.pauseOnStart = false; fadeTok++; EM.fadeMul = 1; EM.fadeIn = 0; applyVol(); pv.preload = "auto"; pv.load(); setPlaying(false); }
    else pv.play().catch(() => setPlaying(false));
    pv.onerror = () => { if (seq === EM.seq && EM.src === "pv" && pv.src === lf.url) { log("file offline non leggibile: " + lf.name); toast("😕 Non riesco a leggere il file: la cerco online"); EM.offF = EM.offF.filter(f => f !== lf); playTrack(t, null, null, { noFade: true }); } };
    $("npSrc").innerHTML = `<b>●</b> Offline · dal tuo ${window.ecoPC ? "PC" : "telefono"}`; log(`▶ «${t.title}» → file offline ${lf.name}`); placeVideo(); return;
  }
  pv.onerror = null;
  let vid = "";
  if (EM.yvId) { vidStop(); placeVideo(); }                                  // il video della canzone di prima via
  if (canYT()) { try { vid = await ytFind(t); } catch (e) { log("ricerca YouTube fallita: " + e.message); } }
  log(`▶ «${t.title}» di ${t.artist} → ${vid ? "YouTube " + vid : canYT() ? "non trovata su YouTube, anteprima" : "anteprima (YouTube non disponibile qui)"}`);
  if (seq !== EM.seq) return;
  if (vid) {
    try {
      const p = await ytPlayer(); if (seq !== EM.seq) return;
      EM.src = "yt"; EM.ytVid = vid; p.loadVideoById(vid); applyVol();
      $("npSrc").innerHTML = `<b>●</b> Canzone intera`; if (EM.mode === "video") vidApply(); else placeVideo(); return;
    } catch (e) { log("YouTube non disponibile: " + e.message); }
  }
  playPreview(t, false);
}
function playPreview(t, afterErr) {
  if (!t.preview) { $("npSrc").textContent = "😕 Questa canzone non si riesce a sentire"; toast("😕 Non trovo questa canzone: passo alla prossima"); setTimeout(() => next(true), 1200); return; }
  EM.src = "pv"; try { EM.yt?.stopVideo?.(); } catch (e) {}
  pv.src = t.preview; pv.currentTime = 0; applyVol(); pv.play().catch(() => setPlaying(false));
  $("npSrc").textContent = canYT() ? (afterErr ? "Anteprima di 30 s (la canzone intera qui non si può sentire)" : "Anteprima di 30 s") : "Anteprima di 30 s · la canzone intera si sente nell'app EcoMusic";
}
function setPlaying(on) { const ch = EM.playing !== on; EM.playing = on; if (EM.yvId) setTimeout(() => vidSync(false), 0); if (on && EM.fadeIn) { const ms = EM.fadeIn; EM.fadeIn = 0; fadeTo(1, ms); } if (ch) pushState(); document.body.classList.toggle("paused", !on); const ic = on ? ICON.pause : ICON.play; $("bPlay").innerHTML = ic; $("nPlay").innerHTML = ic; try { navigator.mediaSession.playbackState = on ? "playing" : "paused"; } catch (e) {} }
const ICON = { play: `<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12.5-7.5z"/></svg>`, pause: `<svg viewBox="0 0 24 24"><path d="M6.5 4.5h4v15h-4zM13.5 4.5h4v15h-4z"/></svg>` };
function toggle() {
  if (!EM.cur) return;
  if (EM.src === "yt" && EM.yt) EM.playing ? EM.yt.pauseVideo() : EM.yt.playVideo();
  else if (EM.src === "pv") EM.playing ? pv.pause() : pv.play().catch(() => {});
}
function rawTime() { return EM.src === "yt" ? (EM.yt?.getCurrentTime?.() || 0) : EM.src === "pv" ? pv.currentTime || 0 : 0; }
// dopo un salto (testo, barra) YouTube sul telefono ci mette un attimo: intanto mi fido del punto dove hai toccato
function curTime() {
  const r = rawTime(), h = EM.hold;
  if (h) { const exp = h.t + (EM.playing ? (performance.now() - h.at) / 1000 : 0);
    if (Math.abs(r - exp) < 1.5 || performance.now() - h.at > 4000) EM.hold = null; else return exp; }
  return r;
}
function curDur() { return EM.src === "yt" ? (EM.yt?.getDuration?.() || EM.cur?.dur || 0) : EM.src === "pv" ? (pv.duration || EM.cur?.dur || 30) : (EM.cur?.dur || 0); }
function seek(s) { EM.hold = EM.src === "yt" && touchUI() ? { t: s, at: performance.now() } : null; if (EM.src === "yt") EM.yt?.seekTo(s, true); else if (EM.src === "pv") pv.currentTime = s; setTimeout(pushState, 300); if (EM.yvId) setTimeout(() => vidSync(true), 150); }
function next(auto) {
  if (!EM.q.length) return;
  if (EM.repeat === 2 && auto) { seek(0); toggle(); if (!EM.playing) toggle(); return; }
  let i = EM.qi + 1;
  if (i >= EM.q.length) { if (EM.repeat === 1 || EM.loop) i = 0; else { if (EM.set.radio === false) { setPlaying(false); try { stopAll(); } catch (e) {} return; } autoRadio(); return; } }
  EM.qi = i; playTrack(EM.q[i]);
}
function prev() { if (curTime() > 3 || EM.qi <= 0) { seek(0); return; } EM.qi--; playTrack(EM.q[EM.qi]); }
function onEnded() { EM.endAt = Date.now(); next(true); }
// le tue liste (Brani che ti piacciono, le tue playlist): finite, ricominciano da capo (restano le TUE canzoni)
const isMyList = f => f === "Brani che ti piacciono" || f === "Le tue canzoni Offline" || EM.pls.some(p => p.name === f);
function setVol(v) { EM.vol = Math.max(0, Math.min(1, v)); applyVol(); ls.set("vol", EM.vol); $("volFill").style.width = EM.vol * 100 + "%"; }
// 🔉 dissolvenze: il volume vero = volume scelto × fadeMul (0…1). Uso setTimeout: funziona anche ad app chiusa
EM.fadeMul = 1; let fadeTok = 0;
function applyVol() { const v = Math.max(0, Math.min(1, EM.vol * EM.fadeMul)); pv.volume = v; try { EM.yt?.setVolume(Math.round(v * 100)); } catch (e) {} }
function fadeTo(m, ms) {
  const tok = ++fadeTok, from = EM.fadeMul, t0 = performance.now();
  return new Promise(ok => { const f = () => { if (tok !== fadeTok) return ok(); const k = ms ? Math.min(1, (performance.now() - t0) / ms) : 1; EM.fadeMul = from + (m - from) * k; applyVol(); if (k < 1) setTimeout(f, 25); else ok(); }; f(); });
}
function shuffleQueue() { const cur = EM.q[EM.qi]; const rest = EM.q.filter((x, i) => i !== EM.qi); for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; } EM.q = cur ? [cur, ...rest] : rest; EM.qi = 0; }
function remember(t) { EM.recent = [t, ...EM.recent.filter(x => x.id !== t.id)].slice(0, 24); ls.set("recent", EM.recent); paintRecent(); }

/* ---------- 🖼 disegno ---------- */
function paintNow() {
  const t = EM.cur; if (!t) return;
  $("bar").classList.remove("empty");
  $("barCover").src = t.coverS || t.cover; $("barTitle").textContent = t.title; $("barArtists").textContent = artistsText(t);
  // copertina subito: prima quella piccola (già scaricata per la lista), poi appena arriva quella grande la sostituisco
  const big = EM.set.lowq ? (t.coverS || t.cover) : (t.cover || t.coverS), small = t.coverS || t.cover;   // 📶 risparmio dati: copertina piccola
  if ($("npCover").dataset.for !== t.id) {   // (col video sopra la copertina invisibile non "sboccia": non deve riapparire)
    $("npCover").dataset.for = t.id; $("npCover").src = small;
    for (const [id, cl] of [["npCoverBox", "pop-in"], ["npTitle", "rise-in"], ["npArtists", "rise-in"]]) { if (id === "npCoverBox" && $("np").classList.contains("vid")) continue; const e = $(id); e.classList.remove(cl); void e.offsetWidth; e.classList.add(cl); }
    if (big !== small) { const im = new Image(); im.onload = () => { if (EM.cur?.id === t.id) $("npCover").src = big; }; im.src = big; }
  }
  $("npBg").src = small; $("npTitle").innerHTML = (t.explicit ? '<span class="e" title="Esplicito: parolacce o temi forti">E</span>' : "") + esc(t.title);
  $("npArtists").innerHTML = `<a data-a="${t.artistId}">${esc(t.artist)}</a>` + (t.feats.length ? ` <span class="ft">feat.</span> ` + t.feats.map(f => `<a data-n="${esc(f)}">${esc(f)}</a>`).join(", ") : "");
  $("npFrom").textContent = EM.from || "EcoMusic";
  paintLikes();
  if (EM.lyrFor !== t.id) loadLyrics(t);
  document.title = `${t.title} · ${t.artist} — EcoMusic`;
  document.querySelectorAll(".row").forEach(r => r.classList.toggle("now", r.dataset.id === t.id));
  paintQueue(); pushState();
  try { navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: artistsText(t), album: t.album, artwork: [{ src: t.cover || t.coverS, sizes: "500x500", type: "image/jpeg" }] }); } catch (e) {}
}
function paintQueue() {
  const box = $("npQueue"), q = EM.q.slice(0, 500);
  box.innerHTML = (q.length ? rows(q, false, "q") : "") + (EM.loop ? `<div class="q-end">🔁 Finita la lista, ricomincia da capo</div>` : `<div class="q-end">Finita la coda continuo con canzoni simili 🎶</div>`);
  box.querySelectorAll(".row").forEach((r, i) => { r.dataset.qi = i; r.classList.toggle("now", i === EM.qi); r.classList.toggle("past", i < EM.qi); });
  bindRows(box, EM.q, EM.from);
  // la canzone di adesso resta in vista (solo quando cambia canzone: se stai scorrendo tu non ti sposto)
  const key = EM.qi + ":" + (EM.cur?.id || "");
  if (EM.qScroll !== key) { EM.qScroll = key; requestAnimationFrame(() => { const r = box.querySelector(".row.now"); if (r && box.clientHeight) box.scrollTop = r.offsetTop - box.clientHeight / 3; }); }
}
const HEART = `<svg viewBox="0 0 24 24"><path d="M12 20.5s-7.5-4.6-9.6-9.2C.9 7.8 3 4 6.8 4c2.2 0 3.6 1.2 5.2 3 1.6-1.8 3-3 5.2-3 3.8 0 5.9 3.8 4.4 7.3-2.1 4.6-9.6 9.2-9.6 9.2z"/></svg>`;
const DOTS = `<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="19" cy="12" r="1.6" fill="currentColor"/></svg>`;
function rows(list, num, tag, avOf) {
  return `<div class="list">` + list.map((t, i) => `<div class="row${EM.cur?.id === t.id ? " now" : ""}${isLiked(t) ? " liked" : ""}" role="button" tabindex="0" data-id="${esc(t.id)}" data-tag="${tag || ""}">
    ${num ? `<span class="n">${i + 1}</span><span class="eq"><i></i><i></i><i></i></span>` : ""}${avOf ? avOf(t) : ""}<img src="${esc(t.coverS || t.cover)}" alt="" loading="lazy">
    <span class="rt"><b>${esc(t.title)}</b><span>${t.explicit ? '<i class="e" title="Esplicito: parolacce o temi forti">E</i>' : ""}${esc(artistsText(t))}</span></span><span class="rh">${HEART}</span><span class="d">${t.dur ? fmt(t.dur) : ""}</span>
    <button class="more" title="Altro">${DOTS}</button></div>`).join("") + `</div>`;
}
function bindRows(box, list, from, extra) {
  box.querySelectorAll(".row").forEach(r => {
    const t = list.find(x => x.id === r.dataset.id); if (!t) return;
    r.onclick = e => { if (e.target.closest(".more")) return; if (r.dataset.tag === "q") { EM.qi = r.dataset.qi != null ? +r.dataset.qi : EM.q.findIndex(x => x.id === t.id); playTrack(EM.q[EM.qi] || t); } else pickTrack(t, list, from); };
    const m = r.querySelector(".more"); m.onclick = e => { e.stopPropagation(); trackMenu(t, m, extra); };
    r.oncontextmenu = e => { e.preventDefault(); trackMenu(t, { x: e.clientX, y: e.clientY }, extra); };
  });
}
function cards(list, from) {
  return `<div class="shelf">` + list.map(t => `<button class="card" data-id="${esc(t.id)}"><span class="cv"><img src="${esc(t.cover || t.coverS)}" alt="" loading="lazy"><span class="pl">${ICON.play.replace("<svg", '<svg style="fill:#fff;stroke:none;width:20px;height:20px"')}</span></span><b>${esc(t.title)}</b><span>${esc(artistsText(t))}</span></button>`).join("") + `</div>`;
}
function bindCards(box, list, from) { box.querySelectorAll(".card[data-id]").forEach(c => { const t = list.find(x => x.id === c.dataset.id); if (!t) return; c.onclick = () => pickTrack(t, list, from); c.oncontextmenu = e => { e.preventDefault(); trackMenu(t, { x: e.clientX, y: e.clientY }); }; }); }
function paintRecent() { paintLib(); }

/* ---------- 🏠 HOME ---------- */
// [nome, colore, ricerca di riserva, { pl: playlist ufficiali da cercare (in ordine), g: genere di Deezer per la classifica, chart: classifica del paese }]
const GENRES = [["Hit italiane", "#e84393", "hit italiane 2025", { pl: ["Top Italia", "Hits del momento", "Hit Italia"], chart: 1 }],
  ["Rap italiano", "#6c5ce7", "rap italiano", { pl: ["Rap Italia", "Rap italiano", "Rap IT"], g: 116 }],
  ["Pop", "#fd79a8", "pop hits", { pl: ["Pop Italia", "Pop Hits", "Hits Pop"], g: 132 }],
  ["Lo-fi", "#00b894", "lofi", { pl: ["Lo-Fi Beats", "Lofi", "Chill Lofi"] }],
  ["Rock", "#d63031", "rock classics", { pl: ["Rock Classics", "Classici rock", "Rock"], g: 152 }],
  ["Anni '80", "#0984e3", "80s hits", { pl: ["Anni 80", "80s Hits", "Hits anni 80"] }],
  ["Reggaeton", "#e17055", "reggaeton", { pl: ["Reggaeton", "Hits Reggaeton", "Latin Hits"], g: 197 }],
  ["Elettronica", "#00cec9", "edm", { pl: ["Dance Hits", "Electro", "EDM Hits"], g: 113 }],
  ["Indie", "#a29bfe", "indie italiano", { pl: ["Indie Italia", "Indie italiano", "Itpop"], g: 85 }],
  ["Videogiochi", "#2d3436", "video game music", { pl: ["Video Game Music", "Gaming", "Musica dei videogiochi"] }]];
const genreChips = () => GENRES.map((g, i) => `<button class="chip" style="background:linear-gradient(135deg,${g[1]},${g[1]}99)" data-g="${i}">${esc(g[0])}</button>`).join("");
/* 🎶 "Esplora": NON cerco le parole ("hit italiane" trova canzoni che si chiamano così), ma la musica vera di quel genere:
   1) la playlist UFFICIALE di Deezer (fatta dai loro editori, quella che segue tantissima gente)
   2) se non la trovo: la classifica di quel genere (o del tuo paese)
   3) solo alla fine: la ricerca normale */
const dzEditor = pl => /deezer/i.test(pl?.user?.name || "") || /editor/i.test(pl?.user?.name || "");
async function genreTracks(G) {
  const o = G[3] || {};
  for (const q of o.pl || []) {
    try {
      const r = await dz("search/playlist", { q, limit: 25 });
      const pls = (r.data || []).filter(p => dzEditor(p) && (p.nb_tracks || 0) >= 15);
      const best = pls.find(p => norm(p.title) === norm(q)) || pls[0];
      if (!best) continue;
      const t = await dz(`playlist/${best.id}/tracks`, { limit: 100 });
      const l = (t.data || []).map(dzTrack).filter(Boolean);
      if (l.length >= 10) return { list: l, from: `Playlist ufficiale «${best.title}»` };
    } catch (e) {}
  }
  if (o.chart) { try { const j = await dz("chart/0/tracks", { limit: 100 }); const l = (j.data || []).map(dzTrack).filter(Boolean); if (l.length >= 10) return { list: l, from: "La classifica di adesso" }; } catch (e) {} }
  if (o.g) { try { const j = await dz(`chart/${o.g}/tracks`, { limit: 100 }); const l = (j.data || []).map(dzTrack).filter(Boolean); if (l.length >= 10) return { list: l, from: "La classifica del genere" }; } catch (e) {} }
  return null;
}
let gSeq = 0;
async function genreOpen(i) {
  const G = GENRES[+i]; if (!G) return;
  show("search"); $("q").value = ""; sSeq++; const seq = ++gSeq, v = $("vSearch");
  v.innerHTML = `<div class="empty-msg"><span class="spin"></span>Carico ${esc(G[0])}…</div>`;
  const r = await genreTracks(G);
  if (seq !== gSeq) return;
  if (!r) { $("q").value = G[2]; return search(G[2], G[0]); }                 // niente di ufficiale: ricerca normale
  const name = G[0];
  v.innerHTML = `<div class="big-head g-head" style="--gc:${G[1]}"><div class="hc g-hc" style="background:linear-gradient(135deg,${G[1]},${G[1]}55)"><b>${esc(name)}</b></div>
    <div><small>${esc(r.from)}</small><h1>${esc(name)}</h1><small>${r.list.length} brani</small></div></div>
    <div class="acts"><button class="bigplay" id="gPlay" title="Riproduci">${ICON.play}</button><button class="shufplay" id="gShuf" title="Riproduci in ordine casuale">${MI.shuffle}<span>Casuale</span></button></div>` + rows(r.list, true);
  bindRows(v, r.list, name);
  $("gPlay").onclick = () => playTrack(r.list[0], r.list, name);
  $("gShuf").onclick = () => playShuffled(r.list, name);
}
async function home() {
  const v = $("vHome"), h = new Date().getHours();
  v.innerHTML = `<div class="hello">${h < 6 ? "Buonanotte" : h < 13 ? "Buongiorno" : h < 18 ? "Buon pomeriggio" : "Buonasera"} 🎧</div><div class="sub">Tutta la musica, in un posto solo. Senza pubblicità.</div>
    <div id="hRecs"></div>
    ${EM.recent.length ? `<h2>Ascoltati di recente</h2><div id="hRecent"></div>` : ""}
    <h2>Di tendenza</h2><div id="hChart"><div class="empty-msg"><span class="spin"></span>Carico le classifiche…</div></div>
    <h2>Esplora</h2><div class="chips">${genreChips()}</div>`;
  if (EM.recent.length) { $("hRecent").innerHTML = cards(EM.recent.slice(0, 12)); bindCards($("hRecent"), EM.recent, "Ascoltati di recente"); }
  v.querySelectorAll(".chip").forEach(c => c.onclick = () => genreOpen(c.dataset.g));
  recommend().then(r => { if (!r || !$("hRecs")) return;
    $("hRecs").innerHTML = (r.tracks.length ? `<h2><small>In base a quello che ti piace</small>Scelti per te</h2><div id="hRecT"></div>` : "")
      + (r.rel.length ? `<h2><small>Perché ascolti ${esc(r.by.length > 1 ? r.by.slice(0, -1).join(", ") + " e " + r.by[r.by.length - 1] : r.by[0] || "la tua musica")}</small>Artisti che potrebbero piacerti</h2><div class="shelf">${r.rel.map(a => `<button class="card art" data-art="${a.id}"><span class="cv"><img src="${esc(a.picture_medium)}" alt="" loading="lazy"></span><b>${esc(a.name)}</b><span>${a.why?.length ? "Simile " + (/^[aA]/.test(a.why[0]) ? "ad " : "a ") + esc(a.why.join(" e ")) : "Artista"}</span></button>`).join("")}</div>` : "");
    if (r.tracks.length) { $("hRecT").innerHTML = cards(r.tracks.slice(0, 20)); bindCards($("hRecT"), r.tracks, "Scelti per te"); }
    $("hRecs").querySelectorAll("[data-art]").forEach(c => c.onclick = () => artist(+c.dataset.art)); }).catch(() => {});
  try {
    const j = await dz("chart/0/tracks", { limit: 40 });
    const list = (j.data || []).map(dzTrack).filter(Boolean);
    $("hChart").innerHTML = cards(list, "Di tendenza"); bindCards($("hChart"), list, "Di tendenza");
  } catch (e) { $("hChart").innerHTML = `<div class="empty-msg">😕 Non riesco a caricare le classifiche: controlla internet</div>`; }
}
/* ---------- 🔍 RICERCA ---------- */
let sSeq = 0;
async function search(q, label) {
  q = String(q || "").trim(); const v = $("vSearch"); const seq = ++sSeq;
  if (!q) { v.innerHTML = `<h2>Sfoglia</h2><div class="chips">${genreChips()}</div>`;
    v.querySelectorAll(".chip").forEach(c => c.onclick = () => genreOpen(c.dataset.g)); return; }
  v.innerHTML = `<div class="empty-msg"><span class="spin"></span>Cerco "${esc(q)}"…</div>`;
  try {
    const [tr, ar] = await Promise.all([dz("search", { q, limit: 40 }), dz("search/artist", { q, limit: 8 }).catch(() => ({ data: [] }))]);
    if (seq !== sSeq) return;
    const list = (tr.data || []).map(dzTrack).filter(Boolean);
    // artisti: prima quelli che si chiamano come quello che hai scritto, e tra questi il più ascoltato (più fan)
    const nq = norm(q), match = a => { const n = norm(a.name); return n === nq ? 3 : n.startsWith(nq) || nq.startsWith(n) ? 2 : n.includes(nq) ? 1 : 0; };
    const arts = (ar.data || []).filter(a => a.nb_fan > 0 || a.picture_medium).sort((a, b) => (match(b) - match(a)) || ((+b.nb_fan || 0) - (+a.nb_fan || 0))).slice(0, 8);
    if (!list.length && !arts.length) { v.innerHTML = `<div class="empty-msg">😕 Nessun risultato per "${esc(q)}"</div>`; return; }
    const top = arts[0];
    v.innerHTML = (top ? `<h2>Risultato migliore</h2><button class="top-res" data-art="${top.id}"><img src="${esc(top.picture_big || top.picture_medium)}" alt=""><div><b>${esc(top.name)}</b><span>ARTISTA · ${(+top.nb_fan || 0).toLocaleString("it-IT")} fan</span></div></button>` : "")
      + (arts.length > 1 ? `<h2>Artisti</h2><div class="shelf">${arts.slice(1).map(a => `<button class="card art" data-art="${a.id}"><span class="cv"><img src="${esc(a.picture_medium)}" alt="" loading="lazy"></span><b>${esc(a.name)}</b><span>Artista</span></button>`).join("")}</div>` : "")
      + `<h2>Brani</h2>` + rows(list, true);
    bindRows(v, list, label ? label : `Ricerca: ${q}`);
    v.querySelectorAll("[data-art]").forEach(c => c.onclick = () => artist(+c.dataset.art));
  } catch (e) { if (seq === sSeq) v.innerHTML = `<div class="empty-msg">😕 ${esc(e.message)}: controlla internet</div>`; }
}
/* ---------- 🎤 ARTISTA ---------- */
async function artist(id) {
  if (!id) return; show("artist"); const v = $("vArtist"); v.innerHTML = `<div class="empty-msg"><span class="spin"></span>Carico l'artista…</div>`;
  try {
    const [a, top] = await Promise.all([dz("artist/" + id), dz(`artist/${id}/top`, { limit: 30 })]);
    const list = (top.data || []).map(dzTrack).filter(Boolean);
    const art = { id: a.id, name: a.name, pic: a.picture_medium || "" };
    v.innerHTML = `<div class="big-head"><div class="hc round"><img src="${esc(a.picture_xl || a.picture_big)}" alt=""></div><div><small>Artista · ${(+a.nb_fan || 0).toLocaleString("it-IT")} fan</small><h1>${esc(a.name)}</h1></div></div>
      <div class="acts"><button class="bigplay" id="artPlay" title="Riproduci">${ICON.play}</button><button class="shufplay" id="artShuf" title="Riproduci in ordine casuale">${MI.shuffle}<span>Casuale</span></button><button class="pill" id="artLike"></button></div>
      <div class="art-sw" id="artSw"><button class="on" data-k="pop">🔥 Popolari</button><button data-k="new">🆕 Recenti</button><button data-k="alb">💿 Album</button></div>
      ${(() => { const st = SA.art[a.id] || SA.art[a.name]; return st && st.s > 30 ? `<div class="art-me">🎧 Lo hai ascoltato per <b>${emDur(st.s)}</b> · ${st.p} ${st.p === 1 ? "ascolto" : "ascolti"}</div>` : ""; })()}
      <h2 class="art-h" id="artH">Popolari</h2><div id="artList"></div><div id="artRel"></div>`;
    // 🔥 Popolari (le più ascoltate) / 🆕 Recenti (dalle uscite più nuove): il titolo grande dice quale stai guardando
    const lists = { pop: list, new: null, alb: null }; let cur = EM.artTab?.id === id ? EM.artTab.k : "pop";
    const paintList = () => {
      const L = lists[cur]; $("artH").textContent = { pop: "Popolari", new: "Recenti", alb: "Album" }[cur]; EM.artTab = { id, k: cur };
      document.querySelectorAll("#artSw button").forEach(b => b.classList.toggle("on", b.dataset.k === cur));
      if (!L) { $("artList").innerHTML = `<div class="empty-msg"><span class="spin"></span>${cur === "alb" ? "Cerco i suoi album…" : "Cerco le uscite più recenti…"}</div>`; return; }
      if (cur === "alb") {                                         // 💿 i suoi album, EP e singoli (dal più nuovo)
        $("artList").innerHTML = L.length ? `<div class="alb-grid">${L.map(x => `<button class="card" data-alb="${x.id}"><span class="cv"><img src="${esc(x.cover_medium || x.cover_big || "")}" alt="" loading="lazy"></span><b>${esc(x.title)}</b><span>${albKind(x.record_type)}${x.release_date ? " · " + x.release_date.slice(0, 4) : ""}</span></button>`).join("")}</div>` : `<div class="empty-msg">Non trovo album di ${esc(a.name)}</div>`;
        $("artList").querySelectorAll("[data-alb]").forEach(c => c.onclick = () => album(L.find(x => String(x.id) === c.dataset.alb), art)); return;
      }
      $("artList").innerHTML = L.length ? (cur === "new" ? rowsDated(L) : rows(L, true)) : `<div class="empty-msg">Non trovo uscite recenti di ${esc(a.name)}</div>`;
      bindRows($("artList"), L, `${a.name} · ${cur === "pop" ? "Popolari" : "Recenti"}`);
    };
    const load = () => {
      if (cur === "new" && !lists.new) artistRecent(id, a).then(L => { lists.new = L; if (cur === "new" && $("artList")) paintList(); });
      if (cur === "alb" && !lists.alb) artistAlbums(id).then(L => { lists.alb = L; if (cur === "alb" && $("artList")) paintList(); });
    };
    document.querySelectorAll("#artSw button").forEach(b => b.onclick = () => { cur = b.dataset.k; paintList(); load(); });
    paintList(); load();
    const curList = () => cur === "alb" ? lists.pop : lists[cur] || [];
    $("artPlay").onclick = () => { const L = curList(); if (!L.length) return; if (EM.shuffle) { EM.shuffle = false; ls.set("shuf", false); paintModes(); } playTrack(L[0], L, `${a.name} · ${cur === "pop" ? "Popolari" : "Recenti"}`); };
    $("artShuf").onclick = () => playShuffled(curList(), `${a.name} · ${cur === "pop" ? "Popolari" : "Recenti"}`);
    const paintLike = () => { const on = EM.likedA.some(x => x.id === art.id); $("artLike").classList.toggle("on", on); $("artLike").textContent = on ? "✓ Ti piace" : "♡ Mi piace"; };
    $("artLike").onclick = () => { likeArtist(art); paintLike(); }; paintLike();
    dz(`artist/${id}/related`, { limit: 12 }).then(r => { const rel = (r.data || []).slice(0, 12); if (!rel.length || !$("artRel")) return;
      $("artRel").innerHTML = `<h2>Ai fan piace anche</h2><div class="shelf">${rel.map(x => `<button class="card art" data-art="${x.id}"><span class="cv"><img src="${esc(x.picture_medium)}" alt="" loading="lazy"></span><b>${esc(x.name)}</b><span>Artista</span></button>`).join("")}</div>`;
      $("artRel").querySelectorAll("[data-art]").forEach(c => c.onclick = () => artist(+c.dataset.art)); }).catch(() => {});
  } catch (e) { v.innerHTML = `<div class="empty-msg">😕 Non riesco a caricare l'artista</div>`; }
}
// 🆕 le canzoni più nuove: prendo le ultime uscite (album, EP, singoli) dalla più recente e le loro canzoni
async function artistRecent(id, a) {
  try {
    const al = ((await dz(`artist/${id}/albums`, { limit: 60 })).data || []).filter(x => x.release_date).sort((x, y) => y.release_date.localeCompare(x.release_date)).slice(0, 6);
    const out = [], seen = new Set();
    const res = await Promise.all(al.map(x => dz(`album/${x.id}/tracks`, { limit: 30 }).catch(() => ({ data: [] }))));
    al.forEach((x, i) => (res[i].data || []).forEach(t => {
      t.album = { title: x.title, cover_xl: x.cover_xl || x.cover_big || x.cover_medium, cover_medium: x.cover_medium, cover_small: x.cover_small };
      const n = dzTrack(t); if (!n) return;
      const k = norm(n.title); if (seen.has(k)) return; seen.add(k);
      n.date = x.release_date; n.kind = x.record_type; out.push(n);
    }));
    return out.slice(0, 40);
  } catch (e) { return []; }
}
// 💿 album, EP e singoli dell'artista (dal più nuovo)
const albKind = k => ({ album: "Album", ep: "EP", single: "Singolo", compile: "Raccolta" }[k] || "Album");
async function artistAlbums(id) {
  try {
    const all = ((await dz(`artist/${id}/albums`, { limit: 100 })).data || []).sort((x, y) => String(y.release_date || "").localeCompare(String(x.release_date || "")));
    const seen = new Set(); return all.filter(x => { const k = norm(x.title) + "|" + x.record_type; if (seen.has(k)) return false; seen.add(k); return true; });
  } catch (e) { return []; }
}
// la pagina di un album: copertina, titolo e tutte le sue canzoni
async function album(al, art) {
  if (!al) return; EM.albBack = art?.id || EM.albBack; show("album"); const v = $("vAlbum");
  v.innerHTML = `<div class="empty-msg"><span class="spin"></span>Carico l'album…</div>`; v.scrollTop = 0;
  try {
    const [info, tr] = await Promise.all([dz("album/" + al.id).catch(() => ({})), dz(`album/${al.id}/tracks`, { limit: 100 })]);
    const A = { ...al, ...(info && !info.error ? info : {}) }, cov = A.cover_xl || A.cover_big || A.cover_medium || "";
    const list = (tr.data || []).map(t => { t.album = { title: A.title, cover_xl: cov, cover_medium: A.cover_medium, cover_small: A.cover_small }; if (!t.artist && art) t.artist = { id: art.id, name: art.name }; return dzTrack(t); }).filter(Boolean);
    const who = A.artist?.name || art?.name || "", whoId = A.artist?.id || art?.id;
    if (EM.view !== "album") return;
    v.innerHTML = `<div class="big-head"><div class="hc"><img src="${esc(cov)}" alt=""></div><div><small>${albKind(A.record_type)}${A.release_date ? " · " + fmtDate(A.release_date) : ""}</small><h1>${esc(A.title)}</h1><small>${whoId ? `<a class="alb-art" data-a="${whoId}">${esc(who)}</a>` : esc(who)} · ${list.length} brani${list.length ? " · " + fmt(list.reduce((s, t) => s + (t.dur || 0), 0)).replace(/:(\d+)$/, " min") : ""}</small></div></div>
      <div class="acts"><button class="bigplay" id="albPlay" title="Riproduci">${ICON.play}</button><button class="shufplay" id="albShuf" title="Riproduci in ordine casuale">${MI.shuffle}<span>Casuale</span></button></div>`
      + (list.length ? rows(list, true) : `<div class="empty-msg">😕 Non trovo le canzoni di questo album</div>`);
    const name = A.title; bindRows(v, list, name);
    $("albPlay").onclick = () => { if (!list.length) return; if (EM.shuffle) { EM.shuffle = false; ls.set("shuf", false); paintModes(); } playTrack(list[0], list, name); };
    $("albShuf").onclick = () => playShuffled(list, name);
    v.querySelector(".alb-art")?.addEventListener("click", e => artist(+e.currentTarget.dataset.a));
  } catch (e) { v.innerHTML = `<div class="empty-msg">😕 Non riesco a caricare l'album</div>`; }
}
// righe con la data di uscita al posto del numero
const MESI = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];
const fmtDate = d => { const [y, m, g] = String(d || "").split("-"); return y ? `${+g || ""} ${MESI[(+m || 1) - 1]} ${y}`.trim() : ""; };
function rowsDated(list) {
  return rows(list, true).replace(/<span class="n">(\d+)<\/span>/g, (m, n) => { const t = list[+n - 1]; return `<span class="n dt">${t?.date ? fmtDate(t.date) : n}</span>`; });
}
async function artistByName(name) { try { const j = await dz("search/artist", { q: name, limit: 1 }); if (j.data?.[0]) { closeNp(); artist(j.data[0].id); } } catch (e) {} }

/* ---------- navigazione ---------- */
function show(view) {
  EM.view = view;
  for (const [k, id] of [["home", "vHome"], ["search", "vSearch"], ["artist", "vArtist"], ["lib", "vLib"], ["list", "vList"], ["stats", "vStats"], ["album", "vAlbum"]]) $(id).classList.toggle("on", k === view);
  if (view === "stats") paintStats();
  if (view === "lib") paintLibView();
  document.querySelectorAll(".nav,.tab").forEach(b => b.classList.toggle("on", b.dataset.v === view));
  if (view === "search" && !$("vSearch").innerHTML) search("");
}
document.querySelectorAll(".nav,.tab").forEach(b => b.onclick = () => { if (b.dataset.v === "home") home(); show(b.dataset.v); if (b.dataset.v === "search") setTimeout(() => $("q").focus(), 50); });
let qT = 0;
$("q").addEventListener("input", () => { $("qx").hidden = !$("q").value; clearTimeout(qT); qT = setTimeout(() => { show("search"); search($("q").value); }, 380); });
$("q").addEventListener("keydown", e => { if (e.key === "Enter") { clearTimeout(qT); show("search"); search($("q").value); $("q").blur(); } });
$("q").addEventListener("focus", () => { if (!$("vSearch").classList.contains("on") && !$("q").value) show("search"); });
$("qx").onclick = () => { $("q").value = ""; $("qx").hidden = true; search(""); $("q").focus(); };

/* ---------- la canzone a tutto schermo ---------- */
function openNp() { if (!EM.cur) return; $("np").classList.add("open"); setTimeout(placeVideo, 450); }
function closeNp() { $("np").classList.remove("open"); placeVideo(); }
$("barOpen").onclick = openNp; $("barCover").onclick = openNp; $("npDown").onclick = closeNp;
$("barLike").onclick = () => EM.cur && likeTrack(EM.cur); $("npLike").onclick = () => EM.cur && likeTrack(EM.cur);
$("npAdd").onclick = e => EM.cur && addToMenu(EM.cur, $("npAdd"));
$("npMore").innerHTML = DOTS; $("npMore").onclick = () => EM.cur && moreMenu(EM.cur, $("npMore"));
$("barLyr").onclick = () => { setTab("lyr"); openNp(); };
document.querySelectorAll(".np-tabs button").forEach(b => b.onclick = () => setTab(b.dataset.t));
function setTab(t) { EM.tab = t; document.querySelectorAll(".np-tabs button").forEach(b => b.classList.toggle("on", b.dataset.t === t)); $("npQueue").classList.toggle("on", t === "queue"); $("npLyr").classList.toggle("on", t === "lyr"); $("lyrBar").classList.toggle("on", t === "lyr"); if (t === "lyr") lyrScroll(true); }
$("npArtists").onclick = e => { const a = e.target.closest("a"); if (!a) return; if (+a.dataset.a) { closeNp(); artist(+a.dataset.a); } else if (a.dataset.n) artistByName(a.dataset.n); };
document.querySelectorAll(".np-sw button").forEach(b => b.onclick = () => { EM.mode = b.dataset.m; document.querySelectorAll(".np-sw button").forEach(x => x.classList.toggle("on", x === b)); if (EM.mode === "video") vidApply(); else { vidStop(); placeVideo(); } });
// "Video": il lettore di YouTube sta DENTRO la schermata della canzone (nella parte che scorre), sopra la copertina.
// Così si muove insieme a lei (apertura, chiusura, scorrimento) senza scatti. Non lo sposto mai nella pagina: ricomincerebbe.
function placeVideo() {
  const h = $("ytHost"), on = EM.mode === "video" && EM.src === "yt" && isOffVid() && !EM.set.lowq, np = $("np");
  // in "Video" ma senza videoclip ufficiale (con la stessa durata): resta la copertina, con una scritta piccola
  np.classList.toggle("novid", EM.mode === "video" && !on && !np.classList.contains("vidwait") && !!EM.cur && (EM.set.lowq || EM.src !== "yt" || EM.cur.id in EM.vidCache));
  // titolo, barra e comandi: se cambiano posto (telefono in orizzontale) ci scivolano invece di saltare
  const moving = [...np.querySelectorAll(".np-info,.np-col .seek.big,.np-col .ctrls.big")], was = np.classList.contains("vid") !== on ? moving.map(e => e.getBoundingClientRect()) : null;
  np.classList.toggle("vid", on);                                      // in "Video" la copertina sfuma via
  if (was) moving.forEach((e, i) => { const r = e.getBoundingClientRect(), dx = was[i].left - r.left, dy = was[i].top - r.top;
    if (Math.abs(dx) + Math.abs(dy) > 1) e.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: "none" }], { duration: 420, easing: "cubic-bezier(.2,.8,.2,1)" }); });
  if (!on) {
    if (!h.classList.contains("show")) return;
    h.classList.remove("show"); clearTimeout(h.hideT);
    try { h.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.96)" }], { duration: 380, easing: "ease", fill: "forwards" }); } catch (e) {}
    h.hideT = setTimeout(() => { if (!h.classList.contains("show")) { h.style.left = "-10000px"; h.getAnimations().forEach(a => a.cancel()); } }, 400); return;
  }
  clearTimeout(h.hideT);
  const body = document.querySelector(".np-body"), b = body.getBoundingClientRect();
  const X = x => x - b.left + body.scrollLeft, Y = y => y - b.top + body.scrollTop;
  // misure vere della copertina, senza il piccolo rimpicciolimento della dissolvenza
  const cb = $("npCoverBox"), cr = cb.getBoundingClientRect(), cx = cr.left + cr.width / 2, cy = cr.top + cr.height / 2;
  const r = { left: cx - cb.offsetWidth / 2, top: cy - cb.offsetHeight / 2, width: cb.offsetWidth, height: cb.offsetHeight }, m = $("npMain").getBoundingClientRect();
  let box;
  // telefono in orizzontale: il riquadro è già 16:9 al posto della copertina → il video ci va sopra esatto
  if (matchMedia("(min-width:761px) and (max-height:600px)").matches) box = { left: X(r.left), top: Y(r.top), width: r.width, height: r.height };
  else { let hh = r.height, w = hh * 16 / 9; if (w > m.width) { w = m.width; hh = w * 9 / 16; } box = { left: X(m.left + (m.width - w) / 2), top: Y(r.top + (r.height - hh) / 2), width: w, height: hh }; }
  Object.assign(h.style, { left: box.left + "px", top: box.top + "px", width: box.width + "px", height: box.height + "px" });
  if (!h.classList.contains("show")) { h.classList.add("show"); h.getAnimations().forEach(a => a.cancel()); try { h.animate([{ opacity: 0, transform: "scale(.96)" }, { opacity: 1, transform: "none" }], { duration: 400, easing: "ease-out" }); } catch (e) {} }   // compare in dissolvenza
}
new ResizeObserver(() => placeVideo()).observe($("npMain"));
addEventListener("resize", placeVideo);

/* ---------- comandi ---------- */
for (const [a, b] of [["bPlay", "nPlay"], ["bNext", "nNext"], ["bPrev", "nPrev"], ["bShuf", "nShuf"], ["bRep", "nRep"]]) {
  const f = { bPlay: toggle, bNext: () => next(false), bPrev: prev, bShuf: () => { EM.shuffle = !EM.shuffle; ls.set("shuf", EM.shuffle); if (EM.shuffle && EM.q.length) shuffleQueue(); paintModes(); paintQueue(); toast(EM.shuffle ? "🔀 Casuale attivo" : "Casuale disattivato"); },
    bRep: () => { EM.repeat = (EM.repeat + 1) % 3; ls.set("rep", EM.repeat); paintModes(); toast(["Ripeti disattivato", "🔁 Ripeti la coda", "🔂 Ripeti questa canzone"][EM.repeat]); } }[a];
  $(a).onclick = e => { e.stopPropagation(); f(); }; $(b).onclick = f;
}
function paintModes() { for (const id of ["bShuf", "nShuf"]) $(id).classList.toggle("on", EM.shuffle); for (const id of ["bRep", "nRep"]) $(id).classList.toggle("on", EM.repeat > 0); }
function dragBar(el, onPos) {
  const at = e => { const r = el.getBoundingClientRect(); return Math.max(0, Math.min(1, ((e.touches ? e.touches[0].clientX : e.clientX) - r.left) / r.width)); };
  // il dito resta "agganciato" alla barra finché non lo alzi (sul telefono la pagina non deve scorrere al suo posto)
  el.addEventListener("pointerdown", e => {
    e.preventDefault(); try { el.setPointerCapture(e.pointerId); } catch (er) {} el.classList.add("drag");
    let last = at(e); onPos(last, false);
    el.onpointermove = ev => { last = at(ev); onPos(last, false); };
    el.onpointerup = el.onpointercancel = ev => { el.onpointermove = el.onpointerup = el.onpointercancel = null; el.classList.remove("drag"); if (ev.type === "pointerup") last = at(ev); onPos(last, true); };
  });
}
let dragging = null;
// mentre trascini, pallino e minuti seguono il dito subito (non aspettano il giro di 200 ms)
const paintSeek = (p, t, d) => { for (const [f, dot, now, dur] of [["seekFill", "seekDot", "tNow", "tDur"], ["seekFill2", "seekDot2", "tNow2", "tDur2"]]) { $(f).style.width = p + "%"; $(dot).style.left = p + "%"; $(now).textContent = fmt(t); $(dur).textContent = fmt(d); } };
for (const id of ["seekBar", "seekBar2"]) dragBar($(id), (p, end) => { dragging = end ? null : p; const d = curDur(); paintSeek(Math.min(100, p * 100), p * d, d); if (end) seek(p * d); });
dragBar($("volBar"), p => setVol(p));
addEventListener("keydown", e => { if (/INPUT/.test(document.activeElement?.tagName)) return; if (e.code === "Space") { e.preventDefault(); toggle(); } else if (e.key === "Escape") closeNp(); });
try { const ms = navigator.mediaSession; ms.setActionHandler("play", toggle); ms.setActionHandler("pause", toggle); ms.setActionHandler("nexttrack", () => next(false)); ms.setActionHandler("previoustrack", prev); ms.setActionHandler("seekto", d => seek(d.seekTime)); } catch (e) {}
// le barre del tempo
setInterval(() => {
  if (!EM.cur) return;
  const d = curDur(), t = dragging != null ? dragging * d : curTime(), p = d ? Math.min(100, t / d * 100) : 0;
  for (const [f, dot, now, dur] of [["seekFill", "seekDot", "tNow", "tDur"], ["seekFill2", "seekDot2", "tNow2", "tDur2"]]) { $(f).style.width = p + "%"; $(dot).style.left = p + "%"; $(now).textContent = fmt(t); $(dur).textContent = fmt(d); }
  $("barFill").style.width = p + "%";
  lyrTick(t);
}, 200);

/* ================= 📡 EcoMusic "da chiusa": notifica sul telefono, icona vicino all'orologio sul PC ================= */
let psT = 0, psLast = "";
function pushState() {
  clearTimeout(psT); psT = setTimeout(() => {
    const t = EM.cur; if (!t) return;
    const o = { title: t.title, artist: artistsText(t), album: t.album || "", cover: t.cover || t.coverS || "", dz: t.dz || "", playing: EM.playing, pos: Math.round(curTime() * 10) / 10, dur: Math.round(curDur()) };
    const k = JSON.stringify(o); if (k === psLast) return; psLast = k;
    try { window.EcoMusicNative?.state(k); } catch (e) {}
    try { window.ecoPC?.musicState?.(o); } catch (e) {}
  }, 120);
}
// la durata vera arriva dopo qualche secondo: la ricomunico (la notifica mostra la barra giusta)
setInterval(() => { if (EM.cur && EM.playing) { const d = Math.round(curDur()); if (d && !psLast.includes(`"dur":${d}}`)) pushState(); } }, 3000);
// tasti della notifica / delle cuffie / del menu dell'icona sul PC
window.emCmd = c => {
  if (c === "play") { if (!EM.playing) toggle(); } else if (c === "pause") { if (EM.playing) toggle(); } else if (c === "toggle") toggle();
  else if (c === "next") next(false); else if (c === "prev") prev(); else if (String(c).startsWith("seek:")) seek(+String(c).slice(5) || 0);
};
try { window.ecoPC?.onMusicCmd?.(c => emCmd(c)); } catch (e) {}
// tasto "indietro" del telefono: chiudo quello che è aperto; se non c'è niente → false (EcoMusic va dietro e continua a suonare)
window.emBack = () => {
  if ($("menu").classList.contains("on")) { closeMenu(); return true; }
  if ($("modal").classList.contains("on")) { $("modal").classList.remove("on"); return true; }
  if (!$("wrapped").classList.contains("hidden")) { wrClose(); return true; }
  if (document.body.classList.contains("drawer")) { drawer(false); return true; }
  if ($("np").classList.contains("open")) { closeNp(); return true; }
  if (EM.view === "album" && EM.albBack) { artist(EM.albBack); return true; }    // dall'album torno all'artista
  if (EM.view !== "home") { show("home"); return true; }
  return false;
};
if (window.EcoMusicNative) document.documentElement.classList.add("app");
// sfumatura in cima solo quando hai scrollato
// in cima: cresce da 0 a 34px nei primi 60px di scorrimento. In fondo (solo nelle colonne Prossimi brani/Testo): sparisce arrivando alla fine
function fadeUpd(el) {
  if (!el?.style) return;
  const top = Math.min(34, el.scrollTop * 34 / 60), left = el.scrollHeight - el.clientHeight - el.scrollTop;
  el.style.setProperty("--ft", top.toFixed(1) + "px");
  if (el.classList.contains("np-pane")) el.style.setProperty("--fb", Math.max(0, Math.min(30, left * 30 / 60)).toFixed(1) + "px");
}
addEventListener("scroll", e => { const el = e.target; if (el?.classList && (el.classList.contains("view") || el.classList.contains("np-body") || el.classList.contains("np-pane"))) fadeUpd(el); }, true);
// quando cambia il contenuto delle colonne, ricalcolo (es. lista appena caricata: in fondo c'è ancora roba → sfumatura)
for (const id of ["npQueue", "npLyr"]) { new MutationObserver(() => requestAnimationFrame(() => fadeUpd($(id)))).observe($(id), { childList: true }); new ResizeObserver(() => fadeUpd($(id))).observe($(id)); }

/* ================= 🎬 INTRO (come quella di Eco): la nota cade, "suona" e vola nel logo ================= */
(function intro() {
  const el = $("intro"), app = $("app"); if (!el) return;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const timers = []; let done = false;
  const at = (ms, fn) => timers.push(setTimeout(fn, reduced ? 0 : ms));
  const finish = cls => { el.remove(); app.classList.remove("pre"); app.classList.add(cls); setTimeout(() => app.classList.remove(cls), 1200); };
  function shrink() {
    if (done) return; done = true;
    timers.forEach(clearTimeout);
    el.classList.remove("ring", "punch"); el.classList.add("go", "landed");
    // se tocchi presto, la nota sta ancora cadendo/oscillando (animazione a metà): la porto subito alla fine,
    // se no vola verso il logo spostata di lato e si "aggiusta" solo all'ultimo
    try { el.getAnimations({ subtree: true }).forEach(an => { try { an.finish(); } catch (e) { an.cancel(); } }); } catch (e) {}
    // dove atterra: il logo nella colonna a sinistra (PC) o quello piccolo in alto (telefono)
    const logo = [...document.querySelectorAll(".brand img,.top-logo")].find(x => { const r = x.getBoundingClientRect(); return r.width > 0 && r.right > 0 && r.left < innerWidth; });
    if (!logo) { finish("quick"); return; }
    const a = el.getBoundingClientRect();
    Object.assign(el.style, { left: a.left + "px", top: a.top + "px", width: a.width + "px", height: a.height + "px", borderRadius: "0px" });
    el.offsetWidth;
    let r = logo.getBoundingClientRect();
    el.style.setProperty("--hs", Math.round(r.height * 0.6) + "px");             // la nota diventa grande come quella del logo vero
    el.classList.add("shrink", "small");
    Object.assign(el.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px",
      borderRadius: Math.round(r.height * 0.26) + "px", boxShadow: "0 10px 40px #a55eea66" });
    // se intanto la pagina si sistema (finestra che cambia misura, caratteri che si caricano) seguo il logo dov'è davvero
    const t0 = performance.now();
    const follow = () => {
      if (!el.isConnected || performance.now() - t0 > 1100) return;
      const q = logo.getBoundingClientRect();
      if (Math.abs(q.left - r.left) > 0.5 || Math.abs(q.top - r.top) > 0.5 || Math.abs(q.width - r.width) > 0.5) { r = q; Object.assign(el.style, { left: q.left + "px", top: q.top + "px", width: q.width + "px", height: q.height + "px" }); }
      requestAnimationFrame(follow);
    };
    requestAnimationFrame(follow);
    setTimeout(() => finish("enter"), reduced ? 0 : 1080);
  }
  at(500, () => el.classList.add("go"));
  at(1650, () => el.classList.add("landed"));
  at(1950, () => el.classList.add("ring"));
  at(3950, () => { el.classList.remove("ring"); el.classList.add("punch"); });
  at(4400, shrink);
  el.addEventListener("click", shrink);
  $("skipIntro").addEventListener("click", e => { e.stopPropagation(); if (done) return; done = true; timers.forEach(clearTimeout); finish("quick"); });
})();

/* ================= 📱 la "tenda" a sinistra (telefono): logo in alto o trascina verso destra ================= */
const narrow = () => matchMedia("(max-width:760px)").matches;
function drawer(on) { document.body.classList.toggle("drawer", !!on && narrow()); }
document.querySelector(".top-logo").onclick = () => drawer(!document.body.classList.contains("drawer"));
$("scrim").onclick = () => drawer(false);
// la "E" di Esplicito: toccandola spiega cos'è (e non fa partire la canzone)
document.addEventListener("click", e => { const b = e.target.closest?.(".e"); if (!b) return; e.stopPropagation(); e.preventDefault(); toast("🅴 Esplicito: la canzone ha parolacce o temi forti"); }, true);
$("side").addEventListener("click", e => { if (e.target.closest(".nav,.li")) setTimeout(() => drawer(false), 120); });
(function swipe() {
  let x0 = 0, y0 = 0, ok = false, done = false;
  addEventListener("touchstart", e => {
    const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; done = false;
    // non parte se tocchi una fila di canzoni che scorre di lato, la canzone aperta, un menu, o il bordo (quello è il "indietro" di Android)
    ok = narrow() && !e.target.closest(".shelf,.np,.menu,.modal,input,.track,.seek,.bar") && (document.body.classList.contains("drawer") || x0 > 18);
  }, { passive: true });
  addEventListener("touchmove", e => {
    if (!ok || done) return; const t = e.touches[0], dx = t.clientX - x0, dy = t.clientY - y0;
    if (Math.abs(dy) > 30 && Math.abs(dy) > Math.abs(dx)) { ok = false; return; }   // stai scorrendo in su/giù
    const open = document.body.classList.contains("drawer");
    if (!open && dx > 60 && Math.abs(dx) > Math.abs(dy) * 1.6) { done = true; drawer(true); }
    else if (open && dx < -60 && Math.abs(dx) > Math.abs(dy) * 1.6) { done = true; drawer(false); }
  }, { passive: true });
})();
addEventListener("resize", () => { if (!narrow()) drawer(false); });
// 📱 telefono girato (lo chiama Android): rifaccio calcolare la larghezza della pagina a quella vera dello schermo
window.emRelayout = () => {
  const vp = document.querySelector('meta[name="viewport"]'); if (!vp) return;
  const c = vp.getAttribute("content"); vp.setAttribute("content", c + ", width=device-width");                  // (come in Eco dopo la finestrella)
  setTimeout(() => { vp.setAttribute("content", c); dispatchEvent(new Event("resize")); scrollTo(0, 0); }, 50);
};

/* ================= ⟨ ⟩ frecce per scorrere le file (PC). Sul telefono si scorre col dito ================= */
const ARR = d => `<svg viewBox="0 0 24 24"><path d="${d ? "M9 5l7 7-7 7" : "M15 5l-7 7 7 7"}"/></svg>`;
function shelfNav(sh) {
  if (sh.parentElement?.classList.contains("shelf-wrap")) return;
  const w = document.createElement("div"); w.className = "shelf-wrap"; sh.replaceWith(w); w.appendChild(sh);
  for (const d of [0, 1]) {
    const b = document.createElement("button"); b.className = "shelf-nav " + (d ? "r" : "l"); b.title = d ? "Avanti" : "Indietro"; b.innerHTML = ARR(d);
    b.onclick = e => { e.stopPropagation(); sh.scrollBy({ left: (d ? 1 : -1) * Math.max(200, sh.clientWidth * 0.85), behavior: "smooth" }); };
    w.appendChild(b);
  }
  const upd = () => { const max = sh.scrollWidth - sh.clientWidth - 4; w.classList.toggle("can-l", sh.scrollLeft > 4); w.classList.toggle("can-r", sh.scrollLeft < max); };
  sh.addEventListener("scroll", upd, { passive: true }); new ResizeObserver(upd).observe(sh); sh.querySelectorAll("img").forEach(i => i.addEventListener("load", upd, { once: true })); upd();
}
new MutationObserver(() => document.querySelectorAll(".shelf").forEach(shelfNav)).observe(document.body, { childList: true, subtree: true });
document.querySelectorAll(".shelf").forEach(shelfNav);

/* ================= ❤ MI PIACE (canzoni e artisti) ================= */
const slim = t => ({ id: t.id, dz: t.dz, title: t.title, artist: t.artist, artistId: t.artistId, feats: t.feats || [], album: t.album, cover: t.cover, coverS: t.coverS, dur: t.dur, preview: t.preview, explicit: t.explicit, ...(t.by?.u ? { by: { u: String(t.by.u).slice(0, 20), n: String(t.by.n || "").slice(0, 30) } } : {}) });
const isLiked = t => EM.likedT.some(x => x.id === t.id);
function likeTrack(t) {
  const on = !isLiked(t);
  EM.likedT = on ? [slim(t), ...EM.likedT] : EM.likedT.filter(x => x.id !== t.id); ls.set("likedT", EM.likedT);
  toast(on ? "❤ Aggiunta a Brani che ti piacciono" : "Tolta da Brani che ti piacciono"); paintLikes(true); paintLib(); EM.recs = null; emTasteLater();
  if (EM.view === "list" && EM.list === "liked") openList("liked");
}
function likeArtist(a) {
  const on = !EM.likedA.some(x => x.id === a.id);
  EM.likedA = on ? [a, ...EM.likedA] : EM.likedA.filter(x => x.id !== a.id); ls.set("likedA", EM.likedA);
  toast(on ? `❤ Ti piace ${a.name}: ti proporrò le sue canzoni e quelle simili` : `Non segui più ${a.name}`); EM.recs = null; paintLib();
}
function paintLikes(pop) {
  const on = !!EM.cur && isLiked(EM.cur);
  for (const id of ["barLike", "npLike"]) { const b = $(id); b.innerHTML = HEART; b.classList.toggle("on", on); if (pop && on) { b.classList.remove("pop"); void b.offsetWidth; b.classList.add("pop"); } }
  document.querySelectorAll(".row").forEach(r => r.classList.toggle("liked", EM.likedT.some(x => x.id === r.dataset.id)));
}
/* ---- 🎯 "Scelti per te": la radio degli artisti che ti piacciono (Deezer sa quali canzoni si somigliano) ---- */
// i TUOI artisti, pesati con quello che fai davvero: quanto li ascolti (statistiche), i "mi piace", gli ultimi ascolti
function seedScores() {
  const sc = new Map(), nm = {}, add = (id, n, w) => { if (!id || !w) return; sc.set(id, (sc.get(id) || 0) + w); if (n) nm[id] = n; };
  const W = stView("wk"), A = stView("all");
  for (const a of Object.values(A?.art || {})) add(a.id, a.n, a.s / 60);                 // 1 punto per ogni minuto di ascolto (da sempre)
  for (const a of Object.values(W?.art || {})) add(a.id, a.n, a.s / 30);                 // questa settimana conta il doppio
  for (const a of EM.likedA) add(a.id, a.name, 40);
  for (const t of EM.likedT) add(t.artistId, t.artist, 6);
  EM.recent.slice(0, 12).forEach((t, i) => add(t.artistId, t.artist, 8 - i * 0.5));
  return { sc, nm };
}
function seeds() { const { sc } = seedScores(); return [...sc.entries()].sort((a, b) => b[1] - a[1]).map(x => x[0]).slice(0, 4); }
// 🎤 "Artisti che potrebbero piacerti": i simili di 5 tuoi artisti; chi è simile a più di uno sale. Niente artisti che segui già o ascolti tanto.
async function recArtists() {
  const { sc, nm } = seedScores(), top = [...sc.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (!top.length) return { list: [], by: [] };
  const mineIds = [...EM.likedA.map(a => a.id), ...[...sc.entries()].filter(([, v]) => v > 10).map(([id]) => id), ...top.map(([id]) => id)];
  const mine = new Set(mineIds), mineN = new Set([...EM.likedA.map(a => tight(a.name)), ...mineIds.map(id => tight(nm[id] || "")).filter(Boolean)]);
  const res = await Promise.all(top.map(([id]) => dz(`artist/${id}/related`, { limit: 20 }).then(j => j.data || []).catch(() => [])));
  const cand = new Map();
  res.forEach((rel, k) => rel.forEach((a, i) => {
    if (!a?.id || mine.has(a.id) || mineN.has(tight(a.name))) return;           // già tuoi: non te li propongo
    const c = cand.get(a.id) || { a, s: 0, why: [] };
    c.s += (top[k][1] / top[0][1] + 0.35) * (1 - i / 24); if (!c.why.includes(top[k][0])) c.why.push(top[k][0]); cand.set(a.id, c);
  }));
  // un po' di varietà ogni giorno (a parità di punteggio), così la fila cambia
  const day = Math.floor(Date.now() / 864e5), jit = id => ((id * 2654435761 + day * 97) % 1000) / 1000 * 0.25;
  const list = [...cand.values()].map(c => ({ ...c, s: c.s * (1 + 0.45 * (c.why.length - 1)) + jit(c.a.id) })).sort((x, y) => y.s - x.s).slice(0, 14)
    .map(c => ({ ...c.a, why: c.why.slice(0, 2).map(id => nm[id]).filter(Boolean) }));
  return { list, by: top.slice(0, 3).map(([id]) => nm[id]).filter(Boolean) };
}
async function recommend() {
  const sd = seeds(), sig = sd.join(",") + "|" + EM.likedA.length + "|" + EM.likedT.length;
  if (EM.recs && EM.recs.sig === sig && Date.now() - EM.recs.at < 10 * 60000) return EM.recs;   // cambiano appena cambiano i tuoi ascolti
  if (!sd.length) return null;
  const radios = await Promise.all(sd.map(id => dz(`artist/${id}/radio`, { limit: 25 }).then(j => (j.data || []).map(dzTrack).filter(Boolean)).catch(() => [])));
  const liked = new Set(EM.likedT.map(t => t.id)), out = [], seen = new Set();
  for (let i = 0; out.length < 40 && i < 25; i++) for (const r of radios) { const t = r[i]; if (t && !seen.has(t.id) && !liked.has(t.id)) { seen.add(t.id); out.push(t); } }
  let ra = { list: [], by: [] }; try { ra = await recArtists(); } catch (e) {}
  return EM.recs = { at: Date.now(), sig, tracks: out, rel: ra.list, by: ra.by };
}
// finita la coda: continuo con canzoni simili a quella che stavi ascoltando
async function autoRadio() {
  const t = EM.cur; if (!t?.artistId) { setPlaying(false); return; }
  try {
    const j = await dz(`artist/${t.artistId}/radio`, { limit: 30 }); const have = new Set(EM.q.map(x => x.id));
    const add = (j.data || []).map(dzTrack).filter(x => x && !have.has(x.id));
    if (!add.length) { setPlaying(false); return; }
    EM.q.push(...add); EM.from = `Simili a ${t.artist}`; toast(`🎶 Continuo con canzoni simili a ${t.artist}`);
    EM.qi++; playTrack(EM.q[EM.qi]);
  } catch (e) { setPlaying(false); }
}

/* ================= 📝 TESTO SINCRONIZZATO (LRCLIB, archivio libero di testi) ================= */
/* 📝 ricerca del testo su LRCLIB, a prova di titoli "strani" (C!AO, okk@pp@, (feat. …), Remix…):
   provo più richieste insieme e scelgo il risultato giusto controllando titolo, artista e durata */
const lyrNorm = x => String(x || "").toLowerCase().replace(/!/g, "i").replace(/@/g, "a").replace(/\$/g, "s").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");
const lyrClean = x => String(x || "").replace(/\s*[([][^)\]]*(feat|ft\.|with|prod|remaster|version|versione|live)[^)\]]*[)\]]/gi, "").replace(/\s+-\s+.*(remaster|version|live).*$/i, "").trim();
const lyrLeet = x => String(x || "").replace(/!/g, "i").replace(/@/g, "a").replace(/\$/g, "s");
async function lyrFind(t) {
  // ⏱ il testo deve andare a tempo con quello che SUONA (il video di YouTube), che può durare un po' più o meno della canzone su Deezer
  if (canYT() && !EM.set.lowq && EM.ytLen[t.id] == null) { try { await ytFind(t); } catch (e) {} }
  const len = EM.ytLen[t.id] || t.dur || 0;
  const qs = p => Object.entries(p).map(([k, v]) => k + "=" + encodeURIComponent(v)).join("&");
  const get = async u => { try { const r = await fetch("https://lrclib.net/api/" + u); return r.ok ? await r.json() : null; } catch (e) { return null; } };
  const T0 = t.title, T1 = lyrClean(T0), T2 = lyrLeet(T1), T3 = T2.replace(/[^\p{L}\p{N}\s']+/gu, " ").replace(/\s+/g, " ").trim();
  const titles = [...new Set([T0, T1, T2, T3].filter(Boolean))];
  const arts = [...new Set([t.artist, ...(t.feats || [])].filter(Boolean))];
  // 1) richiesta esatta (la più precisa)
  const exact = await get("get?" + qs({ artist_name: t.artist, track_name: T0, album_name: t.album || "", duration: t.dur || "" }));
  if (exact?.syncedLyrics && (!len || !exact.duration || Math.abs(exact.duration - len) <= 3)) return exact;
  // 2) tante ricerche insieme
  const reqs = [];
  for (const ti of titles) { reqs.push(get("search?" + qs({ track_name: ti, artist_name: t.artist }))); reqs.push(get("search?" + qs({ q: `${t.artist} ${ti}` }))); }
  reqs.push(get("search?" + qs({ track_name: T3 || T1 })));
  const all = [exact, ...(await Promise.all(reqs)).flat()].filter(x => x && typeof x === "object");
  // 3) scelgo: titolo uguale (anche "tradotto"), artista giusto o durata quasi uguale; meglio se sincronizzato
  const wantT = new Set(titles.map(lyrNorm)), wantA = arts.map(lyrNorm).filter(a => a.length > 1);
  let best = null, bs = -1;
  for (const x of all) {
    const xt = lyrNorm(lyrClean(x.trackName)), xa = lyrNorm(x.artistName);
    const titleOk = wantT.has(xt) || [...wantT].some(w => w.length > 3 && (xt.startsWith(w) || w.startsWith(xt)) && Math.abs(xt.length - w.length) <= 3);
    if (!titleOk) continue;
    const artOk = wantA.some(a => xa.includes(a) || a.includes(xa));
    const dd = len && x.duration ? Math.abs(x.duration - len) : 99;
    if (!artOk && dd > 3) continue;
    const sc = (x.syncedLyrics ? 100 : x.plainLyrics ? 40 : 0) + (artOk ? 30 : 0) + (dd <= 2 ? 25 : dd <= 6 ? 12 : dd <= 15 ? 0 : -30) + (wantT.has(xt) ? 10 : 0) + (x.instrumental ? -50 : 0);
    if (sc > bs) { bs = sc; best = x; }
  }
  if (!best) log(`testo non trovato per «${t.title}» di ${t.artist} (${len}s) · LRCLIB ha risposto: ${all.slice(0, 8).map(x => `«${x.trackName}» di ${x.artistName} ${x.duration}s${x.syncedLyrics ? " sinc" : x.plainLyrics ? " txt" : ""}`).join(" | ") || "niente"}`);
  return best || exact;
}
async function loadLyrics(t) {
  EM.lyrFor = t.id; EM.lyr = null; EM.lyrLines = null; EM.lyrDur = 0; syncMode(false); $("trInfo").textContent = ""; const box = $("npLyr");
  box.className = "np-pane lyr" + (EM.tab === "lyr" ? " on" : ""); box.innerHTML = `<div class="empty-msg"><span class="spin"></span>Cerco il testo…</div>`;
  let j = null;
  try { j = await lyrFind(t); } catch (e) {}
  if (EM.lyrFor !== t.id) return;
  if (j?.instrumental) { box.innerHTML = `<div class="empty-msg">🎼 È una canzone strumentale: niente testo</div>`; return; }
  if (j?.syncedLyrics) {
    const lines = []; for (const ln of String(j.syncedLyrics).split(/\r?\n/)) { const m = ln.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/); if (m) lines.push({ t: +m[1] * 60 + +m[2], x: m[3] || "♪" }); }
    if (lines.length) { EM.lyrDur = +j.duration || 0; const len = EM.ytLen[t.id] || t.dur || 0;
      if (EM.lyrDur && len && Math.abs(EM.lyrDur - len) > 3) log(`⏱ «${t.title}»: il testo è per una versione di ${Math.round(EM.lyrDur)} s, il video dura ${len} s: potrebbe non andare a tempo`);
      return lyrSynced(lines, "Testo da LRCLIB"); }
  }
  if (j?.plainLyrics) {
    // ⏱ c'è solo il testo "semplice" (senza tempi): lo mostro subito, poi provo a METTERLO A TEMPO con i sottotitoli di YouTube
    lyrPlain(j.plainLyrics, "Testo da LRCLIB · provo a metterlo a tempo con YouTube…");
    let cap = null; try { if (!EM.set.lowq && canYT()) cap = await capFind(t, true); } catch (e) { log("trascrizione: " + e.message); }
    if (EM.lyrFor !== t.id) return;
    const al = cap?.length ? lyrAlign(j.plainLyrics, cap.lines) : null;
    if (al) { log(`⏱ «${t.title}»: testo messo a tempo con YouTube (${al.hit}/${al.lines.length} righe trovate)`); return lyrSynced(al.lines, "⏱ Testo da LRCLIB, messo a tempo con YouTube: qualche riga può essere un attimo in anticipo o in ritardo (sistemala con ⏱)"); }
    if (cap?.length && !cap.auto) return lyrSynced(cap.lines, "🎙 Sottotitoli del video di YouTube");
    log(`⏱ «${t.title}»: c'è solo il testo senza tempi${cap?.length ? " e non combacia con la trascrizione di YouTube" : " e YouTube non ha la trascrizione"}`);
    return lyrPlain(j.plainLyrics, "Testo da LRCLIB senza tempi: per questa canzone non si illumina e toccare le righe non fa saltare");
  }
  // 🎙 niente testo: provo con la TRASCRIZIONE di YouTube (i sottotitoli del video, anche quelli automatici)
  box.innerHTML = `<div class="empty-msg"><span class="spin"></span>Niente testo… provo con la trascrizione di YouTube 🎙</div>`;
  let cap = null; try { if (!EM.set.lowq) cap = await capFind(t); } catch (e) { log("trascrizione: " + e.message); }
  if (EM.lyrFor !== t.id) return;
  if (cap?.length) EM.lyrDur = 0;
  if (cap?.length) return lyrSynced(cap.lines, cap.auto ? "🎙 Trascrizione automatica di YouTube: qualche parola può essere sbagliata" : "🎙 Sottotitoli del video di YouTube");
  // ultima spiaggia: un altro archivio di testi (non sincronizzato)
  let ovh = ""; try { ovh = await lyrOvh(t); } catch (e) {}
  if (EM.lyrFor !== t.id) return;
  if (ovh) return lyrPlain(ovh, "Testo da lyrics.ovh (non sincronizzato)");
  box.innerHTML = `<div class="empty-msg">😕 Non ho trovato il testo di questa canzone (e su YouTube non c'è la trascrizione)</div>`;
}
function lyrSynced(lines, note) {
  const box = $("npLyr"); EM.lyr = lines; box.classList.remove("plain");   // (prima magari c'era il testo senza tempi)
  box.innerHTML = lines.map((l, i) => `<p data-i="${i}">${esc(l.x)}</p>`).join("") + `<div class="note">${esc(note)}</div>`;
  box.querySelectorAll("p").forEach(p => p.onclick = () => {
    if (EM.syncOn) { setLyrOff(curTime() - 0.3 - lines[+p.dataset.i].t);   // -0,3 s: il tempo che ci metti a toccare
      toast("⏱ Fatto: il testo ora segue la canzone"); syncMode(false); return; }
    seek(lines[+p.dataset.i].t + lyrOff() + 0.05); EM.lyrUser = 0; if (!EM.playing) toggle(); EM.lyrI = -2; lyrTick(curTime()); lyrScroll(true);
    for (const ms of [800, 2000, 4500]) setTimeout(() => { EM.lyrUser = 0; EM.lyrI = -2; lyrTick(curTime()); lyrScroll(true); }, ms);   // si riallinea da solo
  }); EM.lyrI = -1; EM.lyrLines = lines.map(l => l.x); syncMode(false); lyrTick(curTime()); trApply();
}
function lyrPlain(txt, note) { const box = $("npLyr"), L = String(txt).split(/\r?\n/); box.classList.add("plain"); box.innerHTML = L.map(l => `<p>${esc(l) || "&nbsp;"}</p>`).join("") + `<div class="note">${esc(note)}</div>`; EM.lyrLines = L; trApply(); }

/* 🌐 TRADUZIONE DEL TESTO: sotto ogni riga la sua traduzione (Google Traduttore), salvata per la prossima volta */
const TR_LANGS = [["it", "Italiano"], ["en", "English"], ["es", "Español"], ["fr", "Français"], ["de", "Deutsch"], ["pt", "Português"]];
EM.trOn = ls.get("trOn", false); EM.trLang = ls.get("trLang", "it");
const trCache = ls.get("trCache", {});
const trSave = () => { const e = Object.entries(trCache); if (e.length > 80) for (const [k] of e.sort((a, b) => a[1].at - b[1].at).slice(0, e.length - 80)) delete trCache[k]; ls.set("trCache", trCache); };
const langName = c => { c = String(c || "").split("-")[0]; if (!c) return ""; try { const n = new Intl.DisplayNames(["it"], { type: "language" }).of(c); return n && n !== c ? n.toLowerCase() : c; } catch (e) { return c; } };
async function gtx(text, tl) {
  const url = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=" + tl + "&dt=t&q=" + encodeURIComponent(text);
  let j = null, why = "";
  // prima chiedo al PC/telefono (niente blocchi del browser), se no provo direttamente dalla pagina
  if (window.EcoMusicNative?.ytReq || window.ecoPC?.ytReq) { const txt = await ytReq("tr", url); try { j = txt ? JSON.parse(txt) : null; } catch (e) {} if (!j) why = "il PC/telefono non ha avuto risposta"; }
  if (!j) {
    const c = new AbortController(), to = setTimeout(() => c.abort(), 12000);
    try { const r = await fetch(url, { signal: c.signal }); if (!r.ok) throw new Error("HTTP " + r.status); j = await r.json(); }
    catch (e) { throw new Error((why ? why + "; " : "") + (e.name === "AbortError" ? "nessuna risposta" : e.message)); }
    finally { clearTimeout(to); }
  }
  return { out: (j?.[0] || []).map(x => x?.[0] || "").join(""), src: j?.[2] || "" };
}
async function trLines(L, lang) {
  // traduco ogni riga UNA volta sola (i ritornelli si ripetono), a pacchetti per fare poche richieste
  const uniq = [...new Set(L.map(x => String(x || "").trim()).filter(x => x && /\p{L}/u.test(x)))];
  const m = {}, chunks = []; let cur = [], src = "";
  for (const x of uniq) { if (cur.length && encodeURIComponent([...cur, x].join("\n")).length > 3500) { chunks.push(cur); cur = []; } cur.push(x); }
  if (cur.length) chunks.push(cur);
  for (const ch of chunks) {
    const r = await gtx(ch.join("\n"), lang); src = src || r.src;
    const out = r.out.replace(/\n+$/, "").split("\n");
    if (out.length === ch.length) ch.forEach((x, i) => m[x] = out[i].trim());
    else { const rs = await Promise.all(ch.map(x => gtx(x, lang).catch(() => null))); ch.forEach((x, i) => { if (rs[i]) m[x] = rs[i].out.trim(); }); }   // righe non allineate: una per una
  }
  return { m, src };
}
function paintTr() {
  $("trBtn").classList.toggle("on", EM.trOn); $("trBtn").title = EM.trOn ? "Traduzione attiva: tocca per toglierla" : "Mostra la traduzione sotto ogni riga";
  $("trLang").hidden = !EM.trOn; $("trLang").value = EM.trLang;
}
async function trApply() {
  const box = $("npLyr"), t = EM.cur, L = EM.lyrLines, seq = EM.trSeq = (EM.trSeq || 0) + 1;
  box.querySelectorAll("p > .tr").forEach(s => s.remove()); box.classList.remove("trd"); paintTr();
  if (!EM.trOn) { $("trInfo").textContent = ""; return; }
  if (!t || !L?.length || EM.lyrFor !== t.id) { $("trInfo").textContent = ""; return; }
  const id = t.id, lang = EM.trLang, key = id + "|" + lang, still = () => EM.lyrFor === id && EM.trLang === lang && EM.trOn && EM.trSeq === seq;
  let c = trCache[key];
  if (!c) {
    $("trInfo").innerHTML = `<span class="spin"></span>Traduco…`;
    try { c = await trLines(L, lang); }
    catch (e) { log("traduzione non riuscita: " + e.message); if (still()) $("trInfo").textContent = "😕 Traduzione non disponibile adesso"; return; }
    if (!Object.keys(c.m).length) { if (still()) $("trInfo").textContent = "😕 Niente da tradurre"; return; }
    trCache[key] = { ...c, at: Date.now() }; trSave(); log(`🌐 tradotto «${t.title}» da ${c.src || "?"} a ${lang} (${Object.keys(c.m).length} righe)`);
  } else { c.at = Date.now(); trSave(); }
  if (!still()) return;
  if (String(c.src).split("-")[0] === lang) { $("trInfo").textContent = "La canzone è già in " + langName(lang); return; }
  const same = (a, b) => norm(a) === norm(b);
  box.querySelectorAll("p").forEach((p, i) => { const o = String(L[i] || "").trim(), tr = o && c.m[o]; if (tr && !same(tr, o)) p.insertAdjacentHTML("beforeend", `<span class="tr">${esc(tr)}</span>`); });
  const n = langName(c.src); box.classList.add("trd"); $("trInfo").textContent = n ? (/^[aeiou]/.test(n) ? "Tradotta dall'" : /^(s[^aeiou]|z|gn|ps)/.test(n) ? "Tradotta dallo " : "Tradotta dal ") + n : "";
  lyrScroll(true);
}
$("trLang").innerHTML = TR_LANGS.map(([c, n]) => `<option value="${c}">${n}</option>`).join("");
$("trBtn").onclick = () => { EM.trOn = !EM.trOn; ls.set("trOn", EM.trOn); trApply(); };
$("trLang").onchange = e => { EM.trLang = e.target.value; ls.set("trLang", EM.trLang); trApply(); };
paintTr();
// 🎙 i sottotitoli del video di YouTube: prima quelli scritti a mano, se no quelli automatici
const CAP_CLIENTS = [{ clientName: "WEB", clientVersion: "2.20251120.01.00" }, { clientName: "ANDROID", clientVersion: "19.44.38", androidSdkVersion: 34 }];
async function capFind(t, orig) {
  let vid = EM.ytCache[t.id]; if (!vid && canYT()) vid = await ytFind(t); if (!vid) return null;
  let tracks = [];
  for (const c of CAP_CLIENTS) {
    const txt = await ytReq("player", JSON.stringify({ context: { client: { ...c, hl: "it", gl: "IT" } }, videoId: vid }));
    try { tracks = JSON.parse(txt)?.captions?.playerCaptionsTracklistRenderer?.captionTracks || []; } catch (e) { tracks = []; }
    if (tracks.length) break;
  }
  if (!tracks.length) { log(`trascrizione: il video ${vid} non ha sottotitoli`); return null; }
  const man = tracks.filter(x => x.kind !== "asr"), asr = tracks.find(x => x.kind === "asr");
  // quelli a mano nella lingua della canzone (= quella dei sottotitoli automatici), se no italiano/inglese, se no quelli automatici
  const tr = orig ? (man.find(x => asr && x.languageCode === asr.languageCode) || asr || man[0])        // per mettere a tempo il testo: nella lingua in cui si canta
    : man.find(x => asr && x.languageCode === asr.languageCode) || man.find(x => /^it/.test(x.languageCode)) || man.find(x => /^en/.test(x.languageCode)) || asr || man[0];
  const xml = await ytReq("tt", String(tr.baseUrl).replace(/&fmt=[^&]*/, ""));
  const lines = capParse(xml); log(`trascrizione: ${tr.kind === "asr" ? "automatica" : "sottotitoli"} ${tr.languageCode} → ${lines.length} righe`);
  return lines.length >= 4 ? { lines, auto: tr.kind === "asr", length: lines.length } : null;
}
// ⏱ mette a tempo un testo "semplice": cerca ogni riga, in ordine, tra le parole della trascrizione di YouTube (che ha i tempi)
function lyrAlign(plain, cap) {
  const nw = x => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/['’`]/g, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const W = [];
  cap.forEach((c, i) => { const ws = nw(c.x); const span = Math.max(0.5, Math.min(((cap[i + 1]?.t ?? c.t + 3) - c.t), 8)); ws.forEach((w, k) => W.push({ w, t: c.t + span * k / ws.length })); });
  if (W.length < 15) return null;
  const out = String(plain).split(/\r?\n/).map(x => x.trim()).filter(x => x && !/^[\[(].*[\])]$/.test(x)).map(x => ({ x, w: nw(x), t: null }));
  const rows = out.filter(l => l.w.length); if (rows.length < 4) return null;
  let p = 0, hit = 0;
  for (const L of rows) {
    const n = L.w.length, end = Math.min(W.length, p + 60 + n * 3); let best = -1, bs = 0;
    for (let s = p; s < end; s++) {
      if (W[s].w !== L.w[0] && W[s].w !== L.w[1] && W[s + 1]?.w !== L.w[0]) continue;         // la riga deve iniziare più o meno qui
      const pool = W.slice(s, s + n + 2).map(o => o.w); let m = 0;
      for (const w of L.w) { const k = pool.indexOf(w); if (k >= 0) { m++; pool.splice(k, 1); } }
      const sc = m / n - (s - p) * 0.002;                                                       // a parità, la più vicina
      if (sc > bs) { bs = sc; best = s; }
    }
    if (best >= 0 && W[best].w !== L.w[0] && W[best + 1]?.w === L.w[0]) best++;                // parte dalla prima parola vera
    if (best >= 0 && bs >= (n <= 2 ? 0.99 : 0.5)) { L.t = W[best].t; p = best + Math.max(1, Math.floor(n * 0.6)); hit++; }
  }
  if (hit < Math.max(4, rows.length * 0.5)) return null;
  // le righe non trovate: le metto in mezzo tra quelle trovate
  const known = rows.map((l, i) => l.t != null ? i : -1).filter(i => i >= 0);
  rows.forEach((l, i) => {
    if (l.t != null) return;
    const a = known.filter(k => k < i).pop(), b = known.find(k => k > i);
    if (a != null && b != null) l.t = rows[a].t + (rows[b].t - rows[a].t) * (i - a) / (b - a);
    else if (b != null) l.t = Math.max(0, rows[b].t - 2.5 * (b - i));
    else l.t = rows[a].t + 2.5 * (i - a);
  });
  for (let i = 1; i < rows.length; i++) if (rows[i].t <= rows[i - 1].t) rows[i].t = rows[i - 1].t + 0.3;   // sempre in avanti
  return { lines: rows.map(l => ({ t: l.t, x: l.x })), hit };
}
function capParse(xml) {
  if (!xml || !/<(text|p)\b/.test(xml)) return [];
  const d = new DOMParser().parseFromString(xml, "text/xml"), out = [];
  const clean = s => String(s || "").replace(/\s+/g, " ").replace(/^[-–]\s*/, "").trim();
  for (const n of d.querySelectorAll("text")) out.push({ t: +n.getAttribute("start") || 0, x: clean(n.textContent) });            // formato vecchio (secondi)
  if (!out.length) for (const n of d.querySelectorAll("p")) out.push({ t: (+n.getAttribute("t") || 0) / 1000, x: clean(n.textContent) });   // formato nuovo (millisecondi)
  // via le righe solo "[Musica]", "♪", "[Applausi]"…
  return out.filter(l => l.x && !/^[\[(（].*[\])）]$/.test(l.x) && !/^[♪♫\s]+$/.test(l.x)).map(l => ({ t: l.t, x: l.x.replace(/[♪♫]/g, "").trim() || "♪" }));
}
async function lyrOvh(t) {
  const c = new AbortController(), to = setTimeout(() => c.abort(), 8000);
  try { const r = await fetch(`https://api.lyrics.ovh/v1/${encodeURIComponent(t.artist)}/${encodeURIComponent(lyrClean(t.title))}`, { signal: c.signal }); if (!r.ok) return ""; const j = await r.json(); return String(j.lyrics || "").replace(/^Paroles de la chanson[^\n]*\n/i, "").trim(); }
  catch (e) { return ""; } finally { clearTimeout(to); }
}
$("npLyr").addEventListener("wheel", () => { EM.lyrUser = Date.now(); }, { passive: true });
$("npLyr").addEventListener("touchmove", () => { EM.lyrUser = Date.now(); }, { passive: true });
function lyrTick(t) {
  const L = EM.lyr; if (!L) return;
  const o = lyrOff(); let i = -1; for (let k = 0; k < L.length; k++) { if (L[k].t + o <= t + 0.15) i = k; else break; }
  // se la riga accesa sullo schermo non è quella giusta (dopo un salto, o se qualcosa l'ha cancellata) la riallineo comunque
  const shown = $("npLyr").querySelector("p.on"), ok = i < 0 ? !shown : shown?.dataset.i === String(i);
  if (i === EM.lyrI && ok) return; EM.lyrI = i;
  $("npLyr").querySelectorAll("p").forEach((p, k) => { p.classList.toggle("on", k === i); p.classList.toggle("past", k < i); });
  lyrScroll(false);
}
function lyrScroll(force) {
  if (!EM.lyr || (!force && Date.now() - (EM.lyrUser || 0) < 3500)) return;
  const box = $("npLyr"), p = box.querySelector("p.on"); if (!p || !box.classList.contains("on")) return;
  box.scrollTop = p.offsetTop - box.clientHeight * 0.35;
}

/* ⏱ SINCRONIZZA A MANO: se il testo va avanti o indietro, tocchi la riga che senti adesso (o usi ±0,5 s). Salvato per ogni canzone. */
EM.lyrOffs = ls.get("lyrOff", {});
const lyrOff = () => (EM.cur && EM.lyrOffs[EM.cur.id]) || 0;
const fmtOff = o => (o > 0 ? "+" : o < 0 ? "−" : "") + String(Math.abs(Math.round(o * 10) / 10)).replace(".", ",") + " s";
function setLyrOff(o) {
  if (!EM.cur) return; o = Math.round(Math.max(-60, Math.min(60, o)) * 10) / 10;
  if (Math.abs(o) < 0.05) delete EM.lyrOffs[EM.cur.id]; else EM.lyrOffs[EM.cur.id] = o;
  const k = Object.keys(EM.lyrOffs); if (k.length > 300) delete EM.lyrOffs[k[0]]; ls.set("lyrOff", EM.lyrOffs);
  log(`⏱ «${EM.cur.title}»: testo spostato di ${fmtOff(o)}`);
  $("syncVal").textContent = fmtOff(o); EM.lyrI = -2; EM.lyrUser = 0; lyrTick(curTime()); lyrScroll(true);
}
function syncMode(on) {
  EM.syncOn = !!on && !!EM.lyr; $("lyrBar").classList.toggle("sync", EM.syncOn); $("npLyr").classList.toggle("syncing", EM.syncOn);
  $("syncVal").textContent = fmtOff(lyrOff()); $("syncBtn").classList.toggle("set", !!lyrOff());
  // il testo è per una versione più lunga/corta di quella che suona: il tasto ⏱ lampeggia un po' per farsi notare
  const len = EM.cur && (EM.ytLen[EM.cur.id] || EM.cur.dur); $("syncBtn").classList.toggle("hint", !EM.syncOn && !lyrOff() && !!EM.lyr && !!EM.lyrDur && !!len && Math.abs(EM.lyrDur - len) > 3);
}
$("syncBtn").onclick = () => { if (!EM.lyr) { toast("Qui non c'è un testo sincronizzato da sistemare"); return; } syncMode(!EM.syncOn); };
$("syncOk").onclick = () => syncMode(false);
$("lyrBar").querySelectorAll(".sync-ctl button[data-d]").forEach(b => b.onclick = () => { const d = +b.dataset.d; setLyrOff(d ? lyrOff() + d : 0); });

/* 👥 AMICI CHE ASCOLTANO: Eco mi dice chi sta ascoltando cosa; sulle copertine metto le loro foto in alto a sinistra, in fila */
EM.listen = []; EM.listenSig = "";
function listenRead() {
  let o = null;
  try { const t = window.EcoMusicNative?.listen?.(); if (t) o = JSON.parse(t); } catch (e) {}
  if (!o) try { o = JSON.parse(localStorage.getItem("eco-listen") || "null"); } catch (e) {}
  const L = o?.at && Date.now() - o.at < 150000 && Array.isArray(o.list) ? o.list.filter(x => x && x.title).slice(0, 30) : [];
  const sig = JSON.stringify(L.map(x => [x.id, x.dz, x.title, x.ph?.length])); if (sig === EM.listenSig) return;
  EM.listenSig = sig; EM.listen = L; listenPaint();
}
const lisFirst = a => norm(a || "").split(" ")[0] || "";
function listenFor(id, title, artist) {
  if (!EM.listen.length) return [];
  const nt = norm(title || ""), na = norm(artist || "");
  return EM.listen.filter(f => (f.dz && String(id) === "dz" + f.dz) || (nt && norm(f.title) === nt && (!f.artist || na.includes(lisFirst(f.artist)))));
}
function listenAv(L, cls) {
  const ini = n => esc(String(n || "?").trim().split(/\s+/).map(w => w[0]).join("").slice(0, 2).toUpperCase());
  const who = L.map(f => f.nm).join(", ");
  return `<span class="lis ${cls || ""}" title="${esc(who)} ${L.length > 1 ? "stanno" : "sta"} ascoltando">` + L.slice(0, 4).map(f => /^data:image\/|^https:/.test(f.ph || "") ? `<i style="background-image:url('${esc(f.ph)}')"></i>` : `<i class="ini">${ini(f.nm)}</i>`).join("") + (L.length > 4 ? `<i class="more">+${L.length - 4}</i>` : "") + `</span>`;
}
let lisObs = null, lisT = 0;
function listenPaint() {
  lisObs?.disconnect();
  try {
    document.querySelectorAll(".lis").forEach(e => e.remove());
    if (!EM.listen.length) return;
    document.querySelectorAll(".card[data-id]").forEach(c => { const L = listenFor(c.dataset.id, c.querySelector(":scope > b")?.textContent, c.querySelector(":scope > span:not(.cv)")?.textContent); if (L.length) c.querySelector(".cv")?.insertAdjacentHTML("beforeend", listenAv(L)); });
    document.querySelectorAll(".row[data-id]").forEach(r => { const L = listenFor(r.dataset.id, r.querySelector(".rt > b")?.textContent, r.querySelector(".rt > span")?.textContent); if (L.length) r.querySelector(".rt > b")?.insertAdjacentHTML("afterbegin", listenAv(L, "sm")); });
    const t = EM.cur; if (t) { const L = listenFor(t.id, t.title, artistsText(t)); if (L.length) $("npCoverBox")?.insertAdjacentHTML("beforeend", listenAv(L, "big")); }
  } finally { lisObs?.observe(document.body, { childList: true, subtree: true }); }
}
// le liste si ridisegnano spesso: quando cambia la pagina rimetto le fotine (solo se c'è qualcuno che ascolta)
lisObs = new MutationObserver(() => { if (!EM.listen.length) return; clearTimeout(lisT); lisT = setTimeout(listenPaint, 150); });
lisObs.observe(document.body, { childList: true, subtree: true });
setInterval(listenRead, 5000); setTimeout(listenRead, 1500);
addEventListener("storage", e => { if (e.key === "eco-listen") listenRead(); });

/* ================= 📂 PLAYLIST ================= */
const plSave = () => { ls.set("pls", EM.pls); try { shChanged(); } catch (e) {} };
function plCover(list, big, pl) {
  const own = pl?.cv?.i; if (own && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(own)) return `<div class="pcov one"><img src="${own}" alt=""></div>`;
  const c = [...new Set(list.map(t => t.coverS || t.cover).filter(Boolean))].slice(0, 4);
  if (!c.length) return `<div class="pcov none"><svg viewBox="0 0 24 24" style="width:${big ? 60 : 22}px;height:${big ? 60 : 22}px"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg></div>`;
  return c.length < 4 ? `<div class="pcov one"><img src="${esc(c[0])}" alt=""></div>` : `<div class="pcov">${c.map(u => `<img src="${esc(u)}" alt="">`).join("")}</div>`;
}
// la libreria a sinistra nell'ordine che vuoi tu (trascina per spostare)
function libItems() {
  const items = [{ k: "liked", h: `<button class="li${EM.list === "liked" && EM.view === "list" ? " on" : ""}" data-key="liked" data-pl="liked"><span class="lc liked">${HEART}</span><span class="lt"><b>Brani che ti piacciono</b><span>Playlist · ${EM.likedT.length} brani</span></span></button>` },
    ...(offOK() ? [{ k: "off", h: `<button class="li${EM.list === "off" && EM.view === "list" ? " on" : ""}" data-key="off" data-pl="off"><span class="lc off">${MI.down}</span><span class="lt"><b>${OFF_NAME}</b><span>Playlist · ${offTracks().length} brani${offPending().length ? ` · ⏳ ${offPending().length}` : ""}</span></span></button>` }] : []),
    ...EM.pls.map(p => ({ k: "pl:" + p.id, h: `<button class="li${EM.list === p.id && EM.view === "list" ? " on" : ""}" data-key="pl:${esc(p.id)}" data-pl="${esc(p.id)}"><span class="lc">${plCover(p.tracks, false, p)}</span><span class="lt"><b>${esc(p.name)}</b><span>${plSub(p)}</span></span></button>` })),
    ...EM.likedA.map(a => ({ k: "ar:" + a.id, h: `<button class="li" data-key="ar:${a.id}" data-art="${a.id}"><span class="lc" style="border-radius:50%">${a.pic ? `<img src="${esc(a.pic)}" alt="" style="width:100%;height:100%;object-fit:cover" draggable="false">` : ""}</span><span class="lt"><b>${esc(a.name)}</b><span>Artista</span></span></button>` }))];
  const ord = ls.get("lib-order", []), pos = k => { const i = ord.indexOf(k); return i < 0 ? -1 : i; };
  if (offOK() && ord.length && !ord.includes("off")) { const i = ord.indexOf("liked"); ord.splice(i < 0 ? 0 : i + 1, 0, "off"); ls.set("lib-order", ord); }   // la prima volta: subito sotto "Brani che ti piacciono"
  else if (offOK() && !ord.length) { /* ordine mai toccato: liked, poi off (le nuove restano nell'ordine in cui le metto qui) */ }
  // prima TUTTE le playlist, poi TUTTI gli artisti; dentro ogni gruppo: quelle nuove (mai spostate) in cima, le altre come le hai messe tu
  const grp = k => k.startsWith("ar:") ? 1 : 0;
  return items.map((x, i) => ({ ...x, i })).sort((a, b) => (grp(a.k) - grp(b.k)) || (pos(a.k) - pos(b.k)) || (a.i - b.i)).map(x => x.h).join("");
}
// trascina per riordinare: col mouse trascini subito, col dito tieni premuto un attimo e poi trascini
function sortable(box) {
  if (box.__sort) return; box.__sort = true;
  let drag = null, pressT = 0, start = null, justDragged = 0, lastY = 0, scrollRaf = 0;
  const items = () => [...box.querySelectorAll(".li[data-key]")];
  const grp = el => el.dataset.key.startsWith("ar:") ? 1 : 0;               // playlist con playlist, artisti con artisti
  // il contenitore che scorre (la colonna a sinistra o la pagina Libreria)
  const scroller = () => { let e = box; while (e && e !== document.body) { const c = getComputedStyle(e); if (/(auto|scroll)/.test(c.overflowY) && e.scrollHeight > e.clientHeight + 2) return e; e = e.parentElement; } return null; };
  const place = y => {
    const others = items().filter(x => x !== drag.el && grp(x) === grp(drag.el));
    if (!others.length) return;
    const after = others.find(x => { const r = x.getBoundingClientRect(); return y < r.top + r.height / 2; });
    if (after) after.before(drag.ph); else others[others.length - 1].after(drag.ph);
  };
  // vicino al bordo la lista scorre da sola (più sei vicino, più va veloce)
  const autoScroll = () => {
    scrollRaf = 0; if (!drag) return;
    const sc = scroller(); if (!sc) return;
    const r = sc.getBoundingClientRect(), zone = Math.min(70, r.height / 4);
    let v = 0;
    if (lastY < r.top + zone) v = -Math.ceil((r.top + zone - lastY) / zone * 14);
    else if (lastY > r.bottom - zone) v = Math.ceil((lastY - (r.bottom - zone)) / zone * 14);
    if (v) { const before = sc.scrollTop; sc.scrollTop += v; if (sc.scrollTop !== before) place(lastY); scrollRaf = requestAnimationFrame(autoScroll); }
  };
  const begin = (el, e) => {
    const r = el.getBoundingClientRect();
    drag = { el, dy: e.clientY - r.top, ph: document.createElement("div") };
    drag.ph.className = "li-ph"; drag.ph.style.height = r.height + "px"; el.after(drag.ph);
    Object.assign(el.style, { position: "fixed", left: r.left + "px", top: r.top + "px", width: r.width + "px", zIndex: 80 }); el.classList.add("li-drag");
    try { navigator.vibrate?.(15); } catch (er) {}
  };
  box.addEventListener("pointerdown", e => {
    const el = e.target.closest(".li[data-key]"); if (!el || e.button > 0) return;
    start = { el, x: e.clientX, y: e.clientY, id: e.pointerId, touch: e.pointerType !== "mouse" };
    if (start.touch) pressT = setTimeout(() => { if (start) { begin(start.el, { clientY: start.y }); try { box.setPointerCapture(start.id); } catch (er) {} } }, 380);
  });
  box.addEventListener("pointermove", e => {
    if (!start) return;
    if (!drag) {
      const d = Math.hypot(e.clientX - start.x, e.clientY - start.y);
      if (start.touch) { if (d > 10) { clearTimeout(pressT); start = null; } return; }   // col dito: ti stavi solo muovendo nella lista
      if (d < 6) return; begin(start.el, e); try { box.setPointerCapture(e.pointerId); } catch (er) {}
    }
    e.preventDefault();
    lastY = e.clientY; drag.el.style.top = (e.clientY - drag.dy) + "px";
    place(e.clientY);
    if (!scrollRaf) scrollRaf = requestAnimationFrame(autoScroll);
  });
  const end = () => {
    clearTimeout(pressT); start = null; cancelAnimationFrame(scrollRaf); scrollRaf = 0; if (!drag) return;
    const { el, ph } = drag; drag = null;
    ph.replaceWith(el); el.removeAttribute("style"); el.classList.remove("li-drag"); justDragged = Date.now();
    ls.set("lib-order", items().map(x => x.dataset.key)); paintLib();
  };
  box.addEventListener("pointerup", end); box.addEventListener("pointercancel", end);
  box.addEventListener("click", e => { if (Date.now() - justDragged < 400) { e.stopPropagation(); e.preventDefault(); } }, true);
  box.addEventListener("contextmenu", e => { if (drag || start?.touch) e.preventDefault(); });
}
const plSub = p => p.shared ? `${p.shared.m === "live" && p.shared.st === "ok" ? "🔄" : "📌"} Di ${esc(p.shared.by || "un amico")} · ${p.tracks.length} brani`
  : `Playlist · ${p.tracks.length} brani${(p.shares || []).some(x => x.st === "ok") ? " · 🔗 condivisa" : ""}`;
const isLiveIn = p => p?.shared && p.shared.m === "live" && p.shared.st === "ok";   // condivisa con me e sempre aggiornata: non si modifica
function bindLib(box) {
  box.querySelectorAll("[data-pl]").forEach(b => { b.onclick = () => openList(b.dataset.pl); if (b.dataset.pl !== "liked" && b.dataset.pl !== "off") b.oncontextmenu = e => { e.preventDefault(); plMenu(EM.pls.find(p => p.id === b.dataset.pl), { x: e.clientX, y: e.clientY }); }; });
  box.querySelectorAll("[data-art]").forEach(b => b.onclick = () => artist(+b.dataset.art));
}
function paintLib() { const s2 = $("sideLib"); s2.innerHTML = libItems(); bindLib(s2); sortable(s2); if (EM.view === "lib") paintLibView(); }
function paintLibView() {
  const v = $("vLib");
  v.innerHTML = `<div class="acts" style="justify-content:space-between;margin-top:10px;flex-wrap:wrap"><div class="hello" style="margin:0">La tua libreria</div><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="pill${EM.sync ? " sy-on" : ""}" id="plSync">${EM.sync ? "🔗 Collegato" : "💻📱 Collega PC e telefono"}</button><button class="pill" id="plLink">🔗 Apri link</button><button class="pill" id="plNew2">＋ Crea playlist</button></div></div><div class="list" style="margin-top:10px">${libItems()}</div>`;
  bindLib(v); sortable(v.querySelector(".list")); $("plNew2").onclick = plCreate; $("plLink").onclick = shAskLink; $("plSync").onclick = () => syDialog();
}
function openList(id) {
  if (id === "off") return openOff();
  const liked = id === "liked", p = liked ? null : EM.pls.find(x => x.id === id); if (!liked && !p) return;
  EM.list = id; show("list"); paintLib();
  const list = liked ? EM.likedT : p.tracks, name = liked ? "Brani che ti piacciono" : p.name;
  const v = $("vList");
  const canEd = !liked && plCanEdit(p);
  v.innerHTML = `<div class="big-head"><div class="hc">${liked ? `<div class="lc liked" style="width:100%;height:100%;display:grid;place-items:center">${HEART.replace("<svg", '<svg style="width:70px;height:70px"')}</div>` : plCover(list, true, p)}${canEd ? `<button class="cv-plus" id="lCov" title="Cambia la copertina">＋</button>` : ""}</div>
    <div><small>${p?.shared ? `Playlist condivisa da ${esc(p.shared.by || "un amico")} · ${isLiveIn(p) ? "🔄 sempre aggiornata" : p.shared.st === "stop" ? "⏸ aggiornamenti fermati" : "📌 copia"}` : (p?.shares || []).some(x => x.st === "ok") ? "Playlist · 🔗 condivisa" : "Playlist"}</small><h1>${esc(name)}${canEd ? `<button class="pl-pen" id="lPen" title="Rinomina"><svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg></button>` : ""}</h1><small>${list.length} brani${list.length ? " · " + fmt(list.reduce((a, t) => a + (t.dur || 0), 0)).replace(/:(\d+)$/, " min") : ""}</small></div></div>
    <div class="acts"><button class="bigplay" id="lPlay" title="Riproduci">${ICON.play}</button><button class="shufplay" id="lShuf" title="Riproduci in ordine casuale">${MI.shuffle}<span>Casuale</span></button>${liked ? "" : `<button class="ic" id="lMore" title="Altro">${DOTS}</button>`}</div>`
    + (!liked && colOn(p) ? `<div class="col-note">👥 Playlist di gruppo: tutti possono aggiungere canzoni, ognuno può togliere solo le sue</div>` : "")
    + (list.length ? rows(list, true, "", !liked && colOn(p) ? t => colAv(p, t) : null) : `<div class="empty-msg">${liked ? "Tocca il ❤ su una canzone e la trovi qui" : "Questa playlist è vuota: nei ⋯ di una canzone scegli «Aggiungi a playlist»"}</div>`);
  bindRows(v, list, name, liked ? null : p.id);
  $("lPlay").onclick = () => { if (!list.length) return; if (EM.shuffle) { EM.shuffle = false; ls.set("shuf", false); paintModes(); } playTrack(list[0], list, name); };
  $("lShuf").onclick = () => playShuffled(list, name);
  if ($("lMore")) $("lMore").onclick = () => plMenu(p, $("lMore"));
  if ($("lPen")) $("lPen").onclick = () => plRename(p);
  if ($("lCov")) $("lCov").onclick = () => plPickCover(p);
}
// "Riproduci casualmente": accendo il Casuale e parto da una canzone a caso della lista
function playShuffled(list, name) {
  if (!list?.length) return;
  EM.shuffle = true; ls.set("shuf", true); paintModes();
  playTrack(list[Math.floor(Math.random() * list.length)], list, name); toast("🔀 In ordine casuale");
}
function plCreate(addTrack) {
  ask("Nuova playlist", "", "La mia playlist #" + (EM.pls.length + 1), name => {
    const p = { id: "p" + Date.now().toString(36), name: name.slice(0, 60), tracks: addTrack?.id ? [slim(addTrack)] : [], at: Date.now() };
    EM.pls.unshift(p); plSave(); paintLib(); toast(addTrack?.id ? `➕ Aggiunta a ${p.name}` : `📂 Playlist «${p.name}» creata`); if (!addTrack?.id) openList(p.id);
  });
}
function plAdd(p, t) {
  if (p.tracks.some(x => x.id === t.id)) { toast("È già in questa playlist"); return; }
  if (isLiveIn(p)) { colAddMine(p, t); return; }                       // playlist di un amico: la aggiungo "a nome mio"
  p.tracks.push(colOn(p) ? { ...slim(t), by: { u: colMe(p), n: myName() } } : slim(t)); plSave(); paintLib(); toast(`➕ Aggiunta a ${p.name}`); if (EM.view === "list" && EM.list === p.id) openList(p.id); }
function plRemove(pid, t) {
  const p = EM.pls.find(x => x.id === pid); if (!p) return;
  t = p.tracks.find(x => x.id === t.id) || t;
  if (!colCanDel(p, t)) { toast(`🙅 L'ha aggiunta ${colWho(p, t)}: puoi togliere solo le canzoni che hai aggiunto tu`); return; }
  if (isLiveIn(p)) { colDelMine(p, t); return; }
  p.tracks = p.tracks.filter(x => x.id !== t.id); plSave(); paintLib(); openList(pid); toast("Tolta dalla playlist"); }
function plMenu(p, at) {
  if (!p) return;
  if (p.shared) return menu([["Riproduci", () => p.tracks.length && playTrack(p.tracks[0], p.tracks, p.name), "play"],
    ["Riproduci casualmente", () => playShuffled(p.tracks, p.name), "shuffle"],
    ["Salva una copia mia", () => { const c = { id: "p" + Date.now().toString(36), name: p.name + " (copia)", tracks: p.tracks.map(slim), at: Date.now() }; EM.pls.unshift(c); plSave(); paintLib(); toast(`📂 Copia salvata: «${c.name}»`); openList(c.id); }, "plus"],
    "-", ["Rimuovi dalla libreria", () => confirmBox(`Rimuovere «${p.name}»?`, `Sparisce dalla tua libreria. Se ${p.shared.by || "chi te l'ha mandata"} te la rimanda, la ritrovi.`, () => { shUnsub(p.shared.id); EM.pls = EM.pls.filter(x => x.id !== p.id); plSave(); if (EM.list === p.id) { EM.list = null; show("lib"); } paintLib(); toast("Playlist rimossa"); }), "trash"]], at);
  menu([["Condividi…", () => shDialog(p), "share"],
    ["Rinomina", () => plRename(p), "edit"], ["Cambia copertina", () => plPickCover(p), "plus"],
    ["Riproduci", () => p.tracks.length && playTrack(p.tracks[0], p.tracks, p.name), "play"],
    ["Riproduci casualmente", () => playShuffled(p.tracks, p.name), "shuffle"],
    "-", ["Elimina playlist", () => confirmBox(`Eliminare «${p.name}»?`, (p.shares || []).some(x => x.st === "ok") ? "È condivisa: sparirà anche a chi l'ha ricevuta." : "Le canzoni restano su EcoMusic, sparisce solo questa playlist.", () => { (p.shares || []).forEach(x => { if (x.st !== "del") shSet(p, x, "del"); }); EM.pls = EM.pls.filter(x => x.id !== p.id); plSave(); if (EM.list === p.id) { EM.list = null; show("lib"); } paintLib(); toast("Playlist eliminata"); }), "trash"]], at);
}
function trackMenu(t, at, fromPl) {
  menu([[isLiked(t) ? "Non mi piace più" : "Mi piace", () => likeTrack(t), isLiked(t) ? "unlike" : "like"],
    ["Aggiungi a playlist…", () => addToMenu(t, at), "plus"],
    ["Riproduci dopo", () => { if (!EM.q.length) return playTrack(t, [t], "EcoMusic"); EM.q.splice(EM.qi + 1, 0, t); paintQueue(); toast("⏭ La senti dopo questa"); }, "next"],
    ...(t.artistId ? [["Vai all'artista", () => { closeNp(); artist(t.artistId); }, "artist"]] : []),
    "-", offItem(t), ["Condividi…", () => shareMenu(t, at), "share"],
    ...(fromPl && (pl => colCanDel(pl, pl?.tracks.find(x => x.id === t.id) || t))(EM.pls.find(x => x.id === fromPl)) ? ["-", ["Togli da questa playlist", () => plRemove(fromPl, t), "trash"]] : [])], at);
}
function addToMenu(t, at) {
  const sh = EM.pls.filter(p => colOn(p)), mine = EM.pls.filter(p => !colOn(p) && !(p.shared && p.shared.st === "del"));
  menu([["Nuova playlist", () => plCreate(t), "plus"],
    ...(mine.length ? ["-", { h: "Le tue playlist" }] : []), ...mine.map(p => [p.name, () => plAdd(p, t), "list"]),
    ...(sh.length ? ["-", { h: "Le tue playlist condivise" }] : []), ...sh.map(p => [p.shared ? `${p.name} · di ${p.shared.by || "un amico"}` : `${p.name} · 🔗 tua`, () => plAdd(p, t), "share"])], at);
}
// menu a tendina vicino al bottone (o al punto del clic destro)
// le icone del menu: tutte larghe uguali, così le scritte partono tutte dallo stesso punto
const MI = {
  like: `<svg viewBox="0 0 24 24"><path d="M12 20.5s-7.5-4.6-9.6-9.2C.9 7.8 3 4 6.8 4c2.2 0 3.6 1.2 5.2 3 1.6-1.8 3-3 5.2-3 3.8 0 5.9 3.8 4.4 7.3-2.1 4.6-9.6 9.2-9.6 9.2z"/></svg>`,
  unlike: `<svg viewBox="0 0 24 24" class="mi-on"><path d="M12 20.5s-7.5-4.6-9.6-9.2C.9 7.8 3 4 6.8 4c2.2 0 3.6 1.2 5.2 3 1.6-1.8 3-3 5.2-3 3.8 0 5.9 3.8 4.4 7.3-2.1 4.6-9.6 9.2-9.6 9.2z"/></svg>`,
  plus: `<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>`,
  next: `<svg viewBox="0 0 24 24"><path d="M3 6h12M3 12h12M3 18h7"/><path d="M15 15l5 3-5 3z" fill="currentColor"/></svg>`,
  artist: `<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5"/></svg>`,
  trash: `<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>`,
  list: `<svg viewBox="0 0 24 24"><path d="M3 6h13M3 12h13M3 18h8"/><circle cx="18" cy="17" r="2.5"/><path d="M20.5 17V9"/></svg>`,
  edit: `<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>`,
  play: `<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12.5-7.5z" fill="currentColor"/></svg>`,
  shuffle: `<svg viewBox="0 0 24 24"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>`,
  down: `<svg viewBox="0 0 24 24"><path d="M12 4v11M7 10.5l5 5 5-5M5 20h14"/></svg>`,
  yt: `<svg viewBox="0 0 24 24"><rect x="2.5" y="5.5" width="19" height="13" rx="4"/><path d="M10 9.2v5.6l4.8-2.8z" fill="currentColor"/></svg>`,
  link: `<svg viewBox="0 0 24 24"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/></svg>`,
  ok: `<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`,
  share: `<svg viewBox="0 0 24 24"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/></svg>`,
};
function menu(items, at) {
  const m = $("menu");
  m.innerHTML = items.map((it, i) => it === "-" ? "<hr>" : it.h ? `<div class="mh">${esc(it.h)}</div>` : `<button data-i="${i}"><span class="mi">${MI[it[2]] || ""}</span><span class="ml">${esc(it[0])}</span></button>`).join("");
  m.querySelectorAll("button").forEach(b => b.onclick = e => { e.stopPropagation(); closeMenu(); items[+b.dataset.i][1](); });
  m.classList.add("on");
  const r = at?.getBoundingClientRect ? at.getBoundingClientRect() : { left: at.x, right: at.x, top: at.y, bottom: at.y };
  const W = m.offsetWidth, H = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(innerWidth - W - 8, r.right - W)) + "px";
  m.style.top = (r.bottom + H + 8 < innerHeight ? r.bottom + 4 : Math.max(8, r.top - H - 4)) + "px";
  setTimeout(() => addEventListener("pointerdown", closeMenuOut, { once: true }), 0);
}
function closeMenuOut(e) { if (!$("menu").contains(e.target)) closeMenu(); else addEventListener("pointerdown", closeMenuOut, { once: true }); }
function closeMenu() { $("menu").classList.remove("on"); }
function ask(title, text, val, ok) {
  const m = $("modal"); m.innerHTML = `<div class="mbox"><h3>${esc(title)}</h3>${text ? `<p>${esc(text)}</p>` : ""}<input id="askIn" maxlength="60" value="${esc(val)}"><div class="mbtns"><button id="askNo">Annulla</button><button class="ok" id="askOk">Salva</button></div></div>`;
  m.classList.add("on"); const inp = $("askIn"); setTimeout(() => { inp.focus(); inp.select(); }, 30);
  const done = y => { const v = inp.value.trim(); m.classList.remove("on"); if (y && v) ok(v); };
  $("askOk").onclick = () => done(true); $("askNo").onclick = () => done(false); inp.onkeydown = e => { if (e.key === "Enter") done(true); else if (e.key === "Escape") done(false); };
  m.onclick = e => { if (e.target === m) done(false); };
}
function confirmBox(title, text, ok, okTxt = "Elimina") {
  const m = $("modal"); m.innerHTML = `<div class="mbox"><h3>${esc(title)}</h3><p>${esc(text)}</p><div class="mbtns"><button id="cNo">Annulla</button><button class="danger" id="cOk">${esc(okTxt)}</button></div></div>`;
  m.classList.add("on"); $("cOk").onclick = () => { m.classList.remove("on"); ok(); }; $("cNo").onclick = () => m.classList.remove("on"); m.onclick = e => { if (e.target === m) m.classList.remove("on"); };
}
$("plNew").onclick = () => plCreate();

/* =====================================================================
   ⋮ nella schermata della canzone: Scarica Offline · Condividi
   ===================================================================== */
function moreMenu(t, at) { menu([offItem(t), ["Condividi…", () => shareMenu(t, at), "share"]], at); }
function shareMenu(t, at) { menu([{ h: "Condividi «" + t.title + "»" }, ["Condividi con EcoMusic", () => shareEM(t), "link"], ["Condividi con YouTube", () => shareYT(t), "yt"]], at); }
const EM_SITE = "https://gabri02-code.github.io/eco/EcoMusic/";   // i link condivisi puntano al sito: nelle chat diventano blu e si toccano
const SONG_RE = /(?:ecomusic:\/\/brano\/|\/EcoMusic\/#brano\/)(\d{1,15})/;
async function shareOut(text, okMsg) {
  try { if (navigator.share && touchUI() && !window.EcoMusicNative) { await navigator.share({ text }); return; } } catch (e) { if (e?.name === "AbortError") return; }
  if (await shCopy(text)) { toast(okMsg); return; }
  const m = $("modal"); m.innerHTML = `<div class="mbox"><h3>Copia e mandalo</h3><textarea readonly class="sh-txt">${esc(text)}</textarea><div class="mbtns"><button class="ok" id="soOk">Fatto</button></div></div>`;
  m.classList.add("on"); $("soOk").onclick = () => m.classList.remove("on"); setTimeout(() => m.querySelector("textarea").select(), 30);
}
// 🎧 con EcoMusic: il tuo amico copia il messaggio, apre EcoMusic e la canzone parte
function shareEM(t) {
  if (!t.dz) { toast("😕 Questa canzone c'è solo nella tua cartella Offline: non la posso condividere"); return; }
  const msg = `🎧 Ascolta «${t.title}» di ${artistsText(t)} su EcoMusic!

👉 Tocca il link per aprirla (si apre nel browser, anteprima di 30 s).
Per sentirla intera: se hai l'app Eco, copia il link e apri EcoMusic → ti chiede «La ascolti?» → «▶ Ascolta».

🔗 ${EM_SITE}#brano/${t.dz}`;
  shCopy(msg).then(ok => shSent(`«${t.title}» di ${artistsText(t)}`, msg, ok));
}
// ▶ con YouTube: il link del video della canzone (quello che EcoMusic sta usando)
async function shareYT(t) {
  let vid = EM.vidCache[t.id] || EM.ytCache[t.id] || "";
  if (!vid && canYT()) { toast("🔎 Cerco il video su YouTube…"); try { vid = await ytFind(t); } catch (e) {} }
  const url = vid ? `https://youtu.be/${vid}` : `https://www.youtube.com/results?search_query=${encodeURIComponent(t.artist + " " + t.title)}`;
  shareOut(`🎵 «${t.title}» di ${artistsText(t)} su YouTube: ${url}`, "📋 Link di YouTube copiato: mandalo al tuo amico");
}

/* =====================================================================
   📥 OFFLINE: le canzoni che hai come FILE nella cartella "Music/EcoMusic" (telefono) o "Musica\EcoMusic" (PC)
   EcoMusic non scarica da YouTube: i file li metti tu, lei li riconosce, mette copertina e titolo e li suona senza internet.
   ===================================================================== */
const OFF_NAME = "Le tue canzoni Offline";
const OFF_COVER = "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2ecc71"/><stop offset="1" stop-color="#0e7a63"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/><path d="M42 68V32l26-5v34" fill="none" stroke="#fff" stroke-width="5" stroke-linejoin="round"/><circle cx="35" cy="68" r="8" fill="#fff"/><circle cx="61" cy="61" r="8" fill="#fff"/></svg>`);
EM.offF = []; EM.offT = ls.get("offT", []); EM.offDir = "";
const offMeta = ls.get("offMeta", {});
const offOK = () => !!(window.EcoMusicNative?.offList || window.ecoPC?.offList);
const offPlace = () => window.ecoPC ? (EM.offDir || "Musica › EcoMusic") : "Music › EcoMusic";
// "Lazza - Cielo d'estate.mp3", "01. Cielo d'estate.mp3" → artista e titolo
function offParse(f) {
  const base = String(f.name || "").replace(/\.[a-z0-9]{2,5}$/i, "").replace(/^\d{1,3}[\s._-]+/, "").replace(/_/g, " ").trim();
  const i = base.indexOf(" - "); let artist = i > 0 ? base.slice(0, i).trim() : "", title = i > 0 ? base.slice(i + 3).trim() : base;
  if (f.title && !/^<?unknown>?$/i.test(f.title) && f.title !== f.name) { title = f.title; if (f.artist && !/unknown/i.test(f.artist)) artist = f.artist; }
  return { ...f, title, artist, base };
}
// questo file è questa canzone? (il titolo dev'esserci tutto, l'artista se il file lo dice)
function offMatch(f, t) {
  if (!f || !t?.title) return false;
  if (t.offF) return t.offF === f.fid;
  const tt = tight(lyrClean(t.title)); if (tt.length < 2) return false;
  const ft = tight(f.title), all = tight(f.base + " " + f.artist);
  if (!(ft === tt || (ft.includes(tt) && tt.length >= 4) || (all.includes(tt) && tt.length >= 5))) return false;
  if (!f.artist) return true;
  const arts = [t.artist, ...(t.feats || [])].map(tight).filter(a => a.length > 1);
  return arts.some(a => all.includes(a) || tight(f.artist).includes(a) || a.includes(tight(f.artist)));
}
const offFileFor = t => !t ? null : t.offF ? EM.offF.find(f => f.fid === t.offF) || null : EM.offF.find(f => offMatch(f, t)) || null;
const isOff = t => !!offFileFor(t);
// le canzoni della libreria Offline: ogni file è una canzone (con la scheda giusta se la conosco)
function offTracks() {
  const known = [...EM.offT, ...EM.likedT, ...EM.pls.flatMap(p => p.tracks), ...EM.recent];
  const out = [], seen = new Set();
  for (const f of EM.offF) {
    const t = known.find(k => k.dz && offMatch(f, k)) || offMeta[f.fid] || { id: "off:" + f.fid, dz: 0, title: f.title, artist: f.artist || "Artista sconosciuto", artistId: 0, feats: [], full: true, cover: OFF_COVER, coverS: OFF_COVER, dur: f.dur || 0, offF: f.fid };
    if (seen.has(t.id)) continue; seen.add(t.id); out.push(t);
  }
  return out;
}
const offPending = () => EM.offT.filter(t => !isOff(t));      // le hai "scaricate" ma il file non c'è ancora
function offScan(ask) {
  if (!offOK()) return Promise.resolve();
  const got = r => {
    if (!r) return;
    EM.offDir = r.dir || EM.offDir; EM.offPerm = r.perm !== false;
    EM.offF = (r.files || []).map(offParse);
    paintLib(); if (EM.view === "list" && EM.list === "off") openOff(true);
    offEnrich();
  };
  if (window.ecoPC?.offList) return window.ecoPC.offList().then(got).catch(() => {});
  return new Promise(ok => { const id = ++ytN; ytCb[id] = txt => { try { got(JSON.parse(txt)); } catch (e) {} ok(); }; setTimeout(() => { if (ytCb[id]) { delete ytCb[id]; ok(); } }, 30000); EcoMusicNative.offList(id, !!ask); });
}
// i file che non conosco: cerco la loro scheda su Deezer (copertina, artista) quando c'è internet
let offEnT = 0;
async function offEnrich() {
  if (offEnrich.busy || !navigator.onLine) return; offEnrich.busy = true;
  try {
    const known = [...EM.offT, ...EM.likedT, ...EM.pls.flatMap(p => p.tracks), ...EM.recent];
    for (const f of EM.offF.slice(0, 200)) {
      if (offMeta[f.fid] !== undefined || known.some(k => k.dz && offMatch(f, k))) continue;
      let hit = null;
      try { const j = await dz("search", { q: `${f.artist} ${f.title}`.trim(), limit: 5 }); hit = (j.data || []).map(dzTrack).filter(Boolean).find(n => offMatch({ ...f, artist: f.artist || n.artist }, n)) || null; } catch (e) { continue; }
      offMeta[f.fid] = hit ? { ...slim(hit), full: false } : null; ls.set("offMeta", offMeta);
      clearTimeout(offEnT); offEnT = setTimeout(() => { paintLib(); if (EM.view === "list" && EM.list === "off") openOff(true); }, 400);
    }
  } finally { offEnrich.busy = false; }
}
function offItem(t) {
  if (isOff(t)) return ["Disponibile offline", () => toast("✅ Ce l'hai nella cartella: si sente anche senza internet"), "ok"];
  if (EM.offT.some(x => x.id === t.id)) return ["Togli da Offline", () => { EM.offT = EM.offT.filter(x => x.id !== t.id); ls.set("offT", EM.offT); paintLib(); if (EM.view === "list" && EM.list === "off") openOff(true); toast("Tolta da " + OFF_NAME); }, "trash"];
  return ["Scarica Offline", () => offAdd(t), "down"];
}
function offAdd(t) {
  if (!offOK()) { toast("📥 Le canzoni offline ci sono nell'app EcoMusic (telefono e PC)"); return; }
  if (isOff(t)) { toast("✅ È già offline"); return; }
  if (!EM.offT.some(x => x.id === t.id)) { EM.offT = [slim(t), ...EM.offT]; ls.set("offT", EM.offT); paintLib(); }
  offScan(true);
  const file = `${t.artist} - ${t.title}.mp3`.replace(/[\\/:*?"<>|]+/g, " ");
  const m = $("modal");
  m.innerHTML = `<div class="mbox off-box"><div class="off-ico">${MI.down}</div><h3>Scarica Offline</h3>
    <p>«<b>${esc(t.title)}</b>» è nella libreria <b>${OFF_NAME}</b>. Per sentirla anche senza internet metti il suo file musicale nella cartella:</p>
    <div class="off-path">📁 ${esc(offPlace())}</div><p>chiamato così (va bene anche .m4a, .ogg, .flac…):</p><div class="off-path off-file">${esc(file)}</div>
    <p class="off-small">EcoMusic non può scaricare le canzoni da YouTube (non è permesso): usa un file tuo. Appena c'è, la canzone diventa verde ✅ e la senti dal file.</p>
    <div class="mbtns"><button id="offCopy">📋 Copia il nome</button>${window.ecoPC?.offOpen ? `<button id="offOpen">📂 Apri la cartella</button>` : ""}<button class="ok" id="offOk">Ok</button></div></div>`;
  m.classList.add("on"); m.onclick = e => { if (e.target === m) m.classList.remove("on"); };
  $("offOk").onclick = () => m.classList.remove("on");
  $("offCopy").onclick = async () => toast((await shCopy(file)) ? "📋 Nome copiato" : "😕 Non riesco a copiare");
  if ($("offOpen")) $("offOpen").onclick = () => window.ecoPC.offOpen();
}
function offHelp() {
  const m = $("modal");
  m.innerHTML = `<div class="mbox off-box"><div class="off-ico">${MI.down}</div><h3>Come funziona</h3>
    <p>1️⃣ Metti i tuoi file musicali (mp3, m4a, ogg, flac…) nella cartella <b>${esc(offPlace())}</b>${window.ecoPC ? "" : " del telefono: dal PC col cavo, oppure con l'app File/Gestione file"}.</p>
    <p>2️⃣ Chiamali <b>«Artista - Titolo.mp3»</b>: così EcoMusic li riconosce e mette la copertina giusta.</p>
    <p>3️⃣ Tocca <b>🔄 Aggiorna</b>. Da quel momento quelle canzoni partono dal file, anche senza internet (pure dalle altre playlist).</p>
    <p class="off-small">Con «⋮ → Scarica Offline» su una canzone te la segni qui, e ti dico come chiamare il file.</p>
    <div class="mbtns">${window.ecoPC?.offOpen ? `<button id="offOpen">📂 Apri la cartella</button>` : ""}<button class="ok" id="offOk">Ho capito</button></div></div>`;
  m.classList.add("on"); m.onclick = e => { if (e.target === m) m.classList.remove("on"); }; $("offOk").onclick = () => m.classList.remove("on");
  if ($("offOpen")) $("offOpen").onclick = () => window.ecoPC.offOpen();
}
function openOff(repaint) {
  EM.list = "off"; if (!repaint) { show("list"); paintLib(); offScan(true); }
  const list = offTracks(), pend = offPending(), v = $("vList"), top = repaint ? v.scrollTop : 0;
  v.innerHTML = `<div class="big-head"><div class="hc"><div class="lc off" style="width:100%;height:100%;display:grid;place-items:center">${MI.down.replace("<svg", '<svg style="width:70px;height:70px"')}</div></div>
    <div><small>Playlist · sul tuo ${window.ecoPC ? "PC" : "telefono"}</small><h1>${OFF_NAME}</h1><small>${list.length} brani · si sentono anche senza internet</small></div></div>
    <div class="acts"><button class="bigplay" id="lPlay" title="Riproduci">${ICON.play}</button><button class="shufplay" id="lShuf" title="Riproduci in ordine casuale">${MI.shuffle}<span>Casuale</span></button></div>
    <div class="off-tools"><button class="pill" id="offRe">🔄 Aggiorna</button>${window.ecoPC?.offOpen ? `<button class="pill" id="offOpen">📂 Apri la cartella</button>` : ""}<button class="pill" id="offHow">❔ Come funziona</button></div>
    ${EM.offPerm === false ? `<div class="off-warn">🔒 EcoMusic non ha il permesso di leggere la musica del telefono. <button class="pill" id="offPerm">Dai il permesso</button></div>` : ""}
    <div id="offList">${list.length ? rows(list, true) : `<div class="empty-msg">📁 La cartella <b>${esc(offPlace())}</b> è vuota.<br>Mettici i tuoi file musicali e tocca 🔄 Aggiorna.</div>`}</div>
    ${pend.length ? `<h2 class="off-h">⏳ Manca il file <small>mettilo nella cartella e diventano offline</small></h2><div id="offPend" class="off-pend">${rows(pend, false)}</div>` : ""}`;
  bindRows($("offList"), list, OFF_NAME); if ($("offPend")) bindRows($("offPend"), pend, OFF_NAME);
  $("lPlay").onclick = () => { if (!list.length) return; if (EM.shuffle) { EM.shuffle = false; ls.set("shuf", false); paintModes(); } playTrack(list[0], list, OFF_NAME); };
  $("lShuf").onclick = () => playShuffled(list, OFF_NAME);
  $("offRe").onclick = () => { toast("🔄 Guardo nella cartella…"); offScan(true).then(() => toast(`📥 ${offTracks().length} canzoni offline`)); };
  $("offHow").onclick = offHelp; if ($("offOpen")) $("offOpen").onclick = () => window.ecoPC.offOpen(); if ($("offPerm")) $("offPerm").onclick = () => offScan(true);
  if (repaint) v.scrollTop = top;
}
// le righe delle canzoni che hai offline: una piccola freccia verde
const _rows = rows;
rows = function (list, num, tag, avOf) { return _rows(list, num, tag, avOf).replace(/<div class="row([^"]*)"([^>]*?)data-id="([^"]*)"/g, (all, cl, mid, id) => { const t = list.find(x => esc(x.id) === id); return t && EM.offF.length && isOff(t) ? `<div class="row${cl} off"${mid}data-id="${id}"` : all; }); };
// senza internet le copertine non arrivano: metto quella di EcoMusic
document.addEventListener("error", e => { const im = e.target; if (im?.tagName === "IMG" && !im.dataset.fb && !im.closest("#intro")) { im.dataset.fb = "1"; im.src = OFF_COVER; } }, true);
addEventListener("focus", () => { if (offOK()) offScan(false); });
setTimeout(() => offScan(false), 2500);

/* =====================================================================
   🔗 COLLEGA PC E TELEFONO: con un codice, i dispositivi hanno la stessa libreria (sempre sincronizzata)
   e le statistiche si sommano. Tutto cifrato: il "server dei messaggi" vede solo byte senza senso.
   ===================================================================== */
const SY_KEYS = { likedT: 1, likedA: 1, pls: 1, "lib-order": 1, offT: 1 };
EM.sync = ls.get("sync", null); EM.sySt = ls.get("sySt", {}); EM.syTs = ls.get("syTs", {});
const myDev = () => { let d = ls.get("dev", ""); if (!d) { d = shRand(9); ls.set("dev", d); } return d; };
const devName = () => (window.EcoMusicNative ? "📱 Telefono" : window.ecoPC ? "💻 PC" : "🌐 Browser") + (myName() ? " di " + myName() : "");
let syApplying = false, syT = 0;
{ const _set = ls.set; ls.set = (k, v) => { _set(k, v); if (SY_KEYS[k] && !syApplying && EM.sync) { EM.syTs[k] = Date.now(); _set("syTs", EM.syTs); syLater(); } }; }
const syTopic = (id, dev) => `ecomusic7/sy/${id}/${dev}`;
function syLater(ms = 1500) { clearTimeout(syT); syT = setTimeout(() => syPub(), ms); }
async function syZip(obj) { const s = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream("gzip")); return new Uint8Array(await new Response(s).arrayBuffer()); }
async function syUnzip(u8) { const s = new Blob([u8]).stream().pipeThrough(new DecompressionStream("gzip")); return JSON.parse(await new Response(s).text()); }
async function sySeal(k, obj) { const iv = crypto.getRandomValues(new Uint8Array(12)), ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await shKey(k), await syZip(obj))); const o = new Uint8Array(12 + ct.length); o.set(iv); o.set(ct, 12); return o; }
async function syOpen(k, b) { try { return await syUnzip(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, await shKey(k), b.slice(12)))); } catch (e) { return null; } }
const syTrim = S => S && { ...S, tr: Object.fromEntries(Object.entries(S.tr || {}).sort((a, b) => b[1].s - a[1].s).slice(0, 250)) };
function syState() {
  const lib = {}; for (const k of Object.keys(SY_KEYS)) lib[k] = { ts: EM.syTs[k] || 0, v: ls.get(k, k === "lib-order" ? [] : []) };
  stRoll(); return { v: 1, dev: myDev(), name: devName(), ts: Date.now(), lib, st: { SW: syTrim(SW), SA: syTrim(SA), prev: syTrim(ls.get("wk-prev", null)) } };
}
async function syPub(only) {
  const Y = EM.sync; if (!Y) return; shNet();
  try { const box = await sySeal(Y.key, syState()); for (const m of only ? [only] : SH.mq) m.publish(syTopic(Y.id, myDev()), box, true); EM.syLast = Date.now(); } catch (e) { log("sincronizzazione: " + e.message); }
}
function syUp(m) { if (syLn?.mode === "show" && syLn.box) m.publish(syLn.topic, syLn.box, true); if (EM.sync) { m.sub(`ecomusic7/sy/${EM.sync.id}/+`); syPub(m); } }
function syStart() { if (!EM.sync) return; const t = `ecomusic7/sy/${EM.sync.id}/+`; if (!SH.subs.has(t)) { SH.subs.add(t); shNet(); SH.mq.forEach(m => m.sub(t)); } syLater(400); }
// le statistiche cambiano mentre ascolti: le mando ogni minuto (solo se sono cambiate)
let syStSecs = -1; setInterval(() => { if (EM.sync && Math.round(SW.secs) !== syStSecs) { syStSecs = Math.round(SW.secs); syPub(); } }, 60000);
const syUnion = (a, b, key = "id") => { const seen = new Set(a.map(x => x?.[key])); return [...a, ...b.filter(x => x && !seen.has(x[key]))]; };
function syApply(k, v) {
  syApplying = true;
  try {
    ls.set(k, v);
    if (k === "likedT") EM.likedT = v; else if (k === "likedA") EM.likedA = v; else if (k === "offT") EM.offT = v;
    else if (k === "pls") { EM.pls = v; for (const p of v) if (p.shared && p.shared.st !== "del") shSub(p.shared.id); }
  } finally { syApplying = false; }
}
let syPaintT = 0;
function syRepaint() { clearTimeout(syPaintT); syPaintT = setTimeout(() => { paintLib(); paintLikes(); EM.recs = null; if (EM.view === "list" && EM.list) openList(EM.list); if (EM.view === "stats") stLive(); if ($("modal").classList.contains("on") && $("modal").querySelector(".sy-box")) syDialog(); }, 250); }
async function syGot(topic, box) {
  const Y = EM.sync, parts = topic.split("/");
  if (parts[1] === "ln") return syLinkMsg(topic, box);
  if (!Y || parts[2] !== Y.id || parts[3] === myDev()) return;
  const dev = parts[3];
  if (!box?.length) { delete EM.sySt[dev]; ls.set("sySt", EM.sySt); syRepaint(); return; }     // quel dispositivo si è scollegato
  const d = await syOpen(Y.key, box); if (!d || d.dev !== dev) return;
  if ((EM.sySt[dev]?.ts || 0) >= d.ts) return;                                   // già visto (arriva da più "bacheche")
  EM.sySt[dev] = { name: d.name, ts: d.ts, SW: d.st?.SW, SA: d.st?.SA, prev: d.st?.prev }; ls.set("sySt", EM.sySt);
  let changed = false;
  for (const k of Object.keys(SY_KEYS)) {
    const r = d.lib?.[k]; if (!r || !Array.isArray(r.v)) continue;
    if (Y.merge === "take") { syApply(k, r.v); EM.syTs[k] = Date.now(); changed = true; }      // ricevo i suoi dati (i miei spariscono)
    else if (Y.merge === "give") { /* i miei dati vincono: non tocco niente, li riceve lui */ }
    else if (Y.merge) {                                                           // la prima volta: unisco le due librerie (non perdo niente)
      const mine = ls.get(k, []);
      const v = k === "lib-order" ? syUnion(mine.map(x => ({ id: x })), r.v.map(x => ({ id: x }))).map(x => x.id) : syUnion(mine, r.v);
      syApply(k, v); EM.syTs[k] = Date.now(); changed = true;
    } else if ((r.ts || 0) > (EM.syTs[k] || 0)) { syApply(k, r.v); EM.syTs[k] = r.ts; changed = true; }   // la più recente vince
  }
  ls.set("syTs", EM.syTs);
  if (Y.merge) { const how = Y.merge; Y.merge = false; ls.set("sync", Y); syLater(300); toast(how === "take" ? "🔗 Ricevuti i dati di " + (d.name || "l'altro dispositivo") : how === "give" ? "🔗 Dati mandati a " + (d.name || "l'altro dispositivo") : "🔗 Libreria unita con " + (d.name || "l'altro dispositivo")); }
  if (changed) log("sincronizzato con " + d.name);
  syRepaint();
}
// ---- il codice per collegare (8 caratteri, vale 3 minuti) ----
const SY_B32 = "abcdefghjkmnpqrstuvwxyz23456789";
async function syLinkKey(code) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(code), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode("ecomusic-collega"), iterations: 150000 }, base, 384));
  return { topic: "ecomusic7/ln/" + [...bits.slice(0, 12)].map(x => x.toString(16).padStart(2, "0")).join(""), key: b64u(bits.slice(16, 48)) };
}
let syLn = null;                                                                    // { topic, key, mode: "show" | "enter", end }
function sySubT(t) { SH.subs.add(t); shNet(); SH.mq.forEach(m => m.sub(t)); }
function syUnsubT(t) { SH.subs.delete(t); SH.mq.forEach(m => m.unsub(t)); }
const devKind = () => window.EcoMusicNative ? "telefono" : window.ecoPC ? "PC" : "dispositivo";
// prima del codice: come unire i dati
function syChoose() {
  const me = devKind(), m = $("modal");
  m.innerHTML = `<div class="mbox sy-box"><div class="sy-ico">🔗</div><h3>Come vuoi collegarli?</h3><p>Scegli cosa succede ai dati (libreria, playlist, artisti, canzoni Offline e statistiche):</p>
    <div class="sy-modes">
      <button data-m="sum"><b>➕ Somma tutto</b><small>Unisce le librerie di tutti e due e somma le statistiche. Non si perde niente.</small></button>
      <button data-m="give"><b>📤 Questo ${me} → l'altro</b><small>L'altro dispositivo riceve i dati di questo ${me} e <u>perde i suoi</u>.</small></button>
      <button data-m="take"><b>📥 L'altro → questo ${me}</b><small>Questo ${me} riceve i dati dell'altro e <u>perde i suoi</u>.</small></button>
    </div><div class="mbtns"><button id="syNo">Annulla</button></div></div>`;
  m.classList.add("on"); $("syNo").onclick = () => m.classList.remove("on");
  m.querySelectorAll(".sy-modes button").forEach(b => b.onclick = () => {
    const go = () => syShow(b.dataset.m);
    if (b.dataset.m === "take") confirmBox(`Perdere i dati di questo ${me}?`, `La libreria, le playlist e le statistiche di questo ${me} verranno sostituite con quelle dell'altro dispositivo. Non si torna indietro.`, go, "Sì, sostituisci");
    else go();
  });
}
// i dati di questo dispositivo vengono sostituiti: azzero anche le sue statistiche
function syWipeStats() { SW = stBlank(stWeekId()); SA = { secs: 0, plays: 0, since: Date.now(), art: {}, tr: {} }; ls.set("wk-prev", null); stSave(true); }
async function syShow(mode = "sum") {
  syLn?.end?.();
  if (!EM.sync) { EM.sync = { id: shRand(16), key: shRand(32), merge: false }; ls.set("sync", EM.sync); }
  EM.syMode = mode;
  const code = Array.from(crypto.getRandomValues(new Uint8Array(8)), x => SY_B32[x % SY_B32.length]).join("");
  syDialog({ code });
  const L = await syLinkKey(code), box = await shSeal(L.key, { t: "sync", id: EM.sync.id, key: EM.sync.key, name: devName(), role: { sum: "sum", give: "take", take: "give" }[mode] });
  shNet(); const pub = () => SH.mq.forEach(m => m.publish(L.topic, box, true)); pub(); const rp = setInterval(pub, 4000);
  sySubT(L.topic + "/ok");
  const t = setTimeout(() => { end(); if ($("modal").querySelector(".sy-code")) syDialog({ msg: "⏱ Codice scaduto: tocca di nuovo «Mostra il codice»." }); }, 180000);
  const end = () => { clearTimeout(t); clearInterval(rp); SH.mq.forEach(m => m.publish(L.topic, new Uint8Array(0), true)); syUnsubT(L.topic + "/ok"); syLn = null; };
  syLn = { ...L, mode: "show", end, box };
}
async function syEnter(code) {
  code = String(code || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (code.length !== 8) { toast("Il codice ha 8 caratteri"); return; }
  syLn?.end?.(); syDialog({ msg: `<span class="spin"></span> Cerco l'altro dispositivo…` });
  const L = await syLinkKey(code);
  const t = setTimeout(() => { end(); syDialog({ msg: "😕 Non trovo l'altro dispositivo. Controlla il codice (e che lì sia ancora aperto) e riprova." }); }, 25000);
  const end = () => { clearTimeout(t); syUnsubT(L.topic); syLn = null; };
  syLn = { ...L, mode: "enter", end }; sySubT(L.topic);
}
async function syLinkMsg(topic, box) {
  const L = syLn; if (!L || !box?.length) return;
  if (L.mode === "enter" && topic === L.topic) {
    const j = await shOpenBox(L.key, box); if (!j || j.t !== "sync") return;
    L.end(); const role = ["sum", "take", "give"].includes(j.role) ? j.role : "sum", who = j.name || "l'altro dispositivo";
    const link = async () => {
      if (role === "take") syWipeStats();
      EM.sync = { id: j.id, key: j.key, merge: role }; ls.set("sync", EM.sync);
      if (role === "give") { for (const k of Object.keys(SY_KEYS)) EM.syTs[k] = Date.now(); ls.set("syTs", EM.syTs); }
      const ack = await shSeal(L.key, { t: "ok", name: devName() }); SH.mq.forEach(m => m.publish(L.topic + "/ok", ack, false));
      syStart(); toast("🔗 Collegato con " + who);
      syDialog({ msg: `✅ Collegato con <b>${esc(who)}</b>! ${role === "sum" ? "Sto unendo le librerie…" : role === "take" ? "Sto ricevendo i suoi dati…" : "Gli sto mandando i tuoi dati…"}` });
    };
    // l'altro ha scelto di MANDARTI i suoi dati: ti chiedo conferma prima di perdere i tuoi
    if (role === "take") confirmBox(`${who} ti manda i suoi dati`, `La libreria, le playlist e le statistiche di questo ${devKind()} verranno sostituite con quelle di ${who}. Non si torna indietro.`, link, "Sì, sostituisci");
    else link();
  } else if (L.mode === "show" && topic === L.topic + "/ok") {
    const j = await shOpenBox(L.key, box); if (!j || j.t !== "ok") return;
    L.end(); const mode = EM.syMode || "sum"; EM.sync.merge = mode; ls.set("sync", EM.sync);
    if (mode === "take") syWipeStats();
    if (mode === "give") { for (const k of Object.keys(SY_KEYS)) EM.syTs[k] = Date.now(); ls.set("syTs", EM.syTs); }
    syStart(); toast("🔗 Collegato con " + (j.name || "l'altro dispositivo")); syDialog({ msg: `✅ Collegato con <b>${esc(j.name || "l'altro dispositivo")}</b>! Sto unendo le librerie…` });
  }
}
function syUnlink() {
  const Y = EM.sync; if (!Y) return;
  SH.mq.forEach(m => m.publish(syTopic(Y.id, myDev()), new Uint8Array(0), true)); syUnsubT(`ecomusic7/sy/${Y.id}/+`);
  EM.sync = null; ls.set("sync", null); EM.sySt = {}; ls.set("sySt", {}); paintLib(); if (EM.view === "stats") paintStats();
  toast("Scollegato: la libreria resta com'è, ma non si sincronizza più"); syDialog();
}
const syAgo = ts => { const s = Math.round((Date.now() - ts) / 1000); return s < 90 ? "adesso" : s < 3600 ? Math.round(s / 60) + " min fa" : s < 86400 ? Math.round(s / 3600) + " h fa" : Math.round(s / 86400) + " g fa"; };
function syDialog(o = {}) {
  const m = $("modal"), Y = EM.sync, devs = Object.values(EM.sySt || {});
  let body;
  if (o.code) body = `<p>Sull'altro dispositivo apri EcoMusic → <b>La tua libreria</b> → <b>🔗 Collega PC e telefono</b> → <b>Ho un codice</b> e scrivi:</p>
      <div class="sy-code">${o.code.slice(0, 4).toUpperCase()} ${o.code.slice(4).toUpperCase()}</div><div class="sy-wait"><span class="spin"></span>Aspetto l'altro dispositivo… (il codice vale 3 minuti)</div>
      <div class="mbtns"><button id="syNo">Annulla</button></div>`;
  else if (o.enter) body = `<p>Scrivi il codice che vedi sull'altro dispositivo:</p><input class="sy-in" id="syIn" maxlength="9" placeholder="ABCD 1234" autocomplete="off"><div class="mbtns"><button id="syNo">Annulla</button><button class="ok" id="syGo">Collega</button></div>`;
  else if (o.msg) body = `<p>${o.msg}</p><div class="mbtns"><button class="ok" id="syNo">Ok</button></div>`;
  else if (Y) body = `<p>La libreria è <b>sempre sincronizzata</b> (Brani che ti piacciono, playlist, artisti, canzoni Offline) e le statistiche si sommano.</p>
      <div class="sy-devs"><div class="sy-dev"><span class="dot"></span><b>${esc(devName())}</b><small>questo</small></div>${devs.length ? devs.map(d => `<div class="sy-dev"><span class="dot"></span><b>${esc(d.name || "Dispositivo")}</b><small>${syAgo(d.ts)}</small></div>`).join("") : `<div class="sy-dev"><small>⏳ Aspetto di sentire l'altro dispositivo (deve avere EcoMusic aperta)…</small></div>`}</div>
      <div class="mbtns" style="flex-wrap:wrap"><button id="syUn" style="color:#ff7675">Scollega</button><button id="syMore">＋ Un altro</button><button id="syNow">🔄 Sincronizza ora</button><button class="ok" id="syNo">Ok</button></div>`;
  else body = `<p>Collega il tuo PC e il tuo telefono con un codice: avranno <b>la stessa libreria</b> (Brani che ti piacciono, playlist, artisti, canzoni Offline), <b>sempre sincronizzata</b>, e le statistiche si sommano.</p>
      <div class="mbtns" style="flex-wrap:wrap"><button id="syNo">Annulla</button><button id="syEnter">📥 Ho un codice</button><button class="ok" id="syShow">📤 Mostra il codice</button></div>`;
  m.innerHTML = `<div class="mbox sy-box"><div class="sy-ico">🔗</div><h3>${Y && !o.code && !o.enter && !o.msg ? "PC e telefono collegati" : "Collega PC e telefono"}</h3>${body}</div>`;
  m.classList.add("on"); m.onclick = e => { if (e.target === m) close(); };
  const close = () => { if (syLn) syLn.end(); m.classList.remove("on"); };
  $("syNo") && ($("syNo").onclick = close);
  $("syShow") && ($("syShow").onclick = () => syChoose()); $("syMore") && ($("syMore").onclick = () => syChoose());
  $("syEnter") && ($("syEnter").onclick = () => syDialog({ enter: true }));
  if ($("syGo")) { const go = () => syEnter($("syIn").value); $("syGo").onclick = go; $("syIn").onkeydown = e => { if (e.key === "Enter") go(); }; setTimeout(() => $("syIn").focus(), 30); }
  $("syUn") && ($("syUn").onclick = () => confirmBox("Scollegare questo dispositivo?", "La libreria resta com'è, ma non si sincronizza più con gli altri.", syUnlink, "Scollega"));
  $("syNow") && ($("syNow").onclick = () => { syPub(); toast("🔄 Sincronizzo…"); });
}
setTimeout(syStart, 1200);
addEventListener("focus", () => { if (EM.sync) syLater(300); });

/* =====================================================================
   👤 IL TUO PROFILO (quello di Eco): avatar in alto; "Modifica profilo" apre Eco in Personalizza e con "Fatto" torni qui
   ===================================================================== */
const HEXC = c => /^#[0-9a-f]{6}$/i.test(c || "") ? c : "";
function paintMe() {
  const p = emProf(), b = $("meAv"), L = p.look || {}, nm = p.name || "";
  b.classList.toggle("none", !nm);
  if (p.photo && /^data:image\/|^https?:/.test(p.photo)) { b.style.background = `center / cover no-repeat url("${p.photo.replace(/"/g, "")}")`; b.textContent = ""; }
  else {
    const c1 = HEXC(L.c1) || "#a55eea", c2 = HEXC(L.c2) || "#ff5fa2";
    b.style.background = nm ? (L.cType === "grad" ? `linear-gradient(135deg,${c1},${c2})` : c1) : ""; b.style.color = HEXC(L.tColor) || "#fff";
    b.textContent = nm ? (String(L.text || "").replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2).toUpperCase() || nm.trim().slice(0, 1).toUpperCase()) : "";
    if (!nm) b.innerHTML = MI.artist;
  }
  b.title = nm ? `${nm} · il tuo profilo di Eco` : "Crea il tuo profilo su Eco";
}
function openEco() {
  if (window.ecoPC?.openEco) window.ecoPC.openEco(); else if (window.EcoMusicNative?.openEco) window.EcoMusicNative.openEco();
  else { toast("👤 Il profilo si cambia nell'app Eco"); return; }
  toast("👤 Apro Eco: quando chiudi le Impostazioni torni qui");
}
const SET_ROWS = [
  ["lowq", "📶", "#3b82f6", "Risparmio dati", "Niente video, copertine più piccole e niente trascrizioni: usa meno internet (utile senza Wi-Fi)"],
  ["blur", "🌫️", "#a29bfe", "Effetti sfocati", "Il vetro sfocato sotto le barre. Se EcoMusic va a scatti, spegnili"],
  ["anim", "✨", "#fd79a8", "Animazioni", "Dissolvenze e movimenti dell'interfaccia (spente = più veloce)"],
  ["fade", "🎚️", "#00b894", "Dissolvenza tra le canzoni", "Quando cambi canzone, quella vecchia sfuma e la nuova entra piano"],
  ["radio", "📻", "#fdcb6e", "Continua con canzoni simili", "Finita la coda, EcoMusic va avanti con canzoni dello stesso genere"],
  ["wrapped", "🎁", "#ff5fa2", "Avviso del Wrapped", "Il lunedì ti avvisa che il riassunto della settimana è pronto"]];
function meDialog() {
  const p = emProf(), m = $("modal"), av = $("meAv");
  m.innerHTML = `<div class="mbox me-box">
    <div class="me-head"><div class="me-big" style="${esc(av.getAttribute("style") || "")}">${av.innerHTML}</div><div><b>${esc(p.name || "Nessun profilo")}</b><small>${p.name ? "Il tuo profilo di Eco · è lo stesso in EcoMusic" : "Crealo su Eco: vale anche qui"}</small></div></div>
    <div class="me-btns"><button id="meEdit">✏️ ${p.name ? "Modifica profilo" : "Crea il profilo"} <small>si apre Eco</small></button><button id="meSync">${EM.sync ? "🔗 Collegato" : "💻📱 Collega PC e telefono"} <small>${EM.sync ? "libreria sincronizzata" : "stessa libreria ovunque"}</small></button></div>
    <div class="me-sec">⚙️ Impostazioni di EcoMusic</div>
    <div class="me-set">${SET_ROWS.map(([k, ic, c, t, d]) => `<label class="me-opt"><span class="me-ico" style="--c:${c}">${ic}</span><span class="me-txt"><b>${t}</b><small>${d}</small></span><input type="checkbox" class="me-check" data-k="${k}"${EM.set[k] ? " checked" : ""}></label>`).join("")}</div>
    <div class="me-sec">🧹 Memoria</div>
    <div class="me-set"><div class="me-opt me-static"><span class="me-ico" style="--c:#8a92a3">🗂️</span><span class="me-txt"><b>Video e testi già trovati</b><small>${Object.keys(EM.ytCache).length + Object.keys(EM.vidCache).length} salvati: se una canzone parte con la versione sbagliata, svuota e la ricerca di nuovo</small></span><button class="pill" id="meClear">Svuota</button></div></div>
    <div class="me-ver">EcoMusic ${EM_VERSION}</div>
    <div class="mbtns"><button class="ok" id="meOk">Fatto</button></div></div>`;
  m.classList.add("on"); m.onclick = e => { if (e.target === m) m.classList.remove("on"); };
  $("meOk").onclick = () => m.classList.remove("on");
  $("meEdit").onclick = () => { m.classList.remove("on"); openEco(); };
  $("meSync").onclick = () => syDialog();
  m.querySelectorAll(".me-check").forEach(c => c.onchange = () => {
    EM.set[c.dataset.k] = c.checked; ls.set("set", EM.set); setApply();
    if (c.dataset.k === "lowq") { placeVideo(); if (c.checked && EM.mode === "video") toast("📶 Risparmio dati: niente video"); }
    if (c.dataset.k === "wrapped") wrPill();
  });
  $("meClear").onclick = () => { EM.ytCache = {}; EM.vidCache = {}; ls.set("ytc2", {}); ls.set("vidc", {}); toast("🧹 Fatto: le canzoni le ricerco da capo"); meDialog(); };
}
$("meAv").onclick = meDialog;
setApply();
window.emResume = () => { paintMe(); if (offOK()) offScan(false); if (EM.sync) syLater(300); };
addEventListener("focus", paintMe); addEventListener("storage", e => { if (/^eco-(name|look|photo|prof)$/.test(e.key || "")) paintMe(); });
paintMe();

// 🔄 versione nuova mentre EcoMusic era aperta (e stava suonando): avviso con "Aggiorna"
try { window.ecoPC?.onMusicStale?.(() => {
  if ($("upPill")) return;
  document.body.insertAdjacentHTML("beforeend", `<button id="upPill" class="up-pill">🆕 C'è una versione nuova di EcoMusic · <b>Aggiorna</b><span id="upX">✕</span></button>`);
  $("upPill").onclick = e => { if (e.target.id === "upX") { $("upPill").remove(); return; } window.ecoPC.musicReload(); };
}); } catch (e) {}

/* =====================================================================
   🎵 per il gioco di Eco "Valuta la canzone": le tue canzoni (algoritmo, più ascoltate, che ti piacciono)
   Sul PC Eco le legge da sola; sul telefono gliele passo con un file.
   ===================================================================== */
const tasteT = t => t?.dz ? { dz: t.dz, t: t.title, a: t.artist, cv: t.cover || t.coverS || "" } : null;
let tasteTm = 0;
async function emTasteSave() {
  try {
    let recs = EM.recs?.tracks; if (!recs) { try { recs = (await recommend())?.tracks; } catch (e) {} }
    const A = stView("all");
    const top = Object.values(A?.tr || {}).sort((x, y) => y.s - x.s).slice(0, 30).map(r => r.t);
    const o = { at: Date.now(), recs: (recs || []).slice(0, 30).map(tasteT).filter(Boolean), top: top.map(tasteT).filter(Boolean), liked: EM.likedT.slice(0, 40).map(tasteT).filter(Boolean) };
    ls.set("taste", o); window.EcoMusicNative?.saveTaste?.(JSON.stringify(o));
  } catch (e) {}
}
function emTasteLater() { clearTimeout(tasteTm); tasteTm = setTimeout(emTasteSave, 4000); }
setTimeout(emTasteSave, 7000); setInterval(emTasteSave, 10 * 60000);

/* ---------- partenza ---------- */
setPlaying(false); setVol(EM.vol); paintModes(); paintLib(); paintLikes(); home();


/* =====================================================================
   📊 STATISTICHE: quanto ascolti ogni artista e ogni canzone (settimana e da sempre)
   Tutto resta SOLO su questo dispositivo (come Eco Wrapped).
   ===================================================================== */
const ST_DAYS = ["Lunedì", "Martedì", "Mercoledì", "Giovedì", "Venerdì", "Sabato", "Domenica"];
function stWeekId(d = new Date()) { const m = new Date(d.getFullYear(), d.getMonth(), d.getDate() - (d.getDay() + 6) % 7); return `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, "0")}-${String(m.getDate()).padStart(2, "0")}`; }
const stBlank = w => ({ w, secs: 0, plays: 0, days: [0, 0, 0, 0, 0, 0, 0], late: -1, art: {}, tr: {} });
let SW = ls.get("wk", null) || stBlank(stWeekId());
let SA = ls.get("all", null) || { secs: 0, plays: 0, since: Date.now(), art: {}, tr: {} };
function stRoll() { const id = stWeekId(); if (SW.w === id) return; if (SW.secs > 0) ls.set("wk-prev", SW); SW = stBlank(id); stSave(true); }
let stT = 0;
function stSave(now) { clearTimeout(stT); const go = () => { stPrune(SA); ls.set("wk", SW); ls.set("all", SA); }; now ? go() : stT = setTimeout(go, 4000); }
function stPrune(S) { for (const k of ["art", "tr"]) { const e = Object.entries(S[k]); if (e.length > 400) S[k] = Object.fromEntries(e.sort((a, b) => b[1].s - a[1].s).slice(0, 300)); } }
function stAdd(S, t, dt, play) {
  S.secs += dt; if (play) S.plays++;
  const a = S.art[t.artistId || t.artist] ||= { id: t.artistId || 0, n: t.artist, s: 0, p: 0 }; a.n = t.artist; a.s += dt; if (play) a.p++;
  const r = S.tr[t.id] ||= { t: slim(t), s: 0, p: 0 }; r.s += dt; if (play) r.p++;
}
let stLast = 0, stOn = "", stCounted = "";
setInterval(() => {
  stRoll();
  const now = Date.now(), t = EM.cur;
  if (!t || !EM.playing) { stLast = 0; return; }
  const dt = stLast ? Math.min(5, (now - stLast) / 1000) : 0; stLast = now;
  if (stOn !== t.id + ":" + EM.seq) { stOn = t.id + ":" + EM.seq; stCounted = ""; t.__heard = 0; }
  t.__heard = (t.__heard || 0) + dt;
  const play = t.__heard >= 30 && stCounted !== stOn;                 // un "ascolto" = almeno 30 secondi
  if (play) stCounted = stOn;
  stAdd(SW, t, dt, play); stAdd(SA, t, dt, play);
  const d = new Date(), day = (d.getDay() + 6) % 7, h = d.getHours(); SW.days[day] += dt;
  if (h >= 22 || h < 5) SW.late = Math.max(SW.late, (h < 5 ? h + 24 : h) * 60 + d.getMinutes());
  stSave();
}, 1000);
addEventListener("pagehide", () => stSave(true));
const emDur = s => { s = Math.round(s); if (s < 60) return s + " s"; const m = Math.round(s / 60); if (m < 60) return m + " min"; const h = Math.floor(m / 60), r = m % 60; return h + " h" + (r ? " " + r + " min" : ""); };
const stTopArt = S => Object.values(S.art).sort((a, b) => b.s - a.s);
const stTopTr = S => Object.values(S.tr).sort((a, b) => b.s - a.s);
// foto degli artisti (Deezer), una volta sola
const artPic = {};
async function artPicFor(a) {
  if (!a.id) return "";
  if (artPic[a.id] !== undefined) return artPic[a.id];
  try { const j = await dz("artist/" + a.id); artPic[a.id] = j.picture_medium || j.picture_big || j.picture_xl || j.picture || ""; } catch (e) { artPic[a.id] = ""; }
  return artPic[a.id];
}
// la pagina "Statistiche"
let stTab = "wk";
// le statistiche di questo dispositivo + quelle dei dispositivi collegati (🔗), sommate
function stMix(list) {
  if (list.length === 1) return list[0];
  const o = { w: list[0].w, secs: 0, plays: 0, days: [0, 0, 0, 0, 0, 0, 0], late: -1, art: {}, tr: {} };
  for (const S of list) {
    o.secs += S.secs || 0; o.plays += S.plays || 0; (S.days || []).forEach((d, i) => o.days[i] += d || 0); o.late = Math.max(o.late, S.late ?? -1);
    for (const [k, a] of Object.entries(S.art || {})) { const x = o.art[k] ||= { id: a.id, n: a.n, s: 0, p: 0 }; x.s += a.s || 0; x.p += a.p || 0; }
    for (const [k, r] of Object.entries(S.tr || {})) { const x = o.tr[k] ||= { t: r.t, s: 0, p: 0 }; x.s += r.s || 0; x.p += r.p || 0; }
  }
  return o;
}
function stView(k) {
  stRoll();
  const mine = k === "wk" ? SW : k === "all" ? SA : ls.get("wk-prev", null);
  const others = Object.values(EM.sySt || {}).map(d => k === "wk" ? d.SW : k === "all" ? d.SA : d.prev).filter(S => S && (k === "all" || !mine || S.w === mine.w));
  if (!mine) return others.length ? stMix(others) : null;
  return others.length ? stMix([mine, ...others]) : mine;
}
// ✨ i numeri che salgono (o scendono) da quanto valevano l'ultima volta che hai aperto le statistiche
const stFmtV = (kind, v) => kind === "d" ? emDur(v) : String(Math.round(v));
function stCount(el, from, to, ms) {
  const kind = el.dataset.f; cancelAnimationFrame(el.__raf); el.classList.remove("up", "down");
  if (Math.abs(to - from) < (kind === "d" ? 1 : 0.5)) { el.textContent = stFmtV(kind, to); return; }
  el.classList.add(to > from ? "up" : "down"); const t0 = performance.now();
  const step = n => { const k = Math.min(1, (n - t0) / ms), e = 1 - Math.pow(1 - k, 3); el.textContent = stFmtV(kind, from + (to - from) * e);
    if (k < 1) el.__raf = requestAnimationFrame(step); else { el.__raf = 0; setTimeout(() => el.classList.remove("up", "down"), 900); } };
  el.__raf = requestAnimationFrame(step);
}
const stNum = (key, kind, v) => `<span class="st-num" data-st="${esc(key)}" data-f="${kind}" data-v="${v}">${stFmtV(kind, v)}</span>`;
function stSnapSave() { const seen = ls.get("st-seen", {}); const o = {}; $("vStats").querySelectorAll("[data-st]").forEach(e => o[e.dataset.st] = +e.dataset.v); seen[stTab] = o; ls.set("st-seen", seen); }
// 🔴 dal vivo: ogni secondo, ma SOLO mentre la pagina Statistiche si vede (fuori schermo il ciclo si ferma da solo: niente batteria sprecata)
let stLoopOn = false, stLT = 0, stSnapT = 0;
function stLoop() {
  if (EM.view !== "stats" || !$("vStats").classList.contains("on")) { stLoopOn = false; stSnapSave(); return; }
  requestAnimationFrame(stLoop);
  const n = performance.now(); if (n - stLT < 1000) return; stLT = n; stLive();
  if (n - stSnapT > 5000) { stSnapT = n; stSnapSave(); }
}
function stLiveStart() { if (stLoopOn) return; stLoopOn = true; stLT = performance.now(); requestAnimationFrame(stLoop); }
function stLive() {
  const S = stView(stTab), v = $("vStats"); if (!S) return;
  const A = stTopArt(S).slice(0, 10), T = stTopTr(S).slice(0, 20);
  const order = A.map(a => a.n).join("|") + "#" + T.map(r => r.t.id).join("|");
  if (order !== v.dataset.order) { paintStats({ keep: true }); return; }     // è cambiata la classifica: ridisegno (senza saltare su)
  const val = { secs: S.secs, plays: S.plays, arts: Object.keys(S.art).length, trs: Object.keys(S.tr).length };
  A.forEach(a => { val["a:" + a.n] = a.s; val["ap:" + a.n] = a.p; }); T.forEach(r => { val["r:" + r.t.id] = r.s; val["rp:" + r.t.id] = r.p; });
  v.querySelectorAll("[data-st]").forEach(e => { const nv = val[e.dataset.st]; if (nv == null || +e.dataset.v === nv) return; const old = +e.dataset.v; e.dataset.v = nv; if (!e.__raf) stCount(e, old, nv, 500); });
  const mx = A[0]?.s || 1; v.querySelectorAll(".st-art").forEach((b, i) => { const bar = b.querySelector(".st-bar i"); if (bar && A[i]) bar.style.width = Math.max(3, A[i].s / mx * 100) + "%"; });
}
function paintStats(opt = {}) {
  stRoll();
  const S = stView(stTab) || stBlank(stWeekId()), A = stTopArt(S).slice(0, 10), T = stTopTr(S).slice(0, 20), P = stView("prev");
  if (opt.keep) { opt.top = $("vStats").scrollTop; opt.prev = {}; $("vStats").querySelectorAll("[data-st]").forEach(e => opt.prev[e.dataset.st] = +e.dataset.v); }
  const v = $("vStats"), mx = A[0]?.s || 1;
  v.innerHTML = `<div class="st-head"><h1 class="st-title">Le tue statistiche</h1>
      <div class="art-sw"><button data-k="wk" class="${stTab === "wk" ? "on" : ""}">Questa settimana</button><button data-k="all" class="${stTab === "all" ? "on" : ""}">Da sempre</button></div></div>
    ${Object.keys(EM.sySt || {}).length ? `<div class="st-sync">🔗 Insieme ai tuoi dispositivi collegati</div>` : ""}
    <div class="st-tiles"><div class="st-tile"><b>${stNum("secs", "d", S.secs)}</b><small>di musica</small></div><div class="st-tile"><b>${stNum("plays", "n", S.plays)}</b><small>ascolti</small></div>
      <div class="st-tile"><b>${stNum("arts", "n", Object.keys(S.art).length)}</b><small>artisti</small></div><div class="st-tile"><b>${stNum("trs", "n", Object.keys(S.tr).length)}</b><small>canzoni</small></div></div>
    <div class="st-wr"><button class="st-wrb" id="stWrNow">🎁 Il Wrapped di questa settimana <small>(finora)</small></button>${P?.secs ? `<button class="st-wrb main" id="stWrPrev">🎁 Wrapped della settimana scorsa</button>` : ""}</div>
    <h2>Artisti più ascoltati</h2>
    ${A.length ? `<div class="st-arts">${A.map((a, i) => `<button class="st-art" data-a="${a.id}"><span class="st-n">${i + 1}</span><img data-pic="${a.id}" alt=""><span class="st-at"><b>${esc(a.n)}</b><span class="st-bar"><i style="width:${Math.max(3, a.s / mx * 100)}%"></i></span></span><span class="st-v">${stNum("a:" + a.n, "d", a.s)}<small>${stNum("ap:" + a.n, "n", a.p)} ascolti</small></span></button>`).join("")}</div>`
      : `<div class="empty-msg">Ascolta un po' di musica e qui vedrai chi ascolti di più 🎧</div>`}
    <h2>Canzoni più ascoltate</h2>
    ${T.length ? `<div id="stTr"></div>` : `<div class="empty-msg">Ancora niente: fai partire una canzone!</div>`}`;
  if (T.length) { const list = T.map(r => r.t); $("stTr").innerHTML = rows(list, true); bindRows($("stTr"), list, "Le tue più ascoltate");
    $("stTr").querySelectorAll(".row").forEach((r, i) => { const d = r.querySelector(".d"); if (d) d.innerHTML = `${stNum("r:" + T[i].t.id, "d", T[i].s)}<br><small>${stNum("rp:" + T[i].t.id, "n", T[i].p)}×</small>`; }); }
  v.dataset.order = A.map(a => a.n).join("|") + "#" + T.map(r => r.t.id).join("|");
  // ✨ quanto valevano l'ultima volta che le hai viste → i numeri ci arrivano scorrendo
  const seen = (ls.get("st-seen", {})[stTab]) || {}, first = !Object.keys(seen).length;
  v.querySelectorAll("[data-st]").forEach(e => { const to = +e.dataset.v, from = opt.keep ? (opt.prev?.[e.dataset.st] ?? to) : first ? 0 : (seen[e.dataset.st] ?? 0); if (from !== to) stCount(e, from, to, opt.keep ? 500 : 1400); });
  if (opt.keep) v.scrollTop = opt.top ?? v.scrollTop; else stSnapSave();
  stLiveStart();
  v.querySelectorAll(".art-sw button").forEach(b => b.onclick = () => { stSnapSave(); stTab = b.dataset.k; paintStats(); });
  v.querySelectorAll(".st-art").forEach(b => b.onclick = () => +b.dataset.a && artist(+b.dataset.a));
  $("stWrNow").onclick = () => wrOpen(); if ($("stWrPrev")) $("stWrPrev").onclick = () => { ls.set("wr-seen", P.w); wrOpen(P); };
  A.forEach(a => artPicFor(a).then(u => { const im = v.querySelector(`img[data-pic="${a.id}"]`); if (im && u) im.src = u; }));
}

/* =====================================================================
   🎁 ECOMUSIC WRAPPED: la tua settimana di musica, come Eco Wrapped (storie, numeri che salgono, podio)
   Sul podio il 1° artista "canta": parte la SUA canzone che hai ascoltato di più.
   ===================================================================== */
const WR = { i: 0, slides: [], timer: 0, t0: 0, left: 0, paused: false, song: null, before: null };
function wrRange(w) {
  const [y, mo, d] = w.split("-").map(Number), a = new Date(y, mo - 1, d), b = new Date(y, mo - 1, d + 6);
  return a.getMonth() === b.getMonth() ? `${a.getDate()} – ${b.getDate()} ${MESI[b.getMonth()]}` : `${a.getDate()} ${MESI[a.getMonth()]} – ${b.getDate()} ${MESI[b.getMonth()]}`;
}
const WR_HEART = `<svg class="wr-heart" viewBox="0 0 24 24"><defs><linearGradient id="wrH" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f0abfc"/><stop offset="1" stop-color="#ec4899"/></linearGradient></defs><path fill="url(#wrH)" d="M12 21s-7.5-4.6-9.6-9.2C.9 8.6 2.8 4.5 6.6 4.5c2.2 0 3.6 1.2 5.4 3.2 1.8-2 3.2-3.2 5.4-3.2 3.8 0 5.7 4.1 4.2 7.3C19.5 16.4 12 21 12 21z"/></svg>`;
function wrBuild(PW) {
  stRoll();
  const W = PW || stView("wk") || SW, s = [], A = stTopArt(W), T = stTopTr(W), mins = Math.round(W.secs / 60);
  s.push({ k: "intro", h: `<div class="wr-kick">${PW ? "La tua settimana di musica" : "Questa settimana (finora)"}</div><div class="wr-logo">EcoMusic<br>Wrapped</div><div class="wr-sub">${wrRange(W.w)}</div><div class="wr-tap">tocca per iniziare ›</div>` });
  s.push(mins ? { k: "mins", h: `<div class="wr-q">Quanta musica hai ascoltato?</div><div class="wr-big" data-n="${mins}">0</div><div class="wr-sub">${mins === 1 ? "minuto" : "minuti"} questa settimana</div><div class="wr-pill">🎵 ${Object.keys(W.tr).length} canzoni · 🎤 ${Object.keys(W.art).length} artisti</div>` }
    : { k: "mins", h: `<div class="wr-q">Quanta musica hai ascoltato?</div><div class="wr-big">0</div><div class="wr-sub">Questa settimana ancora niente… 👀<br>Metti su qualcosa!</div>` });
  const mx = Math.max(...W.days);
  if (mx > 60) { const top = W.days.indexOf(mx);
    s.push({ k: "days", h: `<div class="wr-q">Il tuo giorno più musicale</div><div class="wr-big wr-day">${ST_DAYS[top]}</div><div class="wr-bars">${W.days.map((v, i) => `<div class="wr-bar${i === top ? " top" : ""}"><i style="--h:${Math.max(4, v / mx * 100)}%"></i><span>${ST_DAYS[i][0]}</span></div>`).join("")}</div><div class="wr-sub">${emDur(mx)} di musica quel giorno</div>` }); }
  if (T[0] && T[0].s > 30) { const r = T[0];
    s.push({ k: "song", song: r.t, h: `<div class="wr-q">La tua canzone della settimana</div><div class="wr-cov"><img src="${esc(r.t.cover || r.t.coverS)}" alt=""></div><div class="wr-big wr-name"></div><div class="wr-sub">${esc(artistsText(r.t))}<br>${r.p} ${r.p === 1 ? "ascolto" : "ascolti"} · ${emDur(r.s)}</div>`, name: r.t.title }); }
  if (T.length > 1) s.push({ k: "top5", h: `<div class="wr-q">Le tue 5 canzoni</div><div class="wr-list">${T.slice(0, 5).map((r, i) => `<div class="wr-li"><span>${i + 1}</span><img src="${esc(r.t.coverS || r.t.cover)}" alt=""><div><b>${esc(r.t.title)}</b><small>${esc(r.t.artist)} · ${emDur(r.s)}</small></div></div>`).join("")}</div>` });
  if (W.late >= 0) s.push({ k: "late", h: `<div class="wr-q">Musica di notte 🌙</div><div class="wr-big wr-dur">${String(Math.floor(W.late / 60) % 24).padStart(2, "0")}:${String(W.late % 60).padStart(2, "0")}</div><div class="wr-sub">${W.late >= 24 * 60 ? "ascoltavi ancora dopo mezzanotte!" : "l'ora più tarda in cui ascoltavi musica"}</div>` });
  const slot = (a, pl) => a ? `<div class="wr-pod p${pl}"><div class="wr-pav"><img data-pic="${a.id}" alt="">${pl === 1 ? '<span class="wr-crown">👑</span>' : ""}</div><b class="wr-pn" data-name="${esc(a.n)}"></b><small>${emDur(a.s)}</small><div class="wr-step"><span>${pl}</span></div></div>`
    : `<div class="wr-pod p${pl} empty"><div class="wr-pav">?</div><b>—</b><small>&nbsp;</small><div class="wr-step"><span>${pl}</span></div></div>`;
  // la canzone del 1° artista che hai ascoltato di più (quella che conosci meglio)
  const king = A[0] ? T.find(r => (r.t.artistId && r.t.artistId === A[0].id) || r.t.artist === A[0].n) : null;
  s.push({ k: "podium", h: `<div class="wr-q">Il podio della settimana</div><div class="wr-sub" style="margin-top:-6px">gli artisti che hai ascoltato di più</div><div class="wr-podium">${slot(A[1], 2)}${slot(A[0], 1)}${slot(A[2], 3)}</div>${king ? `<div class="wr-note">👑 La tua più ascoltata di ${esc(A[0].n)}: ${esc(king.t.title)}</div>` : ""}`, arts: A.slice(0, 3) });
  s.push({ k: "outro", h: `<div class="wr-logo sm">EcoMusic<br>Wrapped</div><div class="wr-sub">Grazie per questa settimana ${WR_HEART}<br>Ci sentiamo alla prossima!</div><div class="wr-btns"><button class="wr-b" id="wrAgain">↺ Rivedi</button><button class="wr-b main" id="wrDone">Chiudi</button></div>` });
  return s;
}
function wrOpen(PW) {
  WR.slides = wrBuild(PW); WR.i = 0; WR.song = null;
  WR.before = EM.cur ? { t: EM.cur, q: EM.q.slice(), qi: EM.qi, from: EM.from, at: curTime(), playing: EM.playing, loop: EM.loop } : null;
  if (EM.playing) fadeTo(0, 700).then(() => { if (EM.playing && WR.before) toggle(); });   // la tua musica sfuma: parte quella del Wrapped
  const el = $("wrapped");
  el.innerHTML = `<div class="wr-bg"><i></i><i></i><i></i></div><div class="wr-prog">${WR.slides.map(() => "<span><i></i></span>").join("")}</div>
    <button class="wr-x" id="wrX" title="Chiudi">✕</button><div class="wr-stage" id="wrStage"></div>`;
  el.classList.remove("hidden"); requestAnimationFrame(() => el.classList.add("on"));
  wrmStart();
  $("wrX").onclick = e => { e.stopPropagation(); wrClose(); };
  const st = $("wrStage"); let downT = 0;
  st.onpointerdown = () => { downT = Date.now(); wrPause(true); };
  st.onpointerup = e => { wrPause(false); if (Date.now() - downT > 350 || e.target.closest("button")) return; const r = st.getBoundingClientRect(); wrGo(WR.i + (e.clientX - r.left < r.width * 0.3 ? -1 : 1)); };
  st.onpointercancel = () => wrPause(false);
  st.oncontextmenu = e => e.preventDefault();                              // tenendo premuto sulle foto il telefono apriva il suo menu (e il Wrapped ripartiva)
  st.ondragstart = e => e.preventDefault();
  WR.key = e => { if (e.key === "Escape") wrClose(); else if (e.key === "ArrowRight" || e.key === " ") { e.preventDefault(); wrGo(WR.i + 1); } else if (e.key === "ArrowLeft") wrGo(WR.i - 1); };
  document.addEventListener("keydown", WR.key, true);
  wrShow();
}
const WR_MS = 6500;
function wrShow() {
  const sl = WR.slides[WR.i], st = $("wrStage");
  st.innerHTML = `<div class="wr-slide k-${sl.k}">${sl.h}</div>`;
  st.querySelector(".wr-name") && (st.querySelector(".wr-name").textContent = sl.name);
  st.querySelectorAll(".wr-pn").forEach(b => b.textContent = b.dataset.name);
  st.querySelectorAll("img[data-pic]").forEach(im => { const a = sl.arts?.find(x => String(x.id) === im.dataset.pic); if (a) artPicFor(a).then(u => { if (u) im.src = u; }); });
  st.querySelectorAll("[data-n]").forEach(b => { const n = +b.dataset.n, t0 = performance.now(), D = Math.min(1600, 400 + n * 8);
    const f = t => { const k = Math.min(1, (t - t0) / D); b.textContent = Math.round(n * (1 - Math.pow(1 - k, 3))); if (k < 1 && b.isConnected) requestAnimationFrame(f); }; requestAnimationFrame(f); });
  $("wrAgain") && ($("wrAgain").onclick = e => { e.stopPropagation(); WR.i = 0; wrShow(); });
  $("wrDone") && ($("wrDone").onclick = e => { e.stopPropagation(); wrClose(); });
  // 🎶 su "La tua canzone della settimana" parte la canzone (dal ritornello) e resta fino alla fine del Wrapped
  if (sl.song && !WR.song) wrKingSong(sl.song);
  $("wrapped").querySelectorAll(".wr-prog span").forEach((p, i) => { p.className = i < WR.i ? "done" : ""; p.firstChild.style.animation = "none"; });
  const cur = $("wrapped").querySelectorAll(".wr-prog span")[WR.i];
  clearTimeout(WR.timer); WR.paused = false;
  const ms = sl.k === "song" ? 9000 : sl.k === "podium" ? 9000 : WR_MS;   // canzone e podio: ti lascio ascoltare un po'
  // anche l'ultima pagina va avanti da sola: alla fine il Wrapped si chiude
  void cur.firstChild.offsetWidth; cur.className = "run"; cur.firstChild.style.animation = ""; cur.firstChild.style.animationDuration = ms + "ms"; WR.left = ms; WR.t0 = Date.now(); WR.timer = setTimeout(() => wrGo(WR.i + 1), ms);
}
function wrGo(i) { if (i < 0) i = 0; if (i >= WR.slides.length) { wrClose(); return; } WR.i = i; wrShow(); }
function wrPause(on) {
  const cur = $("wrapped").querySelectorAll(".wr-prog span")[WR.i]; if (!cur || !/run/.test(cur.className)) return;
  if (on && !WR.paused) { WR.paused = true; clearTimeout(WR.timer); WR.left -= Date.now() - WR.t0; cur.classList.add("paused"); }
  else if (!on && WR.paused) { WR.paused = false; cur.classList.remove("paused"); WR.t0 = Date.now(); clearTimeout(WR.timer); WR.timer = setTimeout(() => wrGo(WR.i + 1), Math.max(200, WR.left)); }
}
function wrKingSong(t) {
  WR.song = t; wrmStop();                                               // la base sfuma e parte la canzone vera, dal punto più "forte" (circa a un terzo), in dissolvenza
  playTrack(t, [t], "EcoMusic Wrapped", { noFade: true, fadeIn: 1400, startAt: t.dur > 60 ? Math.round(t.dur * 0.33) : 0 });
}
function wrClose() {
  if (WR.closing) return; WR.closing = true;
  clearTimeout(WR.timer); wrmStop(); document.removeEventListener("keydown", WR.key, true);
  const el = $("wrapped"); el.classList.remove("on"); setTimeout(() => { el.classList.add("hidden"); el.innerHTML = ""; WR.closing = false; }, 350);
  // la canzone del Wrapped sfuma, poi torna la tua: 2 secondi prima di dove eri, in dissolvenza
  const B = WR.before, song = WR.song; WR.before = null; WR.song = null;
  (async () => {
    if (song && EM.playing) await fadeTo(0, 900);
    if (song) {
      if (B) { EM.q = B.q; EM.qi = B.qi; EM.from = B.from; EM.loop = B.loop;
        playTrack(B.t, null, null, { noFade: true, fadeIn: B.playing ? 1200 : 0, startAt: Math.max(0, B.at - 2), paused: !B.playing }); }
      else { if (EM.playing) toggle(); fadeTok++; EM.fadeMul = 1; applyVol(); }
    } else if (B?.playing) {                                              // nel Wrapped non è partita nessuna canzone: riprendo la tua
      try { if (EM.src === "yt") EM.yt?.seekTo(Math.max(0, B.at - 2), true); else if (EM.src === "pv") pv.currentTime = Math.max(0, B.at - 2); } catch (e) {}
      EM.fadeIn = 1200; fadeTok++; EM.fadeMul = 0; applyVol(); if (!EM.playing) toggle();
    } else { fadeTok++; EM.fadeMul = 1; applyVol(); }
  })();
}
// ---------- 🎶 la base del Wrapped (la stessa di Eco Wrapped, generata al momento) ----------
const WRM = { ctx: null, out: null, timer: 0, next: 0, step: 0 };
const mtof = m => 440 * Math.pow(2, (m - 69) / 12);
const WRM_CH = [[51, 55, 58, 62], [48, 51, 55, 58], [56, 60, 63, 67], [58, 62, 65, 70]], WRM_BASS = [39, 36, 32, 34], WRM_ARP = [0, 2, 1, 3, 2, 0, 3, 1, 0, 2, 3, 2, 1, 3, 2, 1];
function wrmNote(c, dest, type, f, t, dur, vol, cut) {
  const o = c.createOscillator(), g = c.createGain(); o.type = type; o.frequency.value = f; let n = o;
  if (cut) { const fl = c.createBiquadFilter(); fl.type = "lowpass"; fl.frequency.value = cut; o.connect(fl); n = fl; }
  n.connect(g); g.connect(dest); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + Math.min(0.02, dur / 4)); g.gain.exponentialRampToValueAtTime(0.0008, t + dur); o.start(t); o.stop(t + dur + 0.05);
}
function wrmSched() {
  const c = WRM.ctx, spb = 0.6, s16 = spb / 4; if (!c) return;
  while (WRM.next < c.currentTime + 0.25) {
    const st = WRM.step, t = WRM.next, bar = Math.floor(st / 16), ch = bar % 4, inBar = st % 16, drums = bar >= 2;
    if (inBar === 0) { const pg = c.createGain(); pg.connect(WRM.pad);
      for (let b = 0; b < 4; b++) { pg.gain.setValueAtTime(drums ? 0.35 : 1, t + b * spb); pg.gain.linearRampToValueAtTime(1, t + b * spb + spb * 0.6); }
      for (const m of WRM_CH[ch]) for (const det of [-6, 6]) { const o = c.createOscillator(); o.type = "sawtooth"; o.frequency.value = mtof(m); o.detune.value = det; const g = c.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.035, t + 0.4); g.gain.setValueAtTime(0.035, t + 4 * spb - 0.3); g.gain.linearRampToValueAtTime(0, t + 4 * spb + 0.2); o.connect(g); g.connect(pg); o.start(t); o.stop(t + 4 * spb + 0.3); } }
    if (bar >= 1) wrmNote(c, WRM.arp, "triangle", mtof(WRM_CH[ch][WRM_ARP[inBar] % 4] + 12), t, s16 * 1.6, 0.12);
    if ([0, 6, 8, 11, 14].includes(inBar)) wrmNote(c, WRM.mix, "triangle", mtof(WRM_BASS[ch]), t, s16 * (inBar === 0 || inBar === 8 ? 3.5 : 1.8), 0.32, 900);
    if (drums) {
      if (inBar % 8 === 0 || inBar === 10) { const o = c.createOscillator(), g = c.createGain(); o.frequency.setValueAtTime(140, t); o.frequency.exponentialRampToValueAtTime(42, t + 0.12); g.gain.setValueAtTime(0.9, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.35); o.connect(g); g.connect(WRM.mix); o.start(t); o.stop(t + 0.4); }
      const hit = (len, ft, fq, vol) => { const s = c.createBufferSource(); s.buffer = WRM.noise; const f = c.createBiquadFilter(); f.type = ft; f.frequency.value = fq; const g = c.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + len); s.connect(f); f.connect(g); g.connect(WRM.mix); s.start(t); s.stop(t + len + 0.02); };
      if (inBar === 4 || inBar === 12) hit(0.22, "bandpass", 1800, 0.45);
      if (inBar % 2 === 0) hit(0.05, "highpass", 8000, inBar % 4 === 2 ? 0.16 : 0.08);
    }
    WRM.step++; WRM.next += s16;
  }
}
function wrmStart() {
  try {
    const c = WRM.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const master = WRM.out = c.createGain(); master.gain.setValueAtTime(0, c.currentTime); master.gain.linearRampToValueAtTime(0.5 * EM.vol + 0.1, c.currentTime + 2);
    const comp = c.createDynamicsCompressor(); master.connect(comp); comp.connect(c.destination);
    WRM.mix = c.createGain(); WRM.mix.connect(master);
    WRM.pad = c.createBiquadFilter(); WRM.pad.type = "lowpass"; WRM.pad.frequency.value = 1600; WRM.pad.connect(WRM.mix);
    WRM.arp = c.createGain(); WRM.arp.connect(WRM.mix);
    const dl = c.createDelay(); dl.delayTime.value = 0.45; const fb = c.createGain(); fb.gain.value = 0.35; WRM.arp.connect(dl); dl.connect(fb); fb.connect(dl); dl.connect(WRM.mix);
    const b = c.createBuffer(1, c.sampleRate * 0.5, c.sampleRate), d = b.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; WRM.noise = b;
    WRM.step = 0; WRM.next = c.currentTime + 0.1; c.resume?.(); wrmSched(); WRM.timer = setInterval(wrmSched, 60);
  } catch (e) {}
}
function wrmStop() {
  const c = WRM.ctx; WRM.ctx = null; if (!c) return;
  try { WRM.out.gain.cancelScheduledValues(c.currentTime); WRM.out.gain.setValueAtTime(WRM.out.gain.value, c.currentTime); WRM.out.gain.linearRampToValueAtTime(0, c.currentTime + 0.8); } catch (e) {}
  setTimeout(() => { clearInterval(WRM.timer); c.close?.(); }, 900);
}
// il lunedì: piccola notifica in alto finché non guardi il Wrapped della settimana scorsa
function wrLastWeekId() { const d = new Date(); d.setDate(d.getDate() - 7); return stWeekId(d); }
function wrPill() {
  const P = ls.get("wk-prev", null);
  const ok = EM.set.wrapped !== false && P && P.w === wrLastWeekId() && P.secs > 60 && ls.get("wr-seen", "") !== P.w && !WR.noteNo && !document.getElementById("intro") && $("wrapped").classList.contains("hidden");
  $("wrPill").classList.toggle("show", !!ok);
}
$("wrPill").onclick = () => { const P = stView("prev"); if (!P) return; ls.set("wr-seen", P.w); wrPill(); wrOpen(P); };
$("wrPillX").onclick = e => { e.stopPropagation(); WR.noteNo = true; wrPill(); };
setInterval(() => { try { stRoll(); wrPill(); } catch (e) {} }, 1500);


/* =====================================================================
   🔗 PLAYLIST CONDIVISE
   • Il link (…/EcoMusic/#playlist/CODICE/CHIAVE) contiene la chiave: la playlist viaggia CIFRATA sulle stesse
     "bacheche" pubbliche di Eco (MQTT). Chi le gestisce vede solo lettere a caso, senza il link non si legge niente.
   • 📌 Una volta: l'amico riceve una copia.  🔄 Sempre aggiornata: ogni tua modifica gli arriva subito.
   • Per ogni link puoi: ⏸ fermare gli aggiornamenti (lui la tiene com'è) o 🗑 togliergli la playlist.
   ===================================================================== */
const SH_URLS = new URLSearchParams(location.search).get("mqtt")?.split(",").filter(Boolean) || ["wss://broker.hivemq.com:8884/mqtt", "wss://broker.emqx.io:8084/mqtt", "wss://test.mosquitto.org:8081/mqtt", "wss://mqtt.eclipseprojects.io:443/mqtt"];   // (test: ?mqtt=ws://...)
const SH = { mq: [], subs: new Set(), wait: {}, keys: {} };
const shTopic = id => "ecomusic7/pl/" + id;
const b64u = u8 => { let x = ""; for (const c of u8) x += String.fromCharCode(c); return btoa(x).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const shRand = n => b64u(crypto.getRandomValues(new Uint8Array(n)));
async function shKey(k) { return SH.keys[k] ||= await crypto.subtle.importKey("raw", unb64u(k), "AES-GCM", false, ["encrypt", "decrypt"]); }
async function shSeal(k, obj) { const iv = crypto.getRandomValues(new Uint8Array(12)), ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await shKey(k), new TextEncoder().encode(JSON.stringify(obj)))); const o = new Uint8Array(12 + ct.length); o.set(iv); o.set(ct, 12); return o; }
async function shOpenBox(k, b) { try { const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, await shKey(k), b.slice(12)); return JSON.parse(new TextDecoder().decode(pt)); } catch (e) { return null; } }
const shLink = x => `${EM_SITE}#playlist/${x.id}/${x.key}`;
const SH_RE = /(?:ecomusic:\/\/playlist\/|\/EcoMusic\/#playlist\/)([A-Za-z0-9_-]{8,40})[#\/]([A-Za-z0-9_-]{16,60})/;

// mini client MQTT (come quello di Eco): collegati, iscriviti, pubblica (anche "retained": resta sulla bacheca per chi arriva dopo)
class EmMqtt {
  constructor(url) { this.url = url; this.ok = false; this.tries = 0; this.buf = new Uint8Array(0); this.pid = 1; this.open(); }
  open() {
    let ws; try { ws = new WebSocket(this.url, ["mqtt"]); } catch (e) { return this.retry(); }
    this.ws = ws; ws.binaryType = "arraybuffer";
    const t = this._t = setTimeout(() => { try { ws.close(); } catch (e) {} }, 10000);
    ws.onopen = () => this.send(0x10, [...this.str("MQTT"), 4, 0x02, 0, 60, ...this.str("em" + Math.random().toString(36).slice(2, 12))]);
    ws.onmessage = e => { const n = new Uint8Array(e.data), b = new Uint8Array(this.buf.length + n.length); b.set(this.buf); b.set(n, this.buf.length); this.buf = b; this.parse(); };
    ws.onclose = ws.onerror = () => { clearTimeout(t); clearInterval(this.ping); if (this.ws !== ws) return; this.ws = null; this.ok = false; this.retry(); };
  }
  retry() { if (this.rt) return; const w = Math.min(60000, 3000 * 2 ** this.tries++); this.rt = setTimeout(() => { this.rt = null; this.open(); }, w); }
  str(x) { const b = new TextEncoder().encode(x); return [b.length >> 8, b.length & 255, ...b]; }
  send(type, body) {
    const len = []; let n = body.length; do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; len.push(d); } while (n > 0);
    const pkt = new Uint8Array(1 + len.length + body.length); pkt[0] = type; pkt.set(len, 1); pkt.set(body, 1 + len.length);
    try { if (this.ws?.readyState === 1) this.ws.send(pkt); } catch (e) {}
  }
  sub(t) { if (!this.ok) return; const id = this.pid++; this.send(0x82, [id >> 8, id & 255, ...this.str(t), 0]); }
  unsub(t) { if (!this.ok) return; const id = this.pid++; this.send(0xA2, [id >> 8, id & 255, ...this.str(t)]); }
  publish(t, payload, retain) { if (this.ok) this.send(retain ? 0x31 : 0x30, [...this.str(t), ...payload]); }
  parse() {
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      let mul = 1, len = 0, i = 1, d; do { if (i >= b.length) return; d = b[i++]; len += (d & 127) * mul; mul *= 128; } while (d & 128);
      if (b.length < i + len) return;
      const type = b[0] >> 4, body = b.subarray(i, i + len); this.buf = b.slice(i + len);
      if (type === 2) { clearTimeout(this._t); if (body[1] !== 0) { try { this.ws.close(); } catch (e) {} return; } this.ok = true; this.tries = 0; this.ping = setInterval(() => this.send(0xC0, []), 30000); this.onUp?.(); }
      else if (type === 3) { const tl = (body[0] << 8) | body[1]; this.onMsg?.(new TextDecoder().decode(body.slice(2, 2 + tl)), body.slice(2 + tl)); }
    }
  }
}
function shNet() {
  if (SH.mq.length) return;
  for (const u of SH_URLS) { const m = new EmMqtt(u); m.onUp = () => { SH.subs.forEach(t => m.sub(t)); shPublishAll(m); colPublishAll(m); syUp(m); }; m.onMsg = (t, b) => t.startsWith("ecomusic7/sy/") || t.startsWith("ecomusic7/ln/") ? syGot(t, b) : t.startsWith("ecomusic7/pc/") ? colGot(t, b) : shGot(t, b); SH.mq.push(m); }
}
const shUp = () => SH.mq.some(m => m.ok);
function shSub(id) { const t = shTopic(id); if (SH.subs.has(t)) return; SH.subs.add(t); shNet(); SH.mq.forEach(m => m.sub(t)); colSub(id); }
function shUnsub(id) { for (const t of [shTopic(id), colTopic(id, "+")]) { SH.subs.delete(t); SH.mq.forEach(m => m.unsub(t)); } }
// 👤 lo STESSO profilo di Eco (nome, colori, foto). Sul PC i dati sono gli stessi; sul telefono me li passa Eco.
function emProf() {
  try { const t = window.EcoMusicNative?.profile?.(); if (t) { const p = JSON.parse(t); if (p?.name) return p; } } catch (e) {}
  try { const q = JSON.parse(localStorage.getItem("eco-prof") || "null"); return { name: localStorage.getItem("eco-name") || q?.name || "", look: q?.look || JSON.parse(localStorage.getItem("eco-look") || "null"), photo: localStorage.getItem("eco-photo") || "" }; } catch (e) { return { name: "" }; }
}
const myName = () => emProf().name || ls.get("name", "");

// ---------- 📤 chi condivide ----------
const shPayload = (p, x) => x.st === "ok" ? { v: 1, st: "ok", m: x.m, name: p.name, nt: p.nmT || 0, ...(p.cv ? { cv: p.cv } : {}), by: myName() || "Un amico", ver: p.ver || p.at || Date.now(), tr: p.tracks.map(slim),
    ...(x.m === "live" ? { col: 1, ou: colMe(p), pf: { ...(p.pf || {}), [colMe(p)]: myPf() } } : {}) } : { v: 1, st: x.st, name: p.name, by: myName() || "Un amico", ver: Date.now() };
async function shPub(p, x, only) {
  shNet(); const box = await shSeal(x.key, shPayload(p, x));
  for (const m of only ? [only] : SH.mq) m.publish(shTopic(x.id), box, true);
}
function shPublishAll(only) { for (const p of EM.pls) for (const x of p.shares || []) if (Date.now() - (x.at || 0) < 90 * 864e5 || x.st === "ok") shPub(p, x, only); }
let shCT = 0, shHash = {};
const shH = p => JSON.stringify([p.name, p.tracks.map(t => t.id), p.cv?.t || 0]);
function shChanged() {                                                   // una tua playlist condivisa è cambiata → la ripubblico
  clearTimeout(shCT); shCT = setTimeout(() => {
    for (const p of EM.pls) { if (!p.shares?.length) continue; const h = shH(p);
      if (shHash[p.id] !== undefined && shHash[p.id] !== h) { p.ver = Date.now(); ls.set("pls", EM.pls); p.shares.forEach(x => x.st === "ok" && shPub(p, x)); } shHash[p.id] = h; }
  }, 800);
}
function shSet(p, x, st) { x.st = st; x.at = Date.now(); shPub(p, x); ls.set("pls", EM.pls); }
function shNeedName(go) {
  if (myName()) return go();
  ask("Come ti chiami?", "Lo vede chi riceve la playlist («Condivisa da …»).", "", n => { ls.set("name", n.slice(0, 30)); go(); });
}
async function shCopy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) {}
  try { const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); const ok = document.execCommand("copy"); ta.remove(); return ok; } catch (e) { return false; }
}
// il messaggio da mandare: il link https diventa blu nelle chat e si apre toccandolo
const shMsg = (p, x) => `🎧 Ti ho condiviso la playlist «${p.name}» su EcoMusic! (${p.tracks.length} brani)
${x.m === "live" ? "🔄 È sempre aggiornata ed è di gruppo: puoi aggiungere canzoni anche tu (e togliere le tue)!" : "📌 È una copia tutta tua: puoi ascoltarla quando vuoi."}

👉 Tocca il link per aprirla, poi «＋ Aggiungi alla libreria».
Hai l'app Eco? Copia il link e apri EcoMusic: si accorge da sola e ti chiede «La apro?».

🔗 ${shLink(x)}`;
// ✅ copiato: spiego a chi condivide come mandarlo, e gli faccio vedere il messaggio intero
function shSent(title, msg, ok, back, link) {
  const m = $("modal");
  m.innerHTML = `<div class="mbox sent-box"><div class="sent-ico">${ok ? "✅" : "📋"}</div><h3>${ok ? "Messaggio copiato!" : "Copia il messaggio"}</h3>
    <p class="sent-sub">${esc(title)}</p>
    <ol class="sent-steps">
      <li>${ok ? "Il messaggio qui sotto è già <b>copiato</b>." : "Tieni premuto nel riquadro qui sotto → <b>Seleziona tutto</b> → <b>Copia</b>."}</li>
      <li>Apri la chat del tuo amico (<b>WhatsApp</b>, <b>Discord</b>, <b>Instagram</b>, <b>Telegram</b>…).</li>
      <li>Tieni premuto nel campo del messaggio → <b>Incolla</b> → <b>Invia</b>.</li>
      <li>Lui tocca il link (blu) e la playlist si apre: dentro il messaggio ci sono già le istruzioni.</li>
    </ol>
    <div class="sent-h">Il messaggio che mandi</div><textarea readonly class="sh-txt sent-txt" id="sentTxt">${esc(msg)}</textarea>
    <p class="sent-note">💡 Il link è blu e si apre toccandolo. Chi ha l'app Eco può anche copiarlo e aprire EcoMusic.</p>
    ${link ? `<div class="sent-two"><button id="sentLink">🔗 Copia solo il link</button><button id="sentHelp">📖 Copia solo le istruzioni</button></div>` : ""}
    <div class="mbtns"><button id="sentCopy">📋 Copia tutto</button><button class="ok" id="sentOk">Fatto</button></div></div>`;
  m.classList.add("on"); m.onclick = e => { if (e.target === m) close(); };
  const close = () => { m.classList.remove("on"); back?.(); };
  $("sentOk").onclick = close;
  $("sentCopy").onclick = async () => { const ok2 = await shCopy(msg); if (!ok2) { $("sentTxt").focus(); $("sentTxt").select(); } toast(ok2 ? "📋 Copiato di nuovo" : "Selezionalo e copialo tu"); };
  if (!ok) setTimeout(() => { $("sentTxt").focus(); $("sentTxt").select(); }, 50);
  // link e istruzioni separati (due messaggi): il link da solo è più facile da copiare per l'amico
  const two = async (txt, what) => { $("sentTxt").value = txt; const ok2 = await shCopy(txt); if (!ok2) { $("sentTxt").focus(); $("sentTxt").select(); } toast(ok2 ? `📋 Copiat${what}` : "Selezionalo e copialo tu"); };
  if ($("sentLink")) $("sentLink").onclick = () => two(link, "o il link: incollalo in un messaggio");
  if ($("sentHelp")) $("sentHelp").onclick = () => two(msg.replace(/\n*🔗 https?:\/\/\S+\s*$/, ""), "e le istruzioni: mandale in un altro messaggio");
}
function shDialog(p) {
  shNeedName(() => {
    p.shares ||= [];
    const m = $("modal"), S = p.shares.filter(x => x.st !== "del");
    const stTx = x => x.st === "ok" ? (x.m === "live" ? "🔄 sempre aggiornata" : "📌 una volta") : "⏸ aggiornamenti fermati";
    m.innerHTML = `<div class="mbox sh-box"><h3>Condividi «${esc(p.name)}»</h3><p>Chi ha EcoMusic copia il link, apre EcoMusic e trova la playlist nella sua libreria.</p>
      <input id="shFor" maxlength="30" placeholder="Per chi è? (facoltativo, es. Marco)">
      <div class="sh-modes"><button data-m="once"><b>📌 Una volta</b><small>Riceve una copia: le tue modifiche dopo non gli arrivano</small></button>
        <button data-m="live"><b>🔄 Sempre aggiornata · di gruppo</b><small>Le modifiche arrivano subito e anche lui può aggiungere canzoni (ognuno toglie solo le sue)</small></button></div>
      ${S.length ? `<div class="sh-h">Link che hai già mandato</div><div class="sh-list">${S.map(x => `<div class="sh-row" data-id="${x.id}"><div class="sh-i"><b>${esc(x.label || "Link")}</b><small>${stTx(x)}</small></div>
        <button class="sh-b" data-a="copy" title="Copia di nuovo il link">Copia</button>${x.st === "ok" && x.m === "live" ? `<button class="sh-b" data-a="stop" title="Lui tiene la playlist com'è adesso">⏸ Ferma</button>` : ""}<button class="sh-b red" data-a="del" title="La playlist gli sparisce">🗑 Togli</button></div>`).join("")}</div>` : ""}
      <div class="mbtns"><button id="shClose">Chiudi</button></div></div>`;
    m.classList.add("on"); m.onclick = e => { if (e.target === m) m.classList.remove("on"); }; $("shClose").onclick = () => m.classList.remove("on");
    m.querySelectorAll(".sh-modes button").forEach(b => b.onclick = async () => {
      const x = { id: shRand(9), key: shRand(16), m: b.dataset.m, label: $("shFor").value.trim().slice(0, 30), st: "ok", at: Date.now() };
      p.shares.push(x); p.ver ||= Date.now(); ls.set("pls", EM.pls); shHash[p.id] = shH(p);
      await shPub(p, x); setTimeout(() => shPub(p, x), 2500); if (x.m === "live") colSub(x.id);                // se una bacheca si collega dopo, la riceve lo stesso
      const ok = await shCopy(shMsg(p, x)); paintLib();
      shSent(`Playlist «${p.name}» · ${x.m === "live" ? "🔄 sempre aggiornata" : "📌 una volta"}${x.label ? " · per " + x.label : ""}`, shMsg(p, x), ok, () => shDialog(p), shLink(x));
    });
    m.querySelectorAll(".sh-row .sh-b").forEach(b => b.onclick = async () => {
      const x = p.shares.find(y => y.id === b.closest(".sh-row").dataset.id); if (!x) return;
      if (b.dataset.a === "copy") { const ok = await shCopy(shMsg(p, x)); shSent(`Playlist «${p.name}»${x.label ? " · per " + x.label : ""}`, shMsg(p, x), ok, () => shDialog(p), shLink(x)); return; }
      if (b.dataset.a === "stop") { shSet(p, x, "stop"); toast(`⏸ Aggiornamenti fermati${x.label ? " per " + x.label : ""}: tiene la playlist com'è`); }
      if (b.dataset.a === "del") { shSet(p, x, "del"); toast(`🗑 Playlist tolta${x.label ? " a " + x.label : ""}`); }
      paintLib(); if (EM.list === p.id) openList(p.id); shDialog(p);
    });
  });
}

// ---------- 📥 chi riceve ----------
async function shGot(topic, box) {
  const id = topic.split("/").pop();
  const w = SH.wait[id]; const p = EM.pls.find(x => x.shared?.id === id);
  const key = w?.key || p?.shared.key; if (!key) return;
  const d = await shOpenBox(key, box); if (!d) return;
  if (w) { delete SH.wait[id]; w.done(d); }
  if (!p) return;
  const sh = p.shared;
  if (d.st === "del") {
    shUnsub(id); EM.pls = EM.pls.filter(x => x !== p); ls.set("pls", EM.pls); paintLib();
    if (EM.list === p.id && EM.view === "list") { EM.list = null; show("lib"); }
    toast(`🗑 ${d.by || "Il proprietario"} ha tolto la playlist «${p.name}»`); return;
  }
  if (d.st === "stop" && sh.st === "ok") { sh.st = "stop"; ls.set("pls", EM.pls); paintLib(); if (EM.list === p.id) openList(p.id); toast(`⏸ «${p.name}» non si aggiorna più: resta tua così com'è`); return; }
  if (d.st === "ok" && sh.m === "live" && sh.st === "ok" && (d.ver || 0) > (sh.ver || 0)) {
    sh.ver = d.ver; sh.by = d.by; const changed = p.name !== d.name || p.tracks.length !== d.tr.length;
    sh.col = !!d.col; if (d.ou) sh.ou = String(d.ou); if (d.pf) p.pf = { ...(p.pf || {}), ...d.pf };
    p.oName = String(d.name || "").slice(0, 60); p.oNt = +d.nt || 0; p.oCv = colCvOk(d.cv);
    p.base = (d.tr || []).slice(0, 1000); p.tracks = colMerge(p); ls.set("pls", EM.pls); paintLib(); if (EM.list === p.id && EM.view === "list") openList(p.id);
    if (changed) toast(`🔄 «${p.name}» aggiornata da ${d.by || "un amico"}`);
  }
}
function shFetch(id, key, ms = 12000) {
  return new Promise(ok => { SH.wait[id] = { key, done: ok }; shSub(id); setTimeout(() => { if (SH.wait[id]) { delete SH.wait[id]; ok(null); } }, ms); });
}
async function shOpenLink(text) {
  const so = String(text || "").match(SONG_RE); if (so && !SH_RE.test(String(text))) { emPlayDz({ dz: so[1], from: "Condivisa da un amico", msg: "🎧 La canzone che ti hanno mandato" }); return; }
  const mt = String(text || "").match(SH_RE); if (!mt) { toast("😕 Non è un link di EcoMusic"); return; }
  const [, id, key] = mt;
  if (EM.pls.some(p => p.shares?.some(x => x.id === id))) { toast("È una tua playlist 😄"); return; }
  const have = EM.pls.find(p => p.shared?.id === id); if (have) { openList(have.id); return; }
  const m = $("modal"); m.innerHTML = `<div class="mbox"><h3>Playlist condivisa</h3><p><span class="spin"></span>La sto aprendo…</p></div>`; m.classList.add("on"); m.onclick = null;
  const d = await shFetch(id, key);
  if (!d) { m.innerHTML = `<div class="mbox"><h3>Non la trovo 😕</h3><p>Forse chi te l'ha mandata non apre EcoMusic da tanto, oppure sei senza internet. Riprova più tardi.</p><div class="mbtns"><button class="ok" id="shOk">Ok</button></div></div>`; $("shOk").onclick = () => m.classList.remove("on"); shUnsub(id); return; }
  if (d.st !== "ok") { m.innerHTML = `<div class="mbox"><h3>Link non più attivo</h3><p>${esc(d.by || "Chi l'ha condivisa")} ha ${d.st === "del" ? "tolto" : "fermato"} questa playlist.</p><div class="mbtns"><button class="ok" id="shOk">Ok</button></div></div>`; $("shOk").onclick = () => m.classList.remove("on"); shUnsub(id); return; }
  const tr = (d.tr || []).slice(0, 1000);
  m.innerHTML = `<div class="mbox sh-box"><div class="sh-prev"><div class="sh-cov">${plCover(tr, true, { cv: colCvOk(d.cv) })}</div><div><small>${d.m === "live" ? "🔄 Sempre aggiornata" : "📌 Una copia tutta tua"}</small><h3>${esc(d.name)}</h3><p>Da <b>${esc(d.by || "un amico")}</b> · ${tr.length} brani</p></div></div>
    <p>${d.m === "live" ? "Quando la cambia, si aggiorna anche da te." : "Se la cambia dopo, la tua resta com'è adesso."}</p><div class="mbtns"><button id="shNo">Annulla</button><button class="ok" id="shAdd">＋ Aggiungi alla libreria</button></div></div>`;
  m.onclick = e => { if (e.target === m) { m.classList.remove("on"); shUnsub(id); } };
  $("shNo").onclick = () => { m.classList.remove("on"); shUnsub(id); };
  $("shAdd").onclick = () => {
    m.classList.remove("on");
    const p = { id: "s" + id, name: d.name, oName: d.name, oNt: +d.nt || 0, oCv: colCvOk(d.cv), cv: colCvOk(d.cv), tracks: tr, base: tr, pf: d.pf || {}, at: Date.now(), shared: { id, key, m: d.m, by: d.by, st: "ok", ver: d.ver, col: !!d.col, ou: d.ou ? String(d.ou) : "" } };
    EM.pls.unshift(p); ls.set("pls", EM.pls); paintLib(); openList(p.id); toast(`🎧 «${d.name}» è nella tua libreria`);
    shSub(id);                                                         // resto in ascolto: aggiornamenti, "ferma" e "togli"
  };
}
function shAskLink() {
  const m = $("modal"); m.innerHTML = `<div class="mbox"><h3>Apri una playlist condivisa</h3><p>Incolla qui il link (o tutto il messaggio) che ti hanno mandato.</p><input id="shIn" placeholder="https://gabri02-code.github.io/eco/EcoMusic/#playlist/…"><div class="mbtns"><button id="shNo">Annulla</button><button class="ok" id="shGo">Apri</button></div></div>`;
  m.classList.add("on"); setTimeout(() => $("shIn").focus(), 30);
  const go = () => { const v = $("shIn").value; m.classList.remove("on"); shOpenLink(v); };
  $("shGo").onclick = go; $("shNo").onclick = () => m.classList.remove("on"); $("shIn").onkeydown = e => { if (e.key === "Enter") go(); };
  m.onclick = e => { if (e.target === m) m.classList.remove("on"); };
}
// hai copiato un link di playlist? appena apri EcoMusic te lo propongo (una volta per link)
window.emClip = text => {
  const so = String(text || "").match(SONG_RE);
  if (so && !SH_RE.test(String(text)) && !document.getElementById("intro") && !$("modal").classList.contains("on")) {
    if (ls.get("clip-seen", "") === so[0]) return; ls.set("clip-seen", so[0]);
    const m = $("modal"); m.innerHTML = `<div class="mbox"><h3>🎧 Canzone condivisa</h3><p>Hai copiato il link di una canzone di EcoMusic. La ascolti?</p><div class="mbtns"><button id="shNo">No</button><button class="ok" id="shGo">▶ Ascolta</button></div></div>`;
    m.classList.add("on"); $("shGo").onclick = () => { m.classList.remove("on"); shOpenLink(so[0]); }; $("shNo").onclick = () => m.classList.remove("on"); return;
  }
  const mt = String(text || "").match(SH_RE); if (!mt || document.getElementById("intro") || $("modal").classList.contains("on")) return;
  const url = mt[0]; if (ls.get("clip-seen", "") === url) return; ls.set("clip-seen", url);
  if (EM.pls.some(p => p.shared?.id === mt[1] || p.shares?.some(x => x.id === mt[1]))) return;
  const m = $("modal"); m.innerHTML = `<div class="mbox"><h3>🎧 Playlist condivisa</h3><p>Hai copiato il link di una playlist di EcoMusic. La apro?</p><div class="mbtns"><button id="shNo">No</button><button class="ok" id="shGo">Apri</button></div></div>`;
  m.classList.add("on"); $("shGo").onclick = () => { m.classList.remove("on"); shOpenLink(url); }; $("shNo").onclick = () => m.classList.remove("on");
};
window.emOpenLink = url => shOpenLink(url);                             // aperta da un link (PC: ecomusic://… , telefono: idem)
const clipCheck = () => { try { window.ecoPC?.clipText?.().then(emClip).catch(() => {}); } catch (e) {} };
addEventListener("focus", () => setTimeout(clipCheck, 300));
setTimeout(clipCheck, 6000);                                            // dopo l'intro
try { window.ecoPC?.onMusicLink?.(u => { if (document.getElementById("intro")) setTimeout(() => shOpenLink(u), 5000); else shOpenLink(u); }); } catch (e) {}
// 🔗 aperta da un link toccato (https://…/EcoMusic/#playlist/… o #brano/…): lo apro dopo l'intro, poi tolgo la chiave dall'indirizzo
function emHashOpen() {
  const h = location.hash; if (!/^#(playlist|brano)\//.test(h)) return;
  const url = "/EcoMusic/" + h; try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
  const go = () => document.getElementById("intro") ? setTimeout(go, 700) : shOpenLink(url);
  setTimeout(go, 1200);
}
emHashOpen(); addEventListener("hashchange", emHashOpen);
// all'avvio: ascolto le playlist che mi hanno condiviso e ripubblico le mie (se una bacheca si era "dimenticata")
setTimeout(() => {
  for (const p of EM.pls) { if (p.shared && p.shared.st !== "del") shSub(p.shared.id); if (p.shares?.length) { shHash[p.id] = shH(p); shNet(); } }
  for (const p of EM.pls) for (const x of p.shares || []) if (x.st === "ok" && x.m === "live") colSub(x.id);
  colThumb();
}, 1500);

/* =====================================================================
   ✏️ NOME E 🖼 COPERTINA DELLE PLAYLIST
   • Le tue: le cambi tu (e se è condivisa lo vedono anche gli amici).
   • Quelle di gruppo che ti hanno condiviso: le cambi anche tu, e lo vedono tutti (vince la modifica più recente).
   • Le copie 📌: sono tue, le cambi solo da te.
   ===================================================================== */
const colCvOk = c => c && c.i === "" && c.t ? { i: "", t: +c.t, u: "" } : c && typeof c.i === "string" && c.i.length < 160000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(c.i) ? { i: c.i, t: +c.t || 0, u: String(c.u || "").slice(0, 20) } : null;
const plCanEdit = p => !!p && (!p.shared || p.shared.st !== "ok" || p.shared.m !== "live" || colOn(p));
function plMetaSaved(p, what) {
  if (isLiveIn(p)) { p.mineVer = Date.now(); p.tracks = colMerge(p); ls.set("pls", EM.pls); colPub(p); setTimeout(() => colPub(p), 2500); }
  else plSave();
  paintLib(); if (EM.view === "list" && EM.list === p.id) openList(p.id);
  toast(what + (colOn(p) ? " (lo vedono tutti)" : ""));
}
function plRename(p) {
  if (!plCanEdit(p)) return;
  ask("Rinomina playlist", "", p.name, n => {
    n = n.slice(0, 60); if (n === p.name) return;
    if (isLiveIn(p)) p.myNm = { v: n, t: Date.now() }; else { p.name = n; p.nmT = Date.now(); }
    plMetaSaved(p, "✏️ Nome cambiato");
  });
}
function plPickCover(p) {
  if (!plCanEdit(p)) return;
  const f = document.createElement("input"); f.type = "file"; f.accept = "image/*";
  f.onchange = () => { const file = f.files?.[0]; if (!file) return; const r = new FileReader(); r.onload = () => plCrop(p, r.result); r.readAsDataURL(file); };
  f.click();
}
// la finestra per sistemare la foto: trascina per spostarla, rotellina / pizzico / cursore per ingrandirla
function plCrop(p, src) {
  const im = new Image();
  im.onload = () => {
    const m = $("modal"), V = 280;
    m.innerHTML = `<div class="mbox crop-mbox"><h3>Copertina di «${esc(p.name)}»</h3><p>Trascina per spostarla, usa il cursore (o la rotellina) per ingrandirla.</p>
      <div class="pc-frame" id="pcFrame"><img id="pcImg" src="${src.replace(/"/g, "")}" alt="" draggable="false"></div>
      <div class="pc-zoom"><span>－</span><input type="range" id="pcZ" min="1" max="4" step="0.01" value="1"><span>＋</span></div>
      <div class="mbtns">${p.cv?.i ? `<button id="pcDel">Togli copertina</button>` : ""}<button id="pcNo">Annulla</button><button class="ok" id="pcOk">Salva</button></div></div>`;
    m.classList.add("on"); m.onclick = e => { if (e.target === m) m.classList.remove("on"); };
    const img = $("pcImg"), fr = $("pcFrame"), base = Math.max(V / im.width, V / im.height);
    let z = 1, x = 0, y = 0;                                             // x/y = spostamento del centro (in pixel del riquadro)
    const clamp = () => { const w = im.width * base * z, h = im.height * base * z; x = Math.max(-(w - V) / 2, Math.min((w - V) / 2, x)); y = Math.max(-(h - V) / 2, Math.min((h - V) / 2, y)); };
    const paint = () => { clamp(); const w = im.width * base * z, h = im.height * base * z; Object.assign(img.style, { width: w + "px", height: h + "px", left: (V - w) / 2 + x + "px", top: (V - h) / 2 + y + "px" }); };
    const setZ = nz => { z = Math.max(1, Math.min(4, nz)); $("pcZ").value = z; paint(); };
    paint();
    $("pcZ").oninput = e => setZ(+e.target.value);
    fr.onwheel = e => { e.preventDefault(); setZ(z * (e.deltaY < 0 ? 1.08 : 1 / 1.08)); };
    const pts = new Map(); let last = null, pinch = 0;
    fr.onpointerdown = e => { fr.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); last = [e.clientX, e.clientY]; if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); } };
    fr.onpointermove = e => {
      if (!pts.has(e.pointerId)) return; pts.set(e.pointerId, [e.clientX, e.clientY]);
      if (pts.size === 2) { const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]); if (pinch) setZ(z * d / pinch); pinch = d; return; }
      x += e.clientX - last[0]; y += e.clientY - last[1]; last = [e.clientX, e.clientY]; paint();
    };
    fr.onpointerup = fr.onpointercancel = e => { pts.delete(e.pointerId); pinch = 0; const r = [...pts.values()][0]; if (r) last = r; };
    $("pcNo").onclick = () => m.classList.remove("on");
    const save = cv => { if (isLiveIn(p)) p.myCv = cv; else p.cv = cv; m.classList.remove("on"); plMetaSaved(p, cv.i ? "🖼 Copertina cambiata" : "🖼 Copertina tolta"); };
    if ($("pcDel")) $("pcDel").onclick = () => save({ i: "", t: Date.now(), u: "" });
    $("pcOk").onclick = () => {
      const O = 320, c = document.createElement("canvas"); c.width = c.height = O; const g = c.getContext("2d");
      const k = O / V, w = im.width * base * z * k, h = im.height * base * z * k;
      g.fillStyle = "#000"; g.fillRect(0, 0, O, O); g.drawImage(im, (O - w) / 2 + x * k, (O - h) / 2 + y * k, w, h);
      let q = 0.82, out = c.toDataURL("image/jpeg", q); while (out.length > 60000 && q > 0.4) { q -= 0.1; out = c.toDataURL("image/jpeg", q); }
      save({ i: out, t: Date.now(), u: p.shared ? colMe(p) : "" });
    };
  };
  im.onerror = () => toast("😕 Non riesco ad aprire questa immagine");
  im.src = src;
}

/* =====================================================================
   👥 PLAYLIST DI GRUPPO (le "🔄 sempre aggiornate")
   • Tutti quelli che hanno il link possono AGGIUNGERE canzoni; ognuno può TOGLIERE solo quelle che ha messo lui.
   • Ogni amico tiene la sua lista "le mie aggiunte" in una casella sua: ecomusic7/pc/<link>/<chi>
     (cifrata con la stessa chiave del link, "retained": la ritrova anche chi arriva dopo).
   • Chi ha creato la playlist le unisce alla sua e la ripubblica (così arrivano anche agli altri link).
     Intanto chi riceve le vede subito, anche se il proprietario è offline.
   • Ogni canzone ricorda chi l'ha aggiunta (by: {u, n}) e a sinistra c'è il suo profilo.
   ===================================================================== */
const colTopic = (id, u) => `ecomusic7/pc/${id}/${u}`;
function colSub(id) { const t = colTopic(id, "+"); if (SH.subs.has(t)) return; SH.subs.add(t); shNet(); SH.mq.forEach(m => m.sub(t)); }
const colOn = p => !!p && (isLiveIn(p) || (p.shares || []).some(x => x.st === "ok" && x.m === "live"));
// "io" in questa playlist (uguale su PC e telefono collegati, perché viaggia con la playlist)
function colMe(p) {
  if (p.shared) { if (!p.shared.me) { p.shared.me = shRand(6); ls.set("pls", EM.pls); } return p.shared.me; }
  if (!p.me) { p.me = shRand(6); ls.set("pls", EM.pls); } return p.me;
}
const colOwner = p => p.shared ? p.shared.ou || "" : colMe(p);
const colUid = (p, t) => t.by?.u || colOwner(p);
function colCanDel(p, t) {
  if (!p) return false;
  if (!colOn(p)) return !isLiveIn(p);                                 // playlist normale: come sempre
  return colUid(p, t) === colMe(p);
}
function colWho(p, t) {
  const u = colUid(p, t); if (u === colMe(p)) return "tu";
  return p.pf?.[u]?.n || t.by?.n || (u === colOwner(p) ? p.shared?.by : "") || "un amico";
}
// il mio profilo da mostrare agli altri (lo stesso di Eco): colori, iniziali e una fotina piccola
let colPh = ls.get("pf-ph", null);
function myPf() {
  const q = emProf(), L = q.look || {};
  return { n: (q.name || myName() || "").slice(0, 30), c1: HEXC(L.c1), c2: HEXC(L.c2), g: L.cType === "grad" ? 1 : 0, tx: String(L.text || "").replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2), tc: HEXC(L.tColor),
    ph: q.photo && colPh?.src === colPhKey(q.photo) ? colPh.ph : "" };
}
const colPhKey = ph => ph.length + ":" + ph.slice(-40);
function colThumb() {
  const ph = emProf().photo; if (!ph || !/^data:image\/|^https?:/.test(ph) || colPh?.src === colPhKey(ph)) return;
  const im = new Image(); im.crossOrigin = "anonymous";
  im.onload = () => { try {
    const c = document.createElement("canvas"); c.width = c.height = 64; const g = c.getContext("2d"), s = Math.min(im.width, im.height);
    g.drawImage(im, (im.width - s) / 2, (im.height - s) / 2, s, s, 0, 0, 64, 64);
    colPh = { src: colPhKey(ph), ph: c.toDataURL("image/jpeg", 0.7) }; ls.set("pf-ph", colPh);
    colPublishAll(); for (const p of EM.pls) if (colOn(p) && !p.shared) for (const x of p.shares || []) if (x.st === "ok") shPub(p, x);
  } catch (e) {} };
  im.src = ph;
}
addEventListener("focus", () => setTimeout(colThumb, 500));
// il pallino col profilo di chi l'ha aggiunta
function colAv(p, t) {
  const u = colUid(p, t), me = u === colMe(p), pf = (me ? myPf() : p.pf?.[u]) || {};
  const n = me ? "te" : pf.n || t.by?.n || (u === colOwner(p) ? p.shared?.by : "") || "un amico";
  const tip = `Aggiunta da ${n}`;
  if (pf.ph && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(pf.ph)) return `<span class="rav${me ? " me" : ""}" title="${esc(tip)}" style="background-image:url('${pf.ph}')"></span>`;
  const c1 = HEXC(pf.c1) || "#a55eea", c2 = HEXC(pf.c2) || "#ff5fa2", bg = pf.g ? `linear-gradient(135deg,${c1},${c2})` : c1;
  const tx = (String(pf.tx || "").replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2) || String(pf.n || t.by?.n || "?").trim().slice(0, 1)).toUpperCase();
  return `<span class="rav${me ? " me" : ""}" title="${esc(tip)}" style="background:${bg};color:${HEXC(pf.tc) || "#fff"}">${esc(tx)}</span>`;
}
// 📥 chi ha ricevuto: la lista che vedo = quella del proprietario + le aggiunte di tutti (meno quelle che uno ha tolto)
function colMerge(p) {
  const all = { ...(p.cb || {}) }; if (p.mine) all[colMe(p)] = { tr: p.mine };
  const base = p.base || p.tracks || [];
  const out = base.filter(t => { const u = t.by?.u, c = u && all[u]; return !(c && !c.tr.some(x => x.id === t.id)); });
  const ids = new Set(out.map(t => t.id));
  for (const [u, c] of Object.entries(all)) for (const t of c.tr || []) if (t?.id && !ids.has(t.id)) { ids.add(t.id); out.push({ ...slim(t), by: { u, n: (u === colMe(p) ? myName() : p.pf?.[u]?.n) || t.by?.n || "" } }); }
  // nome e copertina: vince la modifica più recente, di chiunque
  let nm = { v: p.oName || p.name, t: p.oNt || 0 }, cv = p.oCv || null;
  const metas = [...Object.values(p.cbm || {}), { nm: p.myNm, cv: p.myCv }];
  for (const m of metas) { if (m?.nm?.v && (m.nm.t || 0) > nm.t) nm = m.nm; if (m?.cv && (m.cv.t || 0) > (cv?.t || 0)) cv = m.cv; }
  p.name = String(nm.v || p.name).slice(0, 60); p.cv = cv?.i ? cv : cv ? { i: "", t: cv.t } : undefined;
  return out.slice(0, 1000);
}
async function colPub(p, only) {
  if (!p?.shared || !(p.mine || p.myNm || p.myCv)) return; shNet();
  const box = await shSeal(p.shared.key, { v: 1, u: colMe(p), pf: myPf(), tr: (p.mine || []).map(slim), ...(p.myNm ? { nm: p.myNm } : {}), ...(p.myCv ? { cv: p.myCv } : {}), ver: p.mineVer || Date.now() });
  for (const m of only ? [only] : SH.mq) m.publish(colTopic(p.shared.id, colMe(p)), box, true);
}
function colPublishAll(only) { for (const p of EM.pls) if (isLiveIn(p) && (p.mine || p.myNm || p.myCv)) colPub(p, only); }
function colAfter(p, msg) { p.mineVer = Date.now(); p.tracks = colMerge(p); ls.set("pls", EM.pls); colPub(p); setTimeout(() => colPub(p), 2500); paintLib(); if (EM.view === "list" && EM.list === p.id) openList(p.id); toast(msg); }
function colAddMine(p, t) {
  p.mine ||= []; if (p.mine.some(x => x.id === t.id)) { toast("È già in questa playlist"); return; }
  p.mine.push({ ...slim(t), by: { u: colMe(p), n: myName() } }); colAfter(p, `➕ Aggiunta a ${p.name} (la vedono tutti)`);
}
function colDelMine(p, t) { p.mine = (p.mine || []).filter(x => x.id !== t.id); colAfter(p, "Tolta dalla playlist"); }
// 📨 è arrivata la lista "aggiunte" di qualcuno
async function colGot(topic, box) {
  const [, , id, u] = topic.split("/"); if (!id || !u || !box?.length) return;
  let p = EM.pls.find(x => x.shared?.id === id), x = null;
  if (!p) for (const q of EM.pls) { x = (q.shares || []).find(y => y.id === id && y.st === "ok" && y.m === "live"); if (x) { p = q; break; } }
  if (!p) return;
  const key = p.shared ? p.shared.key : x.key, d = await shOpenBox(key, box);
  if (!d || String(d.u) !== u || !Array.isArray(d.tr)) return;
  const tr = d.tr.filter(t => t?.id).slice(0, 300), ver = +d.ver || 0;
  if (u === colMe(p)) {                                                // le mie aggiunte (es. dall'altro mio dispositivo)
    if (p.shared && ver > (p.mineVer || 0)) { p.mine = tr; p.mineVer = ver; if (d.nm?.v) p.myNm = d.nm; if (colCvOk(d.cv)) p.myCv = colCvOk(d.cv); p.tracks = colMerge(p); ls.set("pls", EM.pls); paintLib(); if (EM.view === "list" && EM.list === p.id) openList(p.id); }
    return;
  }
  p.cb ||= {}; if ((p.cb[u]?.ver || 0) >= ver) return;                // già vista (arriva da più "bacheche")
  p.cb[u] = { ver, tr };
  const nm = d.nm?.v ? { v: String(d.nm.v).slice(0, 60), t: +d.nm.t || 0 } : null, cv = colCvOk(d.cv);
  p.cbm ||= {}; p.cbm[u] = { nm, cv }; p.pf = { ...(p.pf || {}), [u]: { ...(d.pf || {}), n: String(d.pf?.n || "").slice(0, 30) } };
  const who = p.pf[u].n || "Un amico";
  if (p.shared) { const before = p.tracks.length; p.tracks = colMerge(p); ls.set("pls", EM.pls); if (p.tracks.length > before) toast(`➕ ${who} ha aggiunto canzoni a «${p.name}»`); }
  else {                                                               // sono il proprietario: unisco e ripubblico per tutti
    const ids = new Set(tr.map(t => t.id)), before = p.tracks.length;
    p.tracks = p.tracks.filter(t => !(t.by?.u === u && !ids.has(t.id)));
    const have = new Set(p.tracks.map(t => t.id));
    for (const t of tr) if (!have.has(t.id)) p.tracks.push({ ...slim(t), by: { u, n: who } });
    if (nm && nm.t > (p.nmT || 0)) { p.name = nm.v; p.nmT = nm.t; }                 // ha rinominato lui (più di recente)
    if (cv && cv.t > (p.cv?.t || 0)) p.cv = cv;                                    // ha cambiato la copertina
    plSave(); if (p.tracks.length > before) toast(`➕ ${who} ha aggiunto canzoni a «${p.name}»`);
  }
  paintLib(); if (EM.view === "list" && EM.list === p.id) openList(p.id);
}


/* =====================================================================
   👥 "Ascoltala anche tu" (da Eco): parte la canzone che sta ascoltando l'amico, dallo stesso punto
   ===================================================================== */
window.emPlayDz = async o => {
  if (!o) return;
  if (document.getElementById("intro")) { setTimeout(() => emPlayDz(o), 1500); return; }
  let t = null;
  try { if (o.dz) t = dzTrack(await dz("track/" + o.dz)); } catch (e) {}
  if (!t && o.title) { try { const j = await dz("search", { q: `${o.artist || ""} ${o.title}`.trim(), limit: 5 }); t = (j.data || []).map(dzTrack).filter(Boolean)[0] || null; } catch (e) {} }
  if (!t) { toast("😕 Non trovo la canzone del tuo amico"); return; }
  playTrack(t, [t], o.from || "Ascoltata con un amico", { startAt: Math.max(0, +o.at || 0) }); openNp();
  toast(`${o.msg || "🎧 Ascolti con il tuo amico"}: «${t.title}»`);
};
try { window.ecoPC?.onMusicPlay?.(o => emPlayDz(o)); } catch (e) {}
