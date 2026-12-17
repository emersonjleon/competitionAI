const $ = (id) => document.getElementById(id);
const els = {
  model: $("model"), maxOutput: $("maxOutput"), password: $("password"),
  pwWrap: $("pwWrap"), form: $("form"), prompt: $("prompt"), send: $("send"),
  history: $("history"), historyTools: $("historyTools"), newQuestion: $("newQuestion"),
  collapseAll: $("collapseAll"), save: $("save"), expandAll: $("expandAll"), count: $("count"), modeBadge: $("modeBadge"), limits: $("limits"), budgetLabel: $("budgetLabel"),
};
let config = { maxInputChars: 20000 };
// Identificador anónimo del navegador, para limitar preguntas por usuario.
let clientId = localStorage.getItem("clientId");
if (!clientId) {
  clientId = crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now();
  localStorage.setItem("clientId", clientId);
}

function option(value, label, selected) {
  const o = document.createElement("option");
  o.value = value; o.textContent = label; o.selected = selected;
  return o;
}

async function loadConfig() {
  config = await (await fetch("/api/config")).json();
  const test = config.mode === "test";
  const savedModel = localStorage.getItem("model");
  const savedOut = Number(localStorage.getItem("maxOutput"));
  const pickModel = !test && config.models.some((m) => m.id === savedModel) ? savedModel : config.model;
  const pickOut = !test && config.outputLimits.includes(savedOut) ? savedOut : config.maxOutputTokens;
  els.model.replaceChildren(...config.models.map((m) => option(m.id, m.label, m.id === pickModel)));
  els.maxOutput.replaceChildren(...config.outputLimits.map((n) => option(n, `${n} tokens`, n === pickOut)));
  els.model.disabled = els.maxOutput.disabled = test;
  els.modeBadge.textContent = test ? "Modo prueba: configuración fija" : "Modo entrenamiento";
  els.modeBadge.className = "badge " + (test ? "test" : "training");
  const combined = config.limitMode === "combined";
  els.budgetLabel.textContent = combined ? "Máx. tokens por conversación (pregunta + respuesta)" : "Máx. tokens de salida";
  const notes = [];
  if (config.userRpm) notes.push(`Máximo ${config.userRpm} pregunta(s) por minuto por usuario.`);
  if (config.maxInputTokens) notes.push(`La pregunta puede tener hasta ${config.maxInputTokens} tokens.`);
  if (combined) notes.push("La pregunta y la respuesta comparten el límite de tokens.");
  els.limits.textContent = notes.join(" ");
  els.pwWrap.hidden = !config.passwordRequired;
  if (!els.password.value) els.password.value = sessionStorage.getItem("password") || "";
  updateCount();
}

function updateCount() {
  els.count.textContent = `${els.prompt.value.length} / ${config.maxInputChars} caracteres`;
}

let entryCount = 0;
const entries = []; // { prompt, answer, info, time } para guardar la conversación

// Muestra el Markdown de la respuesta; durante el stream se repinta como mucho una vez por cuadro.
function paint(el, text) {
  if (el._pending) { el._text = text; return; }
  el._text = text;
  el._pending = requestAnimationFrame(() => {
    el._pending = null;
    el.innerHTML = window.renderMarkdown ? renderMarkdown(el._text) : "";
    if (!window.renderMarkdown) el.textContent = el._text;
  });
}

// Crea una tarjeta plegable con la pregunta y un espacio para la respuesta.
function addEntry(prompt) {
  entryCount++;
  const entry = document.createElement("details");
  entry.className = "entry";
  entry.open = true;
  const summary = document.createElement("summary");
  const num = document.createElement("span");
  num.className = "num";
  num.textContent = `Pregunta ${entryCount}`;
  const q = document.createElement("span");
  q.className = "q";
  q.textContent = prompt;
  summary.append(num, q);
  const answer = document.createElement("div");
  answer.className = "bubble ai md loading";
  const meta = document.createElement("div");
  meta.className = "meta";
  meta.hidden = true;
  entry.append(summary, answer, meta);
  els.history.append(entry);
  els.historyTools.hidden = false;
  return { entry, answer, meta };
}

function showForm(show) {
  els.form.hidden = !show;
  els.newQuestion.hidden = show;
  if (show) {
    if (entryCount) els.prompt.placeholder = "Nueva pregunta. Recuerda: el asistente no ve las preguntas anteriores, escríbela completa…";
    updateCount();
    els.prompt.focus();
  }
}

