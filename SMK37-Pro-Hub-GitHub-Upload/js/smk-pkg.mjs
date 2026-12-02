// SPDX-License-Identifier: GPL-3.0-only
// Universal SMK-37 Pro .fwsc parser, CRC verifier, model safety gate & Stage-1 envelope adapter.
// Based on Felucca / Hügelton Instruments (smk37_install.py, fm1pkg.js, smk-staging.mjs).

export const BLOCKS = 20;
export const MAX_BLOCKS = 64;
export const BLK = 0x30;
export const KEEP = 0x2F;
export const SMK_PRO_MODEL = "SMK-37 Pro";
export const SMK_STD_FLASH = 0x9D000;
export const STOCK_SMK016_SHA256 = "2d98ce72530e71d617384963423820536f094501299e2cfec0a8d3c3fb6bcfb0";

const OTA_LDR_HCRC = 0xEBAA;
const OTA_LDR_DCRC = 0x5881;
const OTA_LDR_LEN = 0x4DE1;

const CRC_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c = i << 8;
  for (let k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) : (c << 1);
  CRC_TABLE[i] = c & 0xFFFF;
}

export function crc16(data, crc = 0) {
  for (let i = 0; i < data.length; i++) {
    crc = ((crc << 8) & 0xFFFF) ^ CRC_TABLE[((crc >> 8) ^ data[i]) & 0xFF];
  }
  return crc;
}

export function jlCrypt(bytes) {
  const out = new Uint8Array(bytes);
  let key = 0xFFFF;
  for (let i = 0; i < out.length; i++) {
    out[i] ^= key & 0xFF;
    key = ((key << 1) ^ ((key & 0x8000) ? 0x1021 : 0)) & 0xFFFF;
  }
  return out;
}

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const w16 = (b, o, v) => { b[o] = v & 0xFF; b[o + 1] = (v >>> 8) & 0xFF; };
const w32 = (b, o, v) => { w16(b, o, v); w16(b, o + 2, v >>> 16); };

