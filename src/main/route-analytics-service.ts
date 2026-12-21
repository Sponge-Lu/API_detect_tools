import { getApplicationStorage } from './storage/application-storage';
/**
 * 路由分析统计服务
 * 输入: 代理请求结果（outcome, latency, tokens）
 * 输出: 小时级聚合桶, 汇总指标, 分布查询
 * 定位: 服务层 - 请求/token/延迟统计分析
 */

import Logger from './utils/logger';
import { unifiedConfigManager } from './unified-config-manager';
import { broadcastRendererEvent, notifyAppDataChanged } from './app-data-events';
import type {
  RouteCliType,
  RouteOutcome,
  RouteAnalyticsBucket,
  RouteAnalyticsConfig,
  RouteAnalyticsDistribution,
  RouteAnalyticsObjectStatsItem,
  RouteAnalyticsObjectStatsQuery,
  RouteAnalyticsOverview,
  RouteAnalyticsSummary,
  RouteAnalyticsWindow,
  RouteAnalyticsWindowQuery,
  RouteModelSourceRef,
  RouteRequestLogItem,
  RouteRequestLogQuery,
} from '../shared/types/route-proxy';
import { buildBucketKey } from '../shared/types/route-proxy';
import { estimateModelCostUsd } from '../shared/utils/modelPricing';
import {
  normalizeCustomCliApiKeys,
  normalizeCustomCliGroupMultiplier,
} from '../shared/types/custom-cli-config';
import {
  parseCustomCliRouteApiKeyId,
  parseCustomCliRouteConfigId,
} from '../shared/utils/customCliRouteId';
import type { ApiKeyInfo } from '../shared/types/site';
import { resolveApiKeyId } from './route-model-registry-service';
import { loadCustomCliConfigStorageSync } from './custom-cli-config-service';

const log = Logger.scope('RouteAnalytics');
const MAX_ROUTE_REQUEST_LOGS = 1000;
/** 失败日志窗口去重：客户端（如 Codex）在收到失败响应后常自动重发，每次重发都写一条失败日志会刷屏。 */
const FAILURE_LOG_DEDUPE_MS = 5_000;
const failureLogDedupeByKey = new Map<string, number>();
const ROUTE_OVERVIEW_DEBOUNCE_MS = 1200;
/** Coalesce dirty bucket upserts; shutdown, backup and restore explicitly flush. */
const ANALYTICS_FLUSH_DELAY_MS = 30_000;
const ROUTE_REQUEST_LOG_APPENDED_EVENT = 'route:request-log-appended';

/** 内存缓冲区，延迟写磁盘 */
const pendingBuckets = new Map<string, RouteAnalyticsBucket>();
const routeRequestLogs: RouteRequestLogItem[] = [];
let flushTimer: NodeJS.Timeout | null = null;
let analyticsFlush: Promise<void> | undefined;
let routeRequestLogSequence = 0;

function buildRouteRequestLogId(at: number): string {
  routeRequestLogSequence += 1;
  return `route-log-${at}-${routeRequestLogSequence}`;
}

function getApiKeyDisplayName(apiKey: Pick<ApiKeyInfo, 'name' | 'token_id' | 'id'>): string {
  const trimmedName = apiKey.name?.trim();
  if (trimmedName) {
    return trimmedName;
  }

  return '未命名 Key';
}

function normalizeCustomCliObjectName(source: RouteModelSourceRef): string {
  const trimmed = source.siteName?.trim();
  if (!trimmed) {
    return source.siteId || '自定义配置';
  }

  return trimmed.replace(/^自定义\s*CLI\s*\/\s*/, '').trim() || trimmed;
}

function resolveRouteRegistryIdentity(params: {
  siteId?: string;
  accountId?: string;
  apiKeyId?: string;
}): {
  siteName?: string;
  accountName?: string;
  userGroupKey?: string;
  apiKeyName?: string;
  sourceType?: RouteModelSourceRef['sourceType'];
} | null {
  if (!params.siteId && !params.accountId && !params.apiKeyId) {
    return null;
  }

  const routingConfig = unifiedConfigManager.getRoutingConfig();
  const sources = routingConfig?.modelRegistry?.sources || [];

  for (const source of sources) {
    if (params.siteId && source.siteId !== params.siteId) {
      continue;
    }

    const matchedApiKey = source.availableApiKeys?.find(apiKey => {
      if (params.accountId && apiKey.accountId !== params.accountId) {
        return false;
      }
      return !params.apiKeyId || apiKey.apiKeyId === params.apiKeyId;
    });

    if (params.apiKeyId && !matchedApiKey) {
      continue;
    }

    if (params.accountId && source.accountId && source.accountId !== params.accountId) {
      continue;
    }

    if (source.sourceType === 'customCli') {
      // 显式配置的多 Key 才有可区分的名称；legacy 单 Key 保持「默认」
      const explicitKeyName = parseCustomCliRouteApiKeyId(params.apiKeyId || '')?.keyId
        ? matchedApiKey?.apiKeyName
        : undefined;
      return {
        siteName: normalizeCustomCliObjectName(source),
        accountName: '默认',
        userGroupKey: matchedApiKey?.group,
        apiKeyName: explicitKeyName || '默认',
        sourceType: source.sourceType,
      };
    }

    return {
      siteName: source.siteName,
      accountName: matchedApiKey?.accountName || source.accountName,
      userGroupKey: matchedApiKey?.group,
      apiKeyName: matchedApiKey?.apiKeyName,
      sourceType: source.sourceType,
    };
  }

  return null;
}

