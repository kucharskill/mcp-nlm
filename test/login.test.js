import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { sharedLogin } from '../login.js';

async function setup(t) {
  await mkdir('.tmp/tests', { recursive: true });
  const directory = await mkdtemp(resolve('.tmp/tests/login-'));
  const log = join(directory, 'attempts.jsonl'); await writeFile(log, '');
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(async w => { if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill('SIGKILL'); await w.exit; }));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  function worker(options = {}) {
    const child = fork(resolve('fixtures/login-worker.mjs'), [JSON.stringify({ directory, log, since: Date.now() - 1000, ...options })], { silent: true, windowsHide: true });
    const events = [];
    child.on('message', event => events.push(event)); child.stdout.resume(); child.stderr.resume();
    const exit = new Promise(resolveExit => child.once('exit', resolveExit));
    const until = async predicate => {
      const end = Date.now() + 20000;
      while (!predicate()) { if (Date.now() > end) throw Error('Worker timed out'); await pause(10); }
    };
    const ready = until(() => events.some(e => e.ready));
    const start = async () => { await ready; child.send({ go: true }); };
    const result = async () => { await until(() => events.some(e => e.result || e.error)); const event = events.find(e => e.result || e.error); assert.equal(event.error, undefined); return event.result; };
    const w = { child, events, start, result, until, exit }; children.push(w); return w;
  }
  return { directory, log, worker, count: async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).length };
}

for (const fail of [false, true]) test(`three concurrent processes share a ${fail ? 'failed' : 'successful'} login without persisting output`, async t => {
  const s = await setup(t);
  const workers = Array.from({ length: 3 }, () => s.worker({ fail }));
  await Promise.all(workers.map(w => w.start()));
  const results = await Promise.all(workers.map(w => w.result()));
  assert.equal(await s.count(), 1);
  assert.ok(results.every(r => r.structuredContent.exit_code === (fail ? 1 : 0)));
  const files = await readdir(join(s.directory, '.mcp-login'));
  assert.equal(files.length, 1);
  const state = await readFile(join(s.directory, '.mcp-login', files[0]), 'utf8');
  assert.equal(state.includes('synthetic-cookie'), false); assert.equal(state.includes('work'), false);
  assert.deepEqual(Object.keys(JSON.parse(state)).sort(), ['completedAt', 'exit_code']);
});

test('canceling a waiter leaves the owner running; a dead owner is reclaimed', async t => {
  const s = await setup(t);
  const owner = s.worker({ hold: true }); await owner.start(); await owner.until(() => owner.events.some(e => e.started));
  const controller = new AbortController();
  const waiting = sharedLogin({ directory: s.directory, profile: 'work', since: Date.now(), signal: controller.signal, run: () => { throw Error('A waiter acquired a live lock'); } });
  const canceled = assert.rejects(waiting, { name: 'AbortError' });
  await pause(150); controller.abort(); await canceled;
  assert.equal(await s.count(), 1); assert.equal(owner.child.exitCode, null);
  const lock = join(s.directory, '.mcp-login.lock'); const before = (await stat(lock)).mtimeMs;
  await pause(5500); assert.ok((await stat(lock)).mtimeMs > before, 'Live owner renews its lock');
  owner.child.kill('SIGKILL'); await owner.exit;
  const old = new Date(Date.now() - 30000); await utimes(lock, old, old);
  const successor = s.worker(); await successor.start(); assert.equal((await successor.result()).structuredContent.exit_code, 0);
  assert.equal(await s.count(), 2);
});
