import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Eraser } from 'lucide-react';
import Logger from '../utils/logger';
import {
  type RouteInstance,
  type RouteModelRegistryConfig,
  type RouteModelSourceRef,
  type RouteRequestLogItem,
} from '../../shared/types/route-proxy';
import { CLAUDE_DESKTOP_CONFIG_PROFILE_ID } from '../../shared/types/config-file-profile';
import type { ModelPriceInfo, ModelPricingData, UserGroupInfo } from '../../shared/types/site';
import { AppButton } from '../components/AppButton/AppButton';
import { AgentLogo, resolveAgentLogoId } from '../components/AgentLogo';
import { DataTableEmpty } from '../components/DataTable/primitives';
import { LoadingState } from '../components/LoadingState';
import { ErrorState } from '../components/ErrorState';
import { useConfigStore } from '../store/configStore';
import { useRouteStore } from '../store/routeStore';
import { resolveModelPricing } from '../utils/modelPricing';
import {
  buildRouteSessionOrdinals,
  formatRouteSessionLabel,
  type RouteSessionOrdinalMap,
} from '../utils/routeSessionOrdinal';
type RouteAgentFilter = 'all' | string;

const ROUTE_OUTCOME_STYLES: Record<
  RouteRequestLogItem['outcome'],
  {
    badge: string;
    dot: string;
    diagnostic: string;
    label: string;
  }
> = {
  success: {
    badge:
      'border-[color-mix(in_srgb,var(--success)_20%,transparent)] bg-[var(--success-soft)] text-[var(--success)]',
    dot: 'bg-[var(--success)]',
    diagnostic: 'text-[var(--success)]',
    label: '成功',
  },
  failure: {
    badge:
      'border-[color-mix(in_srgb,var(--danger)_20%,transparent)] bg-[var(--danger-soft)] text-[var(--danger)]',
    dot: 'bg-[var(--danger)]',
    diagnostic: 'text-[var(--danger)]',
    label: '失败',
  },
  neutral: {
    badge:
      'border-[color-mix(in_srgb,var(--warning)_20%,transparent)] bg-[var(--warning-soft)] text-[var(--warning)]',
    dot: 'bg-[var(--warning)]',
    diagnostic: 'text-[var(--warning)]',
    label: '中性',
  },
};

const UNKNOWN_AGENT_ID = '__unknown_agent__';
const UNKNOWN_TEXT = '未知';
const EMPTY_VALUE_TEXT = '0';
const DEFAULT_API_KEY_NAME = '默认';
const CUSTOM_CLI_LABEL_PREFIX = /^自定义\s*CLI\s*\/\s*/;
const TOKEN_PRICE_UNIT = 1_000_000;
const CACHE_CREATION_INPUT_PRICE_RATIO = 1.25;
const CACHE_READ_INPUT_PRICE_RATIO = 0.1;
const ROUTE_LOG_VIEW_LIMIT = 200;
const ROUTE_LOG_SITE_NAME_MAX_CJK_LENGTH = 5;
const ROUTE_LOG_TABLE_STYLE = { minWidth: 'calc(67rem + 2ch)' };
const ROUTE_LOG_GRID_STYLE = {
  gridTemplateColumns:
    'minmax(6.5rem, 6.5fr) minmax(10rem, 10fr) minmax(6.5rem, 6.5fr) minmax(4rem, 4fr) minmax(calc(12.5rem + 2ch), 14.5fr) minmax(10rem, 10fr) minmax(4rem, 4fr) minmax(5.25rem, 5.25fr) minmax(2.75rem, 2.75fr) minmax(4rem, 4fr)',
};
const ROUTE_LOG_GRID_GAP = 'gap-x-1';
const ROUTE_LOG_TOKEN_GRID_STYLE = {
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
};
const ROUTE_LOG_HEADER_LABELS = [
  'Agent',
  '端点',
  '原始模型',
  '思考强度',
  '路由目标',
  'Token（输入/输出 · 写/缓存读）',
  '预计金额',
  '用时/首字',
  '状态',
  '时间',
];

interface RouteLogRegistryContext {
  registry: RouteModelRegistryConfig | null;
  sourceByKey: Map<string, RouteModelSourceRef>;
  ordinalsByInstanceId: RouteSessionOrdinalMap;
}

interface RouteLogCostInfo {
  totalTokens: string;
  promptTokens: string;
  completionTokens: string;
  cacheCreationTokens: string;
  cacheReadTokens: string;
  estimatedCost: string;
}

