/**
 * Infinite Canvas 1.0 接入服务。
 *
 * 1.0 不再有 canvas-agent 桥接：本地 CLI 同时提供网页、/health 和 /mcp。
 * 本服务只负责发现/启动本地 CLI、维护 OpenCode V2 的 mcp.servers 配置，
 * 并把真实状态提供给扩展面板。所有写配置操作都先备份，并保留注释与格式。
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT ?? 0);
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
const HOME = homedir();
const DATA_DIR = process.env.OPENCHAMBER_SERVICE_DATA_DIR || join(HOME, '.openchamber-infinite-canvas');
const LOG_DIR = join(DATA_DIR, 'logs');
const CONFIG_FILE = process.env.OPENCODE_CONFIG_FILE || join(HOME, '.config', 'opencode', 'opencode.json');
const CANVAS_CONFIG_FILE = process.env.INFINITE_CANVAS_CONFIG_FILE || join(HOME, '.infinite-canvas', 'canvas-mcp.json');
const CANVAS_DATA_DIR = process.env.INFINITE_CANVAS_DATA_DIR || join(HOME, '.infinite-canvas', 'workspace');
const CLI_VERSION = '1.0.0';
const CLI_REL = join('node_modules', '@basketikun', 'infinite-canvas', 'dist', 'index.js');
const PROTOCOL_VERSION = 12;
const DEFAULT_PORT = readPort();
const DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;
const FORMATTING = { insertSpaces: true, tabSize: 2, eol: '\n' } as const;

type HealthInfo = {
  ok: boolean;
  compatible: boolean;
  protocolVersion: number;
  clients: number;
  hasCanvas: boolean;
};

type McpProbe = {
  reachable: boolean;
  toolCount: number;
  version: string;
  protocolVersion: string;
  error?: string;
};

type CliInfo = { installed: boolean; path: string | null; version: string };

type ConfigDoc = { text: string; value: Record<string, unknown> };

type Step = { name: string; ok: boolean; detail: string };

class ServiceError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

let ownedChild: ChildProcess | null = null;
let ownedUrl = '';
let spawnError = '';
let queue: Promise<unknown> = Promise.resolve();

function readPort(): number {
  const value = Number(process.env.INFINITE_CANVAS_PORT || 17371);
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : 17371;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
  const run = queue.then(work, work);
  queue = run.then(() => undefined, () => undefined);
  return run;
};

const log = (line: string): void => {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    writeFileSync(join(LOG_DIR, 'service.log'), `[${stamp}] ${line}\n`, { encoding: 'utf8', flag: 'a' });
  } catch { /* 日志失败不影响主流程 */ }
};

const send = (res: ServerResponse, status: number, body: unknown): void => {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
};

const readBody = (req: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  let size = 0;
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > 64 * 1024) {
      reject(new ServiceError(413, '请求体过大'));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

const readJsonFile = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
};

const normalizeBaseUrl = (raw: string): string => {
  const url = new URL(raw);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new ServiceError(400, 'Infinite Canvas 1.0 只能使用本机 HTTP 地址。');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ServiceError(400, '服务地址不能包含账号、查询参数或 fragment。');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
};

const configuredCanvasUrl = (): string | null => {
  const explicit = process.env.INFINITE_CANVAS_URL?.trim();
  if (explicit) return normalizeBaseUrl(explicit);
  const config = asRecord(readJsonFile(CANVAS_CONFIG_FILE));
  return typeof config?.url === 'string' && config.url.trim() ? normalizeBaseUrl(config.url.trim()) : null;
};

const candidateUrls = (): string[] => {
  const explicit = process.env.INFINITE_CANVAS_URL?.trim();
  if (explicit) return [normalizeBaseUrl(explicit)];
  return [...new Set([configuredCanvasUrl(), DEFAULT_URL].filter((value): value is string => Boolean(value)))];
};

async function requestJson(url: string, init: RequestInit = {}, timeoutMs = 2000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    if (!response.ok) throw new ServiceError(response.status, `服务返回 HTTP ${response.status}`);
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('text/event-stream')) {
      const payloads = text.split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .filter(Boolean);
      return JSON.parse(payloads.at(-1) || '{}');
    }
    return JSON.parse(text || '{}');
  } finally {
    clearTimeout(timer);
  }
}

const probeHealth = async (baseUrl: string): Promise<HealthInfo | null> => {
  try {
    const body = asRecord(await requestJson(`${baseUrl}/health`, {}, 900));
    if (!body || body.ok !== true) return null;
    const protocolVersion = Number(body.protocolVersion ?? 0);
    return {
      ok: true,
      compatible: protocolVersion === PROTOCOL_VERSION,
      protocolVersion,
      clients: Number(body.clients ?? 0),
      hasCanvas: Boolean(body.hasCanvas),
    };
  } catch {
    return null;
  }
};

