import { useState } from 'react';
import {
  Box,
  Check,
  Gauge,
  KeyRound,
  LogOut,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { useSessions } from '../context/SessionContext.jsx';

const PRIMARY_NAV = [
  { id: 'vault', label: 'Documents', icon: Box },
  { id: 'customize', label: 'Customize', icon: SlidersHorizontal },
  { id: 'quota', label: 'Monitoring', icon: Gauge },
  { id: 'keys', label: 'API Keys', icon: KeyRound },
];

function formatSessionTimestamp(updatedAt) {
  if (!updatedAt) return 'New chat';
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return 'New chat';

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diffDays = Math.round((startOfToday - startOfDate) / 86400000);

  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';

  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

function formatDailyAllowance(limit) {
  const numeric = Number(limit);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return {
      short: 'Daily allowance',
      full: 'Standard daily allowance',
    };
  }
  const compact =
    numeric >= 1_000_000
      ? `${Number((numeric / 1_000_000).toFixed(1))}M`
      : numeric >= 1_000
        ? `${Math.round(numeric / 1_000)}k`
        : `${numeric}`;

  return {
    short: `Daily limit: ${compact}`,
    full: `Daily allowance: ${numeric.toLocaleString()} tokens/day`,
  };
}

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
    renameSession,
    deleteSession,
  } = useSessions();

  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [editTitle, setEditTitle] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [busyAction, setBusyAction] = useState(false);

  const initials = (user?.email || 'U').slice(0, 2).toUpperCase();
  const dailyAllowance = formatDailyAllowance(user?.daily_token_limit);

  const filteredSessions = searchQuery.trim()
    ? sessions.filter((s) =>
        String(s.title || '')
          .toLowerCase()
          .includes(searchQuery.trim().toLowerCase())
      )
    : sessions;

  async function handleNewSession() {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await createSession();
      onSelectView('chat');
      onAfterNavigate?.();
    } catch {
      // Error is surfaced via sessionError in SessionContext
    } finally {
      setBusyAction(false);
    }
  }

  async function handleSelectThread(sessionId) {
    onSelectView('chat');
    setConfirmDeleteId(null);
    setEditingId(null);
    onAfterNavigate?.();
    try {
      await selectSession(sessionId);
    } catch {
      // Error is surfaced via sessionError in SessionContext
    }
  }

  function handleStartRename(session) {
    setConfirmDeleteId(null);
    setEditingId(session.id);
    setEditTitle(session.title || '');
  }

  function handleCancelRename() {
    setEditingId(null);
    setEditTitle('');
  }

  async function handleSaveRename(sessionId) {
    const trimmed = editTitle.trim();
    if (!trimmed || busyAction) {
      handleCancelRename();
      return;
    }
    setBusyAction(true);
    try {
      await renameSession(sessionId, trimmed);
      setEditingId(null);
      setEditTitle('');
    } catch {
      // Error is surfaced via sessionError in SessionContext
    } finally {
      setBusyAction(false);
    }
  }

  async function handleConfirmDelete(sessionId) {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await deleteSession(sessionId);
      setConfirmDeleteId(null);
    } catch {
      // Error is surfaced via sessionError in SessionContext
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

      {/* Primary Wireframe Nav: Documents, Customize, Monitoring, API Keys */}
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

      {/* Recent Chats Section (Expanded View) */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-2 py-2.5">
        {!collapsed && (
          <>
            <div className="mb-1.5 flex items-center justify-between px-2 text-[10px] font-bold uppercase tracking-[0.12em] text-[#8E92AB]">
              <span>Recent chats</span>
              <span>{sessions.length}</span>
            </div>

            {sessions.length > 3 && (
              <div className="relative mb-2 px-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#969AB2]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search chats..."
                  aria-label="Search recent chats"
                  className="w-full rounded-lg border border-[#E5E1F3] bg-[#FAF9FD] py-1.5 pr-7 pl-7 text-xs text-[#2B2E45] placeholder:text-[#9FA3BA] focus:border-[#7B74D6] focus:bg-white focus:outline-none"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Clear chat search"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 cursor-pointer rounded p-0.5 text-[#8E92AB] hover:text-[#2B2E45]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}

            <div className="flex-1 space-y-1 overflow-y-auto pr-0.5">
              {loadingSessions && sessions.length === 0 && (
                <div className="px-2 py-3 text-xs text-[#8E92AB]">Loading chats...</div>
              )}

              {!loadingSessions && sessions.length === 0 && (
                <div className="rounded-xl border border-dashed border-[#E4E0F2] bg-[#FAF9FD] px-3 py-4 text-center text-[11px] text-[#7F849E]">
                  No recent chats yet.
                </div>
              )}

              {!loadingSessions && sessions.length > 0 && filteredSessions.length === 0 && (
                <div className="rounded-xl border border-dashed border-[#E4E0F2] bg-[#FAF9FD] px-3 py-3 text-center text-[11px] text-[#7F849E]">
                  No chats matching &ldquo;{searchQuery.trim()}&rdquo;.
                </div>
              )}

              {filteredSessions.map((session) => {
                const isActive = activeView === 'chat' && activeSessionId === session.id;
                const isConfirming = confirmDeleteId === session.id;
                const isEditing = editingId === session.id;

                return (
                  <div
                    key={session.id}
                    className={`group rounded-xl px-2.5 py-2 text-xs transition-colors ${
                      isConfirming
                        ? 'border border-[#F3D2D6] bg-[#FFF8F8] text-[#2B2E45]'
                        : isActive
                          ? 'bg-[#F0EDFB] text-[#2B2E45]'
                          : 'text-[#5C607B] hover:bg-[#F7F5FC] hover:text-[#2B2E45]'
                    }`}
                  >
                    {isEditing ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          handleSaveRename(session.id);
                        }}
                        className="flex items-center gap-1"
                      >
                        <input
                          type="text"
                          value={editTitle}
                          maxLength={120}
                          autoFocus
                          aria-label="Chat title"
                          onChange={(e) => setEditTitle(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.stopPropagation();
                              handleCancelRename();
                            }
                          }}
                          className="min-w-0 flex-1 rounded-md border border-[#7B74D6] bg-white px-2 py-1 text-xs font-medium text-[#2B2E45] focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={busyAction || !editTitle.trim()}
                          title="Save title"
                          aria-label="Save chat title"
                          className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md bg-[#3A3E59] text-white hover:bg-[#4B5072] disabled:opacity-50"
                        >
                          <Check className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={handleCancelRename}
                          title="Cancel rename"
                          aria-label="Cancel rename"
                          className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md border border-[#DFDCEB] bg-white text-[#5C607B] hover:text-[#2B2E45]"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </form>
                    ) : (
                      <div className="flex items-start gap-1">
                        <button
                          type="button"
                          onClick={() => handleSelectThread(session.id)}
                          title={session.title}
                          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-lg text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-[#7B74D6]"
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
                                : formatSessionTimestamp(session.updated_at)}
                            </div>
                          </div>
                        </button>

                        {!isConfirming && (
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              onClick={() => handleStartRename(session)}
                              title="Rename chat"
                              aria-label={`Rename chat "${session.title}"`}
                              className="cursor-pointer rounded-lg p-1 text-[#9A9EB5] opacity-0 transition-all hover:bg-[#ECE8FA] hover:text-[#4C479E] focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-[#7B74D6] focus-visible:outline-none group-hover:opacity-100 group-focus-within:opacity-100"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(session.id)}
                              title="Delete chat"
                              aria-label={`Delete chat "${session.title}"`}
                              className="cursor-pointer rounded-lg p-1 text-[#9A9EB5] opacity-65 transition-all hover:bg-[#FFF0F1] hover:text-[#C24755] focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-[#7B74D6] focus-visible:outline-none group-hover:opacity-100 group-focus-within:opacity-100 sm:opacity-45"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {isConfirming && (
                      <div
                        role="group"
                        aria-label={`Confirm deleting ${session.title}`}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.stopPropagation();
                            setConfirmDeleteId(null);
                          }
                        }}
                        className="mt-2 flex items-center justify-between gap-2 border-t border-[#F3D2D6] pt-2"
                      >
                        <span className="truncate text-[11px] font-medium text-[#8C3641]">
                          Delete chat?
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => setConfirmDeleteId(null)}
                            className="cursor-pointer rounded-md border border-[#DFDCEB] bg-white px-2 py-0.5 text-[11px] font-semibold text-[#5C607B] transition-colors hover:bg-[#F3F1FC] hover:text-[#2B2E45] focus-visible:ring-2 focus-visible:ring-[#7B74D6] focus-visible:outline-none disabled:opacity-50"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => handleConfirmDelete(session.id)}
                            className="cursor-pointer rounded-md bg-[#C24755] px-2 py-0.5 text-[11px] font-semibold text-white transition-colors hover:bg-[#A93946] focus-visible:ring-2 focus-visible:ring-[#C24755] focus-visible:outline-none disabled:opacity-50"
                          >
                            {busyAction ? '...' : 'Delete'}
                          </button>
                        </div>
                      </div>
                    )}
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
              <div
                title={dailyAllowance.full}
                className="truncate text-[10px] text-[#7D829C]"
              >
                {dailyAllowance.short}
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
