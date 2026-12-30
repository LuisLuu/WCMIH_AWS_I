import { AsyncLocalStorage } from "node:async_hooks";

export const ROUTING_PREFERENCES = Object.freeze([
  "balanced",
  "cost-saver",
  "quality-first"
]);

export const DEFAULT_ROUTING_PREFERENCE = "balanced";

const routingPreferenceStorage = new AsyncLocalStorage();

export function normalizeRoutingPreference(value) {
  if (typeof value !== "string") {
    return DEFAULT_ROUTING_PREFERENCE;
  }
  const normalized = value.trim().toLowerCase();
  if (ROUTING_PREFERENCES.includes(normalized)) {
    return normalized;
  }
  return DEFAULT_ROUTING_PREFERENCE;
}

export function withRoutingPreference(preference, fn) {
  const normalized = normalizeRoutingPreference(preference);
  return routingPreferenceStorage.run(normalized, fn);
}

export function getActiveRoutingPreference() {
  return routingPreferenceStorage.getStore() ?? DEFAULT_ROUTING_PREFERENCE;
}
