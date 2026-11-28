const MAX_PAYLOAD_BYTES = 1.5 * 1024 * 1024; // ~1.5 MiB por fila en D1 (archivos grandes van vía tmpfiles.org)
const TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 días

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const bufA = enc.encode(a);
  const bufB = enc.encode(b);
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

function isValidChannel(channel) {
  return typeof channel === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(channel);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true, service: 'hivepost', storage: 'd1' });
    }

    const expectedToken = env.API_TOKEN;
    if (!expectedToken) {
      return json({ error: 'Worker sin API_TOKEN configurado' }, 500);
    }
    const authHeader = request.headers.get('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!timingSafeEqual(token, expectedToken)) {
      return json({ error: 'No autorizado' }, 401);
    }

    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'inbox' || !isValidChannel(parts[1])) {
      return json({ error: 'Ruta o canal inválido' }, 404);
    }

    const channel = parts[1];

    if (request.method === 'POST' && parts.length === 2) {
      const bodyText = await request.text();
      if (!bodyText) {
        return json({ error: 'Payload vacío' }, 400);
      }
      if (new TextEncoder().encode(bodyText).length > MAX_PAYLOAD_BYTES) {
        return json({ error: 'Payload excede el límite de D1 (~1.5 MiB)' }, 413);
      }

      const id = `${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
      const now = Date.now();
      await env.DB.prepare(
        'INSERT INTO messages (id, channel, data, created_at) VALUES (?, ?, ?, ?)'
      )
        .bind(id, channel, bodyText, now)
        .run();

      return json({ ok: true, id }, 201);
    }

    if (request.method === 'GET' && parts.length === 2) {
      const cutoff = Date.now() - TTL_MS;
      await env.DB.prepare('DELETE FROM messages WHERE channel = ? AND created_at < ?')
        .bind(channel, cutoff)
        .run();

      const { results } = await env.DB.prepare(
        'SELECT id, data, created_at FROM messages WHERE channel = ? ORDER BY created_at ASC LIMIT 100'
      )
        .bind(channel)
        .all();

      const messages = (results || []).map((r) => ({
        id: r.id,
        data: r.data,
        createdAt: r.created_at
      }));

      return json({
        ok: true,
        channel,
        messages
      });
    }

    if (request.method === 'DELETE' && parts.length === 3) {
      const msgId = parts[2];
      if (!/^[a-zA-Z0-9_-]{6,80}$/.test(msgId)) {
        return json({ error: 'ID inválido' }, 400);
      }
      await env.DB.prepare('DELETE FROM messages WHERE channel = ? AND id = ?')
        .bind(channel, msgId)
        .run();
      return json({ ok: true, deleted: msgId });
    }

    return json({ error: 'Método no permitido' }, 405);
  }
};
