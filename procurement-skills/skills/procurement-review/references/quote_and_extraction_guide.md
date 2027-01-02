# 原件透视、一步算账、报价标准化与精简入库样板

## 一、原件透视与一步算账（告别重复转换与假双读）

### 1. 前置透视（Word 顺带缓存 PDF 供上传复用）：`inspect_quote_doc.py`
读任何厂家报价单或技术协议前，先运行：
```bash
python3 procurement-skills/tools/lib/review/inspect_quote_doc.py "<原件路径>" --out-dir "<暂存目录>"
```
- **Excel（`.xlsx`/`.xlsm`）**：同时读公式层与缓存值层，拆出普通公式与 `ArrayFormula` 数组公式（防 `SUMIFS` 把子项暗加进主机导致双算）、隐藏行列与合并单元格。
- **PDF**：逐页统计有效字符数，`<55` 字页面标 `needs_vision: true`（扫描件），加 `--render-pages 1-5` 导图后看图核对。
- **Word（`.doc`/`.docx`）**：传入 `--out-dir` 会保留转换后的分页 PDF（输出 `converted_pdf` 与总页数），**后续上传直接运行**：
  ```bash
  python3 procurement-skills/tools/lib/miaoda/mcp_call.py --env online upload-word \
    --project <projectId> --supplier <supplierId> --file "<Word原件>" --reuse-pdf "<converted_pdf>"
  ```
  跳过第二次调 LibreOffice 渲染，节省一半时间。

### 2. 一步原表算术核验与导出：`double_entry.py direct`
服务端校验器已强验原表行序、分段、零值与总价守恒。因此**单文件报价**不再做同窗口假双读，直接一步核验并生成 `OriginalRegister`：
```bash
python3 procurement-skills/tools/lib/review/double_entry.py direct \
  "<原件路径>" "<capture.json>" --document-id <documentId> --out "<original.json>"
```
- `capture.json` 若省略 `sha256` 会自动计算；每行标清 `mathRole`：`add`（真实计价行）、`included`（已被主机涵盖的参考价，填 `hostOrder` 绝不重复加总）、`subtotal`（工段小计/汇总行，不计入总价）、`unpriced`（纯说明/空金额行，不计入总价）；**特别核对 `unit`（`元` 还是 `万元`）与原件表头一致，严防明细与封面同时少 4 个零而通过算术自洽检查**。
- **必须双核的例外**：当厂家同时提交了独立 **Excel + PDF** 两份报价表、**报价表为纯扫描图片/手写涂改件**或无封面总价的复杂报价单时，必须使用 `first` / `second` 模式留痕交叉核对。原件自身算错账则标 `sourceMathAnomaly: true` 留证并暂停采用。

---

## 二、四方交叉互证与报价行标准化映射

把 **我方标准化清单（`scope_get`）× 设计院原表 × 厂家报价单 × 厂家技术协议** 放在一起交叉比对：**同一厂家的报价单与技术协议凡在核心型号、数量、功率、电压、材质、供货范围上打架，一律建待办**。

| 厂家原报情形 | 原表 `mathRole` | 入库绑定 `binding` | 关键注意事项 |
|---|---|---|---|
| 一对一命中发函设备 | `add` | `matched`（含原编号）或 `reviewed`（改写编号，附依据与 `pins`） | 禁绑非计价 `group` 标题行 |
| 主机已包含子项（或 `SUMIFS` 暗加子项） | 主行 `add`；子项 `included`（指 `hostOrder`） | 主行 `matched`；子项 `matched` + `includedInLineNo` | 算清齐套且 0 重复加价 |
| 同单价多工位合报且台数与发函精确一致 | `add` | 先跑 `quote_allocation.py` 拆行，再逐行 `allocated` | 总台数与总金额 100% 守恒 |
| 不可拆整套打包一口价 | `add` | `group`（`pricing="bundle_total"`，`groupCodes` ≥ 2 项） | 写清 `keepGroupedReason` |
| 运费/安装指导/调试等纯费用 | `add` | 随主机 `child_fee`（`additional`/`optional`）；跨多机 `group` + `separate_fee` | 不计入设备已报价覆盖数 |
| 厂家自行拆出且已含在父行价内的说明项 | `included` / `unpriced` | `child_fee`（`costMode="included"`） | 仅作展示，不重复计价 |
| 清单外另报（旧版取消项或增列项） | `add` | `outside`（历史取消标 `historical=true`） | 原单入库并强制挂待澄清 |
| 填 0 无数量单价或纯技术参考项 | `unpriced` | `zero` 或 `reference` | 严禁把 0 推定为“赠送” |

---

## 三、ERP「两张表」精简提取原则（禁止重复抄书）

1. **表头 6 项商务底牌只写 `header`（严禁在 `fields[]` 重复抄写）**：
   - `quoteDate`（落款日期，不建报价有效期行）、`taxMode`、`taxRate`（税率/发票）、`deliveryTerms`（交货期与起算，不塞运费）；
   - `commercialTerms`：`freight`（运费与交货地）、`paymentTerms`（付款方式与质保金）、`warranty`（质保期与起算）、`installation`（安装指导费边界）、`remarks`（其他特殊条件，不复述上面已填项）。
   - 写明了的条件一律如实入表对比，**零待办**（各商务栏的专业读取要点详见 `knowledge/commercial_and_aftersales.md`）。
