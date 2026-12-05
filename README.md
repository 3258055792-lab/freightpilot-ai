# FreightPilot AI

国际货代智能体参赛项目。工作台使用合成询价与运价表，演示中国至巴西海运的基础费试算、来源核对和人工审核。

## 可运行的流程

- Excel 原文存档、来源 SHA 校验及待审核报价导入。
- 商品完整列举项匹配、保留限定词和歧义候选。
- Decimal 基础运费试算、边界/密度检查、币种分离。
- Harness 单次人工确认适配器：拒绝、取消、缺少审批通道时阻止试算。
- 工作台案例支持选择 A/B 运价表、逐版试算、内部审核及导出。服务端将草稿与决定保存到 SQLite。
- 浏览器演示案例单独记录客户确认、订单和物流异常。

报价结果保留 `usable_for_quote=false` 和 `total_payable=null`。批准一次分类试算后，操作员可另行审核该版内部草稿。客户确认属于浏览器中的模拟订单流程。

## 结构

```text
prototype/
  freight_tools.py         # 查询、分类、确定性试算
  extract_quote.py        # 固定格式 Excel 提取
  import_quotes.py         # 仅待审核报价导入
  import_workbook.py       # 原始工作簿存档与来源校验
  create_demo.py           # 从零生成合成测试数据
  tests/                  # Python 回归测试
  harness/                # Harness 适配器及 Node 测试
  agent/                  # 本机工作台服务与模型询价入口
  source/, output/        # 本机生成，不提交 Git
frontend/workbench/       # 工作台界面及浏览器逻辑测试
scripts/                  # 跨平台测试入口
docs/                    # 项目边界、迁移与协作说明
.github/workflows/        # Mac / Windows 自动测试配置
```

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

## 打开工作台

从仓库根目录运行 `npm run workbench`，打开终端显示的本机地址，默认是 `http://127.0.0.1:4178`。工作台优先使用 `FREIGHT_PYTHON` 指定的解释器，其次使用仓库的 `.venv`。前端回归命令为 `npm --prefix frontend/workbench test`。

FP-02 另有一个只用于本机合成数据的持久审批 API 骨架（见 [本地审批后端说明](docs/FP-02-backend-minimum.md)），它不是生产审批服务；本节工作台联调同样仅限本机合成数据。计划详见 [协作说明](docs/TEAM.md) 与 [迁移记录](docs/MIGRATION.md)。

- **巴西海运内部草稿。** 点「新建询价」，录入三立方米、四百公斤的塑料收纳盒，核对目的国和运输方式后选择 A 表。保存、批准本版试算许可，再生成内部草稿。A 表基础费为 2,460 USD，B 表为 2,280 USD。申请内部草稿审核时可填写审核意见。「历版试算与审核」及导出材料保留各版的来源和决定。
- **本地模型询价。** 首页打开「本地模型询价」，核对模型识别的商品、数量和选定服务后决定是否试算。此入口保留临时作业回执。需要跨服务重启交接时，使用上面的案例草稿流程。
- **箱货跟踪。** 从侧栏或「订单与物流」打开。服务端接入数据来源后，可输入完整提单号并点击同号结果查看船名航次、港口、物流节点和箱动态。比赛演示可运行 `npm run workbench:tracking-demo`，打开「箱货跟踪」并点击「查询箱货」。页面会预填合成提单 `DEMO-FP03-001`，可核对码头已放行、尚未装船。默认启动和静态版提示尚未接入，来源接口见 [Agent 工作台说明](prototype/agent/README.md)。
- **模拟订单。** 在「比赛演示」载入浏览器示例，用已锁定的报价演练客户确认、订单登记和物流更新。德国示例的锁定金额为 880 CNY（2 m³ × 380 CNY + 120 CNY 操作费）。出现异常后，由操作员登记解决情况。
- **恢复浏览器备份。** 在空白工作台首页的「本机数据」选择备份 JSON，核对预览后确认导入。备份中的后端记录可作为只读材料查看。

