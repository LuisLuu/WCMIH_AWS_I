import { useEffect, useRef, useState } from 'react';
import {
  ArrowDownCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  XCircle,
} from 'lucide-react';
import { API_URL, apiRequest } from '../services/api.js';
import { useSessions } from '../context/SessionContext.jsx';

const STARTER_PROMPTS = [
  {
    label: 'Direct (Fast Route)',
    badge: 'Free Tier',
    text: 'Tell me a funny pun in English',
  },
  {
    label: 'Escalate (HITL Pause)',
    badge: 'Approval Gate',
    text: 'Deploy our Node.js backend to AWS EC2',
  },
];

export default function ChatArena() {
  const {
    activeSessionId,
    messages,
    setMessages,
    pendingApproval,
    setPendingApproval,
    loadingThread,
    sessionError,
    refreshSessions,
    attachSessionId,
  } = useSessions();

  const [prompt, setPrompt] = useState('');
  const [status, setStatus] = useState('idle');
  const [streamingText, setStreamingText] = useState('');
  const [events, setEvents] = useState([]);
  const [showTrace, setShowTrace] = useState(false);
  const [error, setError] = useState('');
  const [decisionBusy, setDecisionBusy] = useState(false);

  const activeRef = useRef(null);
  const scrollEndRef = useRef(null);

  // Reset local streaming state only when switching to a genuinely different session
  useEffect(() => {
    if (activeRef.current && activeRef.current.sessionId === activeSessionId) {
      return;
    }
    if (activeRef.current) {
      activeRef.current.controller.abort();
      activeRef.current = null;
    }
    setStreamingText('');
    setEvents([]);
    setError('');
    setStatus(pendingApproval ? 'awaiting_approval' : 'idle');
  }, [activeSessionId]);

  useEffect(() => {
    if (!activeRef.current) {
      setStatus(pendingApproval ? 'awaiting_approval' : 'idle');
    }
  }, [pendingApproval]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamingText, pendingApproval]);

  useEffect(() => {
    return () => {
      activeRef.current?.controller.abort();
    };
  }, []);

  async function startStream(overridePrompt) {
    const text = (overridePrompt ?? prompt).trim();
    if (!text || activeRef.current || pendingApproval) return;

    const task = {
      controller: new AbortController(),
      streamId: null,
      sessionId: activeSessionId,
      stopRequested: false,
    };

    activeRef.current = task;
    setPrompt('');
    setError('');
    setEvents([]);
    setStreamingText('');
    setStatus('streaming');

    const optimisticUserMsg = {
      id: `local-user-${Date.now()}`,
      role: 'user',
      content: text,
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUserMsg]);

    let accumulated = '';
    let assistantAgent = 'specialist';

    try {
      const response = await fetch(`${API_URL}/api/chat/stream`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: text,
          sessionId: activeSessionId || undefined,
        }),
        signal: task.controller.signal,
      });

      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const errBody = await response.json();
          if (errBody?.message || errBody?.error) {
            message = errBody.message || errBody.error;
          }
        } catch {
          // ignore non-JSON body
        }
        throw new Error(message);
      }

      if (!response.body) {
        throw new Error('Streaming is unsupported in this browser.');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let terminalEvent = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');

        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';

        for (const frame of frames) {
          if (!frame.trim() || frame.startsWith(':')) continue;

          const event = frame.match(/^event:\s*(.+)$/m)?.[1]?.trim();
          const raw = frame.match(/^data:\s*(.+)$/m)?.[1]?.trim();
          if (!event || !raw) continue;

          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            data = { raw };
          }

          if (event === 'ready') {
            task.streamId = data.streamId;
            if (data.sessionId) {
              task.sessionId = data.sessionId;
              if (data.sessionId !== activeSessionId) {
                attachSessionId(data.sessionId);
              }
            }
          }

          if (task.stopRequested && event !== 'cancelled') continue;

          setEvents((prev) => [...prev, { event, data }]);

          if (event === 'failover') {
            accumulated = '';
            assistantAgent = 'specialist';
            setStreamingText('');
          }

          if (event === 'token') {
            accumulated += data.content || '';
            if (data.agent) assistantAgent = data.agent;
            setStreamingText(accumulated);
          }

          if (event === 'approval_required') {
            setPendingApproval(data);
            setStatus('awaiting_approval');
            refreshSessions();
          }

          if (event === 'done') {
            terminalEvent = true;
            if (data.status === 'awaiting_approval') {
              setStatus('awaiting_approval');
            } else {
              setStatus('completed');
              if (accumulated.trim()) {
                setMessages((prev) => [
                  ...prev,
                  {
                    id: `local-assistant-${Date.now()}`,
                    role: 'assistant',
                    content: accumulated,
                    agent: assistantAgent,
                    created_at: new Date().toISOString(),
                  },
                ]);
                setStreamingText('');
              }
              refreshSessions();
            }
          }

          if (event === 'cancelled') {
            terminalEvent = true;
            setStatus('cancelled');
          }

          if (event === 'error') {
            terminalEvent = true;
            setStatus('error');
            setError(data.message || data.code || 'Stream failed.');
          }
        }
      }

      if (!terminalEvent) {
        if (task.stopRequested) {
          setStatus('cancelled');
        } else {
          setStatus('error');
          setError('Stream closed unexpectedly.');
        }
      }
    } catch (err) {
      if (task.stopRequested || err.name === 'AbortError') {
        setStatus('cancelled');
      } else {
        setStatus('error');
        setError(err.message || 'Failed to send prompt.');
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
    setStatus('stopping');

    try {
      if (task.streamId) {
        await fetch(`${API_URL}/api/chat/stream/${task.streamId}/cancel`, {
          method: 'POST',
          credentials: 'include',
          signal: AbortSignal.timeout(5000),
        });
        return;
      }
    } catch (err) {
      setError(`Cancel failed: ${err.message}`);
    }
    task.controller.abort();
  }

  async function handleApprovalDecision(decision) {
    if (!pendingApproval?.actionId || decisionBusy) return;
    setDecisionBusy(true);
    setError('');

    try {
      const data = await apiRequest(
        `/api/chat/actions/${encodeURIComponent(pendingApproval.actionId)}/decide`,
        {
          method: 'POST',
          body: { decision },
        }
      );

      setEvents((prev) => [...prev, { event: 'approval_resolved', data }]);
      setPendingApproval(null);
      setStatus(data.status || 'completed');

      const replyText =
        decision === 'REJECT'
          ? 'Execution rejected by operator. Specialist agent remained dormant.'
          : data.output || 'Approved action completed.';

      setMessages((prev) => [
        ...prev,
        {
          id: `local-decision-${Date.now()}`,
          role: decision === 'REJECT' ? 'system' : 'assistant',
          content: replyText,
          agent: data.specialist || 'specialist',
          metadata: { decision, targetModel: data.targetModel },
          created_at: new Date().toISOString(),
        },
      ]);

      await refreshSessions();
    } catch (err) {
      setError(`Decision failed: ${err.message}`);
    } finally {
      setDecisionBusy(false);
    }
  }

  function handleKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      startStream();
    }
  }

  const busy = ['streaming', 'stopping'].includes(status);
  const isEmpty = messages.length === 0 && !streamingText && !pendingApproval;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Message Feed */}
      <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-8">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
          {sessionError && (
            <div className="rounded-2xl border border-[#F5C6CB] bg-[#FFF5F5] px-4 py-3 text-xs font-medium text-[#B84752]">
              {sessionError}
            </div>
          )}

          {loadingThread ? (
            <div className="py-16 text-center text-sm text-[#868AA4]">
              Hydrating conversation from PostgreSQL...
            </div>
          ) : isEmpty ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#F0EDFB] text-[#5A5FA8]">
                <Sparkles className="h-6 w-6" />
              </div>
              <h2 className="text-2xl font-bold tracking-tight text-[#2B2E45]">
                Where should we route today?
              </h2>
              <p className="mt-1.5 max-w-md text-sm text-[#767A96]">
                Simple prompts fast-track on the free tier. High-stakes actions pause cleanly for your approval.
              </p>

              <div className="mt-6 grid w-full max-w-xl grid-cols-1 gap-3 sm:grid-cols-2">
                {STARTER_PROMPTS.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    disabled={busy}
                    onClick={() => startStream(chip.text)}
                    className="flex cursor-pointer flex-col items-start rounded-2xl border border-[#E7E4F4] bg-white/90 p-4 text-left shadow-sm transition-all hover:-translate-y-0.5 hover:border-[#C7C0EC] hover:shadow-md disabled:opacity-50"
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="text-xs font-bold text-[#2B2E45]">
                        {chip.label}
                      </span>
                      <span className="rounded-full bg-[#F3F1FC] px-2 py-0.5 text-[10px] font-semibold text-[#5A5FA8]">
                        {chip.badge}
                      </span>
                    </div>
                    <span className="mt-2 text-xs text-[#6B708C]">
                      “{chip.text}”
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              {messages.map((msg) => {
                const isUser = msg.role === 'user';
                const isSystem = msg.role === 'system';

                if (isSystem) {
                  return (
                    <div
                      key={msg.id}
                      className="mx-auto flex items-center gap-2 rounded-full border border-[#F3D2D6] bg-[#FFF6F7] px-4 py-1.5 text-xs font-medium text-[#A94452]"
                    >
                      <XCircle className="h-3.5 w-3.5 shrink-0" />
                      <span>{msg.content}</span>
                    </div>
                  );
                }

                return (
                  <div
                    key={msg.id}
                    className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed shadow-xs ${
                        isUser
                          ? 'rounded-br-md bg-[#3A3E59] text-white'
                          : 'rounded-bl-md border border-[#E9E6F4] bg-white text-[#2F3349]'
                      }`}
                    >
                      {!isUser && (
                        <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold text-[#6469A6]">
                          <span className="rounded-md bg-[#F3F1FC] px-2 py-0.5">
                            {msg.agent || 'specialist'}
                          </span>
                          {msg.metadata?.decision && (
                            <span className="rounded-md bg-[#EEF7F4] px-2 py-0.5 text-[#2F7564]">
                              {msg.metadata.decision}
                            </span>
                          )}
                        </div>
                      )}
                      <div className="whitespace-pre-wrap">{msg.content}</div>
                    </div>
                  </div>
                );
              })}

              {/* Live Streaming Bubble */}
              {(streamingText || busy) && (
                <div className="flex justify-start">
                  <div className="max-w-[85%] rounded-2xl rounded-bl-md border border-[#DDD7F5] bg-white px-4 py-3 text-sm leading-relaxed text-[#2F3349] shadow-xs">
                    <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold text-[#5A5FA8]">
                      <span className="h-2 w-2 animate-pulse rounded-full bg-[#7B74D6]" />
                      <span>{streamingText ? 'Streaming response...' : 'Routing request...'}</span>
                    </div>
                    <div className="whitespace-pre-wrap">
                      {streamingText || 'Analyzing intent and delegating...'}
                    </div>
                  </div>
                </div>
              )}

              {/* Inline Human-in-the-Loop Approval Card (Live OR Hydrated from Postgres!) */}
              {pendingApproval && (
                <div className="rounded-2xl border border-[#F1CD86] bg-[#FFFBF2] p-5 shadow-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm font-bold text-[#7A5415]">
                      <ShieldAlert className="h-4 w-4 shrink-0 text-[#D98A1B]" />
                      <span>Checkpoint Paused — Human Authorization Required</span>
                    </div>
                    <span className="rounded-full border border-[#F1CD86] bg-[#FFF3D6] px-2.5 py-0.5 font-mono text-[11px] font-semibold text-[#8A5F16]">
                      {pendingApproval.specialist || 'specialist'} ·{' '}
                      {pendingApproval.targetModel || 'premium'}
                    </span>
                  </div>

                  {Array.isArray(pendingApproval.steps) &&
                    pendingApproval.steps.length > 0 && (
                      <ol className="mt-3 list-decimal space-y-1 pl-5 text-xs text-[#6B4E1C]">
                        {pendingApproval.steps.map((step, idx) => (
                          <li key={idx}>{step}</li>
                        ))}
                      </ol>
                    )}

                  <p className="mt-3 text-[11px] text-[#9A7A42]">
                    Action ID: <span className="font-mono">{pendingApproval.actionId}</span> ·
                    State is safely persisted in PostgreSQL across reloads.
                  </p>

                  <div className="mt-4 flex flex-wrap gap-2.5">
                    <button
                      type="button"
                      disabled={decisionBusy || !pendingApproval.actionId}
                      onClick={() => handleApprovalDecision('APPROVE')}
                      className="flex cursor-pointer items-center gap-1.5 rounded-full bg-[#2E7D67] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#256754] disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {decisionBusy ? 'Resuming...' : 'Approve'}
                    </button>

                    <button
                      type="button"
                      disabled={decisionBusy || !pendingApproval.actionId}
                      onClick={() => handleApprovalDecision('DOWNGRADE')}
                      className="flex cursor-pointer items-center gap-1.5 rounded-full border border-[#E9BE6B] bg-[#FFF1CE] px-4 py-2 text-xs font-semibold text-[#7A5415] transition-colors hover:bg-[#FDE6AF] disabled:opacity-50"
                    >
                      <ArrowDownCircle className="h-3.5 w-3.5" />
                      Downgrade (Free Tier)
                    </button>

                    <button
                      type="button"
                      disabled={decisionBusy || !pendingApproval.actionId}
                      onClick={() => handleApprovalDecision('REJECT')}
                      className="flex cursor-pointer items-center gap-1.5 rounded-full border border-[#F2B8BF] bg-[#FFF0F1] px-4 py-2 text-xs font-semibold text-[#B84752] transition-colors hover:bg-[#FDE0E3] disabled:opacity-50"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      Reject
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-2xl border border-[#F5C6CB] bg-[#FFF5F5] px-4 py-3 text-xs font-medium text-[#B84752]"
            >
              {error}
            </div>
          )}

          <div ref={scrollEndRef} />
        </div>
      </div>

      {/* Collapsible Agent SSE Trace Drawer */}
      {events.length > 0 && (
        <div className="border-t border-[#EFEBF7] bg-white/70 px-4 py-2 sm:px-8">
          <div className="mx-auto max-w-3xl">
            <button
              type="button"
              onClick={() => setShowTrace((prev) => !prev)}
              className="flex cursor-pointer items-center gap-2 text-[11px] font-semibold text-[#6D718E] hover:text-[#2B2E45]"
            >
              <Terminal className="h-3.5 w-3.5 text-[#7B74D6]" />
              <span>Agent Trace ({events.length} SSE events)</span>
              {showTrace ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronUp className="h-3.5 w-3.5" />
              )}
            </button>

            {showTrace && (
              <div className="mt-2 max-h-36 overflow-y-auto rounded-xl border border-[#E9E6F4] bg-[#FAF9FD] p-2.5 font-mono text-[11px] text-[#555975]">
                {events.map((item, idx) => (
                  <div key={idx} className="mb-1 flex gap-2">
                    <span className="shrink-0 rounded bg-[#ECE8FA] px-1.5 py-0.5 font-semibold text-[#514DA8]">
                      {item.event}
                    </span>
                    <span className="truncate">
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
            )}
          </div>
        </div>
      )}

      {/* Bottom Composer */}
      <div className="border-t border-[#E9E6F4] bg-white/85 px-4 py-3.5 backdrop-blur-md sm:px-8">
        <div className="mx-auto max-w-3xl">
          <div
            className={`flex items-end gap-2 rounded-2xl border bg-white p-2 shadow-xs transition-colors ${
              pendingApproval
                ? 'border-[#F1CD86] bg-[#FFFDF8]'
                : 'border-[#DFDCEB] focus-within:border-[#7B74D6]'
            }`}
          >
            <textarea
              rows={1}
              value={prompt}
              disabled={busy || Boolean(pendingApproval)}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                pendingApproval
                  ? 'Resolve the paused approval card above to continue this thread...'
                  : 'Ask Project V anything... (Enter to send, Shift+Enter for new line)'
              }
              className="max-h-32 min-h-[38px] flex-1 resize-none bg-transparent px-2.5 py-2 text-sm text-[#2B2E45] placeholder:text-[#A3A7BE] focus:outline-none disabled:cursor-not-allowed"
            />

            {busy ? (
              <button
                type="button"
                onClick={stopStream}
                className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-[#C24755] px-3.5 text-xs font-semibold text-white transition-colors hover:bg-[#A93946]"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                Stop
              </button>
            ) : (
              <button
                type="button"
                disabled={!prompt.trim() || Boolean(pendingApproval)}
                onClick={() => startStream()}
                className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-[#3A3E59] px-3.5 text-xs font-semibold text-white transition-all hover:bg-[#4B5072] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Send className="h-3.5 w-3.5" />
                Send
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
