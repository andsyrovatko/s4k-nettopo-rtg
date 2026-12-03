import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { PanelLeftClose, PanelLeftOpen, Search, X } from 'lucide-react';
import type { HostDto, InterfaceDto, SearchMatchDto } from '@nettopo-rtg/shared';
import { hostsApi, searchApi } from '../../api/client';
import { useStartCharts } from '../../context/StartChartsContext';
import { useI18n } from '../../i18n/I18nContext';
import { HostList } from './HostList';
import { PortSearchResults } from './PortSearchResults';

const MAX_BATCH_IDS = 150;

function parseIdList(raw: string | null): number[] {
  if (!raw) return [];
  return Array.from(
    new Set(
      raw
        .split(',')
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  );
}

function chunkIds(ids: number[], size: number = MAX_BATCH_IDS): number[][] {
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

interface CollapsibleSidebarProps {
  hosts: HostDto[];
  collapsed: boolean;
  width: number;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onToggleCollapse: () => void;
  onResizeWidth: (width: number, commit: boolean) => void;
}

export function CollapsibleSidebar({
  hosts,
  collapsed,
  width,
  mobileOpen = false,
  onCloseMobile,
  onToggleCollapse,
  onResizeWidth,
}: CollapsibleSidebarProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const { charts, editMode, startInterfaceIds, toggleStartPort } = useStartCharts();

  const [isResizing, setIsResizing] = useState(false);
  const latestWidthRef = useRef(width);
  latestWidthRef.current = width;

  const [filterText, setFilterText] = useState('');
  const [portMode, setPortMode] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [portMatches, setPortMatches] = useState<SearchMatchDto[]>([]);
  const [selectedHostIds, setSelectedHostIds] = useState<Set<number>>(new Set());
  const [selectedPortIds, setSelectedPortIds] = useState<Set<number>>(new Set());
  const [hostPortsCache, setHostPortsCache] = useState<Record<number, InterfaceDto[]>>({});
  const [loadingHostIds, setLoadingHostIds] = useState<Set<number>>(new Set());
  const [portToHostMap, setPortToHostMap] = useState<Record<number, number>>({});

  const hostPortsCacheRef = useRef(hostPortsCache);
  hostPortsCacheRef.current = hostPortsCache;
  const inFlightHostLoadsRef = useRef<Map<number, Promise<InterfaceDto[]>>>(new Map());

  const loadHostPorts = useCallback(async (hostId: number): Promise<InterfaceDto[]> => {
    const cached = hostPortsCacheRef.current[hostId];
    if (cached) {
      return cached;
    }

    const existingPromise = inFlightHostLoadsRef.current.get(hostId);
    if (existingPromise) {
      return existingPromise;
    }

    setLoadingHostIds((prev) => {
      const next = new Set(prev);
      next.add(hostId);
      return next;
    });

    const loadPromise = hostsApi
      .detail(hostId, false)
      .then((res) => {
        const interfaces = res.host.interfaces;
        setHostPortsCache((prev) => ({ ...prev, [hostId]: interfaces }));
        setPortToHostMap((prev) => {
          const next = { ...prev };
          for (const iface of interfaces) {
            next[iface.id] = hostId;
          }
          return next;
        });
        return interfaces;
      })
      .catch(() => [] as InterfaceDto[])
      .finally(() => {
        inFlightHostLoadsRef.current.delete(hostId);
        setLoadingHostIds((prev) => {
          const next = new Set(prev);
          next.delete(hostId);
          return next;
        });
      });

    inFlightHostLoadsRef.current.set(hostId, loadPromise);
    return loadPromise;
  }, []);

  const isMultiViewRoute =
    location.pathname === '/view' ||
    location.pathname === '/ports' ||
    location.pathname === '/multi';

  const { urlHostIds, urlPortIds, selectionRouteKey } = useMemo(() => {
    if (!isMultiViewRoute) {
      return { urlHostIds: [] as number[], urlPortIds: [] as number[], selectionRouteKey: null };
    }
    const params = new URLSearchParams(location.search);
    const hostsParam = parseIdList(params.get('hosts'));
    const portsParam = parseIdList(params.get('ports') ?? params.get('ids'));
    return {
      urlHostIds: hostsParam,
      urlPortIds: portsParam,
      selectionRouteKey: `${location.pathname}|h=${hostsParam.join(',')}|p=${portsParam.join(',')}`,
    };
  }, [isMultiViewRoute, location.pathname, location.search]);

  const lastSyncedSelectionKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectionRouteKey) {
      lastSyncedSelectionKeyRef.current = null;
      return;
    }
    if (selectionRouteKey === lastSyncedSelectionKeyRef.current) {
      return;
    }
    lastSyncedSelectionKeyRef.current = selectionRouteKey;

    setSelectedHostIds(new Set(urlHostIds));
    setSelectedPortIds(new Set(urlPortIds));

    if (urlPortIds.length === 0) {
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const responses = await Promise.all(
          chunkIds(urlPortIds).map((chunk) => hostsApi.portsByIds(chunk, false)),
        );
        if (cancelled) return;

        const hostIdsToLoad = new Set<number>();
        setPortToHostMap((prev) => {
          const next = { ...prev };
          for (const res of responses) {
            for (const item of res.ports) {
              next[item.interface.id] = item.host.id;
              hostIdsToLoad.add(item.host.id);
            }
          }
          return next;
        });

        await Promise.allSettled(
          Array.from(hostIdsToLoad)
            .filter((hostId) => !hostPortsCacheRef.current[hostId])
            .map((hostId) => loadHostPorts(hostId)),
        );
      } catch {
        // ignore hydration errors (handled by page boundary)
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [selectionRouteKey, urlHostIds, urlPortIds, loadHostPorts]);

  const runPortSearch = useCallback(async (query: string) => {
    const q = query.trim();
    if (!q) {
      setPortMode(false);
      setPortMatches([]);
      return;
    }

    setPortMode(true);
    setSearchLoading(true);
    try {
      const res = await searchApi.searchPorts(q);
      setPortMatches(res.matches);
      if (res.matches.length > 0) {
        setPortToHostMap((prev) => {
          const next = { ...prev };
          for (const match of res.matches) {
            next[match.interfaceId] = match.hostId;
          }
          return next;
        });
      }
    } catch {
      setPortMatches([]);
    } finally {
      setSearchLoading(false);
    }
  }, []);

  useEffect(() => {
    const trimmed = filterText.trim();
    if (trimmed.length < 2) {
      if (portMode && trimmed.length === 0) {
        setPortMode(false);
        setPortMatches([]);
      }
      return;
    }

    const timer = window.setTimeout(() => {
      void runPortSearch(trimmed);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [filterText, portMode, runPortSearch]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runPortSearch(filterText);
  };

  const clearPortSearch = () => {
    setPortMode(false);
    setPortMatches([]);
  };

  const removeHostPortsFromPortSelection = useCallback(
    (portIdsSet: Set<number>, hostId: number, ports?: InterfaceDto[]) => {
      if (ports) {
        for (const p of ports) {
          portIdsSet.delete(p.id);
        }
      }
      for (const [ifIdStr, mappedHostId] of Object.entries(portToHostMap)) {
        if (mappedHostId === hostId) {
          portIdsSet.delete(Number(ifIdStr));
        }
      }
    },
    [portToHostMap],
  );

  const toggleHost = useCallback(
    (hostId: number) => {
      const cachedPorts = hostPortsCacheRef.current[hostId];
      const allCachedSelected =
        Boolean(cachedPorts && cachedPorts.length > 0) &&
        cachedPorts!.every((p) => selectedPortIds.has(p.id));
      const isFullySelected = selectedHostIds.has(hostId) || allCachedSelected;

      if (isFullySelected) {
        setSelectedHostIds((prev) => {
          const next = new Set(prev);
          next.delete(hostId);
          return next;
        });
        setSelectedPortIds((prev) => {
          const next = new Set(prev);
          removeHostPortsFromPortSelection(next, hostId, cachedPorts);
          return next;
        });
      } else {
        setSelectedHostIds((prev) => {
          const next = new Set(prev);
          next.add(hostId);
          return next;
        });
        setSelectedPortIds((prev) => {
          const next = new Set(prev);
          removeHostPortsFromPortSelection(next, hostId, cachedPorts);
          return next;
        });
      }
    },
    [selectedHostIds, selectedPortIds, removeHostPortsFromPortSelection],
  );

  const togglePort = useCallback(
    async (interfaceId: number, hostId?: number) => {
      if (editMode) {
        void toggleStartPort(interfaceId);
        return;
      }

      const resolvedHostId = hostId ?? portToHostMap[interfaceId];

      if (resolvedHostId !== undefined && selectedHostIds.has(resolvedHostId)) {
        const ports = hostPortsCacheRef.current[resolvedHostId] ?? (await loadHostPorts(resolvedHostId));
        setSelectedHostIds((prev) => {
          const next = new Set(prev);
          next.delete(resolvedHostId);
          return next;
        });
        setSelectedPortIds((prev) => {
          const next = new Set(prev);
          for (const p of ports) {
            if (p.id !== interfaceId) {
              next.add(p.id);
            }
          }
          next.delete(interfaceId);
          return next;
        });
        return;
      }

      const isRemoving = selectedPortIds.has(interfaceId);
      const nextPorts = new Set(selectedPortIds);
      if (isRemoving) {
        nextPorts.delete(interfaceId);
        setSelectedPortIds(nextPorts);
        return;
      }

      nextPorts.add(interfaceId);
      if (resolvedHostId !== undefined) {
        const cachedPorts = hostPortsCacheRef.current[resolvedHostId];
        if (
          cachedPorts &&
          cachedPorts.length > 0 &&
          cachedPorts.every((p) => nextPorts.has(p.id))
        ) {
          for (const p of cachedPorts) {
            nextPorts.delete(p.id);
          }
          setSelectedPortIds(nextPorts);
          setSelectedHostIds((prev) => {
            const next = new Set(prev);
            next.add(resolvedHostId);
            return next;
          });
          return;
        }
      }

      setSelectedPortIds(nextPorts);
    },
    [editMode, toggleStartPort, portToHostMap, selectedHostIds, selectedPortIds, loadHostPorts],
  );

  const hasSelection = selectedHostIds.size > 0 || selectedPortIds.size > 0;

  const selectionSummaryText =
    selectedHostIds.size > 0 && selectedPortIds.size > 0
      ? t('sidebar.selectedCountMixed', {
          hosts: selectedHostIds.size,
          ports: selectedPortIds.size,
        })
      : selectedHostIds.size > 0
        ? t('sidebar.selectedCountHosts', { count: selectedHostIds.size })
        : t('sidebar.selectedCountPorts', { count: selectedPortIds.size });

  const handleShowSelected = () => {
    const params = new URLSearchParams();
    if (selectedHostIds.size > 0) {
      params.set('hosts', Array.from(selectedHostIds).join(','));
    }
    if (selectedPortIds.size > 0) {
      params.set('ports', Array.from(selectedPortIds).join(','));
    }
    navigate(`/view?${params.toString()}`);
    onCloseMobile?.();
  };

  const handleClearSelection = () => {
    setSelectedHostIds(new Set());
    setSelectedPortIds(new Set());
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    setIsResizing(true);
    const startX = e.clientX;
    const startWidth = width;

    const handleMouseMove = (moveEvt: MouseEvent) => {
      const nextWidth = startWidth + (moveEvt.clientX - startX);
      latestWidthRef.current = nextWidth;
      onResizeWidth(nextWidth, false);
    };

    const handleMouseUp = () => {
      setIsResizing(false);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      onResizeWidth(latestWidthRef.current, true);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  const asideWidthStyle = {
    ['--sidebar-w' as string]: `${width}px`,
  };

  return (
    <>
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-950/50 backdrop-blur-[1px] md:hidden"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      )}

      <aside
        style={asideWidthStyle}
        className={`fixed inset-y-0 left-0 z-50 w-[min(85vw,320px)] shadow-2xl transition-transform duration-200 md:static md:z-auto md:shadow-none md:translate-x-0 md:transition-none shrink-0 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col h-full overflow-hidden ${
          mobileOpen
            ? 'translate-x-0'
            : '-translate-x-full pointer-events-none md:pointer-events-auto'
        } ${collapsed ? 'md:w-11' : 'md:w-[var(--sidebar-w)]'}`}
      >
        {collapsed && (
          <div className="hidden md:flex flex-col items-center py-2 w-full h-full">
            <button
              type="button"
              onClick={onToggleCollapse}
              title={t('sidebar.expand')}
              className="p-2 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
          </div>
        )}

        <div className={`${collapsed ? 'flex md:hidden' : 'flex'} flex-col flex-1 min-h-0 overflow-hidden`}>
          <div className="p-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1.5 shrink-0">
            <form onSubmit={handleSubmit} className="relative flex-1">
              <input
                type="text"
                value={filterText}
                onChange={(e) => {
                  const val = e.target.value;
                  setFilterText(val);
                  if (val.trim().length < 2 && portMode) {
                    clearPortSearch();
                  }
                }}
                placeholder={t('sidebar.filterPlaceholder')}
                title={t('sidebar.searchPortsTitle')}
                className="w-full rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-2.5 pr-20 py-1.5 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
              <div className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-1">
                {filterText ? (
                  <button
                    type="button"
                    onClick={() => {
                      setFilterText('');
                      clearPortSearch();
                    }}
                    className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                ) : (
                  <kbd className="hidden sm:inline-block rounded border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 px-1 py-0.5 text-[9px] font-mono text-slate-500 dark:text-slate-400">
                    Enter
                  </kbd>
                )}
                <button
                  type="submit"
                  title={t('sidebar.searchPortsTitle')}
                  className="p-1 rounded text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-slate-200/70 dark:hover:bg-slate-800"
                >
                  <Search className="w-3.5 h-3.5" />
                </button>
              </div>
            </form>

            <button
              type="button"
              onClick={onToggleCollapse}
              title={t('sidebar.collapse')}
              className="hidden md:inline-flex p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
            >
              <PanelLeftClose className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={onCloseMobile}
              title={t('sidebar.closeHostsDrawer')}
              aria-label={t('sidebar.closeHostsDrawer')}
              className="md:hidden inline-flex p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto min-h-0">
            {editMode && (
              <div className="border-b border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/20 px-2.5 py-2">
                <div className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-300 mb-1.5">
                  {t('startCharts.selectedPinned', { count: charts.length })}
                </div>
                {charts.length > 0 && (
                  <ul className="space-y-1 max-h-40 overflow-y-auto">
                    {charts.map((chart) => {
                      const portName =
                        chart.interface.ifName ||
                        chart.interface.ifDescr ||
                        `#${chart.interface.ifIndex}`;
                      return (
                        <li key={chart.interfaceId}>
                          <label className="flex items-center gap-1.5 text-[11px] cursor-pointer py-0.5">
                            <input
                              type="checkbox"
                              checked
                              onChange={() => void toggleStartPort(chart.interfaceId)}
                              className="h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700 text-emerald-600 focus:ring-emerald-500 shrink-0"
                            />
                            <span className="truncate text-slate-700 dark:text-slate-200">
                              {chart.customTitle || `${chart.host.hostname} • ${portName}`}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}

            <HostList
              hosts={hosts}
              filterText={filterText}
              selectedHostIds={selectedHostIds}
              selectedPortIds={selectedPortIds}
              hostPortsCache={hostPortsCache}
              loadingHostIds={loadingHostIds}
              portToHostMap={portToHostMap}
              mobileOpen={mobileOpen}
              onLoadHostPorts={loadHostPorts}
              onToggleHost={toggleHost}
              onTogglePort={(interfaceId, hostId) => void togglePort(interfaceId, hostId)}
              onNavigate={onCloseMobile}
              startEditMode={editMode}
              startInterfaceIds={startInterfaceIds}
              onToggleStartPort={(id) => void toggleStartPort(id)}
            />

            {portMode && (
              <div className="border-t border-slate-200 dark:border-slate-800">
                <PortSearchResults
                  matches={portMatches}
                  loading={searchLoading}
                  selectedHostIds={selectedHostIds}
                  selectedPortIds={editMode ? startInterfaceIds : selectedPortIds}
                  onTogglePort={(interfaceId, hostId) => void togglePort(interfaceId, hostId)}
                  onClear={clearPortSearch}
                  onNavigate={onCloseMobile}
                  startEditMode={editMode}
                />
              </div>
            )}
          </div>

          {!editMode && hasSelection && (
            <div className="shrink-0 p-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/95 dark:bg-slate-900/95 backdrop-blur space-y-2">
              <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300 truncate">
                {selectionSummaryText}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleShowSelected}
                  className="flex-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white px-2.5 py-1.5 text-xs font-medium transition-colors"
                >
                  {t('sidebar.showCharts')}
                </button>
                <button
                  type="button"
                  onClick={handleClearSelection}
                  className="rounded-md border border-slate-300 dark:border-slate-700 px-2.5 py-1.5 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  {t('sidebar.clearSelection')}
                </button>
              </div>
            </div>
          )}
        </div>

        {!collapsed && (
          <div
            role="separator"
            aria-orientation="vertical"
            onMouseDown={startResize}
            className={`hidden md:block absolute top-0 right-0 bottom-0 w-1.5 cursor-col-resize transition-colors z-10 ${
              isResizing
                ? 'bg-emerald-500/60'
                : 'hover:bg-emerald-500/40'
            }`}
          />
        )}
      </aside>
    </>
  );
}
