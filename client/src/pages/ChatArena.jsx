import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownCircle,
  Check,
  CheckCircle2,
  Code2,
  ExternalLink,
  FileText,
  GripVertical,
  KeyRound,
  Layers,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import { API_URL, apiRequest, streamChat } from '../services/api.js';
import { useSessions } from '../context/SessionContext.jsx';
import ProgressionPane from '../components/ProgressionPane.jsx';
import MarkdownMessage from '../components/MarkdownMessage.jsx';
import SourcesFooter from '../components/SourcesFooter.jsx';
import OnboardingQuickStartCard from '../components/OnboardingQuickStartCard.jsx';
import { shouldShowColdStartGuard } from '../utils/keyReadiness.js';
import OrchestratorDecisionCard, {
  formatSpecialistLabel,
  normalizeSubtask,
  resolveSubtaskEffectiveTier,
} from '../components/OrchestratorDecisionCard.jsx';

const QUICKSTARTS = [
  {
    label: 'Ask a quick question',
    hint: 'Instant reply on a fast free model',
    icon: Sparkles,
    text: 'Tell me a funny pun in English',
  },
  {
    label: 'Plan a cloud deployment',
    hint: 'Multi-step plan — asks before using a premium model',
    icon: Layers,
    text: 'Deploy our Node.js backend to AWS EC2',
  },
  {
    label: 'Explain an architecture concept',
    hint: 'Plain-English breakdown of multi-provider failover',
    icon: FileText,
    text: 'Summarize how multi-provider failover protects free-tier apps',
  },
  {
    label: 'Draft a utility script',
    hint: 'Generate a PowerShell health check for localhost:3001',
    icon: Code2,
    text: 'Write a short PowerShell health check script for localhost:3001',
  },
];

const MANUAL_PROVIDERS = [
  { value: 'gemini', label: 'Gemini' },
  { value: 'groq', label: 'Groq' },
  { value: 'openrouter', label: 'OpenRouter' },
];

