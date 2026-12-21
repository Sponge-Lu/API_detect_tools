import { useCallback, useEffect, useMemo, useRef } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { COLUMN_MAX_WIDTH, COLUMN_MIN_WIDTH } from '../../../shared/constants';
import {
  compareRouteHistoryEndpoints,
  getRouteHistoryEndpointLabel,
  normalizeRouteHistoryEndpoint,
  ROUTE_HISTORY_ENDPOINTS,
} from '../../../shared/types/route-proxy';
import type { SiteType } from '../../../shared/types/site';
import { HISTORY_TOTAL_ENDPOINT } from '../Route/Usability/HistoryBucketBars';
import { useHistoryEndpoints } from '../Route/Usability/SiteHistory';
import { useUIStore } from '../../store/uiStore';
import type { SortField, SortOrder } from '../../store/uiStore';
import { buildSiteGridTemplate } from '../../utils/siteGridTemplate';

interface SiteListColumn {
  label: string;
  field?: SortField;
  centered?: boolean;
  historySelector?: boolean;
}

// 保留这些导出以兼容 SitesPage（虽然列表中不再使用站点类型筛选）
export const UNKNOWN_SITE_TYPE_FILTER = '__unknown__';
export type SiteTypeFilterValue = SiteType | typeof UNKNOWN_SITE_TYPE_FILTER;

export interface SiteTypeFilterOption {
  value: SiteTypeFilterValue;
  label: string;
  count?: number;
}

export interface SiteListHeaderProps {
  columnWidths: number[];
  onColumnWidthChange: (index: number, width: number) => void;
  sortField?: SortField | null;
  sortOrder?: SortOrder;
  onToggleSort?: (field: SortField) => void;
  onResetSort?: () => void;
  activeSiteTypeFilter?: SiteTypeFilterValue | null;
  siteTypeFilterOptions?: SiteTypeFilterOption[];
  onSiteTypeFilterChange?: (value: SiteTypeFilterValue | null) => void;
  actions?: React.ReactNode;
  className?: string;
}

const ALL_COLUMNS: SiteListColumn[] = [
  { label: '站点', field: 'name' },
  { label: '账户' },
  { label: '刷新时间' },
  { label: '余额', field: 'balance', centered: true },
  { label: '今日消费', field: 'todayUsage', centered: true },
  { label: '模型数', field: 'modelCount', centered: true },
  { label: '请求端点', centered: true, historySelector: true },
];

function SortIndicator({ order }: { order: SortOrder }) {
  return order === 'desc' ? (
    <ArrowDown className="h-3 w-3" strokeWidth={2.2} />
  ) : (
    <ArrowUp className="h-3 w-3" strokeWidth={2.2} />
  );
}

function clampColumnWidth(width: number): number {
  return Math.max(COLUMN_MIN_WIDTH, Math.min(COLUMN_MAX_WIDTH, width));
}

function getEndpointOptions(data?: string[]): string[] {
  if (!data) return [];
  const discoveredEndpoints = data.map(normalizeRouteHistoryEndpoint).filter(Boolean);
  return Array.from(new Set<string>([...ROUTE_HISTORY_ENDPOINTS, ...discoveredEndpoints])).sort(
    compareRouteHistoryEndpoints
  );
}

