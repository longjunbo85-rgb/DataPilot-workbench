import { createHash } from 'node:crypto';
import {
  isLocalDocumentId, KNOWLEDGE_DOCUMENT_LIMITS as limit, type DocumentRangePointer
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { isSensitiveFileName } from '../projects/storage.js';

export const documentInvalid=(message:string)=>new AppError(400,'VALIDATION_FAILED',message);
export const documentTooLarge=(message:string)=>new AppError(413,'VALIDATION_FAILED',message);
export const documentDigest=(raw:Uint8Array)=>createHash('sha256').update(raw).digest('hex');
export const missingDocument=()=>new AppError(404,'ROUTE_NOT_FOUND','本项目中找不到该文档、版本或行号。');
export const badStore=()=>new AppError(503,'STORAGE_UNAVAILABLE','本地文档库不可用。没有改动项目原库；请保留文档原件。');

export function decodeName(wire:unknown) {
  if(typeof wire!=='string' || wire.length>limit.filename*12) throw documentInvalid('请选择本地 TXT 或 Markdown 文件。');
  let name:string;
  try {name=decodeURIComponent(wire).normalize('NFC');}
  catch {throw documentInvalid('文件显示名称编码无效。');}
  if(!/\.(txt|md)$/i.test(name) || name.length>limit.filename || name!==name.trim() ||
      /^[.]/u.test(name) || /[<>:"/\\|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(name) ||
      isSensitiveFileName(name)) throw documentInvalid('只接受安全的 .txt 或 .md 文件名，不接收本机路径或凭据类文件。');
  return name;
}

export function parseDocument(raw:Uint8Array) {
  if(!raw.byteLength) throw documentInvalid('文件是空的。');
  if(raw.byteLength>limit.bytes) throw documentTooLarge('每个文档版本最多 64 KiB。');
  let text:string;
  try {text=new TextDecoder('utf-8',{fatal:true}).decode(raw);}
  catch {throw documentInvalid('文件不是有效 UTF-8。请以 UTF-8 另存后再导入。');}
  if(!text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(text)) {
    throw documentInvalid('文件为空，或含不支持的控制字符。只接受可核对行号的纯文本。');
  }
  const lines=text.replace(/\r\n?/g,'\n').split('\n');
  if(lines.at(-1)==='') lines.pop();
  if(lines.length>limit.lines || lines.some(l=>l.length>limit.lineLength)) {
    throw documentTooLarge('最多 1,200 行，每行最多 2,048 个字符。');
  }
  return lines;
}

const fold=(v:string)=>v.normalize('NFKC').toLowerCase();
export const documentNameKey=fold;
export function documentTerms(value:unknown) {
  if(typeof value!=='string' || value.length>limit.query || /[\p{Cc}\p{Cf}]/u.test(value)) {
    throw documentInvalid('检索文字最多 120 个字符，不支持控制字符。');
  }
  const terms=fold(value).trim().split(/\s+/u).filter(Boolean);
  if(terms.length>limit.terms) throw documentInvalid('使用空格分隔，不超过 6 个关键词。');
  if(!terms.length) throw documentInvalid('请输入至少一个检索词。');
  return [...new Set(terms)];
}

export function locateLine(lines:string[],terms:string[]) {
  for(const [i,raw] of lines.entries()){
    const text=fold(raw);
    if(!terms.every(t=>text.includes(t))) continue;
    const match=Math.min(...terms.map(t=>text.indexOf(t)));
    const chars=[...raw]; // excerpt only; citation uses unchanged full lines
    const approx=[...text.slice(0,match)].length;
    const start=Math.min(Math.max(0,approx-54),Math.max(0,chars.length-168));
    const end=start+168;
    return {line:i+1,excerpt:(start?'…':'')+chars.slice(start,end).join('')+(chars.length>end?'…':'')};
  }
  return null;
}

/** Labels are for display only. Separate ordinals prevent a cross-section
 * match even when two Markdown headings have exactly the same text. */
function sections(name:string,lines:string[]) {
  const markdown=/\.md$/i.test(name);
  let section:string|null=null,ordinal=0;
  let fence:{mark:string;length:number}|null=null;
  return lines.map(line=>{
    if(markdown) {
      const f=/^ {0,3}([~]{3,}|[\x60]{3,})(.*)$/u.exec(line);
      if(f) {
        const mark=f[1]!;
        if(!fence) {fence={mark:mark[0]!,length:mark.length};ordinal++;}
        else if(fence.mark===mark[0] && mark.length>=fence.length && !f[2]!.trim()) {fence=null;ordinal++;}
      } else if(!fence) {
        const h=/^ {0,3}#{1,6}(?:[ \t]+(.*))?$/u.exec(line);
        if(h) {
          const heading=(h[1]??'').replace(/[ \t]+#+[ \t]*$/u,'').trim();
          section=[...heading].slice(0,140).join('')||null;
          ordinal++;
        }
      }
    }
    return {section,ordinal};
  });
}

/** Plain text only; no Markdown rendering or interpretation. */
export function documentSection(name:string,lines:string[],at:number,to=at) {
  const parts=sections(name,lines.slice(0,to));
  return parts[at-1]?.ordinal===parts[to-1]?.ordinal?parts[at-1]?.section??null:null;
}

function passageExcerpt(raw:string,terms:string[],budget:number) {
  const chars=[...raw];
  if(chars.length<=budget)return raw;
  const text=fold(raw),indices=terms.map(t=>text.indexOf(t)).filter(n=>n>=0);
  const first=indices.length?[...text.slice(0,Math.min(...indices))].length:0;
  const start=Math.min(Math.max(0,first-Math.floor(budget/3)),chars.length-budget);
  return (start?'…':'')+chars.slice(start,start+budget).join('')+(start+budget<chars.length?'…':'');
}

/** Minimal, non-overlapping witnesses; at most three physical lines in one
 * Markdown section. A hard-wrapped word may straddle a line break. The raw
 * source is never rewritten: only the local matching view is normalized. */
export function locateRanges(name:string,lines:string[],terms:string[]) {
  const parts=sections(name,lines),normalized=lines.map(x=>fold(x).trim());
  const hits:{line:number;fromLine:number;toLine:number;section:string|null;excerpt:string}[]=[];
  let next=0;
  for(let end=0;end<lines.length && hits.length<=limit.hits;end++) {
    let text='';
    for(let start=end;start>=Math.max(next,end-2);start--) {
      if(parts[start]!.ordinal!==parts[end]!.ordinal)break;
      text=normalized[start]!+text;
      if(!terms.every(term=>text.includes(term)))continue;
      const budget=Math.floor(168/(end-start+1));
      hits.push({line:start+1,fromLine:start+1,toLine:end+1,section:parts[start]!.section,
        excerpt:lines.slice(start,end+1).map(x=>passageExcerpt(x,terms,budget)).join('\n')});
      next=end+1;
      break;
    }
  }
  return hits;
}

export function parseDocumentRange(raw:unknown):DocumentRangePointer {
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||
    Object.keys(raw).some(k=>!['id','revision','sha256','fromLine','toLine'].includes(k)))
    throw documentInvalid('需要完整的文档版本和行号范围。');
  const {id,revision,sha256,fromLine,toLine}=raw as Record<string,unknown>;
  const positive=(n:unknown,max:number):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=1&&n<=max;
  if(!isLocalDocumentId(id)||!positive(revision,limit.revisionsPerDocument)||
     typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256)||
     !positive(fromLine,limit.lines)||!positive(toLine,limit.lines)||toLine<fromLine||toLine-fromLine>=12)
    throw documentInvalid('请核对文档 ID、版本、原文 SHA-256 与行号，每次可读连续 1 至 12 行。');
  return {id,revision,sha256,fromLine,toLine};
}
