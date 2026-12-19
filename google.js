"use strict";
/* =====================================================================
   ☁️ ACCEDI CON GOOGLE (solo nella versione SITO di Eco)
   • Il tuo account Eco (Eco ID, profilo, amici, impostazioni, playlist di EcoMusic) viene salvato in una
     cartellina NASCOSTA del TUO Google Drive ("appDataFolder"): la vede solo Eco, non sta tra i tuoi file,
     e nessun server di Eco tiene niente. Su un altro dispositivo: «Accedi con Google» e ritrovi tutto.
   • Serve il "Client ID" di Google (gratis): mettilo qui sotto. Finché è vuoto, il bottone non compare.
   • Nell'app per PC e nell'app per telefono non c'è: Google non permette l'accesso dentro le app fatte così
     (lì si collegano i dispositivi col codice, come adesso).
   ===================================================================== */
const ECO_GOOGLE_CLIENT_ID = "387028182364-hdsadlkfhn01qe6viacm6v5vjjo6f8fm.apps.googleusercontent.com";   // Google Cloud → progetto «Eco App» (non è un segreto)

const GG = {
  file: "eco-account.json",
  scope: "openid email profile https://www.googleapis.com/auth/drive.appdata",
  ready: false, tok: null, tokUntil: 0, tc: null, me: null, fileId: null, lastSig: "", lastAt: 0, busy: false,
};
// solo sul sito vero (https), non nell'app per PC (Electron) né in quella per telefono
const ggWeb = () => location.protocol === "https:" && !window.ecoPC && !window.Capacitor?.isNativePlatform?.();
const ggOn = () => !!ECO_GOOGLE_CLIENT_ID && ggWeb();

// cosa fa parte del "tuo account": tutto quello che Eco ed EcoMusic salvano, tranne le cose di QUESTO dispositivo
const GG_SKIP = /^(eco-dev|em-dev|eco-mic|eco-cam|eco-spk|eco-just-updated|eco-numcache|eco-batt|eco-cookie-.*|eco-google|em-sync|em-sySt|em-syTs|em-clip-seen)$/;
function ggSnapshot() {
  const data = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!/^(eco-|em-)/.test(k) || GG_SKIP.test(k)) continue;
    data[k] = localStorage.getItem(k);
  }
  return { v: 1, app: "eco", at: Date.now(), from: (window.ecoPC ? "PC" : /Android|iPhone|iPad/i.test(navigator.userAgent) ? "telefono" : "sito"), data };
}
const ggSig = snap => JSON.stringify(Object.entries(snap.data).sort());
const ggHasLocal = () => !!localStorage.getItem("eco-name");   // (l'Eco ID si crea da solo all'avvio: conta il nome)
const ggJwt = t => { try { return JSON.parse(decodeURIComponent(escape(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))))); } catch (e) { return null; } };

// ---------- Google Drive (cartella nascosta dell'app) ----------
async function ggApi(url, opt = {}) {
  const r = await fetch(url, { ...opt, headers: { Authorization: "Bearer " + GG.tok, ...(opt.headers || {}) } });
  if (r.status === 401) { GG.tok = null; GG.tokUntil = 0; throw new Error("accesso scaduto"); }
  if (!r.ok) throw new Error("Google Drive: errore " + r.status);
  return r;
}
async function ggFind() {
  const q = encodeURIComponent(`name='${GG.file}'`);
  const j = await (await ggApi(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime)&orderBy=modifiedTime desc`)).json();
  return j.files?.[0] || null;
}
async function ggDownload(id) { return (await ggApi(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`)).json(); }
async function ggUpload(snap) {
  const body = JSON.stringify(snap);
  if (GG.fileId) {
    await ggApi(`https://www.googleapis.com/upload/drive/v3/files/${GG.fileId}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body });
  } else {
    const b = "eco" + Math.random().toString(36).slice(2);
    const multi = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: GG.file, parents: ["appDataFolder"] })}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${b}--`;
    const j = await (await ggApi("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", { method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + b }, body: multi })).json();
    GG.fileId = j.id;
  }
  GG.lastSig = ggSig(snap); GG.lastAt = Date.now(); localStorage.setItem("eco-google", JSON.stringify({ ...GG.me, savedAt: GG.lastAt })); ggPaint();
}

