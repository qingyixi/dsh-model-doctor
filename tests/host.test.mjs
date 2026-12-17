import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, appendHistory, inspectOne, listModels, readHistory, runCheck } from '../host.js';

// Keep every write inside the assigned checkout. English-only tmp path; never remove files.
const scratch = fileURLToPath(new URL('../.test-tmp/', import.meta.url));
await mkdir(scratch, { recursive: true });
process.env.TEMP = scratch; process.env.TMP = scratch;
const item = { provider: 'provider-a', model: 'model-a' };
const text = value => ({ type: 'text-delta', index: 0, text: value });
const finish = kind => ({ type: 'finish', reason: { kind } });
const failure = (message, status, code = 'HTTP_ERROR') => ({ type: 'finish', reason: { kind: 'error', failure: { message, status, code } } });
const pathForTest = async () => join(await mkdtemp(join(tmpdir(), 'dshmd-')), 'history.jsonl');
function fakeLlm(chunks = [text('OK'), finish('stop')]) {
  return { async prepareCall(config, signal) {
    assert.deepEqual(config, { ...item, maxTokens: 16 });
    assert.ok(signal instanceof AbortSignal);
    return { config, stream: async function* (options) {
      assert.equal(options.signal, signal);
      assert.deepEqual(options.messages, [{ role: 'user', content: [{ type: 'text', text: '回复 OK' }] }]);
      for (const chunk of chunks) { if (chunk instanceof Error) throw chunk; yield chunk; }
    } };
  } };
}
test('inspectOne passes exact prepared config, captures first visible delta and deterministic metrics', async () => {
  const ticks = [0, 100, 200];
  const result = await inspectOne(fakeLlm([{ type: 'reasoning-delta', text: 'think' }, text(''), text('OK😀'), finish('max-tokens')]), item, { now: () => ticks.shift() });
  assert.equal(result.success, true); assert.equal(result.firstTokenMs, 100);
  assert.equal(result.totalMs, 200); assert.equal(result.chars, 3); assert.equal(result.tokensPerSecond, 10);
  assert.ok(!Object.hasOwn(result, 'output')); assert.ok(!Object.hasOwn(result, 'config'));
});
test('prepareCall errors preserve status and redact raw credentials', async () => {
  const llm = { async prepareCall() { throw Object.assign(new Error('client_not_allowed sk-sensitive Bearer anotherSecret'), { status: 403 }); } };
  const result = await inspectOne(llm, item);
  assert.equal(result.category, 'auth'); assert.equal(result.firstTokenMs, null);
  assert.ok(!JSON.stringify(result).includes('sensitive')); assert.ok(!JSON.stringify(result).includes('anotherSecret'));
});
test('terminal reason.failure with 429 is a failure rather than success', async () => {
  const result = await inspectOne(fakeLlm([failure('HTTP 429', 429)]), item);
  assert.equal(result.success, false); assert.equal(result.category, 'rate_limit');
});
test('terminal errors and thrown transport errors after text are broken streams', async () => {
  for (const end of [failure('ECONNRESET', undefined), new Error('fetch failed')]) {
    const result = await inspectOne(fakeLlm([text('O'), end]), item);
    assert.equal(result.category, 'stream_broken'); assert.equal(result.chars, 1);
  }
});
test('missing finish after output is stream_broken; normal empty/whitespace is empty', async () => {
  assert.equal((await inspectOne(fakeLlm([text('O')]), item)).category, 'stream_broken');
  for (const chunks of [[finish('stop')], [text('   '), finish('stop')]]) {
    const result = await inspectOne(fakeLlm(chunks), item);
    assert.equal(result.success, false); assert.equal(result.category, 'empty');
  }
});
test('aborted finish from upstream is a failure even without local cancellation', async () => {
  const result = await inspectOne(fakeLlm([{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'NETWORK', message: 'network disconnected' } } }]), item);
  assert.equal(result.success, false); assert.equal(result.category, 'network');
});
test('timeout covers hung preparation that ignores AbortSignal', { timeout: 1500 }, async () => {
  let received;
  const result = await inspectOne({ prepareCall(_config, signal) { received = signal; return new Promise(() => {}); } }, item, { timeoutMs: 15 });
  assert.equal(result.category, 'timeout'); assert.equal(received.aborted, true);
});
test('timeout covers stalled stream iteration that ignores AbortSignal', { timeout: 1500 }, async () => {
  const result = await inspectOne({ async prepareCall(config) { return { config, stream: async function* () { yield text('O'); await new Promise(() => {}); } }; } }, item, { timeoutMs: 15 });
  assert.equal(result.category, 'timeout'); assert.equal(result.chars, 1);
});
test('pre-aborted calls never dispatch and cancellation during stream settles promptly', { timeout: 1500 }, async () => {
  const controller = new AbortController(); controller.abort();
  const pre = await inspectOne({ prepareCall() { assert.fail('must not dispatch'); } }, item, { signal: controller.signal });
  assert.equal(pre.cancelled, true);
  const live = new AbortController();
  const llm = { async prepareCall(config) { return { config, stream: async function* () { yield text('O'); live.abort(); await new Promise(() => {}); } }; } };
  const result = await inspectOne(llm, item, { signal: live.signal });
  assert.equal(result.cancelled, true); assert.equal(result.success, false); assert.equal(result.error, '已取消体检');
});
test('batch persists successes and failures without credentials or provider output', async () => {
  const path = await pathForTest(), observed = [];
  const llm = { async prepareCall(config) { return { config, stream: async function* () { yield config.model === 'b' ? failure('余额不足 api_key=secretValue', 402, 'QUOTA') : text('unrecordedOutput'); if (config.model !== 'b') yield finish('stop'); } }; } };
  const results = await runCheck(llm, [{ ...item, model: 'a' }, { ...item, model: 'b' }], { concurrency: 2, historyFile: path, onResult: result => observed.push(result) });
  assert.equal(results.length, 2); assert.equal(observed.length, 2);
  const content = await readFile(path, 'utf8');
  assert.equal(content.trim().split('\n').length, 2);
  assert.ok(!content.includes('secretValue')); assert.ok(!content.includes('unrecordedOutput'));
  assert.equal((await readHistory(path)).length, 2);
});
test('batch running cancellation stops in-flight waits and never starts queued models', { timeout: 1500 }, async () => {
  const path = await pathForTest(), controller = new AbortController(), started = [];
  const llm = { async prepareCall(config) {
    started.push(config.model);
    return { config, stream: async function* () { yield text('O'); controller.abort(); await new Promise(() => {}); } };
  } };
  const results = await runCheck(llm, ['a', 'b', 'c'].map(model => ({ ...item, model })), { signal: controller.signal, concurrency: 1, historyFile: path });
  assert.deepEqual(started, ['a']); assert.equal(results.length, 1); assert.equal(results[0].cancelled, true);
});
test('history tolerates partial lines and whitelists fields on save/read', async () => {
  const path = await pathForTest();
  assert.deepEqual(await readHistory(path), []);
  await writeFile(path, '{"partial":');
  await appendHistory([{ ...item, success: false, error: { message: 'token=hidden' }, headers: { custom: 'hidden' }, firstTokenMs: Infinity }], path);
  const rows = await readHistory(path), raw = await readFile(path, 'utf8');
  assert.equal(rows.length, 1); assert.equal(rows[0].firstTokenMs, null);
  assert.ok(!raw.includes('hidden')); assert.ok(!raw.includes('headers'));
});
test('catalog uses only host list APIs and isolates a failing provider', async () => {
  const controller = new AbortController();
  const catalog = await listModels({
    listProviders: () => [{ id: 'p', name: 'P' }, { id: 'broken', name: 'Broken' }],
    async listModels(provider) { if (provider === 'broken') throw new Error('Bearer catalogSecret'); return [{ id: 'm', name: 'M', apiKey: 'notReturned' }]; },
  }, controller.signal);
  assert.deepEqual(catalog.models, [{ provider: 'p', providerName: 'P', model: 'm', modelName: 'M' }]);
  assert.equal(catalog.errors.length, 1); assert.ok(!JSON.stringify(catalog).includes('catalogSecret'));
});

