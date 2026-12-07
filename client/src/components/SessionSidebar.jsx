import { useState } from 'react';
import {
  Box,
  Gauge,
  KeyRound,
  LogOut,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { useSessions } from '../context/SessionContext.jsx';

const PRIMARY_NAV = [
  { id: 'vault', label: 'Library', icon: Box },
  { id: 'customize', label: 'Customize', icon: SlidersHorizontal },
  { id: 'quota', label: 'Monitoring', icon: Gauge },
  { id: 'keys', label: 'APIs Keys', icon: KeyRound },
];

export default function SessionSidebar({
  collapsed,
  onToggleCollapse,
  activeView,
  onSelectView,
  onAfterNavigate,
}) {
  const { user, logout } = useAuth();
  const {
    sessions,
    activeSessionId,
    loadingSessions,
    selectSession,
    createSession,
    deleteSession,
  } = useSessions();

  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [busyAction, setBusyAction] = useState(false);

  const initials = (user?.email || 'U').slice(0, 2).toUpperCase();

  async function handleNewSession() {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await createSession();
      onSelectView('chat');
      onAfterNavigate?.();
    } finally {
      setBusyAction(false);
    }
  }

  async function handleSelectThread(sessionId) {
    onSelectView('chat');
    setConfirmDeleteId(null);
    await selectSession(sessionId);
    onAfterNavigate?.();
  }

  async function handleDeleteClick(e, sessionId) {
    e.stopPropagation();
    if (confirmDeleteId !== sessionId) {
      setConfirmDeleteId(sessionId);
      return;
    }
    setBusyAction(true);
    try {
      await deleteSession(sessionId);
      setConfirmDeleteId(null);
    } finally {
      setBusyAction(false);
    }
  }

  return (
    <aside
      className={`flex h-full shrink-0 flex-col border-r border-[#DDD6F3] bg-white/90 backdrop-blur-md transition-all duration-200 ${
        collapsed ? 'w-[60px]' : 'w-[252px]'
      }`}
    >
      {/* Top Action: + New Session & Collapse Toggle */}
      <div className="flex h-14 items-center justify-between gap-1.5 border-b border-[#EFEBF7] px-2.5">
        <button
          type="button"
          disabled={busyAction}
          onClick={handleNewSession}
          title="New Session"
          className={`flex cursor-pointer items-center gap-2 rounded-xl text-xs font-semibold text-[#2B2E45] transition-colors hover:bg-[#F3F1FC] disabled:opacity-60 ${
            collapsed ? 'mx-auto h-9 w-9 justify-center' : 'flex-1 px-2.5 py-2'
          }`}
        >
          <Plus className="h-4 w-4 shrink-0 text-[#5A5FA8]" />
          {!collapsed && <span className="truncate">New Session</span>}
        </button>

        {!collapsed && (
          <button
            type="button"
            onClick={onToggleCollapse}
            title="Collapse to icon rail"
            aria-label="Collapse sidebar"
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[#787C99] transition-colors hover:bg-[#F3F1FC] hover:text-[#2B2E45]"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Primary Wireframe Nav: Library, Customize, Monitoring, APIs Keys */}
      <nav className="space-y-1 border-b border-[#EFEBF7] p-2">
        {PRIMARY_NAV.map((item) => {
          const Icon = item.icon;
          const isSelected = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              title={item.label}
              onClick={() => {
                onSelectView(item.id);
                onAfterNavigate?.();
              }}
              className={`flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs transition-colors ${
                isSelected
                  ? 'bg-[#EFEBFB] font-semibold text-[#3C3785]'
                  : 'font-medium text-[#525672] hover:bg-[#F7F5FC] hover:text-[#2B2E45]'
              } ${collapsed ? 'justify-center px-0' : ''}`}
            >
              <Icon
                className={`h-4 w-4 shrink-0 ${
                  isSelected ? 'text-[#5A5FA8]' : 'text-[#787C99]'
                }`}
              />
              {!collapsed && <span className="truncate">{item.label}</span>}
            </button>
          );
        })}

        {collapsed && (
          <button
            type="button"
            onClick={onToggleCollapse}
            title="Expand sidebar"
            aria-label="Expand sidebar"
            className="mt-1 flex w-full cursor-pointer items-center justify-center rounded-xl py-2 text-[#787C99] transition-colors hover:bg-[#F3F1FC] hover:text-[#2B2E45]"
          >
            <PanelLeftOpen className="h-4 w-4" />
          </button>
        )}
      </nav>

      {/* Recents Section (Expanded View) */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-2 py-2.5">
        {!collapsed && (
          <>
            <div className="mb-1.5 flex items-center justify-between px-2 text-[10px] font-bold uppercase tracking-[0.12em] text-[#8E92AB]">
              <span>Recents</span>
              <span>{sessions.length}</span>
            </div>

            <div className="flex-1 space-y-1 overflow-y-auto pr-0.5">
              {loadingSessions && sessions.length === 0 && (
                <div className="px-2 py-3 text-xs text-[#8E92AB]">Loading sessions...</div>
              )}

              {!loadingSessions && sessions.length === 0 && (
                <div className="rounded-xl border border-dashed border-[#E4E0F2] bg-[#FAF9FD] px-3 py-4 text-center text-[11px] text-[#7F849E]">
                  No recent sessions yet.
                </div>
              )}

              {sessions.map((session) => {
                const isActive = activeView === 'chat' && activeSessionId === session.id;
                const isConfirming = confirmDeleteId === session.id;

                return (
                  <div
                    key={session.id}
                    onClick={() => handleSelectThread(session.id)}
                    title={session.title}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') handleSelectThread(session.id);
                    }}
                    className={`group relative flex cursor-pointer items-start gap-2 rounded-xl px-2.5 py-2 text-xs transition-colors ${
                      isActive
                        ? 'bg-[#F0EDFB] text-[#2B2E45]'
                        : 'text-[#5C607B] hover:bg-[#F7F5FC] hover:text-[#2B2E45]'
                    }`}
                  >
                    <div className="relative mt-0.5 shrink-0">
                      <MessageSquare
                        className={`h-3.5 w-3.5 ${
                          isActive ? 'text-[#5A5FA8]' : 'text-[#969AB2]'
                        }`}
                      />
                      {session.has_pending_action && (
                        <span
                          title="Awaiting human approval"
                          className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-[#E69F24] ring-2 ring-white"
                        />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="truncate font-semibold leading-tight">
                        {session.title}
                      </div>
                      <div className="mt-0.5 truncate text-[10px] text-[#8E92AB]">
                        {session.has_pending_action
                          ? 'Awaiting approval'
                          : session.updated_at
                            ? new Date(session.updated_at).toLocaleDateString()
                            : 'Active thread'}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={(e) => handleDeleteClick(e, session.id)}
                      onBlur={() => {
                        if (isConfirming) setConfirmDeleteId(null);
                      }}
                      title={isConfirming ? 'Click again to delete' : 'Delete session'}
                      aria-label={isConfirming ? 'Confirm delete session' : 'Delete session'}
                      className={`shrink-0 cursor-pointer rounded-lg p-1 transition-all ${
                        isConfirming
                          ? 'bg-[#FFF0F1] px-1.5 text-[10px] font-semibold text-[#C24755] opacity-100'
                          : 'text-[#9A9EB5] opacity-0 hover:bg-[#EFEBF7] hover:text-[#C24755] group-hover:opacity-100'
                      }`}
                    >
                      {isConfirming ? 'Del?' : <Trash2 className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* Bottom Settings + User Avatar Footer (Matches Wireframe Rail) */}
      <div className="border-t border-[#EFEBF7] p-2">
        {collapsed ? (
          <div className="flex flex-col items-center gap-2 py-1">
            <button
              type="button"
              onClick={() => onSelectView('customize')}
              title="Settings & Customize"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-[#6D718E] hover:bg-[#F3F1FC] hover:text-[#2B2E45]"
            >
              <Settings className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={logout}
              title={`Log out (${user?.email || 'User'})`}
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[#ECE8FA] text-[11px] font-bold text-[#4C479E] ring-1 ring-[#D8D1F2] hover:bg-[#FFF0F1] hover:text-[#C24755]"
            >
              {initials}
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2 rounded-xl bg-[#F8F7FC] px-2.5 py-2">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#ECE8FA] text-[11px] font-bold text-[#4C479E]">
              {initials}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[11px] font-semibold text-[#2B2E45]">
                {user?.email || 'User'}
              </div>
              <div className="text-[10px] text-[#7D829C]">
                {Number(user?.daily_token_limit || 0).toLocaleString()} tok/day
              </div>
            </div>
            <button
              type="button"
              onClick={() => onSelectView('customize')}
              title="Customize"
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[#737794] hover:bg-[#ECE8FA] hover:text-[#2B2E45]"
            >
              <Settings className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={logout}
              title="Log Out"
              aria-label="Log Out"
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[#737794] hover:bg-[#FFF0F1] hover:text-[#C24755]"
            >
              <LogOut className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
