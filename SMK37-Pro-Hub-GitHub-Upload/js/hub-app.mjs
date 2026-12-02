// SPDX-License-Identifier: GPL-3.0-only
// SMK-37 Pro Personal Firmware Hub v2.0 — UI controller, search, favorites & smart detection.

import { parseAndValidateSmkProPackage } from "./smk-pkg.mjs";
import { SmkHubUpdater, isOtaIdentity } from "./smk-transport.mjs";
import { BackupConnection, captureBackup } from "./fm1backup.js";

const $ = (id) => document.getElementById(id);
const FAV_KEY = "smk37_hub_favorites_v2";
const LAST_FW_KEY = "smk37_hub_last_installed_id";

function loadFavorites() {
  try {
    const arr = JSON.parse(localStorage.getItem(FAV_KEY) || "[]");
    if (Array.isArray(arr) && arr.length) return new Set(arr);
  } catch (_) {}
  // Sensible starter favorites for a jazz / trumpet player (user can toggle freely!)
  return new Set(["stock-v016", "erik37", "frodhes", "b3organ", "polly", "noterush37", "jazzy-trumpet"]);
}

function saveFavorites(set) {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify([...set]));
  } catch (_) {}
}

function fold(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

const state = {
  manifest: null,
  access: null,
  detected: null, // { id, name, input, output, inOtaMode }
  busy: false,
  filter: "todos",
  query: "",
  favorites: loadFavorites(),
  customFile: null, // { fileName, pkg }
};

function nowTime() {
  return new Date().toLocaleTimeString("pt-BR", { hour12: false });
}

function log(msg, level = "info") {
  const el = $("logBox");
  const line = document.createElement("div");
  line.className = `log-line log-${level}`;
  line.textContent = `[${nowTime()}] ${msg}`;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}

function setProgress(pct, label, sub = "") {
  const wrap = $("progressPanel");
  wrap.classList.remove("hidden");
  $("progressFill").style.width = `${Math.max(0, Math.min(100, pct))}%`;
  $("progressPct").textContent = `${Math.round(pct)}%`;
  $("progressTitle").textContent = label;
  $("progressSub").textContent = sub;
}

function hideProgress() {
  $("progressPanel").classList.add("hidden");
}

function setBusy(flag) {
  state.busy = flag;
  document.querySelectorAll("button.js-lock").forEach((b) => {
    b.disabled = flag;
  });
  $("customFileInput").disabled = flag;
}

async function ensureMidiAccess(forceFresh = false) {
  if (!navigator.requestMIDIAccess) {
    throw new Error(
      "Seu navegador não suporta Web MIDI. Abra o Hub no Google Chrome ou Microsoft Edge no Windows."
    );
  }
  if (!state.access || forceFresh) {
    state.access = await navigator.requestMIDIAccess({ sysex: true });
  }
  return state.access;
}

function findMatchingCatalogItem(productText, portName = "") {
  if (!state.manifest || !productText) return null;
  const candidates = state.manifest.firmwares.filter((f) => f.product === productText);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  // Disambiguate shared generic product IDs (e.g. _900, _700, _800, _953) using USB port name first
  if (portName) {
    for (const c of candidates) {
      if (c.portHint && new RegExp(c.portHint, "i").test(portName)) return c;
    }
  }
  // Next check the last firmware installed from this Hub if its product ID matches
  try {
    const lastId = localStorage.getItem(LAST_FW_KEY);
    if (lastId) {
      const remembered = candidates.find((c) => c.id === lastId);
      if (remembered) return remembered;
    }
  } catch (_) {}
  return null;
}

function renderDeviceBanner() {
  const banner = $("deviceStatus");
  const dot = $("statusDot");
  const title = $("statusTitle");
  const detail = $("statusDetail");
  const backupBtn = $("btnBackupJazzy");

  if (!state.detected) {
    banner.dataset.state = "idle";
    dot.className = "dot dot-idle";
    title.textContent = "Teclado ainda não detectado";
    detail.textContent =
      "Conecte o M-VAVE SMK-37 Pro pelo cabo USB (feche o REAPER antes) e clique em Detectar Teclado.";
    backupBtn.classList.add("hidden");
    return;
  }

  const { id, name, inOtaMode } = state.detected;
  if (inOtaMode) {
    banner.dataset.state = "ota";
    dot.className = "dot dot-warn";
    title.textContent = `Modo Atualização / Resgate (${id.text})`;
    detail.textContent = `Porta: ${name} · O teclado está aguardando um firmware. Clique em "Instalar" em qualquer card abaixo para concluir com segurança!`;
    backupBtn.classList.add("hidden");
    return;
  }

  const match = findMatchingCatalogItem(id.text, name);
  banner.dataset.state = "connected";
  dot.className = "dot dot-ok";
  title.textContent = match
    ? `Conectado: ${match.name} (${id.text})`
    : `SMK-37 Pro Conectado (${id.text})`;
  detail.textContent = `Porta MIDI: ${name} · Modelo verificado: SMK-37 Pro · Pronto para trocar de firmware em ~35 s.`;

  if (id.text === "SMK-37 Pro_9748028" || /^SMK-37 Pro_974802\d$/.test(id.text)) {
    backupBtn.classList.remove("hidden");
  } else {
    backupBtn.classList.add("hidden");
  }
}

function matchesSearch(fw, qFold) {
  if (!qFold) return true;
  const hay = fold(
    [fw.name, fw.subtitle, fw.badge, fw.summary, fw.author, fw.keywords, fw.product, ...(fw.highlights || [])].join(" ")
  );
  return qFold.split(/\s+/).filter(Boolean).every((tok) => hay.includes(tok));
}

function renderFilterBar() {
  const bar = $("filterBar");
  bar.innerHTML = "";
  const cats = state.manifest.categories || [];
  for (const cat of cats) {
    let count;
    if (cat.id === "todos") count = state.manifest.firmwares.length;
    else if (cat.id === "favoritos") count = state.manifest.firmwares.filter((f) => state.favorites.has(f.id)).length;
    else count = state.manifest.firmwares.filter((f) => f.category === cat.id).length;

    const btn = document.createElement("button");
    btn.className = `filter-btn${state.filter === cat.id ? " active" : ""}`;
    btn.dataset.cat = cat.id;
    btn.textContent = `${cat.label} (${count})`;
    btn.addEventListener("click", () => {
      state.filter = cat.id;
      renderFilterBar();
      renderCards();
    });
    bar.appendChild(btn);
  }
}

function renderCards() {
  const grid = $("firmwareGrid");
  grid.innerHTML = "";
  const installedMatch =
    state.detected && !state.detected.inOtaMode
      ? findMatchingCatalogItem(state.detected.id.text, state.detected.name)
      : null;
  const qFold = fold(state.query.trim());

  const list = state.manifest.firmwares.filter((f) => {
    if (state.filter === "favoritos" && !state.favorites.has(f.id)) return false;
    if (state.filter !== "todos" && state.filter !== "favoritos" && f.category !== state.filter) return false;
    return matchesSearch(f, qFold);
  });

  $("resultCount").textContent =
    list.length === state.manifest.firmwares.length
      ? `${list.length} firmwares verificados para SMK-37 Pro`
      : `Mostrando ${list.length} de ${state.manifest.firmwares.length} firmwares`;

  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "Nenhum firmware encontrado com esse filtro/busca. Limpe a pesquisa ou troque a categoria.";
    grid.appendChild(empty);
    return;
  }

  for (const fw of list) {
    const isInstalled = installedMatch && installedMatch.id === fw.id;
    const isFav = state.favorites.has(fw.id);
    const card = document.createElement("article");
    card.className = `fw-card${isInstalled ? " is-installed" : ""}`;
    card.style.setProperty("--accent", fw.accent || "#f59e0b");

    const highlightsHtml = fw.highlights.map((h) => `<li>${escapeHtml(h)}</li>`).join("");
    const linksHtml = (fw.links || [])
      .map(
        (l) =>
          `<a class="ext-link" href="${escapeAttr(l.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(l.label)} ↗</a>`
      )
      .join("");

    card.innerHTML = `
      <div class="fw-top">
        <span class="fw-badge">${escapeHtml(fw.badge)}</span>
        <div class="fw-top-right">
          ${isInstalled ? '<span class="installed-pill">● INSTALADO</span>' : `<span class="fw-ver">v${escapeHtml(fw.version)}</span>`}
          <button class="fav-btn${isFav ? " is-fav" : ""}" title="${isFav ? "Remover dos favoritos" : "Adicionar aos favoritos"}" aria-label="Favoritar">${isFav ? "★" : "☆"}</button>
        </div>
      </div>
      <h3 class="fw-name">${escapeHtml(fw.name)}</h3>
      <p class="fw-sub">${escapeHtml(fw.subtitle)}</p>
      <p class="fw-desc">${escapeHtml(fw.summary)}</p>
      <ul class="fw-highlights">${highlightsHtml}</ul>
      <details class="fw-details">
        <summary>Controles, dicas &amp; detalhes técnicos</summary>
        <p class="fw-controls">${escapeHtml(fw.controls)}</p>
        <div class="fw-tech">
          <span>ID: <code>${escapeHtml(fw.product)}</code></span>
          <span>Tamanho: ${(fw.bytes / 1024).toFixed(0)} KB</span>
          <span>Autor: ${escapeHtml(fw.author)}</span>
        </div>
      </details>
      <div class="fw-footer">
        <div class="fw-links">${linksHtml}</div>
        <button class="btn btn-install js-lock" data-fw-id="${escapeAttr(fw.id)}" ${state.busy ? "disabled" : ""}>
          ${isInstalled ? "Reinstalar" : "Instalar no Teclado"}
        </button>
      </div>
    `;

    card.querySelector(".fav-btn").addEventListener("click", () => {
      if (state.favorites.has(fw.id)) state.favorites.delete(fw.id);
      else state.favorites.add(fw.id);
      saveFavorites(state.favorites);
      renderFilterBar();
      renderCards();
    });
    card.querySelector(".btn-install").addEventListener("click", () => installCatalogFirmware(fw));
    grid.appendChild(card);
  }
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, "&#39;");
}

