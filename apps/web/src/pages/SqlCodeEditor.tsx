import { useLayoutEffect, useRef, type RefObject } from 'react';

const sqlWords = new Set([
  'SELECT', 'FROM', 'WHERE', 'IS', 'NOT', 'NULL', 'AND', 'ORDER', 'BY', 'ASC', 'DESC', 'LIMIT',
  'JOIN', 'INNER', 'LEFT', 'ON', 'AS', 'WITH', 'BETWEEN', 'OR', 'GROUP', 'OVER', 'PARTITION'
]);

// Colours are a presentation aid only. React escapes all tokens, including imported field names.
export function SqlTokens({ sql }: { sql: string }) {
  if (sql.length > 16384) return <>{sql}</>;
  const tokens = sql.match(/\s+|"[^"\n]*"|[\p{L}_][\p{L}\p{N}_]*|\d+|./gu) ?? [];
  return <>{tokens.map((token, i) => {
    const style = sqlWords.has(token.toUpperCase()) ? 'sql-word' : token === '?' ? 'sql-param' :
      /^\d/.test(token) ? 'sql-num' : token[0] === '"' ? 'sql-key' : '';
    return style ? <span key={i} className={style}>{token}</span> : token;
  })}</>;
}

/** Only reflow tokens in the single-table grammar; never edit unknown expressions or literals. */
export function formatPilot(sql: string): string | null {
  if (!sql.trim() || sql.length > 4096) return null;
  const lex = /\s+|[\p{L}_][\p{L}\p{N}_]*|"[\p{L}_][\p{L}\p{N}_]*"|[0-9]+|<>|[?*=,]/uy;
  let out = '';
  for (let i = 0; i < sql.length;) {
    lex.lastIndex = i;
    const token = lex.exec(sql)?.[0];
    if (!token) return null;
    i = lex.lastIndex;
    if (/^\s/.test(token)) continue;
    const keyword = token.toUpperCase();
    const separator = token === ',' || !out ? '' : keyword === 'AND' ? '\n  ' :
      ['FROM','WHERE','ORDER','LIMIT'].includes(keyword) ? '\n' : ' ';
    out += separator + (sqlWords.has(keyword) ? keyword : token);
  }
  return out.length <= 4096 ? out : null;
}

interface EditorProps {
  editor: RefObject<HTMLTextAreaElement | null>;
  sql: string;
  running: boolean;
  errorLine?: number;
  rewrite: (sql: string) => void;
  run: () => void;
  format: () => void;
}
export function SqlCodeEditor({ editor, sql, running, errorLine, rewrite, run, format }: EditorProps) {
  const gutter = useRef<HTMLPreElement>(null);
  const code = useRef<HTMLPreElement>(null);
  function sync() {
    const area = editor.current;
    if (!area || !gutter.current || !code.current) return;
    gutter.current.style.transform = 'translateY(' + (-area.scrollTop) + 'px)';
    code.current.style.transform = 'translate(' + (-area.scrollLeft) + 'px,' + (-area.scrollTop) + 'px)';
  }
  useLayoutEffect(sync, [sql]);
  return <div className="sp-edit-pane">
    <div className="sp-gutter" aria-hidden="true"><pre ref={gutter}>{
      Array.from({length:Math.min(4097,sql.split('\n').length)}, (_,i) =>
        <span key={i} className={errorLine === i+1 ? 'sp-bad-line' : undefined}>{i+1}</span>)}
    </pre></div>
    <div className="sp-overlay" aria-hidden="true"><pre ref={code}><SqlTokens sql={sql} />{'\n'}</pre></div>
    <textarea ref={editor} spellCheck={false} className="sp-code" wrap="off"
      aria-label="SQL 语句" aria-describedby="sql-hint" aria-invalid={!!errorLine}
      data-testid="sql-editor" value={sql} readOnly={running} onScroll={sync}
      onChange={e => rewrite(e.target.value)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || !(e.ctrlKey || e.metaKey)) return;
        if (e.key === 'Enter') { e.preventDefault(); run(); }
        if (e.shiftKey && e.key.toLowerCase() === 'f' && !running) { e.preventDefault(); format(); }
      }} />
  </div>;
}
