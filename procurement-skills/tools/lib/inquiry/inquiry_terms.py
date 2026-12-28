#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
选厂设备采购正式函件共享条款与纯中性灰度 M 样式排版底座（唯一真源）。

由《首次设备采购询价函》（generate_package.py）、《设备采购询价变更及重新报价函》
（generate_change_requote_letter.py）与《单一供应商设备增补简报》（generate_sourcing_brief.py）
共同调用，确保两套对外函件的第 2 页「3 报价书与技术协议编制要求」、禁词红线、
纯中性灰度表格排版及附表 PDF 页码识别 100% 同源一致。
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Iterable, Sequence

import fitz
from docx.enum.table import WD_ALIGN_VERTICAL
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import nsdecls, qn
from docx.shared import Cm, RGBColor

from ..style.m_style import (
    M_BLACK,
    M_BODY,
    M_NOTE,
    m_add_body,
    m_add_h1,
    m_add_h2,
    m_add_note,
    m_add_signature,
    m_set_para,
    m_set_run,
)

# 对外正式函件（首次询价函 / 变更重报函）红线禁词
FORBIDDEN_EXTERNAL_PHRASES: tuple[str, ...] = (
    "无需单独报价",
    "矿用产品安全标志",
    "煤安标志",
    "防重复收费",
    "清单 V2",
    "清单V2",
    "D1212",
    "妙搭",
    "MCP",
    "Skill",
    "商务联系人",
    "已收悉",
    "取消核减",
    "土建提资",
    "定标核签",
    "报价有效期",
)

# 单一供应商找厂简报红线禁词（杜绝内部系统词、保密底价与轻浮口号）
FORBIDDEN_SOURCING_BRIEF_PHRASES: tuple[str, ...] = (
    "妙搭",
    "MCP",
    "Skill",
    "主会话",
    "侧边",
    "开发库",
    "重中之重",
    "核心大头",
    "浮选心脏",
    "山区大件",
    "皮包公司",
    "壳公司",
    "找厂说明",
)

M_DEL_GRAY = RGBColor(0x8A, 0x8A, 0x8A)

_CODE_RE = re.compile(r"(?<![A-Za-z0-9.-])([A-Z]{2,5}-[A-Z0-9]+-(?:PT|[A-Z0-9]+)-[A-Z0-9]+(?:\.[0-9]+)?)(?![A-Za-z0-9.-])")


def clean_contact_value(contact: str) -> str:
    """清理历史遗留的“商务联系人：”等前缀，统一保留干净的姓名与电话。"""
    s = re.sub(r"^(?:商务联系人|采购负责人|联系人)\s*[：:]\s*", "", (contact or "").strip())
    return re.sub(r"\s+", " ", s).strip()


def clean_list_doc_title(title: str) -> str:
    """剥离对外清单名称中可能误带的内部版本号后缀（如「（清单 V2）」）。"""
    s = re.sub(r"[（(]\s*清单\s*V\d+\s*[）)]", "", (title or "").strip(), flags=re.IGNORECASE)
    return s.strip()


def apply_letter_margins(doc, top: float = 1.40, bottom: float = 1.35, lr: float = 1.65) -> None:
    """统一两页正式函件版心（A4 宽 21.0 cm - 1.65*2 = 17.7 cm）。"""
    sec = doc.sections[0]
    sec.top_margin = Cm(top)
    sec.bottom_margin = Cm(bottom)
    sec.left_margin = Cm(lr)
    sec.right_margin = Cm(lr)
    sec.footer_distance = Cm(0.85)


def set_table_repeat_header_and_cant_split(tbl) -> None:
    """表头跨页自动重复 + 数据行禁止跨页腰斩。"""
    if not tbl.rows:
        return
    tr_pr0 = tbl.rows[0]._tr.get_or_add_trPr()
    if tr_pr0.find(qn("w:tblHeader")) is None:
        tr_pr0.append(OxmlElement("w:tblHeader"))
    for row in tbl.rows:
        tr_pr = row._tr.get_or_add_trPr()
        if tr_pr.find(qn("w:cantSplit")) is None:
            tr_pr.append(OxmlElement("w:cantSplit"))


def set_cell_shd_replace(cell, hex_color: str) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    for old in tc_pr.findall(qn("w:shd")):
        tc_pr.remove(old)
    tc_pr.append(parse_xml(f'<w:shd {nsdecls("w")} w:fill="{hex_color}" w:val="clear"/>'))


