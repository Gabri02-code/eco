// Disegni pelosi dei filtri (orecchie e musetti): fatti una volta sola, anche dentro il lavoratore.
// --- disegni pelosi: li preparo UNA volta (migliaia di peli) e poi li incollo, così costa pochissimo ---
function fxRand(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }
function fxFur(g, path, R, n, pick, dir, len, wid, alpha) {
  g.lineCap = "round";
  const { width: w, height: h } = g.canvas;
  for (let i = 0; i < n; i++) {
    const x = R() * w, y = R() * h; if (!g.isPointInPath(path, x, y)) continue;
    const [dx, dy] = dir(x, y, R), L = len[0] + R() * (len[1] - len[0]);
    g.strokeStyle = pick(R); g.globalAlpha = alpha * (0.6 + R() * 0.4); g.lineWidth = wid[0] + R() * (wid[1] - wid[0]);
    g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + dx * L * 0.5 + (R() - 0.5) * 3, y + dy * L * 0.5 + (R() - 0.5) * 3, x + dx * L, y + dy * L); g.stroke();
  }
  g.globalAlpha = 1;
}
// peli sul bordo che escono verso fuori: il contorno diventa morbido come pelliccia vera
function fxFuzz(g, path, R, n, pick, len) {
  g.lineCap = "round";
  const { width: w, height: h } = g.canvas;
  for (let i = 0; i < n; i++) {
    const x = R() * w, y = R() * h; if (!g.isPointInPath(path, x, y)) continue;
    const a = R() * Math.PI * 2, dx = Math.cos(a), dy = Math.sin(a);
    if (g.isPointInPath(path, x + dx * 7, y + dy * 7)) continue;
    const L = len[0] + R() * (len[1] - len[0]);
    g.strokeStyle = pick(R); g.globalAlpha = 0.4 + R() * 0.35; g.lineWidth = 0.8 + R() * 1.3;
    g.beginPath(); g.moveTo(x - dx * 3, y - dy * 3); g.quadraticCurveTo(x + dx * L * 0.5 + (R() - 0.5) * 4, y + dy * L * 0.5 + (R() - 0.5) * 4, x + dx * L, y + dy * L); g.stroke();
  }
  g.globalAlpha = 1;
}
const fxPal = arr => R => arr[Math.floor(R() * arr.length)];
function fxCanvas(w, h) { const c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h }); return [c, c.getContext("2d")]; }
function ecoFxSprites() {
  const spr = {};
  // 🐶 orecchio del cane (destro, punta in su; il sinistro è lo stesso specchiato)
  {
    const [c, g] = fxCanvas(280, 360), R = fxRand(7);
    const out = new Path2D("M30 335 C0 230 30 80 120 22 C155 0 192 18 210 58 C258 160 266 250 246 335 Q138 362 30 335 Z");
    const inn = new Path2D("M84 318 C70 236 92 126 134 70 C162 104 196 190 198 318 Q140 334 84 318 Z");
    let gr = g.createLinearGradient(0, 0, 0, 360); gr.addColorStop(0, "#f2d09f"); gr.addColorStop(0.5, "#dcac74"); gr.addColorStop(1, "#bb8650");
    g.fillStyle = gr; g.fill(out);
    const tip = (x, y) => { const vx = 122 - x, vy = 22 - y, l = Math.hypot(vx, vy) || 1; return [vx / l, vy / l]; };
    g.filter = "blur(0.6px)";
    fxFur(g, out, R, 12000, fxPal(["#f6dcb2", "#e6bb86", "#d2a06a", "#bf8a54", "#fae7c8"]), (x, y, R) => { const [a, b] = tip(x, y); return [a + (R() - 0.5) * 0.45, b + (R() - 0.5) * 0.25]; }, [8, 18], [0.8, 1.7], 0.38);
    g.filter = "none";
    gr = g.createLinearGradient(0, 70, 0, 320); gr.addColorStop(0, "#a8693c"); gr.addColorStop(1, "#7a4424");
    g.fillStyle = gr; g.fill(inn);
    g.filter = "blur(0.6px)";
    fxFur(g, inn, R, 4000, fxPal(["#b77a48", "#93582f", "#c58b57", "#7a4424"]), (x, y, R) => { const [a, b] = tip(x, y); return [a + (R() - 0.5) * 0.4, b]; }, [7, 14], [0.8, 1.5], 0.35);
    fxFuzz(g, inn, R, 9000, fxPal(["#f3d6aa", "#e2b680"]), [6, 13]);
    fxFuzz(g, out, R, 16000, fxPal(["#efcf9f", "#dcab73", "#f8e4c4", "#c99560"]), [6, 15]);
    g.filter = "none";
    g.globalCompositeOperation = "source-atop";
    gr = g.createLinearGradient(0, 360, 0, 200); gr.addColorStop(0, "rgba(80,40,15,.35)"); gr.addColorStop(1, "rgba(80,40,15,0)"); g.fillStyle = gr; g.fillRect(0, 0, 280, 360);
    gr = g.createLinearGradient(0, 0, 280, 0); gr.addColorStop(0, "rgba(255,244,222,.25)"); gr.addColorStop(0.4, "rgba(255,244,222,0)"); g.fillStyle = gr; g.fillRect(0, 0, 280, 360);
    g.globalCompositeOperation = "source-over";
    spr.dogEar = { c, ax: 138 / 280, ay: 330 / 360 };
  }
  // 🐶 musetto: pelo chiaro sul labbro + nasone nero lucido
  {
    const [c, g] = fxCanvas(300, 260), R = fxRand(11);
    const pad = new Path2D("M62 120 C58 74 110 62 150 70 C190 62 242 74 238 120 C244 188 200 222 164 212 Q150 206 136 212 C100 222 56 188 62 120 Z");
    let gr = g.createRadialGradient(150, 120, 10, 150, 140, 120); gr.addColorStop(0, "#efcf9f"); gr.addColorStop(1, "#d3a06a");
    g.fillStyle = gr; g.fill(pad);
    g.filter = "blur(0.6px)";
    fxFur(g, pad, R, 7000, fxPal(["#f6dfb8", "#e6bb86", "#d6a56f", "#c4905a"]), (x, y, R) => { const vx = x - 150, vy = y - 100, l = Math.hypot(vx, vy) || 1; return [vx / l + (R() - 0.5) * 0.4, vy / l + (R() - 0.5) * 0.4]; }, [6, 13], [0.8, 1.6], 0.38);
    fxFuzz(g, pad, R, 14000, fxPal(["#f1d3a5", "#d8a670", "#f9e8cb"]), [5, 12]);
    g.filter = "none";
    g.globalCompositeOperation = "source-atop";
    gr = g.createLinearGradient(0, 260, 0, 130); gr.addColorStop(0, "rgba(100,50,18,.3)"); gr.addColorStop(1, "rgba(100,50,18,0)"); g.fillStyle = gr; g.fillRect(0, 0, 300, 260);
    g.globalCompositeOperation = "source-over";
    // la riga in mezzo, la bocca e pochi puntini dei baffi
    g.strokeStyle = "rgba(90,45,18,.7)"; g.lineWidth = 4.5; g.lineCap = "round";
    g.beginPath(); g.moveTo(150, 140); g.lineTo(150, 184); g.quadraticCurveTo(140, 204, 118, 206); g.moveTo(150, 184); g.quadraticCurveTo(160, 204, 182, 206); g.stroke();
    g.fillStyle = "rgba(90,45,18,.4)";
    for (const s of [-1, 1]) for (const [x, y] of [[48, 150], [66, 166], [44, 176]]) { g.beginPath(); g.arc(150 + s * x, y, 2.4, 0, Math.PI * 2); g.fill(); }
    // naso
    const nose = new Path2D("M88 88 C84 44 216 44 212 88 C208 130 170 148 150 150 C130 148 92 130 88 88 Z");
    g.shadowColor = "rgba(0,0,0,.45)"; g.shadowBlur = 12; g.shadowOffsetY = 5;
    gr = g.createRadialGradient(130, 70, 6, 150, 96, 80); gr.addColorStop(0, "#505050"); gr.addColorStop(0.5, "#1b1b1b"); gr.addColorStop(1, "#050505");
    g.fillStyle = gr; g.fill(nose); g.shadowColor = "transparent";
    g.fillStyle = "rgba(0,0,0,.85)";
    for (const s of [-1, 1]) { g.beginPath(); g.ellipse(150 + s * 24, 114, 14, 7, s * 0.35, 0, Math.PI * 2); g.fill(); }
    g.fillStyle = "rgba(255,255,255,.6)"; g.beginPath(); g.ellipse(122, 68, 20, 9, -0.25, 0, Math.PI * 2); g.fill();
    g.fillStyle = "rgba(255,255,255,.25)"; g.beginPath(); g.ellipse(180, 74, 8, 4, 0.3, 0, Math.PI * 2); g.fill();
    spr.dogNose = { c, ax: 0.5, ay: 94 / 260 };
  }
  // 🐱 orecchio del gatto
  {
    const [c, g] = fxCanvas(250, 320), R = fxRand(23);
    const out = new Path2D("M22 300 L104 26 Q125 2 146 26 L228 300 Q125 322 22 300 Z");
    const inn = new Path2D("M70 286 L120 84 Q125 74 130 84 L182 286 Q125 298 70 286 Z");
    let gr = g.createLinearGradient(0, 0, 0, 320); gr.addColorStop(0, "#9b9ba6"); gr.addColorStop(1, "#6c6c78");
    g.fillStyle = gr; g.fill(out);
    const up = (x, y, R) => { const vx = 125 - x, vy = 20 - y, l = Math.hypot(vx, vy) || 1; return [vx / l + (R() - 0.5) * 0.4, vy / l]; };
    g.filter = "blur(0.6px)"; fxFur(g, out, R, 9000, fxPal(["#b3b3bd", "#8f8f9a", "#7a7a85", "#c9c9d1"]), up, [7, 15], [0.8, 1.6], 0.38);
    gr = g.createLinearGradient(0, 80, 0, 290); gr.addColorStop(0, "#ffc1d1"); gr.addColorStop(1, "#e98fa9");
    g.fillStyle = gr; g.fill(inn);
    fxFuzz(g, inn, R, 9000, fxPal(["#f1f1f5", "#d9d9e0"]), [8, 18]);
    fxFuzz(g, out, R, 12000, fxPal(["#a9a9b3", "#8a8a95", "#cfcfd7"]), [5, 11]); g.filter = "none";
    g.globalCompositeOperation = "source-atop";
    gr = g.createLinearGradient(0, 320, 0, 200); gr.addColorStop(0, "rgba(30,30,40,.4)"); gr.addColorStop(1, "rgba(30,30,40,0)"); g.fillStyle = gr; g.fillRect(0, 0, 250, 320);
    g.globalCompositeOperation = "source-over";
    spr.catEar = { c, ax: 0.5, ay: 300 / 320 };
  }
  // 🐱 musetto: guance bianche, nasino rosa, baffi lunghi
  {
    const [c, g] = fxCanvas(520, 220), R = fxRand(31);
    const pad = new Path2D(); pad.ellipse(222, 120, 54, 40, 0, 0, Math.PI * 2); pad.ellipse(298, 120, 54, 40, 0, 0, Math.PI * 2);
    g.fillStyle = "#efe9e2"; g.fill(pad);
    g.filter = "blur(0.5px)"; fxFur(g, pad, R, 4000, fxPal(["#ffffff", "#ece6de", "#ddd5cb"]), (x, y, R) => { const vx = x - 260, vy = y - 100, l = Math.hypot(vx, vy) || 1; return [vx / l + (R() - 0.5) * 0.4, vy / l]; }, [5, 11], [1, 1.8], 0.6);
    fxFuzz(g, pad, R, 9000, fxPal(["#ffffff", "#e6e0d8"]), [5, 10]); g.filter = "none";
    g.strokeStyle = "rgba(60,40,40,.8)"; g.lineWidth = 3.5; g.lineCap = "round";
    g.beginPath(); g.moveTo(260, 92); g.lineTo(260, 122); g.quadraticCurveTo(250, 140, 234, 136); g.moveTo(260, 122); g.quadraticCurveTo(270, 140, 286, 136); g.stroke();
    g.fillStyle = "rgba(90,70,70,.55)"; for (const s of [-1, 1]) for (const [x, y] of [[40, 112], [60, 128], [36, 136]]) { g.beginPath(); g.arc(260 + s * x, y, 2.6, 0, Math.PI * 2); g.fill(); }
    // baffi (bianchi con un filo d'ombra, si vedono su ogni sfondo)
    for (const s of [-1, 1]) for (const k of [-1, 0, 1]) {
      g.beginPath(); g.moveTo(260 + s * 70, 118 + k * 10); g.quadraticCurveTo(260 + s * 160, 104 + k * 22, 260 + s * 250, 96 + k * 36);
      g.strokeStyle = "rgba(0,0,0,.35)"; g.lineWidth = 4; g.stroke(); g.strokeStyle = "#fff"; g.lineWidth = 2.2; g.stroke();
    }
    const nose = new Path2D("M236 70 Q260 62 284 70 Q288 76 270 92 Q260 100 250 92 Q232 76 236 70 Z");
    const gr = g.createLinearGradient(0, 64, 0, 98); gr.addColorStop(0, "#ffa3bb"); gr.addColorStop(1, "#e2708f");
    g.fillStyle = gr; g.fill(nose); g.fillStyle = "rgba(255,255,255,.6)"; g.beginPath(); g.ellipse(252, 72, 8, 3.5, 0, 0, Math.PI * 2); g.fill();
    spr.catNose = { c, ax: 0.5, ay: 80 / 220 };
  }
  return spr;
}
