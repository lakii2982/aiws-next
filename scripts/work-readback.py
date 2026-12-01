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
    result = ""
    truncated = False
    for line in lines:
        if len(result)+len(line)+1 > 30000:
            result += line[:max(0,30000-len(result))]
            truncated = True
            break
        result += line+"\n"
print(json.dumps({"text":result,"truncated":truncated},ensure_ascii=False))
