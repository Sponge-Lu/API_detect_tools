import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteAnalyticsBucket } from '../shared/types/route-proxy';

const mocks = vi.hoisted(() => ({
  routingConfig: {
    rules: [
      {
        id: 'rule-1',
        name: 'Codex 规则',
      },
    ],
    analytics: {
      config: {
        enabled: true,
        retentionDays: 30,
        bucketSizeMinutes: 60,
        recordTokenUsage: true,
        recordStatusCode: true,
        recordLatencyHistogram: true,
        latencyHistogramBuckets: [1000, 3000, 5000],
        firstByteHistogramBuckets: [200, 1000, 3000],
      },
      buckets: {} as Record<string, RouteAnalyticsBucket>,
    },
    modelRegistry: {
      sources: [],
    },
  },
  exportedConfig: {
    sites: [
      {
        id: 'site-1',
        name: 'Elysiver',
        api_key: 'site-default-key',
      },
    ],
    accounts: [
      {
        id: 'account-1',
        account_name: '默认账户',
        cached_data: {
          api_keys: [
            {
              id: 'key-1',
              name: '主 Key',
              group: 'default',
            },
          ],
        },
      },
    ],
  },
  notifyAppDataChanged: vi.fn(),
  getApplicationStorage: vi.fn(),
  broadcastRendererEvent: vi.fn(),
  customCliStorage: { configs: [], activeConfigId: null } as {
    configs: any[];
    activeConfigId: string | null;
  },
}));

vi.mock('../main/utils/logger', () => ({
  default: {
    scope: () => ({
      error: vi.fn(),
    }),
  },
}));

vi.mock('../main/unified-config-manager', () => ({
  unifiedConfigManager: {
    exportConfigSync: () => mocks.exportedConfig,
    getRoutingConfig: () => mocks.routingConfig,
    upsertRouteAnalyticsBuckets: vi.fn(),
    resetRouteAnalytics: vi.fn(),
    pruneRouteAnalyticsBuckets: vi.fn(),
  },
}));

vi.mock('../main/app-data-events', () => ({
  broadcastRendererEvent: mocks.broadcastRendererEvent,
  notifyAppDataChanged: mocks.notifyAppDataChanged,
}));

vi.mock('../main/storage/application-storage', () => ({
  getApplicationStorage: mocks.getApplicationStorage,
}));

vi.mock('../main/route-model-registry-service', () => ({
  resolveApiKeyId: (apiKey: { id?: string | number; token_id?: string | number }) =>
    String(apiKey.id ?? apiKey.token_id ?? 'unknown'),
}));

vi.mock('../main/custom-cli-config-service', () => ({
  loadCustomCliConfigStorageSync: () => mocks.customCliStorage,
}));

import {
  clearRouteRequestLogs,
  getAnalyticsDistribution,
  getAnalyticsOverview,
  getAnalyticsSummary,
  getRouteObjectStats,
  getRouteRequestLogs,
  recordRouteRequest,
  resetAnalytics,
  flushRouteAnalytics,
} from '../main/route-analytics-service';
import { getHistoryBuckets, getHistorySnapshot } from '../main/route-history-service';
import { unifiedConfigManager } from '../main/unified-config-manager';
import { buildBucketKey, historyScopeKey } from '../shared/types/route-proxy';

function resetRoutingBuckets(buckets: Record<string, RouteAnalyticsBucket> = {}) {
  mocks.routingConfig.analytics.buckets = buckets;
  mocks.routingConfig.analytics.config.enabled = true;
  mocks.routingConfig.analytics.config.recordTokenUsage = true;
  mocks.routingConfig.modelRegistry.sources = [];
  mocks.customCliStorage = { configs: [], activeConfigId: null };
}

