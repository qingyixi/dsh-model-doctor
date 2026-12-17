import { mkdir, open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { classifyError, redactSecrets, runPool, summarizeHistory } from './classify.js';

export const inject = ['connection'];
const fail = (status, message) => Object.assign(new Error(message), { status });
const json = (value, status = 200) => new Response(JSON.stringify(value, (_key, v) => typeof v === 'string' ? redactSecrets(v) : v), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
const safeMessage = error => redactSecrets(error?.message || String(error || '请求失败')).slice(0, 2000);
const historyPath = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'model-doctor', 'history.jsonl');
const fields = ['provider', 'model', 'success', 'category', 'firstTokenMs', 'totalMs', 'chars', 'tokensPerSecond', 'error', 'startedAt', 'cancelled'];
const safeRecord = row => Object.fromEntries(fields.filter(k => Object.hasOwn(row, k)).map(k => {
  const value = row[k];
  if (['provider', 'model', 'category', 'error'].includes(k)) return [k, value == null ? null : redactSecrets(typeof value === 'string' ? value : value?.message || '[已省略非文本字段]')];
  if (['success', 'cancelled'].includes(k)) return [k, value === true];
  return [k, Number.isFinite(value) ? value : null];
}));

/** Race each external await against abort, including adapters that ignore AbortSignal. */
export function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason || new DOMException('已取消', 'AbortError')); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    Promise.resolve(promise).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

/** Ignore an interrupted final line; never rewrite or delete the user's history. */
export async function readHistory(path = historyPath()) {
  let handle;
  try { handle = await open(path, 'r'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const rows = [];
  const stream = handle.createReadStream();
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (typeof row?.provider === 'string' && typeof row?.model === 'string' && typeof row.success === 'boolean') rows.push(safeRecord(row));
      } catch { /* A corrupt line must not hide otherwise valid history. */ }
    }
  } finally { lines.close(); stream.destroy(); await handle.close(); }
  return rows;
}

export async function appendHistory(rows, path = historyPath()) {
  if (!rows.length) return;
  await mkdir(dirname(path), { recursive: true });
  const handle = await open(path, 'a+', 0o600);
  try {
    const { size } = await handle.stat();
    const byte = Buffer.alloc(1);
    if (size) await handle.read(byte, 0, 1, size - 1);
    const prefix = size && byte[0] !== 10 ? '\n' : '';
    await handle.appendFile(prefix + rows.map(row => JSON.stringify(safeRecord(row))).join('\n') + '\n', 'utf8');
  } finally { await handle.close(); }
}

export async function inspectOne(llm, item, { signal, timeoutMs = 60000, now = () => performance.now() } = {}) {
  const startedAt = Date.now(), start = now();
  const controller = new AbortController();
  const abort = () => controller.abort(new DOMException('已取消体检', 'AbortError'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(() => controller.abort(new DOMException('单次请求超时', 'TimeoutError')), timeoutMs);
  let firstTokenMs = null, chars = 0, hasText = false, finish, iterator;
  try {
    controller.signal.throwIfAborted();
    const call = await abortable(llm.prepareCall({ provider: item.provider, model: item.model, maxTokens: 16 }, controller.signal), controller.signal);
    controller.signal.throwIfAborted();
    const messages = [{ role: 'user', content: [{ type: 'text', text: '回复 OK' }] }];
    iterator = call.stream({ ...call.config, messages, signal: controller.signal })[Symbol.asyncIterator]();
    while (true) {
      const { done, value: chunk } = await abortable(iterator.next(), controller.signal);
      controller.signal.throwIfAborted();
      if (done) break;
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length) {
        if (firstTokenMs === null) firstTokenMs = now() - start;
        chars += [...chunk.text].length;
        hasText ||= Boolean(chunk.text.trim());
      } else if (chunk.type === 'finish') {
        finish = chunk.reason;
        if (finish?.kind === 'error' || finish?.kind === 'aborted') {
          throw Object.assign(new Error(finish.failure?.message || '流异常终止'), {
            code: finish.failure?.code, status: finish.failure?.status,
          });
        }
        if (!finish?.kind) throw new Error('无效的 finish 分片');
        break;
      }
    }
    if (!finish) throw Object.assign(new Error('流在 finish 前意外结束'), { code: 'STREAM_BROKEN' });
    const totalMs = now() - start;
    return safeRecord({ provider: item.provider, model: item.model, success: hasText, category: hasText ? null : 'empty',
      firstTokenMs, totalMs, chars,
      // Character heuristic, not provider token accounting; end-to-end rate avoids single-chunk infinities.
      tokensPerSecond: hasText && totalMs > 0 ? Math.ceil(chars / 2) * 1000 / totalMs : null,
      error: hasText ? null : '成功结束但没有文字输出', startedAt, cancelled: false });
  } catch (error) {
    const cancelled = Boolean(signal?.aborted);
    const timedOut = !cancelled && controller.signal.reason?.name === 'TimeoutError';
    return safeRecord({ provider: item.provider, model: item.model, success: false,
      category: cancelled ? null : timedOut ? 'timeout' : classifyError(error, { startedText: chars > 0 }),
      firstTokenMs, totalMs: now() - start, chars, tokensPerSecond: null,
      error: cancelled ? '已取消体检' : timedOut ? '单次请求超时' : safeMessage(error), startedAt, cancelled });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    // An uncooperative iterator may never finish return(); do not block cancellation waiting for it.
    if (iterator?.return) { try { Promise.resolve(iterator.return()).catch(() => {}); } catch {} }
  }
}

export async function runCheck(llm, items, { signal, concurrency = 2, timeoutMs = 60000, historyFile, onResult = () => {} } = {}) {
  let writes = Promise.resolve();
  const results = await runPool(items, concurrency, async item => {
    const result = await inspectOne(llm, item, { signal, timeoutMs });
    // Queue persists each result immediately, not only at the end of a long batch.
    writes = writes.then(() => appendHistory([result], historyFile));
    await writes;
    onResult(result);
    return result;
  }, signal);
  await writes;
  return results.filter(Boolean);
}

export async function listModels(llm, signal) {
  if (!llm?.listProviders || !llm?.listModels) throw fail(503, '宿主 llm 服务缺少模型目录接口，请检查 DSH 版本');
  const providers = await abortable(llm.listProviders(), signal);
  const errors = [];
  const groups = await runPool(providers, 4, async provider => {
    try {
      const models = await abortable(llm.listModels(provider.id), signal);
      return models.map(model => ({ provider: provider.id, providerName: provider.name || provider.id, model: model.id, modelName: model.name || model.id }));
    } catch (error) { errors.push({ provider: provider.id, error: safeMessage(error) }); return []; }
  }, signal);
  signal.throwIfAborted();
  return { models: groups.flat().filter(Boolean), errors };
}

function integer(value, fallback, min, max) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw fail(400, `参数须为 ${min}–${max} 的整数`);
  return n;
}

