import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createBridgeDispatcher, parseBridgeConfig } from './mcp-stdio-bridge.mjs';

function startMockMcpServer(siteName, expectedToken) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push({ url: req.url, auth: req.headers.authorization, method: body.method, params: body.params });

    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'invalid_token', error: 'Unauthorized token' }));
      return;
    }

    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'cfoci_get_overview',
              description: 'Get fleet overview',
              inputSchema: { type: 'object', properties: { region: { type: 'string' } } }
            },
            {
              name: 'cfoci_terminate_instance',
              description: 'Terminate instance',
              inputSchema: { type: 'object', properties: { instance_id: { type: 'string' }, confirm: { type: 'boolean' } } }
            }
          ]
        }
      }));
      return;
    }

    if (body.method === 'tools/call') {
      if (body.params?.name === 'cfoci_terminate_instance' && !body.params?.arguments?.confirm) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32602, message: 'confirm: true is required' }
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ site: siteName, tool: body.params.name, args: body.params.arguments }) }]
        }
      }));
      return;
    }

    if (body.method === 'resources/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          resources: [{ uri: 'cfoci://overview', name: 'Overview', mimeType: 'application/json' }]
        }
      }));
      return;
    }

    if (body.method === 'resources/read') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          contents: [{ uri: body.params.uri, mimeType: 'application/json', text: JSON.stringify({ site: siteName, uri: body.params.uri }) }]
        }
      }));
      return;
    }

    if (body.method === 'prompts/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          prompts: [{ name: 'oci-fleet-health-audit', description: 'Fleet audit' }]
        }
      }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      error: { code: -32601, message: `Method not found: ${body.method}` }
    }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        calls,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

describe('mcp-stdio-bridge', () => {
  let prodServer;
  let labServer;

  before(async () => {
    prodServer = await startMockMcpServer('prod', 'cfoci_prod_demo_token');
    labServer = await startMockMcpServer('lab', 'cfoci_lab_demo_token');
  });

  after(async () => {
    await prodServer.close();
    await labServer.close();
  });

  it('single-site mode handles initialize/ping/notifications locally and caches metadata for 10m', async () => {
    prodServer.calls.length = 0;
    const cfg = parseBridgeConfig([], {
      CFOCI_URL: prodServer.url,
      CFOCI_API_TOKEN: 'cfoci_prod_demo_token'
    });
    let fakeNow = 1_000_000;
    const dispatcher = createBridgeDispatcher(cfg, globalThis.fetch, () => fakeNow);

    // Local zero-network methods
    const initRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' }
    });
    assert.equal(initRes.result.protocolVersion, '2025-06-18');
    assert.equal(initRes.result.serverInfo.name, 'cfoci-mcp-bridge');

    const pingRes = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(pingRes.result, {});

    const notifRes = await dispatcher.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notifRes, null);
    assert.equal(prodServer.calls.length, 0);

    // First tools/list hits remote; second within 10m hits memory cache
    const t1 = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.equal(t1.result.tools.length, 2);
    assert.equal(t1.result.tools[0].inputSchema.properties.site, undefined);
    assert.equal(prodServer.calls.length, 1);

    fakeNow += 5 * 60 * 1000;
    const t2 = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    assert.equal(t2.result.tools.length, 2);
    assert.equal(prodServer.calls.length, 1);

    // After 10 minutes cache expires and re-fetches
    fakeNow += 6 * 60 * 1000;
    await dispatcher.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
    assert.equal(prodServer.calls.length, 2);

    // tools/call forwards and propagates JSON-RPC errors cleanly
    const errRes = await dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'cfoci_terminate_instance', arguments: { instance_id: 'ocid1.instance.demo' } }
    });
    assert.equal(errRes.error.code, -32602);
    assert.match(errRes.error.message, /confirm/);
  });

  it('multi-site mode injects site parameter, registers cfoci_list_sites, and routes calls/resources by alias', async () => {
    prodServer.calls.length = 0;
    labServer.calls.length = 0;

    const tmpFile = path.join(os.tmpdir(), `cfoci-sites-${Date.now()}.json`);
    fs.writeFileSync(tmpFile, JSON.stringify({
      sites: [
        { alias: 'prod', url: prodServer.url, token: 'cfoci_prod_demo_token' },
        { alias: 'lab', url: labServer.url, token: 'cfoci_lab_demo_token' }
      ]
    }));

    try {
      const cfg = parseBridgeConfig(['--config', tmpFile], {});
      const dispatcher = createBridgeDispatcher(cfg);

      const listTools = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/list' });
      assert.equal(listTools.result.tools[0].name, 'cfoci_list_sites');
      const overviewTool = listTools.result.tools.find(t => t.name === 'cfoci_get_overview');
      assert.deepEqual(overviewTool.inputSchema.properties.site.enum, ['prod', 'lab']);

      // Local cfoci_list_sites does not hit network
      const sitesRes = await dispatcher.handleMessage({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'cfoci_list_sites', arguments: {} }
      });
      assert.equal(sitesRes.result.structuredContent.default_site, 'prod');
      assert.equal(sitesRes.result.structuredContent.sites.length, 2);

      // Route tool call to lab and strip `site` before sending to remote server
      const labCall = await dispatcher.handleMessage({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'cfoci_get_overview', arguments: { site: 'lab', region: 'ap-tokyo-1' } }
      });
      const parsed = JSON.parse(labCall.result.content[0].text);
      assert.equal(parsed.site, 'lab');
      assert.deepEqual(parsed.args, { region: 'ap-tokyo-1' });
      assert.equal(labServer.calls.length, 1);

      // Unknown site alias returns clean JSON-RPC error
      const unknownSite = await dispatcher.handleMessage({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'cfoci_get_overview', arguments: { site: 'staging' } }
      });
      assert.match(unknownSite.error.message, /Unknown site alias/);

      // Multi-site resources rewrite and route
      const resList = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 14, method: 'resources/list' });
      assert.equal(resList.result.resources.length, 2);
      assert.equal(resList.result.resources[1].uri, 'cfoci://lab/overview');

      const resRead = await dispatcher.handleMessage({
        jsonrpc: '2.0',
        id: 15,
        method: 'resources/read',
        params: { uri: 'cfoci://lab/overview' }
      });
      const readData = JSON.parse(resRead.result.contents[0].text);
      assert.equal(readData.site, 'lab');
      assert.equal(readData.uri, 'cfoci://overview');
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it('propagates HTTP 401 authentication errors cleanly', async () => {
    const cfg = parseBridgeConfig([], {
      CFOCI_URL: prodServer.url,
      CFOCI_API_TOKEN: 'cfoci_wrong_token'
    });
    const dispatcher = createBridgeDispatcher(cfg);
    const res = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 20, method: 'tools/list' });
    assert.ok(res.error);
    assert.match(res.error.message, /Unauthorized token/);
  });
});

it('兼容旧令牌变量并拒绝非法超时', () => {
  const old = { CF_OCI_URL: 'https://oci.example.com', CF_OCI_TOKEN: 'demo_token_placeholder' };
  const config = parseBridgeConfig([], old);
  assert.equal(config.sites[0].token, old.CF_OCI_TOKEN);
  assert.equal(config.timeoutMs, 30000);
  assert.throws(() => parseBridgeConfig([], { ...old, CFOCI_MCP_TIMEOUT_MS: '-1' }), /CFOCI_MCP_TIMEOUT_MS/);
});
