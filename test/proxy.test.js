import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { StdioProxy } from '../proxy.js';
import { nativeTools } from '../native-cli.js';
import { fixture } from '../fixtures/auth-backend.mjs';
const pause = ms => new Promise(resolveWait => setTimeout(resolveWait, ms));
async function until(predicate) {
  const end = Date.now() + 5000;
  while (!(await predicate())) { if (Date.now() > end) throw Error('Test timed out'); await pause(10); }
}
async function setup(t, auth = false, extraEnv = {}) {
  await mkdir('.tmp/tests', { recursive: true });
  const dir = await mkdtemp(resolve('.tmp/tests/adapter-'));
  const log = join(dir, 'events.jsonl'); const state = join(dir, 'state.json');
  await writeFile(log, ''); await writeFile(state, '{"version":"1"}');
  const env = { ...process.env, FIXTURE_LOG: log, FIXTURE_STATE: state, NOTEBOOKLM_MCP_CLI_PATH: join(dir, 'data'), NATIVE_PID_FILE: join(dir, 'native.pid'), ...extraEnv };
  const input = new PassThrough(), output = new PassThrough();
  const messages = []; let buffered = '';
  output.on('data', data => {
    buffered += data;
    for (let i; (i = buffered.indexOf('\n')) >= 0;) { messages.push(JSON.parse(buffered.slice(0, i))); buffered = buffered.slice(i + 1); }
  });
  const proxy = new StdioProxy({ command: process.execPath, args: auth ? ['--input-type=module', '-e', fixture] : [resolve('fixtures/backend.mjs')],
    nativeArgs: [resolve('fixtures/native-cli.mjs')], cwd: dir, env });
  proxy.connect(input, output);
  t.after(async () => { await proxy.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  let sequence = 0;
  const send = m => input.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const request = async (method, params = {}) => {
    const id = ++sequence; send({ id, method, params });
    await until(() => messages.some(m => m.id === id && !m.method));
    return messages.find(m => m.id === id && !m.method);
  };
  const events = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  return { proxy, request, send, messages, input, dir, env, events };
}
const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };

test('legacy ping is local and modern ping is rejected without a backend', async t => {
  const s = await setup(t);
  assert.deepEqual((await s.request('ping')).result, {});
  assert.equal((await s.request('ping', { _meta: meta })).error.code, -32601);
  assert.equal(s.proxy.child, undefined); assert.deepEqual(await s.events(), []);
});

test('discovery has no cache or idle shutdown and retains all upstream fields and schemas', async t => {
  const s = await setup(t);
  await s.request('server/discover', { _meta: meta });
  const first = await s.request('tools/list', { _meta: meta });
  await pause(150);
  const second = await s.request('tools/list', { _meta: meta });
  assert.deepEqual(second.result, first.result);
  assert.equal((await s.events()).filter(e => e.method === 'tools/list').length, 2);
  assert.ok(s.proxy.child); assert.equal((await s.events()).filter(e => e.method === 'spawn').length, 1);
  assert.equal(first.result.ttlMs, 0); assert.equal(first.result.cacheScope, 'private');
  assert.deepEqual(first.result.futureField, { keep: ['all', 'fields'] });
  assert.equal(first.result.tools[0].inputSchema.properties.sessionId.type, 'string');
  assert.deepEqual(first.result.tools.slice(-2), nativeTools);
  assert.equal((await readdir(s.dir)).some(name => /cache|discovery|env-startup/.test(name)), false);
});

test('tool additions occur on the first page only; upstream operation passes through', async t => {
  const s = await setup(t);
  const page = await s.request('tools/list', { cursor: 'next', _meta: meta });
  assert.equal(page.result.tools.length, 1); assert.equal(page.result.nextCursor, 'opaque-session-cursor');
  const operation = await s.request('tools/call', { name: 'read', arguments: { value: 'untouched' }, _meta: meta });
  assert.equal(operation.result.structuredContent.params.arguments.value, 'untouched');
});

test('native CLI preserves argv, cwd, shared data path, output and exit code without starting MCP backend', async t => {
  const s = await setup(t); await mkdir(join(s.dir, 'other'));
  const result = await s.request('tools/call', { name: 'nlm_native_cli', arguments: { args: ['--fail', 'a b', '$(not-a-shell)', '--profile=work'], cwd: 'other' }, _meta: meta });
  assert.equal(result.result.resultType, 'complete'); assert.equal(result.result.isError, true);
  const payload = result.result.structuredContent; const output = JSON.parse(payload.stdout);
  assert.deepEqual(output.args, ['--fail', 'a b', '$(not-a-shell)', '--profile=work']);
  assert.equal(output.cwd, join(s.dir, 'other')); assert.equal(output.data, s.env.NOTEBOOKLM_MCP_CLI_PATH);
  assert.equal(payload.exit_code, 7); assert.equal(payload.stderr.trim(), 'fixture-stderr');
  assert.equal(s.proxy.child, undefined);
});

test('login and login check use upstream CLI and the same profile directory', async t => {
  const s = await setup(t, true);
  const login = (await s.request('tools/call', { name: 'nlm_login', arguments: { profile: 'work profile' } })).result.structuredContent;
  assert.deepEqual(JSON.parse(login.stdout).args, ['login', '--storage', 'file', '--profile', 'work profile']);
  assert.equal(login.auth_refreshed, true);
  assert.equal(login.refresh_auth.structuredContent.status, 'success');
  const check = (await s.request('tools/call', { name: 'nlm_login', arguments: { check: true } })).result.structuredContent;
  assert.deepEqual(JSON.parse(check.stdout).args, ['login', '--storage', 'file', '--check']);
  const help = (await s.request('tools/call', { name: 'nlm_native_cli' })).result.structuredContent;
  assert.deepEqual(JSON.parse(help.stdout).args, ['--help']);
  assert.deepEqual(await s.events(), []);
});

test('invalid local inputs return tool errors without launching processes', async t => {
  const s = await setup(t);
  for (const [name, args] of [['nlm_login', { profile: 42 }], ['nlm_login', { check: 'yes' }], ['nlm_native_cli', { args: 'not an array' }], ['nlm_native_cli', { cwd: '' }], ['nlm_native_cli', { shell: true }]]) {
    const response = await s.request('tools/call', { name, arguments: args }); assert.equal(response.result.isError, true);
  }
  assert.equal(s.proxy.localCalls.size, 0); assert.deepEqual(await s.events(), []);
});

test('native output is bounded while both streams are drained', async t => {
  const s = await setup(t);
  const result = (await s.request('tools/call', { name: 'nlm_native_cli', arguments: { args: ['--large'] } })).result.structuredContent;
  assert.equal(result.stdout.length, 1024 * 1024); assert.equal(result.stderr.length, 1024 * 1024);
  assert.equal(result.stdout_truncated, true); assert.equal(result.stderr_truncated, true); assert.equal(result.exit_code, 0);
});

for (const mode of ['cancel', 'disconnect']) test(`${mode} terminates a running native CLI without a late result`, async t => {
  const s = await setup(t);
  s.send({ id: 100, method: 'tools/call', params: { name: 'nlm_native_cli', arguments: { args: ['--wait'] } } });
  let pid; await until(async () => { try { pid = Number(await readFile(s.env.NATIVE_PID_FILE, 'utf8')); return !!pid; } catch { return false; } });
  if (mode === 'cancel') s.send({ method: 'notifications/cancelled', params: { requestId: 100 } });
  else s.input.end();
  await until(() => !s.proxy.localCalls.size);
  assert.throws(() => process.kill(pid, 0));
  assert.equal(s.messages.some(m => m.id === 100), false);
  if (mode === 'cancel') assert.deepEqual((await s.request('ping')).result, {});
});

test('auth recovery shares a refresh, preserves errors and never retries operations', async t => {
  const s = await setup(t, true);
  const [a, b] = await Promise.all([s.request('tools/call', { name: 'expired', arguments: { profile: 'same' } }), s.request('tools/call', { name: 'expired', arguments: { profile: 'same' } })]);
  assert.equal(a.result.isError, true); assert.ok(a.result.content.some(block => block.text?.includes('not retried')));
  assert.ok(b.result.content.some(block => block.text?.includes('refreshed successfully')));
  const state = (await s.request('stats')).result;
  assert.deepEqual(state, { refreshCount: 1, operationCount: 2 });
});

test('legacy initialization, client/server requests and upstream notifications pass through', async t => {
  const s = await setup(t, true);
  const init = await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-11-25');
  s.send({ method: 'notifications/initialized' });
  const result = await s.request('server-request', { value: 1 }); assert.equal(result.result.ready, true);
  assert.ok(s.messages.some(m => m.id === 'server-1' && m.method === 'sampling/createMessage'));
  s.send({ id: 'server-1', result: { sampled: true } });
  await until(() => s.messages.some(m => m.method === 'notifications/fixture'));
});

test('backend crash fails outstanding work and closes adapter instead of replaying operations', async t => {
  const s = await setup(t, true);
  const result = await s.request('crash'); assert.equal(result.error.code, -32603);
  assert.equal(s.proxy.closed, true); assert.equal(s.proxy.child, null);
});


test('ordinary errors, successful auth text, and explicit refresh remain transparent', async t => {
  const s = await setup(t, true);
  for (const name of ['ordinary-error', 'success-with-auth-text']) {
    const result = (await s.request('tools/call', { name })).result;
    assert.equal(result.content.length, name === 'ordinary-error' ? 1 : 2);
    assert.equal(result.content[0].text, name === 'ordinary-error' ? 'Invalid notebook id' : 'Authentication expired. Run nlm login');
  }
  assert.equal((await s.request('stats')).result.refreshCount, 0);
  const refresh = (await s.request('tools/call', { name: 'refresh_auth', arguments: { profile: 'fail' } })).result;
  assert.equal(refresh.structuredContent.status, 'error');
  assert.equal((await s.request('stats')).result.refreshCount, 1);
});

test('failed auth refresh retains original failure and suggests login without replay', async t => {
  const s = await setup(t, true);
  const result = (await s.request('tools/call', { name: 'expired', arguments: { profile: 'fail' } })).result;
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'Authentication expired. Run nlm login');
  assert.ok(result.content[1].text.includes('refresh failed'));
  assert.deepEqual((await s.request('stats')).result, { refreshCount: 1, operationCount: 1 });
});