interface RouteLogRowViewModel {
  item: RouteRequestLogItem;
  agent: ReturnType<typeof getRouteLogAgent>;
  agentDisplayLabel: string;
  outcomeStyle: (typeof ROUTE_OUTCOME_STYLES)[RouteRequestLogItem['outcome']];
  failureInfo: string | null;
  requestedModelName: string;
  reasoningEffort: string;
  sitePathDisplay: string;
  compactTokenParts: Array<{ label: string; value: string }>;
  tokenUsageLabel: string | null;
  compactLatencyText: string;
  statusText: string;
  modelPathTitle: string;
  costInfo: RouteLogCostInfo;
}

const timestampFormatter = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const tokenFormatter = new Intl.NumberFormat('zh-CN');
const costFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });

function formatTimestamp(value: number): string {
  return timestampFormatter.format(value);
}

function formatDisplayName(name?: string): string {
  return name?.trim() || UNKNOWN_TEXT;
}

function formatOptionalDisplayName(name?: string | null): string {
  return name?.trim() || EMPTY_VALUE_TEXT;
}

function formatTokenCount(value?: number | null): string {
  if (value === undefined || value === null || !Number.isFinite(value)) {
    return '—';
  }

  return tokenFormatter.format(value);
}

function formatEstimatedCost(value: number): string {
  if (!Number.isFinite(value)) {
    return '—';
  }

  if (value === 0) {
    return '0';
  }

  if (Math.abs(value) < 0.001) {
    return value
      .toExponential(3)
      .replace(/(\.\d*?[1-9])0+e/u, '$1e')
      .replace(/\.0+e/u, 'e');
  }

  return costFormatter.format(value);
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }

  return value;
}

function normalizeCustomCliConfigName(name?: string | null): string {
  const normalized = name?.trim();
  if (!normalized) {
    return UNKNOWN_TEXT;
  }

  return normalized.replace(CUSTOM_CLI_LABEL_PREFIX, '').trim() || normalized;
}

function isCustomCliLog(item: RouteRequestLogItem, source?: RouteModelSourceRef): boolean {
  return (
    source?.sourceType === 'customCli' ||
    item.siteName?.trim().startsWith('自定义 CLI /') ||
    item.accountName?.trim() === '自定义 CLI' ||
    item.siteId?.startsWith('custom-cli-site-') === true
  );
}

function buildRouteLogRegistryContext(
  registry: RouteModelRegistryConfig | null,
  routeInstances: RouteInstance[]
): RouteLogRegistryContext {
  return {
    registry,
    sourceByKey: new Map((registry?.sources || []).map(source => [source.sourceKey, source])),
    ordinalsByInstanceId: buildRouteSessionOrdinals(routeInstances),
  };
}

function findRouteLogSource(
  item: RouteRequestLogItem,
  context: RouteLogRegistryContext
): RouteModelSourceRef | undefined {
  if (!item.siteId) {
    return undefined;
  }

  const sources = context.registry?.sources || [];
  const candidateModels = new Set(
    [item.resolvedModel, item.requestedModel, item.canonicalModel]
      .map(model => model?.trim())
      .filter((model): model is string => !!model)
  );

  return sources.find(source => {
    if (source.siteId !== item.siteId) {
      return false;
    }
    if (item.accountId && source.accountId && source.accountId !== item.accountId) {
      return false;
    }
    if (
      item.apiKeyId &&
      source.availableApiKeys?.length &&
      !source.availableApiKeys.some(apiKey => apiKey.apiKeyId === item.apiKeyId)
    ) {
      return false;
    }
    if (candidateModels.size > 0 && !candidateModels.has(source.originalModel)) {
      return false;
    }
    return true;
  });
}

function formatRouteLogSitePath(params: {
  customCli: boolean;
  siteOrConfigName: string;
  accountDisplayName: string;
  userGroupDisplayName: string;
  apiKeyDisplayName: string;
}): string {
  if (params.customCli) {
    // 多 Key 直连需指明命中的 Key；legacy 单 Key 仍是「默认」，保持紧凑展示
    return params.apiKeyDisplayName === DEFAULT_API_KEY_NAME
      ? `直连配置 / ${params.siteOrConfigName}`
      : `直连配置 / ${params.siteOrConfigName} / ${params.apiKeyDisplayName}`;
  }
  return `${params.siteOrConfigName} / ${params.accountDisplayName} / ${params.userGroupDisplayName} / ${params.apiKeyDisplayName}`;
}

function getRouteLogCharDisplayWidth(char: string): number {
  return /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uffef]/.test(char) ? 2 : 1;
}

