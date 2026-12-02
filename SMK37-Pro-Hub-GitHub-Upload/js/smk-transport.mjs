// SPDX-License-Identifier: GPL-3.0-only
// Universal SMK-37 Pro Web MIDI discovery & 2-stage OTA flasher.
// Combines Felucca/Hügelton Instruments robust timing/retry transport with fm1-dock WinMM port pairing & add-on check.

import { SMK_PRO_MODEL, buildStage1Image } from "./smk-pkg.mjs";

const HS_QUERY = [0xF0, 0x00, 0x32, 0x45, 0x00, 0x00, 0x00, 0x40, 0x7F, 0xF7];
const UPGRADE = [0xF0, 0x22, 0x24, 0x35, 0x7F, 0xF7];
const MAXDATA = 512;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const isOtaIdentity = (id) => !!id && /^ota-/i.test(id.model || "");
export const isSmkProIdentity = (id) =>
  !!id && (id.model === SMK_PRO_MODEL || id.model === "ota-" + SMK_PRO_MODEL);

export const UPDATE_TIMES = {
  portOpen: 5000,
  openSettle: 250,
  reply: 10,
  stageMax: 600000,
  writeMax: 1800000,
  progress1: 30000,
  progress2: 120000,
  hs: 1000,
  hsTries: 2,
  findTries: 2,
  backoff: 350,
  settle1: 2000,
  idle1: 12000,
  upgradeTries: 3,
  loaderSettle: 3000,
  loader: 90000,
  settle2: 2000,
  idle2: 180000,
  back: 90000,
  poll: 1000,
  refreshEvery: 5,
};

// Broad matching for every SMK-37 Pro firmware USB MIDI port name (all 26 bundled firmwares + OTA)
export const LOOKS_OURS =
  /smk[ -]?37|rhythmer|jazzy|fm1-dock|fm[ -]?1|felucca|frodhes|b3organ|setbfree|polly|sloop|snoop|obervave|erik37|noterush|choralroot|skiff|duell|fmini|frasil|orgigs|synthesthetic|fmel|fomni|melodee|orbit|x0x|amb-?1|zen-?1|dub-?1|vector37|dinghy|jiant|starry|m-?vave|cuvave|sinco|composite|ota|usb[- ]?midi|usb[- ]?audio|midi ?device|audio ?device/i;

export const NOT_DEVICE =
  /\biac\b|gs wavetable|microsoft|midi through|virtual|network|session|loopmidi|logic pro/i;

const WRAP = /^MIDI(?:IN|OUT)\d*\s*\((.*?)\)?$/i;

