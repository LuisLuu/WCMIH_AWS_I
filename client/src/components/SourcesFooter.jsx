import { useState } from 'react';
import { BookOpen, ChevronDown, FileText } from 'lucide-react';

function normalizeSources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return [];
  const normalized = [];
  for (const item of sources) {
    if (typeof item === 'string') {
      const filename = item.trim();
      if (filename) {
        normalized.push({ filename, chunkCount: 1, excerpts: [] });
      }
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const filename =
      typeof item.filename === 'string'
        ? item.filename.trim()
        : typeof item.file_name === 'string'
          ? item.file_name.trim()
          : '';
    if (!filename) continue;
    const chunkCount =
      Number.isSafeInteger(item.chunkCount) && item.chunkCount > 0
        ? item.chunkCount
        : 1;
    const excerpts = Array.isArray(item.excerpts)
      ? item.excerpts
          .map((snippet) => (typeof snippet === 'string' ? snippet.trim() : ''))
          .filter(Boolean)
      : [];
    normalized.push({ filename, chunkCount, excerpts });
  }
  return normalized;
}

export default function SourcesFooter({ sources = [] }) {
  const items = normalizeSources(sources);
  const [expanded, setExpanded] = useState(false);
  const [openFiles, setOpenFiles] = useState({});

  if (items.length === 0) {
    return null;
  }

  function handleToggleFooter() {
    const next = !expanded;
    setExpanded(next);
    if (next && items.length === 1 && items[0].excerpts.length > 0) {
      const singleName = items[0].filename;
      setOpenFiles((prevOpen) =>
        Object.hasOwn(prevOpen, singleName)
          ? prevOpen
          : { ...prevOpen, [singleName]: true }
      );
    }
  }

  function handleToggleFile(filename) {
    setOpenFiles((prev) => ({
      ...prev,
      [filename]: !prev[filename],
    }));
  }

  return (
    <div className="mt-3 min-w-0 max-w-full border-t border-[#EFEBF7] pt-2.5">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={handleToggleFooter}
        className="flex w-full min-w-0 cursor-pointer flex-wrap items-center justify-between gap-2 rounded-xl px-1.5 py-1 text-left transition-colors hover:bg-[#FAF9FD]"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold text-[#5A5FA8]">
            <BookOpen className="h-3.5 w-3.5 shrink-0" />
            <span>
              Sources ({items.length})
            </span>
          </span>
          {!expanded && (
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              {items.slice(0, 3).map((src, idx) => (
                <span
                  key={`${src.filename}-${idx}`}
                  title={src.filename}
                  className="max-w-[160px] truncate rounded-md border border-[#E6E1F4] bg-[#F8F6FC] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#454965] sm:max-w-[200px]"
                >
                  {src.filename}
                </span>
              ))}
              {items.length > 3 && (
                <span className="text-[10px] font-medium text-[#7C809C]">
                  +{items.length - 3} more
                </span>
              )}
            </div>
          )}
        </div>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[#7C809C] transition-transform ${
            expanded ? 'rotate-180' : ''
          }`}
        />
      </button>

      {expanded && (
        <div className="mt-2 space-y-1.5">
          {items.map((src, srcIdx) => {
            const hasExcerpts = src.excerpts.length > 0;
            const fileKey = `${src.filename}::${srcIdx}`;
            const isFileOpen = Boolean(openFiles[fileKey] ?? openFiles[src.filename]);
            return (
              <div
                key={fileKey}
                className="min-w-0 overflow-hidden rounded-xl border border-[#E8E4F4] bg-[#FAF9FD]"
              >
                <button
                  type="button"
                  disabled={!hasExcerpts}
                  aria-expanded={hasExcerpts ? isFileOpen : undefined}
                  onClick={() => hasExcerpts && handleToggleFile(fileKey)}
                  className={`flex w-full min-w-0 items-center justify-between gap-2 px-2.5 py-2 text-left transition-colors ${
                    hasExcerpts
                      ? 'cursor-pointer hover:bg-[#F3F0FA]'
                      : 'cursor-default'
                  }`}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-[#6F68C4]" />
                    <span
                      title={src.filename}
                      className="min-w-0 flex-1 truncate font-mono text-[11px] font-semibold text-[#2B2E45]"
                    >
                      {src.filename}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <span className="rounded-full bg-[#ECE8FA] px-2 py-0.5 text-[10px] font-semibold text-[#4C479E]">
                      {src.chunkCount} {src.chunkCount === 1 ? 'chunk' : 'chunks'}
                    </span>
                    {hasExcerpts && (
                      <ChevronDown
                        className={`h-3 w-3 shrink-0 text-[#7C809C] transition-transform ${
                          isFileOpen ? 'rotate-180' : ''
                        }`}
                      />
                    )}
                  </span>
                </button>

                {hasExcerpts && isFileOpen && (
                  <div className="space-y-1.5 border-t border-[#ECE8F6] px-2.5 py-2">
                    {src.excerpts.map((snippet, idx) => (
                      <blockquote
                        key={idx}
                        className="rounded-lg border border-[#EFEBF7] bg-white px-2.5 py-1.5 text-[11px] leading-relaxed text-[#4B4F6B] break-words"
                      >
                        &ldquo;{snippet}&rdquo;
                      </blockquote>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
