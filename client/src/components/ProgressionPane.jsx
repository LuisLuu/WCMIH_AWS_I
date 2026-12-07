import {
  BookOpen,
  Building2,
  Cpu,
  Monitor,
  ShieldAlert,
  Terminal,
  Trash2,
  Zap,
} from 'lucide-react';

function formatTime(iso) {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour12: false });
}

function resolveOfficeZone(latestTurn) {
  if (!latestTurn) return { zone: 'reception', label: 'Idle at Reception', model: null };
  if (latestTurn.status === 'awaiting_approval') {
    return { zone: 'boss', label: 'Waiting at Boss Desk (HITL)', model: latestTurn.lastModel };
  }
  if (latestTurn.activeSpecialist === 'retrieval') {
    return { zone: 'library', label: 'Reading Knowledge Library', model: latestTurn.lastModel };
  }
  if (latestTurn.activeSpecialist === 'architect' || latestTurn.activeSpecialist === 'general') {
    return { zone: 'computer', label: `Running ${latestTurn.activeSpecialist} task`, model: latestTurn.lastModel };
  }
  if (latestTurn.status === 'streaming') {
    return { zone: 'reception', label: 'Supervisor routing request', model: latestTurn.lastModel };
  }
  return { zone: 'done', label: 'Completed · Ready for next prompt', model: latestTurn.lastModel };
}

