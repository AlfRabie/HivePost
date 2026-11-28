import {
  addContact,
  checkInbox,
  importContact,
  loadConfig,
  loadContacts,
  saveConfig,
  sendFile,
  sendMessage,
  sendReceipt
} from './relay.mjs';

function printHelp() {
  console.log(`Uso de HivePost CLI:
  node cli.mjs init cloudflare <relayUrl> <apiToken> <tuNombre>
  node cli.mjs init ntfy <tuNombre> [ntfyBaseUrl]
  node cli.mjs contacts
  node cli.mjs add-contact <alias> [nombre]
  node cli.mjs import-contact <alias> <channel> <secret> [nombre]
  node cli.mjs send <alias> "<mensaje>"
  node cli.mjs send-file <alias> "<ruta_archivo>" ["<nota>"]
  node cli.mjs inbox [alias] [--no-ack]
  node cli.mjs watch [alias] [--loop] [--receipt]`);
}

function formatEntry(m) {
  const time = new Date(m.ts).toLocaleString();
  if (m.kind === 'file') {
    return `[${time}] ${m.from} (${m.contact}) -> ARCHIVO "${m.fileName}" guardado en ${m.filePath}${m.text ? ` | Nota: ${m.text}` : ''}`;
  }
  return `[${time}] ${m.from} (${m.contact}): ${m.text}`;
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === 'help' || cmd === '--help') {
    printHelp();
    return;
  }

  if (cmd === 'init') {
    const mode = (args[1] || '').toLowerCase();
    if (mode === 'ntfy') {
      const nodeId = args[2];
      const relayUrl = args[3] || 'https://ntfy.sh';
      if (!nodeId) {
        console.error('Uso: node cli.mjs init ntfy <tuNombre> [ntfyBaseUrl]');
        process.exit(1);
      }
      saveConfig({ provider: 'ntfy', relayUrl, apiToken: '', nodeId });
      console.log(`Configuración guardada (provider: ntfy) para "${nodeId}" -> ${relayUrl}`);
      return;
    }

    if (mode === 'cloudflare') {
      const [, , relayUrl, apiToken, nodeId] = args;
      if (!relayUrl || !apiToken || !nodeId) {
        console.error('Uso: node cli.mjs init cloudflare <relayUrl> <apiToken> <tuNombre>');
        process.exit(1);
      }
      saveConfig({ provider: 'cloudflare', relayUrl, apiToken, nodeId });
      console.log(`Configuración guardada (provider: cloudflare) para "${nodeId}" -> ${relayUrl}`);
      return;
    }

    // Compatibilidad directa: init <relayUrl> <apiToken> <nodeId>
    const [, relayUrl, apiToken, nodeId] = args;
    if (!relayUrl || !apiToken || !nodeId) {
      printHelp();
      process.exit(1);
    }
    saveConfig({ provider: 'cloudflare', relayUrl, apiToken, nodeId });
    console.log(`Configuración guardada (provider: cloudflare) para "${nodeId}" -> ${relayUrl}`);
    return;
  }

  if (cmd === 'contacts') {
    const contacts = loadContacts();
    const entries = Object.entries(contacts);
    if (!entries.length) {
      console.log('No hay contactos configurados aún.');
      return;
    }
    for (const [alias, c] of entries) {
      console.log(`• ${alias} (${c.name}) -> canal: ${c.channel}`);
    }
    return;
  }

  if (cmd === 'add-contact') {
    const [, alias, ...nameParts] = args;
    if (!alias) {
      console.error('Uso: node cli.mjs add-contact <alias> [nombre]');
      process.exit(1);
    }
    const created = addContact(alias, nameParts.join(' '));
    const cfg = loadConfig();
    console.log(`Contacto "${created.alias}" creado.`);
    console.log('\nComparte estos datos con esa persona para que importe el canal:');
    console.log(JSON.stringify({
      provider: cfg.provider,
      relayUrl: cfg.relayUrl || 'TU_RELAY_URL',
      channel: created.channel,
      secret: created.secret
    }, null, 2));
    return;
  }

  if (cmd === 'import-contact') {
    const [, alias, channel, secret, ...nameParts] = args;
    if (!alias || !channel || !secret) {
      console.error('Uso: node cli.mjs import-contact <alias> <channel> <secret> [nombre]');
      process.exit(1);
    }
    const saved = importContact(alias, channel, secret, nameParts.join(' '));
    console.log(`Contacto "${saved.alias}" importado correctamente.`);
    return;
  }

  if (cmd === 'send') {
    const [, alias, ...msgParts] = args;
    const text = msgParts.join(' ').trim();
    if (!alias || !text) {
      console.error('Uso: node cli.mjs send <alias> "<mensaje>"');
      process.exit(1);
    }
    const res = await sendMessage(alias, text);
    console.log(`Mensaje cifrado enviado a "${res.to}" (id: ${res.id}).`);
    return;
  }

  if (cmd === 'send-file') {
    const [, alias, filePath, ...noteParts] = args;
    if (!alias || !filePath) {
      console.error('Uso: node cli.mjs send-file <alias> "<ruta_archivo>" ["<nota>"]');
      process.exit(1);
    }
    const res = await sendFile(alias, filePath, noteParts.join(' ').trim());
    console.log(`Archivo cifrado "${res.fileName}" enviado a "${res.to}" (id: ${res.id}).`);
    return;
  }

  if (cmd === 'inbox') {
    const noAck = args.includes('--no-ack');
    const alias = args.slice(1).find((a) => !a.startsWith('--')) || null;
    const messages = await checkInbox(alias, { ack: !noAck });
    if (!messages.length) {
      console.log('Sin mensajes nuevos.');
      return;
    }
    for (const m of messages) {
      console.log(formatEntry(m));
    }
    return;
  }

  if (cmd === 'watch') {
    const loop = args.includes('--loop');
    const receipt = args.includes('--receipt');
    const alias = args.slice(1).find((a) => !a.startsWith('--')) || null;
    console.log(`Escuchando buzón${alias ? ` de "${alias}"` : ''}${loop ? ' (modo continuo)' : ''}...`);
    while (true) {
      try {
        const messages = await checkInbox(alias, { ack: true });
        if (messages.length > 0) {
          for (const m of messages) {
            console.log(`[NUEVO] ${formatEntry(m)}`);
            if (receipt && m.kind !== 'receipt') {
              await sendReceipt(m.contact, m.id).catch(() => {});
            }
          }
          if (!loop) return;
        }
      } catch (err) {
        console.error(`[watch] Error transitorio: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 10000));
    }
  }

  console.error(`Comando desconocido: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
