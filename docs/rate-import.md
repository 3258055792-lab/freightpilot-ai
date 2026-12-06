# Excel 报价导入（P4-3）

按[阶段 4 试点计划](phase4-pilot-plan-2026-12-06.md)的 P4-3，由 Claude（Opus 5.5）实现。导入器把公司的 Excel 报价表转成[标准运价模型](rate-model.md)的运价簿，供试算使用。

- 代码：[`prototype/import_rates.py`](../prototype/import_rates.py)
- 合成映射模板：[`data/sample/rate-model/import-template.json`](../data/sample/rate-model/import-template.json)
- 合成报价簿生成器：[`prototype/tests/synthetic_workbook.py`](../prototype/tests/synthetic_workbook.py)。数值全部虚构，但仿照了真实表格的麻烦之处：标题行、跨两行的表头、合并单元格、表下备注、页中重新起表、隐藏的工作表、存成文字的数字、空的档位格。
- 测试：[`prototype/tests/test_import_rates.py`](../prototype/tests/test_import_rates.py)

## 流程

1. **写映射模板（人）。** 每种表格版式写一份模板，说明读哪张工作表的哪些行列，并确认档位边界、币种、计费单位和运输方式。这些是业务判断，导入器不猜。
2. **导入（程序）。** 按模板读原表，生成运价簿。每个数字都记录原单元格，所有运价卡都是「待确认」。
3. **看导入报告（人）。** 报告列出生成了哪些卡、来自哪几行。读不出来的格子会逐个列出，有任何问题就不写出运价簿。
4. **逐卡确认（人）。** 对照原表核对后，用 `confirm` 把卡标为已确认，记录确认人和日期。只有已确认的卡能试算。

```sh
python prototype/import_rates.py import 报价.xlsx 模板.json -o 运价簿.json --report 导入报告.json
python prototype/import_rates.py confirm 运价簿.json --card EXP-德国 --card EXP-法国 --by 核对人
python prototype/rate_model.py 运价簿.json --card EXP-德国 --shipment '{"destination_country":"德国","category":"普货","weight_kg":"12","volume_m3":"0.06"}'
```

**真实数据：** 真实报价表、真实模板、生成的运价簿和导入报告都放在 Mac 上仓库之外的 `~/FreightPilot-private/`，不进仓库、不发群。模板里的工作表名和行号也算公司的报价结构，同样放在仓库外。

## 映射模板

```json
{
  "schema": "freightpilot.import-template/1",
  "id": "模板编号",
  "zone_maps":   [ 邮编分区表 ],
  "charge_sets": [ 费项表 ],
  "blocks":      [ 运价区块 ]
}
```

### 区块 blocks

一个区块是工作表里的一块表格。同一张工作表里中途重新起表时，就写成两个区块（合成样本里的 `EXP` 和 `EXP2`）。

| 字段 | 说明 |
| --- | --- |
| `id` | 区块编号，也是运价卡编号的前缀。卡编号 = 区块编号 + 关键列的值，例如 `EXP-德国` |
| `type` | 表格版式，见下表 |
| `sheet` | 工作表名。隐藏的工作表也能读 |
| `rows` | `{"first": 4, "last": 8}`；`last` 也可以写 `"blank"`，表示读到关键列第一个空格为止 |
| `columns` | 字段 → 列字母，例如 `{"country": "A", "range": "B", "price": "C"}` |
| `key` | 用来区分运价卡的字段，例如 `["country"]` 或 `["country", "category"]` |
| `fill_down` | 这些列为空时沿用上一行的值，用于合并单元格 |
| `bounds` | 档位边界，`lower_exclusive` 或 `lower_inclusive`，由人确认（见[运价模型](rate-model.md)） |
| `unit`、`currency` | 运费的计费单位和币种，由人确认 |
| `freight` | 运费的其他设置：`rounding`、`minimum`、`maximum`、`min_quantity` |
| `row_charges` | 每行都带的费用列，例如挂号费。同一张卡的各行必须相同，否则列为问题 |
| `card` | 写进每张卡的固定内容：运输方式、货类、有效期、体积重、引用的费项组，以及人工录入的条款（脚注、人工核定条款、税费） |

