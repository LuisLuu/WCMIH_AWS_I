import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { apiRequest } from '../services/api.js';
import { useAuth } from './AuthContext.jsx';

const SessionContext = createContext(null);


const ACTIVE_SESSION_KEY = "projectv.activeSession";

function getSavedSessionId(userId) {
  if (!userId) return null;

  try {
    const saved = JSON.parse(
      sessionStorage.getItem(ACTIVE_SESSION_KEY) || "null"
    );

    return saved?.userId === userId
      ? saved.sessionId
      : null;
  } catch {
    return null;
  }
}

function saveSessionId(userId, sessionId) {
  if (!userId) return;

  try {
    if (sessionId) {
      sessionStorage.setItem(
        ACTIVE_SESSION_KEY,
        JSON.stringify({ userId, sessionId })
      );
    } else {
      sessionStorage.removeItem(ACTIVE_SESSION_KEY);
    }
  } catch {
    // Storage unavailable; session hydration can still use the latest thread.
  }
}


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
    hydrateSeqRef.current += 1;
    saveSessionId(user?.id, null);
    setActiveSessionId(null);
    setMessages([]);
    setPendingApproval(null);
    setLoadingThread(false);
    return;
  }

  const seq = ++hydrateSeqRef.current;
  setActiveSessionId(sessionId);
  saveSessionId(user?.id, sessionId);
  setLoadingThread(true);
  setSessionError("");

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
  }, [user?.id]);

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
  hydrateSeqRef.current += 1;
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
        setSessions(list);

if (list.length > 0) {
  const savedId = getSavedSessionId(user?.id);

  const savedSession = list.find(
    (session) => session.id === savedId
  );

  const pendingSession = list.find(
    (session) => session.has_pending_action
  );

  const targetSession =
    savedSession ||
    pendingSession ||
    list[0];

  await selectSession(targetSession.id);
} else {
  setActiveSessionId(null);
  setMessages([]);
  setPendingApproval(null);
  saveSessionId(user?.id, null);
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
    saveSessionId(user?.id, created.id);
    setMessages([]);
    setPendingApproval(null);
    return created;
  }, [user?.id]);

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
    saveSessionId(user?.id, null);
    setActiveSessionId(null);
    setMessages([]);
    setPendingApproval(null);
    setLoadingThread(false);
  }
}
    },
    [sessions, activeSessionId, selectSession, user?.id]
  );

  // Used when a draft prompt creates a new session mid-stream without wiping local messages
const attachSessionId = useCallback(
  (sessionId) => {
    setActiveSessionId(sessionId);
    saveSessionId(user?.id, sessionId);
    refreshSessions();
  },
  [refreshSessions, user?.id]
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
