import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { nativeTools, nativeArguments, runNative, killTree, cliResult } from './native-cli.js';
import { sharedLogin } from './login.js';
import { uvxInvocation } from './uvx.js';

const key = id => JSON.stringify(id);
const modern = version => typeof version === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= '2026-07-28';
function authData(result) {
  if (result?.structuredContent) return result.structuredContent;
  try { return JSON.parse(result?.content?.find(item => item.type === 'text')?.text); } catch { return {}; }
}
function refreshFailed(message) {
  if (message?.error || !message?.result) return false;
  const data = authData(message.result);
  return data.status === 'expired' || ((data.status === 'error' || message.result.isError)
    && /auth|credentials|login/i.test([data.error, data.headless_error, ...message.result.content?.map(item => item.text || '') || []].join(' ')));
}
const refreshSucceeded = message => !!message?.result && !message.error && !message.result.isError && authData(message.result).status === 'success';
function authFailure(result) {
  const data = authData(result);
  if (!result?.isError && data?.status !== 'error') return false;
  const error = typeof data?.error === 'string' ? data.error : result?.isError ? result.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') : '';
  return /authentication|unauthenticated|credentials? (?:have |has )?expired|no auth(?:entication)? found|run ['"`]?nlm login/i.test(error || '');
}

const cliAdvice = "This MCP session supports login via nlm_login and other CLI commands via nlm_native_cli. If sign-in is required, tell the user that a browser may open and they may need to sign in, then call nlm_login. A successful nlm_login automatically reloads credentials via refresh_auth. These tools inherit this MCP session's browser and profile settings.";

// Inspect human-facing text only; schemas and structured results remain untouched.
export function addCliAdvice(message) {
  const suggestsCli = text => {
    if (typeof text !== 'string' || text.includes(cliAdvice)) return false;
    const plain = text.replace(/[`"']/g, '').replace(/\s+/g, ' ');
    return /\bnlm\s+(?!cli\b|mcp\b)[a-z][\w-]*\b/i.test(plain) && (/\b(?:bash|terminal|shell|command[- ]line)\b/i.test(plain)
      || /\b(?:run|execute|invoke|try|use)\b.{0,100}\bnlm\s+[a-z][\w-]*\b/i.test(plain));
  };
  const append = text => suggestsCli(text) ? text + '\n\n' + cliAdvice : text;
  let result = message.result;
  if (result && typeof result === 'object') {
    const instructions = append(result.instructions);
    let tools = result.tools;
    if (Array.isArray(tools)) {
      const mapped = tools.map(tool => {
        const description = append(tool?.description);
        return description === tool?.description ? tool : { ...tool, description };
      });
      if (mapped.some((tool, i) => tool !== tools[i])) tools = mapped;
    }
    let content = result.content;
    if ((refreshFailed(message) || authFailure(result) || (Array.isArray(content) && content.some(block => block.type === 'text' && suggestsCli(block.text))))
        && !(content || []).some(block => block.type === 'text' && block.text?.includes(cliAdvice))) {
      content = [...(content || []), { type: 'text', text: cliAdvice }];
    }
    if (instructions !== result.instructions || tools !== result.tools || content !== result.content) {
      result = { ...result, ...(instructions === result.instructions ? {} : { instructions }),
        ...(tools === result.tools ? {} : { tools }), ...(content === result.content ? {} : { content }) };
    }
  }
  const errorMessage = append(message.error?.message);
  const error = errorMessage === message.error?.message ? message.error : { ...message.error, message: errorMessage };
  return result === message.result && error === message.error ? message : { ...message, ...(result === message.result ? {} : { result }), ...(error === message.error ? {} : { error }) };
}

export class StdioProxy {
  constructor({ command, args = [], cwd = process.cwd(), env = process.env, nativeArgs, onExit = () => {} }) {
    Object.assign(this, { command, args: [...args], cwd, env: { ...env }, nativeArgs, onExit });
    this.requests = new Map();
    this.internalPrefix = `proxy-refresh-${randomUUID()}-`;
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
  emit(message, raw) {
    const outgoing = this.nativeArgs ? addCliAdvice(message) : message;
    this.output.write((outgoing === message && raw !== undefined ? raw : JSON.stringify(outgoing)) + '\n');
  }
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
      if (local) { local.canceled = true; if (!local.finishLogin) local.controller.abort(); return; }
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
      if (request) { this.requests.set(key(message.id), message); }
      this.child.stdin.write(line + '\n');
    } catch (error) {
      this.requests.delete(key(message.id));
      if (request) this.emit({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error.message } });
    }
  }
  async ensureStarted() {
    if (this.child || this.closed) return;
    const invocation = uvxInvocation(this.command, this.args);
    const child = spawn(invocation.command, invocation.args, { cwd: this.cwd, env: this.env, shell: false, windowsHide: true,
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
    if (!message.method && typeof message.id === 'string' && message.id.startsWith(this.internalPrefix)) { this.refreshes.get(id)?.(message); return; }
    const request = !message.method && this.requests.get(id);
    if (request?.method === 'initialize' && message.result) this.protocolVersion = message.result.protocolVersion;
    if (this.nativeArgs && request?.method === 'tools/list' && !request.params?.cursor && Array.isArray(message.result?.tools) && (message.result.resultType === undefined || message.result.resultType === 'complete')) {
      const names = new Set(nativeTools.map(tool => tool.name));
      message = { ...message, result: { ...message.result, tools: [...message.result.tools.filter(tool => !names.has(tool.name)), ...nativeTools] } };
      raw = JSON.stringify(message);
    }
    if (request?.method === 'tools/call' && request.params.name !== 'refresh_auth' && authFailure(message.result)) {
      this.requests.delete(id);
      this.callLocal(request, async signal => {
        const outcome = await this.recover(request, signal);
        const result = message.result;
        return { ...result, content: [...(result.content || []), { type: 'text', text: outcome.notice }] };
      });
      return;
    }
    if (!message.method) this.requests.delete(id);
    this.emit(message, raw);
  }
  native(name, input, signal) {
    return runNative({ command: this.command, args: this.nativeArgs, cwd: this.cwd, env: this.env, name, input, signal });
  }
  login(profile, since, signal, input = profile ? { profile } : {}) {
    nativeArguments('nlm_login', input);
    return sharedLogin({ directory: this.env.NOTEBOOKLM_MCP_CLI_PATH || this.cwd, profile: profile || '', since, signal,
      run: loginSignal => this.native('nlm_login', input, loginSignal) });
  }
  async loginAndRefresh(request, since, signal) {
    const result = await this.login(request.params.arguments?.profile, since, signal, request.params.arguments);
    if (result.isError) return result;
    signal.throwIfAborted();
    await this.ensureStarted();
    signal.throwIfAborted();
    const response = await this.refresh(request, signal);
    const payload = { ...result.structuredContent, auth_refreshed: refreshSucceeded(response),
      refresh_auth: response?.result || { error: response?.error?.message || 'Authentication refresh did not complete' } };
    return { ...cliResult(payload), ...(!payload.auth_refreshed ? { isError: true } : {}) };
  }
  callLocal(message, action) {
    const controller = new AbortController();
    const since = Date.now();
    const operation = { controller, finishLogin: !action && message.params.name === 'nlm_login' && !message.params.arguments?.check, canceled: false };
    this.localCalls.set(key(message.id), operation);
    operation.done = (async () => {
      const typed = modern(this.protocolVersion) ? { resultType: 'complete' } : {};
      try {
        const result = await (action ? action(controller.signal) : message.params.name === 'nlm_login' && !message.params.arguments?.check
          ? this.loginAndRefresh(message, since, controller.signal)
          : this.native(message.params.name, message.params.arguments, controller.signal));
        if (!this.closed && !operation.canceled && !controller.signal.aborted) this.emit({ jsonrpc: '2.0', id: message.id, result: { ...typed, ...result } });
      } catch (error) {
        if (!this.closed && !operation.canceled && !controller.signal.aborted) this.emit({ jsonrpc: '2.0', id: message.id, result: { ...typed, isError: true, content: [{ type: 'text', text: error.message }] } });
      } finally { this.localCalls.delete(key(message.id)); }
    })();
  }
  refresh(request, signal) {
    return new Promise(resolveRefresh => {
      const id = this.internalPrefix + randomUUID();
      const finish = response => { signal.removeEventListener('abort', cancel); this.refreshes.delete(key(id)); resolveRefresh(response); };
      const cancel = () => {
        if (this.child) this.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, ...(request.params?._meta ? { _meta: request.params._meta } : {}) } });
        finish(null);
      };
      this.refreshes.set(key(id), finish);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) { cancel(); return; }
      try { this.write({ jsonrpc: '2.0', id, method: 'tools/call', params: { ...request.params, name: 'refresh_auth', arguments: typeof request.params.arguments?.profile === 'string' ? { profile: request.params.arguments.profile } : {} } }); }
      catch { finish(null); }
    });
  }
  async recover(request, signal) {
    const profile = request.params.arguments?.profile || '';
    let attempt = this.recoveries.get(profile);
    if (!attempt) {
      const controller = new AbortController();
      attempt = { controller, subscribers: new Set() };
      attempt.done = Promise.resolve().then(async () => {
        const response = await this.refresh(request, controller.signal);
        const notice = refreshSucceeded(response)
          ? 'Proxy: authentication was refreshed successfully. The original operation was not retried.'
          : 'Proxy: authentication refresh failed. Tell the user they may need to sign in through a browser, then call nlm_login. The original operation was not retried.';
        return { response, notice };
      }).catch(() => ({ response: null, notice: 'Proxy: authentication recovery did not complete. The original operation was not retried.' }))
        .finally(() => this.recoveries.delete(profile));
      this.recoveries.set(profile, attempt);
    }
    const leave = () => { attempt.subscribers.delete(signal); if (!attempt.subscribers.size) attempt.controller.abort(); };
    attempt.subscribers.add(signal); signal.addEventListener('abort', leave, { once: true });
    if (signal.aborted) leave();
    try { return await attempt.done; }
    finally { signal.removeEventListener('abort', leave); leave(); }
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
