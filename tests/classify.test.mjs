import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyError, median, redactSecrets, runPool, summarizeHistory } from '../classify.js';

const cases = [
  [{ status: 401 }, 'auth'], [{ status: 403 }, 'auth'], [{ message: 'HTTP 403 client_not_allowed' }, 'auth'],
  [{ message: 'unauthorized' }, 'auth'], [{ code: 'AUTH', message: 'No access' }, 'auth'],
  [{ code: 'MISSING_CREDENTIAL' }, 'auth'], [{ message: '认证失败：密钥无效' }, 'auth'],
  [{ status: 429, message: 'insufficient quota' }, 'rate_limit'], [{ message: 'HTTP 429' }, 'rate_limit'],
  [{ message: '请求频率过高' }, 'rate_limit'], [{ code: 'RATE_LIMIT' }, 'rate_limit'],
  [{ code: 'ACCOUNT_QUOTA' }, 'quota'], [{ message: '余额不足，额度已用尽' }, 'quota'],
  [{ message: 'insufficient credits' }, 'quota'], [{ message: 'quota exceeded' }, 'quota'],
  [{ message: 'Timed out' }, 'timeout'], [{ code: 'ETIMEDOUT' }, 'timeout'], [{ message: '请求超时' }, 'timeout'],
  [{ status: 404 }, 'model_not_found'], [{ message: 'model not exist' }, 'model_not_found'],
  [{ message: '模型不存在' }, 'model_not_found'], [{ code: 'MODEL_NOT_FOUND' }, 'model_not_found'],
  [{ message: 'ECONNRESET' }, 'network'], [{ message: 'ENOTFOUND' }, 'network'],
  [{ message: 'fetch failed' }, 'network'], [{ message: '网络连接失败' }, 'network'],
  [{ code: 'EMPTY_RESPONSE' }, 'empty'], [{ message: '空响应' }, 'empty'], [{ code: 'STREAM_BROKEN' }, 'stream_broken'],
  [{ message: 'unexpected failure' }, 'other'],
];
for (const [error, expected] of cases) {
  test(`classify ${JSON.stringify(error)} → ${expected}`, () => assert.equal(classifyError(error), expected));
}
test('an interrupted stream takes priority after text; timeouts remain timeouts', () => {
  assert.equal(classifyError({ message: 'ECONNRESET' }, { startedText: true }), 'stream_broken');
  assert.equal(classifyError({ status: 429 }, { startedText: true }), 'stream_broken');
  assert.equal(classifyError({ message: 'timeout' }, { startedText: true }), 'timeout');
});

for (const input of [
  'HTTP 403 key sk-abc-def_123', 'Bearer abc.def/ghi=', 'bearer shortkey',
  'api_key=arbitrarySecret', 'API-KEY: arbitrarySecret', '{"x-api-key":"arbitrarySecret"}',
  'Authorization: Basic arbitrarySecret', 'Cookie: session=arbitrarySecret',
  'headers: {"x-custom-credential":"arbitrarySecret"}',
  'https://name:arbitrarySecret@example.com/v1?token=arbitrarySecret',
]) {
  test(`redacts credential shape ${input.split(':')[0]}`, () => {
    const redacted = redactSecrets(input);
    assert.ok(redacted.includes('[REDACTED]'));
    assert.ok(!redacted.includes('arbitrarySecret'));
    assert.ok(!redacted.includes('sk-abc'));
    assert.ok(!redacted.includes('abc.def'));
  });
}
test('redaction preserves diagnostics, handles short sk- keys and is idempotent', () => {
  const text = '403 client_not_allowed; sk-x; Bearer someToken';
  const once = redactSecrets(text);
  assert.match(once, /403 client_not_allowed/);
  assert.equal(once, redactSecrets(once));
  assert.equal(redactSecrets(null), '');
});

test('median ignores invalid entries, does not mutate, supports empty/even/odd', () => {
  const values = [9, 1, 5, NaN, null];
  assert.equal(median(values), 5); assert.equal(values[0], 9);
  assert.equal(median([1, 3, 5, 7]), 4); assert.equal(median([]), null);
});
test('recent N is per-model, success only median, cancelled excluded', () => {
  const rows = [
    { success: true, firstTokenMs: 900 }, { success: false, firstTokenMs: 999 },
    { success: true, firstTokenMs: 100 }, { success: true, firstTokenMs: 300 },
    { cancelled: true, success: false, firstTokenMs: null },
  ];
  assert.deepEqual(summarizeHistory(rows, 3), { count: 3, successRate: 2 / 3, medianFirstTokenMs: 200 });
  assert.deepEqual(summarizeHistory([], 10), { count: 0, successRate: null, medianFirstTokenMs: null });
});
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
test('pool starts only concurrency workers and fills freed slots', async () => {
  const gates = [deferred(), deferred(), deferred()];
  const started = [];
  const result = runPool([0, 1, 2], 2, async i => { started.push(i); await gates[i].promise; return i * 2; });
  assert.deepEqual(started, [0, 1]);
  gates[0].resolve(); await new Promise(setImmediate);
  assert.deepEqual(started, [0, 1, 2]);
  gates[1].resolve(); gates[2].resolve();
  assert.deepEqual(await result, [0, 2, 4]);
});
test('pool cancellation never launches queued work', async () => {
  const controller = new AbortController(), gate = deferred(), started = [];
  const running = runPool([1, 2, 3], 1, async i => { started.push(i); await gate.promise; return i; }, controller.signal);
  controller.abort(); gate.resolve(); await running;
  assert.deepEqual(started, [1]);
  assert.deepEqual(await runPool([1], 2, () => assert.fail('not called'), controller.signal), new Array(1));
});
test('pool waits for active tasks on failure and does not dispatch more', async () => {
  const gate = deferred(), started = [];
  const run = runPool([0, 1, 2], 2, async i => { started.push(i); if (!i) throw new Error('failed'); await gate.promise; return i; });
  gate.resolve(); await assert.rejects(run, /failed/); assert.deepEqual(started, [0, 1]);
});
