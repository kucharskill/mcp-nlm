import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

test('two MCP processes share login between explicit refresh and automatic recovery', async t => {
  await mkdir('.tmp/tests', { recursive: true });
  const directory = await mkdtemp(resolve('.tmp/tests/recovery-'));
  const log = join(directory, 'logins.jsonl'); await writeFile(log, '');
  const env = { ...process.env, NOTEBOOKLM_MCP_CLI_PATH: join(directory, 'data'), AUTH_STATE_FILE: join(directory, 'auth'), LOGIN_LOG: log };
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(async c => { c.child.stdin.end(); await c.exit; }));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  for (let i = 0; i < 2; i++) {
    const child = spawn(process.execPath, [resolve('fixtures/recovery-proxy.mjs')], { cwd: directory, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const exit = new Promise(resolveExit => child.once('exit', resolveExit));
    const pending = new Map(); let sequence = 0; child.stderr.resume();
    createInterface({ input: child.stdout }).on('line', line => {
      const message = JSON.parse(line); const waiter = pending.get(message.id);
      if (waiter && !message.method) { clearTimeout(waiter.timer); pending.delete(message.id); waiter.resolve(message); }
    });
    const call = (method, params = {}) => new Promise((resolveReply, reject) => {
      const id = ++sequence; const timer = setTimeout(() => reject(Error('MCP test timeout')), 10000);
      pending.set(id, { resolve: resolveReply, timer }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    clients.push({ child, exit, call });
  }
  await Promise.all(clients.map(c => c.call('stats')));
  const [direct, automatic] = await Promise.all([
    clients[0].call('tools/call', { name: 'refresh_auth', arguments: { profile: 'recover' } }),
    clients[1].call('tools/call', { name: 'expired', arguments: { profile: 'recover' } }),
  ]);
  assert.equal(direct.result.structuredContent.status, 'success');
  assert.equal(automatic.result.isError, true);
  assert.ok(direct.result.content.some(block => block.text?.includes('shared nlm_login')));
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);
  const counts = await Promise.all(clients.map(c => c.call('stats')));
  assert.deepEqual(counts.map(c => c.result), [{ refreshCount: 2, operationCount: 0 }, { refreshCount: 2, operationCount: 1 }]);
});