可以从列读取的文字字段：`country`（目的国）、`category`（货类）、`channel`（渠道）、`transit`（时效）、`city`（城市）。

| `type` | 对应版式 | 读法 |
| --- | --- | --- |
| `row_tiers` | ① 纵向重量段 | 每行一个档位；关键列相同的连续几行组成一张卡。档位写在一格里用 `range`（如「5-20」「5~20kg」「45kg+」「100以上」），分两格用 `from` 和 `to`；价格列用 `price`。`price_mode` 为 `rate`（单价，默认）或 `amount`（整档一口价） |
| `column_tiers` | ② 横向重量档、③ 体积档 | 每行一张卡，每列一个档位起点，档位一直延伸到下一列的起点。起点可以在 `thresholds` 里写明 `from`，或者从 `header_row` 表头格里取第一个数字（导入报告会列出取到的值，供人核对）。空格就是空档，试算时这一档不出金额。`columns.minimum` 可以读最低收费 |
| `first_additional` | ④ 首重续重 | 每行一张卡：`first`、`first_amount`、`step`、`step_amount`，可选 `up_to` |
| `zone_matrix` | ⑤ 分区矩阵 | 整块是一张卡：每行一个档位，`zones` 写明分区 → 列。`beyond_row` 和 `beyond_step` 读超出末档后的每步加价 |

### 邮编分区表 zone_maps

`{"id", "sheet", "rows", "columns": {"from", "to", "zone"}, "pad": 5}`。`pad` 用于把存成数字的邮编补齐位数，例如 0 → 00000。

### 费项表 charge_sets（⑥）

每行一个费项：`columns` 写明费目名称 `name`、单位 `unit`、金额 `amount`。`unit_map` 把表上的单位文字换成模型单位，例如 `{"%": "percent", "票": "shipment"}`；表上出现模板里没有的单位文字，会列为问题。比例费项按 `percent_of` 计算，默认按运费。

## 什么情况会列为问题

导入器只按模板读，不做推断。下列情况都会逐格列入报告，有任何一条就不写出运价簿：

- 价格格里混有文字，例如「52元」；
- 公式没有缓存值（文件由程序生成或没在 Excel 里保存过），请在 Excel 中打开并保存后再导入；
- 档位区间读不出来，例如「十到三十」；
- 应有数字的格子是空的；
- 同一张卡各行的挂号费等不一致；
- 关键列的同一个值隔行重复出现，分不清是不是同一张卡；
- 横向表头读不出档位起点，或起点不是从小到大；
- 邮编区间不完整或起止不对；
- 单位文字不在 `unit_map` 里。

模板本身写错（工作表名不存在、缺档位边界、`key` 用了没指定列的字段等）会直接报错，不开始导入。

导入成功后，程序再用运价模型校验一遍，校验不通过同样不写出。

## 不做的事

- **不自动生成模板。** 模板由人写、由人确认。以后可以让本地模型根据表头提出模板草稿，但仍要人确认后才能用。
- **不读脚注和备注里的规则。** 脚注、备注、税费和人工核定条款写在模板的 `card.charges` 里，`source.note` 注明出处。
- **不处理 PDF。** PDF 报价在 P4-4 处理。
- **不改原文件。** 原文件只读，运价簿里记录原文件名和 SHA-256。

## 下一步

- **sukiyaki-Codex 在 Mac 上试导入（需所有者回「执行」）：** 每类版式挑 1 张真实表写模板并导入，回报能不能导入、问题出在哪一类。不发单价、渠道名、客户名，也不发工作表名和模板内容。
- **P4-5：** 工作台接入运价簿：上传、看导入报告、逐卡确认，再用已确认的卡试算。