2. **单机 `fields[]` 固定按 4 格底牌精简提取（严禁百行凑数）**：
   - 对照我方 `scope_get` 主锚与 `existingFieldLabels`，每类核心设备只提 4 格可横向对齐的纯事实（10–35 字中文）：
     1. **核心规格与保证（`params`）**：型号×数量 + 产能/细度/水分/底流保证值（标明干湿基与工时；重型主机含自重与有效容积防减薄）；
     2. **关键材质与电机（`params`）**：过流/耐磨/耐腐关键材质牌号 + 电机功率/电压/湿区防护/能效等级；
     3. **外购件品牌档次（`aux`）**：电机、轴承、减速机、变频/软启/PLC、液压泵阀等所报品牌（单牌或并列多品牌原样照录）；
     4. **供货与接口分界（`supply`）**：一句话钉死交接边界——电控到哪、辅机（油站/气源/泵阀）到哪、钢槽拼焊与安装到哪。
   - **明确不含项「缺项拉平」**：厂家明示不含某必需配套时，先如实记入“供货与接口分界”；仅需原厂补报选配价以便比价拉平时建 1 条黄灯询价（买方统采或土建自建的零待办）。
   - **每行实报设备必挂真实页码摘录（禁漏行留白、禁拿我方清单替厂家填空）**：除纯运费/安装费/零值参考行免提技术摘录外，每一行实际报价设备都必须挂接带准确页码的核心底牌摘录（同型号拆行可复用同一套经核实的 2～4 条精简事实与页码，确保比价表每行设备参数完整可比）；厂家原件未写明的参数绝不照抄我方清单或估算脑补。
3. **换版（v2+）事实继承**：先读上版表头与关键字段；原件事实未变直接沿用原表述防假变更；有实质变化按新版原件改写并绑定新页码；新版未再写明的内容不沿抄、不编造。

---

## 四、最短强类型 `quote` JSON 样板（直调服务端零写库预演）

组装完 `args.json` 后直接调用服务端预演（无需中间转换文件，报错会精准指出文件名、`issueKey`、`fieldId` 与页码）：

```bash
python3 procurement-skills/tools/lib/miaoda/mcp_call.py --env online call-json \
  --tool quote_publish_verified --args-file "<args.json>"
```

```json
{
  "projectId": "<projectUuid>",
  "proposalId": "<proposalUuid>",
  "mode": "preview",
  "quote": {
    "primaryCorrespondenceId": "<inboundCorrUuid>",
    "header": {
      "quoteDate": "2026-12-30", "taxMode": "tax_included", "taxRate": "0.13",
      "currency": "CNY", "minorUnit": 2, "coverTotalMinor": "100000000",
      "deliveryTerms": "合同生效后60天运抵现场",
      "commercialTerms": {
        "freight": "含运抵现场运费及包装", "paymentTerms": "预付30%，发货前付65%，质保金5%",
        "warranty": "验收合格起12个月或到货18个月先到为准", "installation": "含免费现场指导安装调试"
      }
    },
    "documents": [
      { "documentId": "<quoteDocUuid>", "kind": "quote", "purposes": ["quote"], "pages": 2 },
      { "documentId": "<techDocUuid>", "kind": "technical", "purposes": ["tech_agreement"], "pages": 5 }
    ],
    "original": "<由 double_entry.py direct 生成的 JSON 对象>",
    "lines": [
      {
        "lineNo": 1, "fromOrder": 1, "supplierItemName": "球磨机", "supplierSpecText": "MQY3245",
        "quantityRaw": "1台", "quantityNum": "1", "unit": "台",
        "binding": { "kind": "matched", "itemCode": "QY-MKFJ-QMJ-M2" }
      }
    ],
    "fields": [
      { "id": "f_m2_cfg", "lineNo": 1, "group": "params", "label": "电机与防护", "value": "800kW/10kV，IP23", "pins": [{ "documentId": "<techDocUuid>", "page": 3 }] }
    ],
    "issues": [
      {
        "issueKey": "m2_ip23_mismatch", "kind": "deviation", "scopeKind": "supplier",
        "title": "M2 主电机防护仅 IP23，不满足湿区要求",
        "requirement": "湿区高压电机防护 ≥IP54",
        "response": "技术协议第3页标 IP23",
        "impact": "防尘防溅不足易损电机",
        "question": "M2（800kW/10kV）主电机防护仅标 IP23，请确认升级至 IP54/IP55 的型号及价差。",
        "blocking": true, "group": "params", "lineNos": [1], "itemCodes": ["QY-MKFJ-QMJ-M2"],
        "pins": [{ "documentId": "<techDocUuid>", "page": 3 }]
      }
    ]
  }
}
```
> 注：`documents[].pages` 必填实测总页数（取自 `inspect_quote_doc.py`）防页码越界标错；每条待办的 `response`（厂家原件哪页实际写了啥或哪栏留空，服务端已拦“请贵司/请确认”等对外问句）与 `requirement`（应该是什么样/正确基准）均**必填**，让查看人一眼看懂哪里有问题、正确应怎样；`impact`（影响说明）按需选填、绝不凑套话。
