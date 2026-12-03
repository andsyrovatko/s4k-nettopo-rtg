import { useEffect, useMemo, useRef, useState, type InputHTMLAttributes } from 'react';
import { useLocation, useMatch, useNavigate } from 'react-router-dom';
import { Check, ChevronDown, ChevronRight, Copy, Loader2, X } from 'lucide-react';
import type { HostDto, InterfaceDto } from '@nettopo-rtg/shared';
import { useI18n } from '../../i18n/I18nContext';
import { formatDurationCompact } from '../../utils/format';

interface IndeterminateCheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  indeterminate?: boolean;
}

function IndeterminateCheckbox({ indeterminate = false, ...rest }: IndeterminateCheckboxProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  return <input ref={inputRef} type="checkbox" {...rest} />;
}

interface HostListProps {
  hosts: HostDto[];
  filterText: string;
  selectedHostIds: Set<number>;
  selectedPortIds: Set<number>;
  hostPortsCache: Record<number, InterfaceDto[]>;
  loadingHostIds: Set<number>;
  portToHostMap: Record<number, number>;
  mobileOpen?: boolean;
  onLoadHostPorts: (hostId: number) => Promise<InterfaceDto[]>;
  onToggleHost: (hostId: number) => void;
  onTogglePort: (interfaceId: number, hostId: number) => void;
  onNavigate?: () => void;
  startEditMode?: boolean;
  startInterfaceIds?: Set<number>;
  onToggleStartPort?: (interfaceId: number) => void;
}