function resolveRouteObjectIdentity(params: {
  siteId?: string;
  accountId?: string;
  apiKeyId?: string;
}): {
  siteName?: string;
  accountName?: string;
  userGroupKey?: string;
  apiKeyName?: string;
  sourceType?: RouteModelSourceRef['sourceType'];
} {
  const unifiedConfig = unifiedConfigManager.exportConfigSync();
  const site = params.siteId
    ? unifiedConfig?.sites.find(item => item.id === params.siteId)
    : undefined;
  const account = params.accountId
    ? unifiedConfig?.accounts.find(item => item.id === params.accountId)
    : undefined;
  const registryIdentity = resolveRouteRegistryIdentity(params);
  const apiKeyInfo =
    params.apiKeyId && account
      ? (account.cached_data?.api_keys || []).find(
          apiKey => resolveApiKeyId(apiKey) === params.apiKeyId
        )
      : undefined;

  return {
    siteName: site?.name || registryIdentity?.siteName,
    accountName: account?.account_name || registryIdentity?.accountName,
    userGroupKey: apiKeyInfo?.group?.trim() || registryIdentity?.userGroupKey || undefined,
    apiKeyName: apiKeyInfo
      ? getApiKeyDisplayName(apiKeyInfo)
      : params.apiKeyId &&
          site?.api_key &&
          resolveApiKeyId({ key: site.api_key }) === params.apiKeyId
        ? '站点默认 Key'
        : registryIdentity?.apiKeyName,
    sourceType: registryIdentity?.sourceType,
  };
}

function buildRouteObjectStatsGroupKey(item: {
  rawId: string;
  sourceType?: RouteModelSourceRef['sourceType'];
  siteName: string;
  accountName: string;
  apiKeyName: string;
}): string {
  if (item.sourceType !== 'customCli') {
    return item.rawId;
  }

  return [item.siteName, item.accountName, item.apiKeyName].join('\u0000');
}

function resolveDirectModelPriceInfo(params: {
  siteId?: string;
  apiKeyId?: string;
  resolvedModel?: string;
  canonicalModel?: string | null;
  requestedModel?: string | null;
}):
  | { priceInfo: import('../shared/types/site').ModelPriceInfo; groupMultiplier: number }
  | undefined {
  if (!params.siteId) {
    return undefined;
  }

  const configId = parseCustomCliRouteConfigId(params.siteId);
  if (!configId) {
    return undefined;
  }

  const directConfig = loadCustomCliConfigStorageSync().configs.find(
    config => config.id === configId
  );
  const pricingData = directConfig?.modelPricing?.data;
  if (!pricingData) {
    return undefined;
  }

  const modelCandidates = [params.resolvedModel, params.canonicalModel, params.requestedModel]
    .map(model => model?.trim())
    .filter((model): model is string => Boolean(model));

  for (const model of modelCandidates) {
    const priceInfo = pricingData[model];
    if (priceInfo) {
      return {
        priceInfo,
        groupMultiplier: normalizeCustomCliGroupMultiplier(
          normalizeCustomCliApiKeys(directConfig?.apiKeys, {
            legacyApiKey: directConfig?.apiKey,
            legacyName: directConfig?.name,
            legacyGroupMultiplier: directConfig?.groupMultiplier,
          }).find(key => key.id === parseCustomCliRouteApiKeyId(params.apiKeyId || '')?.keyId)
            ?.groupMultiplier ?? directConfig?.groupMultiplier
        ),
      };
    }
  }

  return undefined;
}