function truncateRouteLogSiteName(siteName: string): string {
  const maxWidth = ROUTE_LOG_SITE_NAME_MAX_CJK_LENGTH * 2;
  if (
    Array.from(siteName).reduce((total, char) => total + getRouteLogCharDisplayWidth(char), 0) <=
    maxWidth
  ) {
    return siteName;
  }

  const ellipsisWidth = getRouteLogCharDisplayWidth('…');
  let width = 0;
  let result = '';
  for (const char of siteName) {
    const charWidth = getRouteLogCharDisplayWidth(char);
    if (width + charWidth + ellipsisWidth > maxWidth) {
      break;
    }
    width += charWidth;
    result += char;
  }

  return `${result}…`;
}

function formatRouteLogCompactTokenParts(
  costInfo: RouteLogCostInfo
): Array<{ label: string; value: string }> {
  return [
    { label: 'IN', value: costInfo.promptTokens },
    { label: 'OUT', value: costInfo.completionTokens },
    { label: 'C.W', value: costInfo.cacheCreationTokens },
    { label: 'C.R', value: costInfo.cacheReadTokens },
  ];
}

function getModelPriceInfo(
  modelPricing: ModelPricingData | undefined,
  modelNames: Array<string | null | undefined>
): ModelPriceInfo | undefined {
  const pricingData = modelPricing?.data;
  if (!pricingData) {
    return undefined;
  }

  for (const modelName of modelNames) {
    const normalized = modelName?.trim();
    if (normalized && pricingData[normalized]) {
      return pricingData[normalized];
    }
  }

  return undefined;
}

function calculateRouteLogEstimatedCost(params: {
  promptTokens: number;
  completionTokens: number;
  cacheCreationTokens: number | null;
  cacheReadTokens: number | null;
  cachedTokens: number | null;
  inputPrice: number;
  outputPrice: number;
  groupMultiplier: number;
}): number {
  const cachedReadTokens = params.cacheReadTokens ?? 0;
  const cacheCreationTokens = params.cacheCreationTokens ?? 0;
  const promptTokensBilledAsInput =
    params.cachedTokens !== null
      ? Math.max(params.promptTokens - cachedReadTokens, 0)
      : params.promptTokens;
  const cacheCost =
    cacheCreationTokens * params.inputPrice * CACHE_CREATION_INPUT_PRICE_RATIO +
    cachedReadTokens * params.inputPrice * CACHE_READ_INPUT_PRICE_RATIO;

  return (
    ((promptTokensBilledAsInput * params.inputPrice +
      params.completionTokens * params.outputPrice +
      cacheCost) /
      TOKEN_PRICE_UNIT) *
    params.groupMultiplier
  );
}

function createBaseRouteLogCostInfo(params: {
  totalTokens: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheCreationTokens: number | null;
  cacheReadTokens: number | null;
}): RouteLogCostInfo {
  return {
    totalTokens: formatTokenCount(params.totalTokens),
    promptTokens: formatTokenCount(params.promptTokens),
    completionTokens: formatTokenCount(params.completionTokens),
    cacheCreationTokens: formatTokenCount(params.cacheCreationTokens),
    cacheReadTokens: formatTokenCount(params.cacheReadTokens),
    estimatedCost: '—',
  };
}

function resolveRouteLogCostInfo(
  item: RouteRequestLogItem,
  config: ReturnType<typeof useConfigStore.getState>['config'],
  customCli: boolean
): RouteLogCostInfo {
  const promptTokens = toFiniteNumber(item.promptTokens);
  const completionTokens = toFiniteNumber(item.completionTokens);
  const cacheCreationTokens = toFiniteNumber(item.cacheCreationTokens);
  const cachedTokens = toFiniteNumber(item.cachedTokens);
  const cacheReadTokens = toFiniteNumber(item.cacheReadTokens) ?? cachedTokens;
  const totalTokens = toFiniteNumber(item.totalTokens);
  const baseCostInfo = createBaseRouteLogCostInfo({
    totalTokens,
    promptTokens,
    completionTokens,
    cacheCreationTokens,
    cacheReadTokens,
  });

  if (item.tokenUsageSource === 'local-estimate') {
    const estimatedInputTokens = toFiniteNumber(item.estimatedInputTokens);
    return {
      ...baseCostInfo,
      promptTokens:
        estimatedInputTokens === null ? '—' : `≈${formatTokenCount(estimatedInputTokens)}`,
    };
  }

  if (item.requestKind === 'token-count') {
    return baseCostInfo;
  }

  if (customCli) {
    return {
      ...baseCostInfo,
      estimatedCost:
        item.estimatedCostUsd !== undefined ? formatEstimatedCost(item.estimatedCostUsd) : '—',
    };
  }

  const account = config?.accounts?.find(itemAccount => itemAccount.id === item.accountId);
  const cache = account?.cached_data;
  const pricingData = getModelPriceInfo(cache?.model_pricing, [
    item.resolvedModel,
    item.requestedModel,
    item.canonicalModel,
  ]);
  const pricing = resolveModelPricing(pricingData);
  const userGroups: Record<string, UserGroupInfo> | undefined = cache?.user_groups;
  const groupMultiplier = item.userGroupKey ? (userGroups?.[item.userGroupKey]?.ratio ?? 1) : 1;

  if (pricing.mode === 'perCall') {
    if (item.outcome !== 'success' || pricing.callPrice === null) {
      return baseCostInfo;
    }

    return {
      ...baseCostInfo,
      estimatedCost: formatEstimatedCost(pricing.callPrice * groupMultiplier),
    };
  }

  if (promptTokens === null || completionTokens === null) {
    return baseCostInfo;
  }

  if (pricing.inputPrice === null || pricing.outputPrice === null) {
    return baseCostInfo;
  }

  const estimatedCost = calculateRouteLogEstimatedCost({
    promptTokens,
    completionTokens,
    cacheCreationTokens,
    cacheReadTokens,
    cachedTokens,
    inputPrice: pricing.inputPrice,
    outputPrice: pricing.outputPrice,
    groupMultiplier,
  });

  return {
    ...baseCostInfo,
    estimatedCost: formatEstimatedCost(estimatedCost),
  };
}

