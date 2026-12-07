import { useEffect, useState } from 'react';
import { RefreshCw, Trash2, Upload } from 'lucide-react';
import { useAuth } from './context/AuthContext.jsx';
import { SessionProvider } from './context/SessionContext.jsx';
import AuthPage from './pages/AuthPage.jsx';
import ChatArena from './pages/ChatArena.jsx';
import WorkspaceShell from './layouts/WorkspaceShell.jsx';
import { apiRequest } from './services/api.js';

function AuthenticatedWorkspace({ health }) {
  const [activeView, setActiveView] = useState('chat');
  const [progressionStyle, setProgressionStyle] = useState('terminal');
  const [telemetryRefreshKey, setTelemetryRefreshKey] = useState(0);
  
  // Knowledge Vault state
  const [documents, setDocuments] = useState([]);
  const [selectedFile, setSelectedFile] = useState(null);
  const [vaultMsg, setVaultMsg] = useState('');
  const [vaultError, setVaultError] = useState('');
  const [vaultBusy, setVaultBusy] = useState(false);

  // Quota (WCM-30) state
  const [quotaPrompt, setQuotaPrompt] = useState('Check quota guard execution');
  const [quotaResult, setQuotaResult] = useState(null);
  const [quotaError, setQuotaError] = useState('');
  const [quotaBusy, setQuotaBusy] = useState(false);

  // Key Ring state
  const [providers, setProviders] = useState([]);
  const [keyProvider, setKeyProvider] = useState('gemini');
  const [keyValue, setKeyValue] = useState('');
  const [keyMsg, setKeyMsg] = useState('');
  const [keyError, setKeyError] = useState('');

  useEffect(() => {
    if (activeView === 'vault') loadDocuments();
    if (activeView === 'keys') loadKeys();
  }, [activeView]);

  async function loadDocuments() {
    setVaultError('');
    try {
      const data = await apiRequest('/api/vault/documents');
      setDocuments(data.documents || []);
    } catch (err) {
      setVaultError(err.message);
    }
  }

  async function handleUpload(e) {
    e.preventDefault();
    if (!selectedFile) return;
    setVaultBusy(true);
    setVaultError('');
    setVaultMsg('');
    try {
      const formData = new FormData();
      formData.append('file', selectedFile);
      const data = await apiRequest('/api/vault/upload', {
        method: 'POST',
        body: formData,
      });
      setVaultMsg(
        `Ingested ${data.document?.fileName} (${data.document?.totalChunks} chunks)`
      );
      setSelectedFile(null);
      await loadDocuments();
    } catch (err) {
      setVaultError(err.message);
    } finally {
      setVaultBusy(false);
    }
  }

  async function handleDeleteDoc(docId) {
    setVaultError('');
    setVaultMsg('');
    try {
      const data = await apiRequest(
        `/api/vault/documents/${encodeURIComponent(docId)}`,
        { method: 'DELETE' }
      );
      setVaultMsg(`Deleted (${data.deletedChunks} chunks removed)`);
      await loadDocuments();
    } catch (err) {
      setVaultError(err.message);
    }
  }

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
      handleUsageUpdated();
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
      handleUsageUpdated();
    } catch (err) {
      setKeyError(err.message);
    }
  }

  function handleUsageUpdated() {
    setTelemetryRefreshKey((k) => k + 1);
  }

  function handleOpenLibrary() {
    setActiveView('vault');
  }
  
  return (
    <WorkspaceShell
      apiHealth={health}
      activeView={activeView}
      onSelectView={setActiveView}
      progressionStyle={progressionStyle}
      onChangeProgressionStyle={setProgressionStyle}
      telemetryRefreshKey={telemetryRefreshKey}
    >
      {activeView === 'chat' && (
  <ChatArena
    progressionStyle={progressionStyle}
    onUsageUpdated={handleUsageUpdated}
    onOpenLibrary={handleOpenLibrary}
  />
)}

      {activeView === 'customize' && (
      <div className="h-full overflow-y-auto p-6">
        <div className="mx-auto max-w-3xl rounded-3xl border border-[#E9E6F4] bg-white/90 p-6 shadow-xs">
          <h2 className="text-lg font-bold text-[#2B2E45]">Customize Workspace</h2>
          <p className="mt-1 text-xs text-[#767A96]">
            Configure default Progression display style and agent routing preferences.
          </p>
          <div className="mt-5 flex items-center justify-between rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] px-4 py-3">
            <div>
              <div className="text-sm font-semibold text-[#2B2E45]">Default Progression View</div>
              <div className="text-xs text-[#7D829C]">
                Switch between Terminal Logs (v1) and Interactive Office Map (v2).
              </div>
            </div>
            <select
              value={progressionStyle}
              onChange={(e) => setProgressionStyle(e.target.value)}
              className="rounded-xl border border-[#DFDCEB] bg-white px-3 py-1.5 text-xs font-semibold text-[#2B2E45]"
            >
              <option value="terminal">Terminal Logs (v1)</option>
              <option value="office">Office Map (v2)</option>
            </select>
          </div>
        </div>
      </div>
    )}

      {activeView === 'vault' && (
        <div className="h-full overflow-y-auto p-6">
          <div className="mx-auto max-w-3xl rounded-3xl border border-[#E9E6F4] bg-white/90 p-6 shadow-xs">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-bold text-[#2B2E45]">
                  Knowledge Vault (pgvector)
                </h2>
                <p className="mt-1 text-xs text-[#767A96]">
                  Upload .pdf, .txt, or .md files with strict MIME and magic-byte validation.
                </p>
              </div>
              <button
                type="button"
                onClick={loadDocuments}
                className="flex cursor-pointer items-center gap-1.5 rounded-full border border-[#E5E2F2] bg-[#FAF9FD] px-3 py-1.5 text-xs font-medium text-[#555975] hover:border-[#C5BFEA]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh
              </button>
            </div>

            <form
              onSubmit={handleUpload}
              className="mt-5 flex flex-wrap items-center gap-3 rounded-2xl border border-dashed border-[#DCD7F0] bg-[#FAF9FD] p-4"
            >
              <input
                type="file"
                accept=".pdf,.txt,.md"
                onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
                className="flex-1 text-xs text-[#5C607B] file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-[#ECE8FA] file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-[#4B46A3]"
              />
              <button
                type="submit"
                disabled={!selectedFile || vaultBusy}
                className="flex cursor-pointer items-center gap-1.5 rounded-full bg-[#3A3E59] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4B5072] disabled:opacity-45"
              >
                <Upload className="h-3.5 w-3.5" />
                {vaultBusy ? 'Ingesting...' : 'Upload & Ingest'}
              </button>
            </form>

            {vaultMsg && (
              <div className="mt-4 rounded-xl border border-[#CFECE2] bg-[#EFFAF6] px-3.5 py-2.5 text-xs font-medium text-[#2A6F5B]">
                {vaultMsg}
              </div>
            )}
            {vaultError && (
              <div className="mt-4 rounded-xl border border-[#F5C6CB] bg-[#FFF5F5] px-3.5 py-2.5 text-xs font-medium text-[#B84752]">
                {vaultError}
              </div>
            )}

            <div className="mt-5 space-y-2">
              {documents.length === 0 ? (
                <p className="py-6 text-center text-xs text-[#8C90AA]">
                  No documents ingested yet.
                </p>
              ) : (
                documents.map((doc) => (
                  <div
                    key={doc.id || doc.file_name}
                    className="flex items-center justify-between rounded-2xl border border-[#EFEBF7] bg-[#FCFBFE] px-4 py-3"
                  >
                    <div>
                      <div className="text-sm font-semibold text-[#2B2E45]">
                        {doc.file_name}
                      </div>
                      <div className="text-xs text-[#7D829C]">
                        {doc.chunk_count} chunks · {doc.source_type}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteDoc(doc.id || doc.file_name)}
                      className="flex cursor-pointer items-center gap-1 rounded-full border border-[#F2B8BF] bg-[#FFF0F1] px-3 py-1 text-xs font-semibold text-[#B84752] hover:bg-[#FDE0E3]"
                    >
                      <Trash2 className="h-3 w-3" />
                      Delete
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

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
