// Минимальный PDF-писатель без внешних зависимостей.
// Зачем свой: приложению нужен ровно один документ — записка с кириллицей и
// таблицами, — а любая библиотека тянет установку пакетов на публикации.
// Здесь используется встроенный TTF (Identity-H, CIDFontType2) и сжатие zlib
// из стандартной библиотеки Node, поэтому npm install для PDF не нужен.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { deflateSync } from "node:zlib";

const u16 = (buffer, offset) => buffer.readUInt16BE(offset);
const u32 = (buffer, offset) => buffer.readUInt32BE(offset);

function readTables(buffer) {
  const tables = new Map();
  const count = u16(buffer, 4);
  for (let index = 0; index < count; index += 1) {
    const offset = 12 + index * 16;
    const tag = buffer.toString("latin1", offset, offset + 4);
    tables.set(tag, { offset: u32(buffer, offset + 8), length: u32(buffer, offset + 12) });
  }
  return tables;
}

// cmap формата 4 — основная для латиницы и кириллицы.
function parseCmap(buffer, offset) {
  const map = new Map();
  const subtableCount = u16(buffer, offset + 2);
  let subtable = 0;
  for (let index = 0; index < subtableCount; index += 1) {
    const record = offset + 4 + index * 8;
    const platform = u16(buffer, record);
    const encoding = u16(buffer, record + 2);
    if (platform === 3 && (encoding === 1 || encoding === 10)) {
      subtable = offset + u32(buffer, record + 4);
      break;
    }
  }
  if (!subtable) return map;
  const format = u16(buffer, subtable);
  if (format !== 4) return map;

  const segCount = u16(buffer, subtable + 6) / 2;
  const endOffset = subtable + 14;
  const startOffset = endOffset + segCount * 2 + 2;
  const deltaOffset = startOffset + segCount * 2;
  const rangeOffset = deltaOffset + segCount * 2;

  for (let segment = 0; segment < segCount; segment += 1) {
    const end = u16(buffer, endOffset + segment * 2);
    const start = u16(buffer, startOffset + segment * 2);
    const delta = buffer.readInt16BE(deltaOffset + segment * 2);
    const range = u16(buffer, rangeOffset + segment * 2);
    for (let code = start; code <= end && code !== 0xffff; code += 1) {
      let glyph;
      if (range === 0) {
        glyph = (code + delta) & 0xffff;
      } else {
        const glyphOffset = rangeOffset + segment * 2 + range + (code - start) * 2;
        if (glyphOffset + 1 >= buffer.length) continue;
        glyph = u16(buffer, glyphOffset);
        if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
      }
      if (glyph) map.set(code, glyph);
    }
  }
  return map;
}

function loadFont(file) {
  const buffer = readFileSync(file);
  const tables = readTables(buffer);
  const head = tables.get("head").offset;
  const hhea = tables.get("hhea").offset;
  const unitsPerEm = u16(buffer, head + 18);
  const ascender = buffer.readInt16BE(hhea + 4);
  const descender = buffer.readInt16BE(hhea + 6);
  const metricsCount = u16(buffer, hhea + 34);
  const hmtx = tables.get("hmtx").offset;
  const cmap = parseCmap(buffer, tables.get("cmap").offset);

  const advances = (glyphId) => {
    const index = Math.min(glyphId, metricsCount - 1);
    return u16(buffer, hmtx + index * 4);
  };

  const glyphCache = new Map();
  const glyphFor = (code) => {
    if (glyphCache.has(code)) return glyphCache.get(code);
    const glyph = cmap.get(code) ?? 0;
    glyphCache.set(code, glyph);
    return glyph;
  };

  return { file, buffer, unitsPerEm, ascender, descender, glyphFor, advances, cmap };
}

const colorOp = (rgb, stroke) =>
  `${rgb.map((value) => (value / 255).toFixed(3)).join(" ")} ${stroke ? "RG" : "rg"}`;

export class PdfDoc {
  /**
   * @param {{width:number, height:number, fonts: Record<string,string>}} options
   */
  constructor({ width, height, fonts }) {
    this.width = width;
    this.height = height;
    this.fontList = Object.entries(fonts).map(([name, file], index) => ({
      name,
      font: loadFont(file),
      ref: `F${index + 1}`,
      base: basename(file).replace(/\.[^.]+$/, "").replace(/[^\w-]/g, ""),
    }));
    this.fontByName = new Map(this.fontList.map((entry) => [entry.name, entry]));
    this.pages = [];
    this.index = 0;
    this.usedGlyphs = new Map(this.fontList.map((entry) => [entry.name, new Map()]));
    this.addPage();
  }

