const $ = (id) => document.getElementById(id);
let adminPassword = "";

async function call(update, extra = {}) {
  const res = await fetch("/api/admin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ adminPassword, update, ...extra }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `Error ${res.status}`);
  return j;
}

function render(cfg) {
  $("model").replaceChildren(...cfg.models.map((m) => new Option(m.label, m.id, false, m.id === cfg.model)));
  $("maxOutput").replaceChildren(...cfg.outputLimits.map((n) => new Option(`${n} tokens`, n, false, n === cfg.maxOutputTokens)));
  $("userRpm").value = cfg.userRpm;
  $("globalRpm").value = cfg.globalRpm;
  $("maxQueue").value = cfg.maxQueue;
  $("limitMode").value = cfg.limitMode;
  $("maxInputTokens").value = cfg.maxInputTokens;
  $("blockMinutes").value = cfg.blockMinutes;
  renderStatus(cfg);
  document.querySelector(`input[name=mode][value=${cfg.mode}]`).checked = true;
}

$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  adminPassword = $("adminPassword").value;
  try {
    render(await call());
    $("login").hidden = true;
    $("settings").hidden = false;
    $("statusPanel").hidden = false;
    setInterval(async () => renderStatus(await call().catch(() => null)), 5000);
  } catch (err) {
    $("loginMsg").textContent = err.message;
  }
});

$("settings").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("saveMsg");
  try {
    const cfg = await call({
      mode: document.querySelector("input[name=mode]:checked").value,
      model: $("model").value,
      maxOutputTokens: Number($("maxOutput").value),
      userRpm: Number($("userRpm").value),
      globalRpm: Number($("globalRpm").value),
      maxQueue: Number($("maxQueue").value),
      limitMode: $("limitMode").value,
      maxInputTokens: Number($("maxInputTokens").value),
      blockMinutes: Number($("blockMinutes").value),
    });
    render(cfg);
    msg.className = "ok";
    msg.textContent = cfg.mode === "test"
      ? "Guardado. Modo prueba activo para todos los usuarios."
      : "Guardado. Modo entrenamiento activo.";
  } catch (err) {
    msg.className = "error";
    msg.textContent = err.message;
  }
});

function renderStatus(cfg) {
  if (!cfg?.status) return;
  const st = cfg.status;
  $("status").textContent =
    `En fila: ${st.queued} · Enviadas a la API en el último minuto: ${st.lastMinute}` +
    `${cfg.globalRpm ? " / " + cfg.globalRpm : ""} · Usuarios bloqueados: ${st.blocked}`;
}

$("unblock").addEventListener("click", async () => {
  renderStatus(await call(undefined, { unblockAll: true }));
});
