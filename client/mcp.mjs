import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { checkInbox, loadContacts, sendFile, sendMessage } from './relay.mjs';

const server = new McpServer({
  name: 'agy-relay',
  version: '1.0.0'
});

server.tool(
  'list_contacts',
  'Lista los contactos configurados para enviar o recibir mensajes entre agentes.',
  {},
  async () => {
    const contacts = loadContacts();
    const list = Object.entries(contacts).map(([alias, c]) => ({
      alias,
      name: c.name
    }));
    return {
      content: [{ type: 'text', text: JSON.stringify(list, null, 2) }]
    };
  }
);

server.tool(
  'send_message',
  'Envía un mensaje de texto cifrado de extremo a extremo al agente de un contacto.',
  {
    contact: z.string().describe('Alias del contacto (ej: alfonso, papa, pedro)'),
    message: z.string().describe('Mensaje o instrucción a enviar')
  },
  async ({ contact, message }) => {
    const res = await sendMessage(contact, message);
    return {
      content: [
        { type: 'text', text: `Mensaje cifrado enviado a "${res.to}" (id: ${res.id}).` }
      ]
    };
  }
);

server.tool(
  'send_file',
  'Envía un archivo cifrado de extremo a extremo al agente de un contacto.',
  {
    contact: z.string().describe('Alias del contacto'),
    file_path: z.string().describe('Ruta absoluta del archivo a enviar'),
    note: z.string().optional().describe('Nota opcional acompañando al archivo')
  },
  async ({ contact, file_path, note }) => {
    const res = await sendFile(contact, file_path, note || '');
    return {
      content: [
        {
          type: 'text',
          text: `Archivo cifrado "${res.fileName}" enviado a "${res.to}" (id: ${res.id}).`
        }
      ]
    };
  }
);

server.tool(
  'check_inbox',
  'Revisa mensajes y archivos pendientes en el buzón cifrado, guarda los archivos localmente y los marca como recibidos.',
  {
    contact: z.string().optional().describe('Opcional: filtrar por alias de contacto')
  },
  async ({ contact }) => {
    const messages = await checkInbox(contact || null, { ack: true });
    if (!messages.length) {
      return {
        content: [{ type: 'text', text: 'No hay mensajes ni archivos nuevos.' }]
      };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(messages, null, 2) }]
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
