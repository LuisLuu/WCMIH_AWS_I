import { useState } from 'react';
import { Menu, X } from 'lucide-react';
import { useSessions } from '../context/SessionContext.jsx';
import SessionSidebar from '../components/SessionSidebar.jsx';

const VIEW_TITLES = {
  vault: 'Knowledge Vault',
  quota: 'Quota & Telemetry Guard',
  keys: 'Encrypted API Key Ring',
};

export default function WorkspaceShell({
  apiHealth,
  activeView,
  onSelectView,
  children,
}) {
  const { activeSession } = useSessions();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  const isHealthy = String(apiHealth || '').startsWith('OK');
  const headerTitle =
    activeView === 'chat'
      ? activeSession?.title || 'New Conversation'
      : VIEW_TITLES[activeView] || 'Project V';

  return (
    <div className="fixed inset-0 flex overflow-hidden bg-gradient-to-br from-[#F6F4FB] via-[#FCF8F4] to-[#EFF7F5] text-[#2F3349]">
      {/* Desktop Sidebar */}
      <div className="hidden h-full md:flex">
        <SessionSidebar
          collapsed={collapsed}
          onToggleCollapse={() => setCollapsed((prev) => !prev)}
          activeView={activeView}
          onSelectView={onSelectView}
        />
      </div>

      {/* Mobile Drawer Sidebar */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div
            className="fixed inset-0 bg-[#2B2E45]/25 backdrop-blur-xs"
            onClick={() => setMobileOpen(false)}
          />
          <div className="relative z-10 flex h-full">
            <SessionSidebar
              collapsed={false}
              onToggleCollapse={() => setMobileOpen(false)}
              activeView={activeView}
              onSelectView={onSelectView}
              onAfterNavigate={() => setMobileOpen(false)}
            />
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              aria-label="Close sidebar"
              className="m-2 flex h-8 w-8 items-center justify-center rounded-full bg-white text-[#2B2E45] shadow"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Bar */}
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-[#E9E6F4] bg-white/75 px-4 backdrop-blur-md sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-xl text-[#5C607B] hover:bg-[#F3F1FC] md:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <h1 className="truncate text-sm font-bold text-[#2B2E45] sm:text-base">
              {headerTitle}
            </h1>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
                isHealthy
                  ? 'border-[#CFECE2] bg-[#EFFAF6] text-[#2A6F5B]'
                  : 'border-[#F3D2D6] bg-[#FFF5F5] text-[#B84752]'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  isHealthy ? 'bg-[#36A281]' : 'bg-[#D95360]'
                }`}
              />
              <span className="hidden sm:inline">{apiHealth}</span>
              <span className="sm:hidden">{isHealthy ? 'API OK' : 'Offline'}</span>
            </span>
          </div>
        </header>

        {/* Active Workspace Pane */}
        <main className="min-h-0 flex-1 overflow-hidden">{children}</main>
      </div>
    </div>
  );
}
