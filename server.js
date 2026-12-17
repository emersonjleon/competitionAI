// Servidor mínimo (sin dependencias) para una IA de una sola pregunta por
// conversación, al estilo de la IA permitida en IOAI / GAITE, usando Gemma 4
// a través de la API de Gemini.

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.GEMINI_API_KEY || "";
const API_BASE = process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com";
const APP_PASSWORD = process.env.APP_PASSWORD || "";
const SYSTEM_PROMPT = process.env.SYSTEM_PROMPT || "";
const MAX_INPUT_CHARS = Number(process.env.MAX_INPUT_CHARS) || 20000;
// Tope de seguridad por IP. Un salón entero suele salir por la misma IP,
// así que es alto; el límite real por estudiante va por navegador (userRpm).
const IP_LIMIT_PER_MIN = Number(process.env.IP_LIMIT_PER_MIN) || 120;
const ADMIN_LIMIT_PER_MIN = 10;

const MODELS = {
  "gemma-4-31b-it": "Gemma 4 31B",
  "gemma-4-26b-a4b-it": "Gemma 4 26B A4B (MoE)",
};
const DEFAULT_MODEL = MODELS[process.env.DEFAULT_MODEL]
  ? process.env.DEFAULT_MODEL
  : "gemma-4-31b-it";
const OUTPUT_LIMITS = [1000, 2000];
const DEFAULT_OUTPUT = OUTPUT_LIMITS.includes(Number(process.env.DEFAULT_MAX_OUTPUT))
  ? Number(process.env.DEFAULT_MAX_OUTPUT)
  : 2000;

// Modo "training": cada usuario elige modelo y límite de salida.
// Modo "test": el administrador fija modelo y límite para todos los usuarios.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, "data", "state.json");

function intIn(v, min, max, def) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
}

function sanitizeState(s = {}) {
  return {
    // Preguntas por minuto por usuario (navegador). 0 = sin límite.
    userRpm: intIn(s.userRpm, 0, 60, 1),
    // Preguntas por minuto en total hacia la API (cuota de Google). 0 = sin límite.
    globalRpm: intIn(s.globalRpm, 0, 10000, 15),
    // Máximo de preguntas esperando en la fila. 0 = sin límite.
    maxQueue: intIn(s.maxQueue, 0, 10000, 200),
    // Tope de tokens de la pregunta. 0 = sin tope.
    maxInputTokens: intIn(s.maxInputTokens, 0, 100000, 0),
    // "separate": el límite elegido es solo de salida (reglamento IOAI).
    // "combined": pregunta + respuesta comparten el límite (réplica SprawdzAI).
    limitMode: s.limitMode === "combined" ? "combined" : "separate",
    // Minutos de bloqueo para quien insiste por encima de su límite. 0 = no bloquear.
    blockMinutes: intIn(s.blockMinutes, 0, 1440, 5),
    mode: s.mode === "test" ? "test" : "training",
    model: MODELS[s.model] ? s.model : DEFAULT_MODEL,
    maxOutputTokens: OUTPUT_LIMITS.includes(Number(s.maxOutputTokens))
      ? Number(s.maxOutputTokens)
      : DEFAULT_OUTPUT,
  };
}

let state = sanitizeState({
  userRpm: process.env.USER_RPM,
  globalRpm: process.env.GLOBAL_RPM,
  maxQueue: process.env.MAX_QUEUE,
  blockMinutes: process.env.BLOCK_MINUTES,
  maxInputTokens: process.env.MAX_INPUT_TOKENS,
  limitMode: process.env.LIMIT_MODE,
  mode: process.env.APP_MODE,
  model: process.env.DEFAULT_MODEL,
  maxOutputTokens: process.env.DEFAULT_MAX_OUTPUT,
});
try {
  state = sanitizeState(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")));
} catch {}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn("No se pudo guardar el estado:", err.message);
  }
}