function resolveRouteEstimatedCostUsd(params: {
  siteId?: string;
  apiKeyId?: string;
  resolvedModel?: string;
  canonicalModel?: string | null;
  requestedModel?: string | null;
  promptTokens?: number;
  completionTokens?: number;
}): number | undefined {
  const directPricing = resolveDirectModelPriceInfo(params);
  if (!directPricing) {
    return undefined;
  }

  const estimatedCost = estimateModelCostUsd(directPricing.priceInfo, {
    promptTokens: params.promptTokens,
    completionTokens: params.completionTokens,
  });

  return estimatedCost !== null ? estimatedCost * directPricing.groupMultiplier : undefined;
}

function appendRouteRequestLog(params: {
  routingMode?: RouteRequestLogItem['routingMode'];
  profileId?: string;
  modelSelectionSource?: RouteRequestLogItem['modelSelectionSource'];
  globalModelRouteId?: string;
  requestId: string;
  requestSelectionStartedAt?: number;
  attempt: number;
  cliType: RouteCliType;
  agentId?: string;
  agentName?: string;
  routeInstanceId?: string;
  sourceEndpoint?: string;
  targetProtocol?: RouteRequestLogItem['targetProtocol'];
  targetEndpoint?: RouteRequestLogItem['targetEndpoint'];
  requestedModel?: string | null;
  reasoningEffort?: string;
  canonicalModel?: string | null;
  routeRuleId?: string;
  siteId?: string;
  accountId?: string;
  apiKeyId?: string;
  resolvedModel?: string;
  outcome: RouteOutcome;
  statusCode?: number;
  latencyMs?: number;
  firstByteLatencyMs?: number;
  requestKind?: RouteRequestLogItem['requestKind'];
  tokenUsageSource?: RouteRequestLogItem['tokenUsageSource'];
  estimatedInputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  cachedTokens?: number;
  estimatedCostUsd?: number;
  error?: string;
  at: number;
}): RouteRequestLogItem {
  const routingConfig = unifiedConfigManager.getRoutingConfig();
  const routeRule = params.routeRuleId
    ? routingConfig.rules.find(item => item.id === params.routeRuleId)
    : undefined;
  const identity = resolveRouteObjectIdentity({
    siteId: params.siteId,
    accountId: params.accountId,
    apiKeyId: params.apiKeyId,
  });

  const item: RouteRequestLogItem = {
    routingMode: params.routingMode,
    profileId: params.profileId,
    modelSelectionSource: params.modelSelectionSource,
    globalModelRouteId: params.globalModelRouteId,
    id: buildRouteRequestLogId(params.at),
    requestId: params.requestId,
    requestSelectionStartedAt: params.requestSelectionStartedAt,
    attempt: params.attempt,
    cliType: params.cliType,
    agentId: params.agentId,
    agentName: params.agentName,
    routeInstanceId: params.routeInstanceId,
    sourceEndpoint: params.sourceEndpoint,
    targetProtocol: params.targetProtocol,
    targetEndpoint: params.targetEndpoint,
    requestedModel: params.requestedModel,
    reasoningEffort: params.reasoningEffort,
    canonicalModel: params.canonicalModel,
    routeRuleId: params.routeRuleId,
    routeRuleName: routeRule?.name?.trim() || undefined,
    siteId: params.siteId,
    siteName: identity.siteName,
    accountId: params.accountId,
    accountName: identity.accountName,
    userGroupKey: identity.userGroupKey,
    apiKeyId: params.apiKeyId,
    apiKeyName: identity.apiKeyName,
    resolvedModel: params.resolvedModel,
    outcome: params.outcome,
    statusCode: params.statusCode,
    latencyMs: params.latencyMs,
    firstByteLatencyMs: params.firstByteLatencyMs,
    requestKind: params.requestKind,
    tokenUsageSource: params.tokenUsageSource,
    estimatedInputTokens: params.estimatedInputTokens,
    promptTokens: params.promptTokens,
    completionTokens: params.completionTokens,
    totalTokens: params.totalTokens,
    cacheCreationTokens: params.cacheCreationTokens,
    cacheReadTokens: params.cacheReadTokens,
    cachedTokens: params.cachedTokens,
    estimatedCostUsd: params.estimatedCostUsd,
    error: params.error,
    createdAt: params.at,
  };

  routeRequestLogs.unshift(item);
  if (routeRequestLogs.length > MAX_ROUTE_REQUEST_LOGS) {
    routeRequestLogs.length = MAX_ROUTE_REQUEST_LOGS;
  }

  return { ...item };
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    await flushPendingBuckets().catch(error =>
      log.error('Scheduled analytics flush failed', error)
    );
  }, ANALYTICS_FLUSH_DELAY_MS);
}

function cancelPendingFlush(): void {
  if (!flushTimer) return;
  clearTimeout(flushTimer);
  flushTimer = null;
}

