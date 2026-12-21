"""Rebuild the six binary examples in ui/mock/files with Python 3.11+.

python -m pip install python-docx==1.2.0 python-pptx==1.0.2 openpyxl==3.1.5 Pillow==11.0.0
python scripts/generate-mock-files.py
"""
import sys; [s.reconfigure(encoding="utf-8", errors="backslashreplace") for s in (sys.stdout, sys.stderr) if hasattr(s, "reconfigure")]

import sqlite3
from contextlib import closing
from datetime import date
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from docx import Document
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from PIL import Image, ImageDraw, ImageFont
from pptx import Presentation
from pptx.util import Inches

DEST = Path(__file__).resolve().parents[1] / "ui" / "mock" / "files"
# One set of measurements across all formats. Keep the spreadsheet layout in
# sync with sheetview.test.ts and xlsxpatch.test.ts.
ROWS = [(i + 1, 180 + i * 37 % 90, 3 + i % 4) for i in range(60)]


def archive(parts):
    buf = BytesIO()
    with ZipFile(buf, "w") as out:
        for name, body in sorted(parts.items()):
            entry = ZipInfo(name, (2000, 1, 1, 0, 0, 0))
            entry.create_system = 0
            out.writestr(entry, body, compress_type=ZIP_DEFLATED)
    return buf.getvalue()


def office(document):
    # Even a new blank template may carry an author's name, a thumbnail,
    # embedded bibliography data and wall-clock timestamps.
    buf = BytesIO()
    document.save(buf)
    parts = {}
    with ZipFile(buf) as src:
        for name in src.namelist():
            if name.startswith(("docProps/", "customXml/")):
                continue
            data = src.read(name)
            if name.endswith(".rels") or name == "[Content_Types].xml":
                root = ET.fromstring(data)
                for item in list(root):
                    target = item.get("Target") or item.get("PartName", "")
                    if target.lstrip("./").startswith(("docProps/", "customXml/")):
                        root.remove(item)
                ET.register_namespace("", root.tag[1:].split("}")[0])
                data = ET.tostring(root, encoding="utf-8", xml_declaration=True)
            parts[name] = data
    return archive(parts)


def spreadsheet():
    book = Workbook()
    sheet = book.active
    sheet.title = "Замеры"
    sheet.append(["Запрос", "Без кэша, мс", "С кэшем, мс", "Выигрыш", "Дата"])
    sheet.freeze_panes = "A2"
    sheet.column_dimensions["A"].width = 24
    sheet.column_dimensions["E"].width = 12
    for cell in sheet[1]:
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor="4F6D8F")
    sheet.merge_cells("G1:I1")
    sheet["G1"] = "Демонстрационные данные"
    sheet["G1"].alignment = Alignment(horizontal="center")
    for page, before, after in ROWS:
        row = page + 1
        sheet.append([f"GET /orders?page={page}", before, after, f"=B{row}-C{row}", date(2026, 12, 1 + (page - 1) % 27)])
        sheet[f"E{row}"].number_format = "DD.MM.YYYY"
    sheet.append(["Итого", "=SUM(B2:B61)", "=SUM(C2:C61)", "=B62-C62"])
    sheet["A62"].font = Font(bold=True)
    teams = book.create_sheet("Отделы")
    teams.append(["Отдел", "Сотрудников", "Бюджет, ₽"])
    for team in [("Продажи", 14, 1200000), ("Склад", 9, 640000), ("Разработка", 22, 3100000), ("Поддержка", 7, 420000)]:
        teams.append(team)
    teams["C2"].number_format = "#,##0 ₽"
    return office(book)


def chart():
    image = Image.new("RGB", (960, 540), "#F5F7FA")
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=26)
    for i, (name, value, color) in enumerate([("GET /orders", ROWS[0][1], "#4F6D8F"), ("GET /orders + cache", ROWS[0][2], "#14836C")]):
        y = 110 + 190 * i
        draw.text((64, y), name, font=font, fill="#233344")
        draw.rectangle((64, y + 52, 64 + 4 * value, y + 105), fill=color)
        draw.text((88 + 4 * value, y + 58), f"{value} ms", font=font, fill="#233344")
    buf = BytesIO()
    image.save(buf, "PNG")
    return buf.getvalue()