def set_cell_borders_custom(
    cell,
    top: tuple[str, str] | None = None,
    bottom: tuple[str, str] | None = None,
    left: tuple[str, str] | None = None,
    right: tuple[str, str] | None = None,
) -> None:
    """精细设置单元格四边边框；每边为 (hex_color, sz_str) 或 None。"""
    tc_pr = cell._tc.get_or_add_tcPr()
    for old in tc_pr.findall(qn("w:tcBorders")):
        tc_pr.remove(old)
    parts = []
    for side, spec in (("top", top), ("bottom", bottom), ("left", left), ("right", right)):
        if spec:
            col, sz = spec
            parts.append(f'<w:{side} w:val="single" w:sz="{sz}" w:space="0" w:color="{col}"/>')
        else:
            parts.append(f'<w:{side} w:val="nil"/>')
    tc_pr.append(parse_xml(f'<w:tcBorders {nsdecls("w")}>{"".join(parts)}</w:tcBorders>'))


def rewrite_cell_runs(
    cell,
    segments: Sequence[Sequence[tuple]],
    align=WD_ALIGN_PARAGRAPH.LEFT,
    line_mult: float = 1.16,
) -> None:
    """用 m_set_run 精确渲染单格多行/局部加粗/删除线文字，保证 100% 苹方字体零回退。

    segments: 行列表；每行是 (text, size_pt, bold, color[, strike]) 元组列表。
    """
    while len(cell.paragraphs) > 1:
        p_el = cell.paragraphs[-1]._p
        p_el.getparent().remove(p_el)
    cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
    for idx, line_runs in enumerate(segments):
        p = cell.paragraphs[0] if idx == 0 else cell.add_paragraph()
        if idx == 0:
            p.clear()
        m_set_para(
            p,
            before_pt=0,
            after_pt=0 if idx == len(segments) - 1 else 1.5,
            line_mult=line_mult,
            align=align,
        )
        for item in line_runs:
            txt, sz, is_bold, col = item[0], item[1], item[2], item[3]
            is_strike = bool(item[4]) if len(item) > 4 else False
            r = p.add_run(txt)
            m_set_run(r, sz, bold=is_bold, color=col)
            if is_strike:
                r.font.strike = True


def add_callout_box(
    doc,
    lead_label: str,
    text: str,
    bold_substr: str | None = None,
    width_cm: float = 17.7,
):
    """添加极简无粗线浅灰提示条（纯中性灰度 #F7F7F7，无外框粗线）。"""
    tbl = doc.add_table(rows=1, cols=1)
    tbl.autofit = False
    tbl_pr = tbl._tbl.tblPr
    for old in tbl_pr.findall(qn("w:tblW")):
        tbl_pr.remove(old)
    tbl_pr.append(parse_xml(f'<w:tblW {nsdecls("w")} w:w="{int(width_cm * 567)}" w:type="dxa"/>'))
    tbl_pr.append(
        parse_xml(
            f'<w:tblBorders {nsdecls("w")}>'
            '<w:top w:val="nil"/><w:bottom w:val="nil"/><w:left w:val="nil"/><w:right w:val="nil"/>'
            '<w:insideH w:val="nil"/><w:insideV w:val="nil"/>'
            "</w:tblBorders>"
        )
    )
    tr_pr = tbl.rows[0]._tr.get_or_add_trPr()
    if tr_pr.find(qn("w:cantSplit")) is None:
        tr_pr.append(OxmlElement("w:cantSplit"))
    cell = tbl.rows[0].cells[0]
    cell.width = Cm(width_cm)
    set_cell_shd_replace(cell, "F7F7F7")
    set_cell_borders_custom(cell)
    tc_pr = cell._tc.get_or_add_tcPr()
    tc_mar = OxmlElement("w:tcMar")
    for side, val in (("top", 75), ("bottom", 75), ("left", 110), ("right", 110)):
        el = OxmlElement(f"w:{side}")
        el.set(qn("w:w"), str(val))
        el.set(qn("w:type"), "dxa")
        tc_mar.append(el)
    tc_pr.append(tc_mar)

    p = cell.paragraphs[0]
    p.clear()
    m_set_para(p, before_pt=0, after_pt=0, line_mult=1.22)
    m_set_run(p.add_run(lead_label), 9.2, bold=True, color=M_BLACK)
    if bold_substr and bold_substr in text:
        before, after = text.split(bold_substr, 1)
        if before:
            m_set_run(p.add_run(before), 9.2, bold=False, color=M_BODY)
        m_set_run(p.add_run(bold_substr), 9.2, bold=True, color=M_BLACK)
        if after:
            m_set_run(p.add_run(after), 9.2, bold=False, color=M_BODY)
    else:
        m_set_run(p.add_run(text), 9.2, bold=False, color=M_BODY)
    return tbl


