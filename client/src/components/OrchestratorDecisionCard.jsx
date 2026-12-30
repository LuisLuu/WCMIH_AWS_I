import { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  GitBranch,
  Layers,
  ListChecks,
} from 'lucide-react';

const SPECIALIST_LABELS = {
  general: 'General',
  specialist: 'Assistant',
  assistant: 'Assistant',
  coding: 'Coding',
  database: 'Database',
  retrieval: 'Retrieval',
  infrastructure: 'Infrastructure',
  architect: 'Architect',
};

function isSupervisorSpan(span) {
  return String(span?.agent || '').trim().toLowerCase() === 'supervisor';
}

export function formatModelLabel(span) {
  if (!span || typeof span !== 'object') return null;
  const provider = typeof span.provider === 'string' ? span.provider.trim() : '';
  const modelName = typeof span.modelName === 'string' ? span.modelName.trim() : '';
  if (provider && modelName) return `${provider} · ${modelName}`;
  return modelName || provider || null;
}

function getNonSupervisorSpans(modelSpans) {
  if (!Array.isArray(modelSpans)) return [];
  return modelSpans.filter((span) => span && typeof span === 'object' && !isSupervisorSpan(span));
}

function resolveSubtaskModelLabel(index, nonSupervisorSpans) {
  if (!Array.isArray(nonSupervisorSpans) || nonSupervisorSpans.length === 0) return null;
  const matched =
    nonSupervisorSpans.find(
      (span) => span.subtaskIndex === index || span.index === index
    ) ?? nonSupervisorSpans[index];
  return formatModelLabel(matched);
}

function resolveCardModelLabel(modelSpan, nonSupervisorSpans, hasMultiSubtasks) {
  if (hasMultiSubtasks) {
    if (nonSupervisorSpans.length > 0) {
      const uniqueLabels = [
        ...new Set(nonSupervisorSpans.map(formatModelLabel).filter(Boolean)),
      ];
      return uniqueLabels.length === 1 ? uniqueLabels[0] : null;
    }
    return modelSpan && !isSupervisorSpan(modelSpan) ? formatModelLabel(modelSpan) : null;
  }

  if (modelSpan && !isSupervisorSpan(modelSpan)) {
    const label = formatModelLabel(modelSpan);
    if (label) return label;
  }
  if (nonSupervisorSpans.length > 0) {
    const label = formatModelLabel(nonSupervisorSpans[nonSupervisorSpans.length - 1]);
    if (label) return label;
  }
  return formatModelLabel(modelSpan);
}