独立静态演示只需 `frontend/workbench/dist`。早期版本的修复与复测记录见[候选说明](docs/FP01-UI-FIX.md)。本机模型和工具调用的设置见[模型使用说明](prototype/agent/README.md)。

### 本地模型客户询价

按上方步骤准备 Python 环境、合成样例和 Node 依赖。在 LM Studio 启动本机服务并加载 qwen3.5-9b-mlx，然后运行 `npm run inquiry`，在终端粘贴客户的自然语言需求，例如“中国海运到巴西，30箱塑料收纳盒，总体积3CBM，总重400kg，请估基础运费”。操作员对照客户原文核对工具提出的输入，输入“确认试算”仅允许本次计算，其他回答停止。终端显示 Python 工具产生的基础运费、来源及待核费用。目前支持合成巴西海运数据。此入口供本机操作员使用。

在工作台页面运行同一流程时，执行 `npm run workbench`，打开 http://127.0.0.1:4178，选择“本地模型询价”。试算请求及决定由本机服务处理，模型由 LM Studio 提供。页面展示本次试算回执；该入口当前不写入订单或持久审批库。

### 工作台草稿改重联调

运行 `npm run workbench` 后从概览选「新建询价」。填写商品名、总体积和总重，在「后端分类试算审批（合成）」中选择「保存为后端草稿」→「申请本版审批」→ 核对后决定。保存时，服务端为该案例分配独立的版本记录。在同一案例把重量从 400 改为 800 kg，点击已有按钮「保存人工修改」，页面会显示旧授权失效。重新申请后由操作员重新决定。「读取服务端状态」可查询 SQLite 中最近一次审批。其他页面或标签页修改后请重新读取、核对字段再保存。

装箱单可以逐行或用分号列出目的国、运输方式，也可以从表格复制由制表符分隔的字段名和值。例如 `País de destino: Brasil; Modal de transporte: marítimo` 和 `Destination country: BR; Transport mode: sea freight` 都会录入为巴西海运。工作台保留原文字段。两处填写的目的国不一致、运输方式待定或明确为空运时，先核对原文再使用海运样例。

本轮接入范围是案例详情的商品、体积、重量及合成分类审批。使用独立的本机测试角色；模型询价弹窗、浏览器演示订单与此审批流程仍各自独立。SQLite 默认保存在忽略目录 prototype/output/workbench-approvals.db，可用 FP_WORKBENCH_DB 指定隔离测试文件。前述巴西海运合成 Excel 和审批后端种子来源仍是两份数据。

### 同票 A/B 运价与内部草稿审核

在本机工作台打开「新建询价」，输入 **塑料收纳盒、3 m³、400 kg**。在后端审批卡选择「运价表 A · v1」，保存为后端草稿，申请并批准本版试算许可，点击「生成内部报价草稿」。核对金额及引用后点「申请内部草稿审核」，再决定批准或拒绝。案例页显示的审批用途区分试算和审核。

将选择改为 B，点击「保存人工修改」。旧审批失效，当前版金额须重新试算。用相同流程切回 A；第三版仍需独立许可和草稿审核。预期基础运费依次为 2,460、2,280、2,460 USD。拒绝后的同版重试保留原决定。适用范围是固定巴西海运合成样例，使用本机模拟操作员；独立模型询价弹窗仍有自己的试算流程。表内资料与 SOP 留在 data/sample/fp01。

在同一案例识别客户原文时，先在「01 / 客户询价」粘贴中国至巴西海运需求，点击审批卡中的「用本地模型识别客户原文」。程序从 LM Studio 获取品名、目的国与运输方式的原文摘录，用现有数量校验提取重量和体积；页面显示 SOP-01 §1 的依据与缺项。补充原文后再次识别，再保存为后端草稿。此入口使用固定合成 SOP，适用于本演示场景。

模型设置和连接测试见 [模型使用说明](prototype/agent/README.md)。
