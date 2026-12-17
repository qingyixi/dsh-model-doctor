# 模型渠道体检

`dsh-model-doctor` 是 DeepSeek Harness（DSH）桌面版插件，中文名为「模型渠道体检」。它从宿主 LLM 服务读取当前可用的 provider/model，使用 DSH 自己的适配器发送最小请求，并展示鉴权、额度、限流、网络、空响应和流中断等诊断分类。

## 功能

- 勾选多个 provider/model，默认 2 路并发。
- 记录成功状态、首字耗时、总耗时、输出字符数和估算 tok/s。
- 支持单次请求超时和取消。
- 按首字耗时排序，并显示每个模型最近 10 次的成功率与首字中位数。
- 历史写入 `$DSH_HOME/model-doctor/history.jsonl`；没有 `DSH_HOME` 时使用 `~/.dsh`。
- 错误和历史中的敏感凭据会打码，不读取 `.credentials.yaml` 或其他密钥文件。

## 安装

在本机执行：

```sh
dsh plugin --profile desktop add "link:<绝对路径>"
```

例如：

```sh
dsh plugin --profile desktop add "link:G:\\opencode-work\\dsh-model-doctor"
```

安装后重启 DSH，在左栏打开「模型渠道体检」。

## 截图

（待补）

## 开发

本插件无构建步骤、无运行时依赖。运行测试：

```sh
node --test tests
```

开发和宿主 API 记录见 [DEV.md](DEV.md)。
