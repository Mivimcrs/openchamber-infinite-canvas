#!/usr/bin/env node
/** 用假 1.0 服务和临时 JSONC 配置验收扩展服务，不碰用户真实配置。 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const tmpRoot = join(root, 'tmp');
mkdirSync(tmpRoot, { recursive: true });
const workDir = mkdtempSync(join(tmpRoot, 'canvas-smoke-'));
const home = join(workDir, 'home');
const configPath = join(home, 'opencode.json');
const canvasConfigPath = join(workDir, 'canvas-mcp.json');
const token = 'smoke-token';
const tools = [
  'canvas_get_state', 'canvas_get_nodes', 'canvas_list_models', 'canvas_apply_ops',
  'canvas_list_references', 'canvas_insert_media', 'canvas_view_image',
  'canvas_create_text_nodes', 'canvas_create_generation_flow', 'generation_get_status',
  'prompts_search', 'assets_list', 'assets_add',
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = () => new Promise((resolve, reject) => {
  const server = createNetServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    server.close((error) => error ? reject(error) : resolve(port));
  });
});

const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

const close = (server) => new Promise((resolve) => server.close(resolve));

let fakeCanvas;
let extension;
let extensionOutput = '';

try {
  const canvasPort = await freePort();
  const canvasUrl = `http://127.0.0.1:${canvasPort}`;
  fakeCanvas = createHttpServer(async (req, res) => {
    const url = new URL(req.url || '/', canvasUrl);
    const json = (body, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/health') return json({ ok: true, protocolVersion: 12, clients: 0, hasCanvas: false });
    if (req.method === 'GET' && url.pathname === '/config') return json({ ok: true, protocolVersion: 12, url: canvasUrl });
    if (req.method === 'POST' && url.pathname === '/mcp') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      if (body.method === 'initialize') return json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'infinite-canvas', version: '1.0.0' }, capabilities: { tools: {} } } });
      if (body.method === 'tools/list') return json({ jsonrpc: '2.0', id: body.id, result: { tools: tools.map((name) => ({ name })) } });
    }
    json({ error: 'not found' }, 404);
  });
  const fakePort = await listen(fakeCanvas);
  const fakeUrl = `http://127.0.0.1:${fakePort}`;

  mkdirSync(home, { recursive: true });
  writeFileSync(configPath, `{
  // 这段注释和 other 配置必须保留
  "$schema": "https://opencode.ai/config.json",
  "theme": "dark",
  "mcp": {
    "markitdown": { "type": "local", "command": ["markitdown"] },
    "servers": {
      "other": { "type": "local", "command": ["other-mcp"], },
    },
    "infinite-canvas": { "type": "local", "command": ["node", "old-canvas-agent", "mcp"], "enabled": true },
  },
}
`, 'utf8');
  writeFileSync(canvasConfigPath, JSON.stringify({ url: fakeUrl }, null, 2), 'utf8');

  const extensionPort = await freePort();
  extension = spawn(process.execPath, [join(root, 'service', 'main.mjs')], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OPENCHAMBER_SERVICE_PORT: String(extensionPort),
      OPENCHAMBER_SERVICE_TOKEN: token,
      OPENCHAMBER_SERVICE_DATA_DIR: join(workDir, 'data'),
      OPENCODE_CONFIG_FILE: configPath,
      INFINITE_CANVAS_CONFIG_FILE: canvasConfigPath,
      INFINITE_CANVAS_URL: fakeUrl,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  extension.stdout.on('data', (chunk) => { extensionOutput += chunk; });
  extension.stderr.on('data', (chunk) => { extensionOutput += chunk; });

  const base = `http://127.0.0.1:${extensionPort}`;
  const request = async (path, method = 'GET', body = '{}', authorized = true) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(authorized ? { authorization: `Bearer ${token}` } : {}) },
      body: method === 'POST' ? body : undefined,
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  let ready = false;
  for (let i = 0; i < 50; i += 1) {
    try {
      if ((await request('/health')).status === 200) { ready = true; break; }
    } catch { /* 服务还没起来 */ }
    await delay(100);
  }
  assert.equal(ready, true, `扩展服务未启动：${extensionOutput}`);
  assert.equal((await request('/health', 'GET', '{}', false)).status, 401);

  const initial = await request('/status');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.service.listening, true);
  assert.equal(initial.body.service.protocolVersion, 12);
  assert.equal(initial.body.service.version, '1.0.0');
  assert.equal(initial.body.mcp.reachable, true);
  assert.equal(initial.body.mcp.toolCount, 13);
  assert.equal(initial.body.mcp.legacy, true);

  const on = await request('/on', 'POST');
  assert.equal(on.status, 200);
  assert.equal(on.body.ok, true);
  assert.equal(on.body.openUrl, `${fakeUrl}/canvas?mode=recent`);
  const enabledText = readFileSync(configPath, 'utf8');
  assert.match(enabledText, /这段注释和 other 配置必须保留/);
  const errors = [];
  const enabledConfig = parse(enabledText, errors, { allowTrailingComma: true });
  assert.deepEqual(errors, []);
  assert.equal(enabledConfig.theme, 'dark');
  assert.deepEqual(enabledConfig.mcp.servers.other.command, ['other-mcp']);
  assert.equal(enabledConfig.mcp['infinite-canvas'], undefined);
  assert.deepEqual(enabledConfig.mcp.servers['infinite-canvas'], {
    type: 'remote',
    url: `${fakeUrl}/mcp`,
    oauth: false,
    protocol: 'legacy',
    timeout: { startup: 10000, catalog: 30000, execution: 120000 },
    disabled: false,
  });

  const off = await request('/off', 'POST');
  assert.equal(off.body.ok, true);
  assert.equal(off.body.status.service.listening, true);
  const disabledConfig = parse(readFileSync(configPath, 'utf8'), [], { allowTrailingComma: true });
  assert.equal(disabledConfig.mcp.servers['infinite-canvas'].disabled, true);
  assert.equal((await fetch(`${fakeUrl}/health`)).status, 200, '关闭接入不能停止外部画布服务');

  const open = await request('/open', 'POST');
  assert.equal(open.body.ok, true);
  assert.equal(open.body.openUrl, `${fakeUrl}/canvas?mode=recent`);
  const stop = await request('/stop', 'POST');
  assert.equal(stop.body.ok, true);
  assert.match(stop.body.steps[0].detail, /不是本扩展启动/);
  assert.equal((await fetch(`${fakeUrl}/health`)).status, 200, '不能停止外部画布服务');

  writeFileSync(configPath, '{\n  "$schema": "https://opencode.ai/config.json"\n}\n', 'utf8');
  const created = await request('/on', 'POST');
  assert.equal(created.body.ok, true);
  const createdConfig = parse(readFileSync(configPath, 'utf8'), [], { allowTrailingComma: true });
  assert.equal(createdConfig.mcp.servers['infinite-canvas'].url, `${fakeUrl}/mcp`);

  writeFileSync(configPath, '{\n  "mcp": {}\n}\n', 'utf8');
  const filled = await request('/on', 'POST');
  assert.equal(filled.body.ok, true);
  const filledConfig = parse(readFileSync(configPath, 'utf8'), [], { allowTrailingComma: true });
  assert.equal(filledConfig.mcp.servers['infinite-canvas'].disabled, false);

  const invalid = '{\n  "mcp": { "servers": [ }\n';
  writeFileSync(configPath, invalid, 'utf8');
  const rejected = await request('/on', 'POST');
  assert.equal(rejected.body.ok, false);
  assert.equal(readFileSync(configPath, 'utf8'), invalid, '非法 JSONC 必须原样保留');

  console.log('smoke OK：1.0 服务发现、V2 JSONC 配置迁移、MCP 握手、开关与外部服务保护均通过');
} finally {
  if (extension && extension.exitCode === null) extension.kill();
  if (fakeCanvas?.listening) await close(fakeCanvas);
  rmSync(workDir, { recursive: true, force: true });
}