function resolveTokenUsageLabel(item: RouteRequestLogItem): string | null {
  if (item.tokenUsageSource === 'local-estimate') {
    return '本地估算 · 不计入推理用量';
  }

  if (item.requestKind === 'token-count') {
    return 'Token 计数 · 不计入推理用量';
  }

  return null;
}

function formatDuration(value: number): string {
  if (value >= 1000) {
    return `${(value / 1000).toFixed(2)}s`;
  }

  return `${Math.round(value)}ms`;
}

function formatCompactLatency(total?: number, firstByte?: number): string {
  const parts: string[] = [];
  if (total !== undefined) {
    parts.push(formatDuration(total));
  }
  if (firstByte !== undefined) {
    parts.push(formatDuration(firstByte));
  }
  return parts.length > 0 ? parts.join('/') : UNKNOWN_TEXT;
}

function formatRouteLogStatusCode(statusCode?: number): string {
  return statusCode === undefined ? UNKNOWN_TEXT : String(statusCode);
}

function resolveRouteFailureInfo(item: RouteRequestLogItem): string | null {
  if (item.outcome === 'success') {
    return null;
  }

  const error = item.error?.trim();
  if (error) {
    if (item.outcome === 'neutral') {
      return error;
    }

    if (item.statusCode !== undefined && isDuplicateRouteFailureCode(error, item.statusCode)) {
      return null;
    }

    return error;
  }

  if (item.statusCode !== undefined) {
    return null;
  }

  return '未知失败';
}

function isDuplicateRouteFailureCode(error: string, statusCode: number): boolean {
  const normalized = error.trim().toLowerCase();
  if (!normalized) {
    return true;
  }

  if (normalized === 'upstream_failed') {
    return true;
  }

  const compact = normalized.replace(/\s+/g, '');
  const statusText = String(statusCode);
  return (
    compact === statusText ||
    compact === `http${statusText}` ||
    normalized === 'bad_response_status_code' ||
    normalized === `bad response status code ${statusText}`
  );
}

function getRouteLogAgent(item: RouteRequestLogItem) {
  if (item.profileId === CLAUDE_DESKTOP_CONFIG_PROFILE_ID) {
    return { id: 'claudeDesktop', name: 'Claude Desktop' };
  }
  const id = item.agentId?.trim();
  const name = item.agentName?.trim();
  if (resolveAgentLogoId(id, name) === 'deepseekHarness') {
    return { id: 'deepseekHarness', name: 'DSH' };
  }
  return { id, name };
}

