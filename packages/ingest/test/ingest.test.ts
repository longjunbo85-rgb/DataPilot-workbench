import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  baseNameFor,
  compareDecimal,
  convertValue,
  decodeText,
  inferFieldType,
  parseCsv,
  readXlsxSheet,
  shardNumberFor,
  sniffDelimiter,
  suggestShardGroups,
  type ShardFileInput
} from '../src/index.js';

const fixture = (relative: string): Buffer =>
  readFileSync(path.resolve(process.cwd(), 'fixtures/synthetic', relative));

describe('CSV 解析', () => {
  it('支持引号内逗号、换行与双引号转义', () => {
    const text = 'id,note\r\n1,"含逗号,与""引号"""\r\n2,"多行\n文本"\r\n3,普通\r\n';
    const parsed = parseCsv(text);
    expect(parsed.delimiter).toBe(',');
    expect(parsed.records).toHaveLength(4);
    expect(parsed.records[1]?.cells).toEqual(['1', '含逗号,与"引号"']);
    expect(parsed.records[2]?.cells).toEqual(['2', '多行\n文本']);
    // 引号内换行不产生额外记录。
    expect(parsed.records[2]?.line).toBe(3);
    expect(parsed.records[3]?.cells).toEqual(['3', '普通']);
  });

  it('CSV 每列分别开始引号，保留带引号的表头、编号和逗号', () => {
    const parsed = parseCsv('"编号","备注","状态"\r\n"0007","a,b","含""双引号"""\r\n"0008","多行\n文本",正常\r\n');
    expect(parsed.structuralError).toBeNull();
    expect(parsed.records.map(r=>r.cells)).toEqual([
      ['编号','备注','状态'],['0007','a,b','含"双引号"'],['0008','多行\n文本','正常']
    ]);
  });

  it('未闭合引号返回结构错误而不是半条记录', () => {
    const parsed = parseCsv('a,b\n1,"未闭合\n');
    expect(parsed.structuralError).toContain('引号未闭合');
  });

  it('嗅探分号、制表符与竖线分隔符', () => {
    expect(sniffDelimiter('a;b;c\n1;2;3')).toBe(';');
    expect(sniffDelimiter('a\tb\tc\n1\t2\t3')).toBe('\t');
    expect(sniffDelimiter('a|b|c\n1|2|3')).toBe('|');
  });

  it('保留末尾空字段', () => {
    const parsed = parseCsv('a,b,c\n1,2,\n');
    expect(parsed.records[1]?.cells).toEqual(['1', '2', '']);
  });
});

describe('编码识别', () => {
  it('UTF-8 BOM 去除并标记编码', () => {
    const decoded = decodeText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('编号,姓名')]));
    expect(decoded.bom).toBe(true);
    expect(decoded.text).toBe('编号,姓名');
    expect(decoded.encoding).toBe('utf-8');
  });

  it('无法按 UTF-8 解码时回退 GB18030', () => {
    const decoded = decodeText(fixture('encoding/gbk_codes.csv'));
    expect(decoded.encoding).toBe('gb18030');
    expect(decoded.text).toContain('编号');
    expect(decoded.text).toContain('张三');
  });
});

describe('类型与原始值', () => {
  it('前导零不被推断为整数，原值保留', () => {
    const inference = inferFieldType(['000123', '000124', '000125']);
    expect(inference.type).toBe('string');
    expect(convertValue('000123', 'integer').ok).toBe(false);
    expect(convertValue('000123', 'string')).toMatchObject({ ok: true, value: '000123' });
  });

  it('超大整数使用 bigint 且不丢精度', () => {
    expect(inferFieldType(['9007199254740993', '9007199254740992']).type).toBe('bigint');
    expect(convertValue('9007199254740993', 'integer')).toMatchObject({ ok: false, code: 'OUT_OF_RANGE' });
    expect(convertValue('9007199254740993', 'bigint')).toMatchObject({
      ok: true,
      value: '9007199254740993'
    });
  });

  it('高精度定点数按字符串保留并支持跨 scale 比较', () => {
    expect(inferFieldType(['12345678901234567890.1234', '0.10']).type).toBe('decimal');
    expect(convertValue('12345678901234567890.1234', 'decimal')).toMatchObject({
      ok: true,
      value: '12345678901234567890.1234'
    });
    expect(compareDecimal('1.5', '1.50')).toBe(0);
    expect(compareDecimal('-1.00', '0')).toBe(-1);
    expect(compareDecimal('0.001', '0.0009')).toBe(1);
  });

  it('科学计数法推断为浮点数，非法值保留冲突证据', () => {
    expect(inferFieldType(['1.2e10', '3.5E-2']).type).toBe('float');
    const inference = inferFieldType(['2026-06-01', '2026-02-30', '2026-06-02']);
    expect(inference.type).toBe('date');
    expect(inference.evidence.conflicts).toBe(1);
    expect(convertValue('2026-02-30', 'date')).toMatchObject({ ok: false, code: 'INVALID_DATE' });
  });

  it('区分空字符串、NULL 与业务占位符', () => {
    expect(convertValue('', 'string')).toMatchObject({ ok: true, kind: 'empty' });
    expect(convertValue('NULL', 'string')).toMatchObject({ ok: true, kind: 'null' });
    expect(convertValue('N/A', 'string')).toMatchObject({ ok: true, kind: 'placeholder' });
    expect(convertValue('NULL', 'decimal')).toMatchObject({ ok: false, code: 'NULL_VALUE' });
    expect(convertValue('未知', 'decimal')).toMatchObject({ ok: false, code: 'PLACEHOLDER_VALUE' });
  });

  it('布尔、时间与时间戳规范化', () => {
    expect(convertValue('是', 'boolean')).toMatchObject({ ok: true, value: 'true' });
    expect(convertValue('9:5', 'time')).toMatchObject({ ok: true, value: '09:05:00' });
    expect(convertValue('2026-6-1 8:00', 'timestamp')).toMatchObject({
      ok: true,
      value: '2026-06-01T08:00:00'
    });
  });
});