export async function sha256hex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (globalThis.crypto && globalThis.crypto.subtle) {
    const dig = await globalThis.crypto.subtle.digest("SHA-256", arr);
    return Array.from(new Uint8Array(dig), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  // Fallback for Node.js tests without WebCrypto subtle
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(arr).digest("hex");
}

export function productOf(raw) {
  if (raw.length < BLOCKS * BLK) {
    throw new Error("Arquivo muito curto: não é um pacote .fwsc válido.");
  }
  let s = "";
  for (let i = 0; i < BLOCKS; i++) {
    const m = raw[i * BLK + KEEP];
    if (m !== 0x7D) s += String.fromCharCode((m - i - 1) & 0xFF);
  }
  return s;
}

export function modelOf(productText) {
  return String(productText || "").split("_")[0].replace(/^ota-/i, "");
}

export function blockCount(raw) {
  let n = BLOCKS;
  while (n < MAX_BLOCKS && (n + 1) * BLK <= raw.length && raw[n * BLK + KEEP] === 0x7D) {
    n++;
  }
  return n;
}

export function logicalImage(raw, blocks = BLOCKS) {
  const out = new Uint8Array(raw.length - blocks);
  let pos = 0;
  for (let i = 0; i < blocks; i++) {
    out.set(raw.subarray(i * BLK, i * BLK + KEEP), pos);
    pos += KEEP;
  }
  out.set(raw.subarray(blocks * BLK), pos);
  return out;
}

/**
 * Inspects a deinterleaved logical UFW image and validates header CRC, entry table CRC,
 * all entry bounds, flash.bin (type 0) CRC, ota.bin (type 100) CRC, and loader signature.
 */
export function inspectLogicalImage(image) {
  if (!image || image.length < 0x400) return { ok: false, reason: "Imagem lógica menor que 1 KiB." };
  const hdr = jlCrypt(image.subarray(0, 0x40));
  const hcrc = u16(hdr, 0);
  const lcrc = u16(hdr, 2);
  const nent = u16(hdr, 8);
  if (crc16(hdr.subarray(2, 0x40)) !== hcrc) {
    return { ok: false, reason: "CRC do cabeçalho UFW inválido." };
  }
  if (nent < 1 || nent > 11 || image.length < 0x40 + nent * 0x50) {
    return { ok: false, reason: `Número inválido de entradas UFW (${nent}).` };
  }
  if (crc16(image.subarray(0x40, 0x40 + nent * 0x50)) !== lcrc) {
    return { ok: false, reason: "CRC da lista de arquivos UFW inválido." };
  }

  let flashEntry = null;
  let otaEntry = null;
  const entries = [];
  for (let i = 0; i < nent; i++) {
    const e = jlCrypt(image.subarray(0x40 + i * 0x50, 0x40 + (i + 1) * 0x50));
    const type = u16(e, 0);
    const dcrc = u16(e, 4);
    const off = u32(e, 8);
    const size = u32(e, 12);
    if (off + size > image.length) {
      return { ok: false, reason: `Entrada UFW tipo ${type} ultrapassa o fim do arquivo.` };
    }
    if (type === 0 || type === 100) {
      if (crc16(image.subarray(off, off + size)) !== dcrc) {
        return { ok: false, reason: `CRC inválido na entrada tipo ${type} (${type === 0 ? "flash.bin" : "ota.bin"}).` };
      }
    }
    const item = { type, dcrc, off, size };
    entries.push(item);
    if (type === 0) flashEntry = item;
    if (type === 100) otaEntry = item;
  }

  if (!flashEntry || !otaEntry) {
    return { ok: false, reason: "Pacote não contém flash.bin (tipo 0) e ota.bin (tipo 100)." };
  }
  if (otaEntry.size < 0x60) {
    return { ok: false, reason: "ota.bin muito curto." };
  }

  const b = image.subarray(otaEntry.off, Math.min(image.length, otaEntry.off + 512));
  const otaHcrc = u16(b, 0);
  const otaDcrc = u16(b, 2);
  const otaBodyOff = u32(b, 4);
  const otaBodyLen = u32(b, 8);
  const otaFlags = b[12];
  const innerHcrc = u16(b, 0x20);
  const innerSize = u32(b, 0x24);
  const innerLoad = u32(b, 0x28);

  const otaHdrOk =
    crc16(b.subarray(2, 32)) === otaHcrc &&
    otaBodyOff === 0x20 &&
    otaFlags === 0x41 &&
    otaEntry.size === otaBodyLen + 0x20 &&
    otaBodyLen <= 0x5000 - 0x200 &&
    crc16(b.subarray(0x22, 0x40)) === innerHcrc &&
    innerLoad === 0x01C0A800;

  if (!otaHdrOk) {
    return { ok: false, reason: "Cabeçalho do loader OTA inválido ou incompatível." };
  }

  const officialLoader =
    otaHcrc === OTA_LDR_HCRC &&
    otaDcrc === OTA_LDR_DCRC &&
    otaBodyLen === OTA_LDR_LEN;

  const markSlice = new TextDecoder("latin1").decode(b.subarray(0x48, Math.min(b.length, 0x48 + 64)));
  const feluccaLoader = markSlice.includes("FELUCCA-LOADER-1") && innerSize <= 0x14000;

  if (!officialLoader && !feluccaLoader) {
    return { ok: false, reason: "Loader OTA desconhecido (nem M-VAVE oficial nem FELUCCA-LOADER-1)." };
  }

  return {
    ok: true,
    nent,
    entries,
    flashOff: flashEntry.off,
    flashLen: flashEntry.size,
    otaOff: otaEntry.off,
    otaLen: otaEntry.size,
    officialLoader,
    feluccaLoader,
  };
}

/**
 * Automatically detects 20-block vs 36-block (or up to 64-block) interleave,
 * verifies all UFW/flash/OTA CRCs, and strictly validates SMK-37 Pro identity.
 */
export async function parseAndValidateSmkProPackage(rawBytes, expectedMeta = null) {
  const raw = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const sha256 = await sha256hex(raw);

  if (expectedMeta) {
    if (expectedMeta.bytes && raw.length !== expectedMeta.bytes) {
      throw new Error(`Tamanho inesperado do pacote (${raw.length} B vs ${expectedMeta.bytes} B). Nada foi gravado.`);
    }
    if (expectedMeta.sha256 && sha256 !== expectedMeta.sha256) {
      throw new Error("Assinatura SHA-256 do pacote não confere (arquivo corrompido). Nada foi gravado.");
    }
  }

  const product = productOf(raw);
  if (!/^[^_]+_\d+$/.test(product)) {
    throw new Error(`Identidade de pacote inválida ("${product}"). Nada foi gravado.`);
  }
  const model = modelOf(product);
  if (model !== SMK_PRO_MODEL) {
    throw new Error(
      `BLOQUEIO DE SEGURANÇA: Este arquivo é para "${model}" (${product}), e NÃO para o ${SMK_PRO_MODEL}. Nada foi gravado!`
    );
  }
  if (expectedMeta && expectedMeta.product && product !== expectedMeta.product) {
    throw new Error(`Identidade divergente (${product} vs ${expectedMeta.product}). Nada foi gravado.`);
  }

  const detectedBlocks = blockCount(raw);
  let blocks = detectedBlocks;
  let image = logicalImage(raw, blocks);
  let info = inspectLogicalImage(image);

  if (!info.ok && blocks !== BLOCKS) {
    blocks = BLOCKS;
    image = logicalImage(raw, BLOCKS);
    info = inspectLogicalImage(image);
  }

  if (!info.ok) {
    throw new Error(`Validação UFW/CRC falhou: ${info.reason} Nada foi gravado.`);
  }

  return {
    product,
    model,
    blocks,
    bytes: raw.length,
    sha256,
    image,
    info,
    isStockV016: sha256 === STOCK_SMK016_SHA256,
  };
}

/**
 * Builds a Stage-1 preparation-only UFW envelope when a Felucca-loader target has
 * flash.bin != 0x9D000 (e.g. JAZZY 0xF1000 or fm1-dock 0x70000) so strict Stage-1
 * checks on running firmwares (Stock v016, JAZZY, SNOOP37) accept and stage the
 * target's authentic FELUCCA-LOADER-1.
 *
 * CRITICAL: In Stage 2 (write phase), the loader ALWAYS receives the 100% original,
 * untouched logical image!
 */
export function buildStage1Image(pkg, sourceIdText = "") {
  const { image, info } = pkg;

  // Official M-VAVE loader (Stock v016) or non-Felucca packages: never touch!
  if (info.officialLoader || !info.feluccaLoader) {
    return { payload: image, adapted: false, reason: "native" };
  }

  const needsTrim = info.flashLen > SMK_STD_FLASH; // JAZZY (0xF1000), ChoralRoot (0xA9000), Rhythmer (0xEA000)
  // fm1-dock (0x70000): Stock v016 and fm1-dock accept 0x70000 natively, while JAZZY, SNOOP37, Skiff, FMini-1 require fl_len == 0x9D000 in Stage 1.
  const sourceAcceptsSmall =
    sourceIdText === "SMK-37 Pro_016" ||
    sourceIdText === "SMK-37 Pro_921";
  const needsPad = info.flashLen < SMK_STD_FLASH && !sourceAcceptsSmall;

  if (!needsTrim && !needsPad) {
    return { payload: image, adapted: false, reason: "native" };
  }

  // Locate type 0 (flash.bin) and type 100 (ota.bin) raw UFW entry descriptors
  const hdr = jlCrypt(image.subarray(0, 0x40));
  let eFlash = null;
  let eOta = null;
  for (let i = 0; i < info.nent; i++) {
    const e = jlCrypt(image.subarray(0x40 + i * 0x50, 0x40 + (i + 1) * 0x50));
    const typ = u16(e, 0);
    if (typ === 0 && !eFlash) eFlash = e;
    if (typ === 100 && !eOta) eOta = e;
  }
  if (!eFlash || !eOta) {
    throw new Error("Layout UFW inesperado ao preparar envelope Stage-1. Nada foi gravado.");
  }

  const origFlash = image.subarray(info.flashOff, info.flashOff + info.flashLen);
  const origOta = image.subarray(info.otaOff, info.otaOff + info.otaLen);

  let stagedFlash;
  if (needsTrim) {
    stagedFlash = origFlash.slice(0, SMK_STD_FLASH);
  } else {
    stagedFlash = new Uint8Array(SMK_STD_FLASH).fill(0xFF);
    stagedFlash.set(origFlash, 0);
  }

  // Emit clean 2-entry Stage-1 envelope (entry 0: 0x9D000 flash.bin, entry 100: untouched FELUCCA-LOADER-1)
  const entries = [eFlash, eOta];
  const data = [stagedFlash, origOta];
  let off = 0x400;
  entries.forEach((e, i) => {
    off = (off + 255) & ~255;
    w16(e, 4, crc16(data[i]));
    w32(e, 8, off);
    w32(e, 12, data[i].length);
    w32(e, 16, (data[i].length + 31) & ~31);
    off += data[i].length;
  });

  const out = new Uint8Array(off).fill(0xFF);
  entries.forEach((e, i) => {
    out.set(jlCrypt(e), 0x40 + i * 0x50);
    out.set(data[i], u32(e, 8));
  });
  w32(hdr, 4, off);
  w16(hdr, 8, 2); // Stage-1 envelope carries exactly 2 entries (flash.bin + ota.bin)
  w16(hdr, 2, crc16(out.subarray(0x40, 0xE0)));
  w16(hdr, 0, crc16(hdr.subarray(2, 0x40)));
  out.set(jlCrypt(hdr), 0);

  // Self-verify the constructed Stage-1 envelope before ever sending a byte!
  const check = inspectLogicalImage(out);
  if (!check.ok || check.flashLen !== SMK_STD_FLASH || !check.feluccaLoader) {
    throw new Error(`Autoverificação do envelope Stage-1 falhou (${check.reason || "layout"}). Nada foi gravado.`);
  }

  return {
    payload: out,
    adapted: true,
    reason: needsTrim ? "trim-to-9D000" : "pad-to-9D000",
  };
}
