import test from 'node:test';
import assert from 'node:assert/strict';
import { addCliAdvice, StdioProxy } from '../proxy.js';
const suggestion = 'If authentication fails, run `nlm login` via your Bash/terminal tool.';
const note = 'This MCP session supports login via nlm_login';

test('one heuristic annotates instructions, descriptions and errors while preserving payloads', () => {
  const schema = { type: 'object', description: suggestion, properties: { value: { type: 'string' } } };
  const structured = { error: suggestion, unchanged: 42 };
  const text = JSON.stringify(structured);
  const source = { jsonrpc: '2.0', id: 17, result: {
    instructions: suggestion, tools: [{ name: 'auth', description: suggestion, inputSchema: schema, outputSchema: schema, annotations: { readOnlyHint: true } }],
    content: [{ type: 'text', text }, { type: 'image', data: 'unchanged', mimeType: 'image/png' }],
    structuredContent: structured, resultType: 'complete', ttlMs: 0, cacheScope: 'private', _meta: { vendor: true },
  } };
  const original = structuredClone(source); const output = addCliAdvice(source);
  assert.deepEqual(source, original);
  assert.equal(output.id, 17); assert.ok(output.result.instructions.startsWith(suggestion));
  assert.ok(output.result.instructions.includes(note)); assert.ok(output.result.tools[0].description.includes(note));
  assert.strictEqual(output.result.tools[0].inputSchema, schema); assert.strictEqual(output.result.tools[0].outputSchema, schema);
  assert.strictEqual(output.result.structuredContent, structured);
  assert.equal(output.result.content[0].text, text); assert.deepEqual(JSON.parse(output.result.content[0].text), structured);
  assert.strictEqual(output.result.content[1], source.result.content[1]);
  assert.equal(output.result.content.length, 3); assert.ok(output.result.content[2].text.includes(note));
  assert.deepEqual(output.result._meta, source.result._meta); assert.equal(output.result.ttlMs, 0);
  assert.strictEqual(addCliAdvice(output), output, 'Repeated traversal must not duplicate notes');
  const error = { jsonrpc: '2.0', id: 'error', error: { code: -32000, message: suggestion, data: structured } };
  const annotated = addCliAdvice(error);
  assert.equal(annotated.error.code, error.error.code); assert.strictEqual(annotated.error.data, structured);
  assert.ok(annotated.error.message.startsWith(suggestion)); assert.ok(annotated.error.message.includes(note));
});

test('CLI suggestions match heuristically without rewriting ordinary text or schemas', () => {
  for (const text of ['Run nlm login to authenticate.', 'Use nlm auth refresh in a shell.', 'Execute `uvx --from notebooklm-mcp-cli@latest nlm login`.', 'Try nlm config show.']) {
    assert.ok(addCliAdvice({ result: { instructions: text } }).result.instructions.includes(note), text);
  }
  for (const instructions of ['The nlm login command is available.', 'Run a command in the terminal.', 'Use nlm_login through MCP.', 'Run the upstream nlm CLI with argv. No shell is used.']) {
    const message = { result: { instructions, tools: [{ name: 'sample', inputSchema: { description: suggestion } }], structuredContent: { message: suggestion } } };
    assert.strictEqual(addCliAdvice(message), message);
  }
});

test('all outbound upstream responses use the common advice channel only when local tools exist', () => {
  for (const enabled of [false, true]) {
    const proxy = new StdioProxy({ command: 'not-started', nativeArgs: enabled ? [] : undefined });
    const output = []; proxy.output = { write: line => output.push(JSON.parse(line)) };
    for (const message of [
      { jsonrpc: '2.0', id: 1, result: { instructions: suggestion } },
      { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: suggestion }] } },
      { jsonrpc: '2.0', id: 3, error: { code: -1, message: suggestion } },
    ]) proxy.upstream(message, JSON.stringify(message));
    assert.equal(JSON.stringify(output).includes(note), enabled);
    if (enabled) assert.ok(output.every(message => JSON.stringify(message).includes(note)));
    assert.equal(proxy.child, undefined);
  }
});


test('expired auth without a terminal hint explains explicit login and user interaction', () => {
  const structuredContent = { status: 'expired', headless_error: 'Saved credentials were rejected' };
  const source = { jsonrpc: '2.0', id: 1, result: { structuredContent } };
  const output = addCliAdvice(source);
  assert.strictEqual(output.result.structuredContent, structuredContent);
  assert.ok(output.result.content[0].text.includes('tell the user'));
  assert.ok(output.result.content[0].text.includes('then call nlm_login'));
  assert.ok(output.result.content[0].text.includes('automatically reloads'));
  assert.strictEqual(addCliAdvice(output), output);
});