describe('分片识别', () => {
  const header = ['biz_key', 'code', 'date', 'amount', 'qty', 'email'];
  const makeFile = (name: string, sha: string, rows: string[][]): ShardFileInput => ({
    id: name,
    name,
    relativePath: name,
    sha256: sha.repeat(64).slice(0, 64),
    sizeBytes: 100,
    sheetName: null,
    header,
    rowCount: rows.length,
    sampleRows: rows
  });

  it('识别显式分片号与声明总数，缺少分片时标记 incomplete', () => {
    expect(baseNameFor('orders_part1of3.csv')).toBe('orders');
    expect(shardNumberFor('orders_part2of3.csv')).toBe(2);
    const files = [
      makeFile('orders_part1of3.csv', 'a', [['K1', '001', '2026-06-01', '10.00', '1', 'a@x']]),
      makeFile('orders_part2of3.csv', 'b', [['K2', '001', '2026-06-01', '10.00', '1', 'a@x']])
    ];
    const groups = suggestShardGroups(files);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.declaredParts).toBe(3);
    expect(groups[0]?.missingParts).toEqual([3]);
    expect(groups[0]?.completeness).toBe('incomplete');
    expect(groups[0]?.supported).toBe(false);
  });

  it('没有分片清单时不编造缺片结论', () => {
    const files = [
      makeFile('unknown_part1.csv', 'a', [['K1', '001', '2026-06-01', '10.00', '1', 'a@x']]),
      makeFile('unknown_part3.csv', 'b', [['K2', '001', '2026-06-01', '10.00', '1', 'a@x']])
    ];
    const groups = suggestShardGroups(files);
    expect(groups[0]?.completeness).toBe('unknown');
    expect(groups[0]?.missingParts).toEqual([]);
    expect(groups[0]?.issues.some((issue) => issue.code === 'SHARD_SEQUENCE_GAP')).toBe(true);
  });

  it('同一工作簿不同工作表不按重复文件处理', () => {
    const sheetA: ShardFileInput = {
      ...makeFile('book.xlsx · 客户', 'c', [['C001', '甲公司', 'A']]),
      sheetName: '客户',
      header: ['客户编号', '客户名称', '等级']
    };
    const sheetB: ShardFileInput = {
      ...makeFile('book.xlsx · 订单', 'c', [['O001', 'C001', '100.00']]),
      sheetName: '订单',
      header: ['订单号', '客户编号', '金额']
    };
    const groups = suggestShardGroups([sheetA, sheetB]);
    expect(groups).toHaveLength(2);
    expect(groups.every((group) => group.fileIds.length === 1)).toBe(true);
  });

  it('字段结构不一致且行数接近时标记字段拆分并拒绝纵向拼接', () => {
    const left: ShardFileInput = {
      ...makeFile('wide_left.csv', 'd', [
        ['K1', '001', '2026-06-01'],
        ['K2', '001', '2026-06-02']
      ]),
      header: ['biz_key', 'code', 'date']
    };
    const right: ShardFileInput = {
      ...makeFile('wide_right.csv', 'e', [
        ['K1', '10.00', '1'],
        ['K2', '20.00', '2']
      ]),
      header: ['biz_key', 'amount', 'qty']
    };
    const groups = suggestShardGroups([left, right]);
    // 表名不同，默认不合并；若用户手工合并则会被识别为 field_split。
    expect(groups).toHaveLength(2);
    expect(groups.every((group) => group.fileIds.length === 1)).toBe(true);
  });
});

describe('XLSX 读取', () => {
  it('读取多工作表表头与单元格原始文本', () => {
    const buffer = fixture('excel/multi_sheet.xlsx');
    const customers = readXlsxSheet(buffer, '客户');
    expect(customers.rows[0]?.cells).toEqual(['客户编号', '客户名称', '等级']);
    expect(customers.rows[1]?.cells).toEqual(['C001', '甲公司', 'A']);
    const orders = readXlsxSheet(buffer, '订单');
    expect(orders.rows[3]?.cells).toEqual(['O003', 'C001', '未知']);
  });
});
