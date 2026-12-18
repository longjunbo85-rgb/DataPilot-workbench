import AdmZip from 'adm-zip';
import { AppErrorLike } from './errors.js';

/**
 * 最小 XLSX 读取器：直接解析 OOXML，保留单元格原始文本。
 * 不使用会把数值转成 JavaScript Number 的第三方表格库，
 * 以保护大整数与前导零；日期按单元格样式识别后转为 ISO 文本。
 */

export interface XlsxSheetRef {
  name: string;
  path: string;
  hidden: boolean;
}

export interface XlsxRow {
  rowNumber: number;
  cells: string[];
  /** Only collected on an explicitly requested source-type inspection. */
  literalText?: Record<number, boolean>;
  /** P04-only evidence: exact numeric XML value, not formula/date/percent or custom display. */
  literalDecimal?: Record<number, boolean>;
}

export interface XlsxSheetData {
  name: string;
  rows: XlsxRow[];
  truncated: boolean;
}

interface CellXf {
  numFmtId: number;
  isDate: boolean;
  dateOnly: boolean;
  plainDecimal: boolean;
}

const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 96 * 1024 * 1024;
const MAX_DATA_ROWS = 200000;

function fail(message: string, code = 'PARSE_FAILED'): never {
  throw new AppErrorLike(code, message);
}

