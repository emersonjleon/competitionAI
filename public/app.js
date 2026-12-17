const $ = (id) => document.getElementById(id);
const els = {
  model: $("model"), maxOutput: $("maxOutput"), password: $("password"),
  pwWrap: $("pwWrap"), form: $("form"), prompt: $("prompt"), send: $("send"),
  reset: $("reset"), question: $("question"), answer: $("answer"),
  meta: $("meta"), count: $("count"), modeBadge: $("modeBadge"), limits: $("limits"), budgetLabel: $("budgetLabel"),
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

function setLocked(locked) {
  els.prompt.disabled = locked;
  els.prompt.hidden = locked;
  els.count.hidden = locked;
  els.send.hidden = locked;
  els.reset.hidden = !locked;
}

function reset() {
  els.question.hidden = els.answer.hidden = els.meta.hidden = true;
  els.answer.textContent = ""; els.answer.classList.remove("error");
  els.prompt.value = "";
  setLocked(false);
  updateCount();
  els.prompt.focus();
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

  els.question.textContent = prompt; els.question.hidden = false;
  els.answer.textContent = ""; els.answer.hidden = false;
  els.answer.classList.remove("error"); els.answer.classList.add("loading");
  els.meta.hidden = true;
  setLocked(true);
  els.reset.disabled = true;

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
          els.answer.textContent = ev.eta
            ? `En fila: posición ${ev.queued}. Tiempo estimado: ${formatWait(ev.eta)}.`
            : `En fila: posición ${ev.queued}. Ya casi…`;
        }
        if (ev.started) els.answer.textContent = "";
        if (ev.text) els.answer.textContent += ev.text;
        if (ev.error) throw new Error(ev.error);
        if (ev.done) showMeta(ev);
      }
    }
  } catch (err) {
    els.answer.classList.add("error");
    els.answer.textContent = err.message;
    // Si falló antes de responder, permite reintentar la misma pregunta.
    setLocked(false);
    els.prompt.value = prompt;
  } finally {
    els.answer.classList.remove("loading");
    els.reset.disabled = false;
  }
}

function formatWait(sec) {
  return sec < 60 ? `${sec} s` : `${Math.floor(sec / 60)} min ${sec % 60} s`;
}

function showMeta({ usage, finishReason, model, maxOutputTokens, budget, limitMode }) {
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
  els.meta.textContent = parts.join(" — ");
  els.meta.hidden = !parts.length;
}

els.form.addEventListener("submit", ask);
els.reset.addEventListener("click", reset);
els.prompt.addEventListener("input", updateCount);
els.prompt.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) els.form.requestSubmit();
});
loadConfig();
