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
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN) || 10;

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

function sanitizeState(s = {}) {
  return {
    mode: s.mode === "test" ? "test" : "training",
    model: MODELS[s.model] ? s.model : DEFAULT_MODEL,
    maxOutputTokens: OUTPUT_LIMITS.includes(Number(s.maxOutputTokens))
      ? Number(s.maxOutputTokens)
      : DEFAULT_OUTPUT,
  };
}

let state = sanitizeState({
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
  if (rateLimited("admin:" + ip)) {
    return sendJson(res, 429, { error: "Demasiados intentos. Espera un minuto." });
  }
  if (!safeEqual(body.adminPassword || "", ADMIN_PASSWORD)) {
    return sendJson(res, 401, { error: "Contraseña de administrador incorrecta." });
  }
  if (body.update) {
    state = sanitizeState({ ...state, ...body.update });
    saveState();
    console.log("Configuración cambiada:", state);
  }
  return sendJson(res, 200, publicConfig());
}

const PUBLIC_DIR = path.join(__dirname, "public");
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/admin": ["admin.html", "text/html; charset=utf-8"],
  "/admin.js": ["admin.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

// Límite de solicitudes por IP (ventana de 1 minuto), para proteger la cuota.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  if (list.length >= RATE_LIMIT_PER_MIN) {
    hits.set(ip, list);
    return true;
  }
  list.push(now);
  hits.set(ip, list);
  return false;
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

async function handleChat(req, res) {
  const ip =
    (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.socket.remoteAddress;
  if (rateLimited(ip)) {
    return sendJson(res, 429, { error: "Demasiadas solicitudes. Espera un minuto." });
  }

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
  const maxOutputTokens =
    !testMode && OUTPUT_LIMITS.includes(Number(body.maxOutputTokens))
      ? Number(body.maxOutputTokens)
      : state.maxOutputTokens;

  const payload = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      maxOutputTokens,
      // Sin "pensamiento" para que todo el presupuesto de salida sea respuesta.
      thinkingConfig: { thinkingLevel: "minimal" },
    },
  };
  if (SYSTEM_PROMPT) payload.systemInstruction = { parts: [{ text: SYSTEM_PROMPT }] };

  const controller = new AbortController();
  res.on("close", () => controller.abort());

  let upstream;
  try {
    upstream = await fetch(
      `${API_BASE}/v1beta/models/${model}:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
        body: JSON.stringify(payload),
        signal: controller.signal,
      }
    );
  } catch (err) {
    return sendJson(res, 502, { error: "No se pudo contactar la API de Gemini." });
  }

  if (!upstream.ok || !upstream.body) {
    let detail = "";
    try {
      const j = await upstream.json();
      detail = j?.error?.message || "";
    } catch {}
    console.error("Gemini error", upstream.status, detail);
    return sendJson(res, 502, {
      error: `La API respondió ${upstream.status}. ${detail}`.trim(),
    });
  }

  // Reenvía el stream SSE como eventos simples: {text} / {done, usage, finishReason}.
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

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
      usage: usage && {
        input: usage.promptTokenCount ?? null,
        output: usage.candidatesTokenCount ?? null,
        thoughts: usage.thoughtsTokenCount ?? 0,
      },
    });
  } catch (err) {
    if (!controller.signal.aborted) send({ error: "Se interrumpió la respuesta." });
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
