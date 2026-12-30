const DEFAULT_PROVIDER_CAPS = Object.freeze({
  groq: {
    rpm: readEnvInt("GROQ_FREE_RPM", 30),
    rpd: readEnvInt("GROQ_FREE_RPD", 1000),
    tpm: readEnvInt("GROQ_FREE_TPM", 8000),
    tpd: readEnvInt("GROQ_FREE_TPD", 200000),
    estimated: false,
  },
  openrouter: {
    rpm: readEnvInt("OPENROUTER_FREE_RPM", 20),
    rpd: readEnvInt("OPENROUTER_FREE_RPD", 50),
    tpm: readEnvInt("OPENROUTER_FREE_TPM", null),
    tpd: readEnvInt("OPENROUTER_FREE_TPD", null),
    estimated: false,
  },
  gemini: {
    rpm: readEnvInt("GEMINI_FREE_RPM", 15),
    rpd: readEnvInt("GEMINI_FREE_RPD", 250),
    tpm: readEnvInt("GEMINI_FREE_TPM", 250000),
    tpd: readEnvInt("GEMINI_FREE_TPD", null),
    estimated: true,
  },
});

const TRACKED_PROVIDERS = ["gemini", "groq", "openrouter"];

// In-memory live telemetry captured from response headers and 429 events.
const liveHeadersByProvider = new Map();
const throttleStateByProvider = new Map();

function readEnvInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function parseOptionalInt(value) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
}

function parseDurationToSeconds(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.ceil(Number(trimmed));
  }

  let totalSeconds = 0;
  let matched = false;
  const regex = /(\d+(?:\.\d+)?)(ms|h|m|s)/gi;
  let match;
  while ((match = regex.exec(trimmed)) !== null) {
    matched = true;
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (unit === "h") totalSeconds += amount * 3600;
    else if (unit === "m") totalSeconds += amount * 60;
    else if (unit === "s") totalSeconds += amount;
    else if (unit === "ms") totalSeconds += amount / 1000;
  }

  return matched ? Math.max(1, Math.ceil(totalSeconds)) : null;
}

