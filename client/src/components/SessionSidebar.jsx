import { useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Database,
  Gauge,
  KeyRound,
  LogOut,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Trash2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { useSessions } from '../context/SessionContext.jsx';

const WORKSPACE_TOOLS = [
  { id: 'vault', label: 'Knowledge Vault', icon: Database },
  { id: 'quota', label: 'Quota & Telemetry', icon: Gauge },
  { id: 'keys', label: 'API Key Ring', icon: KeyRound },
];

function BrandSpark() {
  return (
    <svg viewBox="0 0 32 32" className="h-5 w-5 text-[#5A5FA8]" aria-hidden="true">
      <path
        fill="currentColor"
        d="M16 2c1.2 8.2 3.8 10.8 12 12-8.2 1.2-10.8 3.8-12 12-1.2-8.2-3.8-10.8-12-12 8.2-1.2 10.8-3.8 12-12Z"
      />
    </svg>
  );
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
    deleteSession,
  } = useSessions();

  const [toolsOpen, setToolsOpen] = useState(true);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [busyAction, setBusyAction] = useState(false);

  async function handleNewChat() {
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
      className={`flex h-full shrink-0 flex-col border-r border-[#E8E5F4] bg-white/85 backdrop-blur-md transition-all duration-200 ${
        collapsed ? 'w-[68px]' : 'w-[272px]'
      }`}
    >
      {/* Top Brand + Collapse Control */}
      <div className="flex h-14 items-center justify-between border-b border-[#EFEBF7] px-3">
        {!collapsed && (
          <div className="flex items-center gap-2.5 pl-1">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#F3F1FC]">
              <BrandSpark />
            </div>
            <div className="leading-tight">
              <div className="text-sm font-bold tracking-tight text-[#2B2E45]">
                Project V
              </div>
              <div className="text-[10px] font-medium uppercase tracking-wider text-[#8C90AA]">
                Control Hub
              </div>
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={onToggleCollapse}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-xl text-[#6D718E] transition-colors hover:bg-[#F3F1FC] hover:text-[#2B2E45] ${
            collapsed ? 'mx-auto' : ''
          }`}
        >
          {collapsed ? (
            <PanelLeftOpen className="h-4 w-4" />
          ) : (
            <PanelLeftClose className="h-4 w-4" />
          )}
        </button>
      </div>

      {/* New Chat Button */}
      <div className="p-3">
        <button
          type="button"
          disabled={busyAction}
          onClick={handleNewChat}
          title="New Chat"
          className={`flex w-full cursor-pointer items-center justify-center gap-2 rounded-2xl bg-[#3A3E59] py-2.5 text-xs font-semibold text-white shadow-[0_6px_16px_rgba(58,62,89,0.14)] transition-all hover:bg-[#4B5072] active:scale-[0.99] disabled:opacity-60 ${
            collapsed ? 'px-0' : 'px-3.5'
          }`}
        >
          <Plus className="h-4 w-4 shrink-0" />
          {!collapsed && <span>New Chat</span>}
        </button>
      </div>

      {/* Chat Threads List */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-2.5">
        {!collapsed && (
          <div className="mb-1.5 flex items-center justify-between px-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8E92AB]">
            <span>Conversations</span>
            <span>{sessions.length}</span>
          </div>
        )}

        <div className="flex-1 space-y-1 overflow-y-auto pr-0.5">
          {loadingSessions && sessions.length === 0 && !collapsed && (
            <div className="px-2.5 py-3 text-xs text-[#8E92AB]">Loading threads...</div>
          )}

          {!loadingSessions && sessions.length === 0 && !collapsed && (
            <div className="rounded-xl border border-dashed border-[#E4E0F2] bg-[#FAF9FD] px-3 py-4 text-center text-xs text-[#7F849E]">
              No conversations yet. Start a new chat above.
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
                className={`group relative flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs transition-colors ${
                  isActive
                    ? 'bg-[#F0EDFB] font-semibold text-[#2B2E45]'
                    : 'text-[#5C607B] hover:bg-[#F7F5FC] hover:text-[#2B2E45]'
                } ${collapsed ? 'justify-center px-0' : ''}`}
              >
                <div className="relative shrink-0">
                  <MessageSquare
                    className={`h-4 w-4 ${
                      isActive ? 'text-[#5A5FA8]' : 'text-[#8E92AB]'
                    }`}
                  />
                  {session.has_pending_action && (
                    <span
                      title="Paused at Human-in-the-Loop checkpoint"
                      className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-[#E69F24] ring-2 ring-white"
                    />
                  )}
                </div>

                {!collapsed && (
                  <>
                    <span className="min-w-0 flex-1 truncate">{session.title}</span>

                    <button
                      type="button"
                      onClick={(e) => handleDeleteClick(e, session.id)}
                      onBlur={() => {
                        if (isConfirming) setConfirmDeleteId(null);
                      }}
                      title={isConfirming ? 'Click again to delete' : 'Delete thread'}
                      aria-label={isConfirming ? 'Confirm delete thread' : 'Delete thread'}
                      className={`shrink-0 cursor-pointer rounded-lg p-1 transition-all ${
                        isConfirming
                          ? 'bg-[#FFF0F1] px-1.5 text-[10px] font-semibold text-[#C24755] opacity-100'
                          : 'text-[#9A9EB5] opacity-0 hover:bg-[#EFEBF7] hover:text-[#C24755] group-hover:opacity-100'
                      }`}
                    >
                      {isConfirming ? 'Del?' : <Trash2 className="h-3.5 w-3.5" />}
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Collapsible Workspace Tools Menu */}
      <div className="border-t border-[#EFEBF7] px-2.5 py-2.5">
        {!collapsed && (
          <button
            type="button"
            onClick={() => setToolsOpen((prev) => !prev)}
            className="mb-1 flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8E92AB] transition-colors hover:bg-[#F7F5FC] hover:text-[#555975]"
          >
            <span>Workspace Tools</span>
            {toolsOpen ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>
        )}

        {(collapsed || toolsOpen) && (
          <div className="space-y-1">
            {WORKSPACE_TOOLS.map((tool) => {
              const Icon = tool.icon;
              const isSelected = activeView === tool.id;
              return (
                <button
                  key={tool.id}
                  type="button"
                  title={tool.label}
                  onClick={() => {
                    onSelectView(tool.id);
                    onAfterNavigate?.();
                  }}
                  className={`flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs transition-colors ${
                    isSelected
                      ? 'bg-[#EEF7F4] font-semibold text-[#2A5E52]'
                      : 'text-[#5C607B] hover:bg-[#F7F5FC] hover:text-[#2B2E45]'
                  } ${collapsed ? 'justify-center px-0' : ''}`}
                >
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      isSelected ? 'text-[#3B8B77]' : 'text-[#8E92AB]'
                    }`}
                  />
                  {!collapsed && <span className="truncate">{tool.label}</span>}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* User Footer */}
      <div className="border-t border-[#EFEBF7] p-2.5">
        <div
          className={`flex items-center gap-2.5 rounded-xl bg-[#F8F7FC] p-2 ${
            collapsed ? 'flex-col justify-center' : 'justify-between'
          }`}
        >
          {!collapsed && (
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-semibold text-[#2B2E45]">
                {user?.email || 'User'}
              </div>
              <div className="text-[10px] text-[#7D829C]">
                {Number(user?.daily_token_limit || 0).toLocaleString()} tok/day
              </div>
            </div>
          )}

          <button
            type="button"
            onClick={logout}
            title="Log Out"
            aria-label="Log Out"
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[#737794] transition-colors hover:bg-[#FFF0F1] hover:text-[#C24755]"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>
    </aside>
  );
}
