import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, writeSync } from 'node:fs';

/**
 * 规范化行存储：NDJSON + 稀疏字节偏移索引。
 * 写入按分片序号顺序进行，因此同一逻辑输入无论被拆成 1/2/8 片，
 * 生成的行内容与内容哈希一致（源坐标除外）。
 */

export interface NormalizedRowRecord {
  /** 逻辑表内全局记录号（1 起）。 */
  n: number;
  /** 物理分片序号（0 起，按文件名显式分片号或确认顺序排序）。 */
  p: number;
  /** 物理源记录号（CSV 物理行 / XLSX 行号）。 */
  s: number;
  /** 字段原始值，键为 stableKey。 */
  r: Record<string, string>;
  /** 解析失败码，仅失败字段存在。 */
  e?: Record<string, string>;
}

export interface RejectRecord {
  p: number;
  s: number;
  reason: string;
  detail: string;
  raw: string;
}

export interface WrittenRowStore {
  rowCount: number;
  byteLength: number;
  /** 存储文件字节哈希。 */
  sha256: string;
  /** 业务内容哈希：只包含字段值与解析错误码，不含源坐标，用于分片等价校验。 */
  contentHash: string;
  offsets: number[];
  interval: number;
}

export interface RowStoreIndex {
  interval: number;
  rowCount: number;
  offsets: number[];
}

const DEFAULT_INTERVAL = 256;

export class RowStoreWriter {
  private fd: number | null;
  private pending = '';
  private readonly hash = createHash('sha256');
  private readonly businessHash = createHash('sha256');
  private readonly offsets: number[] = [];
  private bytes = 0;
  private rows = 0;

  constructor(
    filePath: string,
    private readonly interval = DEFAULT_INTERVAL
  ) {
    this.fd = openSync(filePath, 'w');
  }

  write(record: NormalizedRowRecord): void {
    if (this.rows % this.interval === 0) {
      this.offsets.push(this.bytes);
    }
    const line = `${JSON.stringify(record)}\n`;
    this.pending += line;
    this.bytes += Buffer.byteLength(line, 'utf8');
    this.rows += 1;
    this.businessHash.update(`${JSON.stringify({ r: record.r, e: record.e ?? null })}\n`, 'utf8');
    if (this.pending.length >= 512 * 1024) {
      this.flush();
    }
  }

  private flush(): void {
    if (this.pending.length === 0) {
      return;
    }
    const buffer = Buffer.from(this.pending, 'utf8');
    if (this.fd === null) throw new Error('规范化行文件已关闭');
    if (writeSync(this.fd, buffer) !== buffer.byteLength) throw new Error('规范化行文件未完整写入');
    this.hash.update(buffer);
    this.pending = '';
  }

  /** 中止写入时关闭本次文件；调用方须先确认未提交再清理目录。 */
  abort(): void {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    closeSync(fd);
  }

  finish(): WrittenRowStore {
    try {
      this.flush();
    } finally {
      this.abort();
    }
    return {
      rowCount: this.rows,
      byteLength: this.bytes,
      sha256: this.hash.digest('hex'),
      contentHash: this.businessHash.digest('hex'),
      offsets: this.offsets,
      interval: this.interval
    };
  }
}

export class RejectWriter {
  private readonly lines: string[] = [];

  add(record: RejectRecord): void {
    this.lines.push(JSON.stringify(record));
  }

  get count(): number {
    return this.lines.length;
  }

  serialize(): string {
    return this.lines.length === 0 ? '' : `${this.lines.join('\n')}\n`;
  }
}

function parseIndex(raw: string): RowStoreIndex {
  const parsed = JSON.parse(raw) as Partial<RowStoreIndex>;
  return {
    interval: typeof parsed.interval === 'number' && parsed.interval > 0 ? parsed.interval : DEFAULT_INTERVAL,
    rowCount: typeof parsed.rowCount === 'number' ? parsed.rowCount : 0,
    offsets: Array.isArray(parsed.offsets) ? parsed.offsets.filter((value) => typeof value === 'number') : []
  };
}

export function readRowStoreIndex(indexPath: string): RowStoreIndex {
  return parseIndex(readFileSync(indexPath, 'utf8'));
}

