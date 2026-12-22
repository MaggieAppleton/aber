// Talks to a LOCAL worker with the official MCP client. Usage: node worker/scripts/mcp-check.mjs [baseUrl]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const base = process.argv[2] || 'http://localhost:8787';
const token = process.env.ABER_MCP_TOKEN || 'local-mcp-token-000000000000000000004';
const connect = async headers => {
  const client = new Client({ name: 'mcp-check', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
  return client;
};
const client = await connect({ authorization: `Bearer ${token}` });
console.log('tools:', (await client.listTools()).tools.map(t => t.name).join(', '));
const captured = await client.callTool({ name: 'aber_capture_dump', arguments: { text: 'Captured by an MCP client: made-up note about moss.', idempotencyKey: `check-${Date.now()}`, agent: 'mcp-check' } });
console.log('capture:', captured.content[0].text);
console.log('search:', (await client.callTool({ name: 'aber_search', arguments: { query: 'moss' } })).content[0].text.slice(0, 160));
console.log('themes:', (await client.callTool({ name: 'aber_list_themes', arguments: {} })).content[0].text);
await client.close();
try { await connect({}); console.log('WITHOUT TOKEN: connected (unexpected)'); } catch (error) { console.log('without token refused:', error.message.slice(0, 90)); }
try { await connect({ authorization: 'Bearer wrong-token-wrong-token-wrong-token-12' }); console.log('WRONG TOKEN: connected (unexpected)'); } catch (error) { console.log('wrong token refused:', error.message.slice(0, 90)); }
