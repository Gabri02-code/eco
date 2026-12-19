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
const GG_LOGO = '<img src="data:image/png;base64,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" width="22" height="22" alt="Google" style="display:block">';
function ggMkBtn(el, label, sub) {                                         // stesso stile delle altre righe del foglio (.acct-row)
  if (!el) return; el.innerHTML = ""; const b = document.createElement("button"); b.type = "button"; b.className = "acct-row gg-row";
  b.innerHTML = `<span>${GG_LOGO}</span><div><b>${esc(label || "Continua con Google")}</b><small>${esc(sub || "Accedi o registrati con il tuo account Google")}</small></div>`; b.onclick = ggSignInClick; el.appendChild(b);
}
async function ggInit() {
  ggPaint(); if (!ggOn()) return;
  try { GG.me = JSON.parse(localStorage.getItem("eco-google") || "null"); } catch (e) {}
  try {
    await ggLoadLib();
    GG.tc = google.accounts.oauth2.initTokenClient({ client_id: ECO_GOOGLE_CLIENT_ID, scope: GG.scope, callback: () => {} });
    GG.ready = true;
    ggMkBtn($("ggSetBtn"), "Accedi con Google", "Salva il tuo account Eco nel tuo Google Drive");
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
    ${gNote ? `<button class="acct-row off" data-a="gno"><span>${GG_LOGO}</span><div><b>Continua con Google</b><small>${gNote}</small></div></button>` : ""}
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
