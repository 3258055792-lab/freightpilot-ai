# 本机模型询价与工具调用

工作台和命令行共用模型设置与货代工具。模型给出工具调用，Python 从本地运价库读取分类、来源和金额。默认连接本机 LM Studio。

先按根README安装依赖并生成合成数据，启动本机LM Studio服务且加载支持工具调用的模型：

```sh
node prototype/agent/run.mjs "合成测试：塑料收纳盒发巴西，查询候选分类与来源证据，不做试算"
node --test prototype/agent/run.test.mjs
```

运行 `npm run workbench`，从首页打开「模型设置」。本地示例地址为 `http://127.0.0.1:1234/v1`，模型 ID 示例为 `qwen3.5-9b-mlx`。无已保存配置时，默认使用本地服务，可用 FREIGHT_MODEL 和 FREIGHT_MODEL_URL 设置初值。外部模式需主动选择，输入兼容服务的 HTTPS API 根地址和实际模型 ID。测试连接发送合成 ping 请求，单独报告工具能力。保存后，原文识别、模拟询价及 CLI 共用配置。密钥保存在用户目录 .freightpilot/model.json，只在服务端使用。

## 箱货跟踪来源

部署方通过 `startWorkbench({trackingSource})` 在服务端接入网站或 API 适配器。默认 `npm run workbench` 和静态工作台显示尚未接入。本机 `POST /container-tracking` 接收 `{bill}`，未接入时返回 503。

适配器实现 `searchByBill(bill, {signal})`，在查询超时或客户端取消时响应中止信号，返回 `{orders, morePages}`。`morePages` 为 `true`、`false` 或 `null`，分别表示有后续页、已知没有后续页和信息未知。每条记录必须提供提单号 `bill`。可选字段包括 `vessel`、`voyage`、`equipment`、`loadingPort`、`dischargePort`、`destination`、`milestones`（`{label, marked}` 数组）和 `containers`（`{number, type, gateIn, departure}` 数组）。适配器负责查询和转换来源格式，工作台核验提单号并只返回同号记录的展示字段。

也可以不写代码，直接在「箱货跟踪」页的「数据来源」里切换：未接入（默认）、演示数据（合成，不联网）或数据接口。选数据接口时填写接口地址和可选的 API 密钥。外部地址必须是 HTTPS，本机地址可用 `http://127.0.0.1`。工作台按 `GET 接口地址?bill=提单号` 查询，有密钥时带 `Authorization: Bearer 密钥` 头，不跟随重定向；接口直接返回上面的 `{orders, morePages}` 格式。「测试连接」只发送合成提单号 `FPTEST0000` 并核对返回格式。设置保存在用户目录 `.freightpilot/tracking.json`（权限 600），页面只显示是否已保存密钥，不回显密钥。配置文件损坏或无法读取时，只有跟踪页受影响：按「未接入」处理并提示重新保存，其它页面照常打开，重新保存即可恢复。查询时提单号会发送到所填地址；接入哪家外部服务、能否外发提单号，由负责人决定。启动时通过 `startWorkbench({trackingSource})` 或 `npm run workbench:tracking-demo` 固定来源时，页面不提供这项设置。

合成回环测试通过 `node --test prototype/agent/workbench-tracking.test.mjs` 运行。网站测试适配器显式接收合成传输函数。

## 边界

- `freight_lookup` / `freight_classify` 真正调用 Python 和本地数据库，不靠模型编造来源。
- `npm run inquiry` 和工作台的「本地模型询价」都提供操作员确认入口，批准仅适用于本次计算。直接运行 `run.mjs` 可以查询来源和分类，需人工确认的计算会停止。
- 工具blocked/error立即停止；最多6轮（上限8轮）、每轮最多4工具调用，模型请求90秒超时。拒绝未知工具/无效参数/重复调用ID。
- `completed`仅表示工具调用后模型返回了文本，不代表业务完成、批准成立或模型文本已被独立核验。`no_tool_call`明确表示没有工具执行。
- 单元回归使用模型HTTP替身，但业务分类子进程是真实执行；实机Qwen记录另放docs/evidence/real-tools-20261117。
- 巴西 A/B 运价表在案例详情里选择并绑定到该版的 SQLite 审批记录。浏览器演示订单使用自己的合成规则与锁定快照。