function HistoryHeaderControls() {
  const selectedEndpoint =
    useUIStore(state => state.historyTargetEndpoint) ?? HISTORY_TOTAL_ENDPOINT;
  const setSelectedEndpoint = useUIStore(state => state.setHistoryTargetEndpoint);
  const observedEndpoints = useHistoryEndpoints();
  const endpoints = useMemo(() => getEndpointOptions(observedEndpoints), [observedEndpoints]);

  useEffect(() => {
    if (
      endpoints.length > 0 &&
      selectedEndpoint !== HISTORY_TOTAL_ENDPOINT &&
      !endpoints.includes(selectedEndpoint)
    ) {
      setSelectedEndpoint(HISTORY_TOTAL_ENDPOINT);
    }
  }, [endpoints, selectedEndpoint, setSelectedEndpoint]);

  return (
    <div
      className="flex min-w-0 w-full items-center normal-case tracking-normal"
      onClick={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
    >
      <div
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
        role="group"
        aria-label="请求端点选择"
      >
        {endpoints.length > 0 ? (
          [HISTORY_TOTAL_ENDPOINT, ...endpoints].map(endpoint => {
            const isSelected = selectedEndpoint === endpoint;
            const endpointLabel =
              endpoint === HISTORY_TOTAL_ENDPOINT ? '总计' : getRouteHistoryEndpointLabel(endpoint);
            const endpointTitle =
              endpoint === HISTORY_TOTAL_ENDPOINT
                ? '总计（所有请求端点）'
                : endpointLabel === endpoint
                  ? endpoint
                  : `${endpointLabel} · ${endpoint}`;
            return (
              <button
                key={endpoint}
                type="button"
                title={`切换请求端点: ${endpointTitle}`}
                aria-label={`选择端点 ${endpointLabel}`}
                aria-pressed={isSelected}
                data-testid="history-endpoint-option"
                onClick={event => {
                  event.stopPropagation();
                  setSelectedEndpoint(endpoint);
                }}
                className={`max-w-[10rem] shrink-0 truncate rounded-[var(--radius-sm)] border px-1.5 py-0.5 text-[11px] transition-colors ${
                  isSelected
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                    : 'border-transparent text-[var(--text-tertiary)] hover:border-[var(--line-soft)] hover:text-[var(--text-primary)]'
                }`}
              >
                {endpointLabel}
              </button>
            );
          })
        ) : (
          <span className="truncate text-[11px] text-[var(--text-tertiary)]">目标端点</span>
        )}
      </div>
      <span className="sr-only">请求端点</span>
    </div>
  );
}

export function SiteListHeader({
  columnWidths,
  onColumnWidthChange,
  sortField = null,
  sortOrder = 'desc',
  onToggleSort,
  actions,
  className = '',
}: SiteListHeaderProps) {
  const resizingRef = useRef<{ index: number; startX: number; startWidth: number } | null>(null);
  const columns = ALL_COLUMNS.slice(0, columnWidths.length);

  const handleMouseDown = useCallback(
    (event: React.MouseEvent, index: number) => {
      event.preventDefault();
      resizingRef.current = {
        index,
        startX: event.clientX,
        startWidth: columnWidths[index],
      };

      const handleMouseMove = (moveEvent: MouseEvent) => {
        if (!resizingRef.current) return;
        const { index: activeIndex, startX, startWidth } = resizingRef.current;
        const delta = moveEvent.clientX - startX;
        const nextWidth = clampColumnWidth(startWidth + delta);
        onColumnWidthChange(activeIndex, nextWidth);
      };

      const handleMouseUp = () => {
        resizingRef.current = null;
        document.removeEventListener('mousemove', handleMouseMove);
        document.removeEventListener('mouseup', handleMouseUp);
      };

      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
    },
    [columnWidths, onColumnWidthChange]
  );

  const handleResizeKeyDown = useCallback(
    (event: React.KeyboardEvent, index: number) => {
      let nextWidth: number | null = null;
      const currentWidth = columnWidths[index];

      if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
        nextWidth = currentWidth - 10;
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
        nextWidth = currentWidth + 10;
      } else if (event.key === 'Home') {
        nextWidth = COLUMN_MIN_WIDTH;
      } else if (event.key === 'End') {
        nextWidth = COLUMN_MAX_WIDTH;
      }

      if (nextWidth === null) return;

      event.preventDefault();
      event.stopPropagation();
      onColumnWidthChange(index, clampColumnWidth(nextWidth));
    },
    [columnWidths, onColumnWidthChange]
  );

  return (
    <div
      className={`sticky top-0 z-[var(--z-sticky)] grid items-center gap-x-1 border-b border-[var(--line-soft)] bg-[color-mix(in_srgb,var(--surface-1)_95%,transparent)] px-3 py-2 text-xs font-medium uppercase tracking-wide text-[var(--text-secondary)] backdrop-blur ${className}`.trim()}
      style={{
        gridTemplateColumns: buildSiteGridTemplate(columnWidths),
      }}
    >
      {columns.map((column, index) => {
        const isActive = column.field !== undefined && sortField === column.field;
        const clickable = column.field !== undefined && onToggleSort !== undefined;
        const isHistoryColumn = column.historySelector === true;

        return (
          <div key={column.label} className="relative flex items-center">
            {clickable ? (
              <button
                type="button"
                onClick={() => onToggleSort?.(column.field!)}
                className={`flex w-full items-center gap-1 transition-colors hover:text-[var(--text-primary)] ${
                  column.centered ? 'justify-center' : ''
                } ${isActive ? 'text-[var(--accent)]' : ''}`.trim()}
                title={`按${column.label}排序`}
              >
                <span>{column.label}</span>
                {isActive ? <SortIndicator order={sortOrder} /> : null}
              </button>
            ) : isHistoryColumn ? (
              <HistoryHeaderControls />
            ) : (
              <span className={column.centered ? 'w-full text-center' : ''}>{column.label}</span>
            )}

            <div
              role="separator"
              aria-label={`调整${column.label}列宽`}
              aria-orientation="vertical"
              aria-valuemin={COLUMN_MIN_WIDTH}
              aria-valuemax={COLUMN_MAX_WIDTH}
              aria-valuenow={columnWidths[index]}
              title={`调整${column.label}列宽`}
              tabIndex={0}
              className="absolute bottom-0 right-0 top-0 w-1 cursor-col-resize transition-colors hover:bg-[var(--line-strong)] focus-visible:bg-[var(--accent)] focus-visible:outline-none"
              onMouseDown={moveEvent => handleMouseDown(moveEvent, index)}
              onKeyDown={keyEvent => handleResizeKeyDown(keyEvent, index)}
            />
          </div>
        );
      })}

      <div className="flex items-center justify-end gap-0.5">{actions}</div>
    </div>
  );
}