describe('route-analytics-service token statistics', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetAnalytics();
    clearRouteRequestLogs();
    resetRoutingBuckets();
    mocks.routingConfig.modelRegistry.sources = [];
  });

  it.each([1, 10, 30])('reads one storage window for %i History accounts', count => {
    const at = Date.UTC(2026, 11, 8, 11, 30);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    const rows = Array.from({ length: count }, (_, i) => ({
      bucketKey: `bucket-${i}`,
      bucketStart: Date.UTC(2026, 11, 8, 11),
      siteId: 'site-1',
      accountId: `account-${i}`,
      targetEndpoint: '/v1/responses',
      successCount: i + 1,
      failureCount: 1,
    }));
    const analyticsBuckets = vi
      .fn()
      .mockReturnValue([
        ...rows,
        { ...rows[0], bucketKey: 'other-site', siteId: 'site-2', targetEndpoint: '/v1/messages' },
        { ...rows[0], bucketKey: 'no-account', accountId: undefined, targetEndpoint: '/v1/custom' },
        { ...rows[0], bucketKey: 'no-site', siteId: undefined, targetEndpoint: '/v1/other' },
      ]);
    mocks.getApplicationStorage.mockReturnValue({ documents: { analyticsBuckets } });
    try {
      const { endpoints, tracksByScope } = getHistorySnapshot();
      expect(analyticsBuckets).toHaveBeenCalledOnce();
      expect(analyticsBuckets).toHaveBeenCalledWith(
        Date.UTC(2026, 11, 6, 12),
        Date.UTC(2026, 11, 8, 12)
      );
      expect(endpoints).toEqual(['/v1/messages', '/v1/responses', '/v1/custom', '/v1/other']);
      for (const { siteId, accountId } of [
        ...rows,
        { siteId: 'site-1', accountId: '' },
        { siteId: 'site-2', accountId: 'account-0' },
      ]) {
        expect(tracksByScope[historyScopeKey(siteId, accountId)]).toEqual(
          getHistoryBuckets({ window: '48h', bucketSize: '2h', siteId, accountId })
        );
      }
    } finally {
      mocks.getApplicationStorage.mockReset();
      clock.mockRestore();
    }
  });

  it('includes pending requests in site History without counting persisted requests twice', async () => {
    const persist = vi.mocked(unifiedConfigManager.upsertRouteAnalyticsBuckets);
    persist.mockImplementation(async buckets => {
      for (const bucket of buckets) {
        mocks.routingConfig.analytics.buckets[bucket.bucketKey] = bucket;
      }
    });
    const at = Date.UTC(2026, 11, 8, 11, 30);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    const record = (requestId: string, outcome: 'success' | 'failure') =>
      recordRouteRequest({
        requestId,
        attempt: 1,
        cliType: 'codex',
        targetEndpoint: '/v1/responses',
        canonicalModel: null,
        siteId: 'site-1',
        accountId: 'account-1',
        outcome,
        at,
      });
    const getLatestBucket = () => {
      const tracks = getHistorySnapshot().tracksByScope[historyScopeKey('site-1', 'account-1')];
      expect(tracks).toEqual(
        getHistoryBuckets({
          window: '48h',
          bucketSize: '2h',
          siteId: 'site-1',
          accountId: 'account-1',
        })
      );
      return tracks[0]?.buckets.at(-1);
    };

    try {
      record('history-success', 'success');
      expect(getLatestBucket()).toMatchObject({ routeCount: 1, successRate: 1 });
      await flushRouteAnalytics();
      record('history-failure', 'failure');
      expect(getLatestBucket()).toMatchObject({ routeCount: 2, successRate: 0.5 });
      await flushRouteAnalytics();
      expect(getLatestBucket()).toMatchObject({ routeCount: 2, successRate: 0.5 });
    } finally {
      clock.mockRestore();
      persist.mockReset();
    }
  });

  it('retries failed batches together with new events without losing or duplicating counts', async () => {
    const record = (requestId: string) =>
      recordRouteRequest({
        requestId,
        attempt: 1,
        at: Date.now(),
        canonicalModel: null,
        cliType: 'codex',
        method: 'POST',
        path: '/v1/responses',
        routeRuleId: 'rule-1',
        siteId: 'site-1',
        accountId: 'account-1',
        apiKeyId: 'key-1',
        outcome: 'success',
        statusCode: 200,
      });
    const persist = vi.mocked(unifiedConfigManager.upsertRouteAnalyticsBuckets);
    let reject!: (error: Error) => void;
    persist.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        })
    );
    record('before-failure');
    const failed = flushRouteAnalytics();
    record('during-failure');
    reject(new Error('Injected persistence failure'));
    await expect(failed).rejects.toThrow('Injected persistence failure');
    await flushRouteAnalytics();
    expect(persist.mock.calls[1][0].reduce((total, bucket) => total + bucket.requestCount, 0)).toBe(
      2
    );
    await flushRouteAnalytics();
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it('stores token usage on route request logs', () => {
    mocks.routingConfig.analytics.config.enabled = false;

    recordRouteRequest({
      requestId: 'req-1',
      attempt: 1,
      cliType: 'codex',
      agentId: 'codex-agent',
      agentName: 'Codex',
      targetProtocol: 'openai-responses',
      targetEndpoint: '/v1/responses',
      requestedModel: 'gpt-4.1',
      reasoningEffort: 'xhigh',
      canonicalModel: 'gpt-4.1',
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      resolvedModel: 'duckcoding',
      outcome: 'success',
      statusCode: 200,
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
      cacheCreationTokens: 20,
      cacheReadTokens: 80,
      cachedTokens: 80,
      at: 1_776_000_000_000,
    });

    expect(getRouteRequestLogs()).toMatchObject([
      {
        requestId: 'req-1',
        agentId: 'codex-agent',
        agentName: 'Codex',
        targetEndpoint: '/v1/responses',
        reasoningEffort: 'xhigh',
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        cacheCreationTokens: 20,
        cacheReadTokens: 80,
        cachedTokens: 80,
        apiKeyName: '主 Key',
      },
    ]);
    expect(mocks.broadcastRendererEvent).toHaveBeenCalledWith(
      'route:request-log-appended',
      expect.objectContaining({
        requestId: 'req-1',
        reasoningEffort: 'xhigh',
        apiKeyName: '主 Key',
      })
    );
  });

  it('keeps actual target endpoints in separate analytics buckets', () => {
    const at = Date.now();
    for (const targetEndpoint of ['/v1/responses', '/v1/chat/completions']) {
      recordRouteRequest({
        requestId: targetEndpoint,
        attempt: 1,
        cliType: 'codex',
        targetProtocol: 'openai-responses',
        targetEndpoint,
        canonicalModel: 'gpt-4.1',
        siteId: 'site-1',
        accountId: 'account-1',
        apiKeyId: 'key-1',
        outcome: 'success',
        at,
      });
    }
    expect(
      getAnalyticsDistribution({ window: '24h' }).buckets.map(bucket => bucket.targetEndpoint)
    ).toEqual(expect.arrayContaining(['/v1/responses', '/v1/chat/completions']));
  });

  it('keeps token-count estimates out of inference token and cost analytics', () => {
    const at = Date.now();

    recordRouteRequest({
      requestId: 'req-inference',
      attempt: 1,
      cliType: 'codex',
      canonicalModel: 'gpt-4.1',
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      resolvedModel: 'gpt-4.1',
      outcome: 'success',
      statusCode: 200,
      requestKind: 'inference',
      tokenUsageSource: 'upstream',
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      at,
    });
    recordRouteRequest({
      requestId: 'req-local-estimate',
      attempt: 1,
      cliType: 'claudeCode',
      canonicalModel: 'gpt-4.1',
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      resolvedModel: 'gpt-4.1',
      outcome: 'neutral',
      statusCode: 200,
      requestKind: 'token-count',
      tokenUsageSource: 'local-estimate',
      estimatedInputTokens: 999,
      promptTokens: 999,
      totalTokens: 999,
      at,
    });

    expect(getRouteRequestLogs()[0]).toMatchObject({
      requestId: 'req-local-estimate',
      requestKind: 'token-count',
      tokenUsageSource: 'local-estimate',
      estimatedInputTokens: 999,
      estimatedCostUsd: undefined,
    });
    expect(getAnalyticsSummary({ window: '24h' })).toMatchObject({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    });
  });

  it('does not infer route identity from the registry when every channel id is missing', () => {
    mocks.routingConfig.analytics.config.enabled = false;
    mocks.routingConfig.modelRegistry.sources = [
      {
        sourceKey: 'source-custom-duck',
        siteId: 'custom-cli-site-duckcoding',
        siteName: '自定义 CLI / DuckCoding',
        accountId: 'custom-cli-account-duckcoding',
        accountName: '自定义 CLI',
        sourceType: 'customCli',
        originalModel: 'duckcoding',
        vendor: 'unknown',
        firstSeenAt: 1,
        lastSeenAt: 1,
      },
    ];

    recordRouteRequest({
      requestId: 'req-local-token-estimate',
      attempt: 1,
      cliType: 'claudeCode',
      requestedModel: 'duckcoding',
      canonicalModel: 'duckcoding',
      resolvedModel: 'duckcoding',
      outcome: 'neutral',
      statusCode: 200,
      error: 'count_tokens_local_estimate:upstream_404',
      at: 1_776_000_000_001,
    });

    expect(getRouteRequestLogs()[0]).toMatchObject({
      requestId: 'req-local-token-estimate',
      siteName: undefined,
      accountName: undefined,
      apiKeyName: undefined,
    });
  });

  it('keeps requests with missing route dimensions in analytics totals', () => {
    const at = Date.now();

    recordRouteRequest({
      requestId: 'req-unknown-route-dimensions',
      attempt: 1,
      cliType: 'codex',
      canonicalModel: null,
      outcome: 'neutral',
      at,
    });

    expect(getAnalyticsSummary({ window: '24h' })).toMatchObject({
      totalRequests: 1,
      successCount: 0,
      failureCount: 0,
      neutralCount: 1,
      successRate: 0,
    });
    expect(getAnalyticsDistribution({ window: '24h' }).buckets).toMatchObject([
      {
        routeRuleId: undefined,
        siteId: undefined,
        accountId: undefined,
        requestCount: 1,
        neutralCount: 1,
      },
    ]);
    expect(mocks.notifyAppDataChanged).toHaveBeenCalledWith('route-overview', 1200);
  });

  it('keeps otherwise identical requests from different route rules in separate buckets', () => {
    const at = Date.now();
    const common = {
      attempt: 1,
      cliType: 'codex' as const,
      canonicalModel: 'gpt-4.1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      at,
    };

    recordRouteRequest({
      ...common,
      requestId: 'req-rule-1',
      routeRuleId: 'rule-1',
      outcome: 'success',
    });
    recordRouteRequest({
      ...common,
      requestId: 'req-rule-2',
      routeRuleId: 'rule-2',
      outcome: 'failure',
    });

    const allBuckets = getAnalyticsDistribution({ window: '24h' }).buckets;
    expect(allBuckets).toHaveLength(2);
    expect(new Set(allBuckets.map(bucket => bucket.bucketKey)).size).toBe(2);
    expect(getAnalyticsSummary({ window: '24h', routeRuleId: 'rule-1' })).toMatchObject({
      totalRequests: 1,
      successCount: 1,
      failureCount: 0,
    });
    expect(getAnalyticsSummary({ window: '24h', routeRuleId: 'rule-2' })).toMatchObject({
      totalRequests: 1,
      successCount: 0,
      failureCount: 1,
    });
  });

  it('records estimated cost snapshots for direct custom cli route requests', () => {
    const now = Date.now();
    mocks.customCliStorage = {
      activeConfigId: null,
      configs: [
        {
          id: 'direct-1',
          name: 'Direct 1',
          baseUrl: 'https://direct.example.com',
          apiKey: 'sk-direct',
          groupMultiplier: 2.5,
          models: ['direct-model'],
          manualModels: [],
          modelPricing: {
            data: {
              'direct-model': { input: 2, output: 4, quota_type: 0 },
            },
          },
          cliSettings: {},
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    };

    recordRouteRequest({
      requestId: 'req-direct-cost',
      attempt: 1,
      cliType: 'codex',
      requestedModel: 'direct-model',
      canonicalModel: 'direct-model',
      routeRuleId: 'rule-1',
      siteId: 'custom-cli-site-direct-1',
      accountId: 'custom-cli-account-direct-1',
      apiKeyId: 'custom-cli-key-direct-1',
      resolvedModel: 'direct-model',
      outcome: 'success',
      statusCode: 200,
      promptTokens: 1000,
      completionTokens: 500,
      totalTokens: 1500,
      at: now,
    });

    expect(getRouteRequestLogs()[0].estimatedCostUsd).toBeCloseTo(0.01, 8);
    expect(getAnalyticsSummary({ window: '24h' }).estimatedCostUsd).toBeCloseTo(0.01, 8);
    expect(getRouteObjectStats({ window: '24h' })[0].estimatedCostUsd).toBeCloseTo(0.01, 8);
  });

  it('rejects unsupported 30d route analytics windows at runtime', () => {
    expect(() => getAnalyticsSummary({ window: '30d' as never })).toThrow(
      'Unsupported route analytics window: 30d'
    );
  });

  it('returns the same analytics overview values as separate summary and distribution queries', () => {
    const bucketStart = Date.now() - 60_000;
    const firstKey = buildBucketKey(
      bucketStart,
      'codex',
      undefined,
      'gpt-4.1',
      'site-1',
      'account-1',
      'key-1'
    );
    const secondKey = buildBucketKey(
      bucketStart,
      'codex',
      undefined,
      'gpt-5.5',
      'site-1',
      'account-1',
      'key-1'
    );

    resetRoutingBuckets({
      [firstKey]: {
        bucketKey: firstKey,
        bucketStart,
        bucketSize: 'hour',
        cliType: 'codex',
        routeRuleId: 'rule-1',
        canonicalModel: 'gpt-4.1',
        siteId: 'site-1',
        accountId: 'account-1',
        apiKeyId: 'key-1',
        requestCount: 2,
        successCount: 2,
        failureCount: 0,
        neutralCount: 0,
        promptTokens: 200,
        completionTokens: 80,
        totalTokens: 280,
        cacheCreationTokens: 30,
        cacheReadTokens: 90,
        cachedTokens: 90,
        statusCodeHistogram: { '200': 2 },
        latencyHistogram: { '<=1000': 1, '<=3000': 1 },
        firstByteHistogram: { '<=200': 2 },
        updatedAt: bucketStart,
      },
      [secondKey]: {
        bucketKey: secondKey,
        bucketStart,
        bucketSize: 'hour',
        cliType: 'codex',
        routeRuleId: 'rule-1',
        canonicalModel: 'gpt-5.5',
        siteId: 'site-1',
        accountId: 'account-1',
        apiKeyId: 'key-1',
        requestCount: 1,
        successCount: 0,
        failureCount: 1,
        neutralCount: 0,
        promptTokens: 50,
        completionTokens: 20,
        totalTokens: 70,
        cacheCreationTokens: 0,
        cacheReadTokens: 10,
        cachedTokens: 10,
        statusCodeHistogram: { '500': 1 },
        latencyHistogram: { '<=3000': 1 },
        firstByteHistogram: { '<=1000': 1 },
        updatedAt: bucketStart + 1,
      },
    });

    const overview = getAnalyticsOverview({ window: '24h' });

    expect(overview.summary).toEqual(getAnalyticsSummary({ window: '24h' }));
    expect(overview.distribution).toEqual(getAnalyticsDistribution({ window: '24h' }));
  });

  it('aggregates token usage by site account and api key', () => {
    const bucketStart = Date.now() - 60_000;
    const firstKey = buildBucketKey(
      bucketStart,
      'codex',
      undefined,
      'gpt-4.1',
      'site-1',
      'account-1',
      'key-1'
    );
    const secondKey = buildBucketKey(
      bucketStart,
      'codex',
      undefined,
      'gpt-5.5',
      'site-1',
      'account-1',
      'key-1'
    );

    resetRoutingBuckets({
      [firstKey]: {
        bucketKey: firstKey,
        bucketStart,
        bucketSize: 'hour',
        cliType: 'codex',
        routeRuleId: 'rule-1',
        canonicalModel: 'gpt-4.1',
        siteId: 'site-1',
        accountId: 'account-1',
        apiKeyId: 'key-1',
        requestCount: 2,
        successCount: 2,
        failureCount: 0,
        neutralCount: 0,
        promptTokens: 200,
        completionTokens: 80,
        totalTokens: 280,
        cacheCreationTokens: 30,
        cacheReadTokens: 90,
        cachedTokens: 90,
        statusCodeHistogram: { '200': 2 },
        latencyHistogram: {},
        firstByteHistogram: {},
        updatedAt: bucketStart,
      },
      [secondKey]: {
        bucketKey: secondKey,
        bucketStart,
        bucketSize: 'hour',
        cliType: 'codex',
        routeRuleId: 'rule-1',
        canonicalModel: 'gpt-5.5',
        siteId: 'site-1',
        accountId: 'account-1',
        apiKeyId: 'key-1',
        requestCount: 1,
        successCount: 0,
        failureCount: 1,
        neutralCount: 0,
        promptTokens: 50,
        completionTokens: 20,
        totalTokens: 70,
        cacheCreationTokens: 0,
        cacheReadTokens: 10,
        cachedTokens: 10,
        statusCodeHistogram: { '500': 1 },
        latencyHistogram: {},
        firstByteHistogram: {},
        updatedAt: bucketStart + 1,
      },
    });

    expect(getRouteObjectStats({ window: '24h', sortBy: 'tokens' })).toEqual([
      {
        id: 'site-1:account-1:key-1',
        siteId: 'site-1',
        siteName: 'Elysiver',
        accountId: 'account-1',
        accountName: '默认账户',
        apiKeyId: 'key-1',
        apiKeyName: '主 Key',
        requestCount: 3,
        successCount: 2,
        failureCount: 1,
        neutralCount: 0,
        successRate: 66.67,
        promptTokens: 250,
        completionTokens: 100,
        totalTokens: 350,
        cacheCreationTokens: 30,
        cacheReadTokens: 100,
        cachedTokens: 100,
        lastUsedAt: bucketStart + 1,
      },
    ]);
  });

  it('sorts route object stats by success rate when requested', () => {
    const bucketStart = Date.now() - 60_000;
    const lowerRateKey = buildBucketKey(
      bucketStart,
      'codex',
      undefined,
      'gpt-4.1',
      'site-1',
      'account-1',
      'key-1'
    );
    const higherRateKey = buildBucketKey(
      bucketStart,
      'codex',
      undefined,
      'gpt-5.5',
      'site-1',
      'account-1',
      'key-2'
    );

    resetRoutingBuckets({
      [lowerRateKey]: {
        bucketKey: lowerRateKey,
        bucketStart,
        bucketSize: 'hour',
        cliType: 'codex',
        routeRuleId: 'rule-1',
        canonicalModel: 'gpt-4.1',
        siteId: 'site-1',
        accountId: 'account-1',
        apiKeyId: 'key-1',
        requestCount: 4,
        successCount: 2,
        failureCount: 2,
        neutralCount: 0,
        promptTokens: 1000,
        completionTokens: 400,
        totalTokens: 1400,
        statusCodeHistogram: { '200': 2, '500': 2 },
        latencyHistogram: {},
        firstByteHistogram: {},
        updatedAt: bucketStart,
      },
      [higherRateKey]: {
        bucketKey: higherRateKey,
        bucketStart,
        bucketSize: 'hour',
        cliType: 'codex',
        routeRuleId: 'rule-1',
        canonicalModel: 'gpt-5.5',
        siteId: 'site-1',
        accountId: 'account-1',
        apiKeyId: 'key-2',
        requestCount: 2,
        successCount: 2,
        failureCount: 0,
        neutralCount: 0,
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        statusCodeHistogram: { '200': 2 },
        latencyHistogram: {},
        firstByteHistogram: {},
        updatedAt: bucketStart + 1,
      },
    });

    expect(
      getRouteObjectStats({ window: '24h', sortBy: 'successRate' }).map(item => item.apiKeyId)
    ).toEqual(['key-2', 'key-1']);
  });

  it('does not expose api key id when api key name is missing', () => {
    mocks.exportedConfig.accounts[0].cached_data.api_keys.push({
      id: 'key-without-name',
      name: '   ',
      group: 'default',
    });

    try {
      const bucketStart = Date.now() - 60_000;
      const bucketKey = buildBucketKey(
        bucketStart,
        'codex',
        'gpt-5.5',
        'site-1',
        'account-1',
        'key-without-name'
      );

      resetRoutingBuckets({
        [bucketKey]: {
          bucketKey,
          bucketStart,
          bucketSize: 'hour',
          cliType: 'codex',
          canonicalModel: 'gpt-5.5',
          siteId: 'site-1',
          accountId: 'account-1',
          apiKeyId: 'key-without-name',
          requestCount: 1,
          successCount: 1,
          failureCount: 0,
          neutralCount: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          statusCodeHistogram: { '200': 1 },
          latencyHistogram: {},
          firstByteHistogram: {},
          updatedAt: bucketStart,
        },
      });

      expect(getRouteObjectStats({ window: '24h', sortBy: 'requests' })[0]).toMatchObject({
        apiKeyId: 'key-without-name',
        apiKeyName: '未命名 Key',
      });
    } finally {
      mocks.exportedConfig.accounts[0].cached_data.api_keys =
        mocks.exportedConfig.accounts[0].cached_data.api_keys.filter(
          apiKey => apiKey.id !== 'key-without-name'
        );
    }
  });

  it('uses custom cli config name with default account and key labels', () => {
    const bucketStart = Date.now() - 60_000;
    const siteId = 'custom-cli-site-workbench';
    const accountId = 'custom-cli-account-workbench';
    const apiKeyId = 'custom-cli-key-workbench';
    const bucketKey = buildBucketKey(
      bucketStart,
      'codex',
      undefined,
      'gpt-5.5',
      siteId,
      accountId,
      apiKeyId
    );

    resetRoutingBuckets({
      [bucketKey]: {
        bucketKey,
        bucketStart,
        bucketSize: 'hour',
        cliType: 'codex',
        canonicalModel: 'gpt-5.5',
        siteId,
        accountId,
        apiKeyId,
        requestCount: 2,
        successCount: 2,
        failureCount: 0,
        neutralCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        statusCodeHistogram: { '200': 2 },
        latencyHistogram: {},
        firstByteHistogram: {},
        updatedAt: bucketStart,
      },
    });
    mocks.routingConfig.modelRegistry.sources = [
      {
        sourceKey: 'custom-cli-source',
        siteId,
        siteName: '自定义 CLI / Workbench 配置',
        accountId,
        accountName: '自定义 CLI',
        sourceType: 'customCli',
        originalModel: 'gpt-5.5',
        vendor: 'openai',
        availableApiKeys: [
          {
            apiKeyId,
            apiKeyName: 'Workbench 配置 Key',
            accountId,
            accountName: '自定义 CLI',
            group: 'custom-cli',
          },
        ],
        firstSeenAt: bucketStart,
        lastSeenAt: bucketStart,
      },
    ];

    expect(getRouteObjectStats({ window: '24h', sortBy: 'requests' })[0]).toMatchObject({
      siteName: 'Workbench 配置',
      accountName: '默认',
      apiKeyName: '默认',
    });
  });

  it('exposes the explicit api key name for multi-key custom cli routes', () => {
    const bucketStart = Date.now() - 60_000;
    const siteId = 'custom-cli-site-workbench';
    const accountId = 'custom-cli-account-workbench';
    const apiKeyId = 'custom-cli-key-workbench:key-explicit';
    const bucketKey = buildBucketKey(
      bucketStart,
      'codex',
      undefined,
      'gpt-5.5',
      siteId,
      accountId,
      apiKeyId
    );

    resetRoutingBuckets({
      [bucketKey]: {
        bucketKey,
        bucketStart,
        bucketSize: 'hour',
        cliType: 'codex',
        canonicalModel: 'gpt-5.5',
        siteId,
        accountId,
        apiKeyId,
        requestCount: 1,
        successCount: 1,
        failureCount: 0,
        neutralCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        statusCodeHistogram: { '200': 1 },
        latencyHistogram: {},
        firstByteHistogram: {},
        updatedAt: bucketStart,
      },
    });
    mocks.routingConfig.modelRegistry.sources = [
      {
        sourceKey: 'custom-cli-source',
        siteId,
        siteName: '自定义 CLI / Workbench 配置',
        accountId,
        accountName: '自定义 CLI',
        sourceType: 'customCli',
        originalModel: 'gpt-5.5',
        vendor: 'openai',
        availableApiKeys: [
          {
            apiKeyId,
            apiKeyName: '备用 Key',
            accountId,
            accountName: '自定义 CLI',
            group: 'custom-cli',
          },
        ],
        firstSeenAt: bucketStart,
        lastSeenAt: bucketStart,
      },
    ];

    expect(getRouteObjectStats({ window: '24h', sortBy: 'requests' })[0]).toMatchObject({
      siteName: 'Workbench 配置',
      accountName: '默认',
      apiKeyName: '备用 Key',
    });
  });

  it('merges duplicate custom cli route objects by display identity', () => {
    const bucketStart = Date.now() - 60_000;
    const firstSiteId = 'custom-cli-site-workbench-a';
    const firstAccountId = 'custom-cli-account-workbench-a';
    const firstApiKeyId = 'custom-cli-key-workbench-a';
    const secondSiteId = 'custom-cli-site-workbench-b';
    const secondAccountId = 'custom-cli-account-workbench-b';
    const secondApiKeyId = 'custom-cli-key-workbench-b';
    const firstBucketKey = buildBucketKey(
      bucketStart,
      'codex',
      undefined,
      'gpt-5.5',
      firstSiteId,
      firstAccountId,
      firstApiKeyId
    );
    const secondBucketKey = buildBucketKey(
      bucketStart,
      'codex',
      undefined,
      'gpt-4.1',
      secondSiteId,
      secondAccountId,
      secondApiKeyId
    );

    resetRoutingBuckets({
      [firstBucketKey]: {
        bucketKey: firstBucketKey,
        bucketStart,
        bucketSize: 'hour',
        cliType: 'codex',
        canonicalModel: 'gpt-5.5',
        siteId: firstSiteId,
        accountId: firstAccountId,
        apiKeyId: firstApiKeyId,
        requestCount: 2,
        successCount: 2,
        failureCount: 0,
        neutralCount: 0,
        promptTokens: 20,
        completionTokens: 10,
        totalTokens: 30,
        statusCodeHistogram: { '200': 2 },
        latencyHistogram: {},
        firstByteHistogram: {},
        updatedAt: bucketStart,
      },
      [secondBucketKey]: {
        bucketKey: secondBucketKey,
        bucketStart,
        bucketSize: 'hour',
        cliType: 'codex',
        canonicalModel: 'gpt-4.1',
        siteId: secondSiteId,
        accountId: secondAccountId,
        apiKeyId: secondApiKeyId,
        requestCount: 1,
        successCount: 0,
        failureCount: 1,
        neutralCount: 0,
        promptTokens: 7,
        completionTokens: 3,
        totalTokens: 10,
        statusCodeHistogram: { '503': 1 },
        latencyHistogram: {},
        firstByteHistogram: {},
        updatedAt: bucketStart + 1,
      },
    });
    mocks.routingConfig.modelRegistry.sources = [
      {
        sourceKey: 'custom-cli-source-a',
        siteId: firstSiteId,
        siteName: '自定义 CLI / Workbench 配置',
        accountId: firstAccountId,
        accountName: '自定义 CLI',
        sourceType: 'customCli',
        originalModel: 'gpt-5.5',
        vendor: 'openai',
        availableApiKeys: [
          {
            apiKeyId: firstApiKeyId,
            apiKeyName: 'Workbench 配置 Key',
            accountId: firstAccountId,
            accountName: '自定义 CLI',
            group: 'custom-cli',
          },
        ],
        firstSeenAt: bucketStart,
        lastSeenAt: bucketStart,
      },
      {
        sourceKey: 'custom-cli-source-b',
        siteId: secondSiteId,
        siteName: '自定义 CLI / Workbench 配置',
        accountId: secondAccountId,
        accountName: '自定义 CLI',
        sourceType: 'customCli',
        originalModel: 'gpt-4.1',
        vendor: 'google',
        availableApiKeys: [
          {
            apiKeyId: secondApiKeyId,
            apiKeyName: 'Workbench 配置 Key',
            accountId: secondAccountId,
            accountName: '自定义 CLI',
            group: 'custom-cli',
          },
        ],
        firstSeenAt: bucketStart,
        lastSeenAt: bucketStart + 1,
      },
    ];

    expect(getRouteObjectStats({ window: '24h', sortBy: 'successRate' })).toMatchObject([
      {
        siteName: 'Workbench 配置',
        accountName: '默认',
        apiKeyName: '默认',
        requestCount: 3,
        successCount: 2,
        failureCount: 1,
        successRate: 66.67,
        totalTokens: 40,
        lastUsedAt: bucketStart + 1,
      },
    ]);
  });
});