function harness(llm) {
  const routes = new Map(), cleanup = [];
  const ctx = {
    get(name) { assert.equal(name, 'llm'); return llm; },
    effect(effect) { const dispose = effect(); if (typeof dispose === 'function') cleanup.push(dispose); },
    connection: { fetch: { register(route) { routes.set(route.path.split('.').pop(), route); return () => {}; } } },
  };
  apply(ctx);
  return {
    async call(name, body, method) {
      const [route, query = ''] = name.split('?');
      const request = new Request('http://localhost/api/model-doctor.' + route + (query ? '?' + query : ''), {
        method: method || (body === undefined ? 'GET' : 'POST'),
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      const response = await routes.get(route).fetch(request);
      return { status: response.status, data: await response.json() };
    },
    dispose() { for (const fn of cleanup) fn(); },
  };
}
test('Host routes: catalog validation, defaults, JSONL history, status and explicit cancel', { timeout: 3000 }, async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dshmd-home-'));
  const prior = process.env.DSH_HOME; process.env.DSH_HOME = dshHome;
  const started = [];
  const llm = {
    listProviders: () => [{ id: item.provider, name: 'Provider' }],
    listModels: async () => [{ id: item.model, name: 'Model' }],
    async prepareCall(config) { started.push(config); return { config, stream: async function* () { await new Promise(() => {}); } }; },
  };
  const host = harness(llm);
  try {
    assert.equal((await host.call('models')).data.models.length, 1);
    for (const body of [{ models: [] }, { models: [item], concurrency: 0 }, { models: [item], timeoutMs: -1 }, { models: [{ provider: 'p', model: 'invalid' }] }]) {
      assert.equal((await host.call('start', body)).status, 400);
    }
    assert.equal((await host.call('history?n=abc')).status, 400);
    const start = await host.call('start', { models: [item, item] });
    assert.equal(start.status, 202); assert.equal(start.data.total, 1);
    assert.equal((await host.call('start', { models: [item] })).status, 409);
    assert.equal((await host.call('cancel', { id: 'wrong' })).status, 409);
    assert.equal((await host.call('cancel', { id: start.data.id })).status, 200);
    for (let i = 0; i < 100; i++) {
      const status = (await host.call('status')).data;
      if (status.state === 'cancelled') break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const status = (await host.call('status')).data;
    assert.equal(status.state, 'cancelled'); assert.equal(status.results.length, 1);
    assert.equal(started[0].maxTokens, 16);
    const history = (await host.call('history?n=10')).data;
    assert.equal(history.models[0].count, 0); assert.equal(history.models[0].recent[0].cancelled, true);
    assert.ok((await readFile(join(dshHome, 'model-doctor', 'history.jsonl'), 'utf8')).includes('"cancelled":true'));
  } finally { host.dispose(); if (prior === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prior; }
});