export function portKey(name) {
  let s = String(name || "").trim();
  for (let k = 0; k < 2; k++) {
    s = s.replace(/^\d+\s*-\s*/, "");
    const m = WRAP.exec(s);
    if (m) s = m[1];
  }
  s = s
    .replace(/\s*\[\d+\]$/, "")
    .replace(/\s+(?:in|out|input|output)(?:\s*\d+)?$/i, "")
    .replace(/\s+\d+$/, "");
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

const nearKey = (a, b) =>
  a !== b && Math.min(a.length, b.length) >= 6 && (a.startsWith(b) || b.startsWith(a));

export function pairPorts(inputsMap, outputsMap) {
  const ins = [...inputsMap.values()].filter((p) => p.state !== "disconnected");
  const outs = [...outputsMap.values()].filter((p) => p.state !== "disconnected");
  const used = new Set();
  const pairs = [];
  const add = (input, output, guess = false) => {
    pairs.push({
      input,
      output,
      name: input.name === output.name ? input.name : `${input.name} / ${output.name}`,
      guess,
    });
    if (!guess) {
      used.add(input);
      used.add(output);
    }
  };

  for (const match of [
    (i, o) => i.name === o.name,
    (i, o) => portKey(i.name) === portKey(o.name),
    (i, o) => nearKey(portKey(i.name), portKey(o.name)),
  ]) {
    for (const i of ins) {
      if (used.has(i)) continue;
      const o = outs.find((x) => !used.has(x) && match(i, x));
      if (o) add(i, o, false);
    }
  }

  const restIn = ins.filter((i) => !used.has(i));
  const restOut = outs.filter((o) => !used.has(o));
  for (const i of restIn) {
    for (const o of restOut) {
      add(i, o, true);
    }
  }

  const looks = (p) => LOOKS_OURS.test(p.input.name || "") || LOOKS_OURS.test(p.output.name || "");
  const rank = (p) => (looks(p) ? 2 : 0) + (p.guess ? 0 : 1);
  return pairs
    .map((p, idx) => [p, idx])
    .sort((a, b) => rank(b[0]) - rank(a[0]) || a[1] - b[1])
    .map(([p]) => p);
}

export function fail(code, message, detail = "") {
  const err = new Error(message);
  err.code = code;
  err.detail = detail;
  return err;
}

async function bounded(promise, ms, code = "porttimeout") {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              fail(
                code,
                "Tempo esgotado ao abrir a porta MIDI. Feche o REAPER ou outros programas de áudio/MIDI e tente novamente."
              )
            ),
          ms
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function pack7(data) {
  const out = [];
  let acc = 0;
  let nb = 0;
  for (const b of data) {
    acc |= b << nb;
    nb += 8;
    while (nb >= 7) {
      out.push(acc & 0x7F);
      acc >>>= 7;
      nb -= 7;
    }
  }
  if (nb) out.push(acc & 0x7F);
  return out;
}

export function unpack7(s) {
  const out = [];
  let acc = 0;
  let nb = 0;
  for (const b of s) {
    acc |= (b & 0x7F) << nb;
    nb += 7;
    while (nb >= 8) {
      out.push(acc & 0xFF);
      acc >>>= 8;
      nb -= 8;
    }
  }
  return out;
}

function buildResponse(addr, data, fl = 0) {
  const len = data.length;
  const body = [
    0x00, 0x59, 0x30,
    (len + 8) & 0xFF, ((len + 8) >> 8) & 0xFF, 0,
    fl,
    addr & 0xFF, (addr >>> 8) & 0xFF, (addr >>> 16) & 0xFF, (addr >>> 24) & 0xFF,
    len & 0xFF, (len >> 8) & 0xFF, 0,
    ...data,
  ];
  let sum = 0;
  for (let i = 6; i < body.length; i++) sum += body[i];
  body.push(~sum & 0xFF);
  return [0xF0, ...pack7(body), 0xF7];
}

function parseRequest(pkt) {
  if (pkt[0] !== 0xF0 || pkt[pkt.length - 1] !== 0xF7) return null;
  const u = unpack7(pkt.slice(1, -1));
  if (u.length !== 15 || u[0] !== 0 || u[1] !== 0x59 || u[2] !== 0x30) return null;
  let sum = 0;
  for (let i = 6; i < 14; i++) sum += u[i];
  if ((~sum & 0xFF) !== u[14]) return null;
  return {
    fl: u[6],
    addr: (u[7] | (u[8] << 8) | (u[9] << 16) | (u[10] << 24)) >>> 0,
    len: u[11] | (u[12] << 8) | (u[13] << 16),
  };
}

export function parseIdentity(pkt) {
  if (!pkt || pkt[0] !== 0xF0 || pkt[pkt.length - 1] !== 0xF7) return null;
  const d = unpack7(pkt.slice(1, -1));
  if (d.length !== 34 || d[0] !== 0 || d[1] !== 0x59 || d[2] !== 0x11) return null;
  const txt = String.fromCharCode(...d.slice(6, 33)).replace(/\0+$/, "");
  const m = /^([^_]+)_(\d+)$/.exec(txt);
  if (m) return { text: txt, model: m[1], version: parseInt(m[2], 10) };
  return /^[\x20-\x7E]+$/.test(txt) ? { text: txt, model: txt.split("_")[0], version: NaN } : null;
}

class MidiLink {
  constructor(input, output) {
    this.input = input;
    this.output = output;
    this.q = [];
    this.waiter = null;
    this.overflow = false;
    input.onmidimessage = (ev) => {
      if (ev.data[0] !== 0xF0) return;
      if (this.q.length >= 128) {
        this.overflow = true;
      } else {
        this.q.push(Array.from(ev.data));
      }
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w();
      }
    };
  }
  get lost() {
    return this.input.state === "disconnected" || this.output.state === "disconnected";
  }
  send(bytes) {
    try {
      this.output.send(bytes);
      return true;
    } catch (_) {
      return false;
    }
  }
  drain() {
    this.q.length = 0;
  }
  async read(ms) {
    if (this.overflow) {
      throw fail("overflow", "Muitas mensagens MIDI pendentes. Pare a reprodução no teclado e feche outros apps MIDI.");
    }
    if (!this.q.length) {
      let tm;
      await Promise.race([
        new Promise((r) => { this.waiter = r; }),
        new Promise((r) => { tm = setTimeout(r, Math.max(1, ms)); }),
      ]);
      clearTimeout(tm);
      this.waiter = null;
    }
    return this.q.shift() || null;
  }
  close() {
    this.input.onmidimessage = null;
  }
}