const findRunningService = async (): Promise<string | null> => {
  for (const url of candidateUrls()) {
    const health = await probeHealth(url);
    if (health?.compatible) return url;
  }
  return null;
};

const currentServiceUrl = async (): Promise<string> => (await findRunningService()) || candidateUrls()[0] || DEFAULT_URL;

const cliCandidates = (): string[] => [
  process.env.INFINITE_CANVAS_JS || '',
  join(HOME, '.infinite-canvas', 'cli', CLI_REL),
  join(HOME, '.infinite-canvas', CLI_REL),
  join(DATA_DIR, 'runtime', CLI_REL),
].filter(Boolean);

const resolveCli = (): CliInfo => {
  for (const path of cliCandidates()) {
    if (!existsSync(path)) continue;
    const pkg = asRecord(readJsonFile(join(dirname(dirname(path)), 'package.json')));
    return { installed: true, path, version: typeof pkg?.version === 'string' ? pkg.version : CLI_VERSION };
  }
  return { installed: false, path: null, version: CLI_VERSION };
};

const cliInstallHint = (): string => [
  `找不到 Infinite Canvas ${CLI_VERSION} CLI。`,
  '安装命令：',
  `npm install --prefix "${join(HOME, '.infinite-canvas', 'cli')}" @basketikun/infinite-canvas@${CLI_VERSION}`,
  '已经装在别处的话，把用户环境变量 INFINITE_CANVAS_JS 指向 dist/index.js 后重启 OpenChamber。',
].join('\n');

const ensureService = async (): Promise<{ started: boolean; detail: string; url: string }> => {
  const running = await findRunningService();
  if (running) return { started: false, detail: '复用已运行的 1.0 本地服务', url: running };

  const target = candidateUrls()[0] || DEFAULT_URL;
  const existing = await probeHealth(target);
  if (existing && !existing.compatible) {
    throw new ServiceError(409, `${target} 正在运行，但协议版本是 ${existing.protocolVersion}，需要 Infinite Canvas 1.0（协议 ${PROTOCOL_VERSION}）。`);
  }

  const cli = resolveCli();
  if (!cli.installed || !cli.path) throw new ServiceError(500, cliInstallHint());
  const port = Number(new URL(target).port || (new URL(target).protocol === 'https:' ? 443 : 80));
  spawnError = '';
  const child = spawn(process.execPath, [cli.path, 'serve', '--data-dir', CANVAS_DATA_DIR, '--port', String(port)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  ownedChild = child;
  ownedUrl = target;
  child.once('error', (error) => { spawnError = error.message; });
  child.once('exit', (code) => {
    if (ownedChild === child) ownedChild = null;
    log(`本地服务退出 pid=${child.pid ?? '?'} code=${code ?? '?'}`);
  });
  child.unref();
  log(`启动本地服务 pid=${child.pid ?? '?'} url=${target} cli=${cli.path}`);

  for (let i = 0; i < 30; i += 1) {
    await sleep(500);
    const health = await probeHealth(target);
    if (health?.compatible) return { started: true, detail: `本地服务已启动（pid ${child.pid ?? '?'}）`, url: target };
    if (spawnError || child.exitCode !== null) {
      throw new ServiceError(500, `本地服务启动失败：${spawnError || `进程退出码 ${child.exitCode}`}`);
    }
  }
  throw new ServiceError(504, `本地服务启动超时：${target} 一直没就绪。可检查 Infinite Canvas 终端日志后再试。`);
};

const runPowerShell = (script: string): Promise<void> => new Promise((resolve, reject) => {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 10000 }, (error) => {
    if (error) reject(error);
    else resolve();
  });
});

const stopOwnedService = async (): Promise<{ stopped: boolean; detail: string }> => {
  const child = ownedChild;
  if (!child || child.exitCode !== null || !ownedUrl) {
    return { stopped: false, detail: '当前服务不是本扩展启动的，不会停止它。' };
  }
  const pid = child.pid;
  if (!pid) return { stopped: false, detail: '启动进程编号不可用，未执行停止。' };
  const script = [
    `$procId = ${pid}`,
    'Get-CimInstance Win32_Process -Filter "ParentProcessId=$procId" -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
    'Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue',
  ].join('; ');
  try {
    await runPowerShell(script);
  } catch (error) {
    throw new ServiceError(500, `停止扩展启动的服务失败：${(error as Error).message}`);
  }
  for (let i = 0; i < 20; i += 1) {
    await sleep(200);
    if (!(await probeHealth(ownedUrl))) {
      ownedChild = null;
      ownedUrl = '';
      log(`已停止扩展启动的服务 pid=${pid}`);
      return { stopped: true, detail: '扩展启动的本地服务已停止' };
    }
  }
  throw new ServiceError(500, '服务进程仍在运行，未按端口强制停止其他程序。');
};