for (const name of ['refresh_auth', 'expired']) test(`failed ${name} suggests explicit login and never opens a browser`, async t => {
  const s = await setup(t, true);
  s.proxy.env.LOGIN_LOG = join(s.dir, 'logins.jsonl'); s.proxy.env.AUTH_STATE_FILE = join(s.dir, 'auth-state');
  await writeFile(s.proxy.env.LOGIN_LOG, '');
  const response = await s.request('tools/call', { name, arguments: { profile: 'recover' } });
  assert.ok(response.result.content.some(block => block.text?.includes('tell the user')));
  assert.ok(response.result.content.some(block => block.text?.includes('nlm_login')));
  assert.equal((await readFile(s.proxy.env.LOGIN_LOG, 'utf8')).trim(), '');
  assert.deepEqual((await s.request('stats')).result, { refreshCount: 1, operationCount: name === 'expired' ? 1 : 0 });
});

test('explicit login automatically refreshes the running backend', async t => {
  const s = await setup(t, true);
  s.proxy.env.LOGIN_LOG = join(s.dir, 'logins.jsonl'); s.proxy.env.AUTH_STATE_FILE = join(s.dir, 'auth-state');
  await writeFile(s.proxy.env.LOGIN_LOG, '');
  await s.request('stats');
  const response = await s.request('tools/call', { name: 'nlm_login', arguments: { profile: 'recover' } });
  assert.equal(response.result.structuredContent.auth_refreshed, true);
  assert.equal(response.result.structuredContent.refresh_auth.structuredContent.status, 'success');
  assert.deepEqual((await s.request('stats')).result, { refreshCount: 1, operationCount: 0 });
});