export function formatSpecialistLabel(specialist) {
  if (typeof specialist !== 'string' || !specialist.trim()) {
    return 'General';
  }
  const key = specialist.trim().toLowerCase();
  if (Object.hasOwn(SPECIALIST_LABELS, key)) {
    return SPECIALIST_LABELS[key];
  }
  return key
    .split(/[_-\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function normalizeTierName(tier) {
  if (typeof tier !== 'string' || !tier.trim()) return null;
  const lower = tier.trim().toLowerCase();
  if (lower.includes('premium')) return 'premium';
  if (lower.includes('free')) return 'free';
  return lower;
}

export function normalizeSubtask(subtask) {
  if (typeof subtask === 'string') {
    const text = subtask.trim();
    return text ? { task: text, specialist: null, targetModel: null } : null;
  }
  if (!subtask || typeof subtask !== 'object') return null;

  const task =
    (typeof subtask.task === 'string' && subtask.task.trim()) ||
    (typeof subtask.prompt === 'string' && subtask.prompt.trim()) ||
    (typeof subtask.description === 'string' && subtask.description.trim()) ||
    (typeof subtask.title === 'string' && subtask.title.trim()) ||
    '';

  const specialist =
    (typeof subtask.specialist === 'string' && subtask.specialist.trim()) ||
    (typeof subtask.agent === 'string' && subtask.agent.trim()) ||
    null;

  const targetModel =
    normalizeTierName(subtask.targetModel) ||
    normalizeTierName(subtask.tier) ||
    normalizeTierName(subtask.modelTier) ||
    null;

  if (!task && !specialist) return null;

  return {
    task: task || `Subtask (${formatSpecialistLabel(specialist)})`,
    specialist,
    targetModel,
  };
}

export function normalizeDecisionData(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const mode =
    typeof raw.mode === 'string' && raw.mode.trim()
      ? raw.mode.trim().toUpperCase()
      : null;

  const specialist =
    typeof raw.specialist === 'string' && raw.specialist.trim()
      ? raw.specialist.trim().toLowerCase()
      : null;

  const targetModel = normalizeTierName(raw.targetModel);

  const hitlDecision =
    typeof raw.decision === 'string' && raw.decision.trim()
      ? raw.decision.trim().toUpperCase()
      : null;

  const rationale =
    typeof raw.rationale === 'string' && raw.rationale.trim()
      ? raw.rationale.trim()
      : null;

  const steps = Array.isArray(raw.steps)
    ? raw.steps
        .map((step) => (typeof step === 'string' ? step.trim() : ''))
        .filter(Boolean)
    : [];

  const subtasks = Array.isArray(raw.subtasks)
    ? raw.subtasks.map(normalizeSubtask).filter(Boolean)
    : [];

  if (
    !mode &&
    !specialist &&
    !targetModel &&
    !hitlDecision &&
    !rationale &&
    steps.length === 0 &&
    subtasks.length === 0
  ) {
    return null;
  }

  return {
    mode: mode || 'DIRECT',
    specialist: specialist || 'general',
    targetModel,
    decision: hitlDecision,
    rationale,
    steps,
    subtasks,
  };
}

export function getAppointedSpecialists(decision) {
  if (!decision) return ['general'];

  if (Array.isArray(decision.subtasks) && decision.subtasks.length > 1) {
    const seen = new Set();
    const list = [];
    for (const st of decision.subtasks) {
      const sp = (st?.specialist || decision.specialist || 'general').toLowerCase();
      if (!seen.has(sp)) {
        seen.add(sp);
        list.push(sp);
      }
    }
    if (list.length > 0) return list;
  }

  return [(decision.specialist || 'general').toLowerCase()];
}

export function resolveSubtaskEffectiveTier(subtask, isDowngraded, fallbackTier = 'free') {
  if (isDowngraded) return 'free';
  const own =
    normalizeTierName(subtask?.targetModel) ||
    normalizeTierName(subtask?.tier) ||
    normalizeTierName(subtask?.modelTier);
  return own || normalizeTierName(fallbackTier) || 'free';
}

export function resolveEffectiveTier(decision) {
  const hitl = typeof decision?.decision === 'string' ? decision.decision.toUpperCase() : null;

  if (hitl === 'REJECT') {
    return {
      label: 'You declined',
      tone: 'rejected',
      isDowngraded: false,
      isRejected: true,
    };
  }

  if (hitl === 'DOWNGRADE') {
    return {
      label: 'Ran on free model instead',
      tone: 'downgraded',
      isDowngraded: true,
      isRejected: false,
    };
  }

  const subtasks = Array.isArray(decision?.subtasks) ? decision.subtasks : [];
  const fallbackTier =
    normalizeTierName(decision?.targetModel) ||
    (decision?.mode === 'ESCALATE' ? 'premium' : 'free');

  if (subtasks.length > 1) {
    let hasFree = false;
    let hasPremium = false;
    for (const st of subtasks) {
      const effective = resolveSubtaskEffectiveTier(st, false, fallbackTier);
      if (effective === 'premium') hasPremium = true;
      else hasFree = true;
    }

    if (hasFree && hasPremium) {
      return {
        label: 'Mixed (Free + Premium)',
        tone: 'mixed',
        isDowngraded: false,
        isRejected: false,
      };
    }

    if (hasPremium) {
      return {
        label: 'Higher-quality model',
        tone: 'premium',
        isDowngraded: false,
        isRejected: false,
      };
    }

    return {
      label: 'Free model',
      tone: 'free',
      isDowngraded: false,
      isRejected: false,
    };
  }

  if (fallbackTier === 'premium') {
    return {
      label: 'Higher-quality model',
      tone: 'premium',
      isDowngraded: false,
      isRejected: false,
    };
  }

  return {
    label: 'Free model',
    tone: 'free',
    isDowngraded: false,
    isRejected: false,
  };
}

export function getSubtaskResultStatus(index, subtaskResults) {
  if (!Array.isArray(subtaskResults) || subtaskResults.length === 0) {
    return null;
  }

  const matched =
    subtaskResults.find(
      (item) =>
        item &&
        typeof item === 'object' &&
        (item.index === index || item.subtaskIndex === index)
    ) ?? subtaskResults[index];

  if (!matched) return null;

  if (typeof matched === 'object') {
    const status = typeof matched.status === 'string' ? matched.status.toLowerCase() : '';
    if (matched.error || status === 'error' || status === 'failed' || status === 'rejected') {
      return 'error';
    }
    if (
      status === 'completed' ||
      status === 'success' ||
      status === 'done' ||
      Boolean(matched.output) ||
      Boolean(matched.content)
    ) {
      return 'completed';
    }
  }

  return 'completed';
}

const TIER_PILL_CLASSES = {
  free: 'border-[#C7E6DC] bg-[#EEF7F4] text-[#286B5B] dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300',
  premium:
    'border-[#D5CCF2] bg-[#F1ECFE] text-[#4C479E] dark:border-violet-400/35 dark:bg-violet-500/20 dark:text-violet-200',
  mixed:
    'border-[#D8CEF3] bg-[#F3EFFD] text-[#4C479E] dark:border-indigo-400/35 dark:bg-indigo-500/20 dark:text-indigo-200',
  downgraded:
    'border-[#E9C988] bg-[#FFF5DF] text-[#7A5415] dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-200',
  rejected:
    'border-[#F2B8BF] bg-[#FFF0F1] text-[#A94452] dark:border-rose-400/35 dark:bg-rose-500/15 dark:text-rose-200',
};

export default function OrchestratorDecisionCard({
  decision: rawDecision,
  subtaskResults,
  modelSpan,
  modelSpans,
  isStreaming = false,
  defaultExpanded = false,
}) {
  const decision = normalizeDecisionData(rawDecision);
  const [expanded, setExpanded] = useState(Boolean(defaultExpanded));

  if (!decision) return null;

  const isEscalate = decision.mode === 'ESCALATE';
  const modeLabel = isEscalate ? 'Stronger model requested' : 'Answered directly';
  const specialists = getAppointedSpecialists(decision);
  const tierInfo = resolveEffectiveTier(decision);
  const hasMultiSubtasks = decision.subtasks.length > 1;
  const hasSteps = decision.steps.length > 0 && !hasMultiSubtasks;
  const hasExpandableBody = Boolean(decision.rationale || hasMultiSubtasks || hasSteps);
  const fallbackSubtaskTier =
    decision.targetModel || (isEscalate ? 'premium' : 'free');

  const nonSupervisorSpans = getNonSupervisorSpans(modelSpans);
  const headerModelLabel = !tierInfo.isRejected
    ? resolveCardModelLabel(modelSpan, nonSupervisorSpans, hasMultiSubtasks)
    : null;

  const completedSubtaskCount = hasMultiSubtasks
    ? decision.subtasks.reduce(
        (count, _, idx) =>
          getSubtaskResultStatus(idx, subtaskResults) === 'completed' ? count + 1 : count,
        0
      )
    : 0;

  const headerPills = (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#5C607B] dark:text-[#B9BFE0]">
        {isStreaming ? (
          <span className="h-2 w-2 animate-pulse rounded-full bg-[#7B74D6]" />
        ) : (
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-[#6F68C4] dark:text-[#A9A2F0]" />
        )}
      </span>

      <span
        className={`rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${
          isEscalate
            ? 'border-[#F1CD86] bg-[#FFF3D6] text-[#8A5F16] dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-200'
            : 'border-[#C9DCF9] bg-[#E8F1FD] text-[#284D85] dark:border-sky-400/35 dark:bg-sky-500/15 dark:text-sky-200'
        }`}
      >
        {modeLabel}
      </span>

      {specialists.map((sp) => (
        <span
          key={sp}
          className="rounded-md border border-[#DFDAEE] bg-white px-1.5 py-0.5 text-[11px] font-semibold text-[#4C479E] dark:border-white/10 dark:bg-[#272B40] dark:text-[#C8CEEC]"
        >
          {formatSpecialistLabel(sp)}
        </span>
      ))}

      <span
        className={`rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${
          TIER_PILL_CLASSES[tierInfo.tone] || TIER_PILL_CLASSES.free
        }`}
      >
        {tierInfo.label}
      </span>

      {headerModelLabel && (
        <span
          className="max-w-[220px] truncate rounded-md border border-[#E5E2F0] bg-white/75 px-1.5 py-0.5 text-[10px] font-medium text-[#666A86] dark:border-white/10 dark:bg-white/5 dark:text-[#9CA3C4]"
          title={headerModelLabel}
        >
          {headerModelLabel}
        </span>
      )}

      {hasMultiSubtasks && (
        <span className="inline-flex items-center gap-1 rounded-md border border-[#DFDCEB] bg-white/80 px-1.5 py-0.5 text-[11px] font-semibold text-[#5C607B] dark:border-white/10 dark:bg-white/5 dark:text-[#B9BFE0]">
          <Layers className="h-3 w-3 shrink-0 text-[#7B74D6] dark:text-[#A9A2F0]" />
          <span>{decision.subtasks.length} steps</span>
        </span>
      )}
    </div>
  );

  return (
    <div
      className="w-full overflow-hidden rounded-xl border border-[#E3DFF2] bg-[#F8F7FC] text-[#2F3349] shadow-2xs dark:border-white/10 dark:bg-[#1F2233] dark:text-[#EEF0FA]"
      data-testid="orchestrator-decision-card"
    >
      {hasExpandableBody ? (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-[#F1EEF9] dark:hover:bg-[#272B40]"
        >
          {headerPills}

          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold text-[#6E728E] dark:text-[#A6ACCB]">
            <span>{expanded ? 'Hide details' : 'Why this model?'}</span>
            {expanded ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </span>
        </button>
      ) : (
        <div className="px-3 py-2">{headerPills}</div>
      )}

      {expanded && hasExpandableBody && (
        <div className="space-y-3 border-t border-[#E6E2F3] bg-white/75 px-3.5 py-3 text-xs dark:border-white/10 dark:bg-[#191C2B]">
          {decision.rationale && (
            <div>
              <div className="mb-1 text-[10px] font-bold tracking-wider text-[#6E728E] uppercase dark:text-[#98A0C4]">
                Why this model
              </div>
              <p className="leading-relaxed text-[#2F3349] dark:text-[#E2E6F7]">
                {decision.rationale}
              </p>
            </div>
          )}

          {hasMultiSubtasks && (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[10px] font-bold tracking-wider text-[#6E728E] uppercase dark:text-[#98A0C4]">
                  <ListChecks className="h-3.5 w-3.5 text-[#6F68C4] dark:text-[#A9A2F0]" />
                  <span>What I&apos;ll do</span>
                </span>
                {Array.isArray(subtaskResults) && subtaskResults.length > 0 && (
                  <span className="text-[11px] font-semibold text-[#286B5B] dark:text-emerald-300">
                    {completedSubtaskCount}/{decision.subtasks.length} completed
                  </span>
                )}
              </div>

              <ol className="space-y-1.5">
                {decision.subtasks.map((subtask, idx) => {
                  const effectiveTier = resolveSubtaskEffectiveTier(
                    subtask,
                    tierInfo.isDowngraded,
                    fallbackSubtaskTier
                  );
                  const resultStatus = getSubtaskResultStatus(idx, subtaskResults);
                  const subtaskModelLabel = !tierInfo.isRejected
                    ? resolveSubtaskModelLabel(idx, nonSupervisorSpans)
                    : null;

                  return (
                    <li
                      key={idx}
                      className="flex items-start justify-between gap-2.5 rounded-lg border border-[#EAE6F5] bg-[#FAF9FD] px-2.5 py-2 dark:border-white/10 dark:bg-[#23273B]"
                    >
                      <div className="flex min-w-0 items-start gap-2">
                        <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#ECE8FA] font-mono text-[10px] font-bold text-[#4C479E] dark:bg-white/10 dark:text-[#C8CEEC]">
                          {idx + 1}
                        </span>
                        <span className="min-w-0 leading-relaxed text-[#2F3349] dark:text-[#E8ECF9]">
                          {subtask.task}
                        </span>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                        <span className="rounded-md border border-[#DFDAEE] bg-white px-1.5 py-0.5 text-[10px] font-semibold text-[#4C479E] dark:border-white/10 dark:bg-[#1B1E2E] dark:text-[#C8CEEC]">
                          {formatSpecialistLabel(subtask.specialist || decision.specialist)}
                        </span>
                        <span
                          className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${
                            effectiveTier === 'premium'
                              ? TIER_PILL_CLASSES.premium
                              : TIER_PILL_CLASSES.free
                          }`}
                        >
                          {effectiveTier === 'premium' ? 'Higher-quality model' : 'Free model'}
                        </span>
                        {subtaskModelLabel && (
                          <span
                            className="max-w-[180px] truncate rounded-md border border-[#E5E2F0] bg-white/80 px-1.5 py-0.5 text-[10px] font-medium text-[#666A86] dark:border-white/10 dark:bg-white/5 dark:text-[#9CA3C4]"
                            title={subtaskModelLabel}
                          >
                            {subtaskModelLabel}
                          </span>
                        )}
                        {resultStatus === 'completed' && (
                          <span title="Step completed" className="inline-flex">
                            <CheckCircle2
                              aria-label="Step completed"
                              className="h-3.5 w-3.5 shrink-0 text-[#2E7D67]"
                            />
                          </span>
                        )}
                        {resultStatus === 'error' && (
                          <span title="Step failed" className="inline-flex">
                            <AlertCircle
                              aria-label="Step failed"
                              className="h-3.5 w-3.5 shrink-0 text-[#B84752]"
                            />
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}

          {hasSteps && (
            <div>
              <div className="mb-1 text-[10px] font-bold tracking-wider text-[#6E728E] uppercase dark:text-[#98A0C4]">
                What I&apos;ll do
              </div>
              <ol className="list-decimal space-y-1 pl-5 leading-relaxed text-[#3A3E59] marker:font-semibold marker:text-[#7B74D6] dark:text-[#D9DEF3]">
                {decision.steps.map((step, idx) => (
                  <li key={idx}>{step}</li>
                ))}
              </ol>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
