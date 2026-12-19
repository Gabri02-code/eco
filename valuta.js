/* =====================================================================
   🎵 VALUTA LA CANZONE — gioco nelle chiamate di Eco
   Ognuno porta 3 canzoni dal SUO EcoMusic (le "Scelte per te" dell'algoritmo, quelle che ascolta di più,
   quelle che gli piacciono). A turno la canzone di uno parte per tutti (30 secondi), gli altri danno da 1 a 5 stelle.
   Alla fine: chi ha i gusti migliori e la canzone della serata.
   Chi avvia la partita (host) dà i tempi; ognuno suona l'anteprima sul suo dispositivo.
   ===================================================================== */
const VC_N = 3, VC_SONG_MS = 30000, VC_MIN_MS = 12000, VC_REVEAL_MS = 7000;
const VC = { on: false, gid: "", host: "", phase: "", players: new Map(), seq: [], i: -1, votes: [], panel: false, mine: [], prev: new Map(), audio: null };
const vcSend = (m, only) => sendLive({ t: "vc", gid: VC.gid, ...m }, only);
const vcActive = () => [...VC.players.values()].filter(p => !p.spect && fpHere(p.id));
const vcEnsure = id => { if (!VC.players.has(id)) VC.players.set(id, { id, ready: false, spect: false, songs: [] }); return VC.players.get(id); };
// una canzone arrivata da un altro: controllo tutto (numeri e testi corti, copertina solo da Deezer)
const vcOkSong = s => s && /^\d{1,15}$/.test(String(s.dz)) ? { dz: String(s.dz), t: String(s.t || "").slice(0, 90), a: String(s.a || "").slice(0, 80), cv: /^https:\/\/(e-)?cdns?-images\.dzcdn\.net\/[\w\-./]+$/.test(s.cv || "") ? s.cv : "", src: ["rec", "top", "like", "hot"].includes(s.src) ? s.src : "" } : null;
const VC_SRC = { rec: "✨ Scelta per te da EcoMusic", top: "🔥 La ascolti spesso", like: "❤ Ti piace", hot: "📈 Di tendenza" };

// ---------- Deezer (anteprime di 30 secondi) ----------
let vcDzN = 0;
function vcDz(path, params = {}) {
  return new Promise((ok, no) => {
    const cb = "__vcdz" + (++vcDzN) + "_" + Date.now().toString(36), s = document.createElement("script");
    const end = () => { delete window[cb]; s.remove(); clearTimeout(t); };
    const t = setTimeout(() => { end(); no(new Error("Deezer non risponde")); }, 10000);
    window[cb] = j => { end(); j?.error ? no(new Error(j.error.message || "errore")) : ok(j); };
    s.onerror = () => { end(); no(new Error("Deezer non raggiungibile")); };
    s.src = `https://api.deezer.com/${path}?${new URLSearchParams({ ...params, output: "jsonp", callback: cb })}`;
    document.head.appendChild(s);
  });
}
function vcPreview(dz) {
  if (!VC.prev.has(dz)) { const p = vcDz("track/" + dz).then(j => j.preview || "").catch(() => ""); VC.prev.set(dz, p); }
  return VC.prev.get(dz);
}
async function vcPlay(song, i) {
  vcStop();
  const url = await vcPreview(song.dz);
  if (!url || VC.i !== i || VC.phase !== "song") { if (!url) toast("😕 Non riesco a caricare questa canzone"); return; }
  const a = new Audio(url); a.volume = 0.85; VC.audio = a;
  // parto dal punto giusto se sono arrivato in ritardo (es. ho ricaricato la pagina)
  const late = Math.max(0, (Date.now() - (VC.songAt || Date.now())) / 1000);
  a.addEventListener("loadedmetadata", () => { if (late > 0.8 && late < 28) try { a.currentTime = late; } catch (e) {} }, { once: true });
  a.play().catch(() => { VC.blocked = true; vcPaint(); });
}
function vcStop() { try { VC.audio?.pause(); } catch (e) {} VC.audio = null; VC.blocked = false; }