function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_match, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function readAttr(tag: string, name: string): string | null {
  const pattern = new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`);
  const match = pattern.exec(tag);
  if (!match) {
    return null;
  }
  return unescapeXml(match[2] ?? match[3] ?? '');
}

function columnIndex(reference: string): number {
  const letters = /^[A-Za-z]+/.exec(reference)?.[0] ?? 'A';
  let index = 0;
  for (const char of letters.toUpperCase()) {
    index = index * 26 + (char.charCodeAt(0) - 64);
  }
  return index - 1;
}

function stripTags(xml: string): string {
  return xml.replace(/<[^>]+>/g, '');
}

function parseTextRuns(xml: string): string {
  const parts: string[] = [];
  const pattern = /<t[^>]*>([\s\S]*?)<\/t>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    parts.push(unescapeXml(match[1] ?? ''));
  }
  return parts.join('');
}

function openZip(buffer: Buffer): AdmZip {
  try {
    return new AdmZip(buffer);
  } catch {
    fail('XLSX 文件不是合法的 ZIP 容器');
  }
}

function readEntry(zip: AdmZip, entryPath: string, budget: { total: number }): string {
  const entry = zip
    .getEntries()
    .find((candidate) => candidate.entryName.replace(/^\//, '') === entryPath.replace(/^\//, ''));
  if (!entry) {
    fail(`XLSX 缺少必要条目：${entryPath}`);
  }
  const size = entry.header.size;
  if (size > MAX_ENTRY_BYTES) {
    fail('XLSX 单个条目解压后超过 32 MiB，拒绝解析');
  }
  budget.total += size;
  if (budget.total > MAX_TOTAL_BYTES) {
    fail('XLSX 解压总量超过 96 MiB，拒绝解析');
  }
  return entry.getData().toString('utf8');
}

function readWorkbookSheets(zip: AdmZip, budget: { total: number }): XlsxSheetRef[] {
  const workbook = readEntry(zip, 'xl/workbook.xml', budget);
  const rels = readEntry(zip, 'xl/_rels/workbook.xml.rels', budget);
  const relMap = new Map<string, string>();
  const relPattern = /<Relationship\b[^>]*\/?>/g;
  let relMatch: RegExpExecArray | null;
  while ((relMatch = relPattern.exec(rels)) !== null) {
    const tag = relMatch[0];
    const id = readAttr(tag, 'Id');
    const target = readAttr(tag, 'Target');
    if (id && target) {
      relMap.set(id, target.replace(/^\//, '').replace(/^\.\//, ''));
    }
  }

  const sheets: XlsxSheetRef[] = [];
  const sheetPattern = /<sheet\b[^>]*\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = sheetPattern.exec(workbook)) !== null) {
    const tag = match[0];
    const name = readAttr(tag, 'name');
    const rid = readAttr(tag, 'r:id');
    const state = readAttr(tag, 'state');
    if (!name || !rid) {
      continue;
    }
    const target = relMap.get(rid);
    if (!target) {
      continue;
    }
    const path = target.startsWith('xl/') ? target : `xl/${target}`;
    sheets.push({ name, path, hidden: state === 'hidden' || state === 'veryHidden' });
  }
  if (sheets.length === 0) {
    fail('XLSX 中没有可读取的工作表');
  }
  return sheets;
}

function readSharedStrings(zip: AdmZip, budget: { total: number }): string[] {
  const entry = zip
    .getEntries()
    .find((candidate) => candidate.entryName.replace(/^\//, '') === 'xl/sharedStrings.xml');
  if (!entry) {
    return [];
  }
  const xml = readEntry(zip, 'xl/sharedStrings.xml', budget);
  const strings: string[] = [];
  const pattern = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    strings.push(parseTextRuns(match[1] ?? ''));
  }
  return strings;
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

function readStyles(zip: AdmZip, budget: { total: number }): CellXf[] {
  const entries = zip.getEntries().map((entry) => entry.entryName.replace(/^\//, ''));
  if (!entries.includes('xl/styles.xml')) {
    return [];
  }
  const xml = readEntry(zip, 'xl/styles.xml', budget);
  const customFormats = new Map<number, string>();
  const numFmtPattern = /<numFmt\b[^>]*\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = numFmtPattern.exec(xml)) !== null) {
    const tag = match[0];
    const id = readAttr(tag, 'numFmtId');
    const code = readAttr(tag, 'formatCode');
    if (id && code) {
      customFormats.set(Number(id), code);
    }
  }
  // An inherited number format can change a bare numeric cell into a date or percentage.
  // Honor only known, simple built-in formats. Unknown/custom formatting is not evidence
  // of an amount. This classification does not change the original general XLSX reader.
  const allowed = (id: number) => [0, 1, 2, 3, 4].includes(id) && !customFormats.has(id);
  const styleBaseBlock = /<cellStyleXfs\b[^>]*>([\s\S]*?)<\/cellStyleXfs>/.exec(xml)?.[1] ?? '';
  const styleBases = Array.from(styleBaseBlock.matchAll(/<xf\b[^>]*\/?>/g), m => {
    const id = readAttr(m[0], 'numFmtId') ?? '0';
    return /^\d+$/.test(id) && allowed(Number(id));
  });
  const xfsBlock = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)?.[1] ?? '';
  const xfPattern = /<xf\b[^>]*\/?>/g;
  const xfs: CellXf[] = [];
  while ((match = xfPattern.exec(xfsBlock)) !== null) {
    const tag = match[0];
    const numFmtId = Number(readAttr(tag, 'numFmtId') ?? '0');
    const custom = customFormats.get(numFmtId) ?? '';
    const cleaned = custom
      .replace(/"[^"]*"/g, '')
      .replace(/\[[^\]]*\]/g, '')
      .toLowerCase();
    const isDate =
      BUILTIN_DATE_FORMATS.has(numFmtId) ||
      /[ymd]/.test(cleaned) ||
      /[hs]/.test(cleaned.replace(/[^a-z]/g, ''));
    const dateOnly = isDate && !/[hs]/.test(cleaned);
    const rawId = readAttr(tag, 'numFmtId') ?? '0';
    const baseId = readAttr(tag, 'xfId');
    const baseOk = baseId === null || (/^\d+$/.test(baseId) && styleBases[Number(baseId)] === true);
    xfs.push({ numFmtId, isDate, dateOnly,
      plainDecimal: /^\d+$/.test(rawId) && allowed(numFmtId) && !isDate && baseOk
    });
  }
  return xfs;
}

function excelSerialToIso(serial: number, dateOnly: boolean): string {
  const epoch = Date.UTC(1899, 11, 30);
  const ms = epoch + Math.round(serial * 86400000);
  const date = new Date(ms);
  const iso = date.toISOString();
  return dateOnly ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ');
}

function parseSheetRows(
  xml: string,
  shared: string[],
  styles: CellXf[],
  inspectColumns?: ReadonlySet<number>, maxDataRows = MAX_DATA_ROWS, noStyleTable = false
): { rows: XlsxRow[]; truncated: boolean } {
  const rows: XlsxRow[] = [];
  // Row/column number-format inheritance and conditional formatting are not resolved by
  // this lightweight reader. Do not certify a numeric value as a plain amount in that case.
  const columnFormat = !!inspectColumns && /<col\b[^>]*\sstyle\s*=/.test(xml);
  const conditionalFormat = !!inspectColumns && /<(?:[\w.-]+:)?conditionalFormatting\b/.test(xml);
  const rowPattern = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rowMatch: RegExpExecArray | null;
  let fallbackNumber = 0;
  let truncated = false;
  while ((rowMatch = rowPattern.exec(xml)) !== null) {
    const attrs = rowMatch[1] ?? '';
    const body = rowMatch[2] ?? '';
    const rowNumber = Number(readAttr(`<row ${attrs}>`, 'r') ?? String(fallbackNumber + 1));
    if (inspectColumns && (!Number.isSafeInteger(rowNumber) || rowNumber <= fallbackNumber || rowNumber > 1048576)) fail('工作表行号无法唯一定位');
    fallbackNumber = rowNumber;
    const cells: string[] = [];
    const literalText: Record<number, boolean> = {};
    const literalDecimal: Record<number, boolean> = {};
    const seen = inspectColumns ? new Set<number>() : null;
    const cellPattern = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellPattern.exec(body)) !== null) {
      const cellAttrs = cellMatch[1] ?? '';
      const cellBody = cellMatch[2] ?? '';
      const reference = readAttr(`<c ${cellAttrs}>`, 'r');
      const type = readAttr(`<c ${cellAttrs}>`, 't') ?? 'n';
      const styleIndex = Number(readAttr(`<c ${cellAttrs}>`, 's') ?? '0');
      const index = reference ? columnIndex(reference) : cells.length;
      if (seen) {
        if (reference && (!/^[a-zA-Z]{1,3}[1-9]\d*$/.test(reference) || Number(reference.replace(/^[a-zA-Z]+/, '')) !== rowNumber)) fail('工作表单元格坐标与原行不一致');
        if (!Number.isSafeInteger(index) || index < 0 || index >= 16384 || seen.has(index)) fail('工作表含无法唯一定位的单元格');
        seen.add(index);
      }
      let value = '';
      if (type === 's') {
        const sharedIndex = Number(stripTags(/<v>([\s\S]*?)<\/v>/.exec(cellBody)?.[1] ?? ''));
        value = shared[sharedIndex] ?? '';
      } else if (type === 'inlineStr') {
        value = parseTextRuns(cellBody);
      } else if (type === 'str' || type === 'e') {
        value = unescapeXml(stripTags(/<v>([\s\S]*?)<\/v>/.exec(cellBody)?.[1] ?? ''));
      } else if (type === 'b') {
        value = stripTags(/<v>([\s\S]*?)<\/v>/.exec(cellBody)?.[1] ?? '') === '1' ? 'true' : 'false';
      } else if (type === 'd') {
        value = unescapeXml(stripTags(/<v>([\s\S]*?)<\/v>/.exec(cellBody)?.[1] ?? ''));
      } else {
        const raw = unescapeXml(stripTags(/<v>([\s\S]*?)<\/v>/.exec(cellBody)?.[1] ?? ''));
        const xf = styles[styleIndex];
        if (raw.length > 0 && xf?.isDate && /^-?\d+(\.\d+)?$/.test(raw)) {
          value = excelSerialToIso(Number(raw), xf.dateOnly);
        } else {
          value = raw;
        }
      }
      while (!inspectColumns && cells.length < index) {
        cells.push('');
      }
      cells[index] = value;
      if (inspectColumns?.has(index)) {
        const formula = /<(?:[\w.-]+:)?f\b/.test(cellBody);
        const hasContent = /<(?:[\w.-]+:)?v\b/.test(cellBody) || value !== '';
        const ref = /<v>(\d+)<\/v>/.exec(cellBody)?.[1];
        const sharedOk = type === 's' && ref !== undefined && Number.isSafeInteger(Number(ref)) && Number(ref) < shared.length;
        const styleToken = readAttr('<c '+cellAttrs+'>', 's');
        const inherited = /\ss\s*=/.test(' '+attrs) || columnFormat;
        const formatKnown = styleToken === null && inherited ? false
          : styleToken === null && noStyleTable ? true
          : (styleToken === null || /^(?:0|[1-9]\d*)$/.test(styleToken)) && styles[styleIndex]?.plainDecimal === true;
        const rawDecimal = /^\s*<v>(-?(?:0|[1-9]\d*)(?:\.\d+)?)<\/v>\s*$/.exec(cellBody)?.[1];
        literalDecimal[index] = type === 'n' && !formula && !conditionalFormat && formatKnown
          && rawDecimal !== undefined && value === rawDecimal;
        literalText[index] = !formula && (type === 'inlineStr' || sharedOk || (type === 'n' && !hasContent));
      }
    }
    // Match CSV: header is separate, blanks do not count. Seeing the last
    // permitted row is not truncation; only a further nonempty record is.
    if (rows.length > 0 && cells.every(value => value.trim() === '') && !(inspectColumns && Object.values(literalText).includes(false))) continue;
    if (rows.length >= maxDataRows + 1) {
      truncated = true;
      break;
    }
    rows.push(inspectColumns ? { rowNumber, cells, literalText, literalDecimal } : { rowNumber, cells });
  }
  return { rows, truncated };
}

export function xlsxSheets(buffer: Buffer): XlsxSheetRef[] {
  const budget = { total: 0 };
  const zip = openZip(buffer);
  return readWorkbookSheets(zip, budget);
}

export function xlsxSheetHeader(
  buffer: Buffer,
  sheetName: string
): { header: string[]; rowCount: number } {
  const budget = { total: 0 };
  const zip = openZip(buffer);
  const sheets = readWorkbookSheets(zip, budget);
  const sheet = sheets.find((candidate) => candidate.name === sheetName);
  if (!sheet) {
    fail(`XLSX 中不存在工作表：${sheetName}`);
  }
  const xml = readEntry(zip, sheet.path, budget);
  const shared = readSharedStrings(zip, budget);
  const styles = readStyles(zip, budget);
  const { rows } = parseSheetRows(xml, shared, styles);
  const header = rows[0]?.cells.map((cell) => cell.trim()) ?? [];
  return { header, rowCount: Math.max(0, rows.length - 1) };
}

export function readXlsxSheet(buffer: Buffer, sheetName: string, inspectColumns?: ReadonlySet<number>, maxDataRows = MAX_DATA_ROWS): XlsxSheetData {
  const budget = { total: 0 };
  const zip = openZip(buffer);
  const sheets = readWorkbookSheets(zip, budget);
  const sheet = sheets.find((candidate) => candidate.name === sheetName);
  if (!sheet) {
    fail(`XLSX 中不存在工作表：${sheetName}`);
  }
  const xml = readEntry(zip, sheet.path, budget);
  const shared = readSharedStrings(zip, budget);
  const styles = readStyles(zip, budget);
  const { rows, truncated } = parseSheetRows(xml, shared, styles, inspectColumns, Math.min(MAX_DATA_ROWS,maxDataRows),
    !zip.getEntries().some(entry => entry.entryName.replace(/^\//,'') === 'xl/styles.xml'));
  return { name: sheet.name, rows, truncated };
}
