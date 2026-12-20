import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Building2,
  ChevronDown,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import { apiRequest } from '../services/api.js';

const PROVIDER_META = {
  gemini: {
    label: 'Gemini',
    fillClass: 'bg-[#5B9BF8]',
    dotClass: 'bg-[#5B9BF8]',
  },
  groq: {
    label: 'Groq',
    fillClass: 'bg-[#8E7CE6]',
    dotClass: 'bg-[#8E7CE6]',
  },
  openrouter: {
    label: 'OpenRouter',
    fillClass: 'bg-[#F2A359]',
    dotClass: 'bg-[#F2A359]',
  },
};

const DISPLAY_ORDER = ['gemini', 'groq', 'openrouter'];

function formatCompact(num) {
  const n = Number(num || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function pressureBarColor(status) {
  if (status === 'throttled' || status === 'critical') return 'bg-[#D95360]';
  if (status === 'warning') return 'bg-[#E69F24]';
  return 'bg-[#36A281]';
}

function sourceBadgeLabel(source) {
  if (source === 'live_headers') return 'live';
  if (source === 'throttled_429') return '429';
  return 'ledger';
}

export default function ProviderUsageBar({
  apiHealth,
  progressionStyle = 'terminal',
  onChangeProgressionStyle,
  developerMode = false,
  onOpenMonitoring,
  refreshKey = 0,
}) {
  const [summary, setSummary] = useState(null);
  const [savedProviders, setSavedProviders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [summaryError, setSummaryError] = useState('');
  const [keysError, setKeysError] = useState('');
  const [popoverOpen, setPopoverOpen] = useState(false);

  const popoverId = useId();
  const popoverContainerRef = useRef(null);
  const triggerButtonRef = useRef(null);

  const healthText = String(apiHealth || '');
  const isHealthy = healthText.startsWith('OK');
  const isCheckingHealth = !healthText || healthText.startsWith('Checking');
  const showHealthAlert = !isHealthy && !isCheckingHealth;
  const isOffline = /offline|cannot reach/i.test(healthText);

  useEffect(() => {
    if (!popoverOpen) return undefined;

    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        setPopoverOpen(false);
        triggerButtonRef.current?.focus();
      }
    }

    function handlePointerDown(event) {
      if (
        popoverContainerRef.current &&
        !popoverContainerRef.current.contains(event.target)
      ) {
        setPopoverOpen(false);
      }
    }

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [popoverOpen]);

  const fetchMetrics = useCallback(async () => {
    setLoading(true);
    try {
      const [summaryRes, keysRes] = await Promise.allSettled([
        apiRequest('/api/telemetry/summary'),
        apiRequest('/api/keys'),
      ]);

      if (summaryRes.status === 'fulfilled') {
        setSummary(summaryRes.value);
        setSummaryError('');
      } else {
        setSummaryError(summaryRes.reason?.message || 'Telemetry is unavailable.');
      }
      if (keysRes.status === 'fulfilled') {
        const list = (keysRes.value?.providers || []).map((item) =>
          typeof item === 'string'
            ? item.toLowerCase()
            : String(item?.provider || '').toLowerCase()
        );
        setSavedProviders(list);
        setKeysError('');
      } else {
        setKeysError(keysRes.reason?.message || 'Saved provider keys are unavailable.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchMetrics();
  }, [fetchMetrics, refreshKey]);

  const providersByKey = {};
  for (const item of summary?.providers || []) {
    providersByKey[String(item.provider || '').toLowerCase()] = item;
  }

  const dailyLimit = Number(summary?.dailyLimit || 0);
  const loggedTotal = Number(summary?.totalTokens || 0);
  const quotaUsed = Number(summary?.quotaUsed || 0);

  const unattributedQuota = Math.max(0, quotaUsed - loggedTotal);
  const effectiveUsed = Math.max(quotaUsed, loggedTotal);
  const capacity = Math.max(dailyLimit, effectiveUsed, 1);
  const remaining = Math.max(0, dailyLimit - effectiveUsed);
  const usedPercent =
    dailyLimit > 0 ? Math.min(100, Math.round((effectiveUsed / dailyLimit) * 1000) / 10) : 0;
  const premiumQuotaPercent =
    dailyLimit > 0 ? Math.min(100, Math.round((quotaUsed / dailyLimit) * 1000) / 10) : 0;
  const premiumExhausted = dailyLimit > 0 && quotaUsed >= dailyLimit;
  const peakBudgetPercent = Math.max(usedPercent, premiumQuotaPercent);
  const budgetLevel =
    dailyLimit <= 0
      ? 'normal'
      : peakBudgetPercent >= 100 || premiumExhausted
        ? 'exhausted'
        : peakBudgetPercent >= 80
          ? 'warning'
          : 'normal';

  const providerRows = DISPLAY_ORDER.map((provider) => {
    const data = providersByKey[provider] || {
      provider,
      tokensToday: 0,
      requestsToday: 0,
      pressurePercent: 0,
      status: 'ok',
      limitingLabel: '0 req today',
      source: 'local_ledger',
    };
    const tokens = Number(data.tokensToday || 0);
    const widthPct = (tokens / capacity) * 100;
    const hasByok =
      savedProviders.includes(provider) ||
      (provider === 'gemini' && savedProviders.includes('google'));

    return {
      provider,
      tokens,
      widthPct,
      hasByok,
      meta: PROVIDER_META[provider],
      ...data,
    };
  });

  const reservedWidthPct = (unattributedQuota / capacity) * 100;
  const alertProvider = summary?.alertProvider || null;
  const degradedMessage = summaryError || keysError;

  const tierSplit =
    summary?.tierSplit && typeof summary.tierSplit === 'object'
      ? summary.tierSplit
      : null;
  const tierFreeTokens = Number(tierSplit?.freeTokens || 0);
  const tierPremiumTokens = Number(tierSplit?.premiumTokens || 0);
  const tierPremiumTokensSaved = Number(
    tierSplit?.premiumTokensSaved ?? tierSplit?.freeTokens ?? 0
  );
  const tierTotalTokens = Number(tierSplit?.totalTokens || 0);
  const tierFreeRequests = Number(tierSplit?.freeRequests || 0);
  const tierPremiumRequests = Number(tierSplit?.premiumRequests || 0);
  const rawTierFreeShare = Number(tierSplit?.freeSharePercent);
  const tierFreeSharePercent =
    tierTotalTokens > 0 && Number.isFinite(rawTierFreeShare)
      ? Math.max(0, Math.min(100, rawTierFreeShare))
      : 0;
  const tierPremiumSharePercent =
    tierTotalTokens > 0
      ? Math.max(0, Math.min(100, Math.round((100 - tierFreeSharePercent) * 10) / 10))
      : 0;

  return (
    <div className="flex min-w-0 flex-1 items-center justify-between gap-2 sm:gap-3">
      {/* Left: Conditional API Status Badge (only shown when degraded or offline) */}
      {showHealthAlert && (
        <div className="flex shrink-0 items-center gap-1.5">
          <span
            role="status"
            title={healthText}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#F3D2D6] bg-[#FFF5F5] px-2 py-1 text-[11px] font-semibold text-[#B84752]"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-[#D95360]" />
            <span>{isOffline ? 'API Offline' : 'API Degraded'}</span>
          </span>
        </div>
      )}

      {/* Center: Accessible Usage Bar + Conditional Pressure Pills + Click/Keyboard Popover */}
      <div
        ref={popoverContainerRef}
        className="relative flex min-w-0 max-w-xl flex-1 items-center gap-1.5 sm:gap-2"
      >
        {degradedMessage ? (
          <div
            role="alert"
            className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-[#F1CD86] bg-[#FFF8E6] px-3 py-1.5 text-[11px] font-medium text-[#805B16]"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">
              {summaryError
                ? 'Telemetry unavailable — usage is not current.'
                : 'Saved provider status unavailable.'}
            </span>
            <button
              type="button"
              onClick={fetchMetrics}
              disabled={loading}
              className="shrink-0 cursor-pointer rounded-md px-2 py-1 font-semibold underline underline-offset-2 disabled:cursor-wait disabled:opacity-60"
            >
              {loading ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        ) : (
          <>
            <button
              ref={triggerButtonRef}
              type="button"
              aria-expanded={popoverOpen}
              aria-controls={popoverId}
              aria-haspopup="dialog"
              aria-label="Toggle usage and allowance details"
              onClick={() => setPopoverOpen((prev) => !prev)}
              className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-full border px-2.5 py-1.5 transition-colors sm:gap-2.5 sm:px-3 ${
                budgetLevel === 'exhausted'
                  ? 'border-[#F3B9C0] bg-[#FFF5F5] hover:border-[#E597A1]'
                  : budgetLevel === 'warning'
                    ? 'border-[#F1CD86] bg-[#FFF8E6] hover:border-[#E5B85C]'
                    : popoverOpen
                      ? 'border-[#B9B2E8] bg-[#F6F4FD]'
                      : 'border-[#E5E1F3] bg-[#FAF9FD] hover:border-[#C7BFEA]'
              }`}
            >
              <div className="hidden h-2.5 flex-1 overflow-hidden rounded-full bg-[#EAE7F5] sm:flex">
                {providerRows.map((row) =>
                  row.tokens > 0 ? (
                    <div
                      key={row.provider}
                      style={{
                        width: `${row.widthPct}%`,
                        minWidth: '5px',
                      }}
                      className={`${row.meta.fillClass} h-full border-r border-white/80 transition-all duration-300 last:border-r-0`}
                    />
                  ) : null
                )}

                {unattributedQuota > 0 && (
                  <div
                    style={{
                      width: `${reservedWidthPct}%`,
                      minWidth: '4px',
                    }}
                    className={`h-full border-r border-white/80 transition-all duration-300 ${
                      budgetLevel === 'exhausted'
                        ? 'bg-[#D95360]'
                        : budgetLevel === 'warning'
                          ? 'bg-[#E69F24]'
                          : 'bg-[#C7CDDE]'
                    }`}
                  />
                )}
              </div>

              <span
                className={`h-2 w-2 shrink-0 rounded-full sm:hidden ${
                  budgetLevel === 'exhausted'
                    ? 'bg-[#D95360]'
                    : budgetLevel === 'warning'
                      ? 'bg-[#E69F24]'
                      : 'bg-[#36A281]'
                }`}
              />

              <span
                className={`min-w-0 truncate font-mono text-[11px] font-semibold ${
                  budgetLevel === 'exhausted'
                    ? 'text-[#B84752]'
                    : budgetLevel === 'warning'
                      ? 'text-[#8A5F16]'
                      : 'text-[#4B4F6B]'
                }`}
              >
                {!summary
                  ? 'Loading…'
                  : dailyLimit > 0
                    ? `${formatCompact(effectiveUsed)} / ${formatCompact(dailyLimit)}`
                    : `${formatCompact(effectiveUsed)} tok`}
              </span>

              <ChevronDown
                className={`h-3 w-3 shrink-0 text-[#7C809C] transition-transform ${
                  popoverOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {tierTotalTokens > 0 && budgetLevel === 'normal' && (
              <button
                type="button"
                onClick={onOpenMonitoring}
                title={`Free vs. Premium routing: ${tierFreeSharePercent}% Free (${formatCompact(tierFreeTokens)} tok) · ${tierPremiumSharePercent}% Premium (${formatCompact(tierPremiumTokens)} tok)`}
                className="hidden shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[#CFECE2] bg-[#EFFAF6] px-2.5 py-1 text-[11px] font-semibold text-[#2A6F5B] transition-colors hover:border-[#A8DFCC] xl:inline-flex"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-[#36A281]" />
                <span>Free {Math.round(tierFreeSharePercent)}%</span>
              </button>
            )}

            {budgetLevel !== 'normal' && (
              <button
                type="button"
                onClick={onOpenMonitoring}
                title={
                  budgetLevel === 'exhausted'
                    ? premiumExhausted
                      ? 'Daily premium allowance exhausted (100%). Free-tier routing and Downgrade remain available; resets at 00:00 UTC.'
                      : 'Daily token allowance reached (100%). Free-tier routing remains exempt from hard spend blocks.'
                    : `Daily token allowance utilization is at ${peakBudgetPercent}%. Free-tier routing remains exempt.`
                }
                className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 py-1 text-[11px] font-semibold sm:px-2.5 ${
                  budgetLevel === 'exhausted'
                    ? 'border-[#F3B9C0] bg-[#FFF0F1] text-[#B84752]'
                    : 'border-[#F1CD86] bg-[#FFF8E6] text-[#8A5F16]'
                }`}
              >
                <AlertTriangle className="h-3 w-3 shrink-0" />
                <span>
                  {budgetLevel === 'exhausted'
                    ? premiumExhausted
                      ? 'Quota 100%'
                      : 'Budget 100%'
                    : `Budget ${Math.round(peakBudgetPercent)}%`}
                </span>
              </button>
            )}

            {alertProvider && (
              <button
                type="button"
                onClick={onOpenMonitoring}
                title={`${alertProvider.provider}: ${alertProvider.limitingLabel}`}
                className={`hidden shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold sm:inline-flex ${
                  alertProvider.status === 'throttled' ||
                  alertProvider.status === 'critical'
                    ? 'border-[#F3B9C0] bg-[#FFF0F1] text-[#B84752]'
                    : 'border-[#F1CD86] bg-[#FFF8E6] text-[#8A5F16]'
                }`}
              >
                <AlertTriangle className="h-3 w-3 shrink-0" />
                <span className="capitalize">
                  {PROVIDER_META[alertProvider.provider]?.label ||
                    alertProvider.provider}
                </span>
                <span className="font-mono">
                  {alertProvider.status === 'throttled'
                    ? '429'
                    : `${Math.round(alertProvider.pressurePercent)}%`}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={fetchMetrics}
              title="Refresh live telemetry"
              aria-label="Refresh telemetry"
              disabled={loading}
              className="hidden h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-transparent text-[#7C809C] transition-colors hover:border-[#E5E1F3] hover:bg-[#FAF9FD] hover:text-[#2B2E45] disabled:cursor-wait disabled:opacity-60 sm:flex"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              />
            </button>

            {/* Accessible Click & Keyboard Popover */}
            {popoverOpen && (
              <div
                id={popoverId}
                role="dialog"
                aria-label="Usage and allowance breakdown"
                className="fixed inset-x-3 top-14 z-40 max-h-[calc(100dvh-4.5rem)] overflow-y-auto rounded-2xl border border-[#E4E0F2] bg-white p-4 text-xs shadow-xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[min(360px,calc(100vw-1.5rem))]"
              >
                {/* Section 1: Unified Daily Token Allowance */}
                <div className="flex items-start justify-between gap-2 border-b border-[#EFEBF7] pb-2">
                  <div>
                    <div className="font-bold text-[#2B2E45]">
                      Today&apos;s allowance (resets 00:00 UTC)
                    </div>
                    <div className="text-[10px] text-[#8A8EA8]">
                      {effectiveUsed.toLocaleString()} of {dailyLimit.toLocaleString()} tokens used
                    </div>
                    {dailyLimit > 0 && quotaUsed !== effectiveUsed && (
                      <div className="text-[10px] text-[#666A86]">
                        Premium allowance: {quotaUsed.toLocaleString()} / {dailyLimit.toLocaleString()} ({premiumQuotaPercent}%)
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-bold ${
                        budgetLevel === 'exhausted'
                          ? 'bg-[#FFF0F1] text-[#B84752]'
                          : budgetLevel === 'warning'
                            ? 'bg-[#FFF4D8] text-[#8A5F16]'
                            : 'bg-[#F3F1FC] text-[#5A5FA8]'
                      }`}
                    >
                      {usedPercent}%
                    </span>
                    <button
                      type="button"
                      onClick={fetchMetrics}
                      disabled={loading}
                      aria-label="Refresh usage"
                      title="Refresh usage"
                      className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[#7C809C] hover:bg-[#FAF9FD] hover:text-[#2B2E45] disabled:opacity-60 sm:hidden"
                    >
                      <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                </div>

                {budgetLevel !== 'normal' && (
                  <div
                    role="status"
                    className={`mt-2.5 flex items-start gap-2 rounded-xl border px-2.5 py-2 text-[11px] leading-snug ${
                      budgetLevel === 'exhausted'
                        ? 'border-[#F3B9C0] bg-[#FFF5F5] text-[#A53F49]'
                        : 'border-[#F1CD86] bg-[#FFF8E6] text-[#805B16]'
                    }`}
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      {budgetLevel === 'exhausted'
                        ? premiumExhausted
                          ? 'Today\u2019s premium allowance is exhausted (100%). Premium requests are paused until 00:00 UTC; free-tier chat and Downgrade remain available.'
                          : `Today\u2019s allowance reached (100%). Premium allowance is at ${premiumQuotaPercent}%; free-tier routing remains exempt.`
                        : `Today\u2019s allowance utilization is high (${peakBudgetPercent}%). Free-tier routing remains exempt from hard spend blocks.`}
                    </span>
                  </div>
                )}

                <div className="mt-2.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
                  {providerRows.map((row) => (
                    <span key={row.provider} className="inline-flex items-center gap-1 text-[#525672]">
                      <span className={`h-2 w-2 rounded-full ${row.meta.dotClass}`} />
                      <span>{row.meta.label}</span>
                      <span className="font-mono text-[#2B2E45]">{formatCompact(row.tokens)}</span>
                    </span>
                  ))}
                  {unattributedQuota > 0 && (
                    <span className="inline-flex items-center gap-1 text-[#525672]">
                      <span className="h-2 w-2 rounded-full bg-[#C7CDDE]" />
                      <span>Other</span>
                      <span className="font-mono text-[#2B2E45]">
                        {formatCompact(unattributedQuota)}
                      </span>
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 text-[#525672]">
                    <span className="h-2 w-2 rounded-full border border-[#DFDAEE] bg-[#EAE7F5]" />
                    <span>Remaining</span>
                    <span className="font-mono text-[#2B2E45]">{formatCompact(remaining)}</span>
                  </span>
                </div>

                {/* Section 1.5: Free vs. Premium Tier Split (WCM-81 / WCM-85) */}
                <div className="mt-3.5 border-t border-[#EFEBF7] pt-3">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="font-bold text-[#2B2E45]">Free vs. Premium Models</span>
                    <span className="font-mono text-[10px] font-semibold text-[#2A6F5B]">
                      {tierTotalTokens > 0
                        ? `${tierFreeSharePercent}% Free · ${formatCompact(tierPremiumTokensSaved)} saved`
                        : 'No usage yet'}
                    </span>
                  </div>

                  <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-[#EFEBF7]">
                    {tierFreeTokens > 0 && (
                      <div
                        style={{ width: `${tierFreeSharePercent}%` }}
                        className="h-full bg-[#36A281] transition-all duration-300"
                      />
                    )}
                    {tierPremiumTokens > 0 && (
                      <div
                        style={{ width: `${tierPremiumSharePercent}%` }}
                        className={`h-full bg-[#7770D6] transition-all duration-300 ${
                          tierFreeTokens > 0 ? 'border-l border-white/80' : ''
                        }`}
                      />
                    )}
                  </div>

                  <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-[#555975]">
                    <span className="inline-flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-[#36A281]" />
                      <span>Free</span>
                      <span className="font-mono text-[#2B2E45]">{formatCompact(tierFreeTokens)}</span>
                      <span className="text-[#8A8EA8]">({tierFreeRequests} req)</span>
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-[#7770D6]" />
                      <span>Premium</span>
                      <span className="font-mono text-[#2B2E45]">{formatCompact(tierPremiumTokens)}</span>
                      <span className="text-[#8A8EA8]">({tierPremiumRequests} req)</span>
                    </span>
                  </div>
                </div>

                {/* Section 2: Per-Provider Free-Tier Bottleneck Pressure */}
                <div className="mt-3.5 border-t border-[#EFEBF7] pt-3">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-bold text-[#2B2E45]">Provider Rate-Limit Status</span>
                    {developerMode && (
                      <span className="text-[10px] text-[#8A8EA8]">Worst active cap</span>
                    )}
                  </div>

                  <div className="space-y-2.5">
                    {providerRows.map((row) => (
                      <div key={row.provider}>
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 font-semibold text-[#3C405B]">
                            <span className={`h-2 w-2 rounded-sm ${row.meta.dotClass}`} />
                            <span>{row.meta.label}</span>
                            {row.hasByok && (
                              <span className="rounded bg-[#F0EDFB] px-1 py-0.5 text-[9px] font-semibold text-[#5A5FA8]">
                                BYOK
                              </span>
                            )}
                            {developerMode && (
                              <span className="rounded bg-[#F4F3F8] px-1 py-0.5 font-mono text-[9px] uppercase text-[#7D829C]">
                                {sourceBadgeLabel(row.source)}
                              </span>
                            )}
                          </span>
                          <span className="font-mono text-[11px] text-[#555975]">
                            {row.limitingLabel}
                          </span>
                        </div>

                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#EFEBF7]">
                          <div
                            style={{ width: `${Math.max(row.pressurePercent > 0 ? 4 : 0, row.pressurePercent)}%` }}
                            className={`h-full rounded-full transition-all duration-300 ${pressureBarColor(row.status)}`}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="mt-3 border-t border-[#EFEBF7] pt-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      setPopoverOpen(false);
                      onOpenMonitoring?.();
                    }}
                    className="flex w-full cursor-pointer items-center justify-between rounded-xl border border-[#E5E1F3] bg-[#FAF9FD] px-3 py-2 text-[11px] font-semibold text-[#3C405B] transition-colors hover:border-[#C5BFEA] hover:bg-[#F3F1FC] hover:text-[#2B2E45]"
                  >
                    <span>Open full Usage &amp; Savings</span>
                    <ArrowUpRight className="h-3.5 w-3.5 text-[#6A6F8E]" />
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Right: Style Selector */}
      <div className="relative flex shrink-0 items-center">
        <span className="pointer-events-none absolute left-2.5 text-[#6A6F8E]">
          {progressionStyle === 'office' ? (
            <Building2 className="h-3.5 w-3.5" />
          ) : (
            <Terminal className="h-3.5 w-3.5" />
          )}
        </span>
        <select
          aria-label="Progression pane style"
          value={progressionStyle}
          onChange={(e) => onChangeProgressionStyle?.(e.target.value)}
          className="h-8 cursor-pointer appearance-none rounded-lg border border-[#DFDCEB] bg-white pl-7 pr-7 text-xs font-semibold text-[#3A3E59] transition-colors hover:border-[#C5BCE8] focus:border-[#7B74D6] focus:outline-none"
        >
          <option value="terminal">Style: Logs</option>
          <option value="office">Style: Office</option>
        </select>
        <ChevronDown className="pointer-events-none absolute right-2 h-3.5 w-3.5 text-[#7C809C]" />
      </div>
    </div>
  );
}
