# 运价库和运价确认（P4-5a）

按[阶段 4 试点计划](phase4-pilot-plan-2026-12-06.md)的 P4-5，由 Claude（Opus 5.5）实现。P4-5 分两步：

- **P4-5a（本文）：** 导入的运价簿存进本机 SQLite；工作台新增「运价确认」页，可以按表成批确认、逐张退回，并用已确认的卡试算。
- **P4-5b（下一步）：** 询价案例也存进同一个本机数据库，不再放在浏览器里；路线判断改查已确认运价卡的国家和货类，替代巴西专用规则；询价识别不再限定航线。

代码在 [`prototype/rate_store.py`](../prototype/rate_store.py)、[`prototype/agent/workbench.mjs`](../prototype/agent/workbench.mjs) 和 [`frontend/workbench/dist/rates.js`](../frontend/workbench/dist/rates.js)。测试在 [`prototype/tests/test_rate_store.py`](../prototype/tests/test_rate_store.py) 和 [`prototype/agent/workbench-rates.test.mjs`](../prototype/agent/workbench-rates.test.mjs)。

## 数据放在哪里

运价库是一个 SQLite 文件，默认放在仓库外：`~/FreightPilot-private/workbench/rates.db`。环境变量 `FREIGHT_RATE_DB` 可以换位置。库里存着真实单价，不进仓库，也不发群。

## 用法

1. **导入（命令行）。** 用 [Excel 导入](rate-import.md)的模板，把原表存进运价库。导入报告有问题时不入库。同一份原表用同一个模板只能导入一次。

   ```sh
   python prototype/rate_store.py import ~/FreightPilot-private/报价.xlsx ~/FreightPilot-private/模板.json
   ```

2. **打开工作台。** 运行 `npm run workbench`，打开 `http://127.0.0.1:4178`，在左侧点「运价确认」。
3. **核对。** 选一个运价簿，按工作表查看每张卡：档位、价格、费项、计费单位、进位规则，每个价格都注明原单元格。「需要人工处理的格子」列出「单询」「拒运」等格子和整行无价的行，这些都没有生成卡。
4. **确认或退回。** 填写核对人，勾选卡片，或用「选中本表未确认的 N 张」一次选中一张表的卡，然后点「确认所选」。不对的卡写明原因后点「退回所选」。一批里只要有一张卡不能处理，整批都不改。
5. **试算。** 页面底部只列已确认的卡。填写重量、体积、件数、邮编，就能看到逐项金额和合计，以及待核项和不能计算的原因。

## 规则

- **只有已确认的卡能试算。** 待确认和已退回的卡，后端直接拒绝。
- **退回不能撤销，只能重导。** 退回的卡要在原表或模板里改好，再重新导入成新的运价簿。
- **每次导入、确认和退回都记审计。** 审计表只能追加，数据库触发器禁止修改或删除旧记录。
- **核对人是记录标签，不是登录身份。** 这一版只给所有者一个人在自己的 Mac 上用。多人使用前，要先加账号和权限。
- **只在本机访问。** 工作台只监听 127.0.0.1，并检查请求来源。页面显示的运价数据一律按纯文本写入，不当作 HTML 执行。

## 还没做的

- 在页面上上传原表、选择模板，现在导入仍走命令行。
- 在页面上并排显示原表截图，现在要对照原单元格编号，在 Excel 里自己打开原表核对。
- 生成客户报价单（P4-6）。
