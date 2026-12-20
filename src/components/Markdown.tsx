import { Fragment, type ReactNode } from 'react';

function inline(s: string, key = 0): ReactNode[] {
  const out: ReactNode[] = []; const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((https?:[^)]+)\))/g; let last = 0; let m: RegExpExecArray | null; let i = 0;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) out.push(<strong key={`${key}-${i++}`}>{tok.slice(2, -2)}</strong>);
    else if (tok.startsWith('`')) out.push(<code key={`${key}-${i++}`}>{tok.slice(1, -1)}</code>);
    else { const t = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/)!; out.push(<a key={`${key}-${i++}`} href={t[2]} target="_blank" rel="noreferrer" className="text-brand-300 underline">{t[1]}</a>); }
    last = m.index + tok.length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

/** Safe markdown subset renderer (no HTML injection: React escapes everything). */
export function Markdown({ source }: { source: string }) {
  const lines = source.replace(/\r/g, '').split('\n'); const blocks: ReactNode[] = []; let i = 0; let k = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.startsWith('```')) { const lang = l.slice(3).trim(); const buf: string[] = []; i++; while (i < lines.length && !lines[i].startsWith('```')) buf.push(lines[i++]); i++; blocks.push(<pre key={k++} data-lang={lang}><code>{buf.join('\n')}</code></pre>); continue; }
    const h = l.match(/^(#{1,3})\s+(.*)$/); if (h) { const T = (`h${h[1].length}`) as 'h1'; blocks.push(<T key={k++}>{inline(h[2], k)}</T>); i++; continue; }
    if (/^\s*[-*]\s+/.test(l)) { const items: string[] = []; while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*[-*]\s+/, '')); blocks.push(<ul key={k++}>{items.map((t, j) => <li key={j}>{inline(t, j)}</li>)}</ul>); continue; }
    if (/^\s*\d+\.\s+/.test(l)) { const items: string[] = []; while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*\d+\.\s+/, '')); blocks.push(<ol key={k++}>{items.map((t, j) => <li key={j}>{inline(t, j)}</li>)}</ol>); continue; }
    if (l.startsWith('>')) { const buf: string[] = []; while (i < lines.length && lines[i].startsWith('>')) buf.push(lines[i++].replace(/^>\s?/, '')); blocks.push(<blockquote key={k++}>{inline(buf.join(' '), k)}</blockquote>); continue; }
    if (l.trim().startsWith('|')) {
      const rows: string[][] = []; while (i < lines.length && lines[i].trim().startsWith('|')) { const cells = lines[i++].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()); if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells); }
      const [head, ...body] = rows; blocks.push(<table key={k++}><thead><tr>{head?.map((c, j) => <th key={j}>{inline(c, j)}</th>)}</tr></thead><tbody>{body.map((r, j) => <tr key={j}>{r.map((c, x) => <td key={x}>{inline(c, x)}</td>)}</tr>)}</tbody></table>); continue;
    }
    if (!l.trim()) { i++; continue; }
    const buf: string[] = []; while (i < lines.length && lines[i].trim() && !/^(#{1,3}\s|```|\s*[-*]\s|\s*\d+\.\s|>|\|)/.test(lines[i])) buf.push(lines[i++]);
    blocks.push(<p key={k++}>{inline(buf.join(' '), k)}</p>);
  }
  return <div className="md">{blocks.map((b, j) => <Fragment key={j}>{b}</Fragment>)}</div>;
}