def add_unified_requirements_section(
    doc,
    *,
    sec_no: int = 3,
    attachment_text: str,
    purchaser: str,
    date_str: str,
    page_break_before: bool = True,
) -> None:
    """两套函件（首次询价函 / 变更重报函）100% 共享的标准「报价书与技术协议编制要求」（3+6 条）。"""
    if page_break_before:
        doc.add_page_break()

    m_add_h1(doc, str(sec_no), "报价书与技术协议编制要求", before_pt=0.5 if page_break_before else 6.0)

    # X.1 报价书要求（纯商务 3 条：分项与机组防双算、含价范围与大件安装边界、交期付款与服务费）
    m_add_h2(doc, f"{sec_no}.1", "报价书要求", before_pt=2.5)
    m_add_body(
        doc,
        "可用贵司模板，按甲方采购编号列明型号、数量、含税单价、合价及总价，注明报价日期并加盖公章；不跨编号打包一口价。"
        "清单中“机组”标题行不计价，主项、共用配套及专属子项分别列报，共用配套按清单注明范围计价一次，"
        "已含入主机的配套须注明所含编号；清单外增项另表列示。",
        lead_label="1. 分项与机组报价：",
        after_pt=2.0,
        line_mult=1.18,
        size_pt=9.1,
    )
    m_add_body(
        doc,
        "写明单价已含与不含项（主机、电机、启动/变频/励磁电控、液压润滑站、平台钢构、底座地脚、防护罩、首次装机易损件、随机备件及专用工具等）；"
        "大型分体设备（如球磨机、大型压滤机、钢槽浓缩机等）须写明槽体/架体供货、现场拼焊探伤、吊装及安装施工费用归属；"
        "正常运行必需且未注明不含的均视为已含。",
        lead_label="2. 含价范围与大件边界：",
        after_pt=2.0,
        line_mult=1.18,
        size_pt=9.1,
    )
    m_add_body(
        doc,
        "写明运抵现场交货期及起算条件（涉及图纸确认的须列明供方出图及确认期限）；"
        "写明付款节点、验收款、质保金比例（建议 5%～10%）及返还条件，不接受发货前付清全款；"
        "列明现场指导安装调试的免费人天、往返差旅食宿承担方与超期收费标准。",
        lead_label="3. 交期、付款与现场服务费用：",
        after_pt=4.0,
        line_mult=1.18,
        size_pt=9.1,
    )

    # X.2 技术协议要求（按真实厂家技术协议 6 章自然归位）
    m_add_h2(doc, f"{sec_no}.2", "技术协议要求", before_pt=2.5)
    m_add_body(
        doc,
        "可用贵司模板（同型设备可合并编写并标明编号），须与报价书的采购编号、型号、数量、功率、材质及供货范围保持一致；"
        "产品样本、选型方案或配置表不能代替技术协议，请写明以下 6 项内容（勿用“详见样本”“按厂家标准”代替具体参数）：",
        after_pt=2.0,
        line_mult=1.18,
        size_pt=9.1,
        bold_substr="产品样本、选型方案或配置表不能代替技术协议",
    )
    tech_bullets = [
        (
            "1. 技术参数与性能保证：",
            "清单初选型号仅供参考，请按给定矿石性质与工况核定选型并采用现行有效标准；"
            "按编号列明主要参数、外形尺寸、整机重量，以及约定工况下的处理能力与核心工艺指标（粒度、水分、浓度等）保证值。",
        ),
        (
            "2. 材质、电气与外购件品牌：",
            "写明过流及耐磨防腐部位的具体材质牌号、厚度及防腐做法；主、辅电机分别列明型号、台数、单台及总功率、电压（380 V / 10 kV）、"
            "防护等级（干区 ≥IP54，湿区 ≥IP55）及能效等级（符合现行适用强制国标）；"
            "电机、轴承、减速机、液压气动元件、PLC、变频器及主要低压电器须明确所报品牌（确认后变更须经甲方书面同意）。",
        ),
        (
            "3. 供货范围、备件与接口分界：",
            "列明单机完整供货清单、不含项及与土建基础、平台钢构、配电进线、自控信号、工艺管口的分界；"
            "按“1 项”计量的须写明实际配置套数与功率；随机备件与专用工具单独列清单（首次装机易损件属主机本体，不计入免费随机备件）。",
        ),
        (
            "4. 技术资料与图纸交付：",
            "列明随货技术资料（合格证、材质报告、使用维护手册等），并承诺合同生效后提供总装图、基础条件图（动设备含动静荷载）"
            "及水电管口条件的具体期限（原则上 7～10 日内）。",
        ),
        (
            "5. 检验验收与质保服务：",
            "写明出厂检验、到货开箱检查、现场连续带料考核验收办法及不达标整改责任（到货签收不代替性能验收，不接受闲置超期自动视为合格）；"
            "整机质保期自带料考核合格起不少于 12 个月（其他起算或封顶限制须单列），明列易损件及质保除外范围；"
            "写明安装调试指导、操作培训及故障响应与到场时限。",
        ),
        (
            "6. 技术偏差表：",
            "凡与清单保证性能、材质、配置或供货范围存在实质差异的，须专设《技术偏差表》集中列明；无实质差异注明“无偏差”。",
        ),
    ]
    for idx_b, (lead, txt) in enumerate(tech_bullets):
        m_add_body(
            doc,
            txt,
            lead_label=lead,
            after_pt=3.5 if idx_b == len(tech_bullets) - 1 else 2.0,
            line_mult=1.17,
            size_pt=9.05,
        )

    m_add_note(doc, attachment_text, after_pt=3.5)
    m_add_signature(doc, purchaser, date_str, before_pt=2.5)