  addPage() {
    this.pages.push([]);
    this.index = this.pages.length - 1;
    return this.index;
  }

  get current() {
    return this.pages[this.index];
  }

  /** Переключить вывод на готовую страницу (нужно для колонтитулов). */
  usePage(index) {
    this.index = Math.max(0, Math.min(index, this.pages.length - 1));
  }

  measure(text, size, fontName = "regular") {
    const entry = this.fontByName.get(fontName) ?? this.fontList[0];
    let total = 0;
    for (const char of String(text)) {
      total += entry.font.advances(entry.font.glyphFor(char.codePointAt(0)));
    }
    return (total / entry.font.unitsPerEm) * size;
  }

  wrap(text, size, maxWidth, fontName = "regular") {
    const lines = [];
    for (const paragraph of String(text).split("\n")) {
      const words = paragraph.split(/\s+/).filter(Boolean);
      let line = "";
      for (const word of words) {
        const candidate = line ? `${line} ${word}` : word;
        if (this.measure(candidate, size, fontName) <= maxWidth || !line) {
          line = candidate;
        } else {
          lines.push(line);
          line = word;
        }
      }
      lines.push(line);
    }
    return lines;
  }

  /** y — верх строки в системе координат «сверху вниз». */
  text(text, x, y, { size = 9.5, font = "regular", color = [25, 22, 18] } = {}) {
    const entry = this.fontByName.get(font) ?? this.fontList[0];
    const used = this.usedGlyphs.get(entry.name);
    let hex = "";
    for (const char of String(text)) {
      const code = char.codePointAt(0);
      const glyph = entry.font.glyphFor(code);
      hex += glyph.toString(16).padStart(4, "0");
      if (glyph && !used.has(glyph)) used.set(glyph, code);
    }
    if (!hex) return;
    const baseline = this.height - (y + entry.font.ascender * (size / entry.font.unitsPerEm));
    this.current.push(
      `BT ${colorOp(color, false)} /${entry.ref} ${size.toFixed(2)} Tf 1 0 0 1 ${x.toFixed(2)} ${baseline.toFixed(2)} Tm <${hex}> Tj ET`,
    );
  }

  rect(x, y, width, height, { fill = [0, 0, 0] } = {}) {
    const bottom = this.height - y - height;
    this.current.push(`${colorOp(fill, false)} ${x.toFixed(2)} ${bottom.toFixed(2)} ${width.toFixed(2)} ${height.toFixed(2)} re f`);
  }

  line(x1, y1, x2, y2, { color = [200, 200, 200], width = 0.7 } = {}) {
    this.current.push(
      `${colorOp(color, true)} ${width} w ${x1.toFixed(2)} ${(this.height - y1).toFixed(2)} m ${x2.toFixed(2)} ${(this.height - y2).toFixed(2)} l S`,
    );
  }

  toUnicodeCMap(entry) {
    const pairs = [...this.usedGlyphs.get(entry.name).entries()].map(([glyph, code]) => {
      const utf16 = Buffer.from(String.fromCodePoint(code), "utf16le").swap16().toString("hex").toUpperCase();
      return `<${glyph.toString(16).padStart(4, "0")}> <${utf16}>`;
    });
    // Спецификация разрешает не более 100 записей в одном блоке bfchar.
    // Обрезать карту нельзя: всё, что в неё не попало, читатель PDF трактует
    // как CID-в-качестве-символа, и копирование даёт мусор. Поэтому блоки
    // нарезаются, а карта остаётся полной.
    const blocks = [];
    for (let index = 0; index < pairs.length; index += 100) {
      const chunk = pairs.slice(index, index + 100);
      blocks.push(`${chunk.length} beginbfchar`, ...chunk, "endbfchar");
    }
    return [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin begincmap",
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
      "/CMapName /Adobe-Identity-UCS def",
      "/CMapType 2 def",
      "1 begincodespacerange <0000> <FFFF> endcodespacerange",
      ...blocks,
      "endcmap CMapName currentdict /CMap defineresource pop end end",
    ].join("\n");
  }

