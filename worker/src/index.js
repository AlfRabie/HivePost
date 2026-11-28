const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 días
const MAX_PAYLOAD_BYTES = 24 * 1024 * 1024; // 24 MiB (límite KV es 25 MiB)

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
      return json({ ok: true, service: 'hivepost' });
    }

    // Autenticación por Bearer token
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
    // Rutas:
    // POST   /inbox/:channel
    // GET    /inbox/:channel
    // DELETE /inbox/:channel/:id
    if (parts[0] !== 'inbox' || !isValidChannel(parts[1])) {
      return json({ error: 'Ruta o canal inválido' }, 404);
    }

    const channel = parts[1];
    const prefix = `msg:${channel}:`;

    if (request.method === 'POST' && parts.length === 2) {
      const bodyText = await request.text();
      if (!bodyText) {
        return json({ error: 'Payload vacío' }, 400);
      }
      if (new TextEncoder().encode(bodyText).length > MAX_PAYLOAD_BYTES) {
        return json({ error: 'Payload excede el límite de 24 MiB' }, 413);
      }

      const id = `${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
      const key = `${prefix}${id}`;
      await env.INBOX_KV.put(key, bodyText, {
        expirationTtl: DEFAULT_TTL_SECONDS,
        metadata: { createdAt: Date.now() }
      });

      return json({ ok: true, id }, 201);
    }

    if (request.method === 'GET' && parts.length === 2) {
      const listed = await env.INBOX_KV.list({ prefix, limit: 100 });
      const messages = await Promise.all(
        listed.keys.map(async (k) => {
          const data = await env.INBOX_KV.get(k.name);
          if (!data) return null;
          return {
            id: k.name.slice(prefix.length),
            data,
            createdAt: k.metadata?.createdAt || null
          };
        })
      );

      return json({
        ok: true,
        channel,
        hasMore: !listed.list_complete,
        messages: messages.filter(Boolean)
      });
    }

    if (request.method === 'DELETE' && parts.length === 3) {
      const msgId = parts[2];
      if (!/^[a-zA-Z0-9_-]{6,80}$/.test(msgId)) {
        return json({ error: 'ID inválido' }, 400);
      }
      await env.INBOX_KV.delete(`${prefix}${msgId}`);
      return json({ ok: true, deleted: msgId });
    }

    return json({ error: 'Método no permitido' }, 405);
  }
};