function formatProviderDisplayName(provider) {
  if (typeof provider !== 'string') return '';
  const trimmed = provider.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  const match = MANUAL_PROVIDERS.find((p) => p.value === lower);
  if (match) return match.label;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

const PROVIDER_BUSY_NOTICE =
  'Our AI providers are very busy right now. Please try again in a moment.';

function isProviderUnavailableError({ code, status, message } = {}) {
  const upperCode = String(code || '').trim().toUpperCase();
  if (
    upperCode === 'PROVIDER_UNAVAILABLE' ||
    upperCode === 'RATE_LIMIT_EXCEEDED' ||
    upperCode === 'SERVICE_UNAVAILABLE' ||
    status === 503
  ) {
    return true;
  }
  return /\b503\b|provider_unavailable|service unavailable|overloaded|high demand|temporarily unavailable/i.test(
    String(message || '')
  );
}

function formatFailoverNotice(failover) {
  if (!failover || typeof failover !== 'object') {
    return 'Switched providers automatically to keep your reply moving.';
  }
  const fromLabel = formatProviderDisplayName(
    failover.fromProvider ?? failover.failedProvider ?? failover.provider
  );
  const toLabel = formatProviderDisplayName(failover.toProvider);
  if (fromLabel && toLabel && fromLabel.toLowerCase() === toLabel.toLowerCase()) {
    return `Switched to a backup ${toLabel} model automatically to keep your reply moving.`;
  }
  if (fromLabel && toLabel) {
    return `Switched from ${fromLabel} to ${toLabel} automatically to keep your reply moving.`;
  }
  if (toLabel) {
    return `Switched to ${toLabel} automatically to keep your reply moving.`;
  }
  if (fromLabel) {
    return `Switched away from ${fromLabel} automatically to keep your reply moving.`;
  }
  return 'Switched providers automatically to keep your reply moving.';
}

function extractMessageFailovers(msg) {
  const meta = msg?.metadata && typeof msg.metadata === 'object' ? msg.metadata : null;
  if (!Array.isArray(meta?.failovers) || meta.failovers.length === 0) {
    return [];
  }
  return meta.failovers.filter((item) => item && typeof item === 'object');
}

function formatDecisionLabel(decision) {
  const upper = typeof decision === 'string' ? decision.trim().toUpperCase() : '';
  if (upper === 'APPROVE') return 'Approved';
  if (upper === 'DOWNGRADE') return 'Used free model';
  if (upper === 'REJECT') return 'Cancelled';
  return decision || '';
}

function formatTierLabel(tier) {
  const lower = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
  if (lower.includes('free')) return 'Free model';
  return 'Premium model';
}

function buildModelSpanEntry(
  span,
  fallbackAgent = 'specialist',
  fallbackTimestamp = undefined
) {
  if (!span || typeof span !== 'object') return null;

  const modelLabel =
    span.provider && span.modelName
      ? `${span.provider} · ${span.modelName}`
      : span.modelName || span.provider || null;

  const timingParts = [];
  if (span.ttftMs != null) timingParts.push(`TTFT ${span.ttftMs}ms`);
  if (span.latencyMs != null) timingParts.push(`${(Number(span.latencyMs) / 1000).toFixed(2)}s`);
  if (span.tokensPerSec != null) timingParts.push(`${span.tokensPerSec} tok/s`);

  const hasSplitTokens =
    span.promptTokens != null && span.completionTokens != null && span.totalTokens != null;
  const tokenPart = hasSplitTokens
    ? `${span.promptTokens} in → ${span.completionTokens} out (${span.totalTokens} tok)`
    : span.totalTokens != null
      ? `${span.totalTokens} tok`
      : null;

  const detailParts = [];
  if (tokenPart) detailParts.push(tokenPart);
  if (timingParts.length > 0) detailParts.push(timingParts.join(' · '));

  const resolvedTimestamp =
    span.timestamp ||
    (fallbackTimestamp !== undefined ? fallbackTimestamp : new Date().toISOString());

  return {
    modelLabel,
    tokensPerSec: span.tokensPerSec ?? null,
    totalTokens: Number(span.totalTokens || 0),
    latencyMs: span.latencyMs != null ? Number(span.latencyMs) : null,
    entry: {
      timestamp: resolvedTimestamp,
      kind: 'SPAN',
      title: `${formatSpecialistLabel(span.agent || fallbackAgent)} → ${modelLabel || 'model'}`,
      detail: detailParts.length > 0 ? detailParts.join(' · ') : null,
    },
  };
}

function extractMessageDecision(msg) {
  const meta = msg?.metadata && typeof msg.metadata === 'object' ? msg.metadata : null;
  const raw =
    meta?.orchestratorDecision && typeof meta.orchestratorDecision === 'object'
      ? meta.orchestratorDecision
      : null;
  if (!raw) return null;
  return {
    ...raw,
    decision: raw.decision ?? meta.decision ?? null,
    targetModel: meta.targetModel ?? raw.targetModel ?? null,
  };
}

function extractMessageSubtaskResults(msg) {
  const meta = msg?.metadata && typeof msg.metadata === 'object' ? msg.metadata : null;
  return Array.isArray(meta?.subtaskResults) ? meta.subtaskResults : undefined;
}

function extractMessageSources(msg) {
  const meta = msg?.metadata && typeof msg.metadata === 'object' ? msg.metadata : null;
  if (!Array.isArray(meta?.sources) || meta.sources.length === 0) {
    return [];
  }
  return meta.sources.filter(
    (item) =>
      (typeof item === 'string' && item.trim()) ||
      (item &&
        typeof item === 'object' &&
        typeof (item.filename ?? item.file_name) === 'string' &&
        String(item.filename ?? item.file_name).trim())
  );
}

function buildResolvedOrchestratorDecision(data, resolvedApproval, decision) {
  const fromData =
    data?.orchestratorDecision && typeof data.orchestratorDecision === 'object'
      ? data.orchestratorDecision
      : null;

  const hasApprovalContext = Boolean(
    resolvedApproval &&
      (resolvedApproval.specialist ||
        resolvedApproval.rationale ||
        (Array.isArray(resolvedApproval.steps) && resolvedApproval.steps.length > 0) ||
        (Array.isArray(resolvedApproval.subtasks) && resolvedApproval.subtasks.length > 0))
  );

  if (!fromData && !hasApprovalContext) return null;

  const steps =
    Array.isArray(fromData?.steps) && fromData.steps.length > 0
      ? fromData.steps
      : Array.isArray(data?.steps) && data.steps.length > 0
        ? data.steps
        : Array.isArray(resolvedApproval?.steps)
          ? resolvedApproval.steps
          : [];

  const subtasks =
    Array.isArray(fromData?.subtasks) && fromData.subtasks.length > 0
      ? fromData.subtasks
      : Array.isArray(data?.subtasks) && data.subtasks.length > 0
        ? data.subtasks
        : Array.isArray(resolvedApproval?.subtasks)
          ? resolvedApproval.subtasks
          : [];

  return {
    mode: fromData?.mode || 'ESCALATE',
    specialist:
      data?.specialist ||
      fromData?.specialist ||
      resolvedApproval?.specialist ||
      'general',
    targetModel:
      data?.targetModel ||
      (decision === 'DOWNGRADE'
        ? 'free'
        : fromData?.targetModel || resolvedApproval?.targetModel || 'premium'),
    decision,
    rationale:
      fromData?.rationale ??
      (typeof data?.rationale === 'string' ? data.rationale : null) ??
      resolvedApproval?.rationale ??
      null,
    steps,
    subtasks,
  };
}

function buildTurnsFromMessages(messageList, pendingApproval) {
  const safeMessages = Array.isArray(messageList) ? messageList : [];
  const turns = [];
  let openTurn = null;

  const finalizeOpenTurn = () => {
    if (!openTurn) return;
    if (openTurn.entries.length === 0) {
      openTurn.entries.push({
        timestamp: openTurn._timestamp,
        kind: 'START',
        title: 'Prompt saved',
        detail: null,
      });
    }
    turns.push({
      id: openTurn.id,
      prompt: openTurn.prompt,
      status: 'completed',
      activeSpecialist: null,
      lastModel: openTurn.lastModel,
      lastTokensPerSec: openTurn.lastTokensPerSec,
      totalTokens: openTurn.totalTokens,
      totalLatencyMs: openTurn.totalLatencyMs,
      failovers: openTurn.failovers,
      restored: true,
      entries: openTurn.entries,
    });
    openTurn = null;
  };

  safeMessages.forEach((msg, idx) => {
    if (!msg || typeof msg !== 'object') return;
    const timestamp = msg.created_at || null;

    if (msg.role === 'user') {
      finalizeOpenTurn();
      openTurn = {
        id: `restored-${msg.id || idx}`,
        prompt:
          typeof msg.content === 'string' && msg.content.trim()
            ? msg.content.trim()
            : 'Saved prompt',
        lastModel: null,
        lastTokensPerSec: null,
        totalTokens: 0,
        totalLatencyMs: 0,
        failovers: 0,
        entries: [],
        _timestamp: timestamp,
      };
      return;
    }

    if (msg.role !== 'assistant' && msg.role !== 'system') {
      return;
    }

    const baseTurn = openTurn || {
      id: `restored-${msg.id || idx}`,
      prompt: 'Saved turn',
      lastModel: null,
      lastTokensPerSec: null,
      totalTokens: 0,
      totalLatencyMs: 0,
      failovers: 0,
      entries: [],
      _timestamp: timestamp,
    };
    openTurn = null;

    const meta = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : null;
    const decisionObj = extractMessageDecision(msg);
    const rawDecision = String(decisionObj?.decision || meta?.decision || '')
      .trim()
      .toUpperCase();
    const isCancelled = rawDecision === 'REJECT' || msg.role === 'system';
    const specialist = decisionObj?.specialist || msg.agent || 'specialist';
    const targetModel = decisionObj?.targetModel || meta?.targetModel || null;
    const entries = [...baseTurn.entries];

    if (decisionObj || msg.agent) {
      const specialistLabel = formatSpecialistLabel(specialist);
      const routeParts = [];
      if (targetModel) routeParts.push(`Model tier: ${formatTierLabel(targetModel)}`);
      if (Array.isArray(decisionObj?.subtasks) && decisionObj.subtasks.length > 1) {
        routeParts.push(`${decisionObj.subtasks.length} steps`);
      }
      entries.push({
        timestamp: timestamp || baseTurn._timestamp,
        kind: 'ROUTE',
        title: decisionObj?.mode
          ? `Routed to ${specialistLabel} (${decisionObj.mode})`
          : `Handled by ${specialistLabel}`,
        detail: routeParts.length > 0 ? routeParts.join(' · ') : null,
      });
    }

    if (rawDecision || isCancelled) {
      entries.push({
        timestamp: timestamp || baseTurn._timestamp,
        kind: 'HITL',
        title: rawDecision
          ? `Your choice: ${formatDecisionLabel(rawDecision)}`
          : 'Request cancelled',
        detail: isCancelled
          ? 'No model was run'
          : targetModel
            ? `Model tier: ${formatTierLabel(targetModel)}`
            : null,
      });
    }

    const msgFailovers = extractMessageFailovers(msg);
    msgFailovers.forEach((failover) => {
      entries.push({
        timestamp: failover.timestamp || timestamp || baseTurn._timestamp,
        kind: 'FAIL',
        title: `Failover: ${
          failover.fromProvider || failover.failedProvider || failover.provider || 'provider'
        } → ${failover.toProvider || 'next'}`,
        detail: failover.reason || failover.code || 'Transient provider error',
      });
    });

    const rawSpans = isCancelled
      ? []
      : Array.isArray(meta?.modelSpans) && meta.modelSpans.length > 0
        ? meta.modelSpans
        : meta?.modelSpan
          ? [meta.modelSpan]
          : [];

    const formattedSpans = rawSpans
      .map((span) => buildModelSpanEntry(span, specialist, timestamp || baseTurn._timestamp))
      .filter(Boolean);

    formattedSpans.forEach((span) => entries.push(span.entry));

    if (!isCancelled && formattedSpans.length === 0) {
      entries.push({
        timestamp: timestamp || baseTurn._timestamp,
        kind: 'SPAN',
        title: `${formatSpecialistLabel(specialist)} → ${
          targetModel ? formatTierLabel(targetModel) : 'Saved response'
        }`,
        detail: 'Completed',
      });
    }

    const totalTokens = formattedSpans.reduce((sum, s) => sum + s.totalTokens, 0);
    const totalLatencyMs = formattedSpans.reduce(
      (sum, s) => sum + (s.latencyMs != null && Number.isFinite(s.latencyMs) ? s.latencyMs : 0),
      0
    );
    const lastSpan = formattedSpans[formattedSpans.length - 1] || null;

    turns.push({
      id: baseTurn.id,
      prompt: baseTurn.prompt,
      status: isCancelled ? 'cancelled' : 'completed',
      activeSpecialist: null,
      lastModel: isCancelled ? null : lastSpan?.modelLabel || null,
      lastTokensPerSec: isCancelled ? null : lastSpan?.tokensPerSec ?? null,
      totalTokens,
      totalLatencyMs,
      failovers: msgFailovers.length,
      restored: true,
      entries,
    });
  });

  if (pendingApproval) {
    const approvalTurn = openTurn || {
      id: `restored-approval-${pendingApproval.actionId || Date.now()}`,
      prompt: pendingApproval.prompt || 'Pending approval checkpoint',
      lastModel: null,
      lastTokensPerSec: null,
      totalTokens: 0,
      totalLatencyMs: 0,
      failovers: 0,
      entries: [],
      _timestamp: pendingApproval.createdAt || null,
    };
    openTurn = null;

    const approvalSpecialist = pendingApproval.specialist || null;
    const approvalEntries = [...approvalTurn.entries];
    if (approvalSpecialist) {
      approvalEntries.push({
        timestamp: approvalTurn._timestamp,
        kind: 'ROUTE',
        title: `Routed to ${formatSpecialistLabel(approvalSpecialist)}`,
        detail: pendingApproval.targetModel
          ? `Model tier: ${formatTierLabel(pendingApproval.targetModel)}`
          : null,
      });
    }
    approvalEntries.push({
      timestamp: approvalTurn._timestamp,
      kind: 'HITL',
      title: 'Waiting for your OK',
      detail: `${formatSpecialistLabel(approvalSpecialist || 'general')} · ${formatTierLabel(
        pendingApproval.targetModel || 'premium'
      )}`,
    });

    turns.push({
      id: approvalTurn.id,
      prompt: approvalTurn.prompt,
      status: 'awaiting_approval',
      activeSpecialist: approvalSpecialist,
      lastModel: null,
      lastTokensPerSec: null,
      totalTokens: approvalTurn.totalTokens,
      totalLatencyMs: approvalTurn.totalLatencyMs,
      failovers: approvalTurn.failovers,
      restored: true,
      entries: approvalEntries,
    });
  } else {
    finalizeOpenTurn();
  }

  return turns;
}

export default function ChatArena({
  progressionStyle = 'terminal',
  onChangeProgressionStyle,
  routingPreference = 'balanced',
  onUsageUpdated,
  onOpenLibrary,
  onOpenApiKeys,
  hasAnyConfiguredKey = true,
  keyStatusLoaded = false,
  quickStartDismissed = false,
  onDismissQuickStart,
}) {
  const {
    activeSessionId,
    messages,
    setMessages,
    pendingApproval,
    setPendingApproval,
    loadingThread,
    sessionError,
    refreshSessions,
    attachSessionId,
  } = useSessions();

  const [prompt, setPrompt] = useState('');
  const [routingMode, setRoutingMode] = useState('auto');
  const [preferredProvider, setPreferredProvider] = useState('gemini');
  const [status, setStatus] = useState('idle');
  const [streamingText, setStreamingText] = useState('');
  const [streamingDecision, setStreamingDecision] = useState(null);
  const [streamingFailovers, setStreamingFailovers] = useState([]);
  const [turnTraces, setTurnTraces] = useState([]);
  const [paneOpen, setPaneOpen] = useState(true);
  const [chatWidthPct, setChatWidthPct] = useState(60);
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 1024px)').matches
      : true
  );
  const [error, setError] = useState('');
  const [retryPrompt, setRetryPrompt] = useState('');
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [approvalQuotaBlocked, setApprovalQuotaBlocked] = useState(null);
  const [vaultDocuments, setVaultDocuments] = useState([]);
  const [loadingVaultDocs, setLoadingVaultDocs] = useState(false);
  const [vaultDocsError, setVaultDocsError] = useState('');
  const [docPickerOpen, setDocPickerOpen] = useState(false);
  const [selectedDocs, setSelectedDocs] = useState([]);

  const docPickerRef = useRef(null);

  async function loadVaultDocuments() {
    setLoadingVaultDocs(true);
    setVaultDocsError('');
    try {
      const data = await apiRequest('/api/vault/documents');
      const docs = Array.isArray(data?.documents) ? data.documents : [];
      setVaultDocuments(docs);
      setSelectedDocs((prev) =>
        prev.filter((sel) => docs.some((doc) => doc.id === sel.id))
      );
    } catch (err) {
      setVaultDocsError(err.message || 'Could not load documents.');
    } finally {
      setLoadingVaultDocs(false);
    }
  }

  function toggleSelectDoc(doc) {
    setSelectedDocs((prev) =>
      prev.some((item) => item.id === doc.id)
        ? prev.filter((item) => item.id !== doc.id)
        : [...prev, doc]
    );
  }

  useEffect(() => {
    loadVaultDocuments();
  }, []);

  useEffect(() => {
    if (!docPickerOpen) return undefined;
    loadVaultDocuments();

    function handlePointerDown(event) {
      if (docPickerRef.current && !docPickerRef.current.contains(event.target)) {
        setDocPickerOpen(false);
      }
    }
    function handleEsc(event) {
      if (event.key === 'Escape') setDocPickerOpen(false);
    }

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [docPickerOpen]);

  const activeRef = useRef(null);
  const hydratedSessionRef = useRef(null);
  const lastPromptRef = useRef('');
  const scrollEndRef = useRef(null);
  const approvalCardRef = useRef(null);
  const splitContainerRef = useRef(null);
  const draggingRef = useRef(false);
  const hasPendingApproval = Boolean(pendingApproval);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const mediaQuery = window.matchMedia('(min-width: 1024px)');
    const handleChange = (event) => setIsDesktop(event.matches);
    setIsDesktop(mediaQuery.matches);
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleChange);
      return () => mediaQuery.removeEventListener('change', handleChange);
    }
    mediaQuery.addListener(handleChange);
    return () => mediaQuery.removeListener(handleChange);
  }, []);

  useEffect(() => {
    if (activeRef.current && activeRef.current.sessionId === activeSessionId) {
      hydratedSessionRef.current = activeSessionId;
      return;
    }
    if (activeRef.current) {
      activeRef.current.controller.abort();
      activeRef.current = null;
    }
    hydratedSessionRef.current = null;
    setStreamingText('');
    setStreamingDecision(null);
    setStreamingFailovers([]);
    setTurnTraces([]);
    setError('');
    setRetryPrompt('');
    lastPromptRef.current = '';
    setStatus(pendingApproval ? 'awaiting_approval' : 'idle');
  }, [activeSessionId]);

  useEffect(() => {
    if (loadingThread || activeRef.current) return;
    if (!activeSessionId) {
      if (messages.length === 0 && !pendingApproval) {
        setTurnTraces([]);
      }
      hydratedSessionRef.current = null;
      return;
    }
    if (hydratedSessionRef.current === activeSessionId) return;

    hydratedSessionRef.current = activeSessionId;
    if (messages.length === 0 && !pendingApproval) {
      setTurnTraces([]);
      return;
    }
    setTurnTraces(buildTurnsFromMessages(messages, pendingApproval));
  }, [activeSessionId, loadingThread, messages, pendingApproval]);

  useEffect(() => {
    if (!activeRef.current) {
      setStatus(pendingApproval ? 'awaiting_approval' : 'idle');
    }
  }, [pendingApproval]);

  useEffect(() => {
    setApprovalQuotaBlocked(null);
  }, [activeSessionId, pendingApproval?.actionId]);

  useEffect(() => {
    if (!hasPendingApproval) {
      scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, streamingText, streamingDecision, streamingFailovers, hasPendingApproval]);

  useEffect(() => {
    if (hasPendingApproval) {
      approvalCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [hasPendingApproval, pendingApproval?.actionId]);

  useEffect(() => {
    return () => {
      activeRef.current?.controller.abort();
    };
  }, []);

  useEffect(() => {
    function onPointerMove(e) {
      if (!draggingRef.current || !splitContainerRef.current) return;
      const rect = splitContainerRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const nextPct = ((e.clientX - rect.left) / rect.width) * 100;
      setChatWidthPct(Math.min(76, Math.max(36, nextPct)));
    }
    function onPointerUp() {
      draggingRef.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    }
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, []);

  function startDragging() {
    draggingRef.current = true;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }

  function handleClearTraces() {
    setTurnTraces([]);
  }

  function updateTurn(turnId, updater) {
    setTurnTraces((prev) =>
      prev.map((turn) => (turn.id === turnId ? updater(turn) : turn))
    );
  }

  function getRetryPrompt(preferredPrompt) {
    if (typeof preferredPrompt === 'string' && preferredPrompt.trim()) {
      return preferredPrompt.trim();
    }
    if (typeof lastPromptRef.current === 'string' && lastPromptRef.current.trim()) {
      return lastPromptRef.current.trim();
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg?.role === 'user' && typeof msg.content === 'string' && msg.content.trim()) {
        return msg.content.trim();
      }
    }
    return '';
  }

  async function reconcileSessionFromServer(targetSessionId) {
    if (!targetSessionId) {
      setPendingApproval(null);
      setStatus('idle');
      return null;
    }
    try {
      const hydrated = await apiRequest(
        `/api/sessions/${encodeURIComponent(targetSessionId)}`
      );
      if (Array.isArray(hydrated?.messages)) {
        setMessages(hydrated.messages);
      }
      const nextPending = hydrated?.pendingApproval || null;
      setPendingApproval(nextPending);
      setStatus(nextPending ? 'awaiting_approval' : 'idle');
      await refreshSessions();
      return hydrated;
    } catch {
      setPendingApproval(null);
      setStatus('idle');
      await refreshSessions();
      return null;
    }
  }

  async function startStream(overridePrompt) {
    const text = (overridePrompt ?? prompt).trim();
    if (!text || activeRef.current || pendingApproval || needsApiKey) return;
    setDocPickerOpen(false);
    const activeSelectedDocs = selectedDocs.map((d) => ({
      id: d.id,
      fileName: d.file_name,
    }));
    const activeDocumentIds = activeSelectedDocs.map((d) => d.id);

    lastPromptRef.current = text;
    const turnId = `turn-${Date.now()}`;
    const turnStartedAt = performance.now();

    const task = {
      controller: new AbortController(),
      streamId: null,
      sessionId: activeSessionId || null,
      stopRequested: false,
    };

    activeRef.current = task;
    setPrompt('');
    setError('');
    setRetryPrompt('');
    setStreamingText('');
    setStreamingDecision(null);
    setStreamingFailovers([]);
    setStatus('streaming');
    setPaneOpen(true);

    setTurnTraces((prev) => [
      ...prev,
      {
        id: turnId,
        prompt: text,
        status: 'streaming',
        activeSpecialist: null,
        lastModel: null,
        lastTokensPerSec: null,
        totalTokens: 0,
        totalLatencyMs: 0,
        failovers: 0,
        entries: [
          {
            timestamp: new Date().toISOString(),
            kind: 'START',
            title: `Sending request (${
              routingMode === 'manual'
                ? MANUAL_PROVIDERS.find((p) => p.value === preferredProvider)?.label ||
                  preferredProvider
                : 'Auto'
            })`,
            detail: null,
          },
        ],
      },
    ]);

    const optimisticUserMsg = {
      id: `local-user-${Date.now()}`,
      role: 'user',
      content: text,
      ...(activeSelectedDocs.length > 0
        ? { metadata: { selectedDocuments: activeSelectedDocs } }
        : {}),
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUserMsg]);

    let accumulated = '';
    let assistantAgent = 'specialist';
    let liveOrchestratorDecision = null;
    let liveSubtaskResults = null;
    let liveSources = null;
    const liveModelSpans = [];
    const liveFailovers = [];

    try {
      const response = await streamChat({
        prompt: text,
        sessionId: activeSessionId || undefined,
        preferredProvider:
          routingMode === 'manual' ? preferredProvider : undefined,
        routingPreference,
        documentIds: activeDocumentIds,
        signal: task.controller.signal,
      });

      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        let errCode = null;
        try {
          const errBody = await response.json();
          errCode = errBody?.error || null;
          if (errBody?.message || errBody?.error) {
            message = errBody.message || errBody.error;
          }
        } catch {
          // ignore non-JSON body
        }
        if (response.status === 429 || errCode === 'DAILY_QUOTA_EXCEEDED') {
          onUsageUpdated?.();
        }
        if (response.status === 409 && errCode === 'PENDING_APPROVAL_EXISTS') {
          await reconcileSessionFromServer(activeSessionId);
        }
        const err = new Error(message);
        err.status = response.status;
        err.code = errCode;
        throw err;
      }

      if (!response.body) {
        throw new Error('Streaming is unsupported in this browser.');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let terminalEvent = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');

        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';

        for (const frame of frames) {
          if (!frame.trim() || frame.startsWith(':')) continue;

          const event = frame.match(/^event:\s*(.+)$/m)?.[1]?.trim();
          const raw = frame.match(/^data:\s*(.+)$/m)?.[1]?.trim();
          if (!event || !raw) continue;

          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            data = { raw };
          }

          if (event === 'ready') {
            task.streamId = data.streamId;
            if (data.sessionId) {
              task.sessionId = data.sessionId;
              if (data.sessionId !== activeSessionId) {
                attachSessionId(data.sessionId);
              }
            }
          }

          if (task.stopRequested && event !== 'cancelled') continue;

          if (event === 'workflow_trace') {
            const stage = data.stage || 'trace';
            updateTurn(turnId, (turn) => ({
              ...turn,
              activeSpecialist: data.specialist || turn.activeSpecialist,
              entries: [
                ...turn.entries,
                {
                  timestamp: data.timestamp || new Date().toISOString(),
                  kind:
                    stage === 'routing'
                      ? 'ROUTE'
                      : stage === 'awaiting_approval'
                        ? 'HITL'
                        : stage === 'completed'
                          ? 'DONE'
                          : 'STAGE',
                  title:
                    stage === 'specialist_active'
                      ? `${formatSpecialistLabel(data.specialist)} assistant working`
                      : stage === 'routing'
                        ? 'Understanding your request'
                        : stage === 'awaiting_approval'
                          ? 'Waiting for your OK'
                          : `Step: ${stage.replace(/_/g, ' ')}`,
                  detail: data.model ? `Model: ${data.model}` : null,
                },
              ],
            }));
          }

          if (event === 'model_span') {
            if (data && typeof data === 'object') {
              liveModelSpans.push(data);
            }
            const formatted = buildModelSpanEntry(data, 'specialist');
            if (formatted) {
              updateTurn(turnId, (turn) => ({
                ...turn,
                lastModel: formatted.modelLabel || turn.lastModel,
                lastTokensPerSec: formatted.tokensPerSec ?? turn.lastTokensPerSec,
                totalTokens: turn.totalTokens + formatted.totalTokens,
                entries: [...turn.entries, formatted.entry],
              }));
            }
          }

          if (event === 'failover') {
            accumulated = '';
            assistantAgent = 'specialist';
            setStreamingText('');
            const failoverRecord = {
              fromProvider: data?.fromProvider || data?.failedProvider || data?.provider || null,
              toProvider: data?.toProvider || null,
              reason: data?.reason || data?.code || null,
              timestamp: data?.timestamp || new Date().toISOString(),
            };
            liveFailovers.push(failoverRecord);
            setStreamingFailovers([...liveFailovers]);
            updateTurn(turnId, (turn) => ({
              ...turn,
              failovers: turn.failovers + 1,
              entries: [
                ...turn.entries,
                {
                  timestamp: failoverRecord.timestamp,
                  kind: 'FAIL',
                  title: `Failover: ${data.fromProvider || data.provider || 'provider'} → ${
                    data.toProvider || 'next'
                  }`,
                  detail: data.reason || data.code || 'Transient provider error',
                },
              ],
            }));
          }

          if (event === 'orchestrator_decision') {
            if (data && typeof data === 'object') {
              liveOrchestratorDecision = data;
              setStreamingDecision(data);
            }
          }

          if (event === 'sources') {
            if (Array.isArray(data?.sources) && data.sources.length > 0) {
              liveSources = data.sources;
            }
          }

          if (event === 'token') {
            accumulated += data.content || '';
            if (data.agent) assistantAgent = data.agent;
            setStreamingText(accumulated);
          }

          if (event === 'approval_required') {
            const enrichedApproval = {
              ...data,
              rationale: data.rationale ?? liveOrchestratorDecision?.rationale ?? null,
              subtasks:
                Array.isArray(data.subtasks) && data.subtasks.length > 0
                  ? data.subtasks
                  : Array.isArray(liveOrchestratorDecision?.subtasks)
                    ? liveOrchestratorDecision.subtasks
                    : [],
              steps:
                Array.isArray(data.steps) && data.steps.length > 0
                  ? data.steps
                  : Array.isArray(liveOrchestratorDecision?.steps)
                    ? liveOrchestratorDecision.steps
                    : [],
            };
            setStreamingDecision(null);
            setStreamingFailovers([]);
            setPendingApproval(enrichedApproval);
            setStatus('awaiting_approval');
            updateTurn(turnId, (turn) => ({
              ...turn,
              status: 'awaiting_approval',
              totalLatencyMs: Math.round(performance.now() - turnStartedAt),
            }));
            refreshSessions();
          }

          if (event === 'done') {
            terminalEvent = true;
            const totalLatencyMs = Math.round(performance.now() - turnStartedAt);
            if (data.status === 'awaiting_approval') {
              setStatus('awaiting_approval');
              setStreamingDecision(null);
              setStreamingFailovers([]);
            } else {
              setStatus('completed');
              updateTurn(turnId, (turn) => ({
                ...turn,
                status: 'completed',
                activeSpecialist: null,
                totalLatencyMs,
              }));
              const finalDecision =
                (data.orchestratorDecision && typeof data.orchestratorDecision === 'object'
                  ? data.orchestratorDecision
                  : null) || liveOrchestratorDecision;
              const finalSubtaskResults = Array.isArray(data.subtaskResults)
                ? data.subtaskResults
                : liveSubtaskResults;
              const finalModelSpans =
                Array.isArray(data.modelSpans) && data.modelSpans.length > 0
                  ? data.modelSpans
                  : liveModelSpans.length > 0
                    ? liveModelSpans
                    : null;
              const finalModelSpan =
                data.modelSpan ||
                (finalModelSpans
                  ? [...finalModelSpans]
                      .reverse()
                      .find((s) => String(s?.agent || '').trim().toLowerCase() !== 'supervisor') ||
                    finalModelSpans[finalModelSpans.length - 1]
                  : null);
              const finalFailovers =
                Array.isArray(data.failovers) && data.failovers.length > 0
                  ? data.failovers
                  : liveFailovers.length > 0
                    ? [...liveFailovers]
                    : null;
              const finalSources =
                Array.isArray(data.sources) && data.sources.length > 0
                  ? data.sources
                  : Array.isArray(liveSources) && liveSources.length > 0
                    ? liveSources
                    : null;
              if (accumulated.trim()) {
                setMessages((prev) => [
                  ...prev,
                  {
                    id: `local-assistant-${Date.now()}`,
                    role: 'assistant',
                    content: accumulated,
                    agent: assistantAgent,
                    ...(finalDecision ||
                    finalModelSpan ||
                    finalModelSpans ||
                    finalFailovers ||
                    finalSources ||
                    (Array.isArray(finalSubtaskResults) && finalSubtaskResults.length > 0)
                      ? {
                          metadata: {
                            ...(finalDecision ? { orchestratorDecision: finalDecision } : {}),
                            ...(finalModelSpan ? { modelSpan: finalModelSpan } : {}),
                            ...(finalModelSpans ? { modelSpans: finalModelSpans } : {}),
                            ...(finalFailovers ? { failovers: finalFailovers } : {}),
                            ...(finalSources ? { sources: finalSources } : {}),
                            ...(Array.isArray(finalSubtaskResults) && finalSubtaskResults.length > 0
                              ? { subtaskResults: finalSubtaskResults }
                              : {}),
                          },
                        }
                      : {}),
                    created_at: new Date().toISOString(),
                  },
                ]);
                setStreamingText('');
              }
              setStreamingDecision(null);
              setStreamingFailovers([]);
              refreshSessions();
              onUsageUpdated?.();
            }
          }

          if (event === 'cancelled') {
            terminalEvent = true;
            setStatus('cancelled');
            setStreamingDecision(null);
            setStreamingFailovers([]);
            updateTurn(turnId, (turn) => ({
              ...turn,
              status: 'cancelled',
              activeSpecialist: null,
              totalLatencyMs: Math.round(performance.now() - turnStartedAt),
            }));
          }

          if (event === 'error') {
            terminalEvent = true;
            setStatus('error');
            setStreamingDecision(null);
            setStreamingFailovers([]);
            const rawMsg = data.message || data.code || 'Stream failed.';
            const isBusy = isProviderUnavailableError({
              code: data.code,
              status: data.status,
              message: rawMsg,
            });
            const msg = isBusy ? PROVIDER_BUSY_NOTICE : rawMsg;
            setError(msg);
            if (isBusy || data.retryable) {
              setRetryPrompt(text);
            }
            if (
              data.code === 'DAILY_QUOTA_EXCEEDED' ||
              /429|quota|rate.?limit/i.test(`${data.code || ''} ${msg}`)
            ) {
              onUsageUpdated?.();
            }
            updateTurn(turnId, (turn) => ({
              ...turn,
              status: 'error',
              activeSpecialist: null,
              totalLatencyMs: Math.round(performance.now() - turnStartedAt),
              entries: [
                ...turn.entries,
                {
                  timestamp: new Date().toISOString(),
                  kind: 'ERR',
                  title: data.code || 'Execution error',
                  detail: msg,
                },
              ],
            }));
          }
        }
      }

      if (!terminalEvent) {
        setStreamingDecision(null);
        setStreamingFailovers([]);
        if (task.stopRequested) {
          setStatus('cancelled');
          updateTurn(turnId, (turn) => ({
            ...turn,
            status: 'cancelled',
            activeSpecialist: null,
            totalLatencyMs: Math.round(performance.now() - turnStartedAt),
          }));
        } else {
          setStatus('error');
          setError('Stream closed unexpectedly.');
          updateTurn(turnId, (turn) => ({
            ...turn,
            status: 'error',
            activeSpecialist: null,
            totalLatencyMs: Math.round(performance.now() - turnStartedAt),
          }));
        }
      }
    } catch (err) {
      setStreamingDecision(null);
      setStreamingFailovers([]);
      if (task.stopRequested || err.name === 'AbortError') {
        setStatus('cancelled');
        updateTurn(turnId, (turn) => ({
          ...turn,
          status: 'cancelled',
          activeSpecialist: null,
          totalLatencyMs: Math.round(performance.now() - turnStartedAt),
        }));
      } else {
        setStatus('error');
        const isBusy = isProviderUnavailableError({
          code: err.code,
          status: err.status,
          message: err.message,
        });
        setError(isBusy ? PROVIDER_BUSY_NOTICE : err.message || 'Failed to send prompt.');
        if (isBusy) {
          setRetryPrompt(text);
        }
        updateTurn(turnId, (turn) => ({
          ...turn,
          status: 'error',
          activeSpecialist: null,
          totalLatencyMs: Math.round(performance.now() - turnStartedAt),
          entries: [
            ...turn.entries,
            {
              timestamp: new Date().toISOString(),
              kind: 'ERR',
              title: 'Request failed',
              detail: err.message,
            },
          ],
        }));
      }
    } finally {
      if (activeRef.current === task) {
        activeRef.current = null;
      }
    }
  }

  async function stopStream() {
    const task = activeRef.current;
    if (!task || task.stopRequested) return;

    task.stopRequested = true;
    setStatus('stopping');

    try {
      if (task.streamId) {
        await fetch(`${API_URL}/api/chat/stream/${task.streamId}/cancel`, {
          method: 'POST',
          credentials: 'include',
          signal: AbortSignal.timeout(5000),
        });
        return;
      }
    } catch (err) {
      setError(`Cancel failed: ${err.message}`);
    }
    task.controller.abort();
  }

  async function handleApprovalDecision(decision) {
    if (!pendingApproval?.actionId || decisionBusy) return;
    const resolvedApproval = pendingApproval;
    setDecisionBusy(true);
    setError('');
    setRetryPrompt('');
    setApprovalQuotaBlocked(null);

    try {
      const data = await apiRequest(
        `/api/chat/actions/${encodeURIComponent(resolvedApproval.actionId)}/decide`,
        {
          method: 'POST',
          body: { decision },
        }
      );

      setPendingApproval(null);
      setStatus(decision === 'REJECT' ? 'cancelled' : data.status || 'completed');

      const hitlEntry = {
        timestamp: new Date().toISOString(),
        kind: 'HITL',
        title: `Your choice: ${formatDecisionLabel(decision)}`,
        detail: data.targetModel ? `Model tier: ${formatTierLabel(data.targetModel)}` : null,
      };

      const rawSpans =
        decision === 'REJECT'
          ? []
          : Array.isArray(data.modelSpans) && data.modelSpans.length > 0
            ? data.modelSpans
            : data.modelSpan
              ? [data.modelSpan]
              : [];

      const formattedSpans = rawSpans
        .map((span) => buildModelSpanEntry(span, data.specialist || resolvedApproval?.specialist || 'specialist'))
        .filter(Boolean);

      const postEntries = [hitlEntry, ...formattedSpans.map((s) => s.entry)];

      if (decision !== 'REJECT' && formattedSpans.length === 0) {
        const latencyLabel =
          data.latencyMs != null ? `${(Number(data.latencyMs) / 1000).toFixed(2)}s` : null;
        postEntries.push({
          timestamp: new Date().toISOString(),
          kind: 'SPAN',
          title: `${formatSpecialistLabel(data.specialist || resolvedApproval?.specialist)} → ${formatTierLabel(
            data.targetModel || 'free'
          )}`,
          detail: latencyLabel ? `Completed · ${latencyLabel}` : 'Completed',
        });
      }

      const addedTokens = formattedSpans.reduce((sum, s) => sum + s.totalTokens, 0);
      const lastSpan = formattedSpans[formattedSpans.length - 1] || null;
      const addedLatencyMs =
        decision === 'REJECT'
          ? 0
          : data.latencyMs != null
            ? Number(data.latencyMs)
            : lastSpan?.latencyMs != null
              ? lastSpan.latencyMs
              : 0;

      setTurnTraces((prev) => {
        const nextStatus = decision === 'REJECT' ? 'cancelled' : 'completed';
        if (prev.length === 0) {
          return [
            {
              id: `turn-resumed-${Date.now()}`,
              prompt: resolvedApproval?.prompt || 'Resumed approval checkpoint',
              status: nextStatus,
              activeSpecialist: null,
              lastModel: decision === 'REJECT' ? null : lastSpan?.modelLabel || null,
              lastTokensPerSec: decision === 'REJECT' ? null : lastSpan?.tokensPerSec ?? null,
              totalTokens: addedTokens,
              totalLatencyMs: addedLatencyMs,
              failovers: 0,
              entries: postEntries,
            },
          ];
        }
        const last = prev[prev.length - 1];
        const updated = {
          ...last,
          status: nextStatus,
          activeSpecialist: null,
          lastModel: decision === 'REJECT' ? null : lastSpan?.modelLabel || last.lastModel,
          lastTokensPerSec:
            decision === 'REJECT' ? null : lastSpan?.tokensPerSec ?? last.lastTokensPerSec,
          totalTokens: last.totalTokens + addedTokens,
          totalLatencyMs: last.totalLatencyMs + addedLatencyMs,
          entries: [...last.entries, ...postEntries],
        };
        return [...prev.slice(0, -1), updated];
      });

      const replyText =
        decision === 'REJECT'
          ? 'Request cancelled — no model was run.'
          : data.output || 'Request completed.';

      const resolvedOrchestratorDecision = buildResolvedOrchestratorDecision(
        data,
        resolvedApproval,
        decision
      );
      const resolvedSubtaskResults =
        decision === 'REJECT'
          ? undefined
          : Array.isArray(data.subtaskResults) && data.subtaskResults.length > 0
            ? data.subtaskResults
            : undefined;
      const resolvedSources =
        decision === 'REJECT'
          ? undefined
          : Array.isArray(data.sources) && data.sources.length > 0
            ? data.sources
            : undefined;

      setMessages((prev) => [
        ...prev,
        {
          id: `local-decision-${Date.now()}`,
          role: decision === 'REJECT' ? 'system' : 'assistant',
          content: replyText,
          agent: data.specialist || resolvedApproval?.specialist || 'specialist',
          metadata: {
            decision,
            targetModel: data.targetModel,
            ...(data.modelSpan ? { modelSpan: data.modelSpan } : {}),
            ...(Array.isArray(data.modelSpans) && data.modelSpans.length > 0
              ? { modelSpans: data.modelSpans }
              : {}),
            ...(resolvedOrchestratorDecision
              ? { orchestratorDecision: resolvedOrchestratorDecision }
              : {}),
            ...(resolvedSubtaskResults ? { subtaskResults: resolvedSubtaskResults } : {}),
            ...(resolvedSources ? { sources: resolvedSources } : {}),
          },
          created_at: new Date().toISOString(),
        },
      ]);

      onUsageUpdated?.();
      await refreshSessions();
    } catch (err) {
      const isDailyQuotaExceeded =
        err.status === 429 &&
        (err.data?.error === 'DAILY_QUOTA_EXCEEDED' ||
          /DAILY_QUOTA_EXCEEDED/i.test(err.message || ''));

      if (isDailyQuotaExceeded) {
        setApprovalQuotaBlocked({
          code: err.data?.error || 'DAILY_QUOTA_EXCEEDED',
          message:
            'Your daily premium model allowance has been used up for today. It resets automatically at 00:00 UTC.',
          remainingTokens: err.data?.remainingTokens ?? 0,
        });
        setTurnTraces((prev) => {
          if (prev.length === 0) return prev;
          const last = prev[prev.length - 1];
          return [
            ...prev.slice(0, -1),
            {
              ...last,
              status: 'awaiting_approval',
              entries: [
                ...last.entries,
                {
                  timestamp: new Date().toISOString(),
                  kind: 'ERR',
                  title: 'Daily premium allowance reached',
                  detail: 'Waiting for your choice — pick Use Free Model Instead or Cancel.',
                },
              ],
            },
          ];
        });
        onUsageUpdated?.();
      } else if (err.status === 409) {
        const targetSessionId = resolvedApproval?.sessionId || activeSessionId;
        await reconcileSessionFromServer(targetSessionId);
        setError('That approval request was no longer active. Your conversation has been refreshed.');
      } else if (
        err.data?.actionResolved === true ||
        isProviderUnavailableError({
          code: err.data?.code || err.data?.error,
          status: err.status,
          message: err.data?.message || err.message,
        })
      ) {
        const targetSessionId = resolvedApproval?.sessionId || activeSessionId;
        const isBusy = isProviderUnavailableError({
          code: err.data?.code || err.data?.error,
          status: err.status,
          message: err.data?.message || err.message,
        });
        const displayMsg = isBusy
          ? PROVIDER_BUSY_NOTICE
          : err.data?.message ||
            'Could not complete this request. Please try sending your message again.';

        setPendingApproval(null);
        setStatus('idle');
        await reconcileSessionFromServer(targetSessionId);
        setError(displayMsg);

        const promptToRetry = getRetryPrompt(resolvedApproval?.prompt);
        if (promptToRetry) {
          setRetryPrompt(promptToRetry);
        }

        setTurnTraces((prev) => {
          if (prev.length === 0) return prev;
          const last = prev[prev.length - 1];
          return [
            ...prev.slice(0, -1),
            {
              ...last,
              status: 'error',
              entries: [
                ...last.entries,
                {
                  timestamp: new Date().toISOString(),
                  kind: 'ERR',
                  title: isBusy ? 'Providers temporarily busy' : 'Approval execution failed',
                  detail: displayMsg,
                },
              ],
            },
          ];
        });
      } else {
        setError(`Could not complete your choice: ${err.data?.message || err.message}`);
      }
    } finally {
      setDecisionBusy(false);
    }
  }

  function handleKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      startStream();
    }
  }

  const busy = ['streaming', 'stopping'].includes(status);
  const needsApiKey = shouldShowColdStartGuard({
    keyStatusLoaded,
    hasAnyConfiguredKey,
  });
  const isEmpty =
    messages.length === 0 && !streamingText && !streamingDecision && !pendingApproval;
  const showSplitPane = !isEmpty && paneOpen;
  const isSplitActive = isDesktop && showSplitPane;

  const composerBlock = (
    <div className="w-full min-w-0">
      <div className="mb-2 flex items-center justify-center">
        <div className="flex flex-col items-center">
          <div
            role="group"
            aria-label="Routing mode"
            className="inline-flex rounded-xl border border-[#DFDCEB] bg-[#F6F4FB] p-0.5 text-[11px] font-semibold"
          >
            <button
              type="button"
              aria-pressed={routingMode === 'auto'}
              disabled={busy || Boolean(pendingApproval)}
              onClick={() => setRoutingMode('auto')}
              className={`cursor-pointer rounded-lg px-4 py-1 transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                routingMode === 'auto'
                  ? 'bg-[#DDE8FB] text-[#284D85] shadow-2xs'
                  : 'text-[#737794] hover:text-[#2B2E45]'
              }`}
            >
              Auto
            </button>
            <button
              type="button"
              aria-pressed={routingMode === 'manual'}
              disabled={busy || Boolean(pendingApproval)}
              onClick={() => setRoutingMode('manual')}
              className={`cursor-pointer rounded-lg px-4 py-1 transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                routingMode === 'manual'
                  ? 'bg-[#ECE8FA] text-[#4C479E] shadow-2xs'
                  : 'text-[#737794] hover:text-[#2B2E45]'
              }`}
            >
              Manual
            </button>
          </div>

          {routingMode === 'manual' && (
            <div
              role="group"
              aria-label="Manual provider"
              className="mt-2 inline-flex flex-wrap justify-center gap-1.5"
            >
              {MANUAL_PROVIDERS.map((provider) => (
                <button
                  key={provider.value}
                  type="button"
                  aria-pressed={preferredProvider === provider.value}
                  disabled={busy || Boolean(pendingApproval)}
                  onClick={() => setPreferredProvider(provider.value)}
                  className={`cursor-pointer rounded-full border px-3 py-1 text-[11px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                    preferredProvider === provider.value
                      ? 'border-[#BDB4E8] bg-[#ECE8FA] text-[#4C479E]'
                      : 'border-[#E5E1F3] bg-white text-[#737794] hover:border-[#C7BFEA] hover:text-[#4C479E]'
                  }`}
                >
                  {provider.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {needsApiKey && (
        <div
          role="status"
          aria-label="API key required"
          className="mb-2.5 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[#F1CD86] bg-[#FFFBF2] px-3.5 py-2.5 text-xs text-[#7A5415] shadow-2xs"
        >
          <div className="flex min-w-0 items-center gap-2">
            <KeyRound className="h-4 w-4 shrink-0 text-[#D98A1B]" />
            <span className="font-medium leading-snug">
              Add an API key to send messages. Free keys work with Gemini, Groq, or OpenRouter.
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenApiKeys}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-[#3A3E59] px-3 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-[#4B5072]"
          >
            <KeyRound className="h-3 w-3" />
            <span>Open API Keys</span>
          </button>
        </div>
      )}

      {selectedDocs.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5 px-1">
          {selectedDocs.map((doc) => (
            <span
              key={doc.id}
              className="inline-flex max-w-[260px] items-center gap-1.5 rounded-full border border-[#CFC7EE] bg-[#F3F1FC] py-1 pl-2.5 pr-1.5 text-[11px] font-semibold text-[#4C479E]"
              title={doc.file_name}
            >
              <FileText className="h-3 w-3 shrink-0" />
              <span className="truncate">{doc.file_name}</span>
              <button
                type="button"
                disabled={busy || Boolean(pendingApproval) || needsApiKey}
                onClick={() => toggleSelectDoc(doc)}
                aria-label={`Remove ${doc.file_name}`}
                className="flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#6B65B8] hover:bg-[#E2DCF8] hover:text-[#2B2E45] disabled:opacity-50"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          {selectedDocs.length > 1 && (
            <button
              type="button"
              disabled={busy || Boolean(pendingApproval) || needsApiKey}
              onClick={() => setSelectedDocs([])}
              className="cursor-pointer px-1.5 py-0.5 text-[11px] font-medium text-[#7C809C] hover:text-[#2B2E45] disabled:opacity-50"
            >
              Clear all
            </button>
          )}
        </div>
      )}

      <div
        ref={docPickerRef}
        className={`relative flex w-full min-w-0 items-end gap-2 rounded-full border bg-white px-2.5 py-2 shadow-xs transition-colors sm:px-3 ${
          needsApiKey
            ? 'border-[#E6E2F2] bg-[#FAF9FD]'
            : pendingApproval
              ? 'border-[#F1CD86] bg-[#FFFDF8]'
              : 'border-[#DCD7EE] focus-within:border-[#7B74D6]'
        }`}
      >
        {docPickerOpen && (
          <div
            role="dialog"
            aria-label="Select documents to analyze"
            className="absolute bottom-full left-0 z-30 mb-2 w-[min(340px,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-[#DFDAEE] bg-white shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-[#EFEBF7] bg-[#FAF9FD] px-3.5 py-2.5">
              <div>
                <div className="text-xs font-bold text-[#2B2E45]">
                  Analyze Specific Document
                </div>
                <div className="text-[10px] text-[#7D829C]">
                  {selectedDocs.length > 0
                    ? `${selectedDocs.length} selected`
                    : 'Default: search all documents'}
                </div>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={loadVaultDocuments}
                  disabled={loadingVaultDocs}
                  title="Refresh document list"
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[#6E728E] hover:bg-[#EFEBFB] hover:text-[#2B2E45] disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${loadingVaultDocs ? 'animate-spin' : ''}`}
                  />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDocPickerOpen(false);
                    onOpenLibrary?.();
                  }}
                  title="Go to Documents page to upload"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[#E5E1F3] bg-white px-2 py-1 text-[10px] font-semibold text-[#4C479E] hover:bg-[#F3F1FC]"
                >
                  <span>Upload</span>
                  <ExternalLink className="h-3 w-3" />
                </button>
              </div>
            </div>

            <div className="max-h-60 overflow-y-auto p-2">
              {vaultDocsError && (
                <div className="mb-1.5 rounded-lg bg-[#FFF5F5] px-2.5 py-2 text-[11px] text-[#B84752]">
                  {vaultDocsError}
                </div>
              )}

              {loadingVaultDocs && vaultDocuments.length === 0 ? (
                <div className="px-3 py-4 text-center text-xs text-[#8387A1]">
                  Loading documents...
                </div>
              ) : vaultDocuments.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[#E4E0F2] bg-[#FAF9FD] px-3 py-4 text-center">
                  <p className="text-xs text-[#6E728E]">
                    No documents uploaded yet.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setDocPickerOpen(false);
                      onOpenLibrary?.();
                    }}
                    className="mt-2 cursor-pointer rounded-full bg-[#3A3E59] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[#4B5072]"
                  >
                    Open Documents
                  </button>
                </div>
              ) : (
                <div className="space-y-1">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedDocs([]);
                      setDocPickerOpen(false);
                    }}
                    className={`flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-2 text-left text-xs transition-colors ${
                      selectedDocs.length === 0
                        ? 'bg-[#F0EDFB] font-semibold text-[#3C3785]'
                        : 'text-[#5C607B] hover:bg-[#F7F5FC]'
                    }`}
                  >
                    <span>All Documents (Auto)</span>
                    {selectedDocs.length === 0 && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-[#5A5FA8]" />
                    )}
                  </button>

                  <div className="my-1 border-t border-[#F0ECF8]" />

                  {vaultDocuments.map((doc) => {
                    const isSelected = selectedDocs.some((s) => s.id === doc.id);
                    return (
                      <button
                        key={doc.id}
                        type="button"
                        onClick={() => toggleSelectDoc(doc)}
                        className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
                          isSelected
                            ? 'bg-[#F0EDFB] text-[#2B2E45]'
                            : 'text-[#454965] hover:bg-[#F7F5FC]'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <FileText
                            className={`h-3.5 w-3.5 shrink-0 ${
                              isSelected ? 'text-[#5A5FA8]' : 'text-[#8E92AB]'
                            }`}
                          />
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold">
                              {doc.file_name}
                            </div>
                            <div className="text-[10px] text-[#8A8EA8]">
                              {doc.chunk_count || 1}{' '}
                              {(doc.chunk_count || 1) === 1 ? 'section' : 'sections'}
                            </div>
                          </div>
                        </div>
                        <span
                          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                            isSelected
                              ? 'border-[#5A5FA8] bg-[#5A5FA8] text-white'
                              : 'border-[#CFCBE0] bg-white'
                          }`}
                        >
                          {isSelected && <Check className="h-3 w-3" />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        <button
          type="button"
          disabled={busy || Boolean(pendingApproval) || needsApiKey}
          onClick={() => setDocPickerOpen((prev) => !prev)}
          title={
            selectedDocs.length > 0
              ? `Analyzing ${selectedDocs.length} selected document(s)`
              : 'Choose document(s) to analyze'
          }
          aria-label="Choose document(s) to analyze"
          aria-expanded={docPickerOpen}
          className={`relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            selectedDocs.length > 0 || docPickerOpen
              ? 'bg-[#ECE8FA] text-[#4C479E]'
              : 'text-[#5C607B] hover:bg-[#F3F1FC] hover:text-[#2B2E45]'
          }`}
        >
          <FileText className="h-4 w-4" />
          {selectedDocs.length > 0 && (
            <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#5A5FA8] px-1 text-[9px] font-bold text-white ring-2 ring-white">
              {selectedDocs.length}
            </span>
          )}
        </button>

        <textarea
          rows={1}
          value={prompt}
          disabled={busy || Boolean(pendingApproval) || needsApiKey}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            needsApiKey
              ? 'Add an API key in API Keys to start chatting...'
              : pendingApproval
                ? 'Choose an option on the approval card above to continue...'
                : selectedDocs.length === 1
                  ? `Ask about ${selectedDocs[0].file_name}...`
                  : selectedDocs.length > 1
                    ? `Ask about ${selectedDocs.length} selected documents...`
                    : 'Ask Project V anything... (Enter to send, Shift+Enter for new line)'
          }
          className="max-h-28 min-h-[34px] min-w-0 flex-1 resize-none bg-transparent px-1 py-1.5 text-sm text-[#2B2E45] placeholder:text-[#A3A7BE] focus:outline-none disabled:cursor-not-allowed"
        />

        {busy ? (
          <button
            type="button"
            onClick={stopStream}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#C24755] text-white transition-colors hover:bg-[#A93946]"
            title="Stop streaming"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
          </button>
        ) : (
          <button
            type="button"
            disabled={!prompt.trim() || Boolean(pendingApproval) || needsApiKey}
            onClick={() => startStream()}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#9B7CE3] text-white transition-all hover:bg-[#8260D6] disabled:cursor-not-allowed disabled:opacity-40"
            title={needsApiKey ? 'Add an API key to send prompts' : 'Send prompt'}
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );

  if (isEmpty && !loadingThread) {
    return (
      <div className="flex h-full flex-col items-center overflow-y-auto px-4 py-6 sm:px-6">
        <div className="my-auto flex w-full max-w-2xl flex-col items-center">
          <h2 className="text-center text-3xl font-bold tracking-tight text-[#2B2E45]">
            What do you want to do today?
          </h2>
          <p className="mt-2 max-w-xl text-center text-sm leading-relaxed text-[#6E728E]">
            Project V automatically routes each task to the best free or premium model—and asks
            before using premium quota so your allowance goes further.
          </p>

          {needsApiKey && !quickStartDismissed && (
            <div className="mt-5 w-full">
              <OnboardingQuickStartCard
                onOpenApiKeys={onOpenApiKeys}
                onOpenDocuments={onOpenLibrary}
                onDismiss={onDismissQuickStart}
              />
            </div>
          )}

          <div className="mt-6 w-full">{composerBlock}</div>

          <div className="mt-6 w-full">
            <div className="mb-2 text-[11px] font-semibold text-[#8A8EA8]">
              Try an example
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {QUICKSTARTS.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.label}
                    type="button"
                    disabled={busy || needsApiKey}
                    title={needsApiKey ? 'Add an API key to run example prompts' : item.text}
                    onClick={() => startStream(item.text)}
                    className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[#DFDCEB] bg-white/90 px-3 py-2 text-left shadow-2xs transition-all hover:-translate-y-0.5 hover:border-[#C5BCE8] hover:shadow-xs disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#6F68C4]" />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-[#3A3E59]">
                        {item.label}
                      </div>
                      <div className="mt-0.5 line-clamp-1 text-[11px] text-[#7D829C]">
                        {item.hint}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="mt-4 flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#F5C6CB] bg-[#FFF5F5] px-4 py-3 text-xs font-medium text-[#B84752]"
            >
              <span>{error}</span>
              {retryPrompt && !busy && !pendingApproval && (
                <button
                  type="button"
                  onClick={() => {
                    const nextPrompt = retryPrompt;
                    setRetryPrompt('');
                    setError('');
                    startStream(nextPrompt);
                  }}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-[#E8A7AF] bg-white px-3 py-1 text-[11px] font-semibold text-[#9E3540] transition-colors hover:bg-[#FDECEF]"
                >
                  <RefreshCw className="h-3 w-3" />
                  Retry
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div ref={splitContainerRef} className="flex h-full min-h-0 w-full overflow-hidden">
      <div
        style={{ width: isSplitActive ? `${chatWidthPct}%` : '100%' }}
        className="flex h-full min-w-0 flex-col transition-[width] duration-75"
      >
        <div className="flex h-10 shrink-0 items-center justify-between border-b border-[#EFEBF7] bg-white/60 px-3 sm:px-4">
          <span className="text-xs font-semibold text-[#5C607B]">
            Let&apos;s dive right in.
          </span>
          <button
            type="button"
            onClick={() => setPaneOpen((prev) => !prev)}
            className="hidden cursor-pointer items-center gap-1.5 rounded-lg border border-[#E5E1F3] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#4B4F6B] hover:border-[#C7BFEA] lg:inline-flex"
          >
            {paneOpen ? (
              <>
                <PanelRightClose className="h-3.5 w-3.5" />
                <span>Hide Progression</span>
              </>
            ) : (
              <>
                <PanelRightOpen className="h-3.5 w-3.5" />
                <span>Show Progression ({turnTraces.length})</span>
              </>
            )}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-3 py-4 sm:px-6 sm:py-5">
          <div className="mx-auto flex w-full min-w-0 max-w-2xl flex-col gap-4">
            {sessionError && (
              <div className="rounded-2xl border border-[#F5C6CB] bg-[#FFF5F5] px-4 py-3 text-xs font-medium text-[#B84752]">
                {sessionError}
              </div>
            )}

            {loadingThread ? (
              <div className="py-16 text-center text-sm text-[#868AA4]">
                Loading conversation...
              </div>
            ) : (
              <>
                {messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  const isSystem = msg.role === 'system';

                  if (isSystem) {
                    const sysDecision = extractMessageDecision(msg);
                    const sysSubtaskResults = extractMessageSubtaskResults(msg);
                    return (
                      <div key={msg.id} className="flex w-full min-w-0 flex-col items-center gap-2">
                        {sysDecision && (
                          <div className="w-full max-w-full sm:max-w-[88%]">
                            <OrchestratorDecisionCard
                              decision={sysDecision}
                              subtaskResults={sysSubtaskResults}
                              modelSpan={msg.metadata?.modelSpan}
                              modelSpans={
                                Array.isArray(msg.metadata?.modelSpans)
                                  ? msg.metadata.modelSpans
                                  : undefined
                              }
                              defaultExpanded={false}
                            />
                          </div>
                        )}
                        <div className="mx-auto flex max-w-full items-center gap-2 rounded-full border border-[#F3D2D6] bg-[#FFF6F7] px-4 py-1.5 text-xs font-medium text-[#A94452]">
                          <XCircle className="h-3.5 w-3.5 shrink-0" />
                          <span className="break-words">{msg.content}</span>
                        </div>
                      </div>
                    );
                  }

                  if (isUser) {
                    const attachedDocs = Array.isArray(msg.metadata?.selectedDocuments)
                      ? msg.metadata.selectedDocuments
                      : [];
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[92%] min-w-0 rounded-2xl rounded-br-md bg-[#3A3E59] px-4 py-3 text-sm leading-relaxed text-white shadow-xs sm:max-w-[88%]">
                          {attachedDocs.length > 0 && (
                            <div className="mb-2 flex flex-wrap gap-1.5">
                              {attachedDocs.map((doc) => (
                                <span
                                  key={doc.id || doc.fileName}
                                  className="inline-flex max-w-full items-center gap-1 rounded-md bg-white/15 px-2 py-0.5 text-[11px] font-medium text-[#EEF0FA]"
                                >
                                  <FileText className="h-3 w-3 shrink-0" />
                                  <span className="truncate">{doc.fileName}</span>
                                </span>
                              ))}
                            </div>
                          )}
                          <div className="whitespace-pre-wrap break-words">{msg.content}</div>
                        </div>
                      </div>
                    );
                  }

                  const msgDecision = extractMessageDecision(msg);
                  const msgSubtaskResults = extractMessageSubtaskResults(msg);
                  const msgFailovers = extractMessageFailovers(msg);
                  const msgSources = extractMessageSources(msg);

                  return (
                    <div key={msg.id} className="flex justify-start">
                      <div
                        className={`flex min-w-0 max-w-[96%] flex-col items-start gap-1.5 sm:max-w-[88%] ${
                          msgDecision ? 'w-full' : ''
                        }`}
                      >
                        {msgDecision && (
                          <OrchestratorDecisionCard
                            decision={msgDecision}
                            subtaskResults={msgSubtaskResults}
                            modelSpan={msg.metadata?.modelSpan}
                            modelSpans={
                              Array.isArray(msg.metadata?.modelSpans)
                                ? msg.metadata.modelSpans
                                : undefined
                            }
                            defaultExpanded={false}
                          />
                        )}
                        {msgFailovers.length > 0 && (
                          <div className="flex max-w-full flex-col gap-1">
                            {msgFailovers.map((failover, idx) => (
                              <div
                                key={failover.timestamp ? `${failover.timestamp}-${idx}` : idx}
                                role="status"
                                className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE5FA] bg-[#F3F7FF] px-3 py-1.5 text-[11px] font-medium text-[#355389]"
                              >
                                <RefreshCw className="h-3 w-3 shrink-0 text-[#4D77C7]" />
                                <span className="break-words">{formatFailoverNotice(failover)}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="max-w-full min-w-0 rounded-2xl rounded-bl-md border border-[#E9E6F4] bg-white px-4 py-3 text-sm leading-relaxed text-[#2F3349] shadow-xs">
                          <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold text-[#6469A6]">
                            <span className="rounded-md bg-[#F3F1FC] px-2 py-0.5">
                              {formatSpecialistLabel(msg.agent || 'specialist')}
                            </span>
                            {msg.metadata?.decision && !msgDecision && (
                              <span className="rounded-md bg-[#EEF7F4] px-2 py-0.5 text-[#2F7564]">
                                {formatDecisionLabel(msg.metadata.decision)}
                              </span>
                            )}
                          </div>
                          <MarkdownMessage content={msg.content} />
                          {msgSources.length > 0 && <SourcesFooter sources={msgSources} />}
                        </div>
                      </div>
                    </div>
                  );
                })}

                {(streamingText ||
                  (streamingDecision && !pendingApproval) ||
                  streamingFailovers.length > 0 ||
                  busy) && (
                  <div className="flex justify-start">
                    <div className="flex w-full min-w-0 max-w-[96%] flex-col items-start gap-1.5 sm:max-w-[88%]">
                      {streamingDecision && !pendingApproval && (
                        <OrchestratorDecisionCard
                          decision={streamingDecision}
                          isStreaming
                          defaultExpanded={false}
                        />
                      )}
                      {streamingFailovers.length > 0 && (
                        <div className="flex flex-col gap-1">
                          {streamingFailovers.map((failover, idx) => (
                            <div
                              key={failover.timestamp ? `${failover.timestamp}-${idx}` : idx}
                              role="status"
                              className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE5FA] bg-[#F3F7FF] px-3 py-1.5 text-[11px] font-medium text-[#355389]"
                            >
                              <RefreshCw className="h-3 w-3 shrink-0 text-[#4D77C7]" />
                              <span>{formatFailoverNotice(failover)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      <div className="max-w-full rounded-2xl rounded-bl-md border border-[#DDD7F5] bg-white px-4 py-3 text-sm leading-relaxed text-[#2F3349] shadow-xs">
                        <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold text-[#5A5FA8]">
                          <span className="h-2 w-2 animate-pulse rounded-full bg-[#7B74D6]" />
                          <span>
                            {streamingText ? 'Writing reply...' : 'Choosing the best approach...'}
                          </span>
                        </div>
                        {streamingText ? (
                          <MarkdownMessage content={streamingText} />
                        ) : (
                          <div className="whitespace-pre-wrap text-[#737794]">
                            Checking the best model for your request...
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {pendingApproval && (() => {
                  const approvalSubtasks = Array.isArray(pendingApproval.subtasks)
                    ? pendingApproval.subtasks.map(normalizeSubtask).filter(Boolean)
                    : [];
                  const hasApprovalMultiSubtasks = approvalSubtasks.length > 1;
                  const approvalFallbackTier = pendingApproval.targetModel || 'premium';
                  const isQuotaBlocked = Boolean(approvalQuotaBlocked);

                  return (
                  <div
                    ref={approvalCardRef}
                    className="w-full min-w-0 rounded-2xl border border-[#F1CD86] bg-[#FFFBF2] p-4 shadow-sm sm:p-5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2 text-sm font-bold text-[#7A5415]">
                        <ShieldAlert className="h-4 w-4 shrink-0 text-[#D98A1B]" />
                        <span className="break-words">This request needs your OK — it will use a premium model</span>
                      </div>
                      <span className="rounded-full border border-[#F1CD86] bg-[#FFF3D6] px-2.5 py-0.5 text-[11px] font-semibold text-[#8A5F16]">
                        {formatSpecialistLabel(pendingApproval.specialist || 'general')} ·{' '}
                        {formatTierLabel(approvalFallbackTier)}
                      </span>
                    </div>

                    {typeof pendingApproval.rationale === 'string' &&
                      pendingApproval.rationale.trim() && (
                        <div className="mt-3 rounded-xl border border-[#F1D59A] bg-[#FFF6E0]/80 px-3.5 py-2.5 text-xs text-[#6B4E1C]">
                          <div className="mb-0.5 text-[10px] font-bold tracking-wider text-[#9A6B19] uppercase">
                            Why this model
                          </div>
                          <p className="break-words leading-relaxed">{pendingApproval.rationale.trim()}</p>
                        </div>
                      )}

                    {hasApprovalMultiSubtasks && (
                      <div className="mt-3">
                        <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-bold tracking-wider text-[#9A6B19] uppercase">
                          <Layers className="h-3.5 w-3.5 text-[#D98A1B]" />
                          <span>What I&apos;ll do ({approvalSubtasks.length} steps)</span>
                        </div>
                        <ol className="space-y-1.5">
                          {approvalSubtasks.map((subtask, idx) => {
                            const effectiveTier = resolveSubtaskEffectiveTier(
                              subtask,
                              false,
                              approvalFallbackTier
                            );
                            return (
                              <li
                                key={idx}
                                className="flex flex-col gap-2 rounded-xl border border-[#F1D59A] bg-white/80 px-3 py-2 text-xs text-[#5E4417] sm:flex-row sm:items-start sm:justify-between sm:gap-2.5"
                              >
                                <div className="flex min-w-0 items-start gap-2">
                                  <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#FFF0CC] font-mono text-[10px] font-bold text-[#8A5F16]">
                                    {idx + 1}
                                  </span>
                                  <span className="min-w-0 break-words leading-relaxed">{subtask.task}</span>
                                </div>
                                <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
                                  <span className="rounded-md border border-[#DFDAEE] bg-[#F8F7FC] px-1.5 py-0.5 text-[10px] font-semibold text-[#4C479E]">
                                    {formatSpecialistLabel(
                                      subtask.specialist || pendingApproval.specialist
                                    )}
                                  </span>
                                  <span
                                    className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${
                                      effectiveTier === 'premium'
                                        ? 'border-[#D5CCF2] bg-[#F1ECFE] text-[#4C479E]'
                                        : 'border-[#C7E6DC] bg-[#EEF7F4] text-[#286B5B]'
                                    }`}
                                  >
                                    {effectiveTier === 'premium'
                                      ? 'Higher-quality model'
                                      : 'Free model'}
                                  </span>
                                </div>
                              </li>
                            );
                          })}
                        </ol>
                      </div>
                    )}

                    {!hasApprovalMultiSubtasks &&
                      Array.isArray(pendingApproval.steps) &&
                      pendingApproval.steps.length > 0 && (
                        <div className="mt-3">
                          <div className="mb-1 text-[10px] font-bold tracking-wider text-[#9A6B19] uppercase">
                            What I&apos;ll do
                          </div>
                          <ol className="list-decimal space-y-1 pl-5 text-xs text-[#6B4E1C]">
                            {pendingApproval.steps.map((step, idx) => (
                              <li key={idx}>{step}</li>
                            ))}
                          </ol>
                        </div>
                      )}

                    {isQuotaBlocked && (
                      <div
                        role="alert"
                        className="mt-4 flex items-start gap-2.5 rounded-xl border border-[#F3B9C0] bg-[#FFF5F5] px-3.5 py-3 text-xs text-[#9E3540]"
                      >
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#C94452]" />
                        <div className="space-y-1">
                          <div className="font-bold">
                            You&apos;ve used today&apos;s premium allowance
                          </div>
                          <p className="leading-relaxed text-[#872E37]">
                            {approvalQuotaBlocked.message}
                          </p>
                          <p className="font-semibold text-[#7A5415]">
                            Your request is still waiting for your choice. Choose{' '}
                            <span className="underline">Use Free Model Instead</span> below to
                            continue at no quota cost, or Cancel to stop.
                          </p>
                        </div>
                      </div>
                    )}

                    <div className="mt-4 flex flex-wrap gap-2.5">
                      <button
                        type="button"
                        disabled={decisionBusy || !pendingApproval.actionId || isQuotaBlocked}
                        onClick={() => handleApprovalDecision('APPROVE')}
                        className={`flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold transition-colors ${
                          isQuotaBlocked
                            ? 'cursor-not-allowed border border-[#D9DCE8] bg-[#F1F2F7] text-[#8A8FA8] opacity-70'
                            : 'cursor-pointer bg-[#2E7D67] text-white hover:bg-[#256754] disabled:cursor-not-allowed disabled:opacity-50'
                        }`}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {decisionBusy && !isQuotaBlocked ? 'Starting...' : 'Use Premium Model'}
                      </button>

                      <button
                        type="button"
                        disabled={decisionBusy || !pendingApproval.actionId}
                        onClick={() => handleApprovalDecision('DOWNGRADE')}
                        className={`flex cursor-pointer items-center gap-1.5 rounded-full border px-4 py-2 text-xs font-semibold transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
                          isQuotaBlocked
                            ? 'border-[#256754] bg-[#2E7D67] text-white shadow-sm ring-2 ring-[#9CD5C3] hover:bg-[#256754]'
                            : 'border-[#E9BE6B] bg-[#FFF1CE] text-[#7A5415] hover:bg-[#FDE6AF]'
                        }`}
                      >
                        <ArrowDownCircle className="h-3.5 w-3.5" />
                        {decisionBusy && isQuotaBlocked
                          ? 'Starting...'
                          : isQuotaBlocked
                            ? 'Use Free Model Instead (Recommended)'
                            : 'Use Free Model Instead'}
                      </button>

                      <button
                        type="button"
                        disabled={decisionBusy || !pendingApproval.actionId}
                        onClick={() => handleApprovalDecision('REJECT')}
                        className="flex cursor-pointer items-center gap-1.5 rounded-full border border-[#F2B8BF] bg-[#FFF0F1] px-4 py-2 text-xs font-semibold text-[#B84752] hover:bg-[#FDE0E3] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        Cancel
                      </button>
                    </div>

                    <p className="mt-2.5 text-[11px] leading-relaxed text-[#7D6333]">
                      <span className="font-semibold">Use Premium Model</span> for deeper reasoning
                      (uses daily allowance) ·{' '}
                      <span className="font-semibold">Use Free Model Instead</span> for zero quota
                      cost · <span className="font-semibold">Cancel</span> to stop without running.
                    </p>
                  </div>
                  );
                })()}
              </>
            )}

            {error && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#F5C6CB] bg-[#FFF5F5] px-4 py-3 text-xs font-medium text-[#B84752]"
              >
                <span>{error}</span>
                {retryPrompt && !busy && !pendingApproval && (
                  <button
                    type="button"
                    onClick={() => {
                      const nextPrompt = retryPrompt;
                      setRetryPrompt('');
                      setError('');
                      startStream(nextPrompt);
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-[#E8A7AF] bg-white px-3 py-1 text-[11px] font-semibold text-[#9E3540] transition-colors hover:bg-[#FDECEF]"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Retry
                  </button>
                )}
              </div>
            )}

            <div ref={scrollEndRef} />
          </div>
        </div>

        <div className="border-t border-[#E9E6F4] bg-white/85 px-3 py-3 backdrop-blur-md sm:px-4">
          <div className="mx-auto w-full max-w-2xl">{composerBlock}</div>
        </div>
      </div>

      {isSplitActive && (
        <>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize chat and progression panes"
            onPointerDown={startDragging}
            className="group relative hidden w-2 shrink-0 cursor-col-resize items-center justify-center bg-[#F1EEF8] transition-colors hover:bg-[#DCD5F4] lg:flex"
          >
            <GripVertical className="h-4 w-4 text-[#9B95C9] group-hover:text-[#4C479E]" />
          </div>

          <div
            style={{ width: `${100 - chatWidthPct}%` }}
            className="hidden h-full min-w-[280px] lg:block"
          >
            <ProgressionPane
              turns={turnTraces}
              progressionStyle={progressionStyle}
              onChangeStyle={onChangeProgressionStyle}
              onClear={handleClearTraces}
            />
          </div>
        </>
      )}
    </div>
  );
}
