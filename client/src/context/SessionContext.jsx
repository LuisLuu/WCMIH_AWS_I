import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { apiRequest } from '../services/api.js';
import { useAuth } from './AuthContext.jsx';

const SessionContext = createContext(null);

export function SessionProvider({ children }) {
  const { user } = useAuth();

  const [sessions, setSessions] = useState([]);
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [pendingApproval, setPendingApproval] = useState(null);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [loadingThread, setLoadingThread] = useState(false);
  const [sessionError, setSessionError] = useState('');

  const hydrateSeqRef = useRef(0);
  const userNavigatedRef = useRef(false);
  const activeSessionIdRef = useRef(null);
  const sessionsRef = useRef([]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  const selectSession = useCallback(async (sessionId, { fromInitialHydrate = false } = {}) => {
    if (!fromInitialHydrate) {
      userNavigatedRef.current = true;
    }

    const seq = ++hydrateSeqRef.current;

    if (!sessionId) {
      activeSessionIdRef.current = null;
      setActiveSessionId(null);
      setMessages([]);
      setPendingApproval(null);
      setLoadingThread(false);
      setSessionError('');
      return;
    }

    const isSwitchingThread = activeSessionIdRef.current !== sessionId;
    activeSessionIdRef.current = sessionId;
    setActiveSessionId(sessionId);
    if (isSwitchingThread) {
      setMessages([]);
      setPendingApproval(null);
    }
    setLoadingThread(true);
    setSessionError('');

    try {
      const data = await apiRequest(`/api/sessions/${encodeURIComponent(sessionId)}`);
      if (seq !== hydrateSeqRef.current) return;
      setMessages(Array.isArray(data.messages) ? data.messages : []);
      setPendingApproval(data.pendingApproval || null);
    } catch (err) {
      if (seq !== hydrateSeqRef.current) return;
      setSessionError(err.message || 'Failed to load conversation.');
      setMessages([]);
      setPendingApproval(null);
    } finally {
      if (seq === hydrateSeqRef.current) {
        setLoadingThread(false);
      }
    }
  }, []);

  const refreshSessions = useCallback(async () => {
    if (!user) return [];
    try {
      const data = await apiRequest('/api/sessions');
      const list = Array.isArray(data.sessions) ? data.sessions : [];
      sessionsRef.current = list;
      setSessions(list);
      return list;
    } catch (err) {
      setSessionError(err.message || 'Failed to refresh sessions.');
      return [];
    }
  }, [user]);

  useEffect(() => {
    userNavigatedRef.current = false;

    if (!user) {
      hydrateSeqRef.current += 1;
      try {
        sessionStorage.removeItem('pv_active_session_id');
      } catch {
        // ignore storage errors
      }
      sessionsRef.current = [];
      activeSessionIdRef.current = null;
      setSessions([]);
      setActiveSessionId(null);
      setMessages([]);
      setPendingApproval(null);
      setLoadingThread(false);
      setSessionError('');
      return;
    }

    let cancelled = false;
    setLoadingSessions(true);
    setSessionError('');

    apiRequest('/api/sessions')
      .then(async (data) => {
        if (cancelled) return;
        const list = Array.isArray(data.sessions) ? data.sessions : [];
        sessionsRef.current = list;
        setSessions(list);

        if (userNavigatedRef.current) {
          return;
        }

        if (list.length > 0) {
          let savedId = null;
          try {
            savedId = sessionStorage.getItem('pv_active_session_id');
          } catch {
            savedId = null;
          }
          const target = list.find((s) => s.id === savedId) || list[0];
          await selectSession(target.id, { fromInitialHydrate: true });
        } else {
          try {
            sessionStorage.removeItem('pv_active_session_id');
          } catch {
            // ignore storage errors
          }
          activeSessionIdRef.current = null;
          setActiveSessionId(null);
          setMessages([]);
          setPendingApproval(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setSessionError(err.message || 'Failed to load sessions.');
      })
      .finally(() => {
        if (!cancelled) setLoadingSessions(false);
      });

    return () => {
      cancelled = true;
    };
  }, [user, selectSession]);

  useEffect(() => {
    try {
      if (activeSessionId) {
        sessionStorage.setItem('pv_active_session_id', activeSessionId);
      } else {
        sessionStorage.removeItem('pv_active_session_id');
      }
    } catch {
      // ignore storage errors
    }
  }, [activeSessionId]);

  const createSession = useCallback(async () => {
    setSessionError('');
    try {
      const data = await apiRequest('/api/sessions', {
        method: 'POST',
        body: { title: 'New Chat' },
      });
      const created = data.session;
      userNavigatedRef.current = true;
      hydrateSeqRef.current += 1;
      activeSessionIdRef.current = created.id;
      setSessions((prev) => {
        const next = [created, ...prev.filter((s) => s.id !== created.id)];
        sessionsRef.current = next;
        return next;
      });
      setActiveSessionId(created.id);
      setMessages([]);
      setPendingApproval(null);
      setLoadingThread(false);
      return created;
    } catch (err) {
      setSessionError(err.message || 'Failed to create session.');
      throw err;
    }
  }, []);

  const renameSession = useCallback(async (sessionId, nextTitle) => {
    const trimmed = typeof nextTitle === 'string' ? nextTitle.trim() : '';
    if (!sessionId || !trimmed) return null;
    setSessionError('');
    try {
      const data = await apiRequest(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'PATCH',
        body: { title: trimmed.slice(0, 120) },
      });
      const updated = data?.session;
      setSessions((prev) => {
        const next = prev.map((s) =>
          s.id === sessionId
            ? {
                ...s,
                title: updated?.title || trimmed.slice(0, 120),
                updated_at: updated?.updated_at || new Date().toISOString(),
              }
            : s
        );
        sessionsRef.current = next;
        return next;
      });
      return updated;
    } catch (err) {
      setSessionError(err.message || 'Failed to rename session.');
      throw err;
    }
  }, []);

  const deleteSession = useCallback(
    async (sessionId) => {
      setSessionError('');
      try {
        await apiRequest(`/api/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'DELETE',
        });

        const remaining = sessionsRef.current.filter((s) => s.id !== sessionId);
        sessionsRef.current = remaining;
        setSessions((prev) => prev.filter((s) => s.id !== sessionId));

        if (activeSessionIdRef.current === sessionId) {
          if (remaining.length > 0) {
            await selectSession(remaining[0].id);
          } else {
            userNavigatedRef.current = true;
            hydrateSeqRef.current += 1;
            activeSessionIdRef.current = null;
            setActiveSessionId(null);
            setMessages([]);
            setPendingApproval(null);
            setLoadingThread(false);
          }
        }
      } catch (err) {
        setSessionError(err.message || 'Failed to delete session.');
        throw err;
      }
    },
    [selectSession]
  );

  // Used when a draft prompt creates a new session mid-stream without wiping local messages
  const attachSessionId = useCallback(
    (sessionId) => {
      userNavigatedRef.current = true;
      activeSessionIdRef.current = sessionId;
      setActiveSessionId(sessionId);
      refreshSessions();
    },
    [refreshSessions]
  );

  const activeSession = sessions.find((s) => s.id === activeSessionId) || null;

  return (
    <SessionContext.Provider
      value={{
        sessions,
        activeSessionId,
        activeSession,
        messages,
        setMessages,
        pendingApproval,
        setPendingApproval,
        loadingSessions,
        loadingThread,
        sessionError,
        selectSession,
        createSession,
        renameSession,
        deleteSession,
        refreshSessions,
        attachSessionId,
      }}
    >
      {children}
    </SessionContext.Provider>
  );
}

export function useSessions() {
  const ctx = useContext(SessionContext);
  if (!ctx) {
    throw new Error('useSessions must be used inside a SessionProvider');
  }
  return ctx;
}