// ---------- le MIE canzoni: dal mio EcoMusic ----------
async function vcTaste() {
  let j = null;
  try { const P = window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.EcoScreen; if (P?.getTaste) { const r = await P.getTaste(); if (r?.json) j = JSON.parse(r.json); } } catch (e) {}
  if (!j) try { j = JSON.parse(localStorage.getItem("em-taste") || "null"); } catch (e) {}
  return j && typeof j === "object" ? j : null;
}
async function vcPickMine() {
  VC.picking = true; vcPaint();
  const T = await vcTaste(), used = new Set(VC.mine.map(s => s.dz)), out = [];
  const pools = { rec: (T?.recs || []).map(s => ({ ...s, src: "rec" })), top: (T?.top || []).map(s => ({ ...s, src: "top" })), like: (T?.liked || []).map(s => ({ ...s, src: "like" })) };
  const take = k => { const L = pools[k].filter(s => s?.dz && !used.has(String(s.dz)) && !out.some(o => o.dz === String(s.dz))); if (!L.length) return false; const s = vcOkSong(L[Math.floor(Math.random() * Math.min(L.length, 12))]); if (s) out.push(s); return !!s; };
  // l'algoritmo prima, poi quelle che ascolti di più, poi quelle che ti piacciono (se una lista è vuota, uso le altre)
  for (const k of ["rec", "top", "like", "rec", "top", "like", "rec"]) { if (out.length >= VC_N) break; take(k); }
  VC.fromEM = !!(T && (pools.rec.length || pools.top.length || pools.like.length));
  if (out.length < VC_N) {                                      // niente EcoMusic (o poche canzoni): canzoni di tendenza
    try { const ch = ((await vcDz("chart/0/tracks", { limit: 50 })).data || []).filter(t => !out.some(o => o.dz === String(t.id)));
      while (out.length < VC_N && ch.length) { const t = ch.splice(Math.floor(Math.random() * ch.length), 1)[0]; const s = vcOkSong({ dz: t.id, t: t.title, a: t.artist?.name, cv: t.album?.cover_medium, src: "hot" }); if (s) out.push(s); } } catch (e) {}
  }
  VC.mine = out; VC.picking = false; out.forEach(s => vcPreview(s.dz)); vcPaint();
}

// ---------- partita ----------
function vcReset(gid, host) {
  clearTimeout(VC.hostT); clearTimeout(VC.dogT); clearTimeout(VC.goT); vcStop();
  Object.assign(VC, { on: true, gid, host, phase: "pick", players: new Map(), seq: [], i: -1, votes: [], mine: VC.mine || [], myVote: 0 });
  vcEnsure(S.myId);
  for (const p of S.peers.values()) if (p.inCall && p.name !== "…") vcEnsure(p.id);
  if (!VC.mine.length) vcPickMine();
}
function vcStart() {
  if (!S.inCall) return;
  if (VC.on && VC.phase !== "end") { vcShowPanel(); return; }
  gamePanelFor("vc");
  vcReset(Math.random().toString(36).slice(2, 10), S.myId);
  vcSend({ k: "open", host: S.myId });
  vcShowPanel();
}
function vcShowPanel() {
  if (!VC.panel && !CIN.fxBusy) setTimeout(cinFxIn, 0);
  gamePanelFor("vc");
  VC.panel = true; $("gamePanel").classList.add("open"); $("call").classList.add("game-on");
  vcPaint();
}
function vcHide() { VC.panel = false; $("gamePanel").classList.remove("open"); $("call").classList.remove("game-on"); }
function vcQuit() { clearTimeout(VC.hostT); clearTimeout(VC.dogT); clearTimeout(VC.goT); clearInterval(VC.tick); vcStop(); VC.on = false; vcHide(); }
// chi entra in chiamata durante la scelta viene invitato
setInterval(() => {
  if (!VC.on || VC.host !== S.myId || VC.phase !== "pick") return;
  for (const p of S.peers.values()) if (p.inCall && p.name !== "…" && !VC.players.has(p.id)) { vcEnsure(p.id); vcSend({ k: "open", host: S.myId }, p.id); }
  vcMaybeGo();
}, 3000);