const parseConfig = (text: string): ConfigDoc => {
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length) {
    const first = errors[0];
    throw new ServiceError(500, `opencode 配置第 ${first.offset + 1} 个字符附近不是合法 JSONC：${first.error}`);
  }
  const value = asRecord(parsed);
  if (!value) throw new ServiceError(500, 'opencode 配置顶层必须是对象。');
  return { text, value };
};

const readConfig = (): ConfigDoc => parseConfig(
  existsSync(CONFIG_FILE) ? readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '') : '{\n  "$schema": "https://opencode.ai/config.json"\n}\n',
);

const backupConfig = (text: string): void => {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '');
    writeFileSync(join(LOG_DIR, `opencode.backup.${stamp}.json`), text, 'utf8');
  } catch (error) {
    throw new ServiceError(500, `配置备份失败，已放弃写入：${(error as Error).message}`);
  }
};

const writeConfig = (text: string): void => {
  parseConfig(text);
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, text, 'utf8');
};

const mcpConfig = (baseUrl: string, on: boolean) => ({
  type: 'remote',
  url: `${baseUrl}/mcp`,
  oauth: false,
  protocol: 'legacy',
  timeout: { startup: 10000, catalog: 30000, execution: 120000 },
  disabled: !on,
});

const mcpState = (doc: ConfigDoc) => {
  const mcp = asRecord(doc.value.mcp);
  const servers = asRecord(mcp?.servers);
  const server = asRecord(servers?.['infinite-canvas']);
  return {
    configured: Boolean(server),
    enabled: Boolean(server) && server?.disabled !== true,
    url: typeof server?.url === 'string' ? server.url : '',
    legacy: Boolean(mcp && Object.prototype.hasOwnProperty.call(mcp, 'infinite-canvas')),
  };
};

const setMcp = (on: boolean, baseUrl: string): { changed: boolean; detail: string } => {
  const doc = readConfig();
  const before = mcpState(doc);
  let next = doc.text;
  if (before.legacy) {
    next = applyEdits(next, modify(next, ['mcp', 'infinite-canvas'], undefined, { formattingOptions: FORMATTING }));
  }
  next = applyEdits(next, modify(next, ['mcp', 'servers', 'infinite-canvas'], mcpConfig(baseUrl, on), { formattingOptions: FORMATTING }));
  parseConfig(next);
  if (next === doc.text) return { changed: false, detail: on ? 'MCP 已配置并启用' : 'MCP 已配置为禁用' };
  backupConfig(doc.text);
  writeConfig(next);
  return {
    changed: true,
    detail: on
      ? `OpenCode V2 MCP 已写入 mcp.servers${before.legacy ? '，并移除了旧顶层配置' : ''}`
      : 'OpenCode MCP 已禁用，本地服务与画布保持运行',
  };
};

const postMcp = async (baseUrl: string, body: unknown): Promise<Record<string, unknown>> => {
  const response = await requestJson(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  }, 3500);
  return asRecord(response) || {};
};

const probeMcp = async (baseUrl: string): Promise<McpProbe> => {
  try {
    const init = await postMcp(baseUrl, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'openchamber-infinite-canvas', version: '0.2.0' } },
    });
    const result = asRecord(init.result);
    const serverInfo = asRecord(result?.serverInfo);
    if (!serverInfo) throw new Error('初始化响应缺少 serverInfo');
    const list = await postMcp(baseUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const tools = asRecord(list.result)?.tools;
    return {
      reachable: true,
      toolCount: Array.isArray(tools) ? tools.length : 0,
      version: typeof serverInfo.version === 'string' ? serverInfo.version : '',
      protocolVersion: typeof result?.protocolVersion === 'string' ? result.protocolVersion : '',
    };
  } catch (error) {
    return { reachable: false, toolCount: 0, version: '', protocolVersion: '', error: error instanceof Error ? error.message : String(error) };
  }
};