/** 应用退出前强制 flush：取消挂起的定时器避免重复触发，同步尽最后一搏把缓冲桶落盘。 */
export async function flushRouteAnalytics(): Promise<void> {
  cancelPendingFlush();
  await flushPendingBuckets();
}

export function invalidateRouteAnalytics(): void {
  cancelPendingFlush();
  pendingBuckets.clear();
  routeRequestLogs.length = 0;
}

async function flushPendingBuckets(): Promise<void> {
  if (analyticsFlush) {
    await analyticsFlush;
    return flushPendingBuckets();
  }
  const operation = persistPendingBuckets();
  analyticsFlush = operation;
  try {
    await operation;
  } finally {
    if (analyticsFlush === operation) analyticsFlush = undefined;
  }
}

async function persistPendingBuckets(): Promise<void> {
  if (pendingBuckets.size === 0) return;
  // Retain absolute counts until commit. New events replace, rather than mutate, a batch value.
  const toFlush = new Map(pendingBuckets);
  try {
    await unifiedConfigManager.upsertRouteAnalyticsBuckets(Array.from(toFlush.values()));
    for (const [key, bucket] of toFlush)
      if (pendingBuckets.get(key) === bucket) pendingBuckets.delete(key);
    notifyAppDataChanged('route-overview', 120);
  } catch (err) {
    log.error('Flush analytics buckets failed:', err);
    throw err;
  }
}

function getBucketStart(at: number, bucketSizeMinutes: number): number {
  const ms = bucketSizeMinutes * 60 * 1000;
  return Math.floor(at / ms) * ms;
}

function classifyLatency(ms: number, buckets: number[]): string {
  for (let i = 0; i < buckets.length; i++) {
    if (ms <= buckets[i]) {
      return i === 0 ? `0-${buckets[i]}ms` : `${buckets[i - 1]}-${buckets[i]}ms`;
    }
  }
  return `>${buckets[buckets.length - 1]}ms`;
}

export function getAnalyticsConfig(): RouteAnalyticsConfig {
  return unifiedConfigManager.getRoutingConfig().analytics.config;
}

export async function saveAnalyticsConfig(
  updates: Partial<RouteAnalyticsConfig>
): Promise<RouteAnalyticsConfig> {
  return unifiedConfigManager.updateRouteAnalyticsConfig(updates);
}

