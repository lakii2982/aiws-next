"""Return bounded text from a local DOCX or XLSX without executing office macros."""
import json
import io
import sys
import zipfile
from xml.etree import ElementTree as ET
from posixpath import join, normpath

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"

def xml(archive, member):
    info = archive.getinfo(member)
    if info.file_size > 12 * 1024 * 1024:
        raise ValueError("XML 部件过大")
    return ET.fromstring(archive.read(info))

def texts(root, element):
    return "".join(item.text or "" for item in root.iter(element))

def rows(archive):
    strings = []
    if "xl/sharedStrings.xml" in archive.namelist():
        strings = [texts(si, S+"t") for si in xml(archive, "xl/sharedStrings.xml").findall(S+"si")]
    book = xml(archive, "xl/workbook.xml")
    links = {r.get("Id"): r.get("Target") for r in xml(archive, "xl/_rels/workbook.xml.rels") if r.get("TargetMode") != "External"}
    for sheet in book.iter(S+"sheet"):
        yield sheet.get("name", "")
        target = links[sheet.get(R+"id")]
        member = normpath(target.lstrip("/") if target.startswith("/") else join("xl", target))
        if not member.startswith("xl/worksheets/"):
            raise ValueError("无效的工作表位置")
        for row in xml(archive, member).iter(S+"row"):
            values = []
            for cell in row.findall(S+"c"):
                value = cell.findtext(S+"v", "")
                if cell.get("t") == "s":
                    value = strings[int(value)]
                elif cell.get("t") == "inlineStr":
                    value = texts(cell, S+"t")
                formula = cell.find(S+"f")
                if formula is not None:
                    expression = "=" + formula.text if formula.text else "共享公式"
                    value = expression + ("（缓存值：" + value + "）" if value else "（未保存计算结果）")
                values.append(cell.get("r","")+"="+value)
            if values:
                yield " | ".join(values)

with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()) if sys.argv[1] == "-" else sys.argv[1]) as archive:
    if len(archive.infolist()) > 4000 or sum(item.file_size for item in archive.infolist()) > 64*1024*1024:
        raise ValueError("文件过大")
    if sys.argv[2] == ".docx":
        lines = (texts(p, W+"t") for p in xml(archive, "word/document.xml").iter(W+"p"))
    else:
        lines = rows(archive)
    offset = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    limit = int(sys.argv[4]) if len(sys.argv) > 4 else 30000
    remaining_skip = offset
    result = ""
    for line in lines:
        part = line + "\n"
        if remaining_skip >= len(part):
            remaining_skip -= len(part)
            continue
        part = part[remaining_skip:]
        remaining_skip = 0
        result += part[:limit + 1 - len(result)]
        if len(result) > limit:
            break
    truncated = len(result) > limit
reply = {"text": result[:limit], "truncated": truncated}
if truncated:
    reply["next_offset"] = offset + limit
print(json.dumps(reply, ensure_ascii=False))
