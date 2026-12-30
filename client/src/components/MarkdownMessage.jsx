import { memo, useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

function isSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function CodeBlock({ language, code }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  }

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-[#DFDCEB] bg-[#1F2233] text-[#EEF0FA] shadow-2xs">
      <div className="flex items-center justify-between border-b border-white/10 bg-[#272B40] px-3 py-1.5 text-[11px]">
        <span className="font-mono font-semibold text-[#B9BFE0]">
          {language || 'code'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-[#C8CEEC] transition-colors hover:bg-white/10 hover:text-white"
          title="Copy code"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-[#65D6AD]" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function isWordChar(ch) {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

function findClosingLinkParen(text, startIdx) {
  let depth = 0;
  for (let idx = startIdx; idx < text.length; idx += 1) {
    const ch = text[idx];
    if (ch === '\\') {
      idx += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      if (depth === 0) return idx;
      depth -= 1;
    }
  }
  return -1;
}

function findClosingDelimiter(text, startIdx, delimiter) {
  let idx = startIdx;
  while (idx < text.length) {
    const found = text.indexOf(delimiter, idx);
    if (found === -1) return -1;
    // Skip escaped delimiters
    let backslashes = 0;
    for (let k = found - 1; k >= startIdx && text[k] === '\\'; k--) {
      backslashes++;
    }
    if (backslashes % 2 === 1) {
      idx = found + 1;
      continue;
    }
    return found;
  }
  return -1;
}

function renderInline(text, keyPrefix = 'in', depth = 0) {
  if (!text) return null;
  if (depth > 4) return text;

  const nodes = [];
  let i = 0;
  let plain = '';
  let nodeIdx = 0;

  const flushPlain = () => {
    if (plain) {
      nodes.push(plain);
      plain = '';
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // Escaped markdown punctuation
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|]/.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    // Inline code (`...` or ``...``)
    if (ch === '`') {
      let tickCount = 1;
      while (text[i + tickCount] === '`') tickCount++;
      const delim = '`'.repeat(tickCount);
      const end = text.indexOf(delim, i + tickCount);
      if (end !== -1) {
        flushPlain();
        const rawCode = text.slice(i + tickCount, end);
        const displayCode =
          rawCode.length >= 2 && rawCode.startsWith(' ') && rawCode.endsWith(' ') && rawCode.trim()
            ? rawCode.slice(1, -1)
            : rawCode;
        nodes.push(
          <code
            key={`${keyPrefix}-code-${nodeIdx++}`}
            className="rounded-md border border-[#E7E3F6] bg-[#F4F2FC] px-1.5 py-0.5 font-mono text-[12px] text-[#4C479E]"
          >
            {displayCode}
          </code>
        );
        i = end + tickCount;
        continue;
      }
    }

    // Safe Markdown link: [label](url)
    if (ch === '[') {
      const closeBracket = findClosingDelimiter(text, i + 1, ']');
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = findClosingLinkParen(text, closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const href = text.slice(closeBracket + 2, closeParen).trim();
          if (label && isSafeHttpUrl(href)) {
            flushPlain();
            nodes.push(
              <a
                key={`${keyPrefix}-a-${nodeIdx++}`}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-[#534EA8] underline decoration-[#BDB4E8] underline-offset-2 hover:text-[#3A3585]"
              >
                {renderInline(label, `${keyPrefix}-al-${nodeIdx}`, depth + 1)}
              </a>
            );
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Bold + italic: ***...***
    if (text.startsWith('***', i) && text[i + 3] && !/\s/.test(text[i + 3])) {
      const end = findClosingDelimiter(text, i + 3, '***');
      if (end !== -1 && end > i + 3) {
        flushPlain();
        nodes.push(
          <strong key={`${keyPrefix}-bi-${nodeIdx++}`} className="font-semibold text-[#23263A]">
            <em>{renderInline(text.slice(i + 3, end), `${keyPrefix}-bii-${nodeIdx}`, depth + 1)}</em>
          </strong>
        );
        i = end + 3;
        continue;
      }
    }

    // Bold: **...**
    if (text.startsWith('**', i) && text[i + 2] && !/\s/.test(text[i + 2])) {
      const end = findClosingDelimiter(text, i + 2, '**');
      if (end !== -1 && end > i + 2) {
        flushPlain();
        nodes.push(
          <strong key={`${keyPrefix}-b-${nodeIdx++}`} className="font-semibold text-[#23263A]">
            {renderInline(text.slice(i + 2, end), `${keyPrefix}-bi-${nodeIdx}`, depth + 1)}
          </strong>
        );
        i = end + 2;
        continue;
      }
    }

    // Bold with underscores: __...__ (avoid mangling snake_case identifiers)
    if (
      text.startsWith('__', i) &&
      !isWordChar(text[i - 1]) &&
      text[i + 2] &&
      !/\s/.test(text[i + 2])
    ) {
      const end = findClosingDelimiter(text, i + 2, '__');
      if (end !== -1 && end > i + 2 && !isWordChar(text[end + 2])) {
        flushPlain();
        nodes.push(
          <strong key={`${keyPrefix}-bu-${nodeIdx++}`} className="font-semibold text-[#23263A]">
            {renderInline(text.slice(i + 2, end), `${keyPrefix}-bui-${nodeIdx}`, depth + 1)}
          </strong>
        );
        i = end + 2;
        continue;
      }
    }

    // Strikethrough: ~~...~~
    if (text.startsWith('~~', i) && text[i + 2] && !/\s/.test(text[i + 2])) {
      const end = findClosingDelimiter(text, i + 2, '~~');
      if (end !== -1 && end > i + 2) {
        flushPlain();
        nodes.push(
          <del key={`${keyPrefix}-s-${nodeIdx++}`} className="text-[#7C809C] line-through">
            {renderInline(text.slice(i + 2, end), `${keyPrefix}-si-${nodeIdx}`, depth + 1)}
          </del>
        );
        i = end + 2;
        continue;
      }
    }

    // Italic: *...*
    if (ch === '*' && text[i + 1] !== '*' && text[i + 1] && !/\s/.test(text[i + 1])) {
      const end = findClosingDelimiter(text, i + 1, '*');
      if (end !== -1 && end > i + 1 && !/\s/.test(text[end - 1])) {
        flushPlain();
        nodes.push(
          <em key={`${keyPrefix}-em-${nodeIdx++}`} className="italic">
            {renderInline(text.slice(i + 1, end), `${keyPrefix}-emi-${nodeIdx}`, depth + 1)}
          </em>
        );
        i = end + 1;
        continue;
      }
    }

    // Italic with underscore: _..._ (strict word-boundary guard for snake_case)
    if (
      ch === '_' &&
      text[i + 1] !== '_' &&
      !isWordChar(text[i - 1]) &&
      text[i + 1] &&
      !/\s/.test(text[i + 1])
    ) {
      const end = findClosingDelimiter(text, i + 1, '_');
      if (end !== -1 && end > i + 1 && !/\s/.test(text[end - 1]) && !isWordChar(text[end + 1])) {
        flushPlain();
        nodes.push(
          <em key={`${keyPrefix}-emu-${nodeIdx++}`} className="italic">
            {renderInline(text.slice(i + 1, end), `${keyPrefix}-emui-${nodeIdx}`, depth + 1)}
          </em>
        );
        i = end + 1;
        continue;
      }
    }

    plain += ch;
    i++;
  }

  flushPlain();
  return nodes;
}

const HEADING_REGEX = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR_REGEX = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const FENCE_OPEN_REGEX = /^\s*(`{3,}|~{3,})([^\s`~]*)\s*$/;
const UL_ITEM_REGEX = /^(\s*)[-*+]\s+(.*)$/;
const OL_ITEM_REGEX = /^(\s*)(\d+)[.)]\s+(.*)$/;
const TABLE_SEP_REGEX = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

export function splitTableRow(line) {
  let trimmed = String(line || '').trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);

  const cells = [];
  let current = '';
  let inCodeTicks = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];

    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }

    if (ch === '`') {
      let ticks = 1;
      while (trimmed[i + ticks] === '`') ticks += 1;
      if (inCodeTicks === 0) {
        inCodeTicks = ticks;
      } else if (inCodeTicks === ticks) {
        inCodeTicks = 0;
      }
      current += '`'.repeat(ticks);
      i += ticks - 1;
      continue;
    }

    if (ch === '|' && inCodeTicks === 0) {
      cells.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  cells.push(current.trim());
  return cells;
}

function isTableStart(lines, idx) {
  if (idx + 1 >= lines.length) return false;
  const header = lines[idx];
  const separator = lines[idx + 1];
  return header.includes('|') && TABLE_SEP_REGEX.test(separator);
}

function isBlockStarter(lines, idx) {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (FENCE_OPEN_REGEX.test(line)) return true;
  if (HEADING_REGEX.test(line)) return true;
  if (HR_REGEX.test(line)) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (UL_ITEM_REGEX.test(line)) return true;
  if (OL_ITEM_REGEX.test(line)) return true;
  if (isTableStart(lines, idx)) return true;
  return false;
}

function parseList(lines, startIdx) {
  const firstLine = lines[startIdx];
  const olMatch = firstLine.match(OL_ITEM_REGEX);
  const ulMatch = firstLine.match(UL_ITEM_REGEX);
  const ordered = Boolean(olMatch);
  const baseIndent = (ordered ? olMatch[1] : ulMatch[1]).length;
  const startNumber = ordered ? Number(olMatch[2]) : 1;

  const items = [];
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // Allow a single blank line if the next line continues the same list
      if (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        const nextMatch = ordered ? nextLine.match(OL_ITEM_REGEX) : nextLine.match(UL_ITEM_REGEX);
        if (nextMatch && nextMatch[1].length >= baseIndent) {
          i++;
          continue;
        }
      }
      break;
    }

    const sameMatch = ordered ? line.match(OL_ITEM_REGEX) : line.match(UL_ITEM_REGEX);
    const otherMatch = ordered ? line.match(UL_ITEM_REGEX) : line.match(OL_ITEM_REGEX);

    if (sameMatch && sameMatch[1].length === baseIndent) {
      const text = ordered ? sameMatch[3] : sameMatch[2];
      items.push({ textLines: [text], children: [] });
      i++;
      continue;
    }

    // Nested list item (greater indentation)
    const nestedMatch = sameMatch || otherMatch;
    if (nestedMatch && nestedMatch[1].length > baseIndent && items.length > 0) {
      const nested = parseList(lines, i);
      items[items.length - 1].children.push(nested.block);
      i = nested.nextIdx;
      continue;
    }

    // Continuation line indented under the current item
    const leadingSpaces = line.match(/^(\s*)/)[1].length;
    if (leadingSpaces > baseIndent && items.length > 0 && !isBlockStarter(lines, i)) {
      items[items.length - 1].textLines.push(line.trim());
      i++;
      continue;
    }

    break;
  }

  return {
    block: { type: 'list', ordered, startNumber, items },
    nextIdx: i,
  };
}

function parseBlocks(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (handles unclosed fences gracefully while streaming)
    const fenceMatch = line.match(FENCE_OPEN_REGEX);
    if (fenceMatch) {
      const fenceChars = fenceMatch[1];
      const fenceChar = fenceChars[0];
      const fenceLen = fenceChars.length;
      const language = fenceMatch[2] || '';
      const codeLines = [];
      i++;

      const closeRegex = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      while (i < lines.length && !closeRegex.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && closeRegex.test(lines[i])) {
        i++;
      }

      blocks.push({
        type: 'code',
        language,
        code: codeLines.join('\n'),
      });
      continue;
    }

    // Horizontal rule
    if (HR_REGEX.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Heading
    const headingMatch = line.match(HEADING_REGEX);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2],
      });
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push({
        type: 'blockquote',
        blocks: parseBlocks(quoteLines.join('\n')),
      });
      continue;
    }

    // Pipe table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]);
      i += 2; // skip header + separator
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        if (FENCE_OPEN_REGEX.test(lines[i]) || HEADING_REGEX.test(lines[i])) break;
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Lists
    if (UL_ITEM_REGEX.test(line) || OL_ITEM_REGEX.test(line)) {
      const parsed = parseList(lines, i);
      blocks.push(parsed.block);
      i = parsed.nextIdx;
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'paragraph', lines: paraLines });
    } else {
      // Safety advance if an unexpected line didn't match a block rule
      blocks.push({ type: 'paragraph', lines: [line] });
      i++;
    }
  }

  return blocks;
}