  toBuffer() {
    const pageCount = this.pages.length;
    const fontBase = 3 + pageCount * 2;
    const fontSlots = this.fontList.map((entry, index) => ({
      ...entry,
      ids: {
        type0: fontBase + index * 5,
        cid: fontBase + index * 5 + 1,
        descriptor: fontBase + index * 5 + 2,
        file: fontBase + index * 5 + 3,
        toUnicode: fontBase + index * 5 + 4,
      },
    }));

    const objects = [];
    const put = (body) => {
      objects.push(body);
      return objects.length;
    };
    const stream = (dict, data) => {
      const compressed = deflateSync(data);
      return { dict: `${dict} /Length ${compressed.length} /Filter /FlateDecode`, data: compressed };
    };

    put("<< /Type /Catalog /Pages 2 0 R >>");
    const kids = this.pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ");
    put(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);

    this.pages.forEach((operations, index) => {
      const contentId = 3 + index * 2;
      const pageId = 4 + index * 2;
      const resources = fontSlots.map((entry) => `/${entry.ref} ${entry.ids.type0} 0 R`).join(" ");
      put(
        stream(
          "",
          Buffer.from(operations.join("\n"), "latin1"),
        ),
      );
      put(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.width.toFixed(2)} ${this.height.toFixed(2)}] ` +
          `/Resources << /Font << ${resources} >> >> /Contents ${contentId} 0 R >>`,
      );
      void pageId;
    });

    for (const entry of fontSlots) {
      const { font } = entry;
      const usedGlyphs = [...this.usedGlyphs.get(entry.name).keys()].sort((a, b) => a - b);
      const widths = [];
      let start = null;
      let run = [];
      for (const glyph of usedGlyphs) {
        const value = Math.round((font.advances(glyph) / font.unitsPerEm) * 1000);
        if (start === null) {
          start = glyph;
          run = [value];
        } else if (glyph === start + run.length) {
          run.push(value);
        } else {
          widths.push(`${start} [${run.join(" ")}]`);
          start = glyph;
          run = [value];
        }
      }
      if (start !== null) widths.push(`${start} [${run.join(" ")}]`);

      const base = entry.base || "EmbeddedFont";
      put(`<< /Type /Font /Subtype /Type0 /BaseFont /${base} /Encoding /Identity-H /DescendantFonts [${entry.ids.cid} 0 R] /ToUnicode ${entry.ids.toUnicode} 0 R >>`);
      put(
        `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${base} ` +
          `/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> ` +
          `/FontDescriptor ${entry.ids.descriptor} 0 R /DW 600 /W [${widths.join(" ")}] /CIDToGIDMap /Identity >>`,
      );
      put(
        `<< /Type /FontDescriptor /FontName /${base} /Flags 32 ` +
          `/FontBBox [0 ${Math.round((font.descender / font.unitsPerEm) * 1000)} 1000 ${Math.round((font.ascender / font.unitsPerEm) * 1000)}] ` +
          `/ItalicAngle 0 /Ascent ${Math.round((font.ascender / font.unitsPerEm) * 1000)} ` +
          `/Descent ${Math.round((font.descender / font.unitsPerEm) * 1000)} /CapHeight 700 /StemV 80 ` +
          `/FontFile2 ${entry.ids.file} 0 R >>`,
      );
      put(stream("", font.buffer));
      put(stream("", Buffer.from(this.toUnicodeCMap(entry), "latin1")));
    }

    const chunks = [];
    let length = 0;
    const push = (data) => {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, "latin1");
      chunks.push(buffer);
      length += buffer.length;
    };
    push("%PDF-1.7\n%\u00e2\u00e3\u00cf\u00d3\n");
    const offsets = [0];
    objects.forEach((object, index) => {
      offsets.push(length);
      if (typeof object === "string") {
        push(`${index + 1} 0 obj\n${object}\nendobj\n`);
      } else {
        push(`${index + 1} 0 obj\n<< ${object.dict} >>\nstream\n`);
        push(object.data);
        push("\nendstream\nendobj\n");
      }
    });
    const xrefOffset = length;
    const xref = [`xref\n0 ${objects.length + 1}\n`, "0000000000 65535 f \n"];
    for (let index = 1; index <= objects.length; index += 1) {
      xref.push(`${String(offsets[index]).padStart(10, "0")} 00000 n \n`);
    }
    push(xref.join(""));
    push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
    return Buffer.concat(chunks);
  }
}
