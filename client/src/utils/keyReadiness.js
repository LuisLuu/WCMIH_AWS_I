export function resolveKeyReadiness(payload) {
  const providers = Array.isArray(payload?.providers) ? payload.providers : [];
  const hasUserKey =
    typeof payload?.hasUserKey === 'boolean'
      ? payload.hasUserKey
      : providers.length > 0;
  const hasServerFallbackKey = Boolean(payload?.hasServerFallbackKey);
  const hasAnyConfiguredKey =
    typeof payload?.hasAnyConfiguredKey === 'boolean'
      ? payload.hasAnyConfiguredKey
      : hasUserKey || hasServerFallbackKey;

  return {
    providers,
    hasUserKey,
    hasServerFallbackKey,
    hasAnyConfiguredKey,
  };
}

export function shouldShowColdStartGuard({ keyStatusLoaded, hasAnyConfiguredKey }) {
  return Boolean(keyStatusLoaded) && !hasAnyConfiguredKey;
}
