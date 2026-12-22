#!/usr/bin/env node
// Zero-dependency Node.js (>= 20) MCP stdio bridge for CFOCI
//
// Features:
//   1. Bridges local stdio JSON-RPC 2.0 <-> remote CFOCI Streamable HTTP (/mcp)
//   2. Single-site mode:
//        CFOCI_URL=https://oci.example.com CFOCI_API_TOKEN=cfoci_... node scripts/mcp-stdio-bridge.mjs
//   3. Multi-site aggregation mode:
//        CFOCI_SITES='[{"alias":"prod","url":"https://prod.example.com","token":"demo_token_placeholder"},{"alias":"lab","url":"https://lab.example.com","token":"demo_token_placeholder"}]'
//        or --config /path/to/sites.json
//      Automatically injects optional `site` selector into every remote tool and registers local `cfoci_list_sites`.
//   4. Low-overhead protocol optimizations:
//        - Handles `initialize`, `ping`, and `notifications/*` locally (0 network calls)
//        - Caches `tools/list`, `resources/list`, `resources/templates/list`, `prompts/list` in memory for 10 minutes

import fs from 'node:fs';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_METADATA_TTL_MS = 10 * 60 * 1000;

export function parseBridgeConfig(argv = process.argv.slice(2), env = process.env) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (arg.startsWith('--url=')) args.url = arg.slice(6);
    else if (arg === '--token' && argv[i + 1]) args.token = argv[++i];
    else if (arg.startsWith('--token=')) args.token = arg.slice(8);
    else if (arg === '--alias' && argv[i + 1]) args.alias = argv[++i];
    else if (arg.startsWith('--alias=')) args.alias = arg.slice(8);
    else if (arg === '--config' && argv[i + 1]) args.config = argv[++i];
    else if (arg.startsWith('--config=')) args.config = arg.slice(9);
    else if (arg === '--cache-ttl-ms' && argv[i + 1]) args.cacheTtlMs = Number(argv[++i]);
    else if (arg.startsWith('--cache-ttl-ms=')) args.cacheTtlMs = Number(arg.slice(15));
    else if (arg === '--debug') args.debug = true;
  }

  let rawSites = null;
  // 兼容历史变量，优先使用新名称。
  const setting = key => env['CFOCI_' + key]?.trim() || env['CF_OCI_' + key]?.trim() || '';
  const envSites = setting('SITES');
  const envUrl = setting('URL');
  const envAlias = setting('ALIAS');
  const envToken = env.CFOCI_API_TOKEN?.trim() || env.CFOCI_TOKEN?.trim() ||
    env.CF_OCI_API_TOKEN?.trim() || env.CF_OCI_TOKEN?.trim() || env.MCP_API_KEY || '';
  const envDebug = setting('MCP_DEBUG') === '1';
  const timeoutMs = Number(setting('MCP_TIMEOUT_MS') || 30000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new Error('Invalid CFOCI_MCP_TIMEOUT_MS');
  }


  if (args.config) {
    const fileContent = fs.readFileSync(args.config, 'utf8');
    const parsed = JSON.parse(fileContent);
    rawSites = Array.isArray(parsed) ? parsed : parsed?.sites;
  } else if (envSites) {
    const parsed = JSON.parse(envSites);
    rawSites = Array.isArray(parsed) ? parsed : parsed?.sites;
  } else if (args.url || envUrl) {
    rawSites = [{
      alias: args.alias || envAlias || 'default',
      url: args.url || envUrl,
      token: args.token || envToken || ''
    }];
  }

  if (!Array.isArray(rawSites) || rawSites.length === 0) {
    throw new Error('Missing CFOCI configuration: set CFOCI_URL + CFOCI_API_TOKEN, CFOCI_SITES, or pass --url/--token/--config');
  }

  const sites = rawSites.map((item, idx) => {
    const alias = String(item?.alias || `site_${idx + 1}`).trim();
    const rawUrl = String(item?.url || '').trim().replace(/\/+$/, '');
    const mcpUrl = rawUrl.endsWith('/mcp') ? rawUrl : `${rawUrl}/mcp`;
    const token = String(item?.token || '').trim();
    if (!rawUrl || !token) {
      throw new Error(`Site "${alias}" must define both non-empty url and token`);
    }
    return { alias, baseUrl: rawUrl.replace(/\/mcp$/, ''), mcpUrl, token };
  });

  return {
    sites,
    cacheTtlMs: Number.isFinite(args.cacheTtlMs) && args.cacheTtlMs >= 0 ? args.cacheTtlMs : DEFAULT_METADATA_TTL_MS,
    timeoutMs,
    debug: Boolean(args.debug || envDebug)
  };
}