/** 记录一次代理请求 */
export function recordRouteRequest(params: {
  routingMode?: RouteRequestLogItem['routingMode'];
  profileId?: string;
  modelSelectionSource?: RouteRequestLogItem['modelSelectionSource'];
  globalModelRouteId?: string;
  requestId: string;
  requestSelectionStartedAt?: number;
  attempt: number;
  cliType: RouteCliType;
  agentId?: string;
  agentName?: string;
  routeInstanceId?: string;
  sourceEndpoint?: string;
  targetProtocol?: RouteRequestLogItem['targetProtocol'];
  targetEndpoint?: RouteRequestLogItem['targetEndpoint'];
  requestedModel?: string | null;
  reasoningEffort?: string;
  canonicalModel: string | null;
  routeRuleId?: string;
  siteId?: string;
  accountId?: string;
  apiKeyId?: string;
  resolvedModel?: string;
  outcome: RouteOutcome;
  statusCode?: number;
  latencyMs?: number;
  firstByteLatencyMs?: number;
  requestKind?: RouteRequestLogItem['requestKind'];
  tokenUsageSource?: RouteRequestLogItem['tokenUsageSource'];
  estimatedInputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  cachedTokens?: number;
  error?: string;
  at?: number;
}): void {
  const at = params.at ?? Date.now();
  if (params.outcome === 'failure') {
    const dedupeKey = [
      params.routeInstanceId || params.requestId,
      params.routeRuleId || '',
      params.statusCode ?? '',
      params.error ?? '',
    ].join('|');
    const lastRecordedAt = failureLogDedupeByKey.get(dedupeKey);
    if (lastRecordedAt !== undefined && at - lastRecordedAt < FAILURE_LOG_DEDUPE_MS) {
      return;
    }
    failureLogDedupeByKey.set(dedupeKey, at);
  }
  const recordsInferenceUsage =
    params.requestKind !== 'token-count' && params.tokenUsageSource !== 'local-estimate';
  const estimatedCostUsd = recordsInferenceUsage
    ? resolveRouteEstimatedCostUsd({
        siteId: params.siteId,
        apiKeyId: params.apiKeyId,
        resolvedModel: params.resolvedModel,
        canonicalModel: params.canonicalModel,
        requestedModel: params.requestedModel,
        promptTokens: params.promptTokens,
        completionTokens: params.completionTokens,
      })
    : undefined;
  const logItem = appendRouteRequestLog({
    routingMode: params.routingMode,
    profileId: params.profileId,
    modelSelectionSource: params.modelSelectionSource,
    globalModelRouteId: params.globalModelRouteId,
    requestId: params.requestId,
    requestSelectionStartedAt: params.requestSelectionStartedAt,
    attempt: params.attempt,
    cliType: params.cliType,
    agentId: params.agentId,
    agentName: params.agentName,
    routeInstanceId: params.routeInstanceId,
    sourceEndpoint: params.sourceEndpoint,
    targetProtocol: params.targetProtocol,
    targetEndpoint: params.targetEndpoint,
    requestedModel: params.requestedModel,
    reasoningEffort: params.reasoningEffort,
    canonicalModel: params.canonicalModel,
    routeRuleId: params.routeRuleId,
    siteId: params.siteId,
    accountId: params.accountId,
    apiKeyId: params.apiKeyId,
    resolvedModel: params.resolvedModel,
    outcome: params.outcome,
    statusCode: params.statusCode,
    latencyMs: params.latencyMs,
    firstByteLatencyMs: params.firstByteLatencyMs,
    requestKind: params.requestKind,
    tokenUsageSource: params.tokenUsageSource,
    estimatedInputTokens: params.estimatedInputTokens,
    promptTokens: params.promptTokens,
    completionTokens: params.completionTokens,
    totalTokens: params.totalTokens,
    cacheCreationTokens: params.cacheCreationTokens,
    cacheReadTokens: params.cacheReadTokens,
    cachedTokens: params.cachedTokens,
    estimatedCostUsd,
    error: params.error,
    at,
  });
  broadcastRendererEvent(ROUTE_REQUEST_LOG_APPENDED_EVENT, logItem);
  notifyAppDataChanged('route-overview', ROUTE_OVERVIEW_DEBOUNCE_MS);

  const config = getAnalyticsConfig();
  if (!config.enabled) return;

  const bucketStart = getBucketStart(at, config.bucketSizeMinutes);
  const bucketKey = buildBucketKey(
    bucketStart,
    params.cliType,
    params.targetProtocol,
    params.canonicalModel || undefined,
    params.siteId,
    params.accountId,
    params.apiKeyId,
    params.routeRuleId,
    params.targetEndpoint
  );

  let bucket = pendingBuckets.get(bucketKey);
  if (bucket) bucket = structuredClone(bucket);
  if (!bucket) {
    // 尝试从持久化读取
    const routing = unifiedConfigManager.getRoutingConfig();
    const existing = routing.analytics.buckets[bucketKey];
    bucket = existing
      ? structuredClone(existing)
      : {
          bucketKey,
          bucketStart,
          bucketSize: 'hour',
          cliType: params.cliType,
          targetProtocol: params.targetProtocol,
          targetEndpoint: params.targetEndpoint,
          routeRuleId: params.routeRuleId,
          canonicalModel: params.canonicalModel || undefined,
          siteId: params.siteId,
          accountId: params.accountId,
          apiKeyId: params.apiKeyId,
          requestCount: 0,
          successCount: 0,
          failureCount: 0,
          neutralCount: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          cachedTokens: 0,
          statusCodeHistogram: {},
          latencyHistogram: {},
          firstByteHistogram: {},
          updatedAt: at,
        };
  }

  bucket.requestCount++;
  if (params.outcome === 'success') bucket.successCount++;
  else if (params.outcome === 'failure') bucket.failureCount++;
  else bucket.neutralCount++;

  if (config.recordTokenUsage && recordsInferenceUsage) {
    bucket.promptTokens += params.promptTokens || 0;
    bucket.completionTokens += params.completionTokens || 0;
    bucket.totalTokens += params.totalTokens || 0;
    bucket.cacheCreationTokens =
      (bucket.cacheCreationTokens || 0) + (params.cacheCreationTokens || 0);
    bucket.cacheReadTokens = (bucket.cacheReadTokens || 0) + (params.cacheReadTokens || 0);
    bucket.cachedTokens = (bucket.cachedTokens || 0) + (params.cachedTokens || 0);
  }

  if (estimatedCostUsd !== undefined) {
    bucket.estimatedCostUsd = (bucket.estimatedCostUsd || 0) + estimatedCostUsd;
  }

  if (config.recordStatusCode && params.statusCode !== undefined) {
    const sc = String(params.statusCode);
    bucket.statusCodeHistogram[sc] = (bucket.statusCodeHistogram[sc] || 0) + 1;
  }

  if (config.recordLatencyHistogram && params.latencyMs !== undefined) {
    const label = classifyLatency(params.latencyMs, config.latencyHistogramBuckets);
    bucket.latencyHistogram[label] = (bucket.latencyHistogram[label] || 0) + 1;
  }

  if (config.recordLatencyHistogram && params.firstByteLatencyMs !== undefined) {
    const label = classifyLatency(params.firstByteLatencyMs, config.firstByteHistogramBuckets);
    bucket.firstByteHistogram[label] = (bucket.firstByteHistogram[label] || 0) + 1;
  }

  bucket.updatedAt = at;
  pendingBuckets.set(bucketKey, bucket);
  scheduleFlush();
}

