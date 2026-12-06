# 标准运价模型（P4-2）

按[阶段 4 试点计划](phase4-pilot-plan-2026-12-06.md)的 P4-2，由 Claude（Opus 5.5）设计。依据是 P4-1 对所有者真实报价表的盘点（Pachat #1016，只含结构，不含单价）。

- 代码：[`prototype/rate_model.py`](../prototype/rate_model.py)，包括校验和试算，只用 Python 标准库。
- 合成样本：[`data/sample/rate-model/synthetic-book.json`](../data/sample/rate-model/synthetic-book.json)，6 类版式各一张卡，数值全部是虚构的。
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
| `unit` | `kg`、`g`、`m3`、`piece`（件）、`shipment`（票）、`container:<柜型>`，或比例费项专用的 `percent` |
| `pricing` | 计价方式，见下表 |
| `minimum` | 最低收费。按本费项算出的金额低于它时，按它收 |
| `rounding` | 计费量进位，例如 `{"step":"0.5","mode":"up"}`，表示不足 0.5 kg 按 0.5 kg 计 |
| `when` | 适用条件，例如 `[{"field":"category","op":"eq","value":"带电"}]`。所有条件同时满足才收；缺少判断所需的信息时，不出金额 |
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

①②③ 用同一种 `tiers` 表达。表格是纵向还是横向，只影响导入，不影响模型。

**档位边界必须由人确认**，`bounds` 只能取以下两个值之一：

- `lower_exclusive`：(下限, 上限]，例如「5–20 kg」包含 20、不包含 5；
- `lower_inclusive`：[下限, 上限)，例如「45 kg+」从 45 起算。

真实表格里「0.5–1 kg」「1.01–2 kg」这类写法有歧义，导入器不能自己猜，没有 `bounds` 的档位表校验不通过。

档位之间可以有空隙。计费量落在空隙里，或者超出最高档，都会返回 `MISSING_RATE`，不出金额。

### 运价卡上的其他字段

| 字段 | 说明 |
| --- | --- |
| `validity` | `from` 和 `until` 都可以不填，因为 P4-1 发现不能假定表上有有效期。没有写明时，试算照常进行，但会提示人工确认仍然有效；写了的，过期或未生效就不出金额 |
| `volumetric` | 体积重。快递、空运用 `divisor_cm3_per_kg`（如 6000）；按每立方米折算的用 `kg_per_m3`。计费重量取实重和体积重中较大的一个 |
| `limits` | `max_weight_kg`、`max_volume_m3`、`max_kg_per_m3`（密度），超过就不出金额 |
| `status` | 导入后为 `pending`，人工核对后改为 `confirmed`，并记录确认人和时间。未确认的卡不能试算 |
| `layout` | 可选，记录原表版式，便于核对 |

## 试算

输入一票货：目的国、货类、毛重、体积、件数、邮编、柜型和柜数、选择收取的可选费项、报价日期。

输出：

- `lines`：每个费项一行，包括金额、计算过程和原表位置；
- `totals`：**按币种分别合计，不做汇率换算**；
- `blocked` 和 `warnings`。

只要有一条 `blocked`，就不输出任何金额。原因代码如下：

| 代码 | 含义 |
| --- | --- |
| `UNCONFIRMED` | 运价卡没有经过人工确认 |
| `NOT_APPLICABLE` | 目的国或货类不适用 |
| `MISSING_INPUT` | 缺少计价需要的信息（体积、邮编、柜数等） |
| `MISSING_RATE` | 计费量不在任何档位内，或档位中没有对应分区的价格 |
| `OUT_OF_LIMIT` | 超过重量、体积、密度或首续重的适用上限 |
| `ZONE_NOT_FOUND` | 邮编不在分区表内 |
| `EXPIRED`、`NOT_YET_VALID` | 不在有效期内 |
| `CURRENCY_MIX` | 比例费项的基数涉及多个币种 |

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

## 已知不覆盖、待真实表头核对

以下情况按合成样本推断，要等 sukiyaki-Codex 用真实表头核对后再决定是否补充：

1. **分段累进计价**，即每段重量按各自单价分别计费。目前只支持整票按所在档计价，这也是巴西海运表的规则。
2. **首重续重在不同重量段用不同续重价。** 目前一个费项只能有一组首重和续重。
3. **海运按「计费吨」取体积和重量中较大的一个**（W/M）。目前以 m³ 计价的卡只按体积计费，另用密度上限拦截超重。
4. **条件之间只有「并且」。** 没有「或者」，也不能按港口或城市设条件。
5. **辅助页（27 张）和只有嵌入图片的页（2 张）不进模型。** 需要的话，作为 `note` 来源由人工录入。
6. **一张卡只对应一个目的国。** 多国同价的表在导入时拆成多张卡。

## 下一步

- **sukiyaki-Codex 核对（需所有者回「执行」）**：用真实表头逐类核对能否装进本模型。只回报「能」「不能」以及缺哪个字段，不发单价。
- **P4-3 Excel 导入器**：从原表生成本模型的运价簿，映射模板经人确认后保存；导入后所有卡都是 `pending`。
- **P4-5**：工作台改为使用本模型试算，替代 `demo-rates.json` 的规则格式和写死巴西表的计算。
