import { AlertTriangle, RefreshCw, Sparkles } from 'lucide-react';

const PROVIDERS = ['gemini', 'groq', 'openrouter'];
const PROVIDER_LABELS = {
  gemini: 'Gemini',
  groq: 'Groq',
  openrouter: 'OpenRouter',
};

function formatMetric(value, suffix = '') {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return '—';
  }
  return `${Number(value).toLocaleString()}${suffix}`;
}

function formatTokens(value) {
  return Number(value || 0).toLocaleString();
}

function providerLabel(provider) {
  return PROVIDER_LABELS[provider] || provider;
}

export default function MonitoringDashboard({
  developerMode = false,
  summary = null,
  loading = false,
  error = '',
  onRefreshSummary,
  quotaPrompt,
  setQuotaPrompt,
  quotaBusy,
  quotaError,
  quotaResult,
  onRunQuotaTest,
}) {
  const loadSummary = () => {
    onRefreshSummary?.();
  };

  const providers = Array.isArray(summary?.providers) ? summary.providers : [];
  const models = Array.isArray(summary?.models) ? summary.models : [];
  const byModel = Array.isArray(summary?.byModel) ? summary.byModel : [];
  const rawTierSplit =
    summary?.tierSplit && typeof summary.tierSplit === 'object'
      ? summary.tierSplit
      : null;
  const freeTokens = Number(rawTierSplit?.freeTokens || 0);
  const premiumTokens = Number(rawTierSplit?.premiumTokens || 0);
  const premiumTokensSaved = Number(
    rawTierSplit?.premiumTokensSaved ?? rawTierSplit?.freeTokens ?? 0
  );
  const tierTotalTokens = Number(rawTierSplit?.totalTokens || 0);
  const freeRequests = Number(rawTierSplit?.freeRequests || 0);
  const premiumRequests = Number(rawTierSplit?.premiumRequests || 0);
  const tierTotalRequests = freeRequests + premiumRequests;
  const rawFreeShare = Number(rawTierSplit?.freeSharePercent);
  const freeSharePercent =
    tierTotalTokens > 0 && Number.isFinite(rawFreeShare)
      ? Math.max(0, Math.min(100, rawFreeShare))
      : 0;
  const premiumSharePercent =
    tierTotalTokens > 0
      ? Math.max(0, Math.min(100, Math.round((100 - freeSharePercent) * 10) / 10))
      : 0;
  const hasTierUsage =
    byModel.length > 0 || tierTotalRequests > 0 || tierTotalTokens > 0;
  const providerByName = new Map(
    providers.map((provider) => [String(provider.provider).toLowerCase(), provider])
  );
  const dailyLimit = Number(summary?.dailyLimit || 0);
  const rawQuotaUsed = Number(summary?.quotaUsed || 0);
  const quotaUsed = Math.max(
    rawQuotaUsed,
    Number(summary?.totalTokens || 0)
  );
  const usagePercent =
    dailyLimit > 0 ? Math.min(100, (quotaUsed / dailyLimit) * 100) : 0;
  const premiumQuotaPercent =
    dailyLimit > 0 ? Math.min(100, (rawQuotaUsed / dailyLimit) * 100) : 0;
  const premiumExhausted = dailyLimit > 0 && rawQuotaUsed >= dailyLimit;
  const peakBudgetPercent = Math.max(usagePercent, premiumQuotaPercent);
  const budgetLevel =
    dailyLimit <= 0
      ? 'normal'
      : peakBudgetPercent >= 100 || premiumExhausted
        ? 'exhausted'
        : peakBudgetPercent >= 80
          ? 'warning'
          : 'normal';

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="mx-auto max-w-5xl space-y-5">
        <section className="rounded-3xl border border-[#E9E6F4] bg-white/90 p-6 shadow-xs">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <h2 className="text-lg font-bold text-[#2B2E45]">
                Usage &amp; Savings
              </h2>
              <p className="mt-1 text-xs text-[#767A96]">
                Today&apos;s allowance (resets 00:00 UTC) and model usage breakdown
              </p>
            </div>
            <button
              type="button"
              onClick={loadSummary}
              disabled={loading}
              aria-label="Refresh telemetry summary"
              className="flex cursor-pointer items-center gap-1.5 rounded-full border border-[#E5E2F2] bg-[#FAF9FD] px-3 py-1.5 text-xs font-medium text-[#555975] hover:border-[#C5BFEA] disabled:cursor-wait disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>

          {error && (
            <div
              role="alert"
              className="mt-5 flex flex-wrap items-center gap-3 rounded-xl border border-[#F5C6CB] bg-[#FFF5F5] px-3.5 py-3 text-xs font-medium text-[#A53F49]"
            >
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1">
                Telemetry is unavailable. Usage and provider values are not current. {error}
              </span>
              <button
                type="button"
                onClick={loadSummary}
                disabled={loading}
                className="cursor-pointer rounded-full border border-[#E8AAB0] bg-white px-3 py-1.5 font-semibold hover:bg-[#FFF0F1] disabled:opacity-60"
              >
                {loading ? 'Retrying…' : 'Retry'}
              </button>
            </div>
          )}

          {loading && !summary ? (
            <p className="mt-6 rounded-xl bg-[#FAF9FD] px-4 py-6 text-center text-sm text-[#767A96]">
              Loading telemetry…
            </p>
          ) : summary ? (
            <>
              {error && (
                <p className="mt-4 text-[11px] font-medium text-[#805B16]">
                  Showing the last successful snapshot.
                </p>
              )}
              {/* WCM-85 / WCM-101: Transparent Estimated Savings Headline Card */}
              <div className="mt-5 rounded-2xl border border-[#CFECE2] bg-gradient-to-r from-[#EFFAF6] via-[#F7FCF9] to-[#F4F3FC] p-5">
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#DFF4EC] text-[#2A6F5B]">
                    <Sparkles className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    {tierTotalTokens > 0 ? (
                      <>
                        <p
                          title="Estimate comparing free-tier tokens used against equivalent premium-tier usage (distinct from cash cost or remaining quota)."
                          className="text-base font-bold leading-snug text-[#20362F] sm:text-lg"
                        >
                          <span className="text-[#1F6A54]">{freeSharePercent}%</span> of your usage
                          ran on free models —{' '}
                          <span className="font-mono text-[#1F6A54]">
                            Est. {formatTokens(premiumTokensSaved)}
                          </span>{' '}
                          premium-equivalent tokens saved today
                        </p>
                        <p className="mt-1 text-xs text-[#4C6B62]">
                          {freeRequests.toLocaleString()} free-tier{' '}
                          {freeRequests === 1 ? 'request' : 'requests'} and{' '}
                          {premiumRequests.toLocaleString()} premium{' '}
                          {premiumRequests === 1 ? 'request' : 'requests'} recorded today (
                          {formatTokens(tierTotalTokens)} total tokens).
                        </p>
                        <p className="mt-1 text-[11px] leading-relaxed text-[#5C7970]">
                          Estimate compares free-tier tokens used against equivalent premium-tier
                          usage — distinct from cash cost or remaining daily quota.
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="text-base font-bold leading-snug text-[#20362F]">
                          No usage recorded today yet
                        </p>
                        <p className="mt-1 text-xs text-[#4C6B62]">
                          Estimated free-model token savings will appear here after your first
                          request. Routine prompts run on free models automatically so your premium
                          allowance lasts longer.
                        </p>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {budgetLevel !== 'normal' && (
                <div
                  role="status"
                  className={`mt-4 flex items-start gap-2.5 rounded-2xl border px-4 py-3 text-xs font-medium ${
                    budgetLevel === 'exhausted'
                      ? 'border-[#F3B9C0] bg-[#FFF5F5] text-[#A53F49]'
                      : 'border-[#F1CD86] bg-[#FFF8E6] text-[#805B16]'
                  }`}
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    {budgetLevel === 'exhausted'
                      ? premiumExhausted
                        ? 'Today\u2019s premium allowance is exhausted (100%). Premium requests are paused until 00:00 UTC — use Downgrade (Free Tier) or default free-tier chat.'
                        : `Today\u2019s allowance reached (100%). Premium allowance utilization is ${premiumQuotaPercent.toFixed(1)}%; free-tier routing remains exempt.`
                      : `Today\u2019s allowance utilization is high (${peakBudgetPercent.toFixed(1)}%). Consider using free-tier routing or Downgrade (Free Tier) to conserve premium allowance.`}
                  </span>
                </div>
              )}
              <div className="mt-5 grid gap-3 sm:grid-cols-3">
                <div
                  className={`rounded-2xl border p-4 ${
                    budgetLevel === 'exhausted'
                      ? 'border-[#F3B9C0] bg-[#FFF8F8]'
                      : budgetLevel === 'warning'
                        ? 'border-[#F1CD86] bg-[#FFFDF6]'
                        : 'border-[#EFEBF7] bg-[#FCFBFE]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-[#8589A2]">
                      Today&apos;s allowance (resets 00:00 UTC)
                    </p>
                    {budgetLevel !== 'normal' && (
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                          budgetLevel === 'exhausted'
                            ? 'bg-[#FFF0F1] text-[#B84752]'
                            : 'bg-[#FFF4D8] text-[#8A5F16]'
                        }`}
                      >
                        {budgetLevel === 'exhausted' ? 'Exhausted' : 'High'}
                      </span>
                    )}
                  </div>
                  <p className="mt-2 text-lg font-bold text-[#2B2E45]">
                    {dailyLimit > 0
                      ? `${formatTokens(quotaUsed)} / ${formatTokens(dailyLimit)}`
                      : `${formatTokens(quotaUsed)} tokens used`}
                  </p>
                  <div
                    className="mt-3 h-2 overflow-hidden rounded-full bg-[#EAE7F5]"
                    role="progressbar"
                    aria-label="Today's allowance used"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(usagePercent)}
                  >
                    <div
                      className={`h-full rounded-full transition-[width] ${
                        budgetLevel === 'exhausted'
                          ? 'bg-[#D65A63]'
                          : budgetLevel === 'warning'
                            ? 'bg-[#E3A43B]'
                            : 'bg-[#7770D6]'
                      }`}
                      style={{ width: `${usagePercent}%` }}
                    />
                  </div>
                  <p
                    className={`mt-2 text-[11px] ${
                      budgetLevel === 'exhausted'
                        ? 'font-semibold text-[#B84752]'
                        : budgetLevel === 'warning'
                          ? 'font-semibold text-[#8A5F16]'
                          : 'text-[#8589A2]'
                    }`}
                  >
                    {summary.date || 'Today'} UTC
                    {dailyLimit > 0 ? ` · ${usagePercent.toFixed(1)}% used` : ''}
                  </p>
                </div>
                <div className="rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] p-4">
                  <p className="text-[11px] font-medium uppercase tracking-wide text-[#8589A2]">
                    Total tokens today
                  </p>
                  <p className="mt-2 text-lg font-bold text-[#2B2E45]">
                    {formatTokens(summary.totalTokens)}
                  </p>
                  <p className="mt-2 text-[11px] text-[#8589A2]">
                    {models.reduce(
                      (count, model) => count + Number(model.requestsToday || 0),
                      0
                    )}{' '}
                    requests recorded
                  </p>
                </div>
                <div className="rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] p-4">
                  <p className="text-[11px] font-medium uppercase tracking-wide text-[#8589A2]">
                    Provider status
                  </p>
                  <p className="mt-2 text-lg font-bold text-[#2B2E45]">
                    {providers.length > 0
                      ? `${providers.filter((provider) => provider.status === 'ok').length} / ${providers.length} within limits`
                      : 'No provider data'}
                  </p>
                  <p className="mt-2 text-[11px] text-[#8589A2]">
                    {summary.failoverCountAvailable
                      ? `${summary.failoverCount ?? 0} failovers today`
                      : developerMode
                        ? 'Failover count unavailable'
                        : 'Automatic failover enabled'}
                  </p>
                </div>
              </div>

              <div className="mt-6">
                <h3 className="text-sm font-bold text-[#343750]">
                  Provider rate-limit pressure
                </h3>
                <div className="mt-3 grid gap-3 md:grid-cols-3">
                  {PROVIDERS.map((name) => {
                    const provider = providerByName.get(name);
                    const pressure = Number(provider?.pressurePercent || 0);
                    return (
                      <article
                        key={name}
                        className="rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] p-4"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <h4 className="text-sm font-semibold text-[#343750]">
                            {providerLabel(name)}
                          </h4>
                          <span
                            className={`rounded-full px-2 py-1 text-[10px] font-semibold ${
                              provider?.status === 'throttled'
                                ? 'bg-[#FFF0F1] text-[#B84752]'
                                : provider?.status === 'warning' ||
                                    provider?.status === 'critical'
                                  ? 'bg-[#FFF8E6] text-[#805B16]'
                                  : 'bg-[#EFFAF6] text-[#2A6F5B]'
                            }`}
                          >
                            {provider?.status || 'No data'}
                          </span>
                        </div>
                        <div className="mt-3 flex items-center justify-between text-xs text-[#666A85]">
                          <span>{provider?.limitingLabel || 'No rate-limit data'}</span>
                          <span className="font-semibold">
                            {provider ? `${pressure}%` : '—'}
                          </span>
                        </div>
                        <div
                          className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#EAE7F5]"
                          role="progressbar"
                          aria-label={`${providerLabel(name)} rate-limit pressure`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={provider ? Math.round(pressure) : 0}
                        >
                          <div
                            className={`h-full rounded-full ${
                              provider?.status === 'throttled' ||
                              provider?.status === 'critical'
                                ? 'bg-[#D65A63]'
                                : provider?.status === 'warning'
                                  ? 'bg-[#E3A43B]'
                                  : 'bg-[#62B99A]'
                            }`}
                            style={{ width: `${Math.min(100, pressure)}%` }}
                          />
                        </div>
                        {developerMode && (
                          <p className="mt-2 text-[10px] text-[#8589A2]">
                            {provider?.source === 'live_headers'
                              ? 'Live provider headers'
                              : provider?.source === 'local_ledger'
                                ? 'Local usage ledger'
                                : provider?.source === 'throttled_429'
                                  ? `429 cooldown · ${provider.cooldownSeconds}s`
                                  : 'Awaiting provider telemetry'}
                          </p>
                        )}
                      </article>
                    );
                  })}
                </div>
              </div>

              <div className="mt-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-[#343750]">
                    Usage by model
                  </h3>
                  {hasTierUsage && (
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                        freeSharePercent >= 50
                          ? 'bg-[#EFFAF6] text-[#2A6F5B]'
                          : 'bg-[#F3F1FC] text-[#5A5FA8]'
                      }`}
                    >
                      {freeSharePercent}% routed to Free tier
                    </span>
                  )}
                </div>

                {!hasTierUsage ? (
                  <p className="mt-3 rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] px-4 py-6 text-center text-xs text-[#8589A2]">
                    No model usage recorded today yet. Free vs. Premium routing split and per-model metrics will appear after the first request.
                  </p>
                ) : (
                  <>
                    <div className="mt-3 rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-[#343750]">
                          Free vs. Premium token split
                        </span>
                        <span className="font-mono text-[11px] text-[#666A85]">
                          {formatTokens(tierTotalTokens)} tok · {tierTotalRequests.toLocaleString()} req
                        </span>
                      </div>

                      <div
                        className="mt-3 flex h-2.5 w-full overflow-hidden rounded-full bg-[#EAE7F5]"
                        role="progressbar"
                        aria-label="Free tier share of tokens today"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(freeSharePercent)}
                      >
                        {freeTokens > 0 && (
                          <div
                            className="h-full bg-[#36A281] transition-[width]"
                            style={{ width: `${freeSharePercent}%` }}
                          />
                        )}
                        {premiumTokens > 0 && (
                          <div
                            className={`h-full bg-[#7770D6] transition-[width] ${
                              freeTokens > 0 ? 'border-l border-white/80' : ''
                            }`}
                            style={{ width: `${premiumSharePercent}%` }}
                          />
                        )}
                      </div>

                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#555975]">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-2 w-2 rounded-full bg-[#36A281]" />
                          <span className="font-semibold text-[#2A6F5B]">Free tier</span>
                          <span className="font-mono text-[#2B2E45]">
                            {formatTokens(freeTokens)} tok
                          </span>
                          <span className="text-[#8589A2]">
                            · {freeRequests.toLocaleString()} req ({freeSharePercent}%)
                          </span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-2 w-2 rounded-full bg-[#7770D6]" />
                          <span className="font-semibold text-[#5A5FA8]">Premium tier</span>
                          <span className="font-mono text-[#2B2E45]">
                            {formatTokens(premiumTokens)} tok
                          </span>
                          <span className="text-[#8589A2]">
                            · {premiumRequests.toLocaleString()} req ({premiumSharePercent}%)
                          </span>
                        </span>
                      </div>
                    </div>

                    <div className="mt-3 overflow-x-auto rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE]">
                      <table
                        className={`w-full border-collapse text-left text-xs ${
                          developerMode ? 'min-w-[600px]' : 'min-w-[480px]'
                        }`}
                      >
                        <thead>
                          <tr className="border-b border-[#E9E6F4] text-[#8589A2]">
                            <th className="px-3.5 py-2.5 font-semibold">Model</th>
                            <th className="px-3.5 py-2.5 font-semibold">Provider</th>
                            <th className="px-3.5 py-2.5 font-semibold">Tier</th>
                            <th className="px-3.5 py-2.5 text-right font-semibold">Requests</th>
                            <th className="px-3.5 py-2.5 text-right font-semibold">Tokens</th>
                            {developerMode && (
                              <th className="px-3.5 py-2.5 text-right font-semibold">
                                Avg latency
                              </th>
                            )}
                          </tr>
                        </thead>
                        <tbody>
                          {byModel.map((row, idx) => {
                            const isPremium =
                              String(row?.tier || '').toLowerCase() === 'premium';
                            return (
                              <tr
                                key={`${row?.provider || 'unknown'}:${row?.modelName || idx}`}
                                className="border-b border-[#F1EEF7] text-[#555975] last:border-b-0"
                              >
                                <th className="px-3.5 py-2.5 font-mono text-[11px] font-semibold text-[#2B2E45]">
                                  {row?.modelName || '—'}
                                </th>
                                <td className="px-3.5 py-2.5">
                                  {providerLabel(String(row?.provider || '').toLowerCase()) || '—'}
                                </td>
                                <td className="px-3.5 py-2.5">
                                  <span
                                    className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                      isPremium
                                        ? 'bg-[#F3F1FC] text-[#5A5FA8]'
                                        : 'bg-[#EFFAF6] text-[#2A6F5B]'
                                    }`}
                                  >
                                    {isPremium ? 'Premium' : 'Free'}
                                  </span>
                                </td>
                                <td className="px-3.5 py-2.5 text-right font-mono">
                                  {formatTokens(row?.requests)}
                                </td>
                                <td className="px-3.5 py-2.5 text-right font-mono font-semibold text-[#2B2E45]">
                                  {formatTokens(row?.tokensToday)}
                                </td>
                                {developerMode && (
                                  <td className="px-3.5 py-2.5 text-right font-mono">
                                    {row?.avgLatencyMs == null
                                      ? '—'
                                      : formatMetric(row.avgLatencyMs, ' ms')}
                                  </td>
                                )}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </div>

              {developerMode && (
                <div className="mt-6 overflow-x-auto">
                  <h3 className="mb-3 text-sm font-bold text-[#343750]">
                    Performance by provider
                  </h3>
                  <table className="w-full min-w-[560px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#E9E6F4] text-[#8589A2]">
                        <th className="px-3 py-2 font-semibold">Provider</th>
                        <th className="px-3 py-2 font-semibold">Avg latency</th>
                        <th className="px-3 py-2 font-semibold">Avg TTFT</th>
                        <th className="px-3 py-2 font-semibold">Tokens / sec</th>
                      </tr>
                    </thead>
                    <tbody>
                      {providers.map((provider) => (
                        <tr
                          key={provider.provider}
                          className="border-b border-[#F1EEF7] text-[#555975]"
                        >
                          <th className="px-3 py-2.5 font-semibold">
                            {providerLabel(provider.provider)}
                          </th>
                          <td className="px-3 py-2.5">
                            {formatMetric(provider.avgLatencyMs, ' ms')}
                          </td>
                          <td className="px-3 py-2.5">
                            {formatMetric(provider.avgTtftMs, ' ms')}
                          </td>
                          <td className="px-3 py-2.5">
                            {formatMetric(provider.avgTokensPerSec)}
                          </td>
                        </tr>
                      ))}
                      {providers.length === 0 && (
                        <tr>
                          <td colSpan="4" className="px-3 py-5 text-center text-[#8589A2]">
                            No provider telemetry has been recorded today.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          ) : !error ? (
            <p className="mt-6 rounded-xl bg-[#FAF9FD] px-4 py-6 text-center text-sm text-[#767A96]">
              No telemetry snapshot is available yet.
            </p>
          ) : null}
        </section>

        {developerMode && (
          <details className="group rounded-3xl border border-[#E9E6F4] bg-white/90 p-6 shadow-xs">
            <summary className="cursor-pointer list-none text-sm font-bold text-[#2B2E45]">
              <span className="flex items-center justify-between gap-3">
                Quota &amp; Telemetry Guard (WCM-30) · Developer panel
                <span className="text-xs font-medium text-[#767A96] group-open:hidden">
                  Expand
                </span>
                <span className="hidden text-xs font-medium text-[#767A96] group-open:inline">
                  Collapse
                </span>
              </span>
            </summary>
            <p className="mt-3 text-xs text-[#767A96]">
              Runs a guarded call (500 estimated tokens) and enforces HTTP 429 when the daily token budget is exhausted.
            </p>
            <div className="mt-4 flex flex-wrap gap-2.5">
              <input
                type="text"
                value={quotaPrompt}
                onChange={(event) => setQuotaPrompt(event.target.value)}
                aria-label="Quota guard test prompt"
                className="min-w-[220px] flex-1 rounded-xl border border-[#DFDCEB] bg-[#FAF9FD] px-3.5 py-2 text-sm text-[#2B2E45] focus:border-[#7B74D6] focus:outline-none"
              />
              <button
                type="button"
                disabled={quotaBusy || !quotaPrompt.trim()}
                onClick={onRunQuotaTest}
                className="cursor-pointer rounded-full bg-[#3A3E59] px-5 py-2 text-xs font-semibold text-white hover:bg-[#4B5072] disabled:opacity-45"
              >
                {quotaBusy ? 'Running…' : 'Run Guarded Mock'}
              </button>
            </div>
            {quotaError && (
              <div role="alert" className="mt-4 rounded-xl border border-[#F5C6CB] bg-[#FFF5F5] px-3.5 py-2.5 text-xs font-medium text-[#B84752]">
                {quotaError}
              </div>
            )}
            {quotaResult && (
              <pre className="mt-4 overflow-x-auto rounded-2xl border border-[#E9E6F4] bg-[#FAF9FD] p-4 font-mono text-xs text-[#3C405B]">
                {JSON.stringify(quotaResult, null, 2)}
              </pre>
            )}
          </details>
        )}
      </div>
    </div>
  );
}
