# FreightPilot AI

给国际货代用的报价智能体，在公司自己的电脑上运行。它读懂客户发来的询价，到公司已确认的运价表里找合适的运价卡，等操作员确认后，由程序按运价表算出报价。报价数据和客户询价都不离开本机。

## 它做什么

1. **导入运价。** 公司的 Excel 报价表按映射模板导入本机运价库，每个数字都记录原表的单元格。导入后的运价卡一律是「待确认」。
2. **人工确认运价。** 操作员在「运价确认」页对照原表逐张核对，确认或退回（写明原因）。可以一次全选待确认的卡，提交前确认框会列出全部卡号。只有已确认的卡能用于报价。
3. **模型询价。** 本地模型读客户的自然语言询价，识别目的国、运输方式、货类、重量、体积，然后调用两个工具：
   - `rate_cards_find`：在已确认的卡里查找这条线路，只看得到卡名、时效和有效期，看不到价格；
   - `rate_quote`：选定一张卡申请试算。
4. **操作员把关。** 试算前，窗口列出运价卡、线路、有效期和本次输入，以及同一线路的其他候选卡。过期的卡列出但不能选；原表没写有效期的卡标「待核实」，只给部分合计。操作员可以改选、确认或拒绝。
5. **程序计算。** 金额只由运价库按这张卡计算，和「运价确认」页的试算是同一个程序。模型的回复里出现金额也不显示。回执写明运价卡、原表、报价日和每一项费用的算法。

信息不全时（缺目的国、货类或重量），智能体只追问缺的项，不猜。

## 安全设计

- **数据不出本机。** 运价库默认在 `~/FreightPilot-private/workbench/rates.db`，不进仓库。默认使用本地模型（LM Studio，qwen3.5-9b-mlx）。
- **模型不碰价格。** 模型只做理解和选择，金额由确定性程序计算。
- **要登录才能用。** 工作台只监听本机，并要求本机账号登录；运价确认、退回按登录账号记入审计。连续输错 5 次锁 60 秒。
- **关键动作要人确认。** 导入的运价要人确认才能用；每次试算要人确认；人拒绝就不计算。
- **处处可追溯。** 每个金额都能追溯到原表文件、SHA-256 和单元格；确认、退回都写入只增不改的审计记录。
- **输入要对得上原文。** 模型提交的重量、体积必须和客户原文写的一致，否则停止，转给操作员。

## 本机快速开始

安装 Python 3.9+（建议 3.11）及 Node.js 22+。在仓库根目录执行。

Mac：

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm ci --ignore-scripts
.venv/bin/python prototype/create_demo.py
.venv/bin/python scripts/check.py
```

Windows PowerShell：

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm ci --ignore-scripts
.\.venv\Scripts\python.exe prototype\create_demo.py
.\.venv\Scripts\python.exe scripts\check.py
```

生成器只在首次运行；检测到已有 source/output 就停止，不覆盖数据。测试不需要模型、API Key 或 Pachat。其他 Python 安装位置可用环境变量 `FREIGHT_PYTHON` 指定。

查询示例（Mac）：

```sh
printf '%s' '{"product_name":"塑料收纳盒"}' | .venv/bin/python prototype/freight_tools.py freight_classify
```

运价、商品和模拟规则仅用于回归测试，无商业有效性；17 个合成工作表主要验证分页与多表读取，不表示实现 17 条业务渠道。合成规则记录不是人的真实审批。真实数据只能在仓库外管理，不能将生成器用于真实数据授权。

## 演示（合成数据）

```sh
npm run workbench:demo
```

这条命令在 `~/FreightPilot-demo/` 生成一套合成演示运价库（数值全部虚构，日期按当天计算），然后在 http://127.0.0.1:4188 启动工作台。它和真实运价库完全分开。库里有三本运价簿：上季（已过期）、本季（有效，部分卡待确认）、代理 B（没写有效期）。演示询价例如：

```text
目的国：美国，空运，货名：蓝牙耳机，货物类别：带电，0.3CBM，50kg，3箱
```

工作台要求登录。演示账号是「演示核对人」，口令在终端里显示（第一次启动时随机生成）。要重建演示库：`npm run workbench:demo -- --reset`。演示步骤见 [demo-v2 演示脚本](docs/demo/demo-v2-script.md)。

## 真实使用

1. 按 [Excel 报价导入](docs/rate-import.md) 为每种表格版式写映射模板，用 `python prototype/rate_store.py import 报价.xlsx 模板.json` 导入本机运价库。
2. 先建本机账号：`npm run workbench:user -- add 名字`，在终端输入两次口令。账号文件在 `~/FreightPilot-private/workbench/operators.json`，只存口令的散列。再运行 `npm run workbench`，打开 http://127.0.0.1:4178 登录，在「运价管理 → 运价确认」核对并确认运价卡（见 [运价确认](docs/rate-review.md)）。
3. 在 LM Studio 加载本地模型，首页点「模型询价」，粘贴客户询价。

运价模型的计费规则见 [运价模型](docs/rate-model.md)。

## 结构

```text
prototype/
  rate_store.py        # 本机运价库：导入、确认/退回、查卡、试算（SQLite）
  rate_model.py        # 运价模型与确定性计算
  import_rates.py      # Excel / .xls 报价表按模板导入
  demo_rates.py        # 生成合成演示运价库
  agent/
    rate-inquiry.mjs   # 模型询价：模型循环、数量核对、回执
    rate-tools.mjs     # rate_cards_find、rate_quote 两个工具和人工确认
    workbench.mjs      # 本机工作台服务
    demo.mjs           # 演示启动入口
    operators.mjs      # 本机账号与口令（scrypt 散列）
  tests/               # Python 回归测试
frontend/workbench/    # 工作台界面（日间 / 夜间两套主题）及浏览器逻辑测试
docs/                  # 运价导入、确认、模型说明，试点计划和验收记录
```


