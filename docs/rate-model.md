# 标准运价模型（P4-2）

按[阶段 4 试点计划](phase4-pilot-plan-2026-12-06.md)的 P4-2，由 Claude（Opus 5.5）设计。

- 初版依据 P4-1 对所有者真实报价表的盘点（Pachat #1016，只含结构，不含单价）。
- P4-2b 按真实表头的核对结果补充了 6 类收费规则（#1030、#1031、#1033）。
- 范围：所有者 2026-12-06 决定，仓储、库内操作和打包价目这次不纳入，只做运输报价；代收货款运输报价纳入。

- 代码：[`prototype/rate_model.py`](../prototype/rate_model.py)，包括校验和试算，只用 Python 标准库。
- 合成样本：[`data/sample/rate-model/synthetic-book.json`](../data/sample/rate-model/synthetic-book.json)，6 类版式各一张卡（L1–L6），P4-2b 补充规则 4 张卡（L7–L10），数值全部是虚构的。
- 测试：[`prototype/tests/test_rate_model.py`](../prototype/tests/test_rate_model.py)。

```sh
python prototype/rate_model.py data/sample/rate-model/synthetic-book.json            # 只校验
python prototype/rate_model.py data/sample/rate-model/synthetic-book.json --card L4-PARCEL-GB \
  --date 2026-12-10 --shipment '{"destination_country":"英国","category":"普货","weight_kg":"2.3"}'
```

## 用途

每家公司的 Excel 和 PDF 报价格式都不一样。导入器（P4-3 Excel、P4-4 PDF）的任务是把原文件转成同一种结构，也就是本文的**运价簿**。试算程序只认这一种结构，不再为某张表写专门的代码。

模型只描述「表上写了什么」：

- 怎么从原表读出这些内容，由导入器和人工确认的映射模板负责；
- 读出来的东西能不能用，由人确认；
- 金额由试算程序按确定的规则计算，不经过模型。

## 结构

一个运价簿对应一个原始文件的一个版本。

```
运价簿 book
├─ book.source        原始文件名、SHA-256、类型（xlsx / pdf / manual）
├─ zone_maps[]        分区表：邮编区间 → 分区（版式 ⑤）
├─ charge_sets[]      费项组：多张卡共用的附加费和杂费（版式 ⑥）
└─ cards[]            运价卡：一个渠道或产品到一个目的国
   ├─ mode            sea / air / express / rail / truck / other
   ├─ origin, destination（国家、港口，可选分区表）
   ├─ categories[]    适用货类
   ├─ service, transit, validity, volumetric, limits
   ├─ charge_sets[]   引用的费项组
   ├─ charges[]       本卡的费项
   └─ status          pending / confirmed（确认人、时间）
```

### 费项 charge

每个费项单独记录币种、计费单位和来源，不按整张表统一记。这是因为 P4-1 发现同一张表里会混用多种币种和单位。

| 字段 | 说明 |
| --- | --- |
| `id`、`name` | 卡内唯一。运费统一用 `freight`，比例费项可以引用 |
| `kind` | `freight` 运费 / `surcharge` 附加费 / `fee` 杂费。每张卡至少要有一项运费 |
| `currency` | 三位币种代码。比例费项沿用基数的币种 |
| `unit` | `kg`、`g`、`m3`、`piece`（件）、`shipment`（票）、`sku`（SKU 数）、`product`（品名数）、`container:<柜型>`，或比例费项专用的 `percent` |
| `pricing` | 计价方式，见下表 |
| `minimum` | 最低收费。按本费项算出的金额低于它时，按它收 |
| `min_quantity` | 最低计费量。不足时把计费量上调到这个数再计价，例如最低起收 2 方 |
| `rounding` | 计费量进位，例如 `{"step":"0.5","mode":"up"}`，表示不足 0.5 kg 按 0.5 kg 计 |
| `when` | 适用条件，见下文「条件」。所有条件同时满足才收；缺少判断所需的信息时，不出金额 |
| `per_piece` | 逐件计收，例如单件超重、超长、超围长。每件单独判断条件，符合的件各收一次；不同的逐件费项可以叠加 |
| `contingent` | 只在特定情况下收取，写明情况，例如「客户拒签时收取」。照常计算，但单独列出，不计入合计 |
| `optional` | 由操作员选择是否收取，例如偏远派送 |
| `source` | 原表位置：`sheet` 加 `cell` 或 `range`，PDF 用 `page`。表上的脚注要人工录入，用 `note` 说明出处 |

### 计价方式 pricing