function publicConfig() {
  return {
    mode: state.mode,
    models: Object.entries(MODELS).map(([id, label]) => ({ id, label })),
    outputLimits: OUTPUT_LIMITS,
    // En modo prueba son los valores fijos; en entrenamiento, los predeterminados.
    model: state.model,
    maxOutputTokens: state.maxOutputTokens,
    userRpm: state.userRpm,
    globalRpm: state.globalRpm,
    maxQueue: state.maxQueue,
    blockMinutes: state.blockMinutes,
    maxInputTokens: state.maxInputTokens,
    limitMode: state.limitMode,
    passwordRequired: Boolean(APP_PASSWORD),
    maxInputChars: MAX_INPUT_CHARS,
  };
}

async function handleAdmin(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: "Solicitud inválida." });
  }
  if (!ADMIN_PASSWORD) {
    return sendJson(res, 403, { error: "Define ADMIN_PASSWORD en el servidor para usar el panel." });
  }
  const ip =
    (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.socket.remoteAddress;
  if (rateLimited("admin:" + ip, ADMIN_LIMIT_PER_MIN)) {
    return sendJson(res, 429, { error: "Demasiados intentos. Espera un minuto." });
  }
  if (!safeEqual(body.adminPassword || "", ADMIN_PASSWORD)) {
    return sendJson(res, 401, { error: "Contraseña de administrador incorrecta." });
  }
  if (body.update) {
    state = sanitizeState({ ...state, ...body.update });
    saveState();
    console.log("Configuración cambiada:", state);
    dispatch(); // por si subió el límite global
  }
  if (body.unblockAll) {
    blocked.clear();
    strikes.clear();
  }
  return sendJson(res, 200, { ...publicConfig(), status: queueStatus() });
}

const PUBLIC_DIR = path.join(__dirname, "public");
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/markdown.js": ["markdown.js", "text/javascript; charset=utf-8"],
  "/admin": ["admin.html", "text/html; charset=utf-8"],
  "/admin.js": ["admin.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/favicon.svg": ["favicon.svg", "image/svg+xml"],
  "/favicon.ico": ["favicon.svg", "image/svg+xml"],
  "/logo.png": ["logo.png", "image/png"],
};

const VENDOR_TYPES = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
};