async function readJson(request) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw fail(415, '请求须为 JSON');
  let size = 0;
  const chunks = [];
  for await (const chunk of request.body || []) {
    size += chunk.byteLength;
    if (size > 131072) throw fail(413, '请求体过大');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error();
    return body;
  } catch { throw fail(400, '请求 JSON 无效'); }
}

/** One host-owned batch survives panel unmount, refresh and disconnected status polling. */
export function apply(ctx) {
  const lifetime = new AbortController();
  let active, starting = false;
  const llm = () => typeof ctx.get === 'function' ? ctx.get('llm') : ctx.reflect.get('llm');
  ctx.effect(() => () => { lifetime.abort(); active?.controller.abort(); });
  function snapshot() {
    if (!active) return null;
    const { id, state, total, results, error, startedAt } = active;
    return { id, state, total, completed: results.length, results, error, startedAt };
  }
  function route(suffix, methods, handler) {
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/model-doctor.' + suffix, methods, requestBody: 'buffered',
      async fetch(request) {
        try { return await handler(request, AbortSignal.any([request.signal, lifetime.signal])); }
        catch (error) { return json({ error: safeMessage(error) }, error.status || 502); }
      },
    }));
  }
  route('models', ['GET'], async (_request, signal) => json(await listModels(llm(), AbortSignal.any([signal, AbortSignal.timeout(15000)]))));
  route('history', ['GET'], async request => {
    const query = new URL(request.url).searchParams;
    const n = integer(query.get('n') ?? undefined, 10, 1, 100);
    const rows = await readHistory();
    const groups = new Map();
    for (const row of rows) {
      const key = JSON.stringify([row.provider, row.model]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return json({ n, models: [...groups.values()].map(group => ({ provider: group[0].provider, model: group[0].model,
      ...summarizeHistory(group, n), recent: group.slice(-n).reverse() })) });
  });
  route('status', ['GET'], async () => json(snapshot()));
  route('start', ['POST'], async (request, signal) => {
    if (starting || active?.state === 'running' || active?.state === 'cancelling') throw fail(409, '已有体检正在运行');
    starting = true;
    try {
      const body = await readJson(request);
      const concurrency = integer(body.concurrency, 2, 1, 8);
      const timeoutMs = integer(body.timeoutMs, 60000, 1000, 300000);
      if (!Array.isArray(body.models) || !body.models.length || body.models.length > 500) throw fail(400, '请选择 1–500 个模型');
      const available = await listModels(llm(), AbortSignal.any([signal, AbortSignal.timeout(15000)]));
      const keys = new Set(available.models.map(x => JSON.stringify([x.provider, x.model])));
      const items = new Map();
      for (const item of body.models) {
        const key = JSON.stringify([item?.provider, item?.model]);
        if (!keys.has(key)) throw fail(400, '包含宿主目录中不存在的模型，请刷新模型列表');
        items.set(key, { provider: item.provider, model: item.model });
      }
      signal.throwIfAborted();
      const hostLlm = llm();
      if (!hostLlm?.prepareCall) throw fail(503, '宿主 llm 服务不可用');
      const job = { id: randomUUID(), controller: new AbortController(), state: 'running', total: items.size, results: [], startedAt: Date.now(), error: null };
      active = job;
      const jobSignal = AbortSignal.any([job.controller.signal, lifetime.signal]);
      // Explicit catch contains filesystem errors; never log raw provider failures.
      job.done = runCheck(hostLlm, [...items.values()], { signal: jobSignal, concurrency, timeoutMs,
        onResult: result => job.results.push(result),
      }).then(() => { job.state = jobSignal.aborted ? 'cancelled' : 'done'; }, error => {
        job.error = safeMessage(error); job.state = 'failed'; job.controller.abort();
      });
      return json(snapshot(), 202);
    } finally { starting = false; }
  });
  route('cancel', ['POST'], async request => {
    const body = await readJson(request);
    if (!active || body.id !== active.id) throw fail(409, '体检批次已改变，请刷新状态');
    if (active.state === 'running') { active.state = 'cancelling'; active.controller.abort(); }
    return json(snapshot());
  });
}