def report(png):
    doc = Document()
    doc.add_heading("Итоги квартала по кэшу API", 0)
    doc.add_paragraph("На первой странице время ответа сократилось со 180 до 3 мс. Все замеры вымышлены.")
    doc.add_heading("Замеры", 1)
    table = doc.add_table(rows=0, cols=3)
    table.style = "Table Grid"
    for values in [("Страница", "Без кэша, мс", "С кэшем, мс"), *ROWS[:5]]:
        for cell, value in zip(table.add_row().cells, values):
            cell.text = str(value)
    doc.add_picture(BytesIO(png), width=Inches(6))
    doc.add_page_break()
    doc.add_heading("Как проверить результат", 1)
    for step in ["Очистить кэш.", "Открыть список заказов дважды.", "Сравнить время первого и повторного запроса."]:
        doc.add_paragraph(step, "List Bullet")
    return office(doc)


def presentation(png):
    deck = Presentation()
    title = deck.slides.add_slide(deck.slide_layouts[0])
    title.shapes.title.text = "Кэш ответов API"
    title.placeholders[1].text = "Итоги за квартал · учебный пример"
    body = deck.slides.add_slide(deck.slide_layouts[1])
    body.shapes.title.text = "Что изменилось"
    body.placeholders[1].text = "\n".join([
        "Повторный запрос — 3 мс вместо 180", "Нагрузка на базу −42 %",
        "Срок хранения записи — 30 с", "Сброс кэша при изменении заказа",
    ])
    graph = deck.slides.add_slide(deck.slide_layouts[5])
    graph.shapes.title.text = "График задержек"
    graph.shapes.add_picture(BytesIO(png), Inches(1), Inches(1.8), width=Inches(8))
    return office(deck)


def pdf():
    # Five searchable pages of ASCII tables using a built-in PDF font.
    objects = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>"]
    pages = []
    for start in range(0, len(ROWS), 12):
        lines = ["Page    First request    With cache    Saved", ""]
        lines.extend(f"{p:4}    {b:10} ms    {a:7} ms    {b-a:2} ms" for p, b, a in ROWS[start:start+12])
        content = f"BT /F1 20 Tf 64 715 Td (GET /orders - sample {start // 12 + 1}) Tj /F1 13 Tf 32 TL\n"
        content += "".join(f"({line}) '\n" for line in lines) + "ET\n"
        pages.append(f"{len(objects) + 1} 0 R")
        objects.append("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                       f"/Resources << /Font << /F1 3 0 R >> >> /Contents {len(objects) + 2} 0 R >>")
        objects.append(f"<< /Length {len(content)} >>\nstream\n{content}endstream")
    objects[1] = f"<< /Type /Pages /Kids [{' '.join(pages)}] /Count {len(pages)} >>"
    out = "%PDF-1.4\n"
    refs = ["0000000000 65535 f "]
    for i, obj in enumerate(objects, 1):
        refs.append(f"{len(out):010} 00000 n ")
        out += f"{i} 0 obj\n{obj}\nendobj\n"
    offset = len(out)
    out += f"xref\n0 {len(refs)}\n" + "\n".join(refs) + "\n"
    out += f"trailer\n<< /Size {len(refs)} /Root 1 0 R >>\nstartxref\n{offset}\n%%EOF\n"
    return out.encode("ascii")


def database():
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript("""
            CREATE TABLE orders(id INTEGER PRIMARY KEY, client TEXT, total REAL, created TEXT, note TEXT);
            CREATE TABLE clients(id INTEGER PRIMARY KEY, name TEXT, city TEXT);
        """)
        clients = [(i, f"Клиент {i}", f"Город {i}") for i in range(1, 4)]
        db.executemany("INSERT INTO clients VALUES(?,?,?)", clients)
        db.executemany("INSERT INTO orders VALUES(?,?,?,?,?)", (
            (i + 1, clients[i % 3][1], 100 + i * 7919 % 9000, f"2026-12-{1 + i % 28:02}", None if i % 7 else "срочно")
            for i in range(1234)
        ))
        db.commit()
        return db.serialize()


def main():
    png = chart()
    data = "page,first_ms,cached_ms\n" + "".join(f"{p},{b},{a}\n" for p, b, a in ROWS)
    examples = {
        "Замеры кэша.xlsx": spreadsheet(),
        "Итоги квартала.docx": report(png),
        "Кэш — итоги.pptx": presentation(png),
        "Отчёт кэша.pdf": pdf(),
        "магазин.db": database(),
        "Архив отчёта.zip": archive({
            "отчёт/README.md": "# Кэш API\nУчебные замеры задержки в миллисекундах.\n",
            "отчёт/данные/замеры.csv": data,
            "отчёт/картинки/график.png": png,
            "отчёт/настройки.json": '{"ttl": 30}\n',
        }),
    }
    with TemporaryDirectory(dir=DEST) as temp:
        for name, payload in examples.items():
            target = Path(temp) / name
            target.write_bytes(payload)
            target.replace(DEST / name)


if __name__ == "__main__":
    main()