export function HostList({
  hosts,
  filterText,
  selectedHostIds,
  selectedPortIds,
  hostPortsCache,
  loadingHostIds,
  portToHostMap,
  mobileOpen = false,
  onLoadHostPorts,
  onToggleHost,
  onTogglePort,
  onNavigate,
  startEditMode = false,
  startInterfaceIds,
  onToggleStartPort,
}: HostListProps) {
  const hostMatch = useMatch('/hosts/:id');
  const activeHostId = hostMatch?.params.id ?? null;
  const location = useLocation();
  const isMultiViewRoute =
    location.pathname === '/multi' ||
    location.pathname === '/view' ||
    location.pathname === '/ports';
  const navigate = useNavigate();
  const { t } = useI18n();

  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandedHosts, setExpandedHosts] = useState<Record<number, boolean>>({});
  const [portFilters, setPortFilters] = useState<Record<number, string>>({});
  const [copiedHostId, setCopiedHostId] = useState<number | null>(null);

  const activeHostRowRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledHostRef = useRef<string | null>(null);
  const topmostSelectedHostRowRef = useRef<HTMLDivElement | null>(null);
  const hasScrolledMultiRef = useRef<boolean>(false);

  const selectedPortsByHost = useMemo(() => {
    const counts = new Map<number, number>();
    for (const ifaceId of selectedPortIds) {
      const hostId = portToHostMap[ifaceId];
      if (hostId !== undefined) {
        counts.set(hostId, (counts.get(hostId) ?? 0) + 1);
      }
    }
    return counts;
  }, [selectedPortIds, portToHostMap]);

  // Ensure group containing the active host is expanded when activeHostId changes
  useEffect(() => {
    if (!activeHostId) return;
    const activeHost = hosts.find((h) => String(h.id) === activeHostId);
    if (!activeHost) return;
    setCollapsedGroups((prev) => {
      if (!prev[activeHost.groupName]) return prev;
      return { ...prev, [activeHost.groupName]: false };
    });
  }, [activeHostId, hosts]);

  // Auto-scroll active host into view on initial load / reload / route change
  useEffect(() => {
    if (!activeHostId || hosts.length === 0) {
      if (!activeHostId) {
        lastScrolledHostRef.current = null;
      }
      return;
    }
    if (lastScrolledHostRef.current === activeHostId) {
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      if (activeHostRowRef.current) {
        activeHostRowRef.current.scrollIntoView({ block: 'center', behavior: 'auto' });
        lastScrolledHostRef.current = activeHostId;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeHostId, hosts]);

  // Also scroll active host into view when mobile drawer opens
  useEffect(() => {
    if (!mobileOpen || !activeHostId) return;
    const raf = window.requestAnimationFrame(() => {
      activeHostRowRef.current?.scrollIntoView({ block: 'center', behavior: 'auto' });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [mobileOpen, activeHostId]);

  const handleCopyHost = async (e: React.MouseEvent, host: HostDto) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(host.hostname);
      setCopiedHostId(host.id);
      window.setTimeout(() => {
        setCopiedHostId((prev) => (prev === host.id ? null : prev));
      }, 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const units = useMemo(
    () => ({
      d: t('units.d'),
      h: t('units.h'),
      m: t('units.m'),
      s: t('units.s'),
    }),
    [t],
  );

  const grouped = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    const filtered = query
      ? hosts.filter(
          (h) => h.hostname.toLowerCase().includes(query) || h.ip.toLowerCase().includes(query),
        )
      : hosts;

    const map = new Map<string, HostDto[]>();
    for (const host of filtered) {
      const list = map.get(host.groupName);
      if (list) {
        list.push(host);
      } else {
        map.set(host.groupName, [host]);
      }
    }
    return Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [hosts, filterText]);

  const topmostSelectedHost = useMemo(() => {
    if (activeHostId || grouped.length === 0) return null;
    for (const [, groupHosts] of grouped) {
      for (const host of groupHosts) {
        if (selectedHostIds.has(host.id) || (selectedPortsByHost.get(host.id) ?? 0) > 0) {
          return host;
        }
      }
    }
    return null;
  }, [activeHostId, grouped, selectedHostIds, selectedPortsByHost]);

  // Expand group & center topmost selected host once on initial multi-view load/reload (F5)
  useEffect(() => {
    if (!isMultiViewRoute || activeHostId) {
      hasScrolledMultiRef.current = false;
      return;
    }
    if (hasScrolledMultiRef.current || !topmostSelectedHost) {
      return;
    }

    setCollapsedGroups((prev) => {
      if (!prev[topmostSelectedHost.groupName]) return prev;
      return { ...prev, [topmostSelectedHost.groupName]: false };
    });

    const raf = window.requestAnimationFrame(() => {
      if (topmostSelectedHostRowRef.current) {
        topmostSelectedHostRowRef.current.scrollIntoView({ block: 'center', behavior: 'auto' });
        hasScrolledMultiRef.current = true;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isMultiViewRoute, activeHostId, topmostSelectedHost]);

  // Also center topmost selected host when mobile drawer opens on multi-view route
  useEffect(() => {
    if (!mobileOpen || !isMultiViewRoute || activeHostId || !topmostSelectedHost) return;
    const raf = window.requestAnimationFrame(() => {
      topmostSelectedHostRowRef.current?.scrollIntoView({ block: 'center', behavior: 'auto' });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [mobileOpen, isMultiViewRoute, activeHostId, topmostSelectedHost]);

  const toggleExpandHost = (hostId: number) => {
    const nextExpanded = !expandedHosts[hostId];
    setExpandedHosts((prev) => ({ ...prev, [hostId]: nextExpanded }));
    if (nextExpanded && !hostPortsCache[hostId]) {
      void onLoadHostPorts(hostId);
    }
  };

  if (grouped.length === 0) {
    return (
      <div className="px-3 py-4 text-center text-xs text-slate-500 dark:text-slate-400">
        {t('sidebar.noHosts')}
      </div>
    );
  }

  const nowSec = Math.floor(Date.now() / 1000);

  return (
    <div className="space-y-2 py-2">
      {grouped.map(([groupName, groupHosts]) => {
        const isCollapsed = Boolean(collapsedGroups[groupName]) && !filterText.trim();
        const downCount = groupHosts.filter((h) => h.status === 'DOWN').length;

        return (
          <div key={groupName}>
            <button
              type="button"
              onClick={() =>
                setCollapsedGroups((prev) => ({ ...prev, [groupName]: !prev[groupName] }))
              }
              className="w-full flex items-center justify-between px-3 py-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200"
            >
              <span className="flex items-center gap-1.5">
                {isCollapsed ? (
                  <ChevronRight className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
                <span>{groupName}</span>
              </span>
              <span className="flex items-center gap-1.5 font-mono text-[11px]">
                {downCount > 0 && (
                  <span className="rounded bg-red-100 dark:bg-red-950/70 text-red-700 dark:text-red-300 px-1.5 py-0.5">
                    {downCount}
                  </span>
                )}
                <span>{groupHosts.length}</span>
              </span>
            </button>

            {!isCollapsed && (
              <ul className="mt-0.5 space-y-0.5 px-1.5">
                {groupHosts.map((host) => {
                  const isActive = activeHostId === String(host.id);
                  const isDown = host.status === 'DOWN';
                  const isUp = host.status === 'UP';
                  const downSec =
                    isDown && host.statusChangedAt ? Math.max(0, nowSec - host.statusChangedAt) : 0;

                  const isHostExpanded = Boolean(expandedHosts[host.id]);
                  const isHostLoading = loadingHostIds.has(host.id);
                  const cachedPorts = hostPortsCache[host.id];
                  const ports = cachedPorts ?? [];
                  const hasKnownEmptyPorts = cachedPorts !== undefined && cachedPorts.length === 0;

                  const selectedPortCount = cachedPorts
                    ? cachedPorts.filter((p) => selectedPortIds.has(p.id)).length
                    : (selectedPortsByHost.get(host.id) ?? 0);

                  const isHostFullySelected =
                    selectedHostIds.has(host.id) ||
                    (Boolean(cachedPorts && cachedPorts.length > 0) &&
                      selectedPortCount === cachedPorts!.length);
                  const isHostIndeterminate = !isHostFullySelected && selectedPortCount > 0;
                  const isSelectedOrPartial =
                    !startEditMode && (isHostFullySelected || isHostIndeterminate);

                  const portFilterQuery = (portFilters[host.id] ?? '').trim().toLowerCase();
                  const filteredPorts = portFilterQuery
                    ? ports.filter((iface) => {
                        const name = (iface.ifName || iface.ifDescr || '').toLowerCase();
                        const descr = (iface.customAlias ?? iface.ifAlias ?? '').toLowerCase();
                        return name.includes(portFilterQuery) || descr.includes(portFilterQuery);
                      })
                    : ports;

                  const rowHighlightClass = isActive
                    ? isDown
                      ? 'border-emerald-500 bg-emerald-500/15 dark:bg-emerald-500/20 text-red-700 dark:text-red-300 font-semibold'
                      : 'border-emerald-500 bg-emerald-500/15 dark:bg-emerald-500/20 text-emerald-950 dark:text-white font-semibold'
                    : isSelectedOrPartial
                      ? isDown
                        ? 'border-emerald-400/60 dark:border-emerald-500/50 bg-emerald-50/60 dark:bg-emerald-950/35 text-red-700 dark:text-red-300'
                        : 'border-emerald-400/60 dark:border-emerald-500/50 bg-emerald-50/60 dark:bg-emerald-950/35 text-slate-800 dark:text-slate-100'
                      : isDown
                        ? 'border-transparent text-red-700 dark:text-red-300 hover:bg-red-50/70 dark:hover:bg-red-950/40'
                        : 'border-transparent text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70';

                  return (
                    <li key={host.id}>
                      <div
                        ref={
                          isActive
                            ? activeHostRowRef
                            : !activeHostId && topmostSelectedHost?.id === host.id
                              ? topmostSelectedHostRowRef
                              : undefined
                        }
                        className={`flex items-center gap-1 rounded-md border-l-[3px] transition-colors ${rowHighlightClass}`}
                      >
                        {/* 1. Expand chevron target */}
                        <button
                          type="button"
                          onClick={() => toggleExpandHost(host.id)}
                          title={isHostExpanded ? t('sidebar.collapsePorts') : t('sidebar.expandPorts')}
                          aria-label={isHostExpanded ? t('sidebar.collapsePorts') : t('sidebar.expandPorts')}
                          className="ml-0.5 p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-700/60 shrink-0"
                        >
                          {isHostLoading ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-500" />
                          ) : isHostExpanded ? (
                            <ChevronDown className="w-3.5 h-3.5" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5" />
                          )}
                        </button>

                        {/* 2. Host checkbox target (normal mode) */}
                        {!startEditMode && (
                          <IndeterminateCheckbox
                            checked={isHostFullySelected}
                            indeterminate={isHostIndeterminate}
                            disabled={hasKnownEmptyPorts}
                            onChange={() => onToggleHost(host.id)}
                            aria-label={host.hostname}
                            className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700 text-emerald-600 focus:ring-emerald-500 shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                          />
                        )}

                        {/* 3. Host name click target */}
                        {startEditMode ? (
                          <button
                            type="button"
                            onClick={() => toggleExpandHost(host.id)}
                            className="flex-1 min-w-0 flex items-center justify-between gap-2 px-1.5 py-1.5 text-xs text-left"
                          >
                            <span className="flex items-center gap-1.5 min-w-0">
                              <span
                                className={`h-2 w-2 shrink-0 rounded-full ${
                                  isUp ? 'bg-emerald-500' : isDown ? 'bg-red-500' : 'bg-slate-400'
                                }`}
                              />
                              <span className="truncate">{host.hostname}</span>
                            </span>
                          </button>
                        ) : (
                          <div
                            role="link"
                            tabIndex={0}
                            draggable={false}
                            onClick={() => {
                              if (window.getSelection()?.toString()) return;
                              navigate(`/hosts/${host.id}`);
                              onNavigate?.();
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                navigate(`/hosts/${host.id}`);
                                onNavigate?.();
                              }
                            }}
                            className="group flex-1 min-w-0 flex items-center justify-between gap-1.5 px-1.5 py-1.5 text-xs select-text cursor-pointer"
                          >
                            <span className="flex items-center gap-2 min-w-0 select-text">
                              <span
                                className={`h-2 w-2 shrink-0 rounded-full ${
                                  isUp
                                    ? 'bg-emerald-500'
                                    : isDown
                                      ? 'bg-red-500 animate-pulse'
                                      : 'bg-slate-400'
                                }`}
                              />
                              <span className="truncate select-text">{host.hostname}</span>
                            </span>

                            <span className="flex items-center gap-1 shrink-0">
                              {isHostIndeterminate && (
                                <span
                                  title={
                                    cachedPorts
                                      ? t('sidebar.selectedPortsBadge', {
                                          selected: selectedPortCount,
                                          total: cachedPorts.length,
                                        })
                                      : t('sidebar.selectedCountPorts', {
                                          count: selectedPortCount,
                                        })
                                  }
                                  className="rounded bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 px-1 py-0.5 font-mono text-[10px] font-medium"
                                >
                                  {cachedPorts
                                    ? `${selectedPortCount}/${cachedPorts.length}`
                                    : selectedPortCount}
                                </span>
                              )}

                              <button
                                type="button"
                                onClick={(e) => void handleCopyHost(e, host)}
                                title={copiedHostId === host.id ? t('chart.copied') : t('chart.copy')}
                                className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 transition-opacity"
                              >
                                {copiedHostId === host.id ? (
                                  <Check className="w-3 h-3 text-emerald-500" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                              </button>

                              {isDown ? (
                                <span className="rounded bg-red-100 dark:bg-red-900/60 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:text-red-200">
                                  {downSec > 0 ? formatDurationCompact(downSec, units) : 'DOWN'}
                                </span>
                              ) : isUp && host.latencyMs !== null ? (
                                <span className="font-mono text-[10px] text-slate-400 dark:text-slate-500">
                                  {host.latencyMs.toFixed(1)}ms
                                </span>
                              ) : null}
                            </span>
                          </div>
                        )}
                      </div>

                      {isHostExpanded && (
                        <div className="ml-4 mt-0.5 mb-1.5 border-l border-slate-200 dark:border-slate-800 pl-2 space-y-1">
                          {isHostLoading && cachedPorts === undefined ? (
                            <div className="text-[11px] text-slate-400 py-1 px-1">
                              {t('common.loading')}
                            </div>
                          ) : ports.length === 0 ? (
                            <div className="text-[11px] text-slate-400 py-1 px-1">
                              {t('host.noInterfaces')}
                            </div>
                          ) : (
                            <>
                              {ports.length > 30 && (
                                <div className="relative pr-1">
                                  <input
                                    type="text"
                                    value={portFilters[host.id] ?? ''}
                                    onChange={(e) =>
                                      setPortFilters((prev) => ({
                                        ...prev,
                                        [host.id]: e.target.value,
                                      }))
                                    }
                                    placeholder={t('sidebar.filterPortsPlaceholder')}
                                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 pr-6 text-[11px] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                                  />
                                  {portFilters[host.id] && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setPortFilters((prev) => ({ ...prev, [host.id]: '' }))
                                      }
                                      className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                                    >
                                      <X className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              )}

                              {filteredPorts.length === 0 ? (
                                <div className="text-[11px] text-slate-400 py-1 px-1">
                                  {t('sidebar.noPortMatches')}
                                </div>
                              ) : (
                                <ul className="max-h-72 overflow-y-auto space-y-0.5 pr-0.5">
                                  {filteredPorts.map((iface) => {
                                    const portName =
                                      iface.ifName || iface.ifDescr || `#${iface.ifIndex}`;
                                    const rawDescr = (iface.customAlias ?? iface.ifAlias ?? '').trim();
                                    const hasDistinctDescr = Boolean(
                                      rawDescr && rawDescr !== portName,
                                    );
                                    const linkUp = iface.operStatus === 1;
                                    const isPortChecked = startEditMode
                                      ? Boolean(startInterfaceIds?.has(iface.id))
                                      : isHostFullySelected || selectedPortIds.has(iface.id);
                                    const tooltipText = `${portName}${
                                      hasDistinctDescr ? ` — ${rawDescr}` : ''
                                    } (${linkUp ? t('host.linkUp') : t('host.linkDown')})`;

                                    return (
                                      <li key={iface.id}>
                                        <label
                                          title={tooltipText}
                                          className="flex items-center gap-1.5 py-1 px-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800/60 cursor-pointer text-[11px]"
                                        >
                                          <input
                                            type="checkbox"
                                            checked={isPortChecked}
                                            onChange={() =>
                                              startEditMode
                                                ? onToggleStartPort?.(iface.id)
                                                : onTogglePort(iface.id, host.id)
                                            }
                                            className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700 text-emerald-600 focus:ring-emerald-500 shrink-0 cursor-pointer"
                                          />
                                          <span
                                            className={`h-2 w-2 shrink-0 rounded-full ${
                                              linkUp
                                                ? 'bg-emerald-500'
                                                : 'bg-slate-400 dark:bg-slate-500'
                                            }`}
                                          />
                                          <span className="font-mono text-[11px] text-slate-800 dark:text-slate-200 shrink-0">
                                            {portName}
                                          </span>
                                          {hasDistinctDescr && (
                                            <span className="truncate text-[10px] text-slate-500 dark:text-slate-400 min-w-0">
                                              {rawDescr}
                                            </span>
                                          )}
                                        </label>
                                      </li>
                                    );
                                  })}
                                </ul>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}