## 旧版合成流程（巴西海运样例）

以下是早期阶段的合成演示流程，仍保留在代码里：案例详情页的服务端草稿与审批、命令行询价 `npm run inquiry`，都使用 `data/sample/fp01` 里的合成巴西海运运价，不读本机运价库。比赛初版演示 `demo-v1` 冻结在提交 `e0712a7`。

### 打开工作台

从仓库根目录运行 `npm run workbench`，打开终端显示的本机地址，默认是 `http://127.0.0.1:4178`。工作台优先使用 `FREIGHT_PYTHON` 指定的解释器，其次使用仓库的 `.venv`。前端回归命令为 `npm --prefix frontend/workbench test`。

FP-02 另有一个只用于本机合成数据的持久审批 API 骨架（见 [本地审批后端说明](docs/FP-02-backend-minimum.md)），它不是生产审批服务；本节工作台联调同样仅限本机合成数据。计划详见 [协作说明](docs/TEAM.md) 与 [迁移记录](docs/MIGRATION.md)。

- **巴西海运内部草稿。** 点「新建询价」，录入三立方米、四百公斤的塑料收纳盒，核对目的国和运输方式后选择 A 表。保存、批准本版试算许可，再生成内部草稿。A 表基础费为 2,460 USD，B 表为 2,280 USD。申请内部草稿审核时可填写审核意见。「历版试算与审核」及导出材料保留各版的来源和决定。
- **箱货跟踪。** 从侧栏或「订单与物流」打开。服务端接入数据来源后，可输入完整提单号并点击同号结果查看船名航次、港口、物流节点和箱动态。合成数据源可运行 `npm run workbench:tracking-demo`。默认启动和静态版提示尚未接入，来源接口见 [Agent 工作台说明](prototype/agent/README.md)。
- **恢复浏览器备份。** 在空白工作台首页的「本机数据」选择备份 JSON，核对预览后确认导入。备份中的后端记录可作为只读材料查看。

独立静态演示只需 `frontend/workbench/dist`。早期版本的修复与复测记录见[候选说明](docs/FP01-UI-FIX.md)。本机模型和工具调用的设置见[模型使用说明](prototype/agent/README.md)。

### 本地模型客户询价

按上方步骤准备 Python 环境、合成样例和 Node 依赖。在 LM Studio 启动本机服务并加载 qwen3.5-9b-mlx，然后运行 `npm run inquiry`，在终端粘贴客户的自然语言需求，例如“中国海运到巴西，30箱塑料收纳盒，总体积3CBM，总重400kg，请估基础运费”。操作员对照客户原文核对工具提出的输入，输入“确认试算”仅允许本次计算，其他回答停止。终端显示 Python 工具产生的基础运费、来源及待核费用。目前支持合成巴西海运数据。此入口供本机操作员使用。工作台首页的「模型询价」已改为读本机运价库，见上文「它做什么」。

### 工作台草稿改重联调

运行 `npm run workbench` 后从概览选「新建询价」。填写商品名、总体积和总重，在「后端分类试算审批（合成）」中选择「保存为后端草稿」→「申请本版审批」→ 核对后决定。保存时，服务端为该案例分配独立的版本记录。在同一案例把重量从 400 改为 800 kg，点击已有按钮「保存人工修改」，页面会显示旧授权失效。重新申请后由操作员重新决定。「读取服务端状态」可查询 SQLite 中最近一次审批。其他页面或标签页修改后请重新读取、核对字段再保存。

装箱单可以逐行或用分号列出目的国、运输方式，也可以从表格复制由制表符分隔的字段名和值。例如 `País de destino: Brasil; Modal de transporte: marítimo` 和 `Destination country: BR; Transport mode: sea freight` 都会录入为巴西海运。工作台保留原文字段。两处填写的目的国不一致、运输方式待定或明确为空运时，先核对原文再使用海运样例。

本轮接入范围是案例详情的商品、体积、重量及合成分类审批。使用独立的本机测试角色；模型询价弹窗、浏览器演示订单与此审批流程仍各自独立。SQLite 默认保存在忽略目录 prototype/output/workbench-approvals.db，可用 FP_WORKBENCH_DB 指定隔离测试文件。前述巴西海运合成 Excel 和审批后端种子来源仍是两份数据。

### 同票 A/B 运价与内部草稿审核

在本机工作台打开「新建询价」，输入 **塑料收纳盒、3 m³、400 kg**。在后端审批卡选择「运价表 A · v1」，保存为后端草稿，申请并批准本版试算许可，点击「生成内部报价草稿」。核对金额及引用后点「申请内部草稿审核」，再决定批准或拒绝。案例页显示的审批用途区分试算和审核。

将选择改为 B，点击「保存人工修改」。旧审批失效，当前版金额须重新试算。用相同流程切回 A；第三版仍需独立许可和草稿审核。预期基础运费依次为 2,460、2,280、2,460 USD。拒绝后的同版重试保留原决定。适用范围是固定巴西海运合成样例，使用本机模拟操作员；独立模型询价弹窗仍有自己的试算流程。表内资料与 SOP 留在 data/sample/fp01。

在同一案例识别客户原文时，先在「01 / 客户询价」粘贴中国至巴西海运需求，点击审批卡中的「用本地模型识别客户原文」。程序从 LM Studio 获取品名、目的国与运输方式的原文摘录，用现有数量校验提取重量和体积；页面显示 SOP-01 §1 的依据与缺项。补充原文后再次识别，再保存为后端草稿。此入口使用固定合成 SOP，适用于本演示场景。

模型设置和连接测试见 [模型使用说明](prototype/agent/README.md)。
