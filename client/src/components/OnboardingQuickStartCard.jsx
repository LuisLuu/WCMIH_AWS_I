import { ExternalLink, FileText, KeyRound, Sparkles, X } from 'lucide-react';

export default function OnboardingQuickStartCard({
  onOpenApiKeys,
  onOpenDocuments,
  onDismiss,
}) {
  return (
    <section
      aria-label="Quick Start onboarding guide"
      className="w-full rounded-2xl border border-[#DDD7F2] bg-white/95 p-4 text-left shadow-xs"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-[#EFEBFB] text-[#4C479E]">
            <Sparkles className="h-3.5 w-3.5" />
          </span>
          <div>
            <h3 className="text-sm font-bold text-[#2B2E45]">Quick Start</h3>
            <p className="text-[11px] text-[#767A96]">
              Connect an AI provider key to unlock chat and Knowledge Vault retrieval.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss Quick Start"
          title="Dismiss Quick Start"
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[#8A8EA8] transition-colors hover:bg-[#F3F1FC] hover:text-[#2B2E45]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <ol className="mt-3 space-y-2.5">
        <li className="flex items-start gap-2.5 rounded-xl border border-[#ECE8F8] bg-[#FAF9FD] px-3 py-2.5">
          <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#4C479E] text-[11px] font-bold text-white">
            1
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold text-[#2B2E45]">
              Add a free AI key
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-[#6E728E]">
              Create a free Gemini key in Google AI Studio (or use Groq / OpenRouter) and save it in your encrypted Key Ring.
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <a
                href="https://aistudio.google.com/apikey"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-full border border-[#D4CEF0] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#4C479E] transition-colors hover:border-[#B4A9E6] hover:bg-[#F4F1FD]"
              >
                <span>Get a free Gemini key</span>
                <ExternalLink className="h-3 w-3" />
              </a>
              <button
                type="button"
                onClick={onOpenApiKeys}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#3A3E59] px-3 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-[#4B5072]"
              >
                <KeyRound className="h-3 w-3" />
                <span>Open API Keys</span>
              </button>
            </div>
          </div>
        </li>

        <li className="flex items-start gap-2.5 rounded-xl border border-[#ECE8F8] bg-[#FAF9FD] px-3 py-2.5">
          <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#ECE8FA] text-[11px] font-bold text-[#4C479E]">
            2
          </span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[#2B2E45]">
                Upload a document{' '}
                <span className="font-normal text-[#8A8EA8]">(optional)</span>
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-[#6E728E]">
                Add a PDF, Markdown, or text file to test Knowledge Vault retrieval.
              </p>
            </div>
            <button
              type="button"
              onClick={onOpenDocuments}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-[#D9D4EE] bg-white px-3 py-1 text-[11px] font-semibold text-[#3A3E59] transition-colors hover:border-[#BDB4E8] hover:bg-[#F4F1FD]"
            >
              <FileText className="h-3 w-3 text-[#6F68C4]" />
              <span>Open Documents</span>
            </button>
          </div>
        </li>

        <li className="flex items-start gap-2.5 rounded-xl border border-[#ECE8F8] bg-[#FAF9FD] px-3 py-2.5">
          <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#ECE8FA] text-[11px] font-bold text-[#4C479E]">
            3
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold text-[#2B2E45]">
              Start chatting
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-[#6E728E]">
              <span className="font-semibold text-[#3A3E59]">Auto</span> routes between fast free models and asks for cost approval before premium runs;{' '}
              <span className="font-semibold text-[#3A3E59]">Manual</span> pins a specific provider.
            </p>
          </div>
        </li>
      </ol>
    </section>
  );
}
