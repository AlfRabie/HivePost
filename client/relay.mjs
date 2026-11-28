import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  decryptPayload,
  encryptPayload,
  generateChannelId,
  generateSecretHex
} from './crypto.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.AGY_DATA_DIR || __dirname;
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const CONTACTS_PATH = path.join(DATA_DIR, 'contacts.json');
export const HISTORY_PATH = path.join(DATA_DIR, 'history.json');
export const FILES_DIR = path.join(DATA_DIR, 'received_files');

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
  const relayUrl = (process.env.AGY_RELAY_URL || fileCfg.relayUrl || '').replace(/\/+$/, '');
  const apiToken = process.env.AGY_RELAY_TOKEN || fileCfg.apiToken || '';
  const nodeId = process.env.AGY_NODE_ID || fileCfg.nodeId || '';
  return { relayUrl, apiToken, nodeId };
}

export function saveConfig({ relayUrl, apiToken, nodeId }) {
  writeJson(CONFIG_PATH, {
    relayUrl: relayUrl.replace(/\/+$/, ''),
    apiToken,
    nodeId
  });
}

export function requireConfig() {
  const cfg = loadConfig();
  if (!cfg.relayUrl || !cfg.apiToken || !cfg.nodeId) {
    throw new Error(
      `Falta configuración en ${CONFIG_PATH}. Ejecuta: node cli.mjs init <relayUrl> <apiToken> <tuNombre>`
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

async function relayFetch(cfg, route, options = {}) {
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
    throw new Error(`Relay HTTP ${res.status}: ${parsed?.error || text}`);
  }
  return parsed;
}

export async function sendMessage(alias, text) {
  const cfg = requireConfig();
  const contact = getContact(alias);
  const cipherText = encryptPayload(
    { kind: 'text', from: cfg.nodeId, text, ts: Date.now() },
    contact.secret
  );
  const res = await relayFetch(cfg, `/inbox/${contact.channel}`, {
    method: 'POST',
    body: cipherText
  });
  return { id: res.id, to: contact.alias, channel: contact.channel };
}

export async function sendFile(alias, filePath, note = '') {
  const cfg = requireConfig();
  const contact = getContact(alias);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Archivo no encontrado: ${filePath}`);
  }
  const fileName = path.basename(filePath);
  const fileDataB64 = fs.readFileSync(filePath).toString('base64');
  const cipherText = encryptPayload(
    { kind: 'file', from: cfg.nodeId, fileName, note, fileDataB64, ts: Date.now() },
    contact.secret
  );
  const res = await relayFetch(cfg, `/inbox/${contact.channel}`, {
    method: 'POST',
    body: cipherText
  });
  return { id: res.id, to: contact.alias, fileName };
}

function appendHistory(entries) {
  if (!entries.length) return;
  const hist = readJson(HISTORY_PATH, []);
  hist.push(...entries);
  writeJson(HISTORY_PATH, hist.slice(-200));
}

function saveReceivedFile(alias, fileName, b64) {
  const safeName = path.basename(fileName || 'archivo');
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

export async function checkInbox(alias = null, { ack = true } = {}) {
  const cfg = requireConfig();
  const contacts = alias
    ? [getContact(alias)]
    : Object.entries(loadContacts()).map(([k, v]) => ({ alias: k, ...v }));

  const received = [];

  for (const contact of contacts) {
    const res = await relayFetch(cfg, `/inbox/${contact.channel}`, { method: 'GET' });
    for (const item of res.messages || []) {
      let decoded;
      try {
        decoded = decryptPayload(item.data, contact.secret);
      } catch {
        continue;
      }

      // No procesar ni borrar mensajes que nosotros mismos enviamos
      if (decoded.from === cfg.nodeId) continue;

      let savedPath = null;
      if (decoded.kind === 'file' && decoded.fileDataB64) {
        savedPath = saveReceivedFile(contact.alias, decoded.fileName, decoded.fileDataB64);
      }

      const entry = {
        id: item.id,
        contact: contact.alias,
        from: decoded.from,
        kind: decoded.kind || 'text',
        text: decoded.kind === 'file' ? decoded.note || '' : decoded.text || '',
        fileName: decoded.fileName || null,
        filePath: savedPath,
        ts: decoded.ts || item.createdAt || Date.now()
      };
      received.push(entry);

      if (ack) {
        await relayFetch(cfg, `/inbox/${contact.channel}/${item.id}`, { method: 'DELETE' });
      }
    }
  }

  appendHistory(received);
  return received;
}