function formatCompact(value) {
  const n = Number(value || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function recordProviderThrottle(provider, retryAfterSeconds = 60, reason = "RATE_LIMITED") {
  const key = String(provider || "").trim().toLowerCase();
  if (!key) return;
  const clamped = Math.min(3600, Math.max(10, Math.ceil(Number(retryAfterSeconds) || 60)));
  throttleStateByProvider.set(key, {
    until: Date.now() + clamped * 1000,
    reason,
    recordedAt: Date.now(),
  });
}

export function recordRateLimitHeaders(provider, headers, status = 200) {
  const key = String(provider || "").trim().toLowerCase();
  if (!key || !headers || typeof headers.get !== "function") return;

  const limitRequests = parseOptionalInt(headers.get("x-ratelimit-limit-requests"));
  const remainingRequests = parseOptionalInt(headers.get("x-ratelimit-remaining-requests"));
  const limitTokens = parseOptionalInt(headers.get("x-ratelimit-limit-tokens"));
  const remainingTokens = parseOptionalInt(headers.get("x-ratelimit-remaining-tokens"));
  const resetRequestsSec = parseDurationToSeconds(headers.get("x-ratelimit-reset-requests"));
  const resetTokensSec = parseDurationToSeconds(headers.get("x-ratelimit-reset-tokens"));
  const retryAfterSec = parseDurationToSeconds(headers.get("retry-after"));

  const now = Date.now();

  if (
    limitRequests !== null ||
    remainingRequests !== null ||
    limitTokens !== null ||
    remainingTokens !== null
  ) {
    liveHeadersByProvider.set(key, {
      limitRequests,
      remainingRequests,
      limitTokens,
      remainingTokens,
      resetRequestsAt: resetRequestsSec ? now + resetRequestsSec * 1000 : now + 10 * 60 * 1000,
      resetTokensAt: resetTokensSec ? now + resetTokensSec * 1000 : now + 60 * 1000,
      updatedAt: now,
    });
  }

  if (status === 429) {
    recordProviderThrottle(key, retryAfterSec || resetTokensSec || 60, "HTTP_429");
  }
}

export function createRateLimitFetch(provider) {
  return async (input, init) => {
    const response = await globalThis.fetch(input, init);
    try {
      recordRateLimitHeaders(provider, response.headers, response.status);
    } catch {
      // Never interfere with the underlying model stream
    }
    return response;
  };
}

export function computeProviderPressure({
  provider,
  tokensToday = 0,
  requestsToday = 0,
  rpmUsed = 0,
  tpmUsed = 0,
  now = Date.now(),
}) {
  const key = String(provider || "").trim().toLowerCase();
  const caps = DEFAULT_PROVIDER_CAPS[key] || {
    rpm: null,
    rpd: null,
    tpm: null,
    tpd: null,
    estimated: true,
  };

  const throttle = throttleStateByProvider.get(key);
  if (throttle && throttle.until > now) {
    const cooldownSeconds = Math.max(1, Math.ceil((throttle.until - now) / 1000));
    return {
      provider: key,
      tokensToday,
      requestsToday,
      rpmUsed,
      tpmUsed,
      pressurePercent: 100,
      status: "throttled",
      limitingMetric: "cooldown",
      limitingLabel: `429 cooldown · ${cooldownSeconds}s`,
      source: "throttled_429",
      cooldownSeconds,
      caps,
    };
  }

  const candidates = [];
  const live = liveHeadersByProvider.get(key);
  let usedLiveHeaders = false;

  // Prefer live Groq/OpenRouter HTTP headers when fresh
  if (live) {
    if (
      live.limitRequests > 0 &&
      live.remainingRequests !== null &&
      live.resetRequestsAt > now
    ) {
      usedLiveHeaders = true;
      const used = Math.max(0, live.limitRequests - live.remainingRequests);
      candidates.push({
        metric: "rpd",
        ratio: used / live.limitRequests,
        label: `${formatCompact(used)} / ${formatCompact(live.limitRequests)} RPD`,
        source: "live_headers",
      });
    }

    if (
      live.limitTokens > 0 &&
      live.remainingTokens !== null &&
      live.resetTokensAt > now
    ) {
      usedLiveHeaders = true;
      const used = Math.max(0, live.limitTokens - live.remainingTokens);
      candidates.push({
        metric: "tpm",
        ratio: used / live.limitTokens,
        label: `${formatCompact(used)} / ${formatCompact(live.limitTokens)} TPM`,
        source: "live_headers",
      });
    }
  }

  const suffix = caps.estimated ? " (est)" : "";

  if (!usedLiveHeaders && caps.rpd > 0) {
    candidates.push({
      metric: "rpd",
      ratio: requestsToday / caps.rpd,
      label: `${formatCompact(requestsToday)} / ${formatCompact(caps.rpd)} RPD${suffix}`,
      source: "local_ledger",
    });
  }

  if (caps.rpm > 0) {
    candidates.push({
      metric: "rpm",
      ratio: rpmUsed / caps.rpm,
      label: `${formatCompact(rpmUsed)} / ${formatCompact(caps.rpm)} RPM${suffix}`,
      source: "local_ledger",
    });
  }

  if (!usedLiveHeaders && caps.tpm > 0) {
    candidates.push({
      metric: "tpm",
      ratio: tpmUsed / caps.tpm,
      label: `${formatCompact(tpmUsed)} / ${formatCompact(caps.tpm)} TPM${suffix}`,
      source: "local_ledger",
    });
  }

  if (caps.tpd > 0) {
    candidates.push({
      metric: "tpd",
      ratio: tokensToday / caps.tpd,
      label: `${formatCompact(tokensToday)} / ${formatCompact(caps.tpd)} TPD${suffix}`,
      source: "local_ledger",
    });
  }

  candidates.sort((a, b) => b.ratio - a.ratio);
  const top = candidates[0] || {
    metric: "tokens",
    ratio: 0,
    label: `${formatCompact(tokensToday)} tok today`,
    source: "local_ledger",
  };

  const pressurePercent = Math.min(100, Math.round(top.ratio * 1000) / 10);
  const status =
    pressurePercent >= 95
      ? "critical"
      : pressurePercent >= 80
        ? "warning"
        : "ok";

  return {
    provider: key,
    tokensToday,
    requestsToday,
    rpmUsed,
    tpmUsed,
    pressurePercent,
    status,
    limitingMetric: top.metric,
    limitingLabel: top.label,
    source: top.source,
    cooldownSeconds: 0,
    caps,
  };
}

export function buildProvidersTelemetry(modelRows = []) {
  const byProvider = new Map();

  for (const name of TRACKED_PROVIDERS) {
    byProvider.set(name, {
      tokensToday: 0,
      requestsToday: 0,
      rpmUsed: 0,
      tpmUsed: 0,
    });
  }

  for (const row of modelRows) {
    const key = String(row.provider || "").trim().toLowerCase();
    if (!key) continue;
    const current = byProvider.get(key) || {
      tokensToday: 0,
      requestsToday: 0,
      rpmUsed: 0,
      tpmUsed: 0,
    };
    current.tokensToday += Number(row.totalTokens || 0);
    current.requestsToday += Number(row.requestsToday || 0);
    current.rpmUsed += Number(row.rpmUsed || 0);
    current.tpmUsed += Number(row.tpmUsed || 0);
    byProvider.set(key, current);
  }

  const providers = [];
  for (const [provider, stats] of byProvider.entries()) {
    providers.push(computeProviderPressure({ provider, ...stats }));
  }

  const alertProvider =
    providers
      .filter((item) => item.status !== "ok")
      .sort((a, b) => b.pressurePercent - a.pressurePercent)[0] || null;

  return { providers, alertProvider };
}