| `type` | 对应版式 | 计算 |
| --- | --- | --- |
| `rate` | 固定单价 | 计费量 ÷ `per` × `rate`。`per` 默认是 1，例如「每 100 g」写成 `per: "100"` |
| `tiers` | ① 纵向重量段、② 横向重量档、③ 体积档 | 找到计费量所在的档：填 `rate` 的按单价乘计费量，填 `amount` 的整档一口价 |
| `first_additional` | ④ 首重续重 | 首重 `first` 收 `first_amount`，超出部分按 `step` 向上取整，每步收 `step_amount`；`up_to` 是适用上限 |
| `zone_tiers` | ⑤ 分区矩阵 | 先用分区表把邮编换成分区，再按档位和分区查价 |
| `percent` | ⑥ 比例费项，如燃油附加 | 按 `of` 列出的费项合计乘以百分比。只计实际收取的费项；基数涉及多个币种时不出金额 |
| `value_percent` | 税费、清关费、代收手续费 | 按申报货值（`of: "declared_value"`）或代收金额（`of: "cod_amount"`）乘以百分比。货值或代收金额的币种必须和费项币种相同 |
| `actual` | 按实结算 | 表上没有金额。只列为「待核定」，绝不估算，合计不含这一项 |

`zone_tiers` 可以加 `beyond`：最后一档必须是整档一口价，超出这一档的部分按 `step` 向上取整，每步加收该分区的 `values`。对应 ⑤ 里「超出末档后每增 1 kg 加价」的写法。

①②③ 用同一种 `tiers` 表达。表格是纵向还是横向，只影响导入，不影响模型。

**档位边界必须由人确认**，`bounds` 只能取以下两个值之一：

- `lower_exclusive`：(下限, 上限]，例如「5–20 kg」包含 20、不包含 5；
- `lower_inclusive`：[下限, 上限)，例如「45 kg+」从 45 起算。

真实表格里「0.5–1 kg」「1.01–2 kg」这类写法有歧义，导入器不能自己猜，没有 `bounds` 的档位表校验不通过。

档位之间可以有空隙。计费量落在空隙里，或者超出最高档，都会返回 `MISSING_RATE`，不出金额。

### 条件 when

一个条件写成 `{"field": ..., "op": ..., "value": ...}`。多个条件之间是「并且」；需要「或者」时写成 `{"any": [条件, 条件, ...]}`，至少两项。

- 运算：`eq`、`ne`、`in`、`not_in`、`gt`、`gte`、`lt`、`lte`。
- 整票可用的字段：
  - 货类 `category`、城市 `city`、邮编 `postcode`、分区 `zone`；
  - 毛重 `weight_kg`、体积 `volume_m3`、件数 `pieces`、密度 `density_kg_per_m3`；
  - 申报货值 `declared_value`、代收金额 `cod_amount`；
  - SKU 数 `sku_count`、品名数 `product_count`；
  - 最长边 `longest_side_cm`、最重单件 `heaviest_piece_kg`（这两项都从逐件明细算出）。
- 逐件费项另外可用：单件重量 `piece_weight_kg`、长 `length_cm`、宽 `width_cm`、高 `height_cm`、该件最长边 `longest_side_cm`、长加围长 `length_plus_girth_cm`（最长边 + 2 × 另两边之和）。
- 按申报货值或代收金额设门槛时，必须写明门槛的币种（`"currency": "EUR"`）。询价里的币种不同就不出金额，不做汇率换算。
- 判断「或者」时，只要有一项成立就成立；没有一项成立、又有一项缺信息时，按缺信息处理。

### 运价卡上的其他字段

| 字段 | 说明 |
| --- | --- |
| `validity` | `from` 和 `until` 都可以不填，因为 P4-1 发现不能假定表上有有效期。没有写明时，试算照常进行，但会提示人工确认仍然有效；写了的，过期或未生效就不出金额 |
| `volumetric` | 体积重。快递、空运用 `divisor_cm3_per_kg`（如 6000）；按每立方米折算的用 `kg_per_m3`。计费重量取实重和体积重中较大的一个。可以加 `when`，例如「任一边达到 60 cm 才计体积重」 |
| `limits` | `max_weight_kg`、`max_volume_m3`、`max_kg_per_m3`（密度），超过就不出金额 |
| `status` | 导入后为 `pending`，人工核对后改为 `confirmed`，并记录确认人和时间。未确认的卡不能试算 |
| `layout` | 可选，记录原表版式，便于核对 |

## 试算

输入一票货：

- 目的国、货类、城市、邮编；
- 毛重、体积、件数，以及逐件明细（`pieces_detail`：每件的重量和长宽高）；
- 申报货值、代收金额（`{"amount": "400", "currency": "EUR"}`）；
- SKU 数、品名数、柜型和柜数；
- 选择收取的可选费项、报价日期。

输出：

- `lines`：每个费项一行，包括金额、计算过程和原表位置；
- `totals`：**按币种分别合计，不做汇率换算**；
- `pending_lines`：按实结算、待核定的费项，没有金额；
- `contingent_lines`：只在特定情况下收取的费项，比如拒签费，不计入合计；
- `complete`：没有待核定的费项时为 true；
- `blocked` 和 `warnings`。

