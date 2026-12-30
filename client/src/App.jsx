import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from './context/AuthContext.jsx';
import { SessionProvider } from './context/SessionContext.jsx';
import AuthPage from './pages/AuthPage.jsx';
import ChatArena from './pages/ChatArena.jsx';
import KnowledgeVaultPanel from './components/KnowledgeVaultPanel.jsx';
import WorkspaceShell from './layouts/WorkspaceShell.jsx';
import MonitoringDashboard from './components/MonitoringDashboard.jsx';
import { apiRequest } from './services/api.js';
import { resolveKeyReadiness } from './utils/keyReadiness.js';

const DEVELOPER_MODE_STORAGE_KEY = 'projectv.developerMode';
const ROUTING_PREFERENCE_STORAGE_KEY = 'projectv.routingPreference';
const PROGRESSION_STYLE_STORAGE_KEY = 'projectv.progressionStyle';
const VALID_PROGRESSION_STYLES = new Set(['terminal', 'office']);

const ROUTING_PREFERENCE_OPTIONS = [
  {
    value: 'balanced',
    label: 'Balanced',
    badge: 'Default',
    description:
      'Uses fast free models for simple questions and asks your OK before escalating bigger tasks to a premium model.',
  },
  {
    value: 'cost-saver',
    label: 'Cost Saver',
    badge: 'Stretch allowance',
    description:
      'Favors free-tier direct routing whenever a free model can handle your request cleanly, reserving premium quota for high-stakes or multi-domain work.',
  },
  {
    value: 'quality-first',
    label: 'Quality First',
    badge: 'Deeper reasoning',
    description:
      'Leans toward premium escalation for complex, analytical, or multi-step prompts. You still approve premium runs before they execute.',
  },
];

const VALID_ROUTING_PREFERENCES = new Set(
  ROUTING_PREFERENCE_OPTIONS.map((option) => option.value)
);