async function ask(e) {
  e.preventDefault();
  const prompt = els.prompt.value.trim();
  if (!prompt) return;
  // Relee la configuración por si el administrador cambió de modo.
  await loadConfig().catch(() => {});
  if (config.mode !== "test") {
    localStorage.setItem("model", els.model.value);
    localStorage.setItem("maxOutput", els.maxOutput.value);
  }
  sessionStorage.setItem("password", els.password.value);

  // Comprime las respuestas anteriores para que la nueva quede a la vista.
  for (const d of els.history.querySelectorAll("details.entry")) d.open = false;
  const { entry, answer, meta } = addEntry(prompt);
  const record = { prompt, answer: "", info: "", time: new Date() };
  let text = "";
  els.prompt.value = "";
  els.form.hidden = true;
  els.newQuestion.hidden = true;
  entry.scrollIntoView({ behavior: "smooth", block: "start" });

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt, model: els.model.value,
        maxOutputTokens: Number(els.maxOutput.value), password: els.password.value, clientId,
      }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || `Error ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 2);
        if (!line.startsWith("data:")) continue;
        const ev = JSON.parse(line.slice(5));
        if (ev.queued) {
          answer.textContent = ev.eta
            ? `En fila: posición ${ev.queued}. Tiempo estimado: ${formatWait(ev.eta)}.`
            : `En fila: posición ${ev.queued}. Ya casi…`;
        }
        if (ev.started) answer.textContent = "";
        if (ev.text) { text += ev.text; paint(answer, text); }
        if (ev.error) throw new Error(ev.error);
        if (ev.done) record.info = showMeta(meta, ev);
      }
    }
    answer.classList.remove("loading");
    record.answer = text;
    entries.push(record);
    els.save.hidden = false;
    showForm(false);
  } catch (err) {
    if (answer._pending) cancelAnimationFrame(answer._pending);
    answer._pending = null;
    answer.classList.remove("loading");
    answer.classList.add("error");
    answer.textContent = err.message;
    // Si falló, deja la misma pregunta lista para reintentar.
    els.prompt.value = prompt;
    showForm(true);
  }
}

function formatWait(sec) {
  return sec < 60 ? `${sec} s` : `${Math.floor(sec / 60)} min ${sec % 60} s`;
}

function showMeta(el, { usage, finishReason, model, maxOutputTokens, budget, limitMode }) {
  const parts = [];
  const label = config.models.find((m) => m.id === model)?.label || model;
  if (model) {
    parts.push(limitMode === "combined"
      ? `${label}, ${budget} tokens por conversación (quedaban ${maxOutputTokens} para la respuesta)`
      : `${label}, máx. ${maxOutputTokens} tokens de salida`);
  }
  if (usage) parts.push(`Entrada: ${usage.input ?? "?"} tokens · Salida: ${usage.output ?? "?"} tokens`);
  if (finishReason === "MAX_TOKENS") parts.push("Respuesta cortada: se alcanzó el límite de salida.");
  else if (finishReason && finishReason !== "STOP") parts.push(`Fin: ${finishReason}`);
  el.textContent = parts.join(" — ");
  el.hidden = !parts.length;
  return el.textContent;
}

els.form.addEventListener("submit", ask);
els.newQuestion.addEventListener("click", () => {
  showForm(true);
  els.form.scrollIntoView({ behavior: "smooth", block: "center" });
});
// Descarga todas las preguntas y respuestas como un archivo Markdown.
function saveConversation() {
  if (!entries.length) return;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
  const lines = [
    "# Olimpiada Colombiana de Inteligencia Artificial",
    "",
    "Asistente IA de competencia · conversación guardada el " + now.toLocaleString("es-CO"),
    "",
    "> Cada pregunta se envió por separado: el asistente no tenía memoria de las anteriores.",
    "",
  ];
  entries.forEach((e, i) => {
    lines.push("---", "", `## Pregunta ${i + 1}`, "", `*${e.time.toLocaleTimeString("es-CO")}*`, "", e.prompt, "",
      "### Respuesta", "", e.answer, "");
    if (e.info) lines.push(`*${e.info}*`, "");
  });
  const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `conversacion-ia_${stamp}.md`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
els.save.addEventListener("click", saveConversation);

els.collapseAll.addEventListener("click", () => {
  for (const d of els.history.querySelectorAll("details.entry")) d.open = false;
});
els.expandAll.addEventListener("click", () => {
  for (const d of els.history.querySelectorAll("details.entry")) d.open = true;
});
els.prompt.addEventListener("input", updateCount);
els.prompt.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) els.form.requestSubmit();
});
loadConfig();