async function detectDevice(silent = false) {
  if (state.busy) return;
  setBusy(true);
  try {
    if (!silent) log("Solicitando acesso Web MIDI (SysEx) e procurando SMK-37 Pro...");
    const access = await ensureMidiAccess(true);
    const updater = new SmkHubUpdater(access, (m) => log(m));
    try {
      const info = await updater.detect();
      state.detected = info;
      const match = findMatchingCatalogItem(info.id.text, info.name);
      log(
        info.inOtaMode
          ? `SMK-37 Pro encontrado em MODO ATUALIZAÇÃO (${info.id.text}) na porta "${info.name}".`
          : `SMK-37 Pro detectado: ${match ? match.name + " · " : ""}${info.id.text} (porta: "${info.name}").`,
        "ok"
      );
    } finally {
      updater.close();
    }
  } catch (err) {
    state.detected = null;
    log(`Detecção: ${err.message}`, "err");
  } finally {
    renderDeviceBanner();
    renderCards();
    setBusy(false);
  }
}

async function backupJazzyArchive() {
  if (state.busy) return;
  setBusy(true);
  try {
    log("Preparando backup musical do JAZZY OS...");
    const access = await ensureMidiAccess(true);
    const updater = new SmkHubUpdater(access, (m) => log(m));
    let dev;
    try {
      dev = await updater.detect();
    } finally {
      updater.close();
    }
    if (dev.inOtaMode || !/^SMK-37 Pro_974802\d$/.test(dev.id.text)) {
      throw new Error("O backup musical só funciona enquanto o JAZZY OS estiver rodando normalmente no teclado.");
    }
    setProgress(15, "Lendo músicas e presets do JAZZY OS...", "Não desconecte o cabo USB.");
    const conn = new BackupConnection(dev.input, dev.output);
    let archive;
    try {
      const infoBody = await conn.request([1, []], { timeout: 3000, retries: 2 });
      const z = infoBody.indexOf(0);
      const fwName = z > 0 ? String.fromCharCode(...infoBody.slice(0, z)) : "JAZZY";
      archive = await captureBackup(
        (req, opt) => conn.request(req, opt),
        fwName,
        (done, total) => {
          const pct = total ? Math.round((done / total) * 100) : 50;
          setProgress(pct, "Fazendo backup do JAZZY OS...", `${done}/${total} blocos`);
        },
        { complete: true }
      );
    } finally {
      conn.close();
    }
    const blob = new Blob([JSON.stringify(archive, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `backup-jazzy-smk37-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setProgress(100, "Backup salvo com sucesso!", a.download);
    log(`Backup musical do JAZZY salvo em ${a.download}.`, "ok");
  } catch (err) {
    log(`Erro no backup: ${err.message}`, "err");
    alert(`Não foi possível fazer o backup:\n\n${err.message}`);
  } finally {
    setBusy(false);
  }
}

async function runInstallFlow(label, pkg, catalogId = null) {
  if (state.busy) return;
  const confirmMsg =
    `Instalar "${label}" (${pkg.product}) no seu M-VAVE SMK-37 Pro?\n\n` +
    `• Leva cerca de 35 segundos.\n` +
    `• Mantenha o cabo USB firme e esta aba aberta até concluir.\n` +
    `• Seus dados de calibração de fábrica das teclas/pads são protegidos.\n\n` +
    `Deseja iniciar agora?`;
  if (!confirm(confirmMsg)) return;

  setBusy(true);
  setProgress(5, `Preparando ${label}...`, "Validando pacote e conectando ao SMK-37 Pro");
  log(`Iniciando instalação de "${label}" (${pkg.product}, ${pkg.blocks} blocos, SHA-256 ${pkg.sha256.slice(0, 12)}...).`);

  let updater = null;
  try {
    const access = await ensureMidiAccess(true);
    updater = new SmkHubUpdater(access, (m) => log(m), {
      refresh: () => navigator.requestMIDIAccess({ sysex: true }),
    });

    const result = await updater.installPackage(pkg, (phase, count, meta = {}) => {
      if (phase === "start") {
        setProgress(10, "Etapa 1/4 · Preparando o teclado...", `Firmware atual: ${count}`);
        log(`Etapa 1/4: enviando comando de atualização para ${count}...`);
      } else if (phase === "stage") {
        const pct = Math.min(24, 10 + Math.round(count / 3));
        setProgress(pct, "Etapa 1/4 · Verificando e preparando loader...", `${count} blocos lidos`);
      } else if (phase === "loader") {
        setProgress(28, "Etapa 2/4 · Entrando em modo atualização...", "O teclado vai reiniciar no loader OTA (aguarde ~5 s)");
        log("Etapa 2/4: aguardando o SMK-37 Pro entrar em modo atualização (ota-SMK-37 Pro)...");
      } else if (phase === "write") {
        const pct = meta.pct ?? 0;
        const bar = 30 + Math.round(pct * 0.62);
        setProgress(bar, `Etapa 3/4 · Gravando ${label}... (${pct}%)`, "NÃO desconecte o cabo USB!");
        if (count === 0) log(`Etapa 3/4: gravando ${label} na memória flash...`);
      } else if (phase === "reboot") {
        setProgress(95, "Etapa 4/4 · Reiniciando e confirmando...", "Aguardando o novo firmware responder");
        log("Etapa 4/4: gravação finalizada! Aguardando o SMK-37 Pro reiniciar...");
      } else if (phase === "done") {
        setProgress(100, `Concluído! ${label} instalado!`, `Identidade confirmada: ${count}`);
      }
    });

    if (catalogId) {
      try { localStorage.setItem(LAST_FW_KEY, catalogId); } catch (_) {}
    } else {
      try { localStorage.removeItem(LAST_FW_KEY); } catch (_) {}
    }

    state.detected = {
      id: result.id,
      name: result.name,
      inOtaMode: isOtaIdentity(result.id),
    };
    log(`SUCESSO! "${label}" instalado e confirmado (${result.id.text} em "${result.name}").`, "ok");
  } catch (err) {
    log(`ERRO: ${err.message}`, "err");
    setProgress(0, "Instalação interrompida", err.message);
    alert(`A instalação parou:\n\n${err.message}`);
  } finally {
    if (updater) updater.close();
    renderDeviceBanner();
    renderCards();
    setBusy(false);
  }
}

async function installCatalogFirmware(fw) {
  if (state.busy) return;
  setBusy(true);
  try {
    setProgress(3, `Carregando ${fw.name}...`, "Verificando integridade SHA-256 e CRCs");
    log(`Carregando ${fw.file}...`);
    let resp = await fetch(fw.file);
    if (!resp.ok && fw.remoteUrl) {
      log(`Buscando arquivo oficial verificado na origem (${fw.remoteUrl})...`);
      resp = await fetch(fw.remoteUrl);
    }
    if (!resp.ok) throw new Error(`Não foi possível baixar ${fw.file} (HTTP ${resp.status}).`);
    const buf = await resp.arrayBuffer();
    const pkg = await parseAndValidateSmkProPackage(new Uint8Array(buf), {
      product: fw.product,
      bytes: fw.bytes,
      sha256: fw.sha256,
    });
    log(`Integridade OK: ${pkg.product} · ${pkg.blocks} blocos · flash.bin 0x${pkg.info.flashLen.toString(16)} · CRC verificado.`, "ok");
    setBusy(false);
    await runInstallFlow(fw.name, pkg, fw.id);
  } catch (err) {
    hideProgress();
    log(`Validação falhou para ${fw.name}: ${err.message}`, "err");
    alert(err.message);
    setBusy(false);
  }
}

async function handleCustomFile(file) {
  if (!file) return;
  const infoBox = $("customFileInfo");
  const btn = $("btnInstallCustom");
  state.customFile = null;
  btn.disabled = true;
  infoBox.className = "custom-info";
  infoBox.textContent = `Validando "${file.name}"...`;

  try {
    const buf = await file.arrayBuffer();
    const pkg = await parseAndValidateSmkProPackage(new Uint8Array(buf));
    state.customFile = { fileName: file.name, pkg };
    infoBox.className = "custom-info ok";
    infoBox.innerHTML =
      `<strong>Arquivo validado para SMK-37 Pro!</strong><br>` +
      `Identidade: <code>${escapeHtml(pkg.product)}</code> · ` +
      `Blocos: ${pkg.blocks} · ` +
      `Flash: 0x${pkg.info.flashLen.toString(16)} · ` +
      `Loader: ${pkg.info.officialLoader ? "Oficial M-VAVE" : "Felucca Seguro"} · ` +
      `SHA-256: <code>${pkg.sha256.slice(0, 12)}…</code>`;
    btn.disabled = state.busy;
    log(`Arquivo personalizado validado: ${file.name} (${pkg.product}).`, "ok");
  } catch (err) {
    infoBox.className = "custom-info err";
    infoBox.textContent = err.message;
    log(`Arquivo personalizado recusado (${file.name}): ${err.message}`, "err");
  }
}

function setupDropzone() {
  const drop = $("dropZone");
  const input = $("customFileInput");
  drop.addEventListener("click", () => { if (!state.busy) input.click(); });
  input.addEventListener("change", (e) => handleCustomFile(e.target.files[0]));
  drop.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("drag-over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("drag-over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("drag-over");
    if (!state.busy && e.dataTransfer.files[0]) {
      handleCustomFile(e.dataTransfer.files[0]);
    }
  });

  $("btnInstallCustom").addEventListener("click", () => {
    if (state.customFile) {
      runInstallFlow(state.customFile.fileName, state.customFile.pkg, null);
    }
  });
}

async function init() {
  log("Hub Pessoal SMK-37 Pro v2.0 iniciado. Carregando catálogo offline...");
  try {
    const resp = await fetch("hub-manifest.json");
    if (!resp.ok) throw new Error(`Falha ao ler hub-manifest.json (HTTP ${resp.status})`);
    state.manifest = await resp.json();
    log(`${state.manifest.firmwares.length} firmwares verificados carregados offline (exclusivos para SMK-37 Pro).`, "ok");
  } catch (err) {
    log(`Erro crítico ao carregar catálogo: ${err.message}`, "err");
    return;
  }

  $("btnDetect").addEventListener("click", () => detectDevice(false));
  $("btnBackupJazzy").addEventListener("click", backupJazzyArchive);
  $("btnClearLog").addEventListener("click", () => { $("logBox").innerHTML = ""; });
  $("searchInput").addEventListener("input", (e) => {
    state.query = e.target.value;
    renderCards();
  });
  setupDropzone();
  renderDeviceBanner();
  renderFilterBar();
  renderCards();

  if (!navigator.requestMIDIAccess) {
    log("AVISO: Web MIDI não disponível neste navegador. Use Google Chrome ou Microsoft Edge.", "err");
  }
}

init();
