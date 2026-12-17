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

  const selectSession = useCallback(async (sessionId) => {
    if (!sessionId) {
      setActiveSessionId(null);
      setMessages([]);
      setPendingApproval(null);
      return;
    }

    const seq = ++hydrateSeqRef.current;
    setActiveSessionId(sessionId);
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
      setSessions(list);
      return list;
    } catch (err) {
      setSessionError(err.message || 'Failed to refresh sessions.');
      return [];
    }
  }, [user]);

  useEffect(() => {
    if (!user) {
      sessionStorage.removeItem('pv_active_session_id');
      setSessions([]);
      setActiveSessionId(null);
      setMessages([]);
      setPendingApproval(null);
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
        setSessions(list);

        if (list.length > 0) {
          const savedId = sessionStorage.getItem('pv_active_session_id');
          const target = list.find((s) => s.id === savedId) || list[0];
          await selectSession(target.id);
        } else {
          sessionStorage.removeItem('pv_active_session_id');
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
    if (activeSessionId) {
      sessionStorage.setItem('pv_active_session_id', activeSessionId);
    }
  }, [activeSessionId]);
  
  const createSession = useCallback(async () => {
    setSessionError('');
    const data = await apiRequest('/api/sessions', {
      method: 'POST',
      body: { title: 'New Chat' },
    });
    const created = data.session;
    hydrateSeqRef.current += 1;
    setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
    setActiveSessionId(created.id);
    setMessages([]);
    setPendingApproval(null);
    return created;
  }, []);

  const deleteSession = useCallback(
    async (sessionId) => {
      setSessionError('');
      await apiRequest(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      });

      const remaining = sessions.filter((s) => s.id !== sessionId);
      setSessions(remaining);

      if (activeSessionId === sessionId) {
        if (remaining.length > 0) {
          await selectSession(remaining[0].id);
        } else {
          hydrateSeqRef.current += 1;
          setActiveSessionId(null);
          setMessages([]);
          setPendingApproval(null);
        }
      }
    },
    [sessions, activeSessionId, selectSession]
  );

  // Used when a draft prompt creates a new session mid-stream without wiping local messages
  const attachSessionId = useCallback(
    (sessionId) => {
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