def extract_list_code_page_map(list_pdf_path: str | Path) -> tuple[int, dict[str, int]]:
    """扫描标准设备清单 PDF，精确提取每个设备/机组编号所在的 1-based 附表页码。

    采用边界正则匹配，避免主编号前缀误命中子编号。
    """
    pdf_path = Path(list_pdf_path)
    if not pdf_path.is_file():
        raise FileNotFoundError(f"找不到附后标准设备清单 PDF：{pdf_path}")

    code_to_page: dict[str, int] = {}
    with fitz.open(str(pdf_path)) as doc:
        total_pages = len(doc)
        for idx in range(total_pages):
            page_no = idx + 1
            text = doc[idx].get_text("text")
            for match in _CODE_RE.finditer(text):
                code = match.group(1).strip()
                if code not in code_to_page:
                    code_to_page[code] = page_no
    return total_pages, code_to_page


def resolve_codes_page_ref(
    codes: Sequence[str],
    code_to_page: dict[str, int],
) -> tuple[list[int], str]:
    """核验全部有效编号均存在于附后清单 PDF，并返回排序页码与「→ 附件第 X 页」指引文本。"""
    clean_codes = [c.strip() for c in codes if c and c.strip()]
    if not clean_codes:
        raise ValueError("调整或新增行必须提供至少一个目标采购编号（target_codes）")
    missing = [c for c in clean_codes if c not in code_to_page]
    if missing:
        raise ValueError(f"附后标准清单 PDF 中未找到编号：{missing}")
    pages = sorted({code_to_page[c] for c in clean_codes})
    if len(pages) == 1:
        return pages, f"→ 附件第 {pages[0]} 页"
    if pages[-1] - pages[0] + 1 == len(pages):
        return pages, f"→ 附件第 {pages[0]}～{pages[-1]} 页"
    joined = "、".join(str(p) for p in pages)
    return pages, f"→ 附件第 {joined} 页"


def check_pdf_forbidden_phrases(
    pdf_path: str | Path,
    pages_range: Iterable[int],
    forbidden_phrases: Sequence[str],
    label: str,
) -> None:
    """检查 PDF 指定页码范围中不含红线禁词。"""
    with fitz.open(str(pdf_path)) as doc:
        full_text = "\n".join(doc[i].get_text("text") for i in pages_range if 0 <= i < len(doc))
    hits = [w for w in forbidden_phrases if w in full_text]
    if hits:
        raise AssertionError(f"[{label}] 检测到禁止出现的字样：{hits}")