async function handshake(link, tries = 2, ms = 1000) {
  link.drain();
  for (let t = 0; t < tries; t++) {
    if (!link.send(HS_QUERY)) return null;
    const end = Date.now() + ms * (1 + t * 0.5);
    while (Date.now() < end) {
      const pkt = await link.read(end - Date.now());
      if (!pkt) break;
      const id = parseIdentity(pkt);
      if (id) return id;
    }
  }
  return null;
}

export class SmkHubUpdater {
  constructor(access, log, opts = {}) {
    this.access = access;
    this.log = log || (() => {});
    this.t = { ...UPDATE_TIMES, ...(opts.times || {}) };
    this.refresh = opts.refresh || null;
    this.busy = new Set();
    this.opened = new Set();
  }

  async openPort(port) {
    if (typeof port.open !== "function") return true;
    this.opened.add(port);
    let timedOut = false;
    const p = port.open();
    p.then(() => { if (timedOut) port.close?.().catch(() => {}); }, () => {});
    try {
      await bounded(p, this.t.portOpen);
      return true;
    } catch (_) {
      timedOut = true;
      this.busy.add(port.name || "?");
      return false;
    }
  }

  async probePair(input, output, filter) {
    if (!(await this.openPort(input)) || !(await this.openPort(output))) return null;
    const link = new MidiLink(input, output);
    await sleep(this.t.openSettle);
    const id = await handshake(link, this.t.hsTries, this.t.hs);
    if (id && (!filter || filter(id))) {
      return {
        link,
        id,
        name: input.name === output.name ? input.name : `${input.name} / ${output.name}`,
      };
    }
    link.close();
    return null;
  }

  async find(filter = isSmkProIdentity, { tries = 1, wide = true } = {}) {
    for (let k = 0; k < tries; k++) {
      if (k) await sleep(this.t.backoff * (k + 1));
      this.busy = new Set();
      const pairs = pairPorts(this.access.inputs, this.access.outputs);

      // 1) Matched pairs that look like our device
      for (const p of pairs) {
        if (p.guess) continue;
        if (NOT_DEVICE.test(p.input.name || "") || NOT_DEVICE.test(p.output.name || "")) continue;
        const looks = LOOKS_OURS.test(p.input.name || "") || LOOKS_OURS.test(p.output.name || "");
        if (!looks && !wide) continue;
        const dev = await this.probePair(p.input, p.output, filter);
        if (dev) return dev;
      }

      // 2) Fallback: unpaired ports (e.g. odd Windows naming)
      const guesses = pairs.filter(
        (p) =>
          p.guess &&
          !NOT_DEVICE.test(p.input.name || "") &&
          !NOT_DEVICE.test(p.output.name || "")
      );
      if (guesses.length) {
        const dev = await this.crossProbe(guesses, filter);
        if (dev) return dev;
      }
    }
    return null;
  }

  async crossProbe(guesses, filter) {
    const ins = [...new Set(guesses.map((g) => g.input))];
    const outs = [...new Set(guesses.map((g) => g.output))];
    const heard = [];
    const ears = [];
    const stop = () => {
      ears.forEach((i) => { i.onmidimessage = null; });
      ears.length = 0;
    };
    for (const i of ins) {
      if (!(await this.openPort(i))) continue;
      i.onmidimessage = (ev) => {
        if (ev.data[0] === 0xF0) heard.push([i, Array.from(ev.data)]);
      };
      ears.push(i);
    }
    try {
      for (const o of outs) {
        if (!ears.length) break;
        if (!(await this.openPort(o))) continue;
        heard.length = 0;
        try { o.send(HS_QUERY); } catch (_) { continue; }
        const end = Date.now() + 750;
        while (Date.now() < end) {
          await sleep(25);
          const hit = heard
            .map(([i, pkt]) => [i, parseIdentity(pkt)])
            .find(([, id]) => id && (!filter || filter(id)));
          if (hit) {
            const [i, id] = hit;
            stop();
            return { link: new MidiLink(i, o), id, name: `${i.name} / ${o.name}` };
          }
        }
      }
    } finally {
      stop();
    }
    return null;
  }

  missingError() {
    if (this.busy.size) {
      return fail(
        "busy",
        `A porta MIDI (${[...this.busy].join(", ")}) está ocupada por outro programa (REAPER, outra aba ou app da M-VAVE). Feche-o e tente novamente.`,
        [...this.busy].join(", ")
      );
    }
    return fail(
      "notfound",
      "Nenhum SMK-37 Pro encontrado. Verifique se o teclado está ligado com cabo USB de dados e se o REAPER está fechado."
    );
  }

