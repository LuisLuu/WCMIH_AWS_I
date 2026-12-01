import { useEffect, useRef, useState } from "react";
import { API_URL, apiRequest } from "../services/api.js";

const DEMO_PROMPTS = [
  {
    label: "Direct (Fast Route)",
    text: "Tell me a funny pun in English",
  },
  {
    label: "Escalate (HITL Pause)",
    text: "Deploy our Node.js backend to AWS EC2",
  },
];

export default function WCM31Stream({ isAuthenticated }) {
  const [prompt, setPrompt] = useState(DEMO_PROMPTS[1].text);
  const [status, setStatus] = useState("idle");
  const [streamId, setStreamId] = useState(null);
  const [events, setEvents] = useState([]);
  const [output, setOutput] = useState("");
  const [error, setError] = useState("");
  const [pendingApproval, setPendingApproval] = useState(null);
  const [decisionBusy, setDecisionBusy] = useState(false);

  const activeRef = useRef(null);

  useEffect(() => {
    return () => {
      activeRef.current?.controller.abort();
    };
  }, []);

  async function startStream() {
    if (!isAuthenticated || activeRef.current || !prompt.trim()) {
      return;
    }

    const task = {
      controller: new AbortController(),
      streamId: null,
      stopRequested: false,
    };

    activeRef.current = task;
    setEvents([]);
    setOutput("");
    setError("");
    setPendingApproval(null);
    setStreamId(null);
    setStatus("streaming");

    try {
      const response = await fetch(`${API_URL}/api/chat/stream`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
        signal: task.controller.signal,
      });

      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const errBody = await response.json();
          if (errBody?.error) message = `${message}: ${errBody.error}`;
        } catch {
          // ignore non-JSON error body
        }
        throw new Error(message);
      }

      if (!response.body) {
        throw new Error("Streaming is unsupported in this browser");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();

      let buffer = "";
      let terminalEvent = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, "\n");

        const frames = buffer.split("\n\n");
        buffer = frames.pop() || "";

        for (const frame of frames) {
          if (!frame.trim() || frame.startsWith(":")) continue;

          const event = frame.match(/^event:\s*(.+)$/m)?.[1]?.trim();
          const raw = frame.match(/^data:\s*(.+)$/m)?.[1]?.trim();

          if (!event || !raw) continue;

          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            data = { raw };
          }

          if (event === "ready") {
            task.streamId = data.streamId;
            setStreamId(data.streamId);
          }

          if (task.stopRequested && event !== "cancelled") {
            continue;
          }

          setEvents((prev) => [...prev, { event, data }]);

          if (event === "token") {
            setOutput((prev) => prev + (data.content || ""));
          }

          if (event === "approval_required") {
            setPendingApproval(data);
            setStatus("awaiting_approval");
          }

          if (event === "done") {
            terminalEvent = true;
            setStatus(
              data.status === "awaiting_approval"
                ? "awaiting_approval"
                : "completed"
            );
          }

          if (event === "cancelled") {
            terminalEvent = true;
            setStatus("cancelled");
          }

          if (event === "error") {
            terminalEvent = true;
            setStatus("error");
            setError(data.message || data.code || "Stream failed");
          }
        }
      }

      if (!terminalEvent) {
        if (task.stopRequested) {
          setStatus("cancelled");
        } else {
          setStatus("error");
          setError("Stream closed unexpectedly");
        }
      }
    } catch (err) {
      if (task.stopRequested || err.name === "AbortError") {
        setStatus("cancelled");
      } else {
        setStatus("error");
        setError(err.message);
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
    setStatus("stopping");

    try {
      if (task.streamId) {
        const response = await fetch(
          `${API_URL}/api/chat/stream/${task.streamId}/cancel`,
          {
            method: "POST",
            credentials: "include",
            signal: AbortSignal.timeout(5000),
          }
        );

        if (!response.ok) {
          throw new Error(`Cancel HTTP ${response.status}`);
        }
        return;
      }
    } catch (err) {
      setError(`Cancel request failed: ${err.message}`);
    }

    task.controller.abort();
  }

  async function handleApprovalDecision(decision) {
    if (!pendingApproval?.actionId || decisionBusy) return;
    setDecisionBusy(true);
    setError("");

    try {
      const data = await apiRequest(
        `/api/chat/actions/${encodeURIComponent(pendingApproval.actionId)}/decide`,
        {
          method: "POST",
          body: { decision },
        }
      );

      setEvents((prev) => [
        ...prev,
        { event: "approval_resolved", data },
      ]);
      setPendingApproval(null);
      setStatus(data.status || "completed");

      if (decision === "REJECT") {
        setOutput(
          "Execution rejected by operator. Specialist agent remained dormant."
        );
      } else if (data.output) {
        setOutput(data.output);
      }
    } catch (err) {
      setError(`Decision failed: ${err.message}`);
    } finally {
      setDecisionBusy(false);
    }
  }

  const busy = ["streaming", "stopping"].includes(status);

  return (
    <div style={styles.card}>
      <div style={styles.rowBetween}>
        <div>
          <h2 style={styles.h2}>Live Agent Stream (POST /api/chat/stream)</h2>
          <p style={styles.muted}>
            Status:{" "}
            <strong
              style={{
                color:
                  status === "awaiting_approval"
                    ? "#f59e0b"
                    : status === "rejected"
                      ? "#ef4444"
                      : "#38bdf8",
              }}
            >
              {status}
            </strong>
            {streamId ? ` · Stream ID: ${streamId}` : ""}
          </p>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {DEMO_PROMPTS.map((chip) => (
            <button
              key={chip.label}
              type="button"
              disabled={busy}
              onClick={() => setPrompt(chip.text)}
              style={styles.chipBtn}
            >
              {chip.label}
            </button>
          ))}
        </div>
      </div>

      <textarea
        value={prompt}
        disabled={busy}
        onChange={(e) => setPrompt(e.target.value)}
        rows={3}
        placeholder="Enter a prompt for Project V..."
        style={styles.textarea}
      />

      <div style={{ display: "flex", gap: 10, marginTop: 10 }}>
        <button
          onClick={startStream}
          disabled={!isAuthenticated || busy || !prompt.trim()}
          style={styles.primaryBtn}
        >
          {busy ? "Streaming..." : "Send Prompt"}
        </button>

        <button
          onClick={stopStream}
          disabled={status !== "streaming"}
          style={styles.dangerBtn}
        >
          Stop Generating
        </button>
      </div>

      {pendingApproval && (
        <div style={styles.checkpointCard}>
          <div style={styles.checkpointHeader}>
            <strong>Checkpoint Paused — Human Authorization Required</strong>
            <span style={styles.amberBadge}>
              {pendingApproval.specialist || "specialist"} ·{" "}
              {pendingApproval.targetModel || "premium"}
            </span>
          </div>

          {Array.isArray(pendingApproval.steps) &&
            pendingApproval.steps.length > 0 && (
              <ol style={styles.stepList}>
                {pendingApproval.steps.map((step, idx) => (
                  <li key={idx}>{step}</li>
                ))}
              </ol>
            )}

          <p style={{ ...styles.muted, marginBottom: 12 }}>
            Action ID: {pendingApproval.actionId || "Not persisted"} · Specialist
            remains dormant in PostgreSQL until you decide.
          </p>

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <button
              disabled={decisionBusy || !pendingApproval.actionId}
              onClick={() => handleApprovalDecision("APPROVE")}
              style={styles.approveBtn}
            >
              {decisionBusy ? "Resuming..." : "Approve"}
            </button>
            <button
              disabled={decisionBusy || !pendingApproval.actionId}
              onClick={() => handleApprovalDecision("DOWNGRADE")}
              style={styles.warnBtn}
            >
              Downgrade (Free Tier)
            </button>
            <button
              disabled={decisionBusy || !pendingApproval.actionId}
              onClick={() => handleApprovalDecision("REJECT")}
              style={styles.dangerBtn}
            >
              Reject
            </button>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" style={styles.errorBox}>
          {error}
        </div>
      )}

      <div style={styles.splitGrid}>
        <div>
          <h3 style={styles.h3}>Streaming Output</h3>
          <div style={styles.outputBox}>
            {output ||
              (status === "awaiting_approval"
                ? "Execution paused at Human-in-the-Loop checkpoint..."
                : "Waiting for output...")}
          </div>
        </div>

        <div>
          <h3 style={styles.h3}>Agent Events ({events.length})</h3>
          <div style={styles.logBox}>
            {events.length === 0 && (
              <span style={styles.muted}>No SSE events yet.</span>
            )}
            {events.map((item, idx) => (
              <div key={idx} style={styles.logItem}>
                <span style={styles.badge}>{item.event}</span>{" "}
                <span>
                  {item.data?.message ||
                    item.data?.decision ||
                    item.data?.agent ||
                    item.data?.status ||
                    item.data?.content ||
                    JSON.stringify(item.data)}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

const styles = {
  card: {
    background: "#151c2c",
    border: "1px solid #263147",
    borderRadius: 10,
    padding: 20,
  },
  rowBetween: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 12,
    flexWrap: "wrap",
    marginBottom: 12,
  },
  h2: { margin: "0 0 4px", fontSize: 18, color: "#f8fafc" },
  h3: { margin: "16px 0 8px", fontSize: 14, color: "#cbd5e1" },
  muted: { margin: 0, fontSize: 13, color: "#94a3b8" },
  chipBtn: {
    background: "#1e293b",
    color: "#e2e8f0",
    border: "1px solid #334155",
    borderRadius: 999,
    padding: "5px 12px",
    fontSize: 12,
    cursor: "pointer",
  },
  textarea: {
    width: "100%",
    boxSizing: "border-box",
    background: "#0b0f19",
    color: "#f8fafc",
    border: "1px solid #334155",
    borderRadius: 8,
    padding: 12,
    fontFamily: "inherit",
    fontSize: 14,
  },
  primaryBtn: {
    background: "#06b6d4",
    color: "#0b0f19",
    fontWeight: 600,
    border: "none",
    borderRadius: 6,
    padding: "8px 16px",
    cursor: "pointer",
  },
  approveBtn: {
    background: "#10b981",
    color: "#0b0f19",
    fontWeight: 700,
    border: "none",
    borderRadius: 6,
    padding: "8px 16px",
    cursor: "pointer",
  },
  warnBtn: {
    background: "#f59e0b",
    color: "#0b0f19",
    fontWeight: 700,
    border: "none",
    borderRadius: 6,
    padding: "8px 16px",
    cursor: "pointer",
  },
  dangerBtn: {
    background: "#ef4444",
    color: "#fff",
    fontWeight: 600,
    border: "none",
    borderRadius: 6,
    padding: "8px 16px",
    cursor: "pointer",
  },
  checkpointCard: {
    marginTop: 14,
    padding: 16,
    borderRadius: 8,
    background: "#1c1917",
    border: "1px solid #f59e0b",
    color: "#fef3c7",
  },
  checkpointHeader: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
    marginBottom: 8,
  },
  amberBadge: {
    background: "#451a03",
    color: "#fbbf24",
    border: "1px solid #f59e0b",
    borderRadius: 999,
    padding: "2px 10px",
    fontSize: 12,
    fontFamily: "monospace",
  },
  stepList: {
    margin: "8px 0 10px",
    paddingLeft: 20,
    fontSize: 13,
    color: "#fde68a",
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
  splitGrid: {
    display: "grid",
    gridTemplateColumns: "1.4fr 1fr",
    gap: 16,
    marginTop: 12,
  },
  outputBox: {
    background: "#0b0f19",
    border: "1px solid #263147",
    borderRadius: 8,
    padding: 14,
    minHeight: 160,
    whiteSpace: "pre-wrap",
    color: "#f1f5f9",
    fontSize: 14,
  },
  logBox: {
    background: "#0b0f19",
    border: "1px solid #263147",
    borderRadius: 8,
    padding: 12,
    minHeight: 160,
    maxHeight: 260,
    overflowY: "auto",
    fontFamily: "monospace",
    fontSize: 12,
    color: "#cbd5e1",
  },
  logItem: { marginBottom: 6, wordBreak: "break-word" },
  badge: {
    display: "inline-block",
    padding: "1px 6px",
    borderRadius: 4,
    background: "#1e293b",
    color: "#38bdf8",
    fontWeight: 600,
  },
};