window.onVC = function (info, m) {
  if (!S.inCall || typeof m.gid !== "string") return;
  if (m.k === "open") {
    if (VC.on && VC.gid === m.gid) return;
    gamePanelFor("vc");
    vcReset(m.gid, String(m.host || info.id)); vcEnsure(info.id);
    vcSend({ k: "hi" });
    toast(`🎵 ${info.name} ha avviato Valuta la canzone!`);
    vcShowPanel(); return;
  }
  if (!VC.on || m.gid !== VC.gid) return;
  const p = vcEnsure(info.id);
  if (m.k === "hi") {
    const me = VC.players.get(S.myId);
    if (me) vcSend({ k: "ready", on: !!me.ready, sp: me.spect ? 1 : 0, songs: me.ready ? me.songs : [] }, info.id);
    if (VC.phase !== "pick" && VC.host === S.myId) { vcSend({ k: "go", seq: VC.seq, songs: vcAllSongs() }, info.id); if (VC.i >= 0) vcSend({ k: VC.phase === "reveal" ? "reveal" : "song", i: VC.i, el: Date.now() - (VC.songAt || Date.now()) }, info.id); }
  } else if (m.k === "ready") {
    p.ready = !!m.on; p.spect = !!m.sp; p.songs = m.on && Array.isArray(m.songs) ? m.songs.slice(0, VC_N).map(vcOkSong).filter(Boolean) : [];
    p.songs.forEach(s => vcPreview(s.dz));
    vcPaint(); vcMaybeGo();
  } else if (m.k === "go") {
    if (m.songs && typeof m.songs === "object") for (const [id, L] of Object.entries(m.songs)) if (Array.isArray(L)) vcEnsure(id).songs = L.slice(0, VC_N).map(vcOkSong).filter(Boolean);
    if (Array.isArray(m.seq)) vcGo(m.seq.filter(x => Array.isArray(x) && typeof x[0] === "string" && Number.isInteger(x[1])).slice(0, 60));
  } else if (m.k === "song") { vcSong(+m.i || 0, +m.el || 0);
  } else if (m.k === "vote") { vcGotVote(info.id, +m.i, +m.st);
  } else if (m.k === "reveal") { vcReveal(+m.i || 0);
  } else if (m.k === "end") { if (VC.phase !== "end") vcEnd(); }
};
function vcAllSongs() { const o = {}; for (const [id, p] of VC.players) if (p.songs?.length) o[id] = p.songs; return o; }
function vcReady(on) {
  const me = vcEnsure(S.myId);
  if (on && !VC.mine.length) { toast("Aspetta: sto preparando le tue canzoni"); return; }
  me.spect = false; me.ready = on; me.songs = on ? VC.mine.slice(0, VC_N) : [];
  vcSend({ k: "ready", on, songs: me.songs });
  vcPaint(); vcMaybeGo();
}
function vcSpectate() { const me = vcEnsure(S.myId); me.spect = true; me.ready = false; me.songs = []; vcSend({ k: "ready", on: false, sp: 1 }); vcPaint(); vcMaybeGo(); }
function vcMaybeGo() {
  if (!VC.on || VC.host !== S.myId || VC.phase !== "pick") return;
  const act = vcActive();
  clearTimeout(VC.goT);
  if (act.length < 2 || !act.every(p => p.ready && p.songs.length)) return;       // servono almeno 2 giocatori (uno porta, l'altro vota)
  VC.goT = setTimeout(() => {
    const a2 = vcActive(); if (VC.phase !== "pick" || a2.length < 2 || !a2.every(p => p.ready && p.songs.length)) return;
    const order = a2.map(p => p.id); for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    const seq = []; for (let r = 0; r < VC_N; r++) for (const id of order) if (VC.players.get(id).songs[r]) seq.push([id, r]);
    vcSend({ k: "go", seq, songs: vcAllSongs() }); vcGo(seq);
  }, 1200);
}
function vcGo(seq) {
  if (!seq.length) return;
  VC.seq = seq; VC.phase = "intro"; VC.i = -1; VC.votes = [];
  seq.slice(0, 3).forEach(([id, r]) => { const s = VC.players.get(id)?.songs[r]; if (s) vcPreview(s.dz); });
  if (!VC.panel) vcShowPanel(); else vcPaint();
  if (VC.host === S.myId) { clearTimeout(VC.hostT); VC.hostT = setTimeout(() => vcHostSong(0), 4000); }
  else vcDog(20000, () => vcSong(0, 0));
}
function vcDog(ms, fn) { clearTimeout(VC.dogT); if (VC.host !== S.myId) VC.dogT = setTimeout(() => { if (VC.on && VC.phase !== "end") fn(); }, ms); }
const vcSongAt = i => { const x = VC.seq[i]; return x ? { owner: x[0], song: VC.players.get(x[0])?.songs[x[1]] } : null; };
// chi deve votare questa canzone: tutti quelli in partita tranne chi l'ha portata
const vcVoters = i => { const o = vcSongAt(i)?.owner; return VC.seq.map(x => x[0]).filter((id, k, a) => a.indexOf(id) === k && id !== o && fpHere(id)); };
function vcHostSong(i) {
  if (!VC.on || VC.phase === "end") return;
  if (i >= VC.seq.length) { vcSend({ k: "end" }); vcEnd(); return; }
  vcSend({ k: "song", i }); vcSong(i, 0);
  clearTimeout(VC.hostT); VC.hostT = setTimeout(() => vcHostReveal(i), VC_SONG_MS + 1500);
}
function vcHostReveal(i) {
  if (!VC.on || VC.i !== i || VC.phase !== "song") return;
  vcSend({ k: "reveal", i }); vcReveal(i);
  clearTimeout(VC.hostT); VC.hostT = setTimeout(() => vcHostSong(i + 1), VC_REVEAL_MS);
}
// se hanno votato tutti (e la canzone è andata almeno 12 secondi) si scoprono subito le stelle
function vcHostCheck() {
  if (VC.host !== S.myId || VC.phase !== "song") return;
  const v = VC.votes[VC.i] || new Map(), need = vcVoters(VC.i);
  if (need.length && need.every(id => v.has(id))) {
    const wait = Math.max(0, VC_MIN_MS - (Date.now() - VC.songAt));
    clearTimeout(VC.hostT); VC.hostT = setTimeout(() => vcHostReveal(VC.i), wait + 600);
  }
}
function vcSong(i, el) {
  const x = vcSongAt(i); if (!x?.song) return;
  VC.phase = "song"; VC.i = i; VC.songAt = Date.now() - Math.max(0, Math.min(VC_SONG_MS, el || 0)); VC.myVote = 0;
  VC.votes[i] ||= new Map();
  const nx = vcSongAt(i + 1); if (nx?.song) vcPreview(nx.song.dz);
  vcPlay(x.song, i);
  clearInterval(VC.tick); VC.tick = setInterval(vcBar, 250);
  vcDog(VC_SONG_MS + 25000, () => vcReveal(i));
  vcPaint();
}
function vcVote(st) {
  if (VC.phase !== "song" || vcSongAt(VC.i)?.owner === S.myId) return;
  st = Math.max(1, Math.min(5, Math.round(st))); VC.myVote = st;
  vcSend({ k: "vote", i: VC.i, st }); vcGotVote(S.myId, VC.i, st);
  document.querySelectorAll("#vcStars button").forEach(b => b.classList.toggle("on", +b.dataset.n <= st));
  const l = document.querySelector(".vc-mylbl"); if (l) l.textContent = `Hai dato ${st} ${st === 1 ? "stella" : "stelle"} · puoi cambiare idea`;
}
function vcGotVote(by, i, st) {
  if (!VC.on || !Number.isInteger(i) || i < 0 || i >= VC.seq.length || !(st >= 1 && st <= 5)) return;
  if (vcSongAt(i)?.owner === by) return;                                // la tua canzone non la voti
  if (VC.phase === "reveal" && i === VC.i) return;                       // troppo tardi
  (VC.votes[i] ||= new Map()).set(by, Math.round(st));
  if (VC.panel && i === VC.i) vcPaintChips();
  vcHostCheck();
}
function vcReveal(i) {
  if (!VC.on || VC.phase === "end") return;
  if (VC.i !== i) { VC.i = i; VC.votes[i] ||= new Map(); }
  VC.phase = "reveal"; clearInterval(VC.tick);
  // la musica sfuma
  const a = VC.audio; if (a) { let v = a.volume; const f = setInterval(() => { v -= 0.08; if (v <= 0 || VC.audio !== a) { clearInterval(f); try { a.pause(); } catch (e) {} } else a.volume = v; }, 90); }
  vcDog(VC_REVEAL_MS + 20000, () => vcSong(i + 1 < VC.seq.length ? i + 1 : (vcEnd(), i), 0));
  vcPaint();
}
function vcEnd() { clearTimeout(VC.hostT); clearTimeout(VC.dogT); clearInterval(VC.tick); vcStop(); VC.phase = "end"; vcPaint(); }
const vcAvg = m => { const v = [...(m?.values() || [])]; return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
const vcFmt = n => n ? n.toFixed(1).replace(".", ",") : "–";
const vcStars = n => "★".repeat(Math.round(n)) + "☆".repeat(5 - Math.round(n));
const vcSay = n => n >= 4.5 ? "🔥 Una bomba!" : n >= 3.8 ? "👏 Piace a tutti" : n >= 3 ? "🙂 Niente male" : n >= 2 ? "😐 Così così" : n > 0 ? "😬 Bocciata" : "🤷 Nessuno ha votato";

// ---------- grafica ----------
function vcChips() {
  const ids = VC.phase === "pick" ? [...VC.players.keys()].filter(fpHere) : VC.seq.map(x => x[0]).filter((id, k, a) => a.indexOf(id) === k);
  const v = VC.votes[VC.i], owner = vcSongAt(VC.i)?.owner;
  return ids.map(id => {
    const p = VC.players.get(id) || {};
    let cls = "", tail;
    if (VC.phase === "pick") { cls = p.spect ? " sp" : p.ready ? " ok" : ""; tail = p.spect ? " · guarda" : p.ready ? " ✓" : " · sceglie…"; }
    else if (VC.phase === "song" || VC.phase === "reveal") {
      if (id === owner) { cls = " own"; tail = " · 🎧 sua"; }
      else if (v?.has(id)) { cls = " ok"; tail = VC.phase === "reveal" ? ` <b class="vc-st">${"★".repeat(v.get(id))}</b>` : " ✓ ha votato"; }
      else tail = VC.phase === "reveal" ? " · non ha votato" : " · vota…";
    } else tail = "";
    return `<span class="fp-chip${cls}">${fpAv(id)}${esc(fpName(id))}${tail}</span>`;
  }).join("");
}
function vcPaintChips() { const b = document.getElementById("vcChips"); if (b) b.innerHTML = vcChips(); }
function vcBar() { const b = document.getElementById("vcBar"); if (!b || VC.phase !== "song") return; b.style.width = Math.min(100, (Date.now() - VC.songAt) / VC_SONG_MS * 100) + "%"; }
const vcCover = s => s?.cv ? `<img src="${esc(s.cv)}" alt="">` : `<span>🎵</span>`;
function vcPaint() {
  const g = $("gamePanel"); if (!VC.panel) return;
  const X = `<button class="fp-x" id="vcX" title="Chiudi">✕</button>`;
  if (VC.phase === "pick") {
    const me = VC.players.get(S.myId) || {}, act = vcActive(), ready = act.filter(p => p.ready).length;
    g.innerHTML = X + `<div class="fp-card vc-card">
      <div class="fp-title">🎵 Valuta la canzone</div>
      <div class="fp-rules">Ognuno porta <b>${VC_N} canzoni dal suo EcoMusic</b>. A turno la canzone di uno parte per tutti e gli altri danno <b>da 1 a 5 stelle</b>. Alla fine scopriamo chi ha i gusti migliori! 🏆</div>
      <div class="vc-h">Le tue canzoni${VC.fromEM ? " · dal tuo EcoMusic" : ""}</div>
      <div class="vc-mine">${VC.picking && !VC.mine.length ? `<div class="fp-rules"><span class="spin"></span> Preparo le tue canzoni…</div>` : VC.mine.map(s => `<div class="vc-row"><div class="vc-cv">${vcCover(s)}</div><div class="vc-tx"><b>${esc(s.t)}</b><span>${esc(s.a)}</span><small>${VC_SRC[s.src] || ""}</small></div></div>`).join("")}</div>
      ${!VC.fromEM && !VC.picking ? `<div class="vc-tip">💡 Non trovo il tuo EcoMusic${IS_MOBILE ? "" : " su questo dispositivo"}: ti do canzoni di tendenza. Ascolta un po' di musica su EcoMusic e la prossima volta porti le tue!</div>` : ""}
      ${me.ready ? `<button class="fp-btn alt" id="vcUnready">Cambia canzoni</button>` : `<div class="fp-btns"><button class="fp-btn alt" id="vcShuffle" ${VC.picking ? "disabled" : ""}>🔀 Altre canzoni</button><button class="fp-btn" id="vcReady" ${VC.mine.length ? "" : "disabled"}>✅ Sono pronto</button></div>`}
      ${me.spect ? "" : `<button class="fp-link" id="vcSpect">Non gioco, ascolto e voto e basta</button>`}
      <div class="fp-players" id="vcChips">${vcChips()}</div>
      <div class="fp-rules">${ready} di ${act.length} pronti · ${act.length < 2 ? "servono almeno 2 giocatori" : "si parte da soli quando tutti sono pronti"}</div>
    </div>`;
    $("vcShuffle") && ($("vcShuffle").onclick = () => vcPickMine());
    $("vcReady") && ($("vcReady").onclick = () => vcReady(true));
    $("vcUnready") && ($("vcUnready").onclick = () => vcReady(false));
    $("vcSpect") && ($("vcSpect").onclick = () => vcSpectate());
  } else if (VC.phase === "intro") {
    const ids = VC.seq.map(x => x[0]).filter((id, k, a) => a.indexOf(id) === k);
    g.innerHTML = X + `<div class="fp-card vc-card"><div class="fp-title">Si parte! 🎵</div>
      <div class="fp-rules">${VC.seq.length} canzoni · ordine: ${ids.map((id, i) => `<b>${i + 1}. ${esc(fpName(id))}</b>`).join(" · ")}</div>
      <div class="fp-rules">Alza il volume 🔊 e preparati a votare!</div></div>`;
  } else if (VC.phase === "song" || VC.phase === "reveal") {
    const x = vcSongAt(VC.i), s = x?.song || {}, mine = x?.owner === S.myId, rev = VC.phase === "reveal";
    const v = VC.votes[VC.i] || new Map(), avg = vcAvg(v);
    let action;
    if (rev) action = `<div class="vc-res"><div class="vc-avg">⭐ ${vcFmt(avg)}</div><div class="vc-avgst">${avg ? vcStars(avg) : ""}</div><div class="vc-say">${vcSay(avg)}</div></div>`;
    else if (mine) action = `<div class="cv-turn"><b>È la tua canzone!</b> Guarda cosa votano gli altri 👀</div>`;
    else action = `<div class="vc-ask">Quante stelle le dai?</div><div class="vc-stars" id="vcStars">${[1, 2, 3, 4, 5].map(n => `<button data-n="${n}" class="${n <= VC.myVote ? "on" : ""}" title="${n} ${n === 1 ? "stella" : "stelle"}">★</button>`).join("")}</div><div class="vc-mylbl">${VC.myVote ? `Hai dato ${VC.myVote} ${VC.myVote === 1 ? "stella" : "stelle"} · puoi cambiare idea` : "&nbsp;"}</div>`;
    g.innerHTML = X + `<div class="fp-show vc-show${rev ? " rev" : ""}">
      <div class="vc-who">🎧 La canzone di <b>${esc(fpName(x?.owner || "").toUpperCase())}</b> · ${VC.i + 1} di ${VC.seq.length}</div>
      <div class="vc-big"><div class="vc-bigcv${rev ? "" : " spin2"}">${vcCover(s)}</div></div>
      <div class="vc-title">${esc(s.t || "")}</div><div class="vc-art">${esc(s.a || "")}${s.src ? ` · <small>${VC_SRC[s.src] || ""}</small>` : ""}</div>
      ${rev ? "" : `<div class="vc-prog"><i id="vcBar"></i></div>`}
      ${VC.blocked ? `<button class="fp-btn" id="vcUnblock">🔊 Tocca per sentire la canzone</button>` : ""}
      ${action}
      <div class="fp-players" id="vcChips">${vcChips()}</div>
    </div>`;
    vcBar();
    g.querySelectorAll("#vcStars button").forEach(b => { b.onclick = () => vcVote(+b.dataset.n); b.onmouseenter = () => g.querySelectorAll("#vcStars button").forEach(o => o.classList.toggle("hov", +o.dataset.n <= +b.dataset.n)); });
    $("vcStars") && ($("vcStars").onmouseleave = () => g.querySelectorAll("#vcStars button").forEach(o => o.classList.remove("hov")));
    $("vcUnblock") && ($("vcUnblock").onclick = () => { VC.blocked = false; const x2 = vcSongAt(VC.i); if (x2?.song) vcPlay(x2.song, VC.i); vcPaint(); });
  } else if (VC.phase === "end") {
    // classifica: la media delle stelle che hanno preso le TUE canzoni
    const ids = VC.seq.map(x => x[0]).filter((id, k, a) => a.indexOf(id) === k);
    const score = id => { const all = []; VC.seq.forEach((x, i) => { if (x[0] === id) all.push(...(VC.votes[i]?.values() || [])); }); return all.length ? all.reduce((a, b) => a + b, 0) / all.length : 0; };
    const rows = ids.map(id => ({ id, n: score(id) })).sort((a, b) => b.n - a.n), top = rows[0]?.n || 0;
    let best = null; VC.seq.forEach((x, i) => { const a = vcAvg(VC.votes[i]); if (a && (!best || a > best.a)) best = { a, owner: x[0], s: VC.players.get(x[0])?.songs[x[1]] }; });
    g.innerHTML = X + `<div class="fp-card vc-card">
      <div class="fp-title">Risultati 🎵</div>
      ${best?.s ? `<div class="vc-best"><div class="vc-cv">${vcCover(best.s)}</div><div class="vc-tx"><small>🏅 Canzone della serata · di ${esc(fpName(best.owner))}</small><b>${esc(best.s.t)}</b><span>${esc(best.s.a)} · ⭐ ${vcFmt(best.a)}</span></div></div>` : ""}
      <div class="fp-res">${rows.map(({ id, n }) => { const win = n === top && n > 0;
        return `<div class="fp-row${win ? " win" : ""}">${fpAv(id)}<div class="nm">${esc(fpName(id))}${id === S.myId ? " (tu)" : ""}<small>${win ? "🏆 I gusti migliori!" : n ? vcStars(n) : "nessun voto"}</small></div><div class="n">⭐ ${vcFmt(n)}</div></div>`; }).join("")}</div>
      <div class="fp-btns"><button class="fp-btn alt" id="vcClose">Chiudi</button><button class="fp-btn" id="vcAgain">🔁 Nuova partita</button></div>
    </div>`;
    $("vcClose").onclick = () => vcQuit();
    $("vcAgain").onclick = () => { VC.mine = []; vcStart(); };
  }
  $("vcX").onclick = () => {
    if (VC.phase === "pick" && !VC.players.get(S.myId)?.spect) vcSpectate();
    if (VC.phase === "end") cinFx(vcQuit); else { cinFx(vcHide); toast("🎵 La partita continua: la riapri da Giochi"); }
  };
}
$("gsVC").onclick = () => { closeMore(); cinFx(vcStart); };
