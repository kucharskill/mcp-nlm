import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { nativeTools, runNative, killTree } from './native-cli.js';

const key = id => JSON.stringify(id);
const modern = version => typeof version === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= '2026-07-28';
function authFailure(result) {
  let data = result?.structuredContent;
  if (!data) { try { data = JSON.parse(result?.content?.find(item => item.type === 'text')?.text); } catch {} }
  if (!result?.isError && data?.status !== 'error') return false;
  const error = typeof data?.error === 'string' ? data.error : result?.isError ? result.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') : '';
  return /authentication|unauthenticated|credentials? (?:have |has )?expired|no auth(?:entication)? found|run ['"`]?nlm login/i.test(error || '');
}

export class StdioProxy {
  constructor({ command, args = [], cwd = process.cwd(), env = process.env, nativeArgs, onExit = () => {} }) {
    Object.assign(this, { command, args: [...args], cwd, env: { ...env }, nativeArgs, onExit });
    this.requests = new Map();
    this.localCalls = new Map();
    this.refreshes = new Map();
    this.recoveries = new Map();
    this.queue = Promise.resolve();
    this.closed = false;
  }

  connect(input, output) {
    this.output = output;
    this.lines = createInterface({ input, crlfDelay: Infinity });
    this.lines.on('line', line => {
      try { if (this.localPing(JSON.parse(line))) return; } catch {}
      this.queue = this.queue.then(() => this.receive(line)).catch(error => process.stderr.write(`mcp-nlm: ${error.message}\n`));
    });
    this.lines.on('close', () => { void this.close(); });
  }
  emit(message) { this.output.write(JSON.stringify(message) + '\n'); }
  write(message) { this.child.stdin.write(JSON.stringify(message) + '\n'); }
  localPing(message) {
    if (message?.method !== 'ping') return false;
    const version = message.params?._meta?.['io.modelcontextprotocol/protocolVersion'] || this.protocolVersion;
    if (Object.hasOwn(message, 'id')) this.emit(modern(version)
      ? { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'ping is not part of modern MCP' } }
      : { jsonrpc: '2.0', id: message.id, result: {} });
    return true;
  }
  async receive(line) {
    let message;
    try { message = JSON.parse(line); }
    catch { this.emit({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    if (this.closed || this.localPing(message)) return;
    const version = message.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
    if (version) this.protocolVersion = version;
    if (message.method === 'notifications/cancelled') {
      const id = key(message.params?.requestId);
      const local = this.localCalls.get(id);
      if (local) { local.controller.abort(); return; }
      this.requests.delete(id);
    }
    if (this.nativeArgs && message.method === 'tools/call' && Object.hasOwn(message, 'id') && nativeTools.some(tool => tool.name === message.params?.name)) {
      this.callLocal(message); return;
    }
    const request = message.method && Object.hasOwn(message, 'id');
    if (!request && !this.child) return;
    try {
      await this.ensureStarted();
      if (this.closed) return;
      if (request) this.requests.set(key(message.id), message);
      this.child.stdin.write(line + '\n');
    } catch (error) {
      this.requests.delete(key(message.id));
      if (request) this.emit({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error.message } });
    }
  }
  async ensureStarted() {
    if (this.child || this.closed) return;
    const child = spawn(this.command, this.args, { cwd: this.cwd, env: this.env, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.backendDone = new Promise(resolveExit => child.once('close', resolveExit));
    child.stdin.on('error', () => {});
    child.stderr.pipe(process.stderr, { end: false });
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      try { this.upstream(JSON.parse(line), line); }
      catch (error) { process.stderr.write(`mcp-nlm: invalid upstream message: ${error.message}\n`); }
    });
    child.once('close', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      for (const request of this.requests.values()) this.emit({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: `Upstream exited (${signal || code})` } });
      this.requests.clear();
      for (const finish of this.refreshes.values()) finish(null);
      if (!this.closed) { void this.close(); this.onExit(code || 1); }
    });
    await new Promise((resolveSpawn, reject) => { child.once('spawn', resolveSpawn); child.once('error', reject); });
  }
  upstream(message, raw) {
    if (message.method === 'ping') {
      if (Object.hasOwn(message, 'id')) this.write(modern(this.protocolVersion)
        ? { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'ping is not part of modern MCP' } }
        : { jsonrpc: '2.0', id: message.id, result: {} });
      return;
    }
    const id = key(message.id);
    if (!message.method && this.refreshes.has(id)) { this.refreshes.get(id)(message); return; }
    const request = !message.method && this.requests.get(id);
    if (request?.method === 'initialize' && message.result) this.protocolVersion = message.result.protocolVersion;
    if (this.nativeArgs && request?.method === 'tools/list' && !request.params?.cursor && Array.isArray(message.result?.tools) && (message.result.resultType === undefined || message.result.resultType === 'complete')) {
      const names = new Set(nativeTools.map(tool => tool.name));
      message = { ...message, result: { ...message.result, tools: [...message.result.tools.filter(tool => !names.has(tool.name)), ...nativeTools] } };
      raw = JSON.stringify(message);
    }
    if (request?.method === 'tools/call' && request.params?.name !== 'refresh_auth' && authFailure(message.result)) {
      void this.recover(message, request); return;
    }
    if (!message.method) this.requests.delete(id);
    this.output.write(raw + '\n');
  }
  callLocal(message) {
    const controller = new AbortController();
    const operation = { controller };
    this.localCalls.set(key(message.id), operation);
    operation.done = (async () => {
      const typed = modern(this.protocolVersion) ? { resultType: 'complete' } : {};
      try {
        const result = await runNative({ command: this.command, args: this.nativeArgs, cwd: this.cwd, env: this.env,
          name: message.params.name, input: message.params.arguments, signal: controller.signal });
        if (!this.closed && !controller.signal.aborted) this.emit({ jsonrpc: '2.0', id: message.id, result: { ...typed, ...result } });
      } catch (error) {
        if (!this.closed && !controller.signal.aborted) this.emit({ jsonrpc: '2.0', id: message.id, result: { ...typed, isError: true, content: [{ type: 'text', text: error.message }] } });
      } finally { this.localCalls.delete(key(message.id)); }
    })();
  }
  async recover(message, request) {
    const profile = request.params?.arguments?.profile;
    const group = typeof profile === 'string' ? profile : '';
    if (!this.recoveries.has(group)) {
      const refresh = new Promise(resolveRefresh => {
        const id = `proxy-refresh-${randomUUID()}`;
        const finish = response => { this.refreshes.delete(key(id)); resolveRefresh(response); };
        this.refreshes.set(key(id), finish);
        this.write({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'refresh_auth', arguments: group ? { profile: group } : {}, ...(request.params?._meta ? { _meta: request.params._meta } : {}) } });
      }).finally(() => this.recoveries.delete(group));
      this.recoveries.set(group, refresh);
    }
    const response = await this.recoveries.get(group);
    if (this.closed || !this.requests.has(key(message.id))) return;
    let data = response?.result?.structuredContent;
    if (!data) { try { data = JSON.parse(response?.result?.content?.find(item => item.type === 'text')?.text); } catch {} }
    const recovered = !response?.error && !response?.result?.isError && data?.status === 'success';
    const text = recovered
      ? 'Proxy: authentication was refreshed successfully. The original operation was not retried. Retry it if still needed; interactive login is not required.'
      : 'Proxy: one authentication refresh attempt failed. The original operation was not retried. Interactive nlm_login may be required.';
    this.emit({ ...message, result: { ...message.result, content: [...(message.result.content || []), { type: 'text', text }] } });
    this.requests.delete(key(message.id));
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = Promise.resolve().then(async () => {
    this.lines?.close();
    for (const operation of this.localCalls.values()) operation.controller.abort();
    if (this.child) killTree(this.child);
    await Promise.allSettled([this.backendDone, ...[...this.localCalls.values()].map(operation => operation.done)]);
    });
    return this.closing;
  }
}
