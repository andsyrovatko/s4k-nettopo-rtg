import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type {
  StartChartDto,
  StartChartExportItemDto,
  StartChartsImportMode,
  StartChartsImportSummaryDto,
  StartChartsTargetUserDto,
} from '@nettopo-rtg/shared';
import { startChartsApi } from '../api/client';
import { useAuth } from './AuthContext';

export interface StartChartsContextValue {
  charts: StartChartDto[];
  loading: boolean;
  editMode: boolean;
  setEditMode: (editing: boolean) => void;
  startInterfaceIds: Set<number>;
  targetUserId: number | null;
  setTargetUserId: (userId: number | null) => void;
  targetUser: StartChartsTargetUserDto | null;
  isTargetSelf: boolean;
  isLockedForEditing: boolean;
  toggleStartPort: (interfaceId: number) => Promise<void>;
  updateChartTitle: (interfaceId: number, customTitle: string | null) => Promise<void>;
  importStartCharts: (
    mode: StartChartsImportMode,
    items: StartChartExportItemDto[],
  ) => Promise<StartChartsImportSummaryDto>;
  refreshStartCharts: () => Promise<void>;
}

const StartChartsContext = createContext<StartChartsContextValue | null>(null);

export function StartChartsProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [charts, setCharts] = useState<StartChartDto[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [editMode, setEditModeRaw] = useState<boolean>(false);
  const [targetUserId, setTargetUserIdState] = useState<number | null>(null);
  const [targetUser, setTargetUser] = useState<StartChartsTargetUserDto | null>(null);

  useEffect(() => {
    setTargetUserIdState(null);
    setTargetUser(null);
    setEditModeRaw(false);
  }, [user?.id]);

  const effectiveTargetId =
    targetUserId !== null && user && targetUserId !== user.id ? targetUserId : undefined;
  const isTargetSelf = effectiveTargetId === undefined;
  const isLockedForEditing = Boolean(isTargetSelf && user?.startChartsLocked);

  useEffect(() => {
    if (isLockedForEditing && editMode) {
      setEditModeRaw(false);
    }
  }, [isLockedForEditing, editMode]);

  const setEditMode = useCallback(
    (editing: boolean) => {
      if (isLockedForEditing && editing) {
        setEditModeRaw(false);
        return;
      }
      setEditModeRaw(editing);
    },
    [isLockedForEditing],
  );

  const setTargetUserId = useCallback((nextId: number | null) => {
    setTargetUserIdState(nextId);
  }, []);

  const refreshStartCharts = useCallback(async () => {
    if (!user) {
      setCharts([]);
      setTargetUser(null);
      setLoading(false);
      return;
    }
    try {
      const res = await startChartsApi.list(effectiveTargetId);
      setCharts(res.charts);
      setTargetUser(res.targetUser ?? null);
    } finally {
      setLoading(false);
    }
  }, [user, effectiveTargetId]);

  useEffect(() => {
    setLoading(true);
    void refreshStartCharts();
  }, [refreshStartCharts]);

  const startInterfaceIds = useMemo(
    () => new Set(charts.map((c) => c.interfaceId)),
    [charts],
  );

  const toggleStartPort = useCallback(
    async (interfaceId: number) => {
      if (isLockedForEditing) {
        return;
      }
      if (startInterfaceIds.has(interfaceId)) {
        const res = await startChartsApi.remove(interfaceId, effectiveTargetId);
        setCharts(res.charts);
      } else {
        const res = await startChartsApi.add(interfaceId, undefined, effectiveTargetId);
        setCharts(res.charts);
      }
    },
    [startInterfaceIds, effectiveTargetId, isLockedForEditing],
  );

  const updateChartTitle = useCallback(
    async (interfaceId: number, customTitle: string | null) => {
      if (isLockedForEditing) {
        return;
      }
      const res = await startChartsApi.update(interfaceId, { customTitle }, effectiveTargetId);
      setCharts(res.charts);
    },
    [effectiveTargetId, isLockedForEditing],
  );

  const importStartCharts = useCallback(
    async (mode: StartChartsImportMode, items: StartChartExportItemDto[]) => {
      const res = await startChartsApi.importJson(mode, items, effectiveTargetId);
      setCharts(res.charts);
      return res;
    },
    [effectiveTargetId],
  );

  return (
    <StartChartsContext.Provider
      value={{
        charts,
        loading,
        editMode,
        setEditMode,
        startInterfaceIds,
        targetUserId,
        setTargetUserId,
        targetUser,
        isTargetSelf,
        isLockedForEditing,
        toggleStartPort,
        updateChartTitle,
        importStartCharts,
        refreshStartCharts,
      }}
    >
      {children}
    </StartChartsContext.Provider>
  );
}

export function useStartCharts(): StartChartsContextValue {
  const ctx = useContext(StartChartsContext);
  if (!ctx) {
    throw new Error('useStartCharts must be used within StartChartsProvider');
  }
  return ctx;
}