export function getAnalyticsBucketsInRange(start: number, end: number): RouteAnalyticsBucket[] {
  const mergedBuckets = new Map<string, RouteAnalyticsBucket>();
  const storage = getApplicationStorage();
  const persisted = storage
    ? (storage.documents.analyticsBuckets(start, end) as RouteAnalyticsBucket[])
    : Object.values(unifiedConfigManager.getRoutingConfig().analytics.buckets);
  for (const bucket of persisted) {
    if (bucket.bucketStart >= start && bucket.bucketStart < end) {
      mergedBuckets.set(bucket.bucketKey, bucket);
    }
  }

  // Pending buckets already include the persisted counts for the same key.
  for (const [bucketKey, bucket] of pendingBuckets.entries()) {
    if (bucket.bucketStart >= start && bucket.bucketStart < end) {
      mergedBuckets.set(bucketKey, bucket);
    }
  }
  return [...mergedBuckets.values()];
}

/** 查询指定窗口的原始桶 */
export function getAnalyticsBuckets(params: RouteAnalyticsWindowQuery): RouteAnalyticsBucket[] {
  const cutoff = Date.now() - windowToMs(params.window);
  return getAnalyticsBucketsInRange(cutoff, Number.MAX_SAFE_INTEGER).filter(b => {
    if (params.cliType && b.cliType !== params.cliType) return false;
    if (params.routeRuleId && b.routeRuleId !== params.routeRuleId) return false;
    if (params.canonicalModel && b.canonicalModel !== params.canonicalModel) return false;
    if (params.siteId && b.siteId !== params.siteId) return false;
    return true;
  });
}

function createEmptyAnalyticsSummary(): RouteAnalyticsSummary {
  return {
    totalRequests: 0,
    successCount: 0,
    failureCount: 0,
    neutralCount: 0,
    successRate: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    cachedTokens: 0,
  };
}

function finalizeAnalyticsSummary(summary: RouteAnalyticsSummary): RouteAnalyticsSummary {
  const denominator = summary.successCount + summary.failureCount;
  summary.successRate =
    denominator > 0 ? Math.round((summary.successCount / denominator) * 10000) / 100 : 0;
  return summary;
}

function addBucketToAnalyticsSummary(
  summary: RouteAnalyticsSummary,
  bucket: RouteAnalyticsBucket
): void {
  summary.totalRequests += bucket.requestCount;
  summary.successCount += bucket.successCount;
  summary.failureCount += bucket.failureCount;
  summary.neutralCount += bucket.neutralCount;
  summary.promptTokens += bucket.promptTokens || 0;
  summary.completionTokens += bucket.completionTokens || 0;
  summary.totalTokens += bucket.totalTokens || 0;
  summary.cacheCreationTokens += bucket.cacheCreationTokens || 0;
  summary.cacheReadTokens += bucket.cacheReadTokens || 0;
  summary.cachedTokens += bucket.cachedTokens || 0;
  if (bucket.estimatedCostUsd !== undefined) {
    summary.estimatedCostUsd = (summary.estimatedCostUsd || 0) + bucket.estimatedCostUsd;
  }
}

function buildAnalyticsSummaryFromBuckets(buckets: RouteAnalyticsBucket[]): RouteAnalyticsSummary {
  const summary = createEmptyAnalyticsSummary();

  for (const bucket of buckets) {
    addBucketToAnalyticsSummary(summary, bucket);
  }

  return finalizeAnalyticsSummary(summary);
}

