import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, writeFile, readdir, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Run against an npm-installed archive, never the source tree or user profiles.
assert.equal(process.platform, 'win32');
const installed = resolve(process.argv[2]);
const directory = await mkdtemp(resolve('.tmp/runtime-check-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^UV_|^PATH$|^TEMP$|^TMP$|^NOTEBOOKLM_|^NLM_/i.test(key)));
const trap = join(directory, 'trap');
await mkdir(trap);
await writeFile(join(trap, 'uvx.cmd'), '@echo PATH_UVX_MUST_NOT_RUN\n@exit /b 99\n');
Object.assign(env, { PATH: trap + ';' + join(process.env.SystemRoot, 'System32'), TEMP: directory, TMP: directory,
  NOTEBOOKLM_MCP_CLI_PATH: join(directory, 'data') });
const { uvxInvocation } = await import(pathToFileURL(join(installed, 'uvx.js')));
const invocation = uvxInvocation('uvx', ['--version']);
async function version() {
  const child = spawn(invocation.command, invocation.args, { cwd: directory, env, shell: false, windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
  const code = await new Promise((ok, no) => { child.once('error', no); child.once('close', ok); });
  assert.equal(code, 0, stderr); assert.match(stdout, /^uvx \d+\.\d+\.\d+/);
  return stdout.trim();
}
const cold = await version(), warm = await version();
assert.equal(cold, warm);
const runtimeEntries = await readdir(join(directory, 'uv-runtime'));
assert.ok(runtimeEntries.length);
const children = [];
async function session(extraEnv = {}, action) {
  const child = spawn(process.execPath, [join(installed, 'cli.js')], { cwd: directory, env: { ...env, ...extraEnv }, shell: false, windowsHide: true });
  children.push(child);
  const exited = new Promise(ok => child.once('close', ok));
  let id = 0, stderr = ''; const pending = new Map();
  child.stderr.on('data', b => { stderr = (stderr + b).slice(-6000); });
  createInterface({ input: child.stdout }).on('line', line => {
    const response = JSON.parse(line); const waiter = pending.get(response.id);
    if (waiter) { pending.delete(response.id); waiter(response); }
  });
  const send = m => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const call = (method, params = {}) => new Promise((ok, no) => {
    const requestId = ++id;
    const timer = setTimeout(() => no(Error(method + ' timeout: ' + stderr)), 240000);
    pending.set(requestId, response => { clearTimeout(timer); ok(response); });
    send({ id: requestId, method, params });
  });
  try { await action({ call, send, child }); }
  finally { child.stdin.end(); assert.equal(await exited, 0, stderr); }
}
try {
  for (let replica = 0; replica < 2; replica++) await session({}, async ({ call, send }) => {
    assert.deepEqual((await call('ping')).result, {});
    const init = await call('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'runtime-smoke', version: '1' } });
    assert.ok(init.result?.capabilities, JSON.stringify(init));
    send({ method: 'notifications/initialized' });
    const list = await call('tools/list');
    const names = list.result.tools.map(tool => tool.name);
    assert.ok(names.includes('notebook_list')); assert.ok(names.includes('nlm_login'));
    const info = await call('tools/call', { name: 'server_info', arguments: {} });
    assert.ok(info.result, JSON.stringify(info));
    const native = await call('tools/call', { name: 'nlm_native_cli', arguments: { args: ['--version'] } });
    assert.equal(native.result.structuredContent.exit_code, 0, JSON.stringify(native));
    const invalid = await call('tools/call', { name: 'nlm_native_cli', arguments: { args: ['--definitely-invalid-flag'] } });
    assert.equal(invalid.result.isError, true);
    assert.deepEqual((await call('ping')).result, {});
    console.log(JSON.stringify({ replica, tools: names.length, native: native.result.structuredContent.stdout.trim(), serverInfoReturned: true }));
  });
  const offline = join(directory, 'empty-offline'); await mkdir(offline);
  await session({ TEMP: offline, TMP: offline, UV_OFFLINE: '1' }, async ({ call }) => {
    const failure = await call('tools/call', { name: 'nlm_native_cli', arguments: { args: ['--version'] } });
    assert.equal(failure.result.isError, true); assert.notEqual(failure.result.structuredContent.exit_code, 99);
    assert.deepEqual((await call('ping')).result, {});
  });
  const { runNative } = await import(pathToFileURL(join(installed, 'native-cli.js')));
  const pidFile = join(directory, 'cancel.pid');
  const controller = new AbortController();
  const canceled = runNative({ command: 'uvx', args: ['--from', 'notebooklm-mcp-cli@latest', 'python'], cwd: directory, env,
    name: 'nlm_native_cli', input: { args: ['-c', 'import os,time,pathlib;pathlib.Path(' + JSON.stringify(pidFile) + ').write_text(str(os.getpid()));time.sleep(60)'] }, signal: controller.signal });
  const stopped = assert.rejects(canceled, /abort/i);
  let pid;
  for (let attempt = 0; attempt < 300; attempt++) {
    try { pid = Number(await readFile(pidFile, 'utf8')); break; } catch {}
    await new Promise(ok => setTimeout(ok, 100));
  }
  controller.abort(); await stopped;
  assert.ok(pid, 'Synthetic Python workload started');
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'Canceled workload must not survive');
  console.log(JSON.stringify({ cold, warm, directory, isolated: true, errorDidNotUsePath: true }));
} finally {
  for (const child of children) assert.notEqual(child.exitCode, null, 'Adapter must exit after disconnect');
}
