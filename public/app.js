const $ = (id) => document.getElementById(id);
const els = {
  model: $("model"), maxOutput: $("maxOutput"), password: $("password"),
  pwWrap: $("pwWrap"), form: $("form"), prompt: $("prompt"), send: $("send"),
  history: $("history"), historyTools: $("historyTools"), newQuestion: $("newQuestion"),
  collapseAll: $("collapseAll"), expandAll: $("expandAll"), count: $("count"), modeBadge: $("modeBadge"), limits: $("limits"), budgetLabel: $("budgetLabel"),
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
  answer.className = "bubble ai loading";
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
        if (ev.text) answer.textContent += ev.text;
        if (ev.error) throw new Error(ev.error);
        if (ev.done) showMeta(meta, ev);
      }
    }
    answer.classList.remove("loading");
    showForm(false);
  } catch (err) {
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
}

els.form.addEventListener("submit", ask);
els.newQuestion.addEventListener("click", () => {
  showForm(true);
  els.form.scrollIntoView({ behavior: "smooth", block: "center" });
});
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
