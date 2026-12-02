# 本机模型询价与工具调用

工作台和命令行共用模型设置与货代工具。模型给出工具调用，Python 从本地运价库读取分类、来源和金额。默认连接本机 LM Studio。

先按根README安装依赖并生成合成数据，启动本机LM Studio服务且加载支持工具调用的模型：

```sh
node prototype/agent/run.mjs "合成测试：塑料收纳盒发巴西，查询候选分类与来源证据，不做试算"
node --test prototype/agent/run.test.mjs
```

运行 `npm run workbench`，从首页打开「模型设置」。本地示例地址为 `http://127.0.0.1:1234/v1`，模型 ID 示例为 `qwen3.5-9b-mlx`。无已保存配置时，默认使用本地服务，可用 FREIGHT_MODEL 和 FREIGHT_MODEL_URL 设置初值。外部模式需主动选择，输入兼容服务的 HTTPS API 根地址和实际模型 ID。测试连接发送合成 ping 请求，单独报告工具能力。保存后，原文识别、模拟询价及 CLI 共用配置。密钥保存在用户目录 .freightpilot/model.json，只在服务端使用。

## 边界

- `freight_lookup` / `freight_classify` 真正调用 Python 和本地数据库，不靠模型编造来源。
- `npm run inquiry` 和工作台的「本地模型询价」都提供操作员确认入口，批准仅适用于本次计算。直接运行 `run.mjs` 可以查询来源和分类，需人工确认的计算会停止。
- 工具blocked/error立即停止；最多6轮（上限8轮）、每轮最多4工具调用，模型请求90秒超时。拒绝未知工具/无效参数/重复调用ID。
- `completed`仅表示工具调用后模型返回了文本，不代表业务完成、批准成立或模型文本已被独立核验。`no_tool_call`明确表示没有工具执行。
- 单元回归使用模型HTTP替身，但业务分类子进程是真实执行；实机Qwen记录另放docs/evidence/real-tools-20261117。
- 巴西 A/B 运价表在案例详情里选择并绑定到该版的 SQLite 审批记录。浏览器演示订单使用自己的合成规则与锁定快照。
