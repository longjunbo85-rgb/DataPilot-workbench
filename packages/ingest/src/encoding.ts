/**
 * 文本编码识别：优先 UTF-8（去 BOM），失败后回退 GB18030。
 * 解析结果显式记录编码，用于原始值追溯与导出。
 */
export interface DecodedText {
  text: string;
  encoding: 'utf-8' | 'gb18030';
  bom: boolean;
}

const UTF8_BOM = [0xef, 0xbb, 0xbf];

function hasUtf8Bom(buffer: Buffer): boolean {
  return (
    buffer.length >= 3 &&
    buffer[0] === UTF8_BOM[0] &&
    buffer[1] === UTF8_BOM[1] &&
    buffer[2] === UTF8_BOM[2]
  );
}

export function decodeText(buffer: Buffer): DecodedText {
  const bom = hasUtf8Bom(buffer);
  const body = bom ? buffer.subarray(3) : buffer;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    return { text, encoding: 'utf-8', bom };
  } catch {
    const text = new TextDecoder('gb18030').decode(body);
    return { text, encoding: 'gb18030', bom: false };
  }
}