test('failed explicit login does not refresh or retry', async t => {
  const s = await setup(t, true);
  s.proxy.env.LOGIN_LOG = join(s.dir, 'logins.jsonl'); s.proxy.env.AUTH_STATE_FILE = join(s.dir, 'auth-state'); s.proxy.env.LOGIN_FAIL = '1';
  await writeFile(s.proxy.env.LOGIN_LOG, '');
  const response = await s.request('tools/call', { name: 'nlm_login', arguments: { profile: 'recover' } });
  assert.equal(response.result.isError, true); assert.equal(s.proxy.child, undefined);
  assert.deepEqual((await s.request('stats')).result, { refreshCount: 0, operationCount: 0 });
});

test('failed post-login refresh is reported without a login loop', async t => {
  const s = await setup(t, true);
  s.proxy.env.LOGIN_LOG = join(s.dir, 'logins.jsonl'); s.proxy.env.AUTH_STATE_FILE = join(s.dir, 'auth-state');
  await writeFile(s.proxy.env.LOGIN_LOG, '');
  const response = await s.request('tools/call', { name: 'nlm_login', arguments: { profile: 'recover-broken' } });
  assert.equal(response.result.isError, true); assert.equal(response.result.structuredContent.auth_refreshed, false);
  assert.equal((await readFile(s.proxy.env.LOGIN_LOG, 'utf8')).trim().split('\n').length, 1);
  assert.deepEqual((await s.request('stats')).result, { refreshCount: 1, operationCount: 0 });
});

