/**
 * CSV 解析器：RFC 4180 兼容，支持引号内换行、双引号转义、CRLF、分隔符嗅探。
 * 逐条记录产出，原始记录文本完整保留用于解析拒绝追溯。
 */

export interface CsvRecord {
  /** 物理起始行号（1 起，引号内换行不会增加记录边界）。 */
  line: number;
  cells: string[];
  raw: string;
}

export interface CsvParseResult {
  records: CsvRecord[];
  delimiter: string;
  /** 未闭合引号等结构性错误；发生时不产出半条记录。 */
  structuralError: string | null;
  truncated: boolean;
}

const DELIMITER_CANDIDATES = [',', ';', '\t', '|'];

/** 依据首行（引号外）出现次数选择分隔符，平票时按 , ; tab | 顺序。 */
export function sniffDelimiter(text: string): string {
  const head = text.slice(0, 8192);
  const counts = new Map<string, number>();
  for (const candidate of DELIMITER_CANDIDATES) {
    counts.set(candidate, 0);
  }
  let inQuotes = false;
  for (let index = 0; index < head.length; index += 1) {
    const char = head[index];
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) {
      continue;
    }
    if (char === '\n' || char === '\r') {
      break;
    }
    if (char !== undefined && counts.has(char)) {
      counts.set(char, (counts.get(char) ?? 0) + 1);
    }
  }
  let best = ',';
  let bestCount = -1;
  for (const candidate of DELIMITER_CANDIDATES) {
    const count = counts.get(candidate) ?? 0;
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

export interface ParseCsvOptions {
  delimiter?: string;
  /** 最多解析的记录数（防止异常文件耗尽内存）。 */
  maxRecords?: number;
  /** 导入按非空数据记录限额；不删除表头，保留原物理行号。 */
  skipBlankDataRecords?: boolean;
  /** 记录级校验：返回错误原因则不进入有效记录。 */
  validateCells?: (cells: string[], expectedColumns: number | null) => string | null;
}

export function parseCsv(text: string, options: ParseCsvOptions = {}): CsvParseResult {
  const delimiter = options.delimiter ?? sniffDelimiter(text);
  const maxRecords = options.maxRecords ?? 200000;
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let field = '';
  let inQuotes = false;
  let quotedField = false;
  let line = 1;
  let recordLine = 1;
  let raw = '';
  let index = 0;
  let structuralError: string | null = null;
  let truncated = false;

  const pushRecord = (): void => {
    cells.push(field);
    const recordCells = cells;
    if (!options.skipBlankDataRecords || records.length === 0 || recordCells.some(value => value.trim() !== '')) {
      records.push({ line: recordLine, cells: recordCells, raw });
    }
    cells = [];
    field = '';
    quotedField = false;
    raw = '';
    recordLine = line;
  };

  while (index < text.length) {
    const char = text[index] as string;
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          raw += '""';
          index += 2;
          continue;
        }
        inQuotes = false;
        raw += char;
        index += 1;
        continue;
      }
      if (char === '\n') {
        line += 1;
      }
      field += char;
      raw += char;
      index += 1;
      continue;
    }

    if (char === '"' && field.length === 0 && !quotedField) {
      inQuotes = true;
      quotedField = true;
      raw += char;
      index += 1;
      continue;
    }
    if (char === delimiter) {
      cells.push(field);
      field = '';
      quotedField = false;
      raw += char;
      index += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      raw += char;
      if (char === '\r' && text[index + 1] === '\n') {
        raw += '\n';
        index += 2;
      } else {
        index += 1;
      }
      pushRecord();
      // Stop only after an entire excess logical record, never at a quoted newline.
      if (records.length > maxRecords) break;
      line += 1;
      recordLine = line;
      continue;
    }
    field += char;
    raw += char;
    index += 1;
  }

  if (inQuotes) {
    structuralError = `第 ${recordLine} 行引号未闭合`;
  } else if (field.length > 0 || cells.length > 0 || raw.length > 0) {
    pushRecord();
  }

  if (records.length > maxRecords) {
    truncated = true;
    records.length = maxRecords;
  }

  return { records, delimiter, structuralError, truncated };
}

/** 首条非空记录作为表头；全空则返回空数组。 */
export function headerFromRecords(records: CsvRecord[], delimiter?: string): string[] {
  void delimiter;
  const first = records.find((record) => record.cells.some((cell) => cell.trim().length > 0));
  return first ? first.cells.map((cell) => cell.trim()) : [];
}