function buildAnalyticsDistributionFromBuckets(
  buckets: RouteAnalyticsBucket[]
): RouteAnalyticsDistribution {
  const distribution: RouteAnalyticsDistribution = {
    buckets,
    statusCodeHistogram: {},
    latencyHistogram: {},
    firstByteHistogram: {},
  };

  for (const bucket of buckets) {
    for (const [k, v] of Object.entries(bucket.statusCodeHistogram)) {
      distribution.statusCodeHistogram[k] = (distribution.statusCodeHistogram[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(bucket.latencyHistogram)) {
      distribution.latencyHistogram[k] = (distribution.latencyHistogram[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(bucket.firstByteHistogram)) {
      distribution.firstByteHistogram[k] = (distribution.firstByteHistogram[k] || 0) + v;
    }
  }

  return distribution;
}

function buildAnalyticsOverviewFromBuckets(
  buckets: RouteAnalyticsBucket[]
): RouteAnalyticsOverview {
  const summary = createEmptyAnalyticsSummary();
  const distribution: RouteAnalyticsDistribution = {
    buckets,
    statusCodeHistogram: {},
    latencyHistogram: {},
    firstByteHistogram: {},
  };

  for (const bucket of buckets) {
    addBucketToAnalyticsSummary(summary, bucket);

    for (const [k, v] of Object.entries(bucket.statusCodeHistogram)) {
      distribution.statusCodeHistogram[k] = (distribution.statusCodeHistogram[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(bucket.latencyHistogram)) {
      distribution.latencyHistogram[k] = (distribution.latencyHistogram[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(bucket.firstByteHistogram)) {
      distribution.firstByteHistogram[k] = (distribution.firstByteHistogram[k] || 0) + v;
    }
  }

  return { summary: finalizeAnalyticsSummary(summary), distribution };
}

/** 查询窗口期汇总 */
export function getAnalyticsSummary(params: RouteAnalyticsWindowQuery): RouteAnalyticsSummary {
  return buildAnalyticsSummaryFromBuckets(getAnalyticsBuckets(params));
}

/** 查询窗口期分布 */
export function getAnalyticsDistribution(
  params: RouteAnalyticsWindowQuery
): RouteAnalyticsDistribution {
  return buildAnalyticsDistributionFromBuckets(getAnalyticsBuckets(params));
}

/** 查询窗口期总览，供 renderer 一次 IPC 拉取汇总与分布 */
export function getAnalyticsOverview(params: RouteAnalyticsWindowQuery): RouteAnalyticsOverview {
  return buildAnalyticsOverviewFromBuckets(getAnalyticsBuckets(params));
}

export function getRouteObjectStats(
  params: RouteAnalyticsObjectStatsQuery
): RouteAnalyticsObjectStatsItem[] {
  const buckets = getAnalyticsBuckets({ window: params.window });
  const grouped = new Map<string, RouteAnalyticsObjectStatsItem>();
  const identityCache = new Map<string, ReturnType<typeof resolveRouteObjectIdentity>>();
  const resolveStatsIdentity = (identityParams: {
    siteId?: string;
    accountId?: string;
    apiKeyId?: string;
  }) => {
    const cacheKey = `${identityParams.siteId || '*'}:${identityParams.accountId || '*'}:${identityParams.apiKeyId || '*'}`;
    const cached = identityCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const identity = resolveRouteObjectIdentity(identityParams);
    identityCache.set(cacheKey, identity);
    return identity;
  };

  for (const bucket of buckets) {
    const id = `${bucket.siteId || '*'}:${bucket.accountId || '*'}:${bucket.apiKeyId || '*'}`;
    const identity = resolveStatsIdentity({
      siteId: bucket.siteId,
      accountId: bucket.accountId,
      apiKeyId: bucket.apiKeyId,
    });
    const siteName = identity.siteName || bucket.siteId || '未知站点';
    const accountName = identity.accountName || bucket.accountId || '未知账户';
    const apiKeyName = identity.apiKeyName || '未标记 Key';
    const groupKey = buildRouteObjectStatsGroupKey({
      rawId: id,
      sourceType: identity.sourceType,
      siteName,
      accountName,
      apiKeyName,
    });
    const current =
      grouped.get(groupKey) ||
      ({
        id,
        siteId: bucket.siteId,
        siteName,
        accountId: bucket.accountId,
        accountName,
        apiKeyId: bucket.apiKeyId,
        apiKeyName,
        requestCount: 0,
        successCount: 0,
        failureCount: 0,
        neutralCount: 0,
        successRate: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cachedTokens: 0,
      } satisfies RouteAnalyticsObjectStatsItem);

    current.requestCount += bucket.requestCount;
    current.successCount += bucket.successCount;
    current.failureCount += bucket.failureCount;
    current.neutralCount += bucket.neutralCount;
    current.promptTokens += bucket.promptTokens || 0;
    current.completionTokens += bucket.completionTokens || 0;
    current.totalTokens += bucket.totalTokens || 0;
    current.cacheCreationTokens =
      (current.cacheCreationTokens || 0) + (bucket.cacheCreationTokens || 0);
    current.cacheReadTokens = (current.cacheReadTokens || 0) + (bucket.cacheReadTokens || 0);
    current.cachedTokens = (current.cachedTokens || 0) + (bucket.cachedTokens || 0);
    if (bucket.estimatedCostUsd !== undefined) {
      current.estimatedCostUsd = (current.estimatedCostUsd || 0) + bucket.estimatedCostUsd;
    }
    current.lastUsedAt = Math.max(current.lastUsedAt || 0, bucket.updatedAt);
    grouped.set(groupKey, current);
  }

  for (const item of grouped.values()) {
    const denominator = item.successCount + item.failureCount;
    item.successRate =
      denominator > 0 ? Math.round((item.successCount / denominator) * 10000) / 100 : 0;
  }

  const cutoff = Date.now() - windowToMs(params.window);
  for (const logItem of routeRequestLogs) {
    if (logItem.createdAt < cutoff || logItem.outcome !== 'failure') continue;

    const identity = resolveStatsIdentity({
      siteId: logItem.siteId,
      accountId: logItem.accountId,
      apiKeyId: logItem.apiKeyId,
    });
    const siteName = identity.siteName || logItem.siteId || logItem.siteName || '未知站点';
    const accountName =
      identity.accountName || logItem.accountId || logItem.accountName || '未知账户';
    const apiKeyName =
      identity.apiKeyName || logItem.apiKeyId || logItem.apiKeyName || '未标记 Key';
    const rawId = `${logItem.siteId || '*'}:${logItem.accountId || '*'}:${logItem.apiKeyId || '*'}`;
    const current = grouped.get(
      buildRouteObjectStatsGroupKey({
        rawId,
        sourceType: identity.sourceType,
        siteName,
        accountName,
        apiKeyName,
      })
    );
    if (!current) continue;

    current.lastFailureAt = Math.max(current.lastFailureAt || 0, logItem.createdAt);
  }

  const sortBy = params.sortBy || 'requests';
  const sorted = Array.from(grouped.values()).sort((left, right) => {
    if (sortBy === 'tokens') {
      return (
        right.totalTokens - left.totalTokens ||
        right.requestCount - left.requestCount ||
        left.successRate - right.successRate
      );
    }

    if (sortBy === 'failureRisk') {
      return (
        right.failureCount - left.failureCount ||
        left.successRate - right.successRate ||
        right.requestCount - left.requestCount
      );
    }

    if (sortBy === 'successRate') {
      return (
        right.successRate - left.successRate ||
        right.requestCount - left.requestCount ||
        right.totalTokens - left.totalTokens
      );
    }

    return (
      right.requestCount - left.requestCount ||
      right.failureCount - left.failureCount ||
      left.successRate - right.successRate
    );
  });

  const limit = Math.max(1, Math.min(params.limit || 20, 100));
  return sorted.slice(0, limit);
}

export async function resetAnalytics(params?: {
  cliType?: RouteCliType;
  routeRuleId?: string;
}): Promise<void> {
  if (analyticsFlush) await analyticsFlush;
  pendingBuckets.clear();
  await unifiedConfigManager.resetRouteAnalytics(params);
  notifyAppDataChanged('route-overview', 120);
}

export function getRouteRequestLogs(params?: RouteRequestLogQuery): RouteRequestLogItem[] {
  const filtered = routeRequestLogs.filter(item => {
    if (params?.cliType && item.cliType !== params.cliType) return false;
    if (params?.outcome && item.outcome !== params.outcome) return false;
    if (params?.routeRuleId && item.routeRuleId !== params.routeRuleId) return false;
    if (params?.siteId && item.siteId !== params.siteId) return false;
    return true;
  });

  if (!params?.limit || params.limit <= 0) {
    return filtered.map(item => ({ ...item }));
  }

  return filtered.slice(0, params.limit).map(item => ({ ...item }));
}

export function clearRouteRequestLogs(): void {
  routeRequestLogs.length = 0;
  notifyAppDataChanged('route-overview', 120);
}

export async function pruneAnalyticsBuckets(now?: number): Promise<number> {
  return unifiedConfigManager.pruneRouteAnalyticsBuckets(undefined, now);
}

const ROUTE_ANALYTICS_WINDOW_MS: Record<RouteAnalyticsWindow, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

function windowToMs(window: RouteAnalyticsWindow): number {
  const value = (ROUTE_ANALYTICS_WINDOW_MS as Record<string, number | undefined>)[window];
  if (!value) {
    throw new Error(`Unsupported route analytics window: ${String(window)}`);
  }

  return value;
}