export function createBridgeDispatcher(config, fetchImpl = globalThis.fetch, nowFn = Date.now) {
  const { sites, cacheTtlMs, debug } = config;
  const isMultiSite = sites.length > 1;
  const siteMap = new Map(sites.map(s => [s.alias, s]));
  const metadataCache = new Map();

  const logDebug = (...items) => {
    if (debug) process.stderr.write(`[cfoci-mcp-bridge] ${items.join(' ')}\n`);
  };

  function resolveSite(aliasInput) {
    if (!aliasInput) return sites[0];
    const found = siteMap.get(String(aliasInput).trim());
    if (!found) {
      throw new Error(`Unknown site alias "${aliasInput}". Available sites: ${sites.map(s => s.alias).join(', ')}`);
    }
    return found;
  }

  async function callRemoteRpc(site, method, params = {}, id = 1) {
    const res = await fetchImpl(site.mcpUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(config.timeoutMs ?? 30000),
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Authorization': `Bearer ${site.token}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
    });

    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch (_) {
        throw new Error(`Non-JSON response (${res.status}) from ${site.mcpUrl}: ${text.slice(0, 200)}`);
      }
    }

    if (!res.ok) {
      const msg = parsed?.error?.message || parsed?.error || `HTTP ${res.status} from ${site.mcpUrl}`;
      const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
      err.httpStatus = res.status;
      throw err;
    }
    if (parsed?.error) {
      const err = new Error(parsed.error.message || 'Remote JSON-RPC error');
      err.rpcCode = parsed.error.code || -32603;
      throw err;
    }
    return parsed?.result;
  }

  async function getCachedMetadata(site, method) {
    const cacheKey = `${site.alias}:${method}`;
    const now = nowFn();
    const hit = metadataCache.get(cacheKey);
    if (hit && (now - hit.loadedAt) < cacheTtlMs) {
      logDebug('cache HIT', cacheKey);
      return hit.result;
    }
    logDebug('cache MISS -> remote', cacheKey);
    const result = await callRemoteRpc(site, method, {});
    metadataCache.set(cacheKey, { result, loadedAt: now });
    return result;
  }

  function decorateToolForMultiSite(tool) {
    if (!isMultiSite) return tool;
    const aliases = sites.map(s => s.alias);
    const baseSchema = tool.inputSchema && typeof tool.inputSchema === 'object'
      ? tool.inputSchema
      : { type: 'object', properties: {} };

    return {
      ...tool,
      inputSchema: {
        ...baseSchema,
        properties: {
          site: {
            type: 'string',
            enum: aliases,
            default: aliases[0],
            description: `Target CFOCI site alias (${aliases.join(', ')})`
          },
          ...(baseSchema.properties || {})
        }
      }
    };
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }

    // Notifications (including notifications/initialized) require zero remote round-trips
    if (!Object.prototype.hasOwnProperty.call(msg, 'id')) {
      return null;
    }

    const { id, method, params = {} } = msg;

    try {
      if (method.startsWith('notifications/')) {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'initialize') {
        const reqVer = String(params?.protocolVersion || '');
        const protocolVersion = SUPPORTED_VERSIONS.includes(reqVer) ? reqVer : '2025-03-26';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: {
              name: isMultiSite ? 'cfoci-mcp-multisite' : 'cfoci-mcp-bridge',
              version: '1.0.0'
            },
            instructions: isMultiSite
              ? `Multi-site CFOCI bridge (${sites.map(s => s.alias).join(', ')}). Pass "site" in tool arguments to target a specific deployment.`
              : `Connected to CFOCI (${sites[0].baseUrl}).`
          }
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        const remote = await getCachedMetadata(sites[0], 'tools/list');
        const tools = (remote?.tools || []).map(decorateToolForMultiSite);
        if (isMultiSite) {
          tools.unshift({
            name: 'cfoci_list_sites',
            title: 'List Configured CFOCI Sites',
            description: 'List all CFOCI site aliases bridged by this MCP server.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
            inputSchema: { type: 'object', properties: {} }
          });
        }
        return { jsonrpc: '2.0', id, result: { tools } };
      }

      if (method === 'tools/call') {
        const toolName = String(params?.name || '');
        if (isMultiSite && toolName === 'cfoci_list_sites') {
          const payload = {
            default_site: sites[0].alias,
            sites: sites.map(s => ({ alias: s.alias, url: s.baseUrl }))
          };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload
            }
          };
        }

        const rawArgs = params?.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {};
        const siteAlias = isMultiSite ? rawArgs.site : undefined;
        if (isMultiSite) delete rawArgs.site;
        const targetSite = resolveSite(siteAlias);

        const remoteResult = await callRemoteRpc(targetSite, 'tools/call', {
          name: toolName,
          arguments: rawArgs
        }, id);
        return { jsonrpc: '2.0', id, result: remoteResult };
      }

      if (method === 'resources/list') {
        const baseResult = await getCachedMetadata(sites[0], 'resources/list');
        if (!isMultiSite) {
          return { jsonrpc: '2.0', id, result: baseResult };
        }
        const resources = [];
        for (const site of sites) {
          for (const resItem of baseResult?.resources || []) {
            const pathPart = String(resItem.uri).replace(/^cfoci:\/\//, '');
            resources.push({
              ...resItem,
              uri: `cfoci://${site.alias}/${pathPart}`,
              name: `[${site.alias}] ${resItem.name}`
            });
          }
        }
        return { jsonrpc: '2.0', id, result: { resources } };
      }

      if (method === 'resources/templates/list') {
        const result = await getCachedMetadata(sites[0], 'resources/templates/list');
        return { jsonrpc: '2.0', id, result };
      }

      if (method === 'resources/read') {
        let uri = String(params?.uri || '');
        let targetSite = sites[0];
        if (isMultiSite) {
          const match = uri.match(/^cfoci:\/\/([^/]+)\/(.+)$/);
          if (match && siteMap.has(match[1])) {
            targetSite = siteMap.get(match[1]);
            uri = `cfoci://${match[2]}`;
          }
        }
        const remoteResult = await callRemoteRpc(targetSite, 'resources/read', { uri }, id);
        return { jsonrpc: '2.0', id, result: remoteResult };
      }

      if (method === 'prompts/list') {
        const result = await getCachedMetadata(sites[0], 'prompts/list');
        return { jsonrpc: '2.0', id, result };
      }

      if (method === 'prompts/get') {
        const result = await callRemoteRpc(sites[0], 'prompts/get', params, id);
        return { jsonrpc: '2.0', id, result };
      }

      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (e) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: e?.rpcCode || -32603,
          message: e?.message || String(e)
        }
      };
    }
  }

  return { handleMessage, resolveSite, metadataCache };
}

export function startStdioServer(argv = process.argv.slice(2), env = process.env) {
  let config;
  try {
    config = parseBridgeConfig(argv, env);
  } catch (e) {
    process.stderr.write(`[cfoci-mcp-bridge] Configuration error: ${e.message}\n`);
    process.exit(1);
  }

  const dispatcher = createBridgeDispatcher(config);
  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false
  });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (_) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }

    if (Array.isArray(parsed)) {
      const results = (await Promise.all(parsed.map(item => dispatcher.handleMessage(item)))).filter(Boolean);
      if (results.length > 0) {
        process.stdout.write(`${JSON.stringify(results)}\n`);
      }
      return;
    }

    const response = await dispatcher.handleMessage(parsed);
    if (response !== null) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioServer();
}