function buildRouteLogRowViewModel(params: {
  item: RouteRequestLogItem;
  agent: ReturnType<typeof getRouteLogAgent>;
  context: RouteLogRegistryContext;
  config: ReturnType<typeof useConfigStore.getState>['config'];
}): RouteLogRowViewModel {
  const { item, agent, context, config } = params;
  const routeSource = findRouteLogSource(item, context);
  const agentDisplayLabel = formatRouteSessionLabel(
    agent.name || '未知 Agent',
    context.ordinalsByInstanceId[item.routeInstanceId ?? '']
  );
  const customCli = isCustomCliLog(item, routeSource);
  const siteOrConfigName = customCli
    ? normalizeCustomCliConfigName(item.siteName || routeSource?.siteName)
    : formatDisplayName(item.siteName || routeSource?.siteName);
  const costInfo = resolveRouteLogCostInfo(item, config, customCli);
  const requestedModelName = formatOptionalDisplayName(item.resolvedModel || item.canonicalModel);
  const canonicalModelName = formatOptionalDisplayName(item.canonicalModel);
  const accountDisplayName = customCli
    ? EMPTY_VALUE_TEXT
    : formatOptionalDisplayName(item.accountName || routeSource?.accountName);
  const userGroupDisplayName = customCli
    ? EMPTY_VALUE_TEXT
    : formatOptionalDisplayName(item.userGroupKey);
  const apiKeyDisplayName = customCli
    ? item.apiKeyName?.trim() || DEFAULT_API_KEY_NAME
    : formatOptionalDisplayName(item.apiKeyName);
  const sitePathDisplay = formatRouteLogSitePath({
    customCli,
    siteOrConfigName: customCli ? siteOrConfigName : truncateRouteLogSiteName(siteOrConfigName),
    accountDisplayName,
    userGroupDisplayName,
    apiKeyDisplayName,
  });

  return {
    item,
    agent,
    agentDisplayLabel,
    outcomeStyle: ROUTE_OUTCOME_STYLES[item.outcome],
    failureInfo: resolveRouteFailureInfo(item),
    requestedModelName,
    reasoningEffort: item.reasoningEffort?.trim() || '—',
    sitePathDisplay,
    compactTokenParts: formatRouteLogCompactTokenParts(costInfo),
    tokenUsageLabel: resolveTokenUsageLabel(item),
    compactLatencyText: formatCompactLatency(item.latencyMs, item.firstByteLatencyMs),
    statusText: formatRouteLogStatusCode(item.statusCode),
    modelPathTitle: `${requestedModelName} → ${canonicalModelName}`,
    costInfo,
  };
}

function EventCount({ label, value }: { label: string; value: number }) {
  return (
    <span className="inline-flex items-baseline gap-1 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
      <span>{label}</span>
      <span className="font-semibold tabular-nums text-[var(--text-primary)]">{value}</span>
    </span>
  );
}

function getRouteLogsUnavailableMessage(): string {
  const routeApi = window.electronAPI.route;
  if (routeApi?.getAnalyticsSummary || routeApi?.getConfig || routeApi?.listRules) {
    return '当前窗口使用的是旧版 preload/main。请完全重启应用后，再重新发起一次路由请求。注意：路由日志只保留当前运行会话，重启前的请求不会显示。';
  }

  return '当前环境未暴露路由日志接口。';
}

interface LoadRouteLogsOptions {
  background?: boolean;
  includeConfig?: boolean;
}

function prependRouteLogItem(
  currentLogs: RouteRequestLogItem[],
  nextLog: RouteRequestLogItem
): RouteRequestLogItem[] {
  return [nextLog, ...currentLogs.filter(item => item.id !== nextLog.id)].slice(
    0,
    ROUTE_LOG_VIEW_LIMIT
  );
}