const snapshot = async () => {
  const url = await currentServiceUrl();
  const health = await probeHealth(url);
  const cli = resolveCli();
  let mcp: ReturnType<typeof mcpState> & { path: string; error?: string } = {
    configured: false, enabled: false, url: '', legacy: false, path: CONFIG_FILE,
  };
  try {
    mcp = { ...mcpState(readConfig()), path: CONFIG_FILE };
  } catch (error) {
    mcp.error = error instanceof Error ? error.message : String(error);
  }
  const probe = health?.compatible ? await probeMcp(url) : { reachable: false, toolCount: 0, version: '', protocolVersion: '', error: '本地服务未运行或协议不兼容' };
  return {
    service: {
      url,
      responding: Boolean(health),
      listening: Boolean(health?.compatible),
      compatible: Boolean(health?.compatible),
      protocolVersion: health?.protocolVersion ?? 0,
      clients: health?.clients ?? 0,
      hasCanvas: Boolean(health?.hasCanvas),
      version: probe.version || cli.version,
      owned: Boolean(ownedChild && ownedChild.exitCode === null && ownedUrl === url),
      cliInstalled: cli.installed,
    },
    mcp: { ...mcp, reachable: probe.reachable, toolCount: probe.toolCount, serverVersion: probe.version, probeError: probe.error },
  };
};

const canvasLink = (baseUrl: string): string => `${baseUrl}/canvas?mode=recent`;

const waitForCanvas = async (): Promise<boolean> => {
  for (let i = 0; i < 30; i += 1) {
    await sleep(500);
    const url = await currentServiceUrl();
    const health = await probeHealth(url);
    if (health?.hasCanvas) return true;
  }
  return false;
};

const turnOn = async () => {
  const steps: Step[] = [];
  try {
    const service = await ensureService();
    steps.push({ name: '本地服务', ok: true, detail: service.detail });
    const mcp = setMcp(true, service.url);
    steps.push({ name: 'MCP 配置', ok: true, detail: mcp.detail });
    const probe = await probeMcp(service.url);
    steps.push({ name: 'MCP 握手', ok: probe.reachable, detail: probe.reachable ? `Infinite Canvas ${probe.version || '1.0'} · ${probe.toolCount} 个工具` : probe.error || '握手失败' });
    log(`开启：${steps.map((step) => step.detail).join('；')}`);
    return { ok: probe.reachable, steps, status: await snapshot(), openUrl: canvasLink(service.url) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    steps.push({ name: '开启', ok: false, detail: message });
    log(`开启失败：${message}`);
    return { ok: false, steps, status: await snapshot(), openUrl: '' };
  }
};

const turnOff = async () => {
  const steps: Step[] = [];
  try {
    const url = await currentServiceUrl();
    const mcp = setMcp(false, url);
    steps.push({ name: 'MCP 配置', ok: true, detail: mcp.detail });
    steps.push({ name: '本地服务', ok: true, detail: '保持运行；只有扩展自己启动的服务才能单独停止' });
    log(`断开接入：${mcp.detail}`);
    return { ok: true, steps, status: await snapshot(), openUrl: '' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    steps.push({ name: '断开接入', ok: false, detail: message });
    return { ok: false, steps, status: await snapshot(), openUrl: '' };
  }
};

const openCanvas = async () => {
  try {
    const service = await ensureService();
    return { ok: true, steps: [{ name: '本地服务', ok: true, detail: service.detail }], status: await snapshot(), openUrl: canvasLink(service.url) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, steps: [{ name: '打开画布', ok: false, detail: message }], status: await snapshot(), openUrl: '' };
  }
};

const server = createServer(async (req, res) => {
  try {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      send(res, 401, { error: 'Unauthorized' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      send(res, 200, await snapshot());
      return;
    }
    if (req.method === 'POST' && url.pathname === '/on') {
      await readBody(req);
      send(res, 200, await enqueue(turnOn));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/off') {
      await readBody(req);
      send(res, 200, await enqueue(turnOff));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/open') {
      await readBody(req);
      send(res, 200, await enqueue(openCanvas));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/stop') {
      await readBody(req);
      send(res, 200, await enqueue(async () => ({ ok: true, steps: [{ name: '本地服务', ok: true, ...await stopOwnedService() }], status: await snapshot(), openUrl: '' })));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/probe') {
      await readBody(req);
      send(res, 200, await enqueue(async () => ({ canvasReady: await waitForCanvas(), status: await snapshot() })));
      return;
    }
    send(res, 404, { error: 'Not found' });
  } catch (error) {
    const failure = error instanceof ServiceError ? error : new ServiceError(500, error instanceof Error ? error.message : String(error));
    send(res, failure.status, { error: failure.message });
  }
});

if (!PORT || !TOKEN) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required.');
  process.exit(1);
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Infinite Canvas 1.0 service listening on 127.0.0.1:${PORT}`);
});