function OfficeMapView({ turns }) {
  const latestTurn = turns[turns.length - 1] || null;
  const current = resolveOfficeZone(latestTurn);

  const zones = [
    { id: 'reception', title: 'Supervisor Desk', subtitle: 'Intent Routing', icon: Zap },
    { id: 'library', title: 'Knowledge Library', subtitle: 'pgvector RAG', icon: BookOpen },
    { id: 'computer', title: 'Workstation', subtitle: 'Specialist Execution', icon: Monitor },
    { id: 'boss', title: 'Boss Office (HITL)', subtitle: 'Human Approval Gate', icon: ShieldAlert },
  ];

  return (
    <div className="flex h-full flex-col gap-3 p-4">
      <div className="rounded-2xl border border-[#E5E1F3] bg-[#FAF9FD] px-3.5 py-2.5">
        <div className="flex items-center justify-between text-xs font-bold text-[#2B2E45]">
          <span className="flex items-center gap-1.5">
            <Building2 className="h-3.5 w-3.5 text-[#5A5FA8]" />
            <span>Live Agent Floor</span>
          </span>
          <span className="rounded-full bg-[#ECE8FA] px-2 py-0.5 text-[10px] font-semibold text-[#4C479E]">
            {current.label}
          </span>
        </div>
        {current.model && (
          <div className="mt-1 font-mono text-[10px] text-[#6B708C]">
            Active model: {current.model}
          </div>
        )}
      </div>

      <div className="grid flex-1 grid-cols-2 gap-3">
        {zones.map((z) => {
          const Icon = z.icon;
          const isActive = current.zone === z.id;
          return (
            <div
              key={z.id}
              className={`relative flex flex-col justify-between rounded-2xl border p-3.5 transition-all ${
                isActive
                  ? 'border-[#7B74D6] bg-[#F3F0FC] shadow-sm ring-2 ring-[#7B74D6]/20'
                  : 'border-[#EAE6F5] bg-white/80 text-[#7A7E99]'
              }`}
            >
              <div className="flex items-center justify-between">
                <div
                  className={`flex h-8 w-8 items-center justify-center rounded-xl ${
                    isActive ? 'bg-[#5A5FA8] text-white' : 'bg-[#F4F2FA] text-[#8A8EA8]'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                </div>
                {isActive && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#36A281] px-2 py-0.5 text-[10px] font-bold text-white">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />
                    ACTIVE
                  </span>
                )}
              </div>

              <div className="mt-4">
                <div className="text-xs font-bold text-[#2B2E45]">{z.title}</div>
                <div className="text-[10px] text-[#8387A1]">{z.subtitle}</div>
              </div>
            </div>
          );
        })}
      </div>

      {latestTurn && (
        <div className="rounded-xl border border-[#EAE6F5] bg-white px-3 py-2 font-mono text-[10px] text-[#555975]">
          Last prompt: {latestTurn.totalTokens.toLocaleString()} tok ·{' '}
          {latestTurn.totalLatencyMs ? `${(latestTurn.totalLatencyMs / 1000).toFixed(2)}s` : 'running'} ·{' '}
          {latestTurn.failovers} failover{latestTurn.failovers === 1 ? '' : 's'}
        </div>
      )}
    </div>
  );
}

export default function ProgressionPane({
  turns = [],
  progressionStyle = 'terminal',
  onClear,
}) {
  return (
    <div className="flex h-full min-h-0 flex-col border-l border-[#E5E1F3] bg-[#FCFBFD]">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[#EAE6F5] bg-white/90 px-3">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-t-lg border border-b-0 border-[#DFDAEE] bg-[#FAF9FD] px-2.5 py-1 text-[11px] font-bold text-[#3C3785]">
            {progressionStyle === 'office' ? (
              <Building2 className="h-3.5 w-3.5" />
            ) : (
              <Terminal className="h-3.5 w-3.5" />
            )}
            <span>Progression</span>
          </span>
          <span className="font-mono text-[10px] text-[#8A8EA8]">
            {turns.length} prompt{turns.length === 1 ? '' : 's'}
          </span>
        </div>

        {turns.length > 0 && (
          <button
            type="button"
            onClick={onClear}
            title="Clear trace log"
            className="flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold text-[#7C809C] hover:bg-[#F3F1FC] hover:text-[#2B2E45]"
          >
            <Trash2 className="h-3 w-3" />
            <span>Clear</span>
          </button>
        )}
      </div>

      {progressionStyle === 'office' ? (
        <OfficeMapView turns={turns} />
      ) : (
        <div className="flex-1 space-y-3 overflow-y-auto p-3 font-mono text-[11px]">
          {turns.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center rounded-2xl border border-dashed border-[#E2DDF2] bg-white/60 p-6 text-center font-sans">
              <Cpu className="mb-2 h-6 w-6 text-[#9B95D9]" />
              <div className="text-xs font-bold text-[#3A3E59]">
                Live Prompt Flow &amp; Model Efficiency
              </div>
              <p className="mt-1 max-w-[230px] text-[11px] text-[#8387A1]">
                Send a prompt to watch routing, provider selection, failovers, TTFT, and token throughput in real time.
              </p>
            </div>
          ) : (
            turns.map((turn, idx) => (
              <div
                key={turn.id}
                className="overflow-hidden rounded-2xl border border-[#E5E1F3] bg-white shadow-2xs"
              >
                <div className="flex items-center justify-between gap-2 border-b border-[#F0ECF8] bg-[#F8F6FC] px-3 py-2">
                  <div className="min-w-0 flex-1 truncate font-sans text-xs font-bold text-[#2B2E45]">
                    #{idx + 1} · {turn.prompt}
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                      turn.status === 'error'
                        ? 'bg-[#FFF0F1] text-[#B84752]'
                        : turn.status === 'awaiting_approval'
                          ? 'bg-[#FFF4D8] text-[#8A5F16]'
                          : turn.status === 'completed'
                            ? 'bg-[#EAF8F2] text-[#266B57]'
                            : 'bg-[#ECE8FA] text-[#4F4AA3]'
                    }`}
                  >
                    {turn.status}
                  </span>
                </div>

                <div className="space-y-1.5 p-2.5 text-[#454965]">
                  {turn.entries.map((entry, eIdx) => (
                    <div key={eIdx} className="flex items-start gap-2 leading-relaxed">
                      <span className="shrink-0 text-[10px] text-[#989CB3]">
                        {formatTime(entry.timestamp)}
                      </span>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          entry.kind === 'FAIL' || entry.kind === 'ERR'
                            ? 'bg-[#FFF0F1] text-[#B84752]'
                            : entry.kind === 'SPAN'
                              ? 'bg-[#EAF4FF] text-[#285B94]'
                              : entry.kind === 'HITL'
                                ? 'bg-[#FFF4D8] text-[#8A5F16]'
                                : 'bg-[#F1EEFA] text-[#534EA8]'
                        }`}
                      >
                        {entry.kind}
                      </span>
                      <div className="min-w-0 flex-1 break-words">
                        <div className="font-semibold text-[#2B2E45]">{entry.title}</div>
                        {entry.detail && (
                          <div className="text-[10px] text-[#707490]">{entry.detail}</div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#F0ECF8] bg-[#FAF9FD] px-3 py-1.5 text-[10px] text-[#666A86]">
                  <span>
                    {turn.totalTokens > 0 ? `${turn.totalTokens.toLocaleString()} tok` : '0 tok'}
                    {turn.lastTokensPerSec ? ` · ${turn.lastTokensPerSec} tok/s` : ''}
                  </span>
                  <span>
                    {turn.totalLatencyMs > 0
                      ? `${(turn.totalLatencyMs / 1000).toFixed(2)}s`
                      : 'live'}
                    {turn.failovers > 0 ? ` · ${turn.failovers} failover` : ''}
                  </span>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