// Ventanas deslizantes de 1 minuto por clave (IP, navegador o global).
const hits = new Map();
function recent(key) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < 60_000);
  hits.set(key, list);
  return list;
}
function rateLimited(key, limit) {
  if (!limit) return false;
  const list = recent(key);
  if (list.length >= limit) return true;
  list.push(Date.now());
  return false;
}
function secondsUntilFree(key) {
  const list = recent(key);
  return list.length ? Math.max(1, Math.ceil((list[0] + 60_000 - Date.now()) / 1000)) : 1;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) {
    if (!list.some((t) => now - t < 60_000)) hits.delete(ip);
  }
}, 60_000).unref();

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = MAX_INPUT_CHARS * 4 + 10_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("too_large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Cuenta los tokens de la pregunta con la API (countTokens). Si falla, estima
// con ~3 caracteres por token para no bloquear al usuario.
const MIN_COMBINED_OUTPUT = 50;
async function countTokens(model, text) {
  try {
    const r = await fetch(`${API_BASE}/v1beta/models/${model}:countTokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text }] }] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (r.ok) {
      const j = await r.json();
      if (Number.isFinite(j.totalTokens)) return j.totalTokens;
    }
    console.warn("countTokens respondió", r.status);
  } catch (err) {
    console.warn("countTokens falló:", err.message);
  }
  return Math.ceil(text.length / 3);
}

// ---------------------------------------------------------------------------
// Fila de espera y bloqueos
//
// Las preguntas que no caben en el límite global por minuto esperan en una
// fila FIFO (una por usuario a la vez) y salen apenas se libera un cupo, así
// que todos reciben respuesta en orden. Quien insiste por encima de su límite
// acumula avisos y, al llegar a STRIKES_TO_BLOCK en 10 minutos, queda
// bloqueado blockMinutes minutos.
// ---------------------------------------------------------------------------
const STRIKE_WINDOW_MS = 10 * 60_000;
const STRIKES_TO_BLOCK = 3;
const queue = []; // { clientId, start, cancel }
const strikes = new Map(); // clientId -> [timestamps]
const blocked = new Map(); // clientId -> unblock timestamp
let dispatchTimer = null;
setInterval(() => {
  const now = Date.now();
  for (const [id, list] of strikes) {
    if (!list.some((t) => now - t < STRIKE_WINDOW_MS)) strikes.delete(id);
  }
  for (const [id, until] of blocked) if (until <= now) blocked.delete(id);
}, 60_000).unref();

function blockedSeconds(clientId) {
  const until = blocked.get(clientId);
  if (!until) return 0;
  if (until <= Date.now()) {
    blocked.delete(clientId);
    return 0;
  }
  return Math.ceil((until - Date.now()) / 1000);
}

function addStrike(clientId) {
  const now = Date.now();
  const list = (strikes.get(clientId) || []).filter((t) => now - t < STRIKE_WINDOW_MS);
  list.push(now);
  strikes.set(clientId, list);
  if (state.blockMinutes && list.length >= STRIKES_TO_BLOCK) {
    blocked.set(clientId, now + state.blockMinutes * 60_000);
    strikes.delete(clientId);
    console.log("Usuario bloqueado:", clientId, state.blockMinutes, "min");
    return true;
  }
  return false;
}

function globalSlotFree() {
  return !state.globalRpm || recent("global").length < state.globalRpm;
}

function dispatch() {
  clearTimeout(dispatchTimer);
  dispatchTimer = null;
  while (queue.length && globalSlotFree()) {
    const item = queue.shift();
    recent("global").push(Date.now());
    item.start();
  }
  if (queue.length && !dispatchTimer) {
    dispatchTimer = setTimeout(dispatch, secondsUntilFree("global") * 1000 + 50);
  }
}

// Segundos estimados hasta que salga la pregunta en la posición pos (1 = primera).
function estimateWait(pos) {
  if (!state.globalRpm) return 0;
  const used = recent("global");
  const free = state.globalRpm - used.length;
  if (pos <= free) return 0;
  const k = pos - free - 1; // cuántos cupos más hay que esperar
  const cycle = Math.floor(k / state.globalRpm);
  const idx = k % state.globalRpm;
  const base = used[idx] ?? Date.now();
  return Math.max(1, Math.ceil((base + (cycle + 1) * 60_000 - Date.now()) / 1000));
}

function queueStatus() {
  return {
    queued: queue.length,
    lastMinute: recent("global").length,
    blocked: [...blocked.keys()].filter((id) => blockedSeconds(id) > 0).length,
  };
}

function rejectLimit(res, clientId, message) {
  const nowBlocked = addStrike(clientId);
  return sendJson(res, 429, {
    error: nowBlocked
      ? `Hiciste demasiadas preguntas seguidas. Quedas bloqueado ${state.blockMinutes} min.`
      : `${message} Si sigues intentando, quedarás bloqueado un rato.`,
  });
}

async function handleChat(req, res) {
  const ip =
    (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.socket.remoteAddress;
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: "Solicitud inválida." });
  }

  if (APP_PASSWORD && !safeEqual(body.password || "", APP_PASSWORD)) {
    return sendJson(res, 401, { error: "Contraseña incorrecta." });
  }
  if (!API_KEY) {
    return sendJson(res, 500, { error: "Falta GEMINI_API_KEY en el servidor." });
  }

  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return sendJson(res, 400, { error: "Escribe una pregunta." });
  if (prompt.length > MAX_INPUT_CHARS) {
    return sendJson(res, 400, {
      error: `La pregunta supera el máximo de ${MAX_INPUT_CHARS} caracteres.`,
    });
  }

  // En modo prueba se ignora lo que envíe el navegador.
  const testMode = state.mode === "test";
  const model = !testMode && MODELS[body.model] ? body.model : state.model;
  // "budget" es el límite elegido (1000/2000): de salida en modo "separate",
  // o de pregunta + respuesta en modo "combined" (como la réplica de SprawdzAI).
  const budget =
    !testMode && OUTPUT_LIMITS.includes(Number(body.maxOutputTokens))
      ? Number(body.maxOutputTokens)
      : state.maxOutputTokens;

  // Tope de entrada y presupuesto combinado: se cuentan los tokens de la pregunta.
  let inputTokens = null;
  if (state.maxInputTokens || state.limitMode === "combined") {
    inputTokens = await countTokens(model, prompt);
    if (state.maxInputTokens && inputTokens > state.maxInputTokens) {
      return sendJson(res, 400, {
        error: `La pregunta tiene ${inputTokens} tokens y el máximo es ${state.maxInputTokens}. Acórtala.`,
      });
    }
  }
  let maxOutputTokens = budget;
  if (state.limitMode === "combined") {
    maxOutputTokens = budget - inputTokens;
    if (maxOutputTokens < MIN_COMBINED_OUTPUT) {
      return sendJson(res, 400, {
        error: `La pregunta usa ${inputTokens} de los ${budget} tokens de la conversación y no deja espacio para la respuesta. Acórtala.`,
      });
    }
  }

  const clientId =
    typeof body.clientId === "string" && /^[\w-]{8,64}$/.test(body.clientId)
      ? body.clientId
      : "ip:" + ip;

  const wait = blockedSeconds(clientId);
  if (wait) {
    return sendJson(res, 429, {
      error: `Estás bloqueado por hacer demasiadas preguntas. Faltan ${Math.ceil(wait / 60)} min.`,
    });
  }
  if (queue.some((q) => q.clientId === clientId)) {
    return rejectLimit(res, clientId, "Ya tienes una pregunta en la fila.");
  }
  const userKey = "user:" + clientId;
  if (state.userRpm && recent(userKey).length >= state.userRpm) {
    return rejectLimit(
      res,
      clientId,
      `Límite de ${state.userRpm} pregunta(s) por minuto. Espera ${secondsUntilFree(userKey)} s.`
    );
  }
  if (rateLimited("ip:" + ip, IP_LIMIT_PER_MIN)) {
    return sendJson(res, 429, { error: "Demasiadas solicitudes desde esta red. Espera un minuto." });
  }
  if (state.maxQueue && queue.length >= state.maxQueue) {
    return sendJson(res, 503, {
      error: `La fila está llena (${state.maxQueue} preguntas). Intenta en un minuto.`,
    });
  }
  if (state.userRpm) recent(userKey).push(Date.now());

  // Desde aquí la respuesta es un stream SSE: primero avisos de fila, luego texto.
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  const controller = new AbortController();
  let closed = false;
  res.on("close", () => {
    closed = true;
    controller.abort();
  });

  // Espera turno en la fila.
  const started = await new Promise((resolve) => {
    const item = { clientId, start: () => resolve(true) };
    queue.push(item);
    const ticker = setInterval(() => {
      const pos = queue.indexOf(item) + 1;
      if (pos > 0) send({ queued: pos, eta: estimateWait(pos) });
    }, 2000);
    const done = (ok) => {
      clearInterval(ticker);
      resolve(ok);
    };
    item.start = () => done(true);
    res.on("close", () => {
      const i = queue.indexOf(item);
      if (i >= 0) {
        queue.splice(i, 1);
        // Si abandonó la fila, se le devuelve el cupo personal.
        const list = recent(userKey);
        if (list.length) list.pop();
        done(false);
      }
    });
    dispatch();
    const pos = queue.indexOf(item) + 1;
    if (pos > 0) send({ queued: pos, eta: estimateWait(pos) });
  });
  if (!started || closed) return res.end();
  send({ started: true });

  const payload = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      maxOutputTokens,
      // Sin "pensamiento" para que todo el presupuesto de salida sea respuesta.
      thinkingConfig: { thinkingLevel: "minimal" },
    },
  };
  if (SYSTEM_PROMPT) payload.systemInstruction = { parts: [{ text: SYSTEM_PROMPT }] };

  let upstream;
  try {
    upstream = await fetch(`${API_BASE}/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    if (!closed) send({ error: "No se pudo contactar la API de Gemini." });
    return res.end();
  }

  if (!upstream.ok || !upstream.body) {
    let detail = "";
    try {
      const j = await upstream.json();
      detail = j?.error?.message || "";
    } catch {}
    console.error("Gemini error", upstream.status, detail);
    send({
      error:
        upstream.status === 429
          ? "Se agotó la cuota de la API de Gemini. Intenta en un minuto (o mañana, si es la cuota diaria)."
          : `La API respondió ${upstream.status}. ${detail}`.trim(),
    });
    return res.end();
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let usage = null;
  let finishReason = null;
  try {
    for await (const chunk of upstream.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        let data;
        try {
          data = JSON.parse(line.slice(5));
        } catch {
          continue;
        }
        const cand = data.candidates?.[0];
        const parts = cand?.content?.parts || [];
        const text = parts
          .filter((p) => !p.thought && typeof p.text === "string")
          .map((p) => p.text)
          .join("");
        if (text) send({ text });
        if (cand?.finishReason) finishReason = cand.finishReason;
        if (data.usageMetadata) usage = data.usageMetadata;
      }
    }
    send({
      done: true,
      finishReason,
      mode: state.mode,
      model,
      maxOutputTokens,
      budget,
      limitMode: state.limitMode,
      inputTokens,
      usage: usage && {
        input: usage.promptTokenCount ?? null,
        output: usage.candidatesTokenCount ?? null,
        thoughts: usage.thoughtsTokenCount ?? 0,
      },
    });
  } catch (err) {
    if (!closed) send({ error: "Se interrumpió la respuesta." });
  }
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/api/config") {
    return sendJson(res, 200, publicConfig());
  }
  if (req.method === "POST" && url.pathname === "/api/admin") {
    return handleAdmin(req, res);
  }
  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/chat") {
    try {
      return await handleChat(req, res);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) return sendJson(res, 500, { error: "Error interno." });
      return res.end();
    }
  }
  if (req.method === "GET" && url.pathname.startsWith("/vendor/")) {
    // Librerías de terceros (marked, DOMPurify, KaTeX), solo dentro de public/vendor.
    const vendorDir = path.join(PUBLIC_DIR, "vendor");
    let file = "";
    try {
      file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(url.pathname)));
    } catch {}
    const type = VENDOR_TYPES[path.extname(file)];
    if (type && file.startsWith(vendorDir + path.sep) && fs.existsSync(file)) {
      res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=604800" });
      return fs.createReadStream(file).pipe(res);
    }
  }
  if (req.method === "GET" && STATIC[url.pathname]) {
    const [file, type] = STATIC[url.pathname];
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
    return fs.createReadStream(path.join(PUBLIC_DIR, file)).pipe(res);
  }
  sendJson(res, 404, { error: "No encontrado." });
});

server.listen(PORT, () => {
  console.log(`Servidor listo en el puerto ${PORT}`);
  console.log("Modo:", state.mode, "| Modelo:", state.model, "| Máx. salida:", state.maxOutputTokens);
  if (!API_KEY) console.warn("Aviso: GEMINI_API_KEY no está definida.");
  if (!ADMIN_PASSWORD) console.warn("Aviso: ADMIN_PASSWORD no está definida; el panel /admin está desactivado.");
});
