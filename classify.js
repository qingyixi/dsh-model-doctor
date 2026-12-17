/** Pure helpers shared by the host and tests. */
export function redactSecrets(value) {
  return String(value ?? '')
    // Discard header containers rather than risk leaking a proprietary credential header.
    .replace(/(["']?(?:request[_-]?)?headers["']?\s*[:=]\s*)\{[^}]*\}/gi, '$1[REDACTED]')
    .replace(/\bBearer\s+(?!\[REDACTED\])[^\s"'<>;,}\]]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]+/gi, '[REDACTED]')
    .replace(/(["']?(?:api[_-]?key|x-api-key|authorization|proxy-authorization|access[_-]?token|refresh[_-]?token|token|secret|password|cookie|set-cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,;}]+)/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@');
}

export function classifyError(error, { startedText = false } = {}) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  const code = String(error?.code ?? '');
  const text = `${status || ''} ${code} ${error?.message ?? error ?? ''}`.toLowerCase();
  if (/timeout|timed.?out|etimedout|超时/.test(text)) return 'timeout';
  // Once visible output arrived, a subsequent failure is a broken stream, not an empty response.
  if (startedText) return 'stream_broken';
  if (status === 401 || status === 403 || /\b(401|403)\b|\bauth\b|invalid_credential|missing_credential|client_not_allowed|unauthori[sz]ed|forbidden|未授权|鉴权|凭据无效|无权访问|禁止访问|认证失败|密钥无效/.test(text)) return 'auth';
  if (status === 429 || /\b429\b|rate.?limit|too many requests|限流|请求过多|频率过高|请求频繁/.test(text)) return 'rate_limit';
  if (/quota|insufficient|credits?|余额|额度|配额|积分不足/.test(text)) return 'quota';
  if (status === 404 || /\b404\b|model_not_found|model.{0,80}(not found|not exist|does not exist|不存在)|模型.{0,30}(不存在|未找到)|找不到.{0,10}模型/.test(text)) return 'model_not_found';
  if (/empty_response|空响应/.test(text)) return 'empty';
  if (/stream.{0,20}(broken|closed|end)|断流|流.{0,10}中断/.test(text)) return 'stream_broken';
  if (/econnreset|enotfound|econnrefused|fetch failed|network|网络|连接重置|域名解析/.test(text)) return 'network';
  return 'other';
}

export function median(values) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarizeHistory(rows, limit = 10) {
  const selected = rows.filter(row => !row.cancelled).slice(-Math.max(1, limit));
  return {
    count: selected.length,
    successRate: selected.length ? selected.filter(row => row.success).length / selected.length : null,
    medianFirstTokenMs: median(selected.filter(row => row.success && Number.isFinite(row.firstTokenMs)).map(row => row.firstTokenMs)),
  };
}

export async function runPool(items, concurrency, worker, signal) {
  const results = new Array(items.length);
  let cursor = 0, failure;
  async function runner() {
    while (!signal?.aborted && !failure) {
      const index = cursor++;
      if (index >= items.length) return;
      try { results[index] = await worker(items[index], index, signal); }
      catch (error) { failure = error; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, Math.max(1, concurrency | 0)) }, runner));
  if (failure) throw failure;
  return results;
}
