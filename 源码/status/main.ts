/** Infinite Canvas 1.0 状态卡片与侧边栏面板。 */
import { connectHost, HostRequestError } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';

type Status = {
  service: {
    url: string;
    responding: boolean;
    listening: boolean;
    compatible: boolean;
    protocolVersion: number;
    clients: number;
    hasCanvas: boolean;
    version: string;
    owned: boolean;
    cliInstalled: boolean;
  };
  mcp: {
    configured: boolean;
    enabled: boolean;
    url: string;
    legacy: boolean;
    path: string;
    reachable: boolean;
    toolCount: number;
    serverVersion: string;
    error?: string;
    probeError?: string;
  };
};

type Step = { name: string; ok: boolean; detail: string };
type ActionResult = { ok: boolean; steps: Step[]; status: Status; openUrl: string };
type ProbeResult = { canvasReady: boolean; status: Status };

const host = connectHost();
const root = document.querySelector<HTMLDivElement>('#root');
if (!root) throw new Error('#root 缺失');

const POLL_MS = 5000;
let status: Status | null = null;
let busy = false;
let note = '';
let noteTone: 'ok' | 'err' | '' = '';
let timer: ReturnType<typeof setTimeout> | null = null;
let polling = false;

const describe = (error: unknown): string => {
  if (error instanceof HostRequestError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
};

const call = async <T>(path: string, method: 'GET' | 'POST' = 'GET', body = '{}'): Promise<T> => {
  const result = await host.serviceRequest({ method, path, body: method === 'POST' ? body : undefined });
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(result.body);
  } catch {
    parsed = null;
  }
  if (result.status < 200 || result.status >= 300) {
    const message = parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
      ? String((parsed as { error: string }).error)
      : `服务返回 HTTP ${result.status}`;
    throw new Error(message);
  }
  return parsed as T;
};

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const row = (key: string, value: string, tone: 'ok' | 'warn' | 'err' | 'muted' | '' = '') => {
  const wrap = el('div', 'row');
  wrap.append(el('span', 'k', key));
  const valueNode = el('span', 'v', value);
  valueNode.title = value;
  if (tone) valueNode.dataset.tone = tone;
  wrap.append(valueNode);
  return wrap;
};

const summarize = (result: ActionResult): string => {
  const bad = result.steps.find((step) => !step.ok);
  if (bad) return `${bad.name}：${bad.detail}`;
  return result.steps.map((step) => step.detail).join('；');
};

const render = (): void => {
  const state = status;
  const rows = el('div', 'rows');
  const head = el('div', 'head');
  const dot = el('span', 'dot');
  const title = el('span', 'title', '无限画布');
  head.append(dot, title, el('span', 'spacer'), el('span', 'tag', state?.service.version ? `v${state.service.version}` : ''));

  if (!state) {
    dot.dataset.state = 'off';
    rows.append(row('状态', '正在读取…', 'muted'));
  } else {
    const connected = state.mcp.enabled && state.service.listening && state.mcp.reachable;
    dot.dataset.state = connected ? 'on' : state.service.listening ? 'half' : 'off';

    rows.append(state.service.listening
      ? row('服务', `运行中 · ${state.service.url.replace(/^https?:\/\//, '')} · 协议 ${state.service.protocolVersion}`, 'ok')
      : row('服务', state.service.responding ? `协议不兼容（${state.service.protocolVersion}）` : '未运行', state.service.responding ? 'err' : 'muted'));

    rows.append(state.service.hasCanvas
      ? row('画布', `已连接 · ${state.service.clients} 个页面`, 'ok')
      : row('画布', state.service.listening ? '等待打开本地画布' : '—', state.service.listening ? 'warn' : 'muted'));

    rows.append(state.mcp.enabled
      ? state.mcp.reachable
        ? row('MCP', `已连接 · ${state.mcp.toolCount} 个工具`, 'ok')
        : row('MCP', `已配置 · 握手失败${state.mcp.probeError ? `：${state.mcp.probeError}` : ''}`, 'err')
      : state.mcp.configured
        ? row('MCP', '已禁用', 'muted')
        : row('MCP', '未配置', 'muted'));
  }

  const actions = el('div', 'actions');
  const toggle = el('button', 'primary', busy ? '处理中…' : status?.mcp.enabled ? '断开接入' : '启动并接入');
  toggle.dataset.mode = status?.mcp.enabled ? 'on' : 'off';
  toggle.disabled = busy || !status;
  toggle.addEventListener('click', () => { void toggleFlow(); });

  const open = el('button', 'ghost', '打开画布');
  open.disabled = busy;
  open.addEventListener('click', () => { void openFlow(); });
  actions.append(toggle, open);

  if (state?.service.owned) {
    const stop = el('button', 'ghost', '停止服务');
    stop.disabled = busy;
    stop.addEventListener('click', () => { void stopFlow(); });
    actions.append(stop);
  }

  const noteNode = el('div', 'note', note);
  if (noteTone) noteNode.dataset.tone = noteTone;
  root.replaceChildren(head, rows, actions, noteNode);
};

