import { useEffect, useState } from 'react';
import { useAuth } from './context/AuthContext.jsx';
import { SessionProvider } from './context/SessionContext.jsx';
import AuthPage from './pages/AuthPage.jsx';
import ChatArena from './pages/ChatArena.jsx';
import KnowledgeVaultPanel from './components/KnowledgeVaultPanel.jsx';
import WorkspaceShell from './layouts/WorkspaceShell.jsx';
import { apiRequest } from './services/api.js';

function AuthenticatedWorkspace({ health }) {
  const [activeView, setActiveView] = useState('chat');

  // Quota (WCM-30) state
  const [quotaPrompt, setQuotaPrompt] = useState('Check quota guard execution');
  const [quotaResult, setQuotaResult] = useState(null);
  const [quotaError, setQuotaError] = useState('');
  const [quotaBusy, setQuotaBusy] = useState(false);

  // Key Ring state
  const [providers, setProviders] = useState([]);
  const [keyProvider, setKeyProvider] = useState("gemini");
  const [keyValue, setKeyValue] = useState("");
  const [keyMsg, setKeyMsg] = useState("");
  const [keyError, setKeyError] = useState("");

  useEffect(() => {
    if (activeView === 'keys') loadKeys();
  }, [activeView]);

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
    } catch (err) {
      if (err.status === 429) {
        setQuotaError(`QUOTA BLOCKED (429): ${err.data?.reason || err.message}`);
      } else {
        setQuotaError(err.message);
      }
    } finally {
      setQuotaBusy(false);
    }
  }

  async function loadKeys() {
    setKeyError('');
    try {
      const data = await apiRequest('/api/keys');
      setProviders(data.providers || []);
    } catch (err) {
      setKeyError(err.message);
    }
  }

  async function handleSaveKey(e) {
    e.preventDefault();
    if (!keyProvider.trim() || !keyValue.trim()) return;
    setKeyError('');
    setKeyMsg('');
    try {
      await apiRequest(`/api/keys/${encodeURIComponent(keyProvider.trim())}`, {
        method: 'PUT',
        body: { apiKey: keyValue.trim() },
      });
      setKeyMsg(`Saved encrypted key for ${keyProvider}`);
      setKeyValue('');
      await loadKeys();
    } catch (err) {
      setKeyError(err.message);
    }
  }

  async function handleDeleteKey(providerName) {
    setKeyError('');
    setKeyMsg('');
    try {
      await apiRequest(`/api/keys/${encodeURIComponent(providerName)}`, {
        method: 'DELETE',
      });
      setKeyMsg(`Removed key for ${providerName}`);
      await loadKeys();
    } catch (err) {
      setKeyError(err.message);
    }
  }

  return (
    <WorkspaceShell
      apiHealth={health}
      activeView={activeView}
      onSelectView={setActiveView}
    >
      {activeView === 'chat' && <ChatArena />}

      {activeView === 'vault' && <KnowledgeVaultPanel />}

      {activeView === 'quota' && (
        <div className="h-full overflow-y-auto p-6">
          <div className="mx-auto max-w-3xl rounded-3xl border border-[#E9E6F4] bg-white/90 p-6 shadow-xs">
            <h2 className="text-lg font-bold text-[#2B2E45]">
              Quota & Telemetry Guard (WCM-30)
            </h2>
            <p className="mt-1 text-xs text-[#767A96]">
              Executes a guarded call (500 est. tokens) and enforces HTTP 429 once your daily token budget is exhausted.
            </p>

            <div className="mt-5 flex gap-2.5">
              <input
                type="text"
                value={quotaPrompt}
                onChange={(e) => setQuotaPrompt(e.target.value)}
                className="flex-1 rounded-xl border border-[#DFDCEB] bg-[#FAF9FD] px-3.5 py-2 text-sm text-[#2B2E45] focus:border-[#7B74D6] focus:outline-none"
              />
              <button
                type="button"
                disabled={quotaBusy || !quotaPrompt.trim()}
                onClick={handleQuotaTest}
                className="cursor-pointer rounded-full bg-[#3A3E59] px-5 py-2 text-xs font-semibold text-white hover:bg-[#4B5072] disabled:opacity-45"
              >
                {quotaBusy ? 'Running...' : 'Run Guarded Mock'}
              </button>
            </div>

            {quotaError && (
              <div className="mt-4 rounded-xl border border-[#F5C6CB] bg-[#FFF5F5] px-3.5 py-2.5 text-xs font-medium text-[#B84752]">
                {quotaError}
              </div>
            )}
            {quotaResult && (
              <pre className="mt-4 overflow-x-auto rounded-2xl border border-[#E9E6F4] bg-[#FAF9FD] p-4 font-mono text-xs text-[#3C405B]">
                {JSON.stringify(quotaResult, null, 2)}
              </pre>
            )}
          </div>
        </div>
      )}

      {activeView === 'keys' && (
        <div className="h-full overflow-y-auto p-6">
          <div className="mx-auto max-w-3xl rounded-3xl border border-[#E9E6F4] bg-white/90 p-6 shadow-xs">
            <h2 className="text-lg font-bold text-[#2B2E45]">
              Encrypted API Key Ring (BYOK)
            </h2>
            <p className="mt-1 text-xs text-[#767A96]">
              Provider keys are encrypted server-side; plaintext keys are never returned to the browser.
            </p>

            <form
              onSubmit={handleSaveKey}
              className="mt-5 flex flex-wrap gap-2.5"
            >
              <select
                value={keyProvider}
                onChange={(e) => setKeyProvider(e.target.value)}
                aria-label="API key provider"
                className="w-48 rounded-xl border border-[#DFDCEB] bg-[#FAF9FD] px-3.5 py-2 text-sm text-[#2B2E45] focus:border-[#7B74D6] focus:outline-none"
              >
                <option value="gemini">Gemini</option>
                <option value="groq">Groq</option>
                <option value="openrouter">OpenRouter</option>
              </select>
              <input
                type="password"
                value={keyValue}
                onChange={(e) => setKeyValue(e.target.value)}
                placeholder="API Key"
                autoComplete="off"
                className="min-w-[200px] flex-1 rounded-xl border border-[#DFDCEB] bg-[#FAF9FD] px-3.5 py-2 text-sm text-[#2B2E45] focus:border-[#7B74D6] focus:outline-none"
              />
              <button
                type="submit"
                className="cursor-pointer rounded-full bg-[#3A3E59] px-5 py-2 text-xs font-semibold text-white hover:bg-[#4B5072]"
              >
                Save Key
              </button>
            </form>

            {keyMsg && (
              <div className="mt-4 rounded-xl border border-[#CFECE2] bg-[#EFFAF6] px-3.5 py-2.5 text-xs font-medium text-[#2A6F5B]">
                {keyMsg}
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
                  No API keys saved yet.
                </p>
              ) : (
                providers.map((item) => {
                  const name =
                    typeof item === 'string' ? item : item.provider || String(item);
                  return (
                    <div
                      key={name}
                      className="flex items-center justify-between rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] px-4 py-3"
                    >
                      <span className="text-sm font-semibold text-[#2B2E45]">
                        {name}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleDeleteKey(name)}
                        className="cursor-pointer rounded-full border border-[#F2B8BF] bg-[#FFF0F1] px-3 py-1 text-xs font-semibold text-[#B84752] hover:bg-[#FDE0E3]"
                      >
                        Remove
                      </button>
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
    return <AuthPage apiHealth={health} />;
  }

  return (
    <SessionProvider>
      <AuthenticatedWorkspace health={health} />
    </SessionProvider>
  );
}
