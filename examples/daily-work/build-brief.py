from pathlib import Path
import sys

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_TABLE_ALIGNMENT, WD_CELL_VERTICAL_ALIGNMENT
from docx.shared import Cm, Pt, RGBColor
from docx.oxml.ns import qn

target = Path(sys.argv[1])
include_equipment = sys.argv[2] == "accept"

document = Document()
section = document.sections[0]
section.top_margin = Cm(1.5)
section.bottom_margin = Cm(1.5)
section.left_margin = Cm(1.7)
section.right_margin = Cm(1.7)
normal = document.styles["Normal"]
normal.font.name = "Arial Unicode MS"
normal.font.size = Pt(10.5)
normal._element.rPr.rFonts.set(qn("w:eastAsia"), "Arial Unicode MS")
for style_name in ("Title", "Subtitle", "Heading 1", "Caption"):
    style = document.styles[style_name]
    style.font.name = "Arial Unicode MS"
    style._element.rPr.rFonts.set(qn("w:eastAsia"), "Arial Unicode MS")

title = document.add_heading("事项简报", 0)
title.alignment = WD_ALIGN_PARAGRAPH.CENTER
subtitle = document.add_paragraph("本周进展与待决事项", style="Subtitle")
subtitle.alignment = WD_ALIGN_PARAGRAPH.CENTER
document.add_heading("行动项", level=1)

rows = [
    ("核对库存", "林青", "12 月 4 日", "已确认"),
    ("发送培训通知", "秦舟", "12 月 8 日", "拟提前至 12 月 6 日待确认"),
]
if include_equipment:
    rows.append(("补充设备清册", "待确认", "待确认", "负责人和日期待确认"))
table = document.add_table(rows=1, cols=4)
table.alignment = WD_TABLE_ALIGNMENT.CENTER
table.style = "Light Shading Accent 1"
for cell, label in zip(table.rows[0].cells, ("事项", "负责人", "日期", "状态")):
    cell.text = label
    cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
for item in rows:
    cells = table.add_row().cells
    for cell, value in zip(cells, item):
        cell.text = value

document.add_heading("待确认事项", level=1)
pending = "1. 培训通知（负责人：秦舟）：是否由原定 12 月 8 日提前至 12 月 6 日。"
document.add_paragraph(pending)
if include_equipment:
    document.add_paragraph("2. 补充设备清册：明确负责人和完成日期。")
source = document.add_paragraph("来源：原事项表第 2、3 行；会议纪要 A 第 2、3 段；会议纪要 B 第 1、2 段。")
source.runs[0].font.size = Pt(8.5)
source.runs[0].font.color.rgb = RGBColor(105, 105, 105)
document.save(target)