function readInitialDeveloperMode() {
  try {
    return window.localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function readInitialRoutingPreference() {
  try {
    const stored = window.localStorage.getItem(ROUTING_PREFERENCE_STORAGE_KEY);
    return stored && VALID_ROUTING_PREFERENCES.has(stored) ? stored : 'balanced';
  } catch {
    return 'balanced';
  }
}

function readInitialProgressionStyle() {
  try {
    const stored = window.localStorage.getItem(PROGRESSION_STYLE_STORAGE_KEY);
    return stored && VALID_PROGRESSION_STYLES.has(stored) ? stored : 'terminal';
  } catch {
    return 'terminal';
  }
}

function useTelemetrySummary() {
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const requestSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const data = await apiRequest('/api/telemetry/summary');
      if (seq !== requestSeqRef.current) return data;
      setSummary(data);
      setError('');
      return data;
    } catch (requestError) {
      if (seq !== requestSeqRef.current) return null;
      setError(requestError.message || 'Telemetry summary could not be loaded.');
      return null;
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return { summary, loading, error, refresh };
}

function AuthenticatedWorkspace({ health }) {
  const [activeView, setActiveView] = useState('chat');
  const [progressionStyle, setProgressionStyle] = useState(
    readInitialProgressionStyle
  );
  const [routingPreference, setRoutingPreference] = useState(
    readInitialRoutingPreference
  );
  const [developerMode, setDeveloperMode] = useState(readInitialDeveloperMode);
  const [keysRefreshKey, setKeysRefreshKey] = useState(0);
  const telemetry = useTelemetrySummary();

  useEffect(() => {
    try {
      window.localStorage.setItem(
        DEVELOPER_MODE_STORAGE_KEY,
        developerMode ? 'true' : 'false'
      );
    } catch {
      // ignore storage errors
    }
  }, [developerMode]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        ROUTING_PREFERENCE_STORAGE_KEY,
        VALID_ROUTING_PREFERENCES.has(routingPreference)
          ? routingPreference
          : 'balanced'
      );
    } catch {
      // ignore storage errors
    }
  }, [routingPreference]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        PROGRESSION_STYLE_STORAGE_KEY,
        VALID_PROGRESSION_STYLES.has(progressionStyle)
          ? progressionStyle
          : 'terminal'
      );
    } catch {
      // ignore storage errors
    }
  }, [progressionStyle]);
  // Quota (WCM-30) state
  const [quotaPrompt, setQuotaPrompt] = useState('Check quota guard execution');
  const [quotaResult, setQuotaResult] = useState(null);
  const [quotaError, setQuotaError] = useState('');
  const [quotaBusy, setQuotaBusy] = useState(false);

  // Key Ring state
  const [providers, setProviders] = useState([]);
  const [hasServerFallbackKey, setHasServerFallbackKey] = useState(false);
  const [hasAnyConfiguredKey, setHasAnyConfiguredKey] = useState(true);
  const [keyStatusLoaded, setKeyStatusLoaded] = useState(false);
  const [quickStartDismissed, setQuickStartDismissed] = useState(false);
  const [keyProvider, setKeyProvider] = useState('gemini');
  const [keyValue, setKeyValue] = useState('');
  const [keyMsg, setKeyMsg] = useState('');
  const [keyError, setKeyError] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [confirmRemoveProvider, setConfirmRemoveProvider] = useState(null);

  const loadKeys = useCallback(async () => {
    setKeyError('');
    try {
      const data = await apiRequest('/api/keys/status');
      const readiness = resolveKeyReadiness(data);
      setProviders(readiness.providers);
      setHasServerFallbackKey(readiness.hasServerFallbackKey);
      setHasAnyConfiguredKey(readiness.hasAnyConfiguredKey);
      setKeyStatusLoaded(true);
      return true;
    } catch (err) {
      setKeyError(err.message);
      return false;
    }
  }, []);

  useEffect(() => {
    loadKeys();
  }, [loadKeys]);

  useEffect(() => {
    if (activeView === 'keys') {
      loadKeys();
    } else {
      setKeyValue('');
      setKeyMsg('');
      setConfirmRemoveProvider(null);
    }
  }, [activeView, loadKeys]);

  async function handleQuotaTest() {
    if (!quotaPrompt.trim()) return;
    setQuotaBusy(true);
    setQuotaError('');
    setQuotaResult(null);
    try {
      const data = await apiRequest('/api/wcm30/mock', {
        method: 'POST',
        body: { prompt: quotaPrompt },
      });
      setQuotaResult(data);
      handleUsageUpdated();
    } catch (err) {
      if (err.status === 429) {
        setQuotaError(`QUOTA BLOCKED (429): ${err.data?.reason || err.message}`);
        handleUsageUpdated();
      } else {
        setQuotaError(err.message);
      }
    } finally {
      setQuotaBusy(false);
    }
  }

  async function handleSaveKey(e) {
    e.preventDefault();
    if (keyBusy || !keyProvider.trim() || !keyValue.trim()) return;
    setKeyBusy(true);
    setKeyError('');
    setKeyMsg('');
    try {
      await apiRequest(`/api/keys/${encodeURIComponent(keyProvider.trim())}`, {
        method: 'PUT',
        body: { apiKey: keyValue.trim() },
      });
      setKeyValue('');
      setQuickStartDismissed(false);
      const loaded = await loadKeys();
      if (loaded) {
        setKeyMsg(`Saved API key for ${keyProvider}.`);
      }
      setKeysRefreshKey((k) => k + 1);
      handleUsageUpdated();
    } catch (err) {
      setKeyError(err.message);
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleDeleteKey(providerName) {
    if (keyBusy) return;
    setKeyBusy(true);
    setKeyError('');
    setKeyMsg('');
    try {
      await apiRequest(`/api/keys/${encodeURIComponent(providerName)}`, {
        method: 'DELETE',
      });
      setConfirmRemoveProvider(null);
      const loaded = await loadKeys();
      if (loaded) {
        setKeyMsg(`Removed key for ${providerName}`);
      }
      setKeysRefreshKey((k) => k + 1);
      handleUsageUpdated();
    } catch (err) {
      setKeyError(err.message);
    } finally {
      setKeyBusy(false);
    }
  }

  function handleUsageUpdated() {
    telemetry.refresh();
  }

  function handleOpenLibrary() {
    setActiveView('vault');
  }

  function handleOpenApiKeys() {
    setActiveView('keys');
  }
  
  return (
    <WorkspaceShell
      apiHealth={health}
      activeView={activeView}
      onSelectView={setActiveView}
      developerMode={developerMode}
      onToggleDeveloperMode={() => setDeveloperMode((prev) => !prev)}
      telemetrySummary={telemetry.summary}
      telemetryLoading={telemetry.loading}
      telemetryError={telemetry.error}
      onRefreshTelemetry={telemetry.refresh}
      keysRefreshKey={keysRefreshKey}
    >
      <div
        className={activeView === 'chat' ? 'h-full w-full' : 'hidden'}
        aria-hidden={activeView !== 'chat'}
      >
        <ChatArena
          progressionStyle={progressionStyle}
          onChangeProgressionStyle={setProgressionStyle}
          routingPreference={routingPreference}
          onUsageUpdated={handleUsageUpdated}
          onOpenLibrary={handleOpenLibrary}
          onOpenApiKeys={handleOpenApiKeys}
          hasAnyConfiguredKey={hasAnyConfiguredKey}
          keyStatusLoaded={keyStatusLoaded}
          quickStartDismissed={quickStartDismissed}
          onDismissQuickStart={() => setQuickStartDismissed(true)}
        />
      </div>

      {activeView === 'customize' && (
      <div className="h-full overflow-y-auto p-6">
        <div className="mx-auto max-w-3xl rounded-3xl border border-[#E9E6F4] bg-white/90 p-6 shadow-xs">
          <h2 className="text-lg font-bold text-[#2B2E45]">Customize Workspace</h2>
          <p className="mt-1 text-xs text-[#767A96]">
            Configure how Project V routes prompts between free and premium models, and choose your Progression display style.
          </p>
          <div className="mt-5 space-y-4">
            <div className="rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] p-4">
              <div className="text-sm font-semibold text-[#2B2E45]">
                Model Routing Preference
              </div>
              <div className="mt-0.5 text-xs text-[#7D829C]">
                Guides the supervisor when deciding between fast free-tier replies and premium escalation. Saved automatically on this browser.
              </div>
              <div
                role="radiogroup"
                aria-label="Model Routing Preference"
                className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-3"
              >
                {ROUTING_PREFERENCE_OPTIONS.map((option) => {
                  const selected = routingPreference === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setRoutingPreference(option.value)}
                      className={`flex cursor-pointer flex-col rounded-xl border p-3 text-left transition-colors ${
                        selected
                          ? 'border-[#7B74D6] bg-[#F4F1FD] shadow-2xs'
                          : 'border-[#E6E2F2] bg-white hover:border-[#C5BCE8]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-[#2B2E45]">
                          {option.label}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            selected
                              ? 'bg-[#E2DCFB] text-[#4C479E]'
                              : 'bg-[#F3F1F8] text-[#737794]'
                          }`}
                        >
                          {option.badge}
                        </span>
                      </div>
                      <p className="mt-1.5 text-[11px] leading-relaxed text-[#666A86]">
                        {option.description}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] px-4 py-3">
              <div>
                <div className="text-sm font-semibold text-[#2B2E45]">Default Progression View</div>
                <div className="text-xs text-[#7D829C]">
                  Choose between Logs (Terminal v1) and Office Map (v2) for the side Progression panel. Saved automatically on this browser.
                </div>
              </div>
              <select
                aria-label="Default Progression View"
                value={progressionStyle}
                onChange={(e) => setProgressionStyle(e.target.value)}
                className="cursor-pointer rounded-xl border border-[#DFDCEB] bg-white px-3 py-1.5 text-xs font-semibold text-[#2B2E45]"
              >
                <option value="terminal">Style: Logs (Terminal v1)</option>
                <option value="office">Style: Office (Map v2)</option>
              </select>
            </div>

            <div className="flex items-center justify-between gap-4 rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] px-4 py-3">
              <div>
                <div className="text-sm font-semibold text-[#2B2E45]">Developer Mode</div>
                <div className="text-xs text-[#7D829C]">
                  Show engineering metrics (latency, TTFT, tokens/sec), provider header sources, and the WCM-30 quota guard test panel.
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={developerMode}
                aria-label="Toggle Developer Mode"
                onClick={() => setDeveloperMode((prev) => !prev)}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
                  developerMode
                    ? 'border-[#6A63C9] bg-[#7770D6]'
                    : 'border-[#D8D4EA] bg-[#EAE7F5]'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                    developerMode ? 'translate-x-5.5' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>
        </div>
      </div>
    )}

      {activeView === 'vault' && <KnowledgeVaultPanel />}

      {activeView === 'quota' && (
        <MonitoringDashboard
          developerMode={developerMode}
          summary={telemetry.summary}
          loading={telemetry.loading}
          error={telemetry.error}
          onRefreshSummary={telemetry.refresh}
          quotaPrompt={quotaPrompt}
          setQuotaPrompt={setQuotaPrompt}
          quotaBusy={quotaBusy}
          quotaError={quotaError}
          quotaResult={quotaResult}
          onRunQuotaTest={handleQuotaTest}
        />
      )}

      {activeView === 'keys' && (
        <div className="h-full overflow-y-auto p-6">
          <div className="mx-auto max-w-3xl rounded-3xl border border-[#E9E6F4] bg-white/90 p-6 shadow-xs">
            <h2 className="text-lg font-bold text-[#2B2E45]">
              Your API Keys
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[#767A96]">
              {keyStatusLoaded && !hasServerFallbackKey
                ? 'Add at least one AI provider key (Gemini, Groq, or OpenRouter) to start chatting and indexing documents. Keys are encrypted on the server and never shown again.'
                : 'Optional — Project V works out of the box with built-in quota. Add your own key anytime to use your own provider quota. Keys are encrypted on the server and never shown again.'}
            </p>

            <form
              onSubmit={handleSaveKey}
              className="mt-5 flex flex-wrap gap-2.5"
            >
              <select
                value={keyProvider}
                onChange={(e) => setKeyProvider(e.target.value)}
                aria-label="API key provider"
                className="w-48 cursor-pointer rounded-xl border border-[#DFDCEB] bg-[#FAF9FD] px-3.5 py-2 text-sm text-[#2B2E45] focus:border-[#7B74D6] focus:outline-none"
              >
                <option value="gemini">Gemini</option>
                <option value="groq">Groq</option>
                <option value="openrouter">OpenRouter</option>
              </select>
              <input
                type="password"
                value={keyValue}
                onChange={(e) => setKeyValue(e.target.value)}
                placeholder="Paste your API key"
                autoComplete="off"
                className="min-w-[200px] flex-1 rounded-xl border border-[#DFDCEB] bg-[#FAF9FD] px-3.5 py-2 text-sm text-[#2B2E45] focus:border-[#7B74D6] focus:outline-none"
              />
              <button
                type="submit"
                disabled={keyBusy || !keyValue.trim()}
                className="cursor-pointer rounded-full bg-[#3A3E59] px-5 py-2 text-xs font-semibold text-white hover:bg-[#4B5072] disabled:cursor-not-allowed disabled:opacity-45"
              >
                {keyBusy ? 'Saving...' : 'Save Key'}
              </button>
            </form>

            {keyMsg && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#CFECE2] bg-[#EFFAF6] px-3.5 py-2.5 text-xs font-medium text-[#2A6F5B]">
                <span>{keyMsg}</span>
                {hasAnyConfiguredKey && (
                  <button
                    type="button"
                    onClick={() => setActiveView('chat')}
                    className="cursor-pointer rounded-full border border-[#A8DFCC] bg-white px-3 py-1 text-[11px] font-semibold text-[#2A6F5B] transition-colors hover:bg-[#E7F7F1]"
                  >
                    Go to Chat
                  </button>
                )}
              </div>
            )}
            {keyError && (
              <div className="mt-4 rounded-xl border border-[#F5C6CB] bg-[#FFF5F5] px-3.5 py-2.5 text-xs font-medium text-[#B84752]">
                {keyError}
              </div>
            )}

            <div className="mt-5 space-y-2">
              {providers.length === 0 ? (
                <p className="py-6 text-center text-xs text-[#8C90AA]">
                  {keyStatusLoaded && !hasServerFallbackKey
                    ? 'No API keys saved yet — add a key above to start chatting.'
                    : "No personal keys added — you're using Project V's built-in quota."}
                </p>
              ) : (
                providers.map((item) => {
                  const name =
                    typeof item === 'string' ? item : item.provider || String(item);
                  const isConfirming = confirmRemoveProvider === name;
                  return (
                    <div
                      key={name}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] px-4 py-3"
                    >
                      <span className="text-sm font-semibold text-[#2B2E45]">
                        {name}
                      </span>
                      {isConfirming ? (
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-medium text-[#8C3641]">
                            Remove key?
                          </span>
                          <button
                            type="button"
                            disabled={keyBusy}
                            onClick={() => setConfirmRemoveProvider(null)}
                            className="cursor-pointer rounded-full border border-[#DFDCEB] bg-white px-2.5 py-1 text-xs font-semibold text-[#5C607B] hover:bg-[#F3F1FC] disabled:opacity-50"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={keyBusy}
                            onClick={() => handleDeleteKey(name)}
                            className="cursor-pointer rounded-full bg-[#C24755] px-3 py-1 text-xs font-semibold text-white hover:bg-[#A93946] disabled:opacity-50"
                          >
                            {keyBusy ? 'Removing...' : 'Confirm'}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={keyBusy}
                          onClick={() => setConfirmRemoveProvider(name)}
                          className="cursor-pointer rounded-full border border-[#F2B8BF] bg-[#FFF0F1] px-3 py-1 text-xs font-semibold text-[#B84752] hover:bg-[#FDE0E3] disabled:opacity-50"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </WorkspaceShell>
  );
}

export default function App() {
  const { user, authChecked } = useAuth();
  const [health, setHealth] = useState('Checking API...');

  useEffect(() => {
    apiRequest('/api/health')
      .then((data) => setHealth(`${data.status} — ${data.message}`))
      .catch(() => setHealth('Offline (Cannot reach API)'));
  }, []);

  if (!authChecked) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#F6F4FB] text-sm text-[#6B708C]">
        Checking session...
      </div>
    );
  }

  if (!user) {
    return <AuthPage />;
  }

  return (
    <SessionProvider>
      <AuthenticatedWorkspace health={health} />
    </SessionProvider>
  );
}