只要有一条 `blocked`，就不输出任何金额。原因代码如下：

| 代码 | 含义 |
| --- | --- |
| `UNCONFIRMED` | 运价卡没有经过人工确认 |
| `NOT_APPLICABLE` | 目的国或货类不适用 |
| `MISSING_INPUT` | 缺少计价需要的信息（体积、邮编、柜数等） |
| `MISSING_RATE` | 计费量不在任何档位内；档位中没有对应分区的价格；或者没有任何一项运费适用（例如城市不在表上） |
| `OUT_OF_LIMIT` | 超过重量、体积、密度或首续重的适用上限 |
| `ZONE_NOT_FOUND` | 邮编不在分区表内 |
| `EXPIRED`、`NOT_YET_VALID` | 不在有效期内 |
| `CURRENCY_MIX` | 比例费项的基数涉及多个币种；或者货值、代收金额与费项或门槛的币种不同 |

金额全程用十进制计算，每个费项四舍五入到分。表上的数字以字符串保存，不用浮点数，以免产生分位误差。

## 与 P4-1 版式的对应

| P4-1 版式 | 张数 | 模型表达 | 合成样本 |
| --- | --- | --- | --- |
| ① 纵向重量段 | 24 | `tiers` + 挂号费 `rate`/`shipment` | `L1-EXPRESS-DE` |
| ② 横向重量档 | 5 | `tiers`（`lower_inclusive`）+ 条件附加费 | `L2-AIR-US` |
| ③ 体积档或最低起收 | 9 | `tiers`（单位 `m3`）+ `minimum` + 密度上限 | `L3-SEA-LCL-BR` |
| ④ 首重续重 | 5 | `first_additional` | `L4-PARCEL-GB` |
| ⑤ 分区矩阵 | 3 | `zone_maps` + `zone_tiers` | `L5-TRUCK-US-ZONE` |
| ⑥ 费项或多区块 | 16 | `charge_sets`，内含比例、固定、可选和条件费项 | `SYN-FEES`，由 `L1` 和 `L6-SEA-FCL-US` 引用 |

## P4-2b 补充的规则

真实表头核对（#1030）发现 16 张运输表的基础运费都能装进初版模型，但每张都有装不下的收费规则。P4-2b 补上了运输报价相关的部分（#1031 列的第 1–6 类，以及按 SKU、品名数收费）：

| 核对发现 | 模型表达 | 合成样本 |
| --- | --- | --- |
| 以申报货值或代收额为基数、带门槛的费项（税费、清关费、代收手续费） | `value_percent`，门槛写在 `when` 里并带币种 | `L7` 进口增值税、`L8` 代收手续费 |
| 签收和拒签收不同的费 | `contingent` 单独列出 | `L8` 拒签退回费 |
| 按单件尺寸或重量触发、可叠加的附加费 | `per_piece`，加上逐件字段 | `L7` 超尺寸、单件超重 |
| 不足最低起收方数时上调计费量 | `min_quantity` | `L9` |
| 「或」条件、按城市判断、任一边达到阈值才计体积重 | `any`、`city`、`volumetric.when` | `L7`、`L8`、`L9` |
| 分区矩阵超出末档后按步加价 | `zone_tiers.beyond` | `L10` |
| 按实结算 | `actual`，列为待核定 | `L8` 偏远地址派送 |
| 按 SKU 数、品名数收费 | 单位 `sku`、`product` | `L9` 多品名申报费 |

## 仍不覆盖

1. **仓储、库内操作和打包价目**：按天数、超出免费量计费，涉及 ⑥ 中的 10 张表。所有者 2026-12-06 决定这次不纳入。
2. **分段累进计价、分段续重价、海运按计费吨（W/M）取大**：真实表格抽样里没有出现（#1030），暂不做。
3. **一张卡只对应一个目的国。** 多国同价的表在导入时拆成多张卡；同一国家按城市不同价时，用多项带城市条件的运费表达（见 `L9`）。
4. **辅助页（27 张）和只有嵌入图片的页（2 张）不进模型。** 需要的话，作为 `note` 来源由人工录入。
5. **逐件费项只支持固定单价和档位计价**，最低收费按每件分别计算。

## 下一步

- **sukiyaki-Codex 复核（需所有者回「执行」）**，按 #1034 的口径：
  - 先逐张定范围，仓储类表标「范围外」单列；
  - 范围内的表分三档记录：完整覆盖 / 含按实待核项 / 仍缺规则；
  - 只回报结构，不发单价。
- **P4-3 Excel 导入器**：从原表生成本模型的运价簿，映射模板经人确认后保存；导入后所有卡都是 `pending`。
- **P4-5**：工作台改为使用本模型试算，替代 `demo-rates.json` 的规则格式和写死巴西表的计算。