// ---------- accesso ----------
function ggLoadLib() {
  return new Promise((ok, no) => {
    if (window.google?.accounts?.oauth2) return ok();
    const s = document.createElement("script"); s.src = "https://accounts.google.com/gsi/client"; s.async = true;
    s.onload = () => ok(); s.onerror = () => no(new Error("Google non raggiungibile")); document.head.appendChild(s);
  });
}
// il permesso per la cartellina nascosta di Drive (la prima volta Google chiede «Consenti»)
function ggTokenErr(e) { const t = e?.type || e?.error || e; return t === "popup_failed_to_open" ? "Il browser ha bloccato la finestra di Google: permetti i popup per questo sito e riprova" : t === "popup_closed" ? "Hai chiuso la finestra di Google" : t === "access_denied" ? "Accesso non consentito" : String(t || "permesso negato"); }
function ggToken(interactive, prompt) {                                   // ⚠️ da chiamare SUBITO dentro un clic (niente await prima), sennò Chrome blocca la finestra
  return new Promise((ok, no) => {
    if (GG.tok && Date.now() < GG.tokUntil - 60000 && !prompt) return ok(GG.tok);
    GG.tc ||= google.accounts.oauth2.initTokenClient({ client_id: ECO_GOOGLE_CLIENT_ID, scope: GG.scope, callback: () => {} });
    GG.tc.callback = r => { if (r?.access_token) { GG.tok = r.access_token; GG.tokUntil = Date.now() + (+r.expires_in || 3600) * 1000; ok(GG.tok); } else no(new Error(ggTokenErr(r))); };
    GG.tc.error_callback = e => no(new Error(ggTokenErr(e)));
    GG.tc.requestAccessToken({ prompt: prompt ?? (interactive ? "" : "none"), login_hint: GG.me?.email || "" });
  });
}
function ggSignInClick() {                                               // ← il clic sul bottone «Continua con Google»
  if (!GG.ready || GG.busy) return toast("Un attimo, sto preparando Google…");
  let t; try { t = ggToken(true, "select_account"); } catch (e) { return toast("😕 " + e.message); }   // la finestra si apre qui, dentro il clic
  GG.busy = true;
  t.then(() => ggSignedIn()).catch(e => toast("😕 " + e.message)).finally(() => { GG.busy = false; });
}
async function ggSignedIn() {
  document.querySelector(".acct-box")?.parentElement.remove();
  let p; try { p = await (await fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: "Bearer " + GG.tok } })).json(); } catch (e) {}
  if (!p?.sub) return toast("😕 Accesso con Google non riuscito");
  GG.me = { sub: p.sub, email: p.email || "", name: p.given_name || p.name || "", pic: p.picture || "" };
  localStorage.setItem("eco-google", JSON.stringify(GG.me));
  try {
    const f = await ggFind(); GG.fileId = f?.id || null;
    if (f) {
      const snap = await ggDownload(f.id);
      if (snap?.data && Object.keys(snap.data).length) return ggOfferRestore(snap);
    }
    // non c'era niente su Google: è un account nuovo → uso nome e foto di Google, poi lo salvo
    await ggPrefill();
    await ggUpload(ggSnapshot());
    toast("☁️ Il tuo account Eco ora è salvato su Google");
  } catch (e) { toast("😕 " + e.message); }
  ggPaint();
}
async function ggPrefill() {
  if (!localStorage.getItem("eco-name") && GG.me?.name) {
    const n = GG.me.name.slice(0, 16); localStorage.setItem("eco-name", n);
    if ($("nameInput") && !$("nameInput").value) $("nameInput").value = n;
  }
  if (!localStorage.getItem("eco-photo") && GG.me?.pic) {
    try {                                                                   // la foto di Google, piccola, come foto profilo
      const b = await (await fetch(GG.me.pic.replace(/=s\d+-c$/, "=s256-c"))).blob();
      const d = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); });
      if (/^data:image\//.test(d) && d.length < 300000) localStorage.setItem("eco-photo", d);
    } catch (e) {}
  }
}
// su Google c'è già un account: lo rimetto qui (se qui ce n'è un altro, chiedo prima)
function ggOfferRestore(snap) {
  const name = snap.data["eco-name"] || "il tuo account";
  const go = () => {
    for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (/^(eco-|em-)/.test(k) && !GG_SKIP.test(k)) localStorage.removeItem(k); }
    for (const [k, v] of Object.entries(snap.data)) if (/^(eco-|em-)/.test(k) && !GG_SKIP.test(k) && typeof v === "string") localStorage.setItem(k, v);
    localStorage.setItem("eco-google", JSON.stringify({ ...GG.me, savedAt: snap.at }));
    toast(`☁️ Bentornato ${name}! Ricarico Eco…`); setTimeout(() => location.reload(), 900);
  };
  const localName = localStorage.getItem("eco-name");
  if (!ggHasLocal() || localName === snap.data["eco-name"] && localStorage.getItem("eco-fid") === snap.data["eco-fid"]) return go();
  ggAsk(`Su Google c'è l'account «${name}»`, `Qui su questo dispositivo c'è già «${localName || "un altro account"}». Vuoi sostituirlo con quello salvato su Google? Quello di qui sparisce.`,
    "Usa quello di Google", go, "Tieni quello di qui (Google non lo tocco)", () => {
      // resto scollegato da Google: così non sovrascrivo per sbaglio l'account salvato lì
      GG.tok = null; GG.tokUntil = 0; GG.me = null; GG.fileId = null; localStorage.removeItem("eco-google"); ggPaint();
      toast(`Ok: resti con «${localName}». Quello su Google non l'ho toccato`);
    });
}
function ggAsk(title, text, yes, onYes, no, onNo) {
  const w = document.createElement("div"); w.className = "gg-ask";
  w.innerHTML = `<div class="gg-box"><b>${esc(title)}</b><p>${esc(text)}</p><button class="btn" data-a="y">${esc(yes)}</button><button class="gg-no" data-a="n">${esc(no)}</button></div>`;
  document.body.appendChild(w);
  w.onclick = e => { const a = e.target.closest("[data-a]")?.dataset.a; if (!a && e.target !== w) return; w.remove(); if (a === "y") onYes(); else if (a === "n") onNo(); };
}
function ggSignOut() {
  try { if (GG.tok) google.accounts.oauth2.revoke(GG.tok, () => {}); } catch (e) {}
  GG.tok = null; GG.tokUntil = 0; GG.me = null; GG.fileId = null; localStorage.removeItem("eco-google"); ggPaint();
  toast("Sei uscito da Google: il tuo account resta su questo dispositivo");
}
// salvo da solo quando qualcosa cambia (ogni 2 minuti al massimo), finché il permesso di Google è valido
async function ggAutoSave(force) {
  if (!ggOn() || !GG.me || GG.busy) return;
  const snap = ggSnapshot(), sig = ggSig(snap); if (!force && sig === GG.lastSig) return;
  if (!force && (!GG.tok || Date.now() > GG.tokUntil - 60000)) { ggPaint(true); return; }    // serve di nuovo il permesso: lo chiede il bottone
  GG.busy = true;
  try { if (force) await ggToken(true, ""); if (!GG.fileId) { const f = await ggFind(); GG.fileId = f?.id || null; } await ggUpload(snap); if (force) toast("☁️ Salvato su Google"); }
  catch (e) { if (force) toast("😕 " + e.message); }
  finally { GG.busy = false; }
}
setInterval(() => ggAutoSave(false), 120000);

