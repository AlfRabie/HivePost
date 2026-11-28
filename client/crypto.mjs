import crypto from 'crypto';
import zlib from 'zlib';

export function generateSecretHex() {
  return crypto.randomBytes(32).toString('hex');
}

export function generateChannelId(alias) {
  const clean = String(alias).toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 20);
  return `agy_${clean}_${crypto.randomBytes(8).toString('hex')}`;
}

export function encryptPayload(obj, secretHex) {
  const key = Buffer.from(secretHex, 'hex');
  if (key.length !== 32) {
    throw new Error('La clave secreta debe tener 64 caracteres hex (256 bits).');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const compressed = zlib.deflateSync(Buffer.from(JSON.stringify(obj), 'utf8'));
  const enc = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

export function decryptPayload(b64, secretHex) {
  const key = Buffer.from(secretHex, 'hex');
  if (key.length !== 32) {
    throw new Error('La clave secreta debe tener 64 caracteres hex (256 bits).');
  }
  const packBuf = Buffer.from(b64.trim(), 'base64');
  const iv = packBuf.subarray(0, 12);
  const tag = packBuf.subarray(12, 28);
  const enc = packBuf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const compressed = Buffer.concat([decipher.update(enc), decipher.final()]);
  return JSON.parse(zlib.inflateSync(compressed).toString('utf8'));
}