export function readRowPage(
  rowsPath: string,
  index: RowStoreIndex,
  offset: number,
  limit: number
): { items: NormalizedRowRecord[]; hasMore: boolean } {
  if (index.rowCount === 0 || offset >= index.rowCount) {
    return { items: [], hasMore: false };
  }
  const slot = Math.floor(offset / index.interval);
  const start = index.offsets[slot] ?? 0;
  const skip = offset - slot * index.interval;
  const fd = openSync(rowsPath, 'r');
  try {
    const chunkSize = 256 * 1024;
    const buffer = Buffer.alloc(chunkSize);
    let position = start;
    let text = '';
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const items: NormalizedRowRecord[] = [];
    let consumed = 0;
    let exhausted = false;
    while (items.length <= limit && !exhausted) {
      const read = readSync(fd, buffer, 0, chunkSize, position);
      if (read <= 0) {
        decoder.decode();
        break;
      }
      position += read;
      text += decoder.decode(buffer.subarray(0, read), { stream: true });
      let newline = text.indexOf('\n');
      while (newline >= 0) {
        const line = text.slice(0, newline);
        text = text.slice(newline + 1);
        if (line.length > 0) {
          if (consumed >= skip) {
            items.push(JSON.parse(line) as NormalizedRowRecord);
            if (items.length > limit) {
              exhausted = true;
              break;
            }
          }
          consumed += 1;
        }
        newline = text.indexOf('\n');
      }
    }
    return { items: items.slice(0, limit), hasMore: items.length > limit };
  } finally {
    closeSync(fd);
  }
}

/** 顺序扫描全部行；不把整个文件读入内存。 */
export function iterateRowStore(rowsPath: string, onRow: (row: NormalizedRowRecord) => void): number {  const fd = openSync(rowsPath, 'r');
  try {
    const chunkSize = 1024 * 1024;
    const buffer = Buffer.alloc(chunkSize);
    let position = 0;
    let text = '';
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let count = 0;
    for (;;) {
      const read = readSync(fd, buffer, 0, chunkSize, position);
      if (read <= 0) {
        break;
      }
      position += read;
      text += decoder.decode(buffer.subarray(0, read), { stream: true });
      let newline = text.indexOf('\n');
      while (newline >= 0) {
        const line = text.slice(0, newline);
        text = text.slice(newline + 1);
        if (line.length > 0) {
          onRow(JSON.parse(line) as NormalizedRowRecord);
          count += 1;
        }
        newline = text.indexOf('\n');
      }
    }
    text += decoder.decode();
    if (text.trim().length > 0) {
      onRow(JSON.parse(text) as NormalizedRowRecord);
      count += 1;
    }
    return count;
  } finally {
    closeSync(fd);
  }
}

/**
 * 异步分块扫描：每块后让出事件循环，使取消请求与进度轮询可以生效。
 * 仍然逐块解析，不把整个文件读入内存。
 */
export async function* iterateRowStoreChunks(
  rowsPath: string,
  chunkBytes = 512 * 1024
): AsyncGenerator<NormalizedRowRecord[]> {
  const fd = openSync(rowsPath, 'r');
  try {
    const buffer = Buffer.alloc(chunkBytes);
    let position = 0;
    let text = '';
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    for (;;) {
      const read = readSync(fd, buffer, 0, chunkBytes, position);
      if (read <= 0) {
        break;
      }
      position += read;
      text += decoder.decode(buffer.subarray(0, read), { stream: true });
      const records: NormalizedRowRecord[] = [];
      let newline = text.indexOf('\n');
      while (newline >= 0) {
        const line = text.slice(0, newline);
        text = text.slice(newline + 1);
        if (line.length > 0) {
          records.push(JSON.parse(line) as NormalizedRowRecord);
        }
        newline = text.indexOf('\n');
      }
      if (records.length > 0) {
        yield records;
      }
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    text += decoder.decode();
    if (text.trim().length > 0) {
      yield [JSON.parse(text) as NormalizedRowRecord];
    }
  } finally {
    closeSync(fd);
  }
}
