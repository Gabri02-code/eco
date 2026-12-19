// Filtri faccia: il riconoscimento del volto gira qui, fuori dalla pagina, così il video non va a scatti.
self.window = self;
importScripts("face-api.js", "eco-faccia.js", "eco-fx-sprites.js");
// face-api cerca una pagina: gli dico che qui le "tele" sono OffscreenCanvas
class NoEl {}
faceapi.env.setEnv({ Canvas: OffscreenCanvas, CanvasRenderingContext2D: OffscreenCanvasRenderingContext2D, Image: NoEl, ImageData, Video: NoEl,
  createCanvasElement: () => new OffscreenCanvas(1, 1), createImageElement: () => new NoEl(), createVideoElement: () => new NoEl(),
  fetch: (...a) => fetch(...a), readFile: () => { throw new Error("niente file"); } });
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
let ready = null, opts = null;
// motore: prima WASM (col processore, velocissimo per modelli piccoli e NON tocca la scheda video:
// con WebGL la prima volta la scheda video compilava i suoi programmi e tutta l'app si bloccava per secondi)
async function useWasm(tf) {
  importScripts("eco-tfwasm.js");
  const url = URL.createObjectURL(new Blob([unb64(self.ECO_TFWASM)], { type: "application/wasm" }));
  self.ECO_TFWASM = null;
  const set = tf.setWasmPaths || faceapi.setWasmPaths;
  set({ "tfjs-backend-wasm.wasm": url, "tfjs-backend-wasm-simd.wasm": url, "tfjs-backend-wasm-threaded-simd.wasm": url }, true);
  if (!(await tf.setBackend("wasm"))) throw new Error("wasm no");
  await tf.ready();
}
async function init() {
  const tf = faceapi.tf;
  // se il motore WASM non risponde entro 6 secondi (qualche telefono), passo all'altro invece di restare bloccato
  try { await Promise.race([useWasm(tf), new Promise((_, no) => setTimeout(() => no(new Error("non risponde")), 6000))]); }
  catch (e) {
    postMessage({ err: "wasm: " + (e && e.message || e) });
    try { await tf.setBackend("webgl"); await tf.ready(); } catch (e2) { await tf.setBackend("cpu"); await tf.ready(); }
  }
  for (const [net, k] of [[faceapi.nets.tinyFaceDetector, "tiny"], [faceapi.nets.faceLandmark68TinyNet, "lm"]]) {
    const d = ECO_FACE[k];
    await net.loadFromWeightMap(tf.io.decodeWeights(unb64(d.b).buffer, d.m));
  }
  opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 160, scoreThreshold: 0.35 });
  // prima passata a vuoto: la scheda video prepara i programmi (altrimenti il primo volto arriva tardi)
  const t = tf.zeros([120, 160, 3], "int32"); try { await faceapi.detectSingleFace(t, opts).withFaceLandmarks(true); } catch (e) {} t.dispose();
  const t2 = tf.zeros([112, 112, 3], "int32"); try { await faceapi.nets.faceLandmark68TinyNet.detectLandmarks(t2); } catch (e) {} t2.dispose();
  return tf.getBackend();
}
onmessage = async e => {
  const m = e.data;
  if (m.init) {
    try {
      // prima i disegni (veloci), così il filtro compare appena c'è la faccia
      const spr = ecoFxSprites(), out = {}, tr = [];
      for (const [k, v] of Object.entries(spr)) { const bmp = v.c.transferToImageBitmap(); out[k] = { bmp, ax: v.ax, ay: v.ay }; tr.push(bmp); }
      postMessage({ spr: out }, tr);
    } catch (err) { postMessage({ err: "disegni: " + (err && err.message || err) }); }
    try { ready ||= init(); postMessage({ ready: await ready }); } catch (err) { postMessage({ fail: String(err && err.message || err) }); }
    return;
  }
  if (m.bmp) {
    let pts = null;
    try {
      await ready;
      const tf = faceapi.tf, t = tf.browser.fromPixels(m.bmp);
      let P = null;
      if (m.lm) {
        // inseguimento: la pagina mi manda solo il ritaglio della faccia, cerco direttamente i punti (molto più veloce)
        const L = await faceapi.nets.faceLandmark68TinyNet.detectLandmarks(t);
        P = (Array.isArray(L) ? L[0] : L)?.positions;
      } else {
        const r = await faceapi.detectSingleFace(t, opts).withFaceLandmarks(true);
        P = r?.landmarks.positions;
      }
      t.dispose();
      if (P) { pts = new Float32Array(136); P.forEach((p, i) => { pts[i * 2] = p.x; pts[i * 2 + 1] = p.y; }); }
    } catch (err) { postMessage({ err: String(err && err.message || err) }); }
    try { m.bmp.close(); } catch (e) {}
    postMessage({ pts, sc: m.sc, ox: m.ox || 0, oy: m.oy || 0, lm: !!m.lm, cw: m.cw || 0, t0: m.t0 }, pts ? [pts.buffer] : []);
  }
};
