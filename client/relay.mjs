import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  decryptBuffer,
  decryptPayload,
  encryptBuffer,
  encryptPayload,
  generateChannelId,
  generateSecretHex
} from './crypto.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.HIVEPOST_DATA_DIR || process.env.AGY_DATA_DIR || __dirname;
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const CONTACTS_PATH = path.join(DATA_DIR, 'contacts.json');
export const HISTORY_PATH = path.join(DATA_DIR, 'history.json');
export const STATE_PATH = path.join(DATA_DIR, 'state.json');
export const FILES_DIR = path.join(DATA_DIR, 'received_files');

const MAX_INLINE_FILE_BYTES = {
  cloudflare: 900 * 1024, // ~900 KiB directo en D1; archivos mayores van cifrados vía tmpfiles.org
  ntfy: 1.4 * 1024 * 1024
};
const MAX_TMPFILES_BYTES = 95 * 1024 * 1024; // tmpfiles.org ~100 MB máx

function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

export function loadConfig() {
  const fileCfg = readJson(CONFIG_PATH, {});
  const provider = (process.env.HIVEPOST_PROVIDER || fileCfg.provider || 'cloudflare').toLowerCase();
  const relayUrl = (
    process.env.HIVEPOST_URL ||
    process.env.AGY_RELAY_URL ||
    fileCfg.relayUrl ||
    (provider === 'ntfy' ? 'https://ntfy.sh' : '')
  ).replace(/\/+$/, '');
  const apiToken = process.env.HIVEPOST_TOKEN || process.env.AGY_RELAY_TOKEN || fileCfg.apiToken || '';
  const nodeId = process.env.HIVEPOST_NODE_ID || process.env.AGY_NODE_ID || fileCfg.nodeId || '';
  return { provider, relayUrl, apiToken, nodeId };
}

export function saveConfig({ provider = 'cloudflare', relayUrl = '', apiToken = '', nodeId }) {
  const cleanProvider = provider.toLowerCase();
  if (!['cloudflare', 'ntfy'].includes(cleanProvider)) {
    throw new Error('Provider inválido. Usa "cloudflare" o "ntfy".');
  }
  const cleanUrl =
    cleanProvider === 'ntfy' && !relayUrl
      ? 'https://ntfy.sh'
      : relayUrl.replace(/\/+$/, '');
  writeJson(CONFIG_PATH, {
    provider: cleanProvider,
    relayUrl: cleanUrl,
    apiToken,
    nodeId
  });
}

export function requireConfig() {
  const cfg = loadConfig();
  if (!cfg.nodeId) {
    throw new Error(`Falta nodeId en ${CONFIG_PATH}. Ejecuta: node cli.mjs init ...`);
  }
  if (cfg.provider === 'cloudflare' && (!cfg.relayUrl || !cfg.apiToken)) {
    throw new Error(
      `Falta relayUrl o apiToken para Cloudflare en ${CONFIG_PATH}. Ejecuta: node cli.mjs init cloudflare <relayUrl> <apiToken> <tuNombre>`
    );
  }
  return cfg;
}

export function loadContacts() {
  return readJson(CONTACTS_PATH, {});
}

export function saveContacts(contacts) {
  writeJson(CONTACTS_PATH, contacts);
}

export function getContact(alias) {
  const contacts = loadContacts();
  const key = alias.toLowerCase();
  const contact = contacts[key];
  if (!contact) {
    const available = Object.keys(contacts);
    throw new Error(
      `Contacto "${alias}" no encontrado. Disponibles: ${available.length ? available.join(', ') : '(ninguno)'}`
    );
  }
  return { alias: key, ...contact };
}

export function addContact(alias, name) {
  const key = alias.toLowerCase().trim();
  if (!/^[a-z0-9_-]{2,32}$/.test(key)) {
    throw new Error('El alias debe tener 2-32 caracteres (a-z, 0-9, _, -).');
  }
  const contacts = loadContacts();
  if (contacts[key]) {
    throw new Error(`El contacto "${key}" ya existe.`);
  }
  const entry = {
    name: name || key,
    channel: generateChannelId(key),
    secret: generateSecretHex()
  };
  contacts[key] = entry;
  saveContacts(contacts);
  return { alias: key, ...entry };
}

export function importContact(alias, channel, secret, name) {
  const key = alias.toLowerCase().trim();
  const contacts = loadContacts();
  contacts[key] = {
    name: name || key,
    channel: channel.trim(),
    secret: secret.trim()
  };
  saveContacts(contacts);
  return { alias: key, ...contacts[key] };
}