export function LogsPage({
  setPageHeaderActions,
}: {
  setPageHeaderActions?: (actions: ReactNode | null) => void;
}) {
  const appConfig = useConfigStore(state => state.config);
  const liveRouteConfig = useRouteStore(state => state.config);
  const [routeAgentFilter, setRouteAgentFilter] = useState<RouteAgentFilter>('all');
  const [routeLogs, setRouteLogs] = useState<RouteRequestLogItem[]>([]);
  const [routeLogsLoading, setRouteLogsLoading] = useState(false);
  const [routeLogsError, setRouteLogsError] = useState<string | null>(null);
  const [routeModelRegistry, setRouteModelRegistry] = useState<RouteModelRegistryConfig | null>(
    null
  );
  const [routeInstances, setRouteInstances] = useState<RouteInstance[]>([]);
  const knownInstanceIds = useRef(new Set<string>());
  const instanceLoad = useRef<Promise<void> | null>(null);
  const instanceRefreshNeeded = useRef(false);
  const instanceRevision = useRef(0);
  const mounted = useRef(true);
  const logsRevision = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      instanceRefreshNeeded.current = false;
    };
  }, []);

  useEffect(() => {
    if (!liveRouteConfig) {
      return;
    }

    setRouteModelRegistry(liveRouteConfig.modelRegistry ?? null);
  }, [liveRouteConfig]);

  const loadRouteLogs = useCallback(async (options?: LoadRouteLogsOptions) => {
    const logRevision = ++logsRevision.current;
    const revision = ++instanceRevision.current;
    const background = options?.background ?? false;
    const includeConfig = options?.includeConfig ?? true;
    const routeApi = window.electronAPI.route;
    if (!routeApi?.getRequestLogs) {
      if (!background) {
        setRouteLogs([]);
      }
      setRouteLogsError(getRouteLogsUnavailableMessage());
      return;
    }

    if (!background) {
      setRouteLogsLoading(true);
      setRouteLogsError(null);
    }
    try {
      const [result, routeConfigResult, routeInstancesResult] = await Promise.all([
        routeApi.getRequestLogs({ limit: ROUTE_LOG_VIEW_LIMIT }),
        includeConfig && routeApi.getConfig ? routeApi.getConfig() : Promise.resolve(null),
        routeApi.listRouteInstances?.() ?? Promise.resolve(undefined),
      ]);
      if (!mounted.current || logRevision !== logsRevision.current) return;
      if (!result?.success) {
        if (!background) {
          setRouteLogs([]);
        }
        setRouteLogsError(result?.error || '加载路由日志失败。');
        return;
      }
      setRouteLogs(result.data || []);
      setRouteLogsError(null);
      if (routeInstancesResult?.success && revision === instanceRevision.current) {
        knownInstanceIds.current = new Set(
          (routeInstancesResult.data || []).map(instance => instance.id)
        );
        setRouteInstances(routeInstancesResult.data || []);
      }
      if (includeConfig) {
        if (routeConfigResult?.success) {
          const routeConfig = routeConfigResult.data as
            | { modelRegistry?: RouteModelRegistryConfig }
            | undefined;
          setRouteModelRegistry(routeConfig?.modelRegistry ?? null);
        } else {
          setRouteModelRegistry(null);
        }
      }
    } catch (error: unknown) {
      if (!background) {
        setRouteLogs([]);
      }
      setRouteLogsError(error instanceof Error ? error.message : '加载路由日志失败。');
    } finally {
      if (!background) {
        setRouteLogsLoading(false);
      }
    }
  }, []);

  const clearRouteLogs = useCallback(async () => {
    logsRevision.current++;
    instanceRevision.current++;
    instanceRefreshNeeded.current = false;
    const routeApi = window.electronAPI.route;
    if (!routeApi?.clearRequestLogs) {
      setRouteLogsError(getRouteLogsUnavailableMessage());
      return;
    }

    try {
      const result = await routeApi.clearRequestLogs();
      if (!result?.success) {
        setRouteLogsError(result?.error || '清空路由日志失败。');
        return;
      }
      setRouteLogs([]);
      setRouteLogsError(null);
    } catch (error: unknown) {
      setRouteLogsError(error instanceof Error ? error.message : '清空路由日志失败。');
    }
  }, []);

  /** 新实例的日志到达时刷新序号映射；本地内存读，开销可忽略 */
  const loadRouteInstances = useCallback(async () => {
    if (!mounted.current) return;
    if (instanceLoad.current) {
      instanceRefreshNeeded.current = true;
      return instanceLoad.current;
    }
    const revision = ++instanceRevision.current;
    const request = Promise.resolve()
      .then(async () => {
        const result = await window.electronAPI.route?.listRouteInstances?.();
        if (mounted.current && result?.success && revision === instanceRevision.current) {
          knownInstanceIds.current = new Set((result.data || []).map(instance => instance.id));
          setRouteInstances(result.data || []);
        }
      })
      .catch(error => Logger.error('加载路由会话失败:', error));
    instanceLoad.current = request;
    try {
      await request;
    } finally {
      if (instanceLoad.current === request) instanceLoad.current = null;
      if (mounted.current && instanceRefreshNeeded.current) {
        instanceRefreshNeeded.current = false;
        void loadRouteInstances();
      }
    }
  }, []);

  useEffect(() => {
    void loadRouteLogs({ background: true });
    return window.electronAPI.appData?.onChanged?.(payload => {
      if (!payload.restored) return;
      knownInstanceIds.current.clear();
      instanceRevision.current++;
      instanceRefreshNeeded.current = false;
      setRouteInstances([]);
      setRouteLogs([]);
      void loadRouteLogs({ background: true });
    });
  }, [loadRouteLogs]);

  useEffect(() => {
    const unsubscribe = window.electronAPI.route?.onRequestLogAppended?.(item => {
      setRouteLogs(currentLogs => prependRouteLogItem(currentLogs, item));
      setRouteLogsError(null);
      if (item.routeInstanceId && !knownInstanceIds.current.has(item.routeInstanceId)) {
        void loadRouteInstances();
      }
    });

    return () => {
      unsubscribe?.();
    };
  }, [loadRouteInstances]);

  const routeLogContext = useMemo(
    () => buildRouteLogRegistryContext(routeModelRegistry, routeInstances),
    [routeModelRegistry, routeInstances]
  );
  const routeAgentFilterOptions = useMemo(() => {
    const agents = new Map<string, string>();
    for (const item of routeLogs) {
      const agent = getRouteLogAgent(item);
      const id = agent.id || UNKNOWN_AGENT_ID;
      const name = agent.name || (id === UNKNOWN_AGENT_ID ? '未知 Agent' : id);
      if (!agents.has(id)) agents.set(id, name);
    }
    return [{ id: 'all', label: '全部' }, ...Array.from(agents, ([id, label]) => ({ id, label }))];
  }, [routeLogs]);
  const routeLogRows = useMemo(() => {
    const rows: RouteLogRowViewModel[] = [];
    let successCount = 0;
    let failureCount = 0;

    for (const item of routeLogs) {
      const agent = getRouteLogAgent(item);
      const agentId = agent.id || UNKNOWN_AGENT_ID;
      if (routeAgentFilter !== 'all' && agentId !== routeAgentFilter) {
        continue;
      }

      if (item.outcome === 'success') {
        successCount += 1;
      } else if (item.outcome === 'failure') {
        failureCount += 1;
      }

      rows.push(
        buildRouteLogRowViewModel({
          item,
          agent,
          context: routeLogContext,
          config: appConfig,
        })
      );
    }

    return { rows, successCount, failureCount };
  }, [appConfig, routeAgentFilter, routeLogContext, routeLogs]);
  const filteredRouteLogs = routeLogRows.rows;
  const routeSuccessCount = routeLogRows.successCount;
  const routeFailureCount = routeLogRows.failureCount;

  // 工具栏（统计 + 筛选 + 清空）：有 setPageHeaderActions 时注入全局页头，否则内联渲染（测试/独立场景）
  const headerActions = useMemo(
    () => (
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-1.5">
          <EventCount label="总尝试" value={filteredRouteLogs.length} />
          <EventCount label="成功" value={routeSuccessCount} />
          <EventCount label="失败" value={routeFailureCount} />
        </div>
        <div className="flex items-center gap-1.5">
          {routeAgentFilterOptions.map(option => {
            const selected = routeAgentFilter === option.id;

            return (
              <AppButton
                key={option.id}
                variant={selected ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={selected}
                onClick={() => setRouteAgentFilter(option.id)}
              >
                {option.label}
              </AppButton>
            );
          })}
          <AppButton
            variant="secondary"
            size="sm"
            disabled={routeLogs.length === 0}
            aria-label="清空路由日志"
            title="清空路由日志"
            onClick={() => void clearRouteLogs()}
          >
            <Eraser className="h-4 w-4" />
          </AppButton>
        </div>
      </div>
    ),
    [
      filteredRouteLogs.length,
      routeSuccessCount,
      routeFailureCount,
      routeAgentFilter,
      routeAgentFilterOptions,
      routeLogs.length,
      clearRouteLogs,
    ]
  );

  useEffect(() => {
    if (!setPageHeaderActions) return;
    setPageHeaderActions(headerActions);
    return () => setPageHeaderActions(null);
  }, [headerActions, setPageHeaderActions]);

  const content = (
    <>
      {!setPageHeaderActions && (
        <header
          data-testid="logs-page-header"
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-[var(--line-soft)] px-4 py-2"
        >
          {headerActions}
        </header>
      )}

      {routeLogsLoading ? (
        <LoadingState message="正在加载路由日志..." />
      ) : filteredRouteLogs.length > 0 ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="w-full" style={ROUTE_LOG_TABLE_STYLE}>
            <div
              data-testid="route-request-log-header"
              className={`sticky top-0 z-[var(--z-sticky)] grid ${ROUTE_LOG_GRID_GAP} items-center border-b border-[var(--line-muted)] bg-[var(--surface-1)] px-4 py-2 text-[11px] font-semibold text-[var(--text-tertiary)]`}
              style={ROUTE_LOG_GRID_STYLE}
            >
              {ROUTE_LOG_HEADER_LABELS.map(label => (
                <span key={label} className="min-w-0 truncate">
                  {label}
                </span>
              ))}
            </div>
            {filteredRouteLogs.map((row, index) => {
              const { item } = row;
              return (
                <article
                  key={item.id}
                  data-testid="route-request-log-row"
                  data-route-request-id={item.requestId}
                  className={`px-4 py-2 [contain-intrinsic-size:80px] [content-visibility:auto] ${
                    index === 0 ? '' : 'border-t border-[var(--line-muted)]'
                  }`}
                >
                  <div
                    data-testid="route-request-table-line"
                    className={`grid ${ROUTE_LOG_GRID_GAP} items-center text-xs`}
                    style={ROUTE_LOG_GRID_STYLE}
                  >
                    <span
                      data-testid="route-request-agent"
                      className="flex min-w-0 items-center gap-1.5 text-[var(--text-primary)]"
                      title={[
                        row.agentDisplayLabel,
                        item.routingMode === 'client'
                          ? '客户端级路由'
                          : item.routingMode === 'session'
                            ? '会话级路由'
                            : '',
                        item.modelSelectionSource
                          ? `模型来源：${{ client: '客户端设置', session: '会话设置', request: '请求', 'target-lock': '目标锁定', 'global-model': '全局固定模型' }[item.modelSelectionSource]}`
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    >
                      <AgentLogo
                        agentId={row.agent.id}
                        agentName={row.agent.name}
                        title={row.agent.id === 'deepseekHarness' ? 'DSH' : undefined}
                      />
                      <span className="min-w-0 truncate">{row.agentDisplayLabel}</span>
                    </span>
                    <span
                      data-testid="route-request-endpoints"
                      className="min-w-0 truncate leading-4 text-[var(--text-tertiary)]"
                      title={`入站：${item.sourceEndpoint || '—'}\n出站：${item.targetEndpoint || '—'}`}
                    >
                      <span className="block truncate">入站：{item.sourceEndpoint || '—'}</span>
                      <span className="block truncate">出站：{item.targetEndpoint || '—'}</span>
                    </span>
                    <span
                      data-testid="route-request-model-path"
                      className="min-w-0 truncate text-[var(--text-primary)]"
                      title={row.modelPathTitle}
                    >
                      {row.requestedModelName}
                    </span>
                    <span
                      data-testid="route-request-reasoning-effort"
                      className="min-w-0 truncate text-[var(--text-primary)]"
                      title={row.reasoningEffort}
                    >
                      {row.reasoningEffort}
                    </span>
                    <span
                      data-testid="route-request-site-path"
                      className="min-w-0 truncate text-[var(--text-primary)]"
                    >
                      {row.sitePathDisplay}
                    </span>
                    <span
                      data-testid="route-request-token-summary"
                      className="grid min-w-0 items-center gap-x-1 overflow-hidden whitespace-nowrap tabular-nums text-[var(--text-primary)]"
                      style={ROUTE_LOG_TOKEN_GRID_STYLE}
                      title={row.tokenUsageLabel || undefined}
                    >
                      {row.compactTokenParts.map(part => (
                        <span key={part.label} className="inline-flex min-w-0 items-baseline">
                          <span className="shrink-0 font-mono text-[9.5px] font-semibold italic uppercase text-[var(--text-tertiary)]">
                            {part.label}
                          </span>
                          <span aria-hidden="true" className="shrink-0 whitespace-pre">
                            {' '}
                          </span>
                          <span className="min-w-0 truncate">{part.value}</span>
                        </span>
                      ))}
                    </span>
                    <span
                      data-testid="route-request-cost"
                      className="inline-flex min-w-0 items-center gap-1 whitespace-nowrap"
                    >
                      <span className="min-w-0 truncate tabular-nums text-[var(--text-primary)]">
                        {row.costInfo.estimatedCost}
                      </span>
                    </span>
                    <span className="min-w-0 truncate tabular-nums text-[var(--text-primary)]">
                      {row.compactLatencyText}
                    </span>
                    <span
                      data-testid="route-request-status-code"
                      className={`min-w-0 truncate font-mono tabular-nums ${row.outcomeStyle.dot.replace(
                        'bg-',
                        'text-'
                      )}`}
                    >
                      {row.statusText}
                    </span>
                    <span className="min-w-0 truncate text-[var(--text-tertiary)]">
                      {formatTimestamp(item.createdAt)}
                    </span>
                  </div>
                  {row.failureInfo ? (
                    <div
                      data-testid="route-request-failure-info"
                      className={`mt-1 grid ${ROUTE_LOG_GRID_GAP} text-[11px] ${row.outcomeStyle.diagnostic}`}
                      style={ROUTE_LOG_GRID_STYLE}
                    >
                      <span
                        className={`col-start-2 col-span-9 min-w-0 truncate rounded border px-2 py-1 ${row.outcomeStyle.badge}`}
                      >
                        {row.failureInfo}
                      </span>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center px-5 py-10">
          {routeLogsError ? (
            <ErrorState title="路由日志加载失败" description={routeLogsError} />
          ) : (
            <DataTableEmpty
              title={routeLogs.length > 0 ? '当前 Agent 没有路由日志' : '暂无路由日志'}
            />
          )}
        </div>
      )}
    </>
  );

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden px-6 pb-4 pt-2">
      <div className="flex min-h-0 flex-1 flex-col">
        <div
          data-testid="logs-page-surface"
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {content}
        </div>
      </div>
    </div>
  );
}