const refresh = async (): Promise<void> => {
  try {
    status = await call<Status>('/status');
  } catch (error) {
    note = describe(error);
    noteTone = 'err';
  }
  render();
};

const toggleFlow = async (): Promise<void> => {
  if (!status) return;
  busy = true;
  note = '';
  noteTone = '';
  render();
  try {
    const turningOff = status.mcp.enabled;
    const result = await call<ActionResult>(turningOff ? '/off' : '/on', 'POST', '{}');
    status = result.status;
    noteTone = result.ok ? 'ok' : 'err';
    note = summarize(result);
    if (!turningOff && result.openUrl) {
      try {
        await host.openUrl(result.openUrl);
      } catch {
        note = `配置已完成，但没能自动打开网页：${result.openUrl}`;
        noteTone = 'err';
        return;
      }
      note = '画布页已打开，等它连上…';
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const probe = await call<ProbeResult>('/probe', 'POST', '{}');
      status = probe.status;
      note = probe.canvasReady ? '画布已连接，可以直接操作了' : '页面还在加载，连上后状态会自己变';
      noteTone = probe.canvasReady ? 'ok' : '';
    }
  } catch (error) {
    note = describe(error);
    noteTone = 'err';
    void host.toast({ kind: 'error', message: note }).catch(() => undefined);
  } finally {
    busy = false;
    render();
  }
};

const openFlow = async (): Promise<void> => {
  busy = true;
  note = '';
  noteTone = '';
  render();
  try {
    const result = await call<ActionResult>('/open', 'POST', '{}');
    status = result.status;
    if (!result.openUrl) throw new Error(summarize(result));
    await host.openUrl(result.openUrl);
    note = '已打开本地画布，等它连上…';
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const probe = await call<ProbeResult>('/probe', 'POST', '{}');
    status = probe.status;
    note = probe.canvasReady ? '画布已连接' : '页面还在加载，连上后状态会自己变';
    noteTone = probe.canvasReady ? 'ok' : '';
  } catch (error) {
    note = describe(error);
    noteTone = 'err';
  } finally {
    busy = false;
    render();
  }
};

const stopFlow = async (): Promise<void> => {
  busy = true;
  note = '';
  noteTone = '';
  render();
  try {
    const result = await call<ActionResult>('/stop', 'POST', '{}');
    status = result.status;
    note = summarize(result);
    noteTone = result.ok ? 'ok' : 'err';
  } catch (error) {
    note = describe(error);
    noteTone = 'err';
  } finally {
    busy = false;
    render();
  }
};

const poll = (): void => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(async () => {
    if (!busy) await refresh();
    poll();
  }, POLL_MS);
};

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
  document.body.dataset.surface = ctx.surface;
  render();
  void refresh();
  if (!polling) {
    polling = true;
    poll();
  }
});