test('canceling one subscriber does not stop a shared refresh', async t => {
  const s = await setup(t, true);
  for (const id of [200, 201]) s.send({ id, method: 'tools/call', params: { name: 'expired', arguments: { profile: 'late' } } });
  await until(() => s.proxy.recoveries.size === 1 && s.proxy.localCalls.size === 2);
  s.send({ method: 'notifications/cancelled', params: { requestId: 200 } });
  await until(() => s.messages.some(m => m.id === 201));
  assert.equal(s.messages.some(m => m.id === 200), false);
  assert.deepEqual((await s.request('stats')).result, { refreshCount: 1, operationCount: 2 });
});

test('disconnect stops an explicit login and releases its lock', async t => {
  const s = await setup(t, true);
  s.proxy.env.LOGIN_LOG = join(s.dir, 'logins.jsonl'); s.proxy.env.AUTH_STATE_FILE = join(s.dir, 'auth-state'); s.proxy.env.LOGIN_WAIT_MS = '10000';
  await writeFile(s.proxy.env.LOGIN_LOG, '');
  s.send({ id: 200, method: 'tools/call', params: { name: 'nlm_login', arguments: { profile: 'recover' } } });
  let pid; await until(async () => { const lines = (await readFile(s.proxy.env.LOGIN_LOG, 'utf8')).trim(); if (lines) pid = JSON.parse(lines).pid; return !!pid; });
  await s.proxy.close(); assert.throws(() => process.kill(pid, 0));
  assert.equal(s.messages.some(m => m.id === 200), false);
  assert.equal((await readdir(s.proxy.env.NOTEBOOKLM_MCP_CLI_PATH)).includes('.mcp-login.lock'), false);
});


test('canceling explicit login suppresses its reply but finishes login and backend refresh', async t => {
  const s = await setup(t, true);
  s.proxy.env.LOGIN_LOG = join(s.dir, 'logins.jsonl'); s.proxy.env.AUTH_STATE_FILE = join(s.dir, 'auth-state');
  await writeFile(s.proxy.env.LOGIN_LOG, '');
  await s.request('stats');
  s.send({ id: 200, method: 'tools/call', params: { name: 'nlm_login', arguments: { profile: 'recover' } } });
  await until(async () => !!(await readFile(s.proxy.env.LOGIN_LOG, 'utf8')).trim());
  s.send({ method: 'notifications/cancelled', params: { requestId: 200 } });
  assert.deepEqual((await s.request('ping')).result, {});
  await until(() => !s.proxy.localCalls.size);
  assert.equal(await readFile(s.proxy.env.AUTH_STATE_FILE, 'utf8'), 'valid');
  assert.deepEqual((await s.request('stats')).result, { refreshCount: 1, operationCount: 0 });
  assert.equal(s.messages.some(message => message.id === 200), false);
});
