import test from 'node:test';
import assert from 'node:assert/strict';
import { drainQueue, increment } from '../scripts/release-queue.mjs';

test('release queue includes every source in order, including editorial commits', async () => {
  const sources = ['documentation-only', 'runtime-change', 'outside-package'];
  const allocated = [], completed = [];
  await drainQueue({ sources, baseVersion: '0.1.7', load: async () => null,
    reserve: async (source, version) => { const assignment = { source, version }; allocated.push(assignment); return assignment; },
    complete: async assignment => completed.push(assignment) });
  assert.deepEqual(allocated, sources.map((source, index) => ({ source, version: `0.1.${8 + index}` })));
  assert.deepEqual(completed, allocated);
});

test('failed publication blocks later sources; retries reuse durable assignments', async () => {
  const assignments = new Map(), allocations = [], completed = [];
  let fail = true;
  const options = { sources: ['one', 'two', 'three'], baseVersion: '0.1.7',
    load: async source => assignments.get(source),
    reserve: async (source, version) => { const a = { source, version }; assignments.set(source, a); allocations.push(a); return a; },
    complete: async a => { if (a.source === 'two' && fail) throw Error('publish failed'); completed.push(a.source); } };
  await assert.rejects(drainQueue(options), /publish failed/);
  assert.deepEqual(allocations.map(a => a.source), ['one', 'two']);
  fail = false;
  await drainQueue(options);
  assert.deepEqual(allocations.map(a => a.version), ['0.1.8', '0.1.9', '0.1.10']);
  assert.deepEqual(completed, ['one', 'one', 'two', 'three']);
});

test('explicit bump applies only to the first unassigned source; empty queues do nothing', async () => {
  const reserved = [];
  const options = { sources: ['old', 'new', 'later'], baseVersion: '0.1.7', bump: 'minor',
    load: async source => source === 'old' ? { source, version: '0.1.8' } : null,
    reserve: async (source, version) => { reserved.push(version); return { source, version }; }, complete: async () => {} };
  await drainQueue(options);
  assert.deepEqual(reserved, ['0.2.0', '0.2.1']);
  await drainQueue({ ...options, sources: [] });
  assert.equal(reserved.length, 2);
  assert.equal(increment('0.2.1', 'major'), '1.0.0');
  assert.throws(() => increment('0.2.1', 'unknown'));
});