async function cfFetch(cfg, route, options = {}) {
  const res = await fetch(`${cfg.relayUrl}${route}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${cfg.apiToken}`,
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  if (!res.ok) {
    throw new Error(`Cloudflare Relay HTTP ${res.status}: ${parsed?.error || text}`);
  }
  return parsed;
}

export async function sendMessage(alias, text) {
  const cfg = requireConfig();
  const contact = getContact(alias);

  const sendSingle = async (chunkText, kind = 'text', extra = {}) => {
    const payload = { kind, from: cfg.nodeId, text: chunkText, ts: Date.now(), ...extra };
    const cipherText = encryptPayload(payload, contact.secret);

    if (cfg.provider === 'ntfy') {
      const res = await fetch(`${cfg.relayUrl}/${contact.channel}`, {
        method: 'POST',
        body: cipherText
      });
      if (!res.ok) {
      if (res.status === 413) {
        throw new Error('ntfy HTTP 413: el archivo cifrado supera el límite (~2 MiB) de ntfy.sh público. Comprímelo o usa el backend cloudflare.');
      }
      throw new Error(`ntfy HTTP ${res.status}`);
    }
      const data = await res.json().catch(() => ({}));
      return data.id || 'ntfy';
    }

    const res = await cfFetch(cfg, `/inbox/${contact.channel}`, {
      method: 'POST',
      body: cipherText
    });
    return res.id;
  };

  // En ntfy, textos > ~3.5 KB cifrados se convierten en adjunto; partir en chunks seguros
  if (cfg.provider === 'ntfy' && text.length > 1800) {
    const chunks = [];
    for (let i = 0; i < text.length; i += 1800) {
      chunks.push(text.slice(i, i + 1800));
    }
    const ids = [];
    for (let i = 0; i < chunks.length; i++) {
      const partText = `[${i + 1}/${chunks.length}] ${chunks[i]}`;
      ids.push(await sendSingle(partText));
    }
    appendHistory([{ direction: 'out', id: ids[0], contact: contact.alias, from: cfg.nodeId, kind: 'text', text, ts: Date.now() }]);
    return { id: ids[0], to: contact.alias, channel: contact.channel, parts: chunks.length };
  }

  const id = await sendSingle(text);
  appendHistory([{ direction: 'out', id, contact: contact.alias, from: cfg.nodeId, kind: 'text', text, ts: Date.now() }]);
  return { id, to: contact.alias, channel: contact.channel };
}

export async function sendReceipt(alias, refId) {
  const cfg = requireConfig();
  const contact = getContact(alias);
  const cipherText = encryptPayload(
    { kind: 'receipt', from: cfg.nodeId, refId, text: '✓✓ Leído', ts: Date.now() },
    contact.secret
  );
  if (cfg.provider === 'ntfy') {
    const res = await fetch(`${cfg.relayUrl}/${contact.channel}`, { method: 'POST', body: cipherText });
    if (!res.ok) {
      if (res.status === 413) {
        throw new Error('ntfy HTTP 413: el archivo cifrado supera el límite (~2 MiB) de ntfy.sh público. Comprímelo o usa el backend cloudflare.');
      }
      throw new Error(`ntfy HTTP ${res.status}`);
    }
    return;
  }
  await cfFetch(cfg, `/inbox/${contact.channel}`, { method: 'POST', body: cipherText });
}

async function uploadToTmpfiles(encBuf, fileName) {
  const form = new FormData();
  form.append('file', new Blob([encBuf]), `${fileName}.hive`);
  const res = await fetch('https://tmpfiles.org/api/v1/upload', {
    method: 'POST',
    body: form
  });
  if (!res.ok) throw new Error(`tmpfiles.org HTTP ${res.status}`);
  const data = await res.json();
  const pageUrl = data?.data?.url;
  if (!pageUrl) throw new Error('tmpfiles.org no devolvió URL');
  // Convertir http(s)://tmpfiles.org/12345/file.hive -> https://tmpfiles.org/dl/12345/file.hive
  return pageUrl.replace(/^https?:\/\/tmpfiles\.org\//i, 'https://tmpfiles.org/dl/');
}

export async function sendFile(alias, filePath, note = '') {
  const cfg = requireConfig();
  const contact = getContact(alias);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Archivo no encontrado: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_TMPFILES_BYTES) {
    throw new Error(`El archivo pesa ${(stat.size / 1024 / 1024).toFixed(1)} MiB y supera el máximo de 95 MiB.`);
  }

  const fileName = path.basename(filePath);
  const rawBuf = fs.readFileSync(filePath);
  const maxInline = MAX_INLINE_FILE_BYTES[cfg.provider] || MAX_INLINE_FILE_BYTES.cloudflare;

  // Si supera el límite inline (D1 o ntfy), cifrar y subir a tmpfiles.org (expira ~1h)
  if (stat.size > maxInline) {
    const encBuf = encryptBuffer(rawBuf, contact.secret);
    const dlUrl = await uploadToTmpfiles(encBuf, fileName);
    const cipherText = encryptPayload(
      { kind: 'large-file', from: cfg.nodeId, fileName, note, url: dlUrl, ts: Date.now() },
      contact.secret
    );
    let id = 'ntfy';
    if (cfg.provider === 'ntfy') {
      const res = await fetch(`${cfg.relayUrl}/${contact.channel}`, { method: 'POST', body: cipherText });
      if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
      id = (await res.json().catch(() => ({}))).id || 'ntfy';
    } else {
      const res = await cfFetch(cfg, `/inbox/${contact.channel}`, { method: 'POST', body: cipherText });
      id = res.id;
    }
    appendHistory([{ direction: 'out', id, contact: contact.alias, from: cfg.nodeId, kind: 'large-file', fileName, text: note, ts: Date.now() }]);
    return { id, to: contact.alias, fileName, via: 'tmpfiles.org' };
  }

  const fileDataB64 = rawBuf.toString('base64');
  const envelope = { kind: 'file', from: cfg.nodeId, fileName, note, fileDataB64, ts: Date.now() };

  if (cfg.provider === 'ntfy') {
    const encBuf = encryptBuffer(Buffer.from(JSON.stringify(envelope), 'utf8'), contact.secret);
    const res = await fetch(`${cfg.relayUrl}/${contact.channel}`, {
      method: 'PUT',
      headers: { Filename: 'payload.hive' },
      body: encBuf
    });
    if (!res.ok) {
      if (res.status === 413) {
        throw new Error('ntfy HTTP 413: el archivo cifrado supera el límite (~2 MiB) de ntfy.sh público. Comprímelo o usa el backend cloudflare.');
      }
      throw new Error(`ntfy HTTP ${res.status}`);
    }
    const data = await res.json().catch(() => ({}));
    const id = data.id || 'ntfy';
    appendHistory([{ direction: 'out', id, contact: contact.alias, from: cfg.nodeId, kind: 'file', fileName, text: note, ts: Date.now() }]);
    return { id, to: contact.alias, fileName };
  }

  const cipherText = encryptPayload(envelope, contact.secret);
  const res = await cfFetch(cfg, `/inbox/${contact.channel}`, {
    method: 'POST',
    body: cipherText
  });
  appendHistory([{ direction: 'out', id: res.id, contact: contact.alias, from: cfg.nodeId, kind: 'file', fileName, text: note, ts: Date.now() }]);
  return { id: res.id, to: contact.alias, fileName };
}

function appendHistory(entries) {
  if (!entries.length) return;
  const hist = readJson(HISTORY_PATH, []);
  hist.push(...entries);
  writeJson(HISTORY_PATH, hist.slice(-200));
}

function saveReceivedFile(alias, fileName, b64) {
  let safeName = path.basename(fileName || 'file');
  if (!safeName || safeName === '.' || safeName === '..') {
    safeName = 'file';
  }
  const dir = path.join(FILES_DIR, alias);
  fs.mkdirSync(dir, { recursive: true });
  let target = path.join(dir, safeName);
  if (fs.existsSync(target)) {
    const ext = path.extname(safeName);
    const base = path.basename(safeName, ext);
    target = path.join(dir, `${base}_${Date.now()}${ext}`);
  }
  fs.writeFileSync(target, Buffer.from(b64, 'base64'));
  return target;
}

async function downloadLargeFile(url) {
  let res = await fetch(url);
  if (!res.ok) throw new Error(`Descarga fallida HTTP ${res.status}`);
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('text/html')) {
    const html = await res.text();
    const match = html.match(/href="(https?:\/\/tmpfiles\.org\/dl\/[^"]+)"/i);
    if (!match) throw new Error('No se encontró enlace directo en tmpfiles.org');
    res = await fetch(match[1]);
    if (!res.ok) throw new Error(`Descarga directa fallida HTTP ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function checkCloudflareContact(cfg, contact, ack) {
  const res = await cfFetch(cfg, `/inbox/${contact.channel}`, { method: 'GET' });
  const received = [];
  for (const item of res.messages || []) {
    let decoded;
    try {
      decoded = decryptPayload(item.data, contact.secret);
    } catch {
      continue;
    }
    if (decoded.from === cfg.nodeId) continue;

    let savedPath = null;
    if (decoded.kind === 'file' && decoded.fileDataB64) {
      savedPath = saveReceivedFile(contact.alias, decoded.fileName, decoded.fileDataB64);
    } else if (decoded.kind === 'large-file' && decoded.url) {
      const encBuf = await downloadLargeFile(decoded.url);
      const plainBuf = decryptBuffer(encBuf, contact.secret);
      savedPath = saveReceivedFile(contact.alias, decoded.fileName, plainBuf.toString('base64'));
    }

    received.push({
      id: item.id,
      contact: contact.alias,
      from: decoded.from,
      kind: decoded.kind === 'large-file' ? 'file' : decoded.kind || 'text',
      text: decoded.kind === 'file' || decoded.kind === 'large-file' ? decoded.note || '' : decoded.text || '',
      fileName: decoded.fileName || null,
      filePath: savedPath,
      ts: decoded.ts || item.createdAt || Date.now()
    });

    if (ack) {
      await cfFetch(cfg, `/inbox/${contact.channel}/${item.id}`, { method: 'DELETE' });
    }
  }
  return received;
}

async function checkNtfyContact(cfg, contact, state) {
  const chState = state[contact.channel] || { lastTime: 1700000000, seenIds: [] };
  const since = Math.max(1700000000, (chState.lastTime || 1700000000) - 60);
  const res = await fetch(`${cfg.relayUrl}/${contact.channel}/json?poll=1&since=${since}`);
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);

  const text = await res.text();
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const received = [];

  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || ev.event !== 'message' || !ev.id) continue;
    if (chState.seenIds.includes(ev.id)) continue;
    chState.seenIds.push(ev.id);
    if (ev.time && ev.time > chState.lastTime) chState.lastTime = ev.time;

    let decoded = null;
    try {
      if (ev.attachment?.url) {
        const attRes = await fetch(ev.attachment.url);
        if (!attRes.ok) continue;
        const encBuf = Buffer.from(await attRes.arrayBuffer());
        decoded = JSON.parse(decryptBuffer(encBuf, contact.secret).toString('utf8'));
      } else if (ev.message) {
        decoded = decryptPayload(ev.message, contact.secret);
      }
    } catch {
      continue;
    }

    if (!decoded || decoded.from === cfg.nodeId) continue;

    let savedPath = null;
    if (decoded.kind === 'file' && decoded.fileDataB64) {
      savedPath = saveReceivedFile(contact.alias, decoded.fileName, decoded.fileDataB64);
    } else if (decoded.kind === 'large-file' && decoded.url) {
      const encBuf = await downloadLargeFile(decoded.url);
      const plainBuf = decryptBuffer(encBuf, contact.secret);
      savedPath = saveReceivedFile(contact.alias, decoded.fileName, plainBuf.toString('base64'));
    }

    received.push({
      id: ev.id,
      contact: contact.alias,
      from: decoded.from,
      kind: decoded.kind === 'large-file' ? 'file' : decoded.kind || 'text',
      text: decoded.kind === 'file' || decoded.kind === 'large-file' ? decoded.note || '' : decoded.text || '',
      fileName: decoded.fileName || null,
      filePath: savedPath,
      ts: decoded.ts || (ev.time ? ev.time * 1000 : Date.now())
    });
  }

  chState.seenIds = chState.seenIds.slice(-500);
  state[contact.channel] = chState;
  return received;
}

export async function checkInbox(alias = null, { ack = true } = {}) {
  const cfg = requireConfig();
  const contacts = alias
    ? [getContact(alias)]
    : Object.entries(loadContacts()).map(([k, v]) => ({ alias: k, ...v }));

  const received = [];
  const state = cfg.provider === 'ntfy' ? readJson(STATE_PATH, {}) : null;

  for (const contact of contacts) {
    const msgs =
      cfg.provider === 'ntfy'
        ? await checkNtfyContact(cfg, contact, state)
        : await checkCloudflareContact(cfg, contact, ack);
    received.push(...msgs);
  }

  if (state) writeJson(STATE_PATH, state);
  appendHistory(received);
  return received;
}
