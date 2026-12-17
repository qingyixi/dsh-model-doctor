# 开发说明

## 目录

- `host.js`：Host 端路由、模型枚举、体检调度、历史 JSONL。
- `client.js`：浏览器端单文件面板，无构建步骤。
- `classify.js`：错误分类、敏感信息打码、统计和并发池等纯函数。
- `tests/`：Node 内置 `node:test` 测试。

## 已确认的宿主 API

已安装 DSH 的源码位于 `G:\Users\Admin\AppData\Local\Programs\DeepSeek Harness\resources\app\dsh\node_modules\@deepseek-ai\dsh-llm`：

- `src/index.ts:465` 的 `listProviders()` 返回已注册的 provider；`src/index.ts:700` 的 `listModels(provider)` 返回模型目录。
- `src/index.ts:955` 起的 `prepareCall(config, signal, configure?)` 接受 `{ provider, model, maxTokens }` 与 `AbortSignal`，返回 `PreparedLlmCall`。
- `src/index.ts:151-174` 定义 `PreparedLlmCall`：调用 `stream(options)` 得到流。
- `src/types.ts:47-66` 定义可序列化失败（含 `message`、`code`、可选 `status`）；`src/types.ts:163-172` 定义 `finish.reason` 的 `stop` / `max-tokens` / `aborted` / `error` 形态；`src/types.ts:498-508` 定义 `text-delta` 和 `finish` 分片。
- `src/types.ts:587-594` 定义 `GenerateOptions.maxTokens` 与 `signal`；`src/index.ts:994-1010` 校验准备配置并以 `stream(options)` 只分发一次。
- 参考插件 `D:\DSH\Admin\.dsh\dsh-handraw-style\host.js:656-671` 说明了插件路由注册和统一错误处理；其 `host.js:534-555` 展示了 `prepareCall`、`stream`、`text-delta`、`finish` 和信号传递方式。
- 参考插件 `D:\DSH\Admin\.dsh\dsh-handraw-style\client.js:1199-1206` 展示了 `main` 与 `sidebar.panellist` 注册方式。

插件使用 `llm.listProviders()` 和 `llm.listModels(provider.id)` 枚举模型，使用 `llm.prepareCall({ provider, model, maxTokens: 16 }, signal)` 发请求。请求消息采用参考插件已验证的结构：`messages: [{ role: 'user', content: [{ type: 'text', text: '回复 OK' }] }]`。

## 未验证假设

- `ctx.get('llm')` 在所有桌面 profile 都能拿到与参考插件相同的服务对象；代码也保留了参考插件的 `ctx.reflect.get` 兼容路径。用户指定的 desktop profile 尚未运行插件做 UI/Host 集成验证。
- `LlmModelInfo.name` 在不同适配器中可能缺失，客户端会退回显示模型 ID。
- 某些第三方适配器抛出的 HTTP 状态可能只出现在错误消息中，而不是 `status` 字段；分类器同时检查状态、code 和中英文消息。
- 估算 tok/s 使用输出字符数约除以 2 得到 token 数，只用于粗略比较，不是宿主 token meter 的计量。
- 取消时，已发出的 HTTP 请求是否立即停止由具体适配器对 `AbortSignal` 的实现决定；插件会把信号继续传入 prepare 和 stream。
- `ctx.connection.fetch.register` 的方法和 POST 缓冲路由用法参照只读参考插件核对；插件将单次 JSON body 限于 128 KiB、最多 500 个模型。自定义路由对读取流的所有边界行为未在宿主实际运行中验证。
- provider 目录查询有单独 15 秒截止时间，Host 会并行读取最多 4 个 provider 目录；整体体检并发最高限制为 8，历史文件增长不主动清理。

## 安全边界

插件只通过 `ctx.get('llm')` 读取宿主服务，不解析或读取凭据文件。历史只写时间、provider/model 标识和诊断指标；不记录模型输出、请求配置、请求头。历史写入字段使用白名单，并打码错误、provider 和 model 字符串。需要处理不受信任的 provider 错误内容时，分类与打码在 `classify.js` 中保持无副作用，便于单测。安装后建议用一条真实可用渠道、一条故意配置错误的渠道，人工确认诊断分类、超时和取消效果。