// ---------- quello che vedi ----------
function ggPaint(needTok) {
  window.ggLockPaint?.();
  const box = $("ggSet"); if (!box) return;
  box.style.display = ggOn() ? "" : "none"; if (!ggOn()) return;
  const t = GG.lastAt || JSON.parse(localStorage.getItem("eco-google") || "{}").savedAt || 0;
  $("ggState").innerHTML = GG.me
    ? `Collegato a <b>${esc(GG.me.email || GG.me.name)}</b>${t ? ` · ultimo salvataggio ${new Date(t).toLocaleString("it-IT", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}${needTok ? "<br>⚠️ Premi «Salva adesso» per continuare a salvare" : ""}`
    : "Salva il tuo account Eco nel tuo Google Drive (in una cartella nascosta, la vede solo Eco): su un altro dispositivo accedi con Google e ritrovi tutto.";
  $("ggSave").style.display = GG.me ? "" : "none"; $("ggOut").style.display = GG.me ? "" : "none";
  $("ggSetBtn").style.display = GG.me ? "none" : "";
}
const GG_LOGO = '<svg viewBox="0 0 48 48" width="20" height="20"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.6 5.9c4.4-4.1 7-10.1 7-17.6z"/><path fill="#FBBC05" d="M10.5 28.7a14.5 14.5 0 0 1 0-9.4l-7.9-6.1a24 24 0 0 0 0 21.6l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.6-5.9c-2.1 1.4-4.9 2.3-8.3 2.3-6.3 0-11.6-4.1-13.5-9.8l-7.9 6.1C6.5 42.6 14.6 48 24 48z"/></svg>';
function ggMkBtn(el, label) {
  if (!el) return; el.innerHTML = ""; const b = document.createElement("button"); b.type = "button"; b.className = "gg-btn";
  b.innerHTML = GG_LOGO + `<span>${esc(label || "Continua con Google")}</span>`; b.onclick = ggSignInClick; el.appendChild(b);
}
async function ggInit() {
  ggPaint(); if (!ggOn()) return;
  try { GG.me = JSON.parse(localStorage.getItem("eco-google") || "null"); } catch (e) {}
  try {
    await ggLoadLib();
    GG.tc = google.accounts.oauth2.initTokenClient({ client_id: ECO_GOOGLE_CLIENT_ID, scope: GG.scope, callback: () => {} });
    GG.ready = true;
    ggMkBtn($("ggSetBtn"), "Accedi con Google");
  } catch (e) {}
  ggPaint();
}
$("ggSave") && ($("ggSave").onclick = () => ggAutoSave(true));
$("ggOut") && ($("ggOut").onclick = ggSignOut);
ggInit();

/* =====================================================================
   👤 Il tondo del profilo in alto a destra nella schermata d'ingresso:
   «Come vuoi registrarti o accedere?»  (Google · nuovo profilo · codice da un altro dispositivo)
   ===================================================================== */
function acctPaintBtn() {
  const b = $("acctBtn"); if (!b) return;
  let ph = ""; try { ph = localStorage.getItem("eco-photo") || ""; } catch (e) {}
  const pic = (() => { try { return JSON.parse(localStorage.getItem("eco-google") || "{}").pic || ""; } catch (e) { return ""; } })();
  const img = /^data:image\//.test(ph) ? ph : /^https:\/\//.test(pic) ? pic : "";
  b.style.backgroundImage = img ? `url("${img.replace(/"/g, "")}")` : ""; b.classList.toggle("ph", !!img);
}
function acctSheet() {
  if (document.querySelector(".acct-box")) return;
  const w = document.createElement("div"); w.className = "gg-ask";
  const gNote = !ggWeb() ? "Disponibile solo sul sito di Eco" : !ECO_GOOGLE_CLIENT_ID ? "Arriva presto sul sito" : "";
  w.innerHTML = `<div class="gg-box acct-box"><button class="acct-x" data-a="x" aria-label="Chiudi">✕</button>
    <b>Come vuoi registrarti o accedere?</b><p>Scegli quello che preferisci: puoi cambiare idea quando vuoi.</p>
    <div id="acG"></div>
    ${gNote ? `<button class="acct-row off" data-a="gno"><span>🔵</span><div><b>Continua con Google</b><small>${gNote}</small></div></button>` : ""}
    <button class="acct-row" data-a="new"><span>✏️</span><div><b>Crea un profilo nuovo</b><small>Scegli un nome e sei dentro, niente email</small></div></button>
    <button class="acct-row" data-a="link"><span>🔗</span><div><b>Ho già Eco su un altro dispositivo</b><small>Collega con un codice di 8 caratteri</small></div></button>
    <div id="acCodeBox"></div></div>`;
  document.body.appendChild(w);
  const close = () => w.remove();
  w.onclick = e => {
    const a = e.target.closest("[data-a]")?.dataset.a;
    if (e.target === w || a === "x") return close();
    if (a === "gno") toast(!ggWeb() ? "L'accesso con Google c'è solo sul sito di Eco" : "L'accesso con Google arriva presto");
    else if (a === "new") { close(); const i = $("nameInput"); i?.scrollIntoView?.({ block: "center" }); setTimeout(() => i?.focus(), 80); }
    else if (a === "link") { w.querySelector('[data-a="link"]').style.display = "none"; frLinkEnter("acCodeBox"); }
  };
  if (ggOn()) {                                                          // il bottone ufficiale di Google dentro il foglio
    const draw = n => { if (!w.isConnected) return; if (GG.ready) ggMkBtn($("acG")); else if (n < 40) setTimeout(() => draw(n + 1), 150); };
    draw(0);
  }
}
$("acctBtn") && ($("acctBtn").onclick = acctSheet);
acctPaintBtn();

// 🔒 sul sito la foto profilo si sblocca solo con l'accesso Google: lo dico sotto ai bottoni della foto
(() => {
  const b = document.querySelector(".ph-btns"); if (!b) return;
  const h = document.createElement("div"); h.className = "cz-hint"; h.style.cssText = "text-align:left;margin-top:6px";
  h.textContent = "🔒 Sul sito la foto si sblocca accedendo con Google (dal tondo in alto a destra nella schermata d'ingresso).";
  b.appendChild(h); window.ggLockPaint = () => { h.style.display = siteLocked() ? "" : "none"; }; ggLockPaint();
})();
