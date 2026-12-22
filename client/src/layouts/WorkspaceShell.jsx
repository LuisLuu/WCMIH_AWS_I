import { useState } from 'react';
import { Code2, Menu, X } from 'lucide-react';
import SessionSidebar from '../components/SessionSidebar.jsx';
import ProviderUsageBar from '../components/ProviderUsageBar.jsx';

export default function WorkspaceShell({
  apiHealth,
  activeView,
  onSelectView,
  developerMode = false,
  onToggleDeveloperMode,
  telemetrySummary = null,
  telemetryLoading = false,
  telemetryError = '',
  onRefreshTelemetry,
  keysRefreshKey = 0,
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
        {/* Top Multi-Provider Telemetry Header */}
        <header className="relative z-30 flex h-14 shrink-0 items-center gap-1.5 border-b border-[#E9E6F4] bg-white/80 px-2.5 backdrop-blur-md sm:gap-3 sm:px-5">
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
            developerMode={developerMode}
            onOpenMonitoring={() => onSelectView('quota')}
            summary={telemetrySummary}
            summaryLoading={telemetryLoading}
            summaryError={telemetryError}
            onRefreshSummary={onRefreshTelemetry}
            keysRefreshKey={keysRefreshKey}
          />

          <button
            type="button"
            aria-pressed={developerMode}
            aria-label={developerMode ? 'Developer Mode: On' : 'Developer Mode: Off'}
            title={
              developerMode
                ? 'Developer Mode: On — click to switch back to standard mode'
                : 'Developer Mode: Off — click to reveal technical telemetry panels'
            }
            onClick={() => onToggleDeveloperMode?.()}
            className={`inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-[11px] font-semibold whitespace-nowrap transition-all sm:px-2.5 ${
              developerMode
                ? 'border-[#4C45B4] bg-[#5B54C9] text-white shadow-xs ring-2 ring-[#C7C1F5] hover:bg-[#4E47BD]'
                : 'border-[#D9D5EA] bg-white/90 text-[#7A7E99] hover:border-[#BEB7E4] hover:bg-[#FAF9FD] hover:text-[#3A3E59]'
            }`}
          >
            {developerMode && (
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#6EE7B7]"
                aria-hidden="true"
              />
            )}
            <Code2 className={`h-3.5 w-3.5 shrink-0 ${developerMode ? 'text-white' : 'opacity-70'}`} />
            <span>{developerMode ? 'Dev: On' : 'Dev: Off'}</span>
          </button>
        </header>

        {/* Active Workspace Pane */}
        <main className="min-h-0 min-w-0 flex-1 overflow-hidden">{children}</main>
      </div>
    </div>
  );
}