const HEADING_CLASSES = {
  1: 'mt-3 mb-1.5 text-base font-bold tracking-tight text-[#23263A] first:mt-0',
  2: 'mt-3 mb-1.5 text-[15px] font-bold tracking-tight text-[#23263A] first:mt-0',
  3: 'mt-2.5 mb-1 text-sm font-bold text-[#2B2E45] first:mt-0',
  4: 'mt-2 mb-1 text-[13px] font-bold text-[#3A3E59] first:mt-0',
  5: 'mt-2 mb-1 text-xs font-bold uppercase tracking-wide text-[#525672] first:mt-0',
  6: 'mt-2 mb-1 text-xs font-semibold text-[#666A86] first:mt-0',
};

function renderBlocks(blocks, keyPrefix = 'blk') {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-${idx}`;

    if (block.type === 'code') {
      return <CodeBlock key={key} language={block.language} code={block.code} />;
    }

    if (block.type === 'hr') {
      return <hr key={key} className="my-3 border-t border-[#E6E2F3]" />;
    }

    if (block.type === 'heading') {
      const Tag = `h${block.level}`;
      return (
        <Tag key={key} className={HEADING_CLASSES[block.level] || HEADING_CLASSES[3]}>
          {renderInline(block.text, `${key}-h`)}
        </Tag>
      );
    }

    if (block.type === 'blockquote') {
      return (
        <blockquote
          key={key}
          className="my-2 border-l-3 border-[#B7AEE8] bg-[#FAF9FD] py-1.5 pl-3 pr-2 text-[#4B4F6B]"
        >
          {renderBlocks(block.blocks, `${key}-bq`)}
        </blockquote>
      );
    }

    if (block.type === 'table') {
      return (
        <div key={key} className="my-2.5 overflow-x-auto rounded-xl border border-[#E6E2F3]">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[#E6E2F3] bg-[#F6F4FB] text-[#3A3E59]">
                {block.headers.map((header, hIdx) => (
                  <th key={hIdx} className="px-3 py-2 font-semibold">
                    {renderInline(header, `${key}-th-${hIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rIdx) => (
                <tr key={rIdx} className="border-b border-[#F1EEF7] last:border-b-0">
                  {block.headers.map((_, cIdx) => (
                    <td key={cIdx} className="px-3 py-2 align-top text-[#2F3349]">
                      {renderInline(row[cIdx] || '', `${key}-td-${rIdx}-${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    if (block.type === 'list') {
      const ListTag = block.ordered ? 'ol' : 'ul';
      return (
        <ListTag
          key={key}
          start={block.ordered && block.startNumber !== 1 ? block.startNumber : undefined}
          className={`my-2 space-y-1 pl-5 ${block.ordered ? 'list-decimal' : 'list-disc'} marker:text-[#7B74D6]`}
        >
          {block.items.map((item, itemIdx) => (
            <li key={itemIdx} className="leading-relaxed">
              {item.textLines.map((lineText, lIdx) => (
                <span key={lIdx}>
                  {lIdx > 0 && <br />}
                  {renderInline(lineText, `${key}-li-${itemIdx}-${lIdx}`)}
                </span>
              ))}
              {item.children.length > 0 && renderBlocks(item.children, `${key}-sub-${itemIdx}`)}
            </li>
          ))}
        </ListTag>
      );
    }

    return (
      <p key={key} className="my-1.5 leading-relaxed first:mt-0 last:mb-0">
        {block.lines.map((lineText, lIdx) => (
          <span key={lIdx}>
            {lIdx > 0 && <br />}
            {renderInline(lineText, `${key}-p-${lIdx}`)}
          </span>
        ))}
      </p>
    );
  });
}

const MarkdownMessage = memo(function MarkdownMessage({ content }) {
  const blocks = parseBlocks(content);
  return (
    <div className="markdown-message min-w-0 break-words text-sm leading-relaxed text-[#2F3349]">
      {renderBlocks(blocks)}
    </div>
  );
});

export default MarkdownMessage;
