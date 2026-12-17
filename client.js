window.__ModuleLoader__.load({
  id: 'dsh-model-doctor',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react');
    const panel = 'model-doctor';
    const keyOf = item => JSON.stringify([item.provider, item.model]);
    const labels = { auth: '鉴权失败', quota: '额度不足', rate_limit: '请求限流', timeout: '超时', empty: '空响应',
      stream_broken: '流中断', network: '网络错误', model_not_found: '模型不存在', other: '其他错误' };
    const formatMs = value => Number.isFinite(value) ? Math.round(value) + ' ms' : '—';
    const css = `
      .dshmd{height:100%;overflow:auto;padding:24px;background:#f5f7fb;color:#202638;font:14px/1.6 system-ui,sans-serif;color-scheme:light}
      .dshmd *{box-sizing:border-box}.dshmd h1,.dshmd h2,.dshmd p{margin:0}.dshmd h1{font-size:25px}.dshmd h2{font-size:17px}
      .dshmd button,.dshmd input,.dshmd select{font:inherit;color:inherit}.dshmd button,.dshmd input:not([type=checkbox]),.dshmd select{border:1px solid #cfd6e4;border-radius:7px;background:white;padding:7px 10px}
      .dshmd button{cursor:pointer}.dshmd button:disabled{opacity:.5;cursor:default}.dshmd :focus-visible{outline:2px solid #6454cd;outline-offset:2px}
      .dshmd .primary{background:#5142b8;color:white;border-color:#5142b8}.dshmd .line{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
      .dshmd .box{background:white;border:1px solid #e0e4ed;border-radius:12px;padding:16px;margin:16px 0}.dshmd .models{max-height:340px;overflow:auto}
      .dshmd label{display:inline-flex;gap:7px;align-items:center}.dshmd .model{display:flex;padding:7px 0;overflow-wrap:anywhere}.dshmd .model input{flex:none}
      .dshmd .provider{margin:10px 0;border-bottom:1px solid #e9edf5;padding-bottom:10px}.dshmd .provider:last-child{border:0}
      .dshmd .number{width:90px}.dshmd .filter{width:min(320px,100%)}.dshmd .scroll{overflow:auto}.dshmd table{width:100%;border-collapse:collapse;font-size:13px}
      .dshmd th,.dshmd td{text-align:left;padding:9px 8px;border-bottom:1px solid #eceef3;vertical-align:top}.dshmd td{min-width:80px}
      .dshmd .error-cell{min-width:220px;max-width:480px;overflow-wrap:anywhere;white-space:pre-wrap}.dshmd .muted{color:#657086}.dshmd .bad{color:#a33630}.dshmd .ok{color:#17653f}
      .dshmd .section-head{margin-bottom:12px}.dshmd progress{width:min(340px,100%)}.dshmd details>summary{cursor:pointer}
      @media(prefers-color-scheme:dark){.dshmd{background:#181b22;color:#e2e6ef;color-scheme:dark}.dshmd .box{background:#212631;border-color:#363d4c}.dshmd button,.dshmd input:not([type=checkbox]),.dshmd select{background:#282e3b;border-color:#4d5668}.dshmd .muted{color:#b0bacd}.dshmd .bad{color:#ffaaa3}.dshmd .ok{color:#86d5a7}.dshmd th,.dshmd td,.dshmd .provider{border-color:#3b4354}}
      @media(max-width:700px){.dshmd{padding:12px}.dshmd .box{padding:12px}}
    `;
    async function request(route, body, signal) {
      const response = await fetch('/api/model-doctor.' + route, {
        signal,
        ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Host 请求失败 (${response.status})`);
      return data;
    }
    function Button(text, onClick, props = {}) { return h('button', { type: 'button', onClick, ...props }, text); }
    function ResultTable({ rows, descending, setDescending }) {
      const sorted = descending === null ? rows : [...rows].sort((a, b) => {
        if (a.firstTokenMs === null) return b.firstTokenMs === null ? 0 : 1;
        if (b.firstTokenMs === null) return -1;
        return (a.firstTokenMs - b.firstTokenMs) * (descending ? -1 : 1);
      });
      return h('div', { className: 'scroll' }, h('table', null,
        h('thead', null, h('tr', null,
          h('th', null, '渠道 / 模型'), h('th', null, '状态'),
          h('th', { 'aria-sort': descending === null ? 'none' : descending ? 'descending' : 'ascending' },
            Button('首字 ' + (descending === null ? '↕' : descending ? '↓' : '↑'), () => setDescending(descending === null ? false : !descending))),
          ...['总耗时', '字符数', '估算 tok/s', '错误（已脱敏）'].map(title => h('th', { key: title }, title)))),
        h('tbody', null, sorted.map((row, index) => h('tr', { key: keyOf(row) + index },
          h('td', null, row.provider, h('br'), row.model),
          h('td', { className: row.success ? 'ok' : row.cancelled ? 'muted' : 'bad' }, row.cancelled ? '已取消' : row.success ? '成功' : labels[row.category] || row.category),
          h('td', null, formatMs(row.firstTokenMs)), h('td', null, formatMs(row.totalMs)), h('td', null, row.chars),
          h('td', null, Number.isFinite(row.tokensPerSecond) ? row.tokensPerSecond.toFixed(2) : '—'),
          h('td', { className: 'error-cell' }, row.error || '—'))))));
    }
    function Doctor() {
      const [models, setModels] = useState([]), [selected, setSelected] = useState(new Set());
      const [catalogErrors, setCatalogErrors] = useState([]), [history, setHistory] = useState([]);
      const [n, setN] = useState(10), [concurrency, setConcurrency] = useState(2), [seconds, setSeconds] = useState(60);
      const [filter, setFilter] = useState(''), [job, setJob] = useState(null), [starting, setStarting] = useState(false);
      const [loading, setLoading] = useState(false), [error, setError] = useState(''), [descending, setDescending] = useState(null);
      const alive = useRef(true), latestN = useRef(n);
      latestN.current = n;
      const busy = starting || job?.state === 'running' || job?.state === 'cancelling';
      async function refresh() {
        setLoading(true); setError('');
        try {
          const catalog = await request('models');
          if (!alive.current) return;
          setModels(catalog.models); setCatalogErrors(catalog.errors);
          const valid = new Set(catalog.models.map(keyOf));
          setSelected(old => new Set([...old].filter(key => valid.has(key))));
        } catch (e) { if (alive.current) setError(e.message); }
        finally { if (alive.current) setLoading(false); }
      }
      useEffect(() => { alive.current = true; refresh(); return () => { alive.current = false; }; }, []);
      useEffect(() => {
        const controller = new AbortController();
        request('history?n=' + n, undefined, controller.signal).then(data => setHistory(data.models)).catch(e => { if (!controller.signal.aborted) setError(e.message); });
        return () => controller.abort();
      }, [n]);
      // Keep polling sequentially (no overlapping requests), including after a mount or browser refresh.
      useEffect(() => {
        let stopped = false, timer;
        const controller = new AbortController();
        let previous;
        async function poll() {
          try {
            const status = await request('status', undefined, controller.signal);
            if (stopped) return;
            setJob(status);
            const revision = status ? `${status.id}:${status.completed}:${status.state}` : '';
            if (revision !== previous) {
              previous = revision;
              const data = await request('history?n=' + latestN.current, undefined, controller.signal);
              if (!stopped) setHistory(data.models);
            }
          } catch (e) { if (!stopped) setError(e.message); }
          if (!stopped) timer = setTimeout(poll, 800);
        }
        poll();
        return () => { stopped = true; clearTimeout(timer); controller.abort(); };
      }, []);
      const visible = models.filter(item => `${item.providerName} ${item.provider} ${item.modelName} ${item.model}`.toLowerCase().includes(filter.toLowerCase()));
      const groups = new Map();
      for (const item of visible) {
        if (!groups.has(item.provider)) groups.set(item.provider, { name: item.providerName, items: [] });
        groups.get(item.provider).items.push(item);
      }
      const statistics = new Map(history.map(item => [keyOf(item), item]));
      function toggle(item) {
        setSelected(old => { const copy = new Set(old), key = keyOf(item); if (copy.has(key)) copy.delete(key); else copy.add(key); return copy; });
      }
      async function start() {
        setStarting(true); setError('');
        try {
          const status = await request('start', {
            models: models.filter(item => selected.has(keyOf(item))).map(({ provider, model }) => ({ provider, model })),
            concurrency: Number(concurrency), timeoutMs: Number(seconds) * 1000,
          });
          if (alive.current) { setJob(status); setDescending(null); }
        } catch (e) { if (alive.current) setError(e.message); }
        finally { if (alive.current) setStarting(false); }
      }
      async function cancel() {
        try { const status = await request('cancel', { id: job.id }); if (alive.current) setJob(status); }
        catch (e) { if (alive.current) setError(e.message); }
      }
      return h('main', { className: 'dshmd' }, h('style', null, css),
        h('h1', null, '模型渠道体检'),
        h('p', { className: 'muted' }, '使用 DSH 自身适配器与请求头；每模型仅发一次“回复 OK”，maxTokens 16。请求可能消耗渠道额度。'),
        h('section', { className: 'box' }, h('div', { className: 'line' },
          h('label', null, '并发数', h('input', { className: 'number', type: 'number', min: 1, max: 8, value: concurrency, disabled: busy, onChange: e => setConcurrency(e.target.value) })),
          h('label', null, '超时（秒）', h('input', { className: 'number', type: 'number', min: 1, max: 300, value: seconds, disabled: busy, onChange: e => setSeconds(e.target.value) })),
          Button(starting ? '正在准备…' : '开始体检', start, { className: 'primary', disabled: busy || loading || !selected.size }),
          Button(job?.state === 'cancelling' ? '正在取消…' : '取消体检', cancel, { disabled: !job || job.state !== 'running' }),
          Button(loading ? '刷新中…' : '刷新模型', refresh, { disabled: busy || loading })),
          h('p', { className: 'muted' }, '默认 2 路并发、60 秒超时；支持 1–8 路、1–300 秒。已启动批次由 Host 持有，切换面板不会中断。')),
        error && h('p', { className: 'bad', role: 'alert' }, error),
        h('section', { className: 'box' },
          h('div', { className: 'line section-head' }, h('h2', null, `宿主模型 ${models.length} · 已选 ${selected.size}`),
            h('input', { className: 'filter', placeholder: '搜索渠道 / 模型', 'aria-label': '搜索渠道或模型', value: filter, onChange: e => setFilter(e.target.value) }),
            Button('勾选筛选结果', () => setSelected(old => new Set([...old, ...visible.map(keyOf)])), { disabled: busy }),
            Button('清空勾选', () => setSelected(new Set()), { disabled: busy })),
          catalogErrors.map((item, i) => h('p', { className: 'bad', key: i }, `${item.provider} 目录读取失败：${item.error}`)),
          !models.length && !loading && h('p', { className: 'muted' }, '暂无可用模型。请先在 DSH 模型设置中配置渠道，并刷新。'),
          h('div', { className: 'models' }, [...groups].map(([provider, group]) => h('div', { className: 'provider', key: provider },
            h('strong', null, group.name, ' · ', provider),
            group.items.map(item => h('label', { className: 'model', key: keyOf(item) },
              h('input', { type: 'checkbox', checked: selected.has(keyOf(item)), disabled: busy, onChange: () => toggle(item) }),
              h('span', null, item.modelName, item.modelName !== item.model ? ` (${item.model})` : ''))))))),
        job && h('section', { className: 'box', 'aria-live': 'polite' },
          h('h2', null, '本轮结果'),
          h('p', null, ({ running: '体检中', cancelling: '取消中', cancelled: '已取消（未开始项不会发请求）', done: '已完成', failed: '批次失败' })[job.state], ` · ${job.completed} / ${job.total}`),
          h('progress', { value: job.completed, max: job.total, 'aria-label': '体检进度' }),
          job.error && h('p', { className: 'bad' }, job.error),
          job.results?.length > 0 && h(ResultTable, { rows: job.results, descending, setDescending })),
        h('section', { className: 'box' },
          h('div', { className: 'line section-head' }, h('h2', null, '历史统计'),
            h('label', null, '每模型最近 N 次', h('select', { value: n, onChange: e => setN(Number(e.target.value)) },
              ...[5, 10, 20, 50, 100].map(value => h('option', { value, key: value }, value))))),
          h('p', { className: 'muted' }, '取消不计入成功率；首字中位数仅计成功请求。tok/s ≈ ceil(输出字符数 ÷ 2) ÷ 总秒数，为粗略端到端估算，不是计费 token 数。'),
          h('div', { className: 'scroll' }, h('table', null,
            h('thead', null, h('tr', null, ...['渠道 / 模型', '样本数', '成功率', '首字中位数', '最近记录'].map(title => h('th', { key: title }, title)))),
            h('tbody', null, [...new Map([...models, ...history].map(item => [keyOf(item), item])).values()].map(item => {
              const stat = statistics.get(keyOf(item));
              return h('tr', { key: keyOf(item) }, h('td', null, item.provider, h('br'), item.model), h('td', null, stat?.count || 0),
                h('td', null, stat?.successRate == null ? '—' : (stat.successRate * 100).toFixed(0) + '%'),
                h('td', null, formatMs(stat?.medianFirstTokenMs)),
                h('td', null, stat?.recent?.length ? h('details', null, h('summary', null, '查看'),
                  stat.recent.map((row, i) => h('p', { key: i, className: row.success ? 'ok' : 'muted' },
                    new Date(row.startedAt).toLocaleString(), ' · ', row.cancelled ? '已取消' : row.success ? '成功' : labels[row.category] || row.category,
                    ' · ', formatMs(row.firstTokenMs), row.error ? ' · ' + row.error : ''))) : '—'));
            }))))));
    }
    function apply(ctx) {
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panel }, Doctor));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: panel, order: 75, label: () => '模型渠道体检' },
        ({ size = 20 }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true },
          h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 4 }), h('path', { d: 'M5 12h4l2-5 3 10 2-5h3' }))));
    }
    return { name: panel, inject: ['slots'], apply };
  },
});
