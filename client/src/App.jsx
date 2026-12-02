import { useEffect, useState } from "react";
import WCM31Stream from "./components/WCM31Stream.jsx";
import { API_URL, apiRequest } from "./services/api.js";

const TABS = [
  { id: "stream", label: "1. Live Stream" },
  { id: "vault", label: "2. Knowledge Vault" },
  { id: "actions", label: "3. HITL Approval Gate" },
  { id: "quota", label: "4. Quota & Telemetry" },
  { id: "keys", label: "5. API Key Ring" },
];

export default function App() {
  const [health, setHealth] = useState("Checking API...");
  const [user, setUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [activeTab, setActiveTab] = useState("stream");

  // Auth form state
  const [authMode, setAuthMode] = useState("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState("");
  const [authBusy, setAuthBusy] = useState(false);

  // Vault state
  const [documents, setDocuments] = useState([]);
  const [selectedFile, setSelectedFile] = useState(null);
  const [vaultMsg, setVaultMsg] = useState("");
  const [vaultError, setVaultError] = useState("");
  const [vaultBusy, setVaultBusy] = useState(false);

  // HITL Actions state
  const [actionId, setActionId] = useState("");
  const [actionResult, setActionResult] = useState(null);
  const [actionError, setActionError] = useState("");
  const [actionBusy, setActionBusy] = useState(false);

  // Quota (WCM-30) state
  const [quotaPrompt, setQuotaPrompt] = useState("Check quota guard execution");
  const [quotaResult, setQuotaResult] = useState(null);
  const [quotaError, setQuotaError] = useState("");
  const [quotaBusy, setQuotaBusy] = useState(false);

  // Key Ring state
  const [providers, setProviders] = useState([]);
  const [keyProvider, setKeyProvider] = useState("gemini");
  const [keyValue, setKeyValue] = useState("");
  const [keyMsg, setKeyMsg] = useState("");
  const [keyError, setKeyError] = useState("");

  useEffect(() => {
    apiRequest("/api/health")
      .then((data) => setHealth(`${data.status} — ${data.message}`))
      .catch(() => setHealth("Offline (Cannot reach API)"));

    apiRequest("/api/auth/me")
      .then((data) => setUser(data.user || null))
      .catch(() => setUser(null))
      .finally(() => setAuthChecked(true));
  }, []);

  useEffect(() => {
    if (!user) return;
    if (activeTab === "vault") loadDocuments();
    if (activeTab === "keys") loadKeys();
  }, [user, activeTab]);

  async function handleAuthSubmit(e) {
    e.preventDefault();
    setAuthError("");
    setAuthBusy(true);
    try {
      const path =
        authMode === "register" ? "/api/auth/register" : "/api/auth/login";
      const data = await apiRequest(path, {
        method: "POST",
        body: { email, password },
      });
      setUser(data.user);
      setPassword("");
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleDemoLogin(demoEmail) {
    setAuthError("");
    setAuthBusy(true);
    try {
      const data = await apiRequest("/api/auth/demo-token", {
        method: "POST",
        body: { email: demoEmail },
      });
      setUser(data.user);
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleLogout() {
    await apiRequest("/api/auth/logout", { method: "POST" }).catch(() => {});
    setUser(null);
    setDocuments([]);
    setProviders([]);
  }

  async function loadDocuments() {
    setVaultError("");
    try {
      const data = await apiRequest("/api/vault/documents");
      setDocuments(data.documents || []);
    } catch (err) {
      setVaultError(err.message);
    }
  }

  async function handleUpload(e) {
    e.preventDefault();
    if (!selectedFile) return;
    setVaultBusy(true);
    setVaultError("");
    setVaultMsg("");
    try {
      const formData = new FormData();
      formData.append("file", selectedFile);
      const data = await apiRequest("/api/vault/upload", {
        method: "POST",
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
    setVaultError("");
    setVaultMsg("");
    try {
      const data = await apiRequest(
        `/api/vault/documents/${encodeURIComponent(docId)}`,
        { method: "DELETE" }
      );
      setVaultMsg(`Deleted (${data.deletedChunks} chunks removed)`);
      await loadDocuments();
    } catch (err) {
      setVaultError(err.message);
    }
  }

  async function handleActionDecision(decision) {
    if (!actionId.trim()) return;
    setActionBusy(true);
    setActionError("");
    setActionResult(null);
    try {
      const data = await apiRequest(
        `/api/chat/actions/${encodeURIComponent(actionId.trim())}/decide`,
        {
          method: "POST",
          body: { decision },
        }
      );
      setActionResult(data);
    } catch (err) {
      setActionError(`HTTP ${err.status || "?"}: ${err.message}`);
    } finally {
      setActionBusy(false);
    }
  }

  async function handleQuotaTest() {
    if (!quotaPrompt.trim()) return;
    setQuotaBusy(true);
    setQuotaError("");
    setQuotaResult(null);
    try {
      const data = await apiRequest("/api/wcm30/mock", {
        method: "POST",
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
    setKeyError("");
    try {
      const data = await apiRequest("/api/keys");
      setProviders(data.providers || []);
    } catch (err) {
      setKeyError(err.message);
    }
  }

  async function handleSaveKey(e) {
    e.preventDefault();
    if (!keyProvider.trim() || !keyValue.trim()) return;
    setKeyError("");
    setKeyMsg("");
    try {
      await apiRequest(`/api/keys/${encodeURIComponent(keyProvider.trim())}`, {
        method: "PUT",
        body: { apiKey: keyValue.trim() },
      });
      setKeyMsg(`Saved encrypted key for ${keyProvider}`);
      setKeyValue("");
      await loadKeys();
    } catch (err) {
      setKeyError(err.message);
    }
  }

  async function handleDeleteKey(providerName) {
    setKeyError("");
    setKeyMsg("");
    try {
      await apiRequest(`/api/keys/${encodeURIComponent(providerName)}`, {
        method: "DELETE",
      });
      setKeyMsg(`Removed key for ${providerName}`);
      await loadKeys();
    } catch (err) {
      setKeyError(err.message);
    }
  }

  return (
    <div style={ui.page}>
      <header style={ui.header}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>Project V — MVP Demo Console</h1>
          <div style={ui.muted}>
            API ({API_URL}): <strong style={{ color: "#10b981" }}>{health}</strong>
          </div>
        </div>

        {user && (
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div style={{ textAlign: "right", fontSize: 13 }}>
              <div>{user.email}</div>
              <div style={ui.muted}>
                Daily Limit: {Number(user.daily_token_limit || 0).toLocaleString()} tokens
              </div>
            </div>
            <button onClick={handleLogout} style={ui.secondaryBtn}>
              Log Out
            </button>
          </div>
        )}
      </header>

      <main style={ui.main}>
        {!authChecked ? (
          <p style={ui.muted}>Checking session...</p>
        ) : !user ? (
          <div style={{ ...ui.card, maxWidth: 460, margin: "40px auto" }}>
            <h2 style={ui.h2}>
              {authMode === "register" ? "Create Account" : "Sign In to Project V"}
            </h2>
            <p style={ui.muted}>
              Session uses secure HttpOnly cookies — no manual JWT copy-pasting.
            </p>

            <div style={{ display: "flex", gap: 8, margin: "16px 0" }}>
              <button
                disabled={authBusy}
                onClick={() => handleDemoLogin("demo.user@wcmih.local")}
                style={ui.primaryBtn}
              >
                1-Click Demo User
              </button>
              <button
                disabled={authBusy}
                onClick={() => handleDemoLogin("dev.lead@wcmih.local")}
                style={ui.secondaryBtn}
              >
                1-Click Dev Lead
              </button>
            </div>

            <hr style={ui.hr} />

            <form onSubmit={handleAuthSubmit} style={{ display: "grid", gap: 10 }}>
              <input
                type="email"
                required
                placeholder="Email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                style={ui.input}
              />
              <input
                type="password"
                required
                minLength={6}
                placeholder="Password (min 6 chars)"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                style={ui.input}
              />
              <button type="submit" disabled={authBusy} style={ui.primaryBtn}>
                {authBusy
                  ? "Working..."
                  : authMode === "register"
                    ? "Register"
                    : "Log In"}
              </button>
            </form>

            {authError && <div style={ui.errorBox}>{authError}</div>}

            <button
              onClick={() => {
                setAuthMode(authMode === "login" ? "register" : "login");
                setAuthError("");
              }}
              style={{ ...ui.linkBtn, marginTop: 12 }}
            >
              {authMode === "login"
                ? "Need an account? Register"
                : "Already registered? Log In"}
            </button>
          </div>
        ) : (
          <>
            <nav style={ui.nav}>
              {TABS.map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  style={activeTab === tab.id ? ui.tabActive : ui.tab}
                >
                  {tab.label}
                </button>
              ))}
            </nav>

            {activeTab === "stream" && <WCM31Stream isAuthenticated={Boolean(user)} />}

            {activeTab === "vault" && (
              <div style={ui.card}>
                <h2 style={ui.h2}>Knowledge Vault (S3 + pgvector)</h2>
                <p style={ui.muted}>
                  Upload .pdf, .txt, or .md files (strict MIME + magic-byte validated).
                </p>

                <form
                  onSubmit={handleUpload}
                  style={{ display: "flex", gap: 10, margin: "14px 0", alignItems: "center" }}
                >
                  <input
                    type="file"
                    accept=".pdf,.txt,.md"
                    onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
                  />
                  <button
                    type="submit"
                    disabled={!selectedFile || vaultBusy}
                    style={ui.primaryBtn}
                  >
                    {vaultBusy ? "Ingesting..." : "Upload & Ingest"}
                  </button>
                  <button
                    type="button"
                    onClick={loadDocuments}
                    style={ui.secondaryBtn}
                  >
                    Refresh
                  </button>
                </form>

                {vaultMsg && <div style={ui.successBox}>{vaultMsg}</div>}
                {vaultError && <div style={ui.errorBox}>{vaultError}</div>}

                <div style={{ marginTop: 16 }}>
                  {documents.length === 0 ? (
                    <p style={ui.muted}>No documents ingested yet.</p>
                  ) : (
                    documents.map((doc) => (
                      <div key={doc.id || doc.file_name} style={ui.listRow}>
                        <div>
                          <strong>{doc.file_name}</strong>
                          <div style={ui.muted}>
                            {doc.chunk_count} chunks · {doc.source_type}
                          </div>
                        </div>
                        <button
                          onClick={() => handleDeleteDoc(doc.id || doc.file_name)}
                          style={ui.dangerBtn}
                        >
                          Delete
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {activeTab === "actions" && (
              <div style={ui.card}>
                <h2 style={ui.h2}>Human-in-the-Loop Checkpoint Gate</h2>
                <p style={ui.muted}>
                  Calls POST /api/chat/actions/:actionId/decide on an interrupted LangGraph task.
                </p>

                <input
                  type="text"
                  placeholder="Paste pending_actions UUID"
                  value={actionId}
                  onChange={(e) => setActionId(e.target.value)}
                  style={{ ...ui.input, margin: "14px 0" }}
                />

                <div style={{ display: "flex", gap: 10 }}>
                  <button
                    disabled={actionBusy || !actionId.trim()}
                    onClick={() => handleActionDecision("APPROVE")}
                    style={ui.primaryBtn}
                  >
                    Approve
                  </button>
                  <button
                    disabled={actionBusy || !actionId.trim()}
                    onClick={() => handleActionDecision("DOWNGRADE")}
                    style={ui.warnBtn}
                  >
                    Downgrade (Free Tier)
                  </button>
                  <button
                    disabled={actionBusy || !actionId.trim()}
                    onClick={() => handleActionDecision("REJECT")}
                    style={ui.dangerBtn}
                  >
                    Reject
                  </button>
                </div>

                {actionError && <div style={ui.errorBox}>{actionError}</div>}
                {actionResult && (
                  <pre style={ui.pre}>{JSON.stringify(actionResult, null, 2)}</pre>
                )}
              </div>
            )}

            {activeTab === "quota" && (
              <div style={ui.card}>
                <h2 style={ui.h2}>Quota & Telemetry Guard (POST /api/wcm30/mock)</h2>
                <p style={ui.muted}>
                  Executes a guarded call (500 est. tokens) and triggers HTTP 429 once your daily cap is exceeded.
                </p>

                <div style={{ display: "flex", gap: 10, margin: "14px 0" }}>
                  <input
                    type="text"
                    value={quotaPrompt}
                    onChange={(e) => setQuotaPrompt(e.target.value)}
                    style={{ ...ui.input, flex: 1 }}
                  />
                  <button
                    disabled={quotaBusy || !quotaPrompt.trim()}
                    onClick={handleQuotaTest}
                    style={ui.primaryBtn}
                  >
                    {quotaBusy ? "Running..." : "Run Guarded Mock"}
                  </button>
                </div>

                {quotaError && <div style={ui.errorBox}>{quotaError}</div>}
                {quotaResult && (
                  <pre style={ui.pre}>{JSON.stringify(quotaResult, null, 2)}</pre>
                )}
              </div>
            )}

            {activeTab === "keys" && (
              <div style={ui.card}>
                <h2 style={ui.h2}>Encrypted API Key Ring (BYOK)</h2>
                <p style={ui.muted}>
                  Keys are stored encrypted server-side; only configured provider names are returned.
                </p>

                <form
                  onSubmit={handleSaveKey}
                  style={{ display: "flex", gap: 10, margin: "14px 0", flexWrap: "wrap" }}
                >
                  <select
                    value={keyProvider}
                    onChange={(e) => setKeyProvider(e.target.value)}
                    aria-label="API key provider"
                    style={{ ...ui.input, width: 220 }}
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
                    style={{ ...ui.input, flex: 1, minWidth: 220 }}
                  />
                  <button type="submit" style={ui.primaryBtn}>
                    Save Key
                  </button>
                </form>

                {keyMsg && <div style={ui.successBox}>{keyMsg}</div>}
                {keyError && <div style={ui.errorBox}>{keyError}</div>}

                <div style={{ marginTop: 16 }}>
                  {providers.length === 0 ? (
                    <p style={ui.muted}>No API keys saved yet.</p>
                  ) : (
                    providers.map((item) => {
                      const name =
                        typeof item === "string" ? item : item.provider || String(item);
                      return (
                        <div key={name} style={ui.listRow}>
                          <strong>{name}</strong>
                          <button
                            onClick={() => handleDeleteKey(name)}
                            style={ui.dangerBtn}
                          >
                            Remove
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}

const ui = {
  page: {
    minHeight: "100vh",
    background: "#0b0f19",
    color: "#f8fafc",
    fontFamily: "system-ui, -apple-system, sans-serif",
  },
  header: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "16px 28px",
    borderBottom: "1px solid #263147",
    background: "#111827",
  },
  main: {
    maxWidth: 1000,
    margin: "0 auto",
    padding: "24px 20px",
  },
  nav: {
    display: "flex",
    gap: 8,
    flexWrap: "wrap",
    marginBottom: 20,
  },
  tab: {
    background: "#151c2c",
    color: "#94a3b8",
    border: "1px solid #263147",
    borderRadius: 6,
    padding: "8px 14px",
    cursor: "pointer",
  },
  tabActive: {
    background: "#06b6d4",
    color: "#0b0f19",
    fontWeight: 700,
    border: "1px solid #06b6d4",
    borderRadius: 6,
    padding: "8px 14px",
    cursor: "pointer",
  },
  card: {
    background: "#151c2c",
    border: "1px solid #263147",
    borderRadius: 10,
    padding: 20,
  },
  h2: { margin: "0 0 6px", fontSize: 18 },
  muted: { color: "#94a3b8", fontSize: 13, margin: 0 },
  input: {
    width: "100%",
    boxSizing: "border-box",
    background: "#0b0f19",
    color: "#f8fafc",
    border: "1px solid #334155",
    borderRadius: 6,
    padding: "9px 12px",
    fontSize: 14,
  },
  primaryBtn: {
    background: "#06b6d4",
    color: "#0b0f19",
    fontWeight: 600,
    border: "none",
    borderRadius: 6,
    padding: "8px 14px",
    cursor: "pointer",
  },
  secondaryBtn: {
    background: "#1e293b",
    color: "#f8fafc",
    border: "1px solid #334155",
    borderRadius: 6,
    padding: "8px 14px",
    cursor: "pointer",
  },
  warnBtn: {
    background: "#f59e0b",
    color: "#0b0f19",
    fontWeight: 600,
    border: "none",
    borderRadius: 6,
    padding: "8px 14px",
    cursor: "pointer",
  },
  dangerBtn: {
    background: "#ef4444",
    color: "#fff",
    fontWeight: 600,
    border: "none",
    borderRadius: 6,
    padding: "6px 12px",
    cursor: "pointer",
  },
  linkBtn: {
    background: "none",
    border: "none",
    color: "#38bdf8",
    cursor: "pointer",
    padding: 0,
    fontSize: 13,
  },
  hr: { border: "none", borderTop: "1px solid #263147", margin: "16px 0" },
  listRow: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "10px 12px",
    border: "1px solid #263147",
    borderRadius: 8,
    marginBottom: 8,
    background: "#0b0f19",
  },
  errorBox: {
    marginTop: 12,
    padding: 10,
    borderRadius: 6,
    background: "#450a0a",
    border: "1px solid #ef4444",
    color: "#fecaca",
    fontSize: 13,
  },
  successBox: {
    marginTop: 12,
    padding: 10,
    borderRadius: 6,
    background: "#052e16",
    border: "1px solid #10b981",
    color: "#bbf7d0",
    fontSize: 13,
  },
  pre: {
    marginTop: 12,
    padding: 12,
    background: "#0b0f19",
    border: "1px solid #263147",
    borderRadius: 8,
    overflowX: "auto",
    fontSize: 12,
    color: "#e2e8f0",
  },
};