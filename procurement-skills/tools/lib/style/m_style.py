#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
纯灰度 M 样式通用文档渲染与校验助手库
支持：
- Word (.docx) 极简排版（无框表头细线表格、长报告封面 / 短函直起、基于 lxml 的零宋体回退补丁）
- LibreOffice 独立临时配置目录安全 PDF 转换与 PyMuPDF 合并
- 自动化字体、零宋体与字符一致性验收
"""

import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from collections import Counter

import fitz
from docx import Document
from docx.enum.table import WD_ALIGN_VERTICAL, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import nsdecls, qn
from docx.shared import Cm, Pt, RGBColor
from lxml import etree

# 色彩令牌（M 样式 V2.0：与并排比价单 100% 同源的 4 级雕塑中性灰度体系，零蓝偏）
M_BLACK_HEX = "1A1A1A"
M_H2_HEX = "2C2C2C"
M_BODY_HEX = "2D2D2D"
M_ZONE_HEX = "595959"     # L1 顶锚：高级丝绒中深灰（与比价单完全一致）
M_SLATE_HEX = "4A4A4A"    # 标尺横线与深灰强调
M_SUBTITLE_HEX = "666666"
M_NOTE_HEX = "737373"
M_META_HEX = "999999"
M_COLOPHON_HEX = "BBBBBB"
M_TH_BG_HEX = "F2F2F2"    # L2 列头浅灰
M_ZEBRA_HEX = "F8F8F8"    # L4 雾白详情卡
M_SUM_BG_HEX = "EFEFEF"   # 收尾/汇总沉稳浅灰
M_LINE_ITEM = "D4D4D4"    # 项间分隔细线
M_LINE_LIGHT = "E2E2E2"

M_BLACK = RGBColor(0x1A, 0x1A, 0x1A)
M_H2 = RGBColor(0x2C, 0x2C, 0x2C)
M_BODY = RGBColor(0x2D, 0x2D, 0x2D)
M_SLATE = RGBColor(0x4A, 0x4A, 0x4A)
M_ZONE = RGBColor(0x59, 0x59, 0x59)
M_SUBTITLE = RGBColor(0x66, 0x66, 0x66)
M_NOTE = RGBColor(0x73, 0x73, 0x73)
M_META = RGBColor(0x99, 0x99, 0x99)
M_COLOPHON = RGBColor(0xBB, 0xBB, 0xBB)
M_WHITE = RGBColor(0xFF, 0xFF, 0xFF)

# macOS 三端零偏移字体：
# - Word (.docx) 与 LibreOffice Writer 使用本地化名「苹方-简」+「Helvetica Neue」
# - Excel (.xlsx) 统一使用「PingFang SC」（macOS Microsoft Excel 与 LibreOffice Calc 双端均原生命中 PingFangSC-Regular/Semibold）
CN_FONT = "苹方-简"
EXCEL_FONT = "PingFang SC"
EN_FONT = "Helvetica Neue"

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"

BAD_PDF_FONT_PATTERNS = (
    "Liberation",
    "HanziPen",
    "SimSun",
    "NSimSun",
    "Songti",
    "STSong",
    "KaiTi",
    "STKaiti",
    "FangSong",
    "STFangsong",
    "Times",
    "Carlito",
    "Calibri",
    "Droid",
    "MS-Mincho",
    "ArialUnicode",
)


def m_set_run(run, size_pt, bold=False, color=M_BODY):
    run.font.name = EN_FONT
    run.font.size = Pt(size_pt)
    run.bold = bold
    run.font.color.rgb = color
    rPr = run._r.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.insert(0, rFonts)
    for attr in ("asciiTheme", "hAnsiTheme", "eastAsiaTheme", "cstheme"):
        if qn(f"w:{attr}") in rFonts.attrib:
            del rFonts.attrib[qn(f"w:{attr}")]
    rFonts.set(qn("w:ascii"), EN_FONT)
    rFonts.set(qn("w:hAnsi"), EN_FONT)
    rFonts.set(qn("w:eastAsia"), CN_FONT)
    rFonts.set(qn("w:cs"), CN_FONT)


def m_set_para(p, before_pt=0, after_pt=3, line_mult=1.28, keep_next=False, align=None):
    pf = p.paragraph_format
    pf.space_before = Pt(before_pt)
    pf.space_after = Pt(after_pt)
    pf.line_spacing = line_mult
    pf.keep_with_next = keep_next
    if align is not None:
        p.alignment = align


def add_page_field(run, field_name):
    f1 = parse_xml(r'<w:fldChar %s w:fldCharType="begin"/>' % nsdecls("w"))
    it = parse_xml(r'<w:instrText %s xml:space="preserve"> %s </w:instrText>' % (nsdecls("w"), field_name))
    f2 = parse_xml(r'<w:fldChar %s w:fldCharType="separate"/>' % nsdecls("w"))
    f3 = parse_xml(r'<w:fldChar %s w:fldCharType="end"/>' % nsdecls("w"))
    run._r.extend([f1, it, f2, f3])


def _clean_rfonts_xml(xml_bytes):
    """使用 lxml 安全清理任意 Word XML 中的主题字体回退与宋体引用，绝不产生重复属性。"""
    root = etree.fromstring(xml_bytes)
    theme_attrs = (
        f"{{{W_NS}}}asciiTheme",
        f"{{{W_NS}}}hAnsiTheme",
        f"{{{W_NS}}}eastAsiaTheme",
        f"{{{W_NS}}}cstheme",
    )
    bad_cn = {"宋体", "SimSun", "NSimSun", "等线", "DengXian", "DengXian Light"}
    bad_en = {"Calibri", "Cambria", "Calibri Light", "Times New Roman"}

    for rf in root.iter(f"{{{W_NS}}}rFonts"):
        had_theme = False
        for attr in theme_attrs:
            if attr in rf.attrib:
                del rf.attrib[attr]
                had_theme = True
        for attr in (f"{{{W_NS}}}ascii", f"{{{W_NS}}}hAnsi"):
            val = rf.attrib.get(attr)
            if had_theme or val in bad_en or val in bad_cn:
                rf.attrib[attr] = EN_FONT
        for attr in (f"{{{W_NS}}}eastAsia", f"{{{W_NS}}}cs"):
            val = rf.attrib.get(attr)
            if had_theme or val in bad_cn or val in bad_en:
                rf.attrib[attr] = CN_FONT
        if had_theme:
            for attr, val in (
                (f"{{{W_NS}}}ascii", EN_FONT),
                (f"{{{W_NS}}}hAnsi", EN_FONT),
                (f"{{{W_NS}}}eastAsia", CN_FONT),
                (f"{{{W_NS}}}cs", CN_FONT),
            ):
                if attr not in rf.attrib:
                    rf.attrib[attr] = val

    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)


def _clean_theme_xml(xml_bytes):
    """使用 lxml 替换 theme1.xml 中默认中英文字体（彻底清除宋体/等线/Calibri/Cambria）。"""
    root = etree.fromstring(xml_bytes)
    for el in root.iter(f"{{{A_NS}}}font"):
        if el.attrib.get("script") == "Hans":
            el.attrib["typeface"] = CN_FONT
    for tag in ("latin", "ea", "cs"):
        for el in root.iter(f"{{{A_NS}}}{tag}"):
            tf = el.attrib.get("typeface", "")
            if tf in ("Calibri", "Cambria", "Calibri Light", "Times New Roman"):
                el.attrib["typeface"] = EN_FONT
            elif tf in ("宋体", "SimSun", "等线", "DengXian"):
                el.attrib["typeface"] = CN_FONT
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)


def patch_docx_no_simsun(docx_path):
    """安全清除 .docx 内 styles.xml、document.xml、header/footer、theme1.xml 中的默认宋体与主题回退。"""
    tmp_path = docx_path + ".patched"
    with zipfile.ZipFile(docx_path, "r") as zin, zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename in ("word/styles.xml", "word/document.xml") or (
                item.filename.startswith("word/footer") and item.filename.endswith(".xml")
            ) or (
                item.filename.startswith("word/header") and item.filename.endswith(".xml")
            ):
                data = _clean_rfonts_xml(data)
            elif item.filename == "word/theme/theme1.xml":
                data = _clean_theme_xml(data)
            zout.writestr(item, data)
    shutil.move(tmp_path, docx_path)


def m_new_doc(has_cover=False):
    doc = Document()
    sec = doc.sections[0]
    sec.page_width = Cm(21.0)
    sec.page_height = Cm(29.7)
    sec.top_margin = Cm(1.85)
    sec.bottom_margin = Cm(1.75)
    sec.left_margin = Cm(2.45)
    sec.right_margin = Cm(2.45)
    sec.header_distance = Cm(1.2)
    sec.footer_distance = Cm(1.0)
    sec.different_first_page_header_footer = has_cover

    normal = doc.styles["Normal"]
    normal.font.name = EN_FONT
    normal.font.size = Pt(10.5)
    normal.font.color.rgb = M_BODY
    rPr = normal.element.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.insert(0, rFonts)
    rFonts.set(qn("w:ascii"), EN_FONT)
    rFonts.set(qn("w:hAnsi"), EN_FONT)
    rFonts.set(qn("w:eastAsia"), CN_FONT)
    rFonts.set(qn("w:cs"), CN_FONT)

    fp = sec.footer.paragraphs[0]
    m_set_para(fp, before_pt=0, after_pt=0, line_mult=1.0, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(fp.add_run("-  "), 8.5, color=M_COLOPHON)
    r_pg = fp.add_run()
    m_set_run(r_pg, 8.5, color=M_META)
    add_page_field(r_pg, "PAGE")
    m_set_run(fp.add_run(" / "), 8.5, color=M_COLOPHON)
    r_np = fp.add_run()
    m_set_run(r_np, 8.5, color=M_META)
    add_page_field(r_np, "NUMPAGES")
    m_set_run(fp.add_run("  -"), 8.5, color=M_COLOPHON)

    return doc


def m_add_cover(doc, main_title, sub_title, meta_line):
    """适用于 5 页以上正式报告的极简封面页。"""
    for _ in range(6):
        m_set_para(doc.add_paragraph(), before_pt=0, after_pt=12, line_mult=1.15)
    p1 = doc.add_paragraph()
    m_set_para(p1, before_pt=0, after_pt=8, line_mult=1.15, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(p1.add_run(main_title), 22.0, bold=True, color=M_BLACK)
    p2 = doc.add_paragraph()
    m_set_para(p2, before_pt=0, after_pt=18, line_mult=1.15, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(p2.add_run(sub_title), 16.0, bold=False, color=M_SUBTITLE)
    p3 = doc.add_paragraph()
    m_set_para(p3, before_pt=6, after_pt=0, line_mult=1.15, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(p3.add_run(meta_line), 9.0, bold=False, color=M_META)
    doc.add_page_break()


def m_add_top_title(doc, main_title, sub_line=None):
    """适用于 2-4 页简明函件或方案的首页直起标题。"""
    p1 = doc.add_paragraph()
    m_set_para(p1, before_pt=0, after_pt=4 if sub_line else 10, line_mult=1.15, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(p1.add_run(main_title), 18.0, bold=True, color=M_BLACK)
    if sub_line:
        p2 = doc.add_paragraph()
        m_set_para(p2, before_pt=0, after_pt=10, line_mult=1.15, align=WD_ALIGN_PARAGRAPH.CENTER)
        m_set_run(p2.add_run(sub_line), 9.5, bold=False, color=M_NOTE)


def m_add_h1(doc, num_str, title_str, before_pt=12):
    p = doc.add_paragraph()
    m_set_para(p, before_pt=before_pt, after_pt=4, line_mult=1.12, keep_next=True)
    m_set_run(p.add_run(f"{num_str}  {title_str}"), 13.5, bold=True, color=M_BLACK)
    return p


def m_add_h2(doc, num_str, title_str, before_pt=8):
    p = doc.add_paragraph()
    m_set_para(p, before_pt=before_pt, after_pt=3, line_mult=1.12, keep_next=True)
    m_set_run(p.add_run(f"{num_str}  {title_str}"), 11.0, bold=True, color=M_H2)
    return p


def m_add_body(doc, text, lead_label=None, after_pt=3.5, line_mult=1.30, size_pt=10.5, bold_substr=None):
    p = doc.add_paragraph()
    m_set_para(p, before_pt=0, after_pt=after_pt, line_mult=line_mult)
    if lead_label:
        m_set_run(p.add_run(lead_label), size_pt, bold=True, color=M_H2)
    if bold_substr and bold_substr in text:
        before, after = text.split(bold_substr, 1)
        if before:
            m_set_run(p.add_run(before), size_pt, bold=False, color=M_BODY)
        m_set_run(p.add_run(bold_substr), size_pt, bold=True, color=M_BLACK)
        if after:
            m_set_run(p.add_run(after), size_pt, bold=False, color=M_BODY)
    else:
        m_set_run(p.add_run(text), size_pt, bold=False, color=M_BODY)
    return p


def m_add_note(doc, text, after_pt=3):
    p = doc.add_paragraph()
    m_set_para(p, before_pt=0, after_pt=after_pt, line_mult=1.22)
    m_set_run(p.add_run(text), 9.2, bold=False, color=M_NOTE)
    return p


def m_add_signature(doc, org_name, date_str, before_pt=4):
    p1 = doc.add_paragraph()
    m_set_para(p1, before_pt=before_pt, after_pt=2, line_mult=1.15, align=WD_ALIGN_PARAGRAPH.RIGHT, keep_next=True)
    m_set_run(p1.add_run(org_name), 10.5, bold=True, color=M_BLACK)
    p2 = doc.add_paragraph()
    m_set_para(p2, before_pt=0, after_pt=0, line_mult=1.15, align=WD_ALIGN_PARAGRAPH.RIGHT)
    m_set_run(p2.add_run(date_str), 9.5, bold=False, color=M_SUBTITLE)


def _set_cell_shd(cell, hex_color):
    cell._tc.get_or_add_tcPr().append(parse_xml(f'<w:shd {nsdecls("w")} w:fill="{hex_color}" w:val="clear"/>'))


def _set_cell_bottom_border(cell, color_hex, sz="8"):
    cell._tc.get_or_add_tcPr().append(parse_xml(
        f'<w:tcBorders {nsdecls("w")}><w:bottom w:val="single" w:sz="{sz}" w:space="0" w:color="{color_hex}"/></w:tcBorders>'
    ))


def _set_cell_mar(cell, top=52, bottom=52, left=85, right=85):
    tcMar = OxmlElement("w:tcMar")
    for side, val in (("top", top), ("bottom", bottom), ("left", left), ("right", right)):
        el = OxmlElement(f"w:{side}")
        el.set(qn("w:w"), str(val))
        el.set(qn("w:type"), "dxa")
        tcMar.append(el)
    cell._tc.get_or_add_tcPr().append(tcMar)


def m_add_table(doc, headers, rows_data, widths_cm, col_aligns=None, font_pt=9.5, hdr_pt=9.2, pad_v=46):
    tbl = doc.add_table(rows=1 + len(rows_data), cols=len(headers))
    tbl.alignment = WD_TABLE_ALIGNMENT.CENTER

    tblPr = tbl._tbl.tblPr
    tblW = OxmlElement("w:tblW")
    tblW.set(qn("w:w"), str(int(round(sum(widths_cm) * 567))))
    tblW.set(qn("w:type"), "dxa")
    tblPr.append(tblW)
    tblLayout = OxmlElement("w:tblLayout")
    tblLayout.set(qn("w:type"), "fixed")
    tblPr.append(tblLayout)
    tblPr.append(parse_xml(f'''
        <w:tblBorders {nsdecls("w")}>
            <w:top w:val="none"/><w:bottom w:val="none"/><w:left w:val="none"/>
            <w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/>
        </w:tblBorders>
    '''))

    old_grid = tbl._tbl.tblGrid
    if old_grid is not None:
        tbl._tbl.remove(old_grid)
    new_grid = OxmlElement("w:tblGrid")
    for w in widths_cm:
        gc = OxmlElement("w:gridCol")
        gc.set(qn("w:w"), str(int(round(w * 567))))
        new_grid.append(gc)
    tbl._tbl.insert(1, new_grid)

    hrow = tbl.rows[0]
    h_trPr = hrow._tr.get_or_add_trPr()
    h_trPr.append(OxmlElement("w:tblHeader"))
    h_trPr.append(OxmlElement("w:cantSplit"))
    for ci, h in enumerate(headers):
        cell = hrow.cells[ci]
        cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        tcPr = cell._tc.get_or_add_tcPr()
        tcW = OxmlElement("w:tcW")
        tcW.set(qn("w:w"), str(int(round(widths_cm[ci] * 567))))
        tcW.set(qn("w:type"), "dxa")
        tcPr.append(tcW)
        _set_cell_shd(cell, M_TH_BG_HEX)
        _set_cell_bottom_border(cell, M_SLATE_HEX, sz="8")
        _set_cell_mar(cell, top=pad_v, bottom=pad_v, left=85, right=85)
        p = cell.paragraphs[0]
        al = col_aligns[ci] if col_aligns else WD_ALIGN_PARAGRAPH.LEFT
        m_set_para(p, before_pt=0, after_pt=0, line_mult=1.10, align=al)
        m_set_run(p.add_run("" if h is None else str(h)), hdr_pt, bold=True, color=M_SLATE)

    for ri, rdata in enumerate(rows_data):
        row = tbl.rows[ri + 1]
        row._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
        zebra = (ri % 2 == 1)
        for ci, val in enumerate(rdata):
            cell = row.cells[ci]
            cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
            tcPr = cell._tc.get_or_add_tcPr()
            tcW = OxmlElement("w:tcW")
            tcW.set(qn("w:w"), str(int(round(widths_cm[ci] * 567))))
            tcW.set(qn("w:type"), "dxa")
            tcPr.append(tcW)
            if zebra:
                _set_cell_shd(cell, M_ZEBRA_HEX)
            _set_cell_mar(cell, top=pad_v, bottom=pad_v, left=85, right=85)
            p = cell.paragraphs[0]
            al = col_aligns[ci] if col_aligns else WD_ALIGN_PARAGRAPH.LEFT
            m_set_para(p, before_pt=0, after_pt=0, line_mult=1.20, align=al)
            txt = "" if val is None else str(val)
            m_set_run(p.add_run(txt), font_pt, bold=(ci == 0), color=M_H2 if ci == 0 else M_BODY)

    m_set_para(doc.add_paragraph(), before_pt=0, after_pt=2, line_mult=0.5)
    return tbl


def _set_cell_borders(cell, top=None, bottom=None, left=None, right=None):
    """精细设置单元格四边边框；每边为 None 或 (val, sz, color_hex) 元组。"""
    parts = []
    for side, spec in (("top", top), ("bottom", bottom), ("left", left), ("right", right)):
        if spec is None:
            parts.append(f'<w:{side} w:val="none"/>')
        else:
            val, sz, col = spec
            parts.append(f'<w:{side} w:val="{val}" w:sz="{sz}" w:space="0" w:color="{col}"/>')
    tcPr = cell._tc.get_or_add_tcPr()
    old = tcPr.find(qn("w:tcBorders"))
    if old is not None:
        tcPr.remove(old)
    tcPr.append(parse_xml(f'<w:tcBorders {nsdecls("w")}>{"".join(parts)}</w:tcBorders>'))


def _set_cell_width(cell, width_cm):
    tcPr = cell._tc.get_or_add_tcPr()
    old = tcPr.find(qn("w:tcW"))
    if old is not None:
        tcPr.remove(old)
    tcW = OxmlElement("w:tcW")
    tcW.set(qn("w:w"), str(int(round(width_cm * 567))))
    tcW.set(qn("w:type"), "dxa")
    tcPr.append(tcW)


def _init_fixed_borderless_table(doc_or_container, n_rows, widths_cm):
    try:
        tbl = doc_or_container.add_table(rows=n_rows, cols=len(widths_cm), width=Cm(sum(widths_cm)))
    except TypeError:
        tbl = doc_or_container.add_table(rows=n_rows, cols=len(widths_cm))
    tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
    tblPr = tbl._tbl.tblPr
    tblW = OxmlElement("w:tblW")
    tblW.set(qn("w:w"), str(int(round(sum(widths_cm) * 567))))
    tblW.set(qn("w:type"), "dxa")
    tblPr.append(tblW)
    tblLayout = OxmlElement("w:tblLayout")
    tblLayout.set(qn("w:type"), "fixed")
    tblPr.append(tblLayout)
    tblPr.append(parse_xml(f'''
        <w:tblBorders {nsdecls("w")}>
            <w:top w:val="none"/><w:bottom w:val="none"/><w:left w:val="none"/>
            <w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/>
        </w:tblBorders>
    '''))
    old_grid = tbl._tbl.tblGrid
    if old_grid is not None:
        tbl._tbl.remove(old_grid)
    new_grid = OxmlElement("w:tblGrid")
    for w in widths_cm:
        gc = OxmlElement("w:gridCol")
        gc.set(qn("w:w"), str(int(round(w * 567))))
        new_grid.append(gc)
    tbl._tbl.insert(1, new_grid)
    return tbl


def m_set_unified_footer(doc, right_note_text, net_width_cm=18.0):
    """设置与并排比价单 100% 同源的页脚：居中 '- 1 / 2 -'，右侧淡灰项目文档标识。"""
    sec = doc.sections[0]
    footer = sec.footer
    # 清空默认段落内容，用无框三列极简页脚表精准对齐
    p0 = footer.paragraphs[0]
    p0.text = ""
    m_set_para(p0, before_pt=0, after_pt=0, line_mult=0.2)
    m_set_run(p0.add_run(""), 1.0, color=M_WHITE)

    side_w = round((net_width_cm - 2.2) / 2.0, 2)
    widths = [side_w, 2.2, round(net_width_cm - side_w - 2.2, 2)]
    tbl = _init_fixed_borderless_table(footer, 1, widths)
    row = tbl.rows[0]
    for ci, w in enumerate(widths):
        c = row.cells[ci]
        _set_cell_width(c, w)
        _set_cell_mar(c, top=0, bottom=0, left=0, right=0)
        c.vertical_alignment = WD_ALIGN_VERTICAL.CENTER

    # 中列：居中页码
    pc = row.cells[1].paragraphs[0]
    m_set_para(pc, before_pt=0, after_pt=0, line_mult=1.0, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(pc.add_run("-  "), 8.0, color=M_META)
    r_pg = pc.add_run()
    m_set_run(r_pg, 8.0, color=M_NOTE)
    add_page_field(r_pg, "PAGE")
    m_set_run(pc.add_run(" / "), 8.0, color=M_META)
    r_np = pc.add_run()
    m_set_run(r_np, 8.0, color=M_NOTE)
    add_page_field(r_np, "NUMPAGES")
    m_set_run(pc.add_run("  -"), 8.0, color=M_META)

    # 右列：与比价单完全一致的项目标识 + 日期
    pr = row.cells[2].paragraphs[0]
    m_set_para(pr, before_pt=0, after_pt=0, line_mult=1.0, align=WD_ALIGN_PARAGRAPH.RIGHT)
    m_set_run(pr.add_run(right_note_text), 7.8, color=M_NOTE)


def m_add_unified_doc_header(doc, main_title, sub_meta_line, info_pairs, intro_note=None, net_width_cm=18.0):
    """M 样式 V2.0 比价单同源顶头：居中主标题 + '|' 分隔副行 + 雾白依据条。"""
    p1 = doc.add_paragraph()
    m_set_para(p1, before_pt=0, after_pt=3, line_mult=1.12, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(p1.add_run(main_title), 15.5, bold=True, color=M_BLACK)

    p2 = doc.add_paragraph()
    m_set_para(p2, before_pt=0, after_pt=7, line_mult=1.10, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(p2.add_run(sub_meta_line), 8.6, bold=False, color=M_NOTE)

    # 极简雾白依据信息带（无外框、无竖线，仅上下浅灰细线，呼吸感极佳）
    tbl = _init_fixed_borderless_table(doc, 1, [net_width_cm])
    row = tbl.rows[0]
    row._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
    cell = row.cells[0]
    _set_cell_width(cell, net_width_cm)
    _set_cell_shd(cell, M_ZEBRA_HEX)
    _set_cell_borders(cell, top=("single", "4", "DCDCDC"), bottom=("single", "4", "DCDCDC"))
    _set_cell_mar(cell, top=65, bottom=65, left=120, right=120)

    for idx, (k, v) in enumerate(info_pairs):
        p = cell.paragraphs[0] if idx == 0 else cell.add_paragraph()
        m_set_para(p, before_pt=0, after_pt=2.0 if (idx < len(info_pairs) - 1 or intro_note) else 0, line_mult=1.20)
        m_set_run(p.add_run(k), 8.5, bold=True, color=M_H2)
        m_set_run(p.add_run(v), 8.5, bold=False, color=M_BODY)

    if intro_note:
        p = cell.add_paragraph()
        m_set_para(p, before_pt=1.5, after_pt=0, line_mult=1.22)
        m_set_run(p.add_run("审核说明："), 8.5, bold=True, color=M_H2)
        m_set_run(p.add_run(intro_note), 8.5, bold=False, color=M_SUBTITLE)

    # 板块前留白间距
    p_sp = doc.add_paragraph()
    m_set_para(p_sp, before_pt=0, after_pt=5, line_mult=0.4)


def m_add_split_card_section(
    doc,
    left_zone_title,
    right_zone_title,
    items,
    left_col_hdrs=("序号", "涉及设备 / 事项"),
    right_col_hdrs=("澄清事项与详情", "原文件出处"),
    net_width_cm=18.0,
):
    """
    M 样式 V2.0 比价单同源双区白沟卡片板块（物理级单行 cantSplit 永不劈开）：
    - L1 丝绒中深灰 #595959 顶锚（左右被 0.28cm 纯白沟切开）
    - L2 浅灰 #F2F2F2 次栏头 + 1.5pt #4A4A4A 深灰底线（白沟不连线）
    - L3/L4 每条严格占 1 个物理行（cantSplit 100% 防跨页劈开）：
      左区（序号 + 锚定）垂直居中；中间纯白沟；右区内部嵌套 2 行无框微表（上白粗体主题+右页码 / 下 #F8F8F8 雾白 ①② 详情卡）。
    items: list of dict(code, anchor_main, anchor_sub, title, ref_loc, fact_txt, ask_txt)
    """
    w_idx = 1.08
    w_anc = 3.12
    w_gap = 0.28
    w_ref = 4.20
    w_tit = round(net_width_cm - w_idx - w_anc - w_gap - w_ref, 2)
    w_right_all = round(w_tit + w_ref, 2)
    widths = [w_idx, w_anc, w_gap, w_tit, w_ref]

    n_rows = 2 + len(items)
    tbl = _init_fixed_borderless_table(doc, n_rows, widths)

    # ===== Row 0: L1 顶锚横幅（#595959 实底白字，跨页自动重复） =====
    r0 = tbl.rows[0]
    r0_trPr = r0._tr.get_or_add_trPr()
    r0_trPr.append(OxmlElement("w:tblHeader"))
    r0_trPr.append(OxmlElement("w:cantSplit"))

    c_l1 = r0.cells[0].merge(r0.cells[1])
    _set_cell_width(c_l1, w_idx + w_anc)
    _set_cell_shd(c_l1, M_ZONE_HEX)
    _set_cell_mar(c_l1, top=60, bottom=60, left=80, right=80)
    c_l1.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
    p_l1 = c_l1.paragraphs[0]
    m_set_para(p_l1, before_pt=0, after_pt=0, line_mult=1.05, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(p_l1.add_run(left_zone_title), 9.4, bold=True, color=M_WHITE)

    c_g0 = r0.cells[2]
    _set_cell_width(c_g0, w_gap)
    _set_cell_mar(c_g0, top=0, bottom=0, left=0, right=0)

    c_r1 = r0.cells[3].merge(r0.cells[4])
    _set_cell_width(c_r1, w_right_all)
    _set_cell_shd(c_r1, M_ZONE_HEX)
    _set_cell_mar(c_r1, top=60, bottom=60, left=110, right=110)
    c_r1.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
    p_r1 = c_r1.paragraphs[0]
    m_set_para(p_r1, before_pt=0, after_pt=0, line_mult=1.05, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(p_r1.add_run(right_zone_title), 9.4, bold=True, color=M_WHITE)

    # ===== Row 1: L2 次级列头（#F2F2F2 + 1.5pt #4A4A4A 底部标尺实线，跨页自动重复） =====
    r1 = tbl.rows[1]
    r1_trPr = r1._tr.get_or_add_trPr()
    r1_trPr.append(OxmlElement("w:tblHeader"))
    r1_trPr.append(OxmlElement("w:cantSplit"))

    th_specs = [
        (0, w_idx, left_col_hdrs[0], WD_ALIGN_PARAGRAPH.CENTER, 40, 40),
        (1, w_anc, left_col_hdrs[1], WD_ALIGN_PARAGRAPH.LEFT, 70, 70),
        (3, w_tit, right_col_hdrs[0], WD_ALIGN_PARAGRAPH.LEFT, 110, 50),
        (4, w_ref, right_col_hdrs[1], WD_ALIGN_PARAGRAPH.RIGHT, 30, 110),
    ]
    for ci, w, txt, al, ml, mr in th_specs:
        c = r1.cells[ci]
        _set_cell_width(c, w)
        _set_cell_shd(c, M_TH_BG_HEX)
        _set_cell_borders(c, bottom=("single", "12", M_SLATE_HEX))
        _set_cell_mar(c, top=50, bottom=50, left=ml, right=mr)
        c.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        p = c.paragraphs[0]
        m_set_para(p, before_pt=0, after_pt=0, line_mult=1.05, align=al)
        m_set_run(p.add_run(txt), 8.4, bold=True, color=M_H2)

    c_g1 = r1.cells[2]
    _set_cell_width(c_g1, w_gap)
    _set_cell_mar(c_g1, top=0, bottom=0, left=0, right=0)

    # ===== 数据条目：每条严格 1 个物理行（cantSplit 锁死整条卡片，绝不跨页劈开！） =====
    for idx_i, it in enumerate(items):
        row = tbl.rows[2 + idx_i]
        row._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))

        # Col 0: 序号
        c_num = row.cells[0]
        _set_cell_width(c_num, w_idx)
        _set_cell_borders(c_num, bottom=("single", "4", M_LINE_ITEM))
        _set_cell_mar(c_num, top=60, bottom=60, left=30, right=30)
        c_num.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        p_num = c_num.paragraphs[0]
        m_set_para(p_num, before_pt=0, after_pt=0, line_mult=1.10, align=WD_ALIGN_PARAGRAPH.CENTER)
        m_set_run(p_num.add_run(it["code"]), 8.8, bold=True, color=M_H2)

        # Col 1: 左侧锚定事项
        c_anc = row.cells[1]
        _set_cell_width(c_anc, w_anc)
        _set_cell_borders(c_anc, bottom=("single", "4", M_LINE_ITEM))
        _set_cell_mar(c_anc, top=60, bottom=60, left=70, right=70)
        c_anc.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        p_a1 = c_anc.paragraphs[0]
        m_set_para(p_a1, before_pt=0, after_pt=1.5 if it.get("anchor_sub") else 0, line_mult=1.18)
        m_set_run(p_a1.add_run(it["anchor_main"]), 8.6, bold=True, color=M_BLACK)
        if it.get("anchor_sub"):
            p_a2 = c_anc.add_paragraph()
            m_set_para(p_a2, before_pt=0, after_pt=0, line_mult=1.15)
            m_set_run(p_a2.add_run(it["anchor_sub"]), 7.8, bold=False, color=M_NOTE)

        # Col 2: 纯白透气沟
        c_gap = row.cells[2]
        _set_cell_width(c_gap, w_gap)
        _set_cell_mar(c_gap, top=0, bottom=0, left=0, right=0)

        # Col 3+4 合并作为右侧卡片容器（外框零边距，底部压 #D4D4D4 分隔线）
        c_box = row.cells[3].merge(row.cells[4])
        _set_cell_width(c_box, w_right_all)
        _set_cell_borders(c_box, bottom=("single", "4", M_LINE_ITEM))
        _set_cell_mar(c_box, top=0, bottom=0, left=0, right=0)
        c_box.vertical_alignment = WD_ALIGN_VERTICAL.TOP

        # 先删掉单元格初始空段（后面微表追加后补 1pt 极微尾段以满足 OOXML 规范）
        init_p = c_box.paragraphs[0]._p
        inner = _init_fixed_borderless_table(c_box, 2, [w_tit, w_ref])
        init_p.getparent().remove(init_p)

        # 内嵌行 0：L3 纯白摘要主行（左粗体主题 + 右浅灰精准页码）
        ir0 = inner.rows[0]
        ir0._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
        ic_tit = ir0.cells[0]
        _set_cell_width(ic_tit, w_tit)
        _set_cell_borders(ic_tit, bottom=("single", "4", "EBEBEB"))
        _set_cell_mar(ic_tit, top=72, bottom=44, left=110, right=40)
        ic_tit.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        p_tit = ic_tit.paragraphs[0]
        m_set_para(p_tit, before_pt=0, after_pt=0, line_mult=1.15)
        m_set_run(p_tit.add_run(it["title"]), 9.2, bold=True, color=M_BLACK)

        ic_ref = ir0.cells[1]
        _set_cell_width(ic_ref, w_ref)
        _set_cell_borders(ic_ref, bottom=("single", "4", "EBEBEB"))
        _set_cell_mar(ic_ref, top=72, bottom=44, left=20, right=110)
        ic_ref.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        p_ref = ic_ref.paragraphs[0]
        m_set_para(p_ref, before_pt=0, after_pt=0, line_mult=1.12, align=WD_ALIGN_PARAGRAPH.RIGHT)
        m_set_run(p_ref.add_run(it["ref_loc"]), 7.8, bold=False, color=M_NOTE)

        # 内嵌行 1：L4 #F8F8F8 雾白详情卡（合并全宽 13.52cm，①原文情况 / ②澄清要求）
        ir1 = inner.rows[1]
        ir1._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
        ic_det = ir1.cells[0].merge(ir1.cells[1])
        _set_cell_width(ic_det, w_right_all)
        _set_cell_shd(ic_det, M_ZEBRA_HEX)
        _set_cell_mar(ic_det, top=56, bottom=66, left=110, right=110)
        ic_det.vertical_alignment = WD_ALIGN_VERTICAL.TOP

        p_d1 = ic_det.paragraphs[0]
        m_set_para(p_d1, before_pt=0, after_pt=2.5, line_mult=1.22)
        p_d1.paragraph_format.left_indent = Cm(0.42)
        p_d1.paragraph_format.first_line_indent = Cm(-0.42)
        m_set_run(p_d1.add_run("① 原文情况："), 8.4, bold=True, color=M_SLATE)
        m_set_run(p_d1.add_run(it["fact_txt"]), 8.4, bold=False, color=RGBColor(0x4A, 0x4A, 0x4A))

        p_d2 = ic_det.add_paragraph()
        m_set_para(p_d2, before_pt=0, after_pt=0, line_mult=1.22)
        p_d2.paragraph_format.left_indent = Cm(0.42)
        p_d2.paragraph_format.first_line_indent = Cm(-0.42)
        m_set_run(p_d2.add_run("② 澄清要求："), 8.4, bold=True, color=M_BLACK)
        m_set_run(p_d2.add_run(it["ask_txt"]), 8.4, bold=False, color=M_BODY)

        # OOXML 要求单元格末尾必须有段落：用精确 1pt 固定行距彻底消除 LibreOffice 底部多余白边
        p_tail = c_box.add_paragraph()
        pPr_t = p_tail._p.get_or_add_pPr()
        pPr_t.append(parse_xml(
            f'<w:spacing {nsdecls("w")} w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>'
        ))
        m_set_run(p_tail.add_run(""), 1.0, color=M_WHITE)

    # 板块下方透气间距
    p_sp = doc.add_paragraph()
    m_set_para(p_sp, before_pt=0, after_pt=4, line_mult=0.4)
    return tbl


def m_add_closing_band(doc, label_text, body_text, org_name, date_str, net_width_cm=18.0):
    """M 样式 V2.0 比价单同源底部收尾区：物理级单行 cantSplit 将双底线回复栏与落款焊死，绝不孤行。"""
    outer = _init_fixed_borderless_table(doc, 1, [net_width_cm])
    orow = outer.rows[0]
    orow._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
    obox = orow.cells[0]
    _set_cell_width(obox, net_width_cm)
    _set_cell_mar(obox, top=0, bottom=0, left=0, right=0)

    init_p = obox.paragraphs[0]._p
    w_lbl = 4.20
    w_gap = 0.28
    w_body = round(net_width_cm - w_lbl - w_gap, 2)
    tbl = _init_fixed_borderless_table(obox, 1, [w_lbl, w_gap, w_body])
    init_p.getparent().remove(init_p)

    row = tbl.rows[0]
    row._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))

    c_l = row.cells[0]
    _set_cell_width(c_l, w_lbl)
    _set_cell_shd(c_l, M_SUM_BG_HEX)
    _set_cell_borders(c_l, top=("single", "6", M_SLATE_HEX), bottom=("double", "6", M_SLATE_HEX))
    _set_cell_mar(c_l, top=60, bottom=60, left=80, right=80)
    c_l.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
    p_l = c_l.paragraphs[0]
    m_set_para(p_l, before_pt=0, after_pt=0, line_mult=1.10, align=WD_ALIGN_PARAGRAPH.CENTER)
    m_set_run(p_l.add_run(label_text), 9.0, bold=True, color=M_BLACK)

    c_g = row.cells[1]
    _set_cell_width(c_g, w_gap)
    _set_cell_mar(c_g, top=0, bottom=0, left=0, right=0)

    c_r = row.cells[2]
    _set_cell_width(c_r, w_body)
    _set_cell_shd(c_r, M_SUM_BG_HEX)
    _set_cell_borders(c_r, top=("single", "6", M_SLATE_HEX), bottom=("double", "6", M_SLATE_HEX))
    _set_cell_mar(c_r, top=60, bottom=60, left=110, right=110)
    c_r.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
    p_r = c_r.paragraphs[0]
    m_set_para(p_r, before_pt=0, after_pt=0, line_mult=1.20)
    m_set_run(p_r.add_run(body_text), 8.4, bold=False, color=M_BODY)

    # 紧随落款（同在 outer 单行 cantSplit 单元格内，100% 永不与回复栏拆开！）
    p1 = obox.add_paragraph()
    m_set_para(p1, before_pt=9, after_pt=2, line_mult=1.12, align=WD_ALIGN_PARAGRAPH.RIGHT, keep_next=True)
    m_set_run(p1.add_run(org_name), 9.6, bold=True, color=M_BLACK)
    p2 = obox.add_paragraph()
    m_set_para(p2, before_pt=0, after_pt=0, line_mult=1.12, align=WD_ALIGN_PARAGRAPH.RIGHT)
    m_set_run(p2.add_run(date_str), 8.8, bold=False, color=M_SUBTITLE)


def resolve_soffice_bin(soffice_bin=None):
    candidates = []
    if soffice_bin:
        candidates.append(soffice_bin)
    found = shutil.which("soffice")
    if found:
        candidates.append(found)
    candidates.extend([
        "/opt/homebrew/bin/soffice",
        "/usr/local/bin/soffice",
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    ])
    for c in candidates:
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    raise FileNotFoundError(f"LibreOffice soffice not found. Checked: {candidates}")


def soffice_to_pdf(input_path, out_dir, soffice_bin=None):
    exe = resolve_soffice_bin(soffice_bin)
    os.makedirs(out_dir, exist_ok=True)
    out_pdf = os.path.join(out_dir, os.path.splitext(os.path.basename(input_path))[0] + ".pdf")
    if os.path.exists(out_pdf):
        os.remove(out_pdf)
    # 每次调用独立临时配置目录，杜绝并发锁死与残留垃圾
    env = os.environ.copy()
    if not env.get("FONTCONFIG_FILE") and os.path.isfile("/opt/homebrew/etc/fonts/fonts.conf"):
        # LibreOffice 26.8+ macOS ARM64 内置 libfontconfig 默认查找 /usr/local/etc/fonts/fonts.conf，
        # Apple Silicon 上缺失该路径会导致 headless 模式找不到系统字体、中文变豆腐块。
        env["FONTCONFIG_FILE"] = "/opt/homebrew/etc/fonts/fonts.conf"
    with tempfile.TemporaryDirectory(prefix="lo_prof_") as prof_dir:
        res = subprocess.run(
            [
                exe,
                f"-env:UserInstallation=file://{prof_dir}",
                "--headless",
                "--convert-to",
                "pdf",
                "--outdir",
                out_dir,
                input_path,
            ],
            env=env,
            capture_output=True,
            text=True,
        )
        if res.returncode != 0 or not os.path.isfile(out_pdf):
            raise RuntimeError(
                f"LibreOffice PDF export failed (rc={res.returncode}) for {input_path}\n"
                f"STDOUT: {res.stdout}\nSTDERR: {res.stderr}"
            )
    return out_pdf


def merge_pdfs(pdf_paths, out_path):
    merged = fitz.open()
    for p in pdf_paths:
        src = fitz.open(p)
        merged.insert_pdf(src)
        src.close()
    merged.save(out_path, deflate=True, garbage=4)
    merged.close()


def verify_pdf_fonts(pdf_path, page_indices):
    """检查指定 PDF 页是否嵌入 PingFangSC 且零异常回退字体。"""
    pdf_doc = fitz.open(pdf_path)
    try:
        for i in page_indices:
            fnts = sorted(set(f[3] for f in pdf_doc[i].get_fonts()))
            assert any("PingFangSC" in x for x in fnts), f"Missing PingFangSC on {pdf_path} P{i+1}: {fnts}"
            bad = [x for x in fnts if any(p.lower() in x.lower() for p in BAD_PDF_FONT_PATTERNS)]
            assert not bad, f"Bad fallback font on {pdf_path} P{i+1}: {bad} (all={fnts})"
    finally:
        pdf_doc.close()


def verify_docx_pdf_parity(docx_path, pdf_path, body_pages):
    """检查零宋体/SimSun 回退、纯苹方字体嵌入及 Word↔PDF 100% 字符一致。"""
    with zipfile.ZipFile(docx_path) as z:
        for xn in ("word/styles.xml", "word/theme/theme1.xml", "word/document.xml"):
            if xn in z.namelist():
                xml = z.read(xn).decode("utf-8")
                assert "宋体" not in xml and "SimSun" not in xml, f"Found 宋体/SimSun in {docx_path}:{xn}"
                if xn != "word/theme/theme1.xml":
                    assert not re.search(r"w:\w*Theme=|w:cstheme=", xml, re.I), (
                        f"Remaining theme font ref in {docx_path}:{xn}"
                    )

    d = Document(docx_path)
    seen_tc = set()
    tbl_texts = []

    def _walk_tables(tables):
        for t in tables:
            for r in t.rows:
                for c in r.cells:
                    if id(c._tc) not in seen_tc:
                        seen_tc.add(id(c._tc))
                        for p in c.paragraphs:
                            tbl_texts.append(p.text)
                        if c.tables:
                            _walk_tables(c.tables)

    _walk_tables(d.tables)
    dt = "".join(p.text for p in d.paragraphs) + "".join(tbl_texts)
    pdf_doc = fitz.open(pdf_path)
    try:
        pr = "".join(re.sub(r"(?m)^\s*-\s*\d+\s*/\s*\d+\s*-\s*$", "", pdf_doc[i].get_text()) for i in range(body_pages))
        pr_compact = re.sub(r"\s+", "", pr)
        diff = Counter(re.sub(r"\s+", "", dt)) - Counter(pr_compact)
        assert not diff, f"Word->PDF missing chars in {pdf_path}: {diff}"
        # 补强正文段落顺序校验：按 Word 正文非空段落顺序在 PDF 文本中单调递进查找（防段落颠倒/错位）
        cursor = 0
        for p in d.paragraphs:
            seg = re.sub(r"\s+", "", p.text)
            if len(seg) < 6:
                continue
            anchor = seg[:16]
            pos = pr_compact.find(anchor, cursor)
            assert pos != -1, f"Word->PDF paragraph order mismatch in {pdf_path}: '{anchor}' not found after offset {cursor}"
            cursor = pos + len(anchor)
    finally:
        pdf_doc.close()

    verify_pdf_fonts(pdf_path, range(body_pages))
