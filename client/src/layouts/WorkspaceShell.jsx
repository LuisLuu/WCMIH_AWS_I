import { useState } from 'react';
import { Menu, X } from 'lucide-react';
import SessionSidebar from '../components/SessionSidebar.jsx';
import ProviderUsageBar from '../components/ProviderUsageBar.jsx';

export default function WorkspaceShell({
  apiHealth,
  activeView,
  onSelectView,
  progressionStyle = 'terminal',
  onChangeProgressionStyle,
  telemetryRefreshKey = 0,
  children,
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <div className="fixed inset-0 flex overflow-hidden bg-gradient-to-br from-[#F6F4FB] via-[#FCF8F4] to-[#EFF7F5] text-[#2F3349]">
      {/* Desktop Collapsible Rail / Sidebar */}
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
        {/* Top Multi-Provider Telemetry & Style Header */}
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-[#E9E6F4] bg-white/80 px-3 backdrop-blur-md sm:px-5">
          <button
            type="button"
            onClick={() => setMobileOpen(true)}
            aria-label="Open navigation"
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-xl text-[#5C607B] hover:bg-[#F3F1FC] md:hidden"
          >
            <Menu className="h-4 w-4" />
          </button>

          <ProviderUsageBar
            apiHealth={apiHealth}
            progressionStyle={progressionStyle}
            onChangeProgressionStyle={onChangeProgressionStyle}
            onOpenMonitoring={() => onSelectView('quota')}
            refreshKey={telemetryRefreshKey}
          />
        </header>

        {/* Active Workspace Pane */}
        <main className="min-h-0 flex-1 overflow-hidden">{children}</main>
      </div>
    </div>
  );
}