  async waitFor(filter, ms) {
    const end = Date.now() + ms;
    for (let n = 1; Date.now() < end; n++) {
      const dev = await this.find(filter, { tries: 1, wide: true });
      if (dev) return dev;
      if (this.refresh && (n === 1 || n % this.t.refreshEvery === 0)) {
        try {
          const fresh = await bounded(this.refresh(), Math.min(this.t.portOpen, Math.max(500, end - Date.now())), "refresh");
          if (fresh) {
            this.access = fresh;
            this.log("Lista de portas Web MIDI atualizada.");
          }
        } catch (_) {}
      }
      await sleep(Math.min(this.t.poll, Math.max(0, end - Date.now())));
    }
    return null;
  }

  close() {
    for (const p of this.opened) {
      p.onmidimessage = null;
      try { p.close?.().catch(() => {}); } catch (_) {}
    }
    this.opened.clear();
  }

  async serve(link, image, finishAddr, idleMs, onProgress, phase = "stage") {
    let served = 0;
    let last = Date.now();
    let progress = last;
    const started = last;
    const seen = new Set();
    const maxMs = phase === "write" ? this.t.writeMax : this.t.stageMax;
    const stallMs = phase === "write" ? this.t.progress2 : this.t.progress1;
    const res = (reason, lost = false) => ({ served, finished: false, lost, reason });

    for (;;) {
      const now = Date.now();
      if (now - started >= maxMs) return res("phase-timeout");
      if (now - last >= idleMs) return res("request-timeout");
      if (seen.size && now - progress >= stallMs) return res("stalled");
      if (link.lost) return res("disconnected", true);

      const pkt = await link.read(Math.min(1000, idleMs, maxMs - (now - started)));
      if (!pkt) continue;
      const r = parseRequest(pkt);
      if (!r) continue;
      last = Date.now();

      // fm1-dock add-on overlap refusal (ota.c ota_keep_check)
      if (r.addr === 0xF2000000) {
        link.send(buildResponse(r.addr, new Array(r.len).fill(0)));
        throw fail(
          phase === "write" ? "addonsota" : "addons",
          "O fm1-dock recusou a troca porque há módulos extras (add-ons) ocupando a memória do novo firmware. Abra a página de módulos do fm1-dock, remova os módulos extras e tente novamente."
        );
      }

      if (r.addr === 0xE0000000 || r.addr === 0xF0000000) {
        if (!link.send(buildResponse(r.addr, [...new TextEncoder().encode("success"), 0]))) {
          return res("finish-ack-failed", true);
        }
        if (r.addr === finishAddr) return { served, finished: true };
        continue;
      }

      if (!r.len || r.len > MAXDATA || r.addr + r.len > image.length) {
        throw fail("badreq", `Pedido fora do pacote: 0x${r.addr.toString(16)}+${r.len}`);
      }

      const key = `${r.addr}:${r.len}`;
      if (!seen.has(key)) {
        seen.add(key);
        progress = Date.now();
      }
      await sleep(this.t.reply);
      if (!link.send(buildResponse(r.addr, Array.from(image.subarray(r.addr, r.addr + r.len)), r.fl))) {
        return res("send-failed", true);
      }
      served++;
      if (onProgress) onProgress(served, r.addr, r.len, image.length);
    }
  }

  /**
   * Detect the currently connected SMK-37 Pro (normal firmware or OTA loader).
   */
  async detect() {
    const dev = await this.find(isSmkProIdentity, { tries: this.t.findTries, wide: true });
    if (!dev) {
      // Check if an FM-1 or SMK-37 Elite answered so we can warn explicitly
      const other = await this.find((id) => !!id && !isSmkProIdentity(id), { tries: 1, wide: true });
      if (other) {
        other.link.close();
        throw fail(
          "model",
          `Dispositivo incompatível detectado: "${other.id.text}". Este Hub é exclusivo para o ${SMK_PRO_MODEL}.`
        );
      }
      throw this.missingError();
    }
    const info = {
      id: dev.id,
      name: dev.name,
      input: dev.link.input,
      output: dev.link.output,
      inOtaMode: isOtaIdentity(dev.id),
    };
    dev.link.close();
    return info;
  }

  /**
   * Full safe install of a validated SMK-37 Pro package (`pkg` from parseAndValidateSmkProPackage).
   * Automatically handles Stage-1 envelope adaptation AND resuming if keyboard is already in OTA mode.
   */
  async installPackage(pkg, onStep) {
    const step = onStep || (() => {});
    const dev = await this.find(isSmkProIdentity, { tries: this.t.findTries, wide: true });
    if (!dev) throw this.missingError();

    if (dev.id.model !== SMK_PRO_MODEL && dev.id.model !== "ota-" + SMK_PRO_MODEL) {
      dev.link.close();
      throw fail("model", `Teclado incompatível (${dev.id.text}). Nada foi gravado.`);
    }

    let ota;
    if (isOtaIdentity(dev.id)) {
      this.log(`Teclado já está em modo atualização (${dev.id.text}). Prosseguindo direto para a gravação...`);
      ota = dev;
    } else {
      const stage = buildStage1Image(pkg, dev.id.text);
      this.log(
        `Origem: ${dev.id.text} (${dev.name}) → Destino: ${pkg.product}` +
          (stage.adapted ? ` [envelope Stage-1: ${stage.reason}]` : " [imagem direta]")
      );
      step("start", dev.id.text);

      let s1 = { served: 0, finished: false };
      for (let k = 0; k < this.t.upgradeTries; k++) {
        if (k) this.log(`Sem resposta ao pedido de atualização: reenviando UPGRADE (${k + 1}/${this.t.upgradeTries})...`);
        dev.link.drain();
        if (!dev.link.send(UPGRADE)) {
          s1 = { served: 0, finished: false, lost: true };
          break;
        }
        await sleep(this.t.settle1);
        s1 = await this.serve(
          dev.link,
          stage.payload,
          0xE0000000,
          this.t.idle1,
          (n, addr, len, total) => step("stage", n, { addr, len, total }),
          "stage"
        );
        if (s1.finished || s1.lost || s1.served) break;
      }
      dev.link.close();

      if (!s1.finished && !s1.lost && !s1.served) {
        throw fail("noupdate", `O firmware atual (${dev.id.text}) não iniciou a leitura do pacote. Nada foi gravado.`);
      }
      if (!s1.finished && !(s1.lost && s1.served)) {
        throw fail(
          s1.lost ? "lost" : "stopped",
          `A preparação (Stage 1) foi interrompida após ${s1.served} blocos (${s1.reason || "erro"}). Nada foi gravado no firmware principal.`
        );
      }
      if (!s1.finished) {
        this.log("Porta desconectou após leitura válida no Stage 1; aguardando o loader OTA aparecer...");
      }

      step("loader");
      await sleep(this.t.loaderSettle);
      ota = await this.waitFor((id) => id.model === "ota-" + SMK_PRO_MODEL, this.t.loader);
      if (!ota) {
        throw fail(
          "noloader",
          "O modo de atualização (loader OTA) não reapareceu a tempo. Reconecte o cabo USB e clique em Instalar novamente (o teclado permanece protegido em modo OTA até concluir)."
        );
      }
    }

    // Stage 2: ALWAYS send the 100% original, untouched logical image!
    this.log(`Loader pronto: ${ota.id.text} (${ota.name}). Gravando imagem completa (${pkg.image.length} B)...`);
    step("write", 0, { pct: 0 });
    ota.link.send(UPGRADE);
    await sleep(this.t.settle2);
    const s2 = await this.serve(
      ota.link,
      pkg.image,
      0xF0000000,
      this.t.idle2,
      (n, addr, len, total) => {
        const pct = Math.min(99, Math.round(((addr + len) / total) * 100));
        step("write", n, { addr, len, total, pct });
      },
      "write"
    );
    ota.link.close();

    if (!s2.finished) {
      throw fail(
        s2.lost ? "lost" : "stopped",
        `A gravação foi interrompida após ${s2.served} blocos (${s2.reason || "erro"}). Não se preocupe: reconecte o cabo USB e clique em Instalar novamente para concluir.`
      );
    }

    step("write", s2.served, { pct: 100 });
    step("reboot");
    await sleep(this.t.loaderSettle);

    const back = await this.waitFor((id) => id.model === SMK_PRO_MODEL, this.t.back);
    if (!back) {
      throw fail("noreturn", "O SMK-37 Pro não voltou no tempo esperado. Desligue e ligue o teclado e clique em Detectar.");
    }
    const finalId = back.id;
    const finalName = back.name;
    back.link.close();

    if (finalId.text !== pkg.product) {
      throw fail(
        "mismatch",
        `Gravação concluída, mas o teclado reportou "${finalId.text}" em vez de "${pkg.product}".`,
        finalId.text
      );
    }

    step("done", finalId.text);
    return { id: finalId, name: finalName };
  }
}
