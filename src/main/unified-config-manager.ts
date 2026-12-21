import { ConfigEntityService } from './config/config-entity-service';
import { DEFAULT_SETTINGS, DEFAULT_GROUP, UNAVAILABLE_GROUP } from './config/defaults';
import {
  normalizeCliConfigTargetProtocols,
  migrateLegacyRouteTargetProtocol,
} from './config/legacy-route-protocol';
import { AsyncLocalStorage } from 'node:async_hooks';
/**
 * 输入: FileSystem (文件系统), Electron app (应用路径), BackupManager (备份管理)
 * 输出: UnifiedConfig (统一配置), 配置操作方法, 账户 CRUD
 * 定位: 数据层 - 管理统一配置作为单一数据源，支持多账户存储与切换，并在加载时修复 legacy 默认账户缺失
 *
 * 多账户: accounts[] 存储 AccountCredential，站点不再持久化当前活跃账户
 * 迁移: v2 → v3 自动迁移，为已有站点创建默认账户
 *
 * 🔄 自引用: 当此文件变更时，更新:
 * - 本文件头注释
 * - src/main/FOLDER_INDEX.md
 * - PROJECT_INDEX.md
 */

/**
 * 统一配置管理器
 * 合并 ConfigManager 和 TokenStorage 为单一数据源
 */

import Logger from './utils/logger';
import {
  getApplicationStorage,
  readStorageText,
  compareVersions,
  type StorageDocuments,
} from './storage/application-storage';
import { writeTextFileAtomically } from './utils/atomic-json';
import * as fs from 'fs/promises';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { app } from 'electron';
import { backupManager } from './backup-manager';
import { notifyAppDataChanged } from './app-data-events';
import { runtimeCacheManager } from './runtime-cache-manager';
import { endpointTestStateService } from './endpoint-test-state-service';
import { routeStateManager } from './route-state-manager';

import { routeSessionActivityService } from './route-session-activity-service';
import { matchPattern } from './route-rule-engine';
import { normalizeModelAutoCollect } from '../shared/utils/routeModelGrouping';
import { encryptConfigFields, decryptConfigFields } from './config-field-crypto';
import type {
  UnifiedConfig,
  UnifiedSite,
  SiteGroup,
  Settings,
  SiteConfig,
  AccountCredential,
  DetectionCacheData,
  RuntimeCacheFile,
} from '../shared/types/site';
import {
  DEFAULT_RUNTIME_CACHE_FILE,
  generateSiteId,
  generateAccountId,
  mergeDetectionCacheData,
  splitDetectionCacheData,
} from '../shared/types/site';
import type {
  RoutingConfig,
  RouteClientRoutingConfig,
  GlobalModelRoute,
  RouteInstance,
  RouteInstanceUpdate,
  RouteRule,
  RouteChannelKey,
  RouteChannelStats,
  RouteEndpointCapabilityState,
  RoutePathState,
  RoutePathStateResetParams,
  RouteChannelHealth,
  RouteOutcome,
  RouteCliType,
  RouteModelRegistryConfig,
  RouteModelMappingOverride,
  RouteModelDisplayItem,
  RouteDisplayItemPriorityConfig,
  RouteModelVendor,
  RouteVendorPriorityConfig,
  RouteAnalyticsConfig,
  RouteAnalyticsBucket,
  RouteSessionExtractionRule,
  RouteSessionOverride,
  RouteSourceProtocol,
} from '../shared/types/route-proxy';
import {
  normalizeRouteSessionOverride,
  normalizeRouteSessionRule,
  updateRouteInstance,
} from './route-session-service';
import {
  BUILTIN_CLI_TYPES,
  CLI_TARGET_PROTOCOLS,
  DEFAULT_CLI_CONFIG,
  normalizeCliTargetProtocol,
  normalizeCliUpstreamProtocolsWithDefault,
  type CliTargetProtocol,
} from '../shared/types/cli-config';
import {
  DEFAULT_ROUTING_CONFIG,
  normalizeRouteClientRoutingConfig,
  normalizeGlobalModelRoute,
  DEFAULT_ANALYTICS_CONFIG,
  DEFAULT_MODEL_REGISTRY_CONFIG,
  DEFAULT_ROUTE_SESSION_ROUTING_CONFIG,
  ROUTE_SESSION_AUTO_ARCHIVE_MAX_IDLE_HOURS,
  ROUTE_SOURCE_PROTOCOLS,
  buildRouteEndpointCapabilityKey,
  buildStatsKey,
  buildRoutePathStateKey,
  buildBucketKey,
  normalizeRouteCliSelection,
  normalizeRouteThinkingEffortSelections,
  normalizeRouteRuntimeConfig,
  normalizeRouteBodyLimit,
  type RouteThinkingEffort,
} from '../shared/types/route-proxy';

const CONFIG_VERSION = '3.0.6';
const CONFIG_READ_RETRY_DELAYS_MS = [50, 100, 200, 400];

const AUTO_CLI_MODEL_ROUTE_RULE_PRIORITY = 0;
const LEGACY_ROUTE_REDIRECTION_EXAMPLE_CANONICAL_NAME = 'claude-opus-4-6';
const LEGACY_ROUTE_REDIRECTION_EXAMPLE_AUTO_RULE_ID = 'auto-cli-model-claudeCode-claude-opus-4-6';
const ROUTE_CLI_TYPES: RouteCliType[] = [...BUILTIN_CLI_TYPES];

function normalizeRouteCliSelections(
  selections: Partial<Record<RouteCliType, string | null>> | null | undefined,
  entries: RouteModelRegistryConfig['entries']
): Record<RouteCliType, string | null> {
  return Object.fromEntries(
    ROUTE_CLI_TYPES.map(cliType => [
      cliType,
      normalizeRouteCliSelection(selections?.[cliType], entries),
    ])
  ) as Record<RouteCliType, string | null>;
}

type ReadConfigResult = {
  config: UnifiedConfig;
  runtimeCache: RuntimeCacheFile;
  needsSave: boolean;
  repairedLegacyAccounts: number;
  migratedManagedSiteLegacyAuth: number;
};

function normalizePriorityValue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }

  return Math.max(0, Math.round(value));
}

const ROUTE_PRIORITY_HIT_RESET_SUPPRESSION_MS = 5 * 60 * 1000;

function normalizePriorityRecord(
  value: Record<string, number> | null | undefined
): Record<string, number> {
  if (!value) {
    return {};
  }

  const normalizedEntries = Object.entries(value)
    .map(([key, priority]) => [key.trim(), normalizePriorityValue(priority)] as const)
    .filter(
      (entry): entry is readonly [string, number] => entry[0].length > 0 && entry[1] !== null
    );

  return Object.fromEntries(normalizedEntries);
}

function normalizeStringList(value: string[] | null | undefined): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return Array.from(
    new Set(value.map(item => String(item).trim()).filter(item => item.length > 0))
  );
}

function normalizeTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function arePriorityRecordsEqual(
  left: Record<string, number>,
  right: Record<string, number>
): boolean {
  const leftEntries = Object.entries(left).sort(([leftKey], [rightKey]) =>
    leftKey.localeCompare(rightKey)
  );
  const rightEntries = Object.entries(right).sort(([leftKey], [rightKey]) =>
    leftKey.localeCompare(rightKey)
  );

  return (
    leftEntries.length === rightEntries.length &&
    leftEntries.every(
      ([key, value], index) =>
        rightEntries[index]?.[0] === key && rightEntries[index]?.[1] === value
    )
  );
}

function areStringSetsEqual(left: string[] | undefined, right: string[] | undefined): boolean {
  const leftValues = normalizeStringList(left).sort();
  const rightValues = normalizeStringList(right).sort();
  return (
    leftValues.length === rightValues.length &&
    leftValues.every((value, index) => rightValues[index] === value)
  );
}

function snapshotAccountRouteSettings(accounts: readonly AccountCredential[]): string {
  return JSON.stringify(
    accounts.map(account => ({
      id: account.id,
      routeTargetProtocol: account.routeTargetProtocol,
      routeTargetProtocolNeedsConfirmation: account.routeTargetProtocolNeedsConfirmation,
      routeAuthScheme: account.routeAuthScheme,
      supportedProtocols: account.supportedProtocols,
    }))
  );
}

function buildAutoProtocolModelRouteRuleId(
  sourceProtocol: RouteSourceProtocol,
  canonicalModel: string
): string {
  const modelSlug =
    canonicalModel
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80) || 'model';
  return `auto-protocol-model-${sourceProtocol}-${modelSlug}`;
}

function routePatternMatchesModel(rule: RouteRule, canonicalModel: string): boolean {
  if (!canonicalModel || !rule.pattern) {
    return false;
  }

  if (rule.pattern === '*') {
    return true;
  }

  return matchPattern(canonicalModel, rule.pattern, rule.patternType);
}

function routeRuleMatchesProtocolModel(
  rule: RouteRule,
  sourceProtocol: RouteSourceProtocol,
  canonicalModel: string
): boolean {
  return (
    rule.enabled &&
    rule.sourceProtocol === sourceProtocol &&
    routePatternMatchesModel(rule, canonicalModel)
  );
}

function normalizeVendorPriorityConfig(
  value: RouteVendorPriorityConfig | null | undefined
): RouteVendorPriorityConfig {
  return {
    sitePriorities: normalizePriorityRecord(value?.sitePriorities),
    apiKeyPriorities: normalizePriorityRecord(value?.apiKeyPriorities),
  };
}

function normalizeDisplayItemPriorityConfig(
  value: RouteDisplayItemPriorityConfig | null | undefined
): RouteDisplayItemPriorityConfig {
  const disabledSiteIds = normalizeStringList(value?.disabledSiteIds);
  const disabledApiKeyPriorityKeys = normalizeStringList(value?.disabledApiKeyPriorityKeys);

  return {
    sitePriorities: normalizePriorityRecord(value?.sitePriorities),
    apiKeyPriorities: normalizePriorityRecord(value?.apiKeyPriorities),
    ...(disabledSiteIds.length > 0 ? { disabledSiteIds } : {}),
    ...(disabledApiKeyPriorityKeys.length > 0 ? { disabledApiKeyPriorityKeys } : {}),
    ...(normalizeTimestamp(value?.affinityInvalidatedAt)
      ? { affinityInvalidatedAt: normalizeTimestamp(value?.affinityInvalidatedAt) }
      : {}),
  };
}

function hasSameRoutingPriorityConfig(
  left: RouteDisplayItemPriorityConfig,
  right: RouteDisplayItemPriorityConfig
): boolean {
  return (
    arePriorityRecordsEqual(left.sitePriorities, right.sitePriorities) &&
    arePriorityRecordsEqual(left.apiKeyPriorities, right.apiKeyPriorities) &&
    areStringSetsEqual(left.disabledSiteIds, right.disabledSiteIds) &&
    areStringSetsEqual(left.disabledApiKeyPriorityKeys, right.disabledApiKeyPriorityKeys)
  );
}

function nextAffinityInvalidationBoundary(current: number | undefined, now: number): number {
  return Math.max(now, (current ?? 0) + 1);
}

function normalizeRouteModelDisplayItem(displayItem: RouteModelDisplayItem): RouteModelDisplayItem {
  const runtimeConfig = displayItem.runtimeConfig
    ? normalizeRouteRuntimeConfig(displayItem.runtimeConfig)
    : undefined;

  return {
    ...displayItem,
    canonicalName: displayItem.canonicalName.trim(),
    autoCollect: normalizeModelAutoCollect(displayItem.autoCollect),
    sourceKeys: Array.from(
      new Set(
        (displayItem.sourceKeys || [])
          .map(sourceKey => sourceKey.trim())
          .filter((sourceKey): sourceKey is string => sourceKey.length > 0)
      )
    ),
    originalModelOrder: Array.from(
      new Set(
        (displayItem.originalModelOrder || [])
          .map(model => model.trim())
          .filter((model): model is string => model.length > 0)
      )
    ),
    priorityConfig: normalizeDisplayItemPriorityConfig(displayItem.priorityConfig),
    ...(runtimeConfig ? { runtimeConfig } : {}),
  };
}

function shouldReplaceDisplayItem(
  current: RouteModelDisplayItem,
  candidate: RouteModelDisplayItem
): boolean {
  if (current.mode !== candidate.mode) {
    return current.mode !== 'manual' && candidate.mode === 'manual';
  }

  if (current.updatedAt !== candidate.updatedAt) {
    return candidate.updatedAt > current.updatedAt;
  }

  if (current.createdAt !== candidate.createdAt) {
    return candidate.createdAt > current.createdAt;
  }

  return candidate.id.localeCompare(current.id) < 0;
}

function normalizeRouteModelDisplayItems(items: RouteModelDisplayItem[]): RouteModelDisplayItem[] {
  const deduped = new Map<string, RouteModelDisplayItem>();

  for (const item of items) {
    const normalizedItem = normalizeRouteModelDisplayItem(item);
    if (
      !normalizedItem.canonicalName ||
      (normalizedItem.sourceKeys.length === 0 && !normalizedItem.autoCollect)
    ) {
      continue;
    }
    if (normalizedItem.mode !== 'manual') {
      continue;
    }

    const existing = deduped.get(normalizedItem.canonicalName);
    if (!existing || shouldReplaceDisplayItem(existing, normalizedItem)) {
      deduped.set(normalizedItem.canonicalName, normalizedItem);
    }
  }

  return Array.from(deduped.values()).sort((left, right) => left.createdAt - right.createdAt);
}

export class UnifiedConfigManager {
  private readonly entities = new ConfigEntityService({
    current: () => this.config,
    load: () => this.loadConfig(),
    save: () => this.saveConfig(),
    mutate: operation => this.mutateConfig(operation),
    notify: delay => this.notifySiteConfigChanged(delay),
    afterCommit: operation => this.afterStableCommit(operation),
  });
  private configPath: string;
  private committedConfig: UnifiedConfig | null = null;
  private readonly mutationContext = new AsyncLocalStorage<{
    config: UnifiedConfig | null;
    dirty: boolean;
    notify: boolean;
    open: boolean;
    afterCommit: Array<() => Promise<unknown>>;
    documents: StorageDocuments;
  }>();
  private mutationQueue: Promise<void> = Promise.resolve();

  private get config(): UnifiedConfig | null {
    const context = this.mutationContext.getStore();
    return context?.open ? context.config : this.committedConfig;
  }
  private set config(value: UnifiedConfig | null) {
    const context = this.mutationContext.getStore();
    if (context?.open) context.config = value;
    else this.committedConfig = value;
  }

  async mutateConfig<T>(operation: () => Promise<T>): Promise<T> {
    const storage = getApplicationStorage();
    if (!storage || this.mutationContext.getStore()?.open) return operation();
    const run = async () => {
      const version = storage.coordinator.version('app-config');
      const siteCaches = new Map(
        this.committedConfig?.sites.map(site => [site.id, site.cached_data])
      );
      const accountCaches = new Map(
        this.committedConfig?.accounts.map(account => [account.id, account.cached_data])
      );
      const draft = this.committedConfig
        ? structuredClone(this.createPersistableConfig(this.committedConfig))
        : null;
      const runtimeKeys = [
        'stats',
        'health',
        'routePathStates',
        'routeEndpointCapabilities',
        'endpointTests',
      ] as const;
      if (draft?.routing && this.committedConfig?.routing) {
        for (const key of runtimeKeys)
          Object.assign(draft.routing, {
            [key]: structuredClone(this.committedConfig.routing[key]),
          });
        draft.routing.analytics.buckets = this.committedConfig.routing.analytics.buckets;
        draft.routing.modelRegistry.sources = this.committedConfig.routing.modelRegistry.sources;
        draft.routing.modelRegistry.entries = this.committedConfig.routing.modelRegistry.entries;
        for (const instance of Object.values(draft.routing.sessionRouting?.instances ?? {}))
          instance.lastRequestAt =
            this.committedConfig.routing.sessionRouting?.instances[instance.id]?.lastRequestAt;
      }
      if (draft && this.committedConfig) {
        for (const site of draft.sites) site.cached_data = siteCaches.get(site.id);
        for (const account of draft.accounts) account.cached_data = accountCaches.get(account.id);
      }
      const context = {
        config: draft,
        dirty: false,
        notify: false,
        open: true,
        afterCommit: [] as Array<() => Promise<unknown>>,
        documents: {} as StorageDocuments,
      };
      const runtimeBefore = new Map(
        runtimeKeys.map(key => [key, JSON.stringify(context.config?.routing?.[key])])
      );
      try {
        return await this.mutationContext.run(context, async () => {
          const result = await operation();
          if (context.dirty && context.config) {
            const siteIds = new Set(context.config.sites.map(site => site.id));
            const accountIds = new Set(context.config.accounts.map(account => account.id));
            const removedSites = new Set(
              this.committedConfig?.sites.filter(site => !siteIds.has(site.id)).map(site => site.id)
            );
            const removedAccounts = new Set(
              this.committedConfig?.accounts
                .filter(account => !accountIds.has(account.id))
                .map(account => account.id)
            );
            for (const rule of context.config.routing?.rules ?? []) {
              for (const [key, removed] of [
                ['allowedSiteIds', removedSites],
                ['allowedAccountIds', removedAccounts],
              ] as const) {
                const previous = rule[key];
                if (previous?.some(id => removed.has(id))) {
                  rule[key] = previous.filter(id => !removed.has(id));
                  if (!rule[key]!.length) rule.enabled = false;
                }
              }
            }
            const persisted = this.createPersistableConfig(context.config);
            const changed =
              JSON.stringify(persisted) !==
              JSON.stringify(
                this.committedConfig ? this.createPersistableConfig(this.committedConfig) : null
              );
            if (changed) persisted.last_updated = Date.now();
            await storage.commitDocument(
              'stable-config',
              'app-config',
              version,
              persisted,
              context.documents,
              changed
            );
            const latest = this.committedConfig;
            // Runtime requests may complete while a stable draft is being prepared.
            if (latest?.routing && context.config.routing) {
              for (const key of runtimeKeys) {
                if (JSON.stringify(context.config.routing[key]) === runtimeBefore.get(key)) {
                  Object.assign(context.config.routing, { [key]: latest.routing[key] });
                }
              }
            }
            const latestSites = new Map(latest?.sites.map(site => [site.id, site]));
            const latestAccounts = new Map(latest?.accounts.map(account => [account.id, account]));
            for (const site of context.config.sites) {
              if (site.cached_data === siteCaches.get(site.id) && latestSites.has(site.id))
                site.cached_data = latestSites.get(site.id)!.cached_data;
            }
            for (const account of context.config.accounts) {
              if (
                account.cached_data === accountCaches.get(account.id) &&
                latestAccounts.has(account.id)
              )
                account.cached_data = latestAccounts.get(account.id)!.cached_data;
            }
            this.committedConfig = context.config;
            for (const action of context.afterCommit) {
              try {
                await action();
              } catch (error) {
                Logger.warn('Post-commit state cleanup failed', error);
              }
            }
            if (context.notify) notifyAppDataChanged('site-config', 120);
          }
          return result;
        });
      } finally {
        context.open = false;
      }
    };
    const pending = this.mutationQueue.then(run);
    this.mutationQueue = pending.then(
      () => undefined,
      () => undefined
    );
    return pending;
  }

  constructor() {
    const userDataPath = app.getPath('userData');
    this.configPath = path.join(userDataPath, 'config.json');
    Logger.info(`📁 [UnifiedConfigManager] 配置文件路径: ${this.configPath}`);
  }

  private async afterStableCommit(operation: () => Promise<unknown>): Promise<void> {
    const context = this.mutationContext.getStore();
    if (context?.open) {
      context.afterCommit.push(operation);
      return;
    }
    await operation();
  }

  getConfigPath(): string {
    return this.configPath;
  }

  async prepareLegacyDocuments(documents: StorageDocuments): Promise<StorageDocuments> {
    if (documents['config-file-profiles']) {
      const { prepareConfigFileProfiles } = await import('./config-file-profile-service');
      documents['config-file-profiles'] = prepareConfigFileProfiles(
        documents['config-file-profiles']
      );
    }
    if (documents['custom-cli-configs']) {
      const { prepareCustomCliConfigs } = await import('./custom-cli-config-service');
      documents['custom-cli-configs'] = prepareCustomCliConfigs(documents['custom-cli-configs']);
    }
    let config = structuredClone(
      documents['stable-config'] ?? this.createDefaultConfig()
    ) as UnifiedConfig;
    this.assertConfigShape(config, 'legacy configuration');
    if (config.version && compareVersions(config.version, CONFIG_VERSION) > 0)
      throw new Error('Unsupported future configuration version');
    config.accounts ??= [];
    config = decryptConfigFields(config);
    if (!config.version || config.version.startsWith('2.')) config = await this.migrateToV3(config);
    if (compareVersions(config.version, CONFIG_VERSION) < 0)
      config = await this.migrateToV306(config);
    this.repairLegacySiteAccounts(config);
    this.migrateManagedSiteLegacyAuthToAccounts(config);
    this.migrateCanonicalRouteRules(config);
    this.cleanupLegacyOpenCodeRouteProtocol(config);
    this.cleanupLegacyRouteRedirectionExample(config);
    config = this.normalizeConfig(config);
    const runtimeCache = this.createRuntimeCacheSnapshot(
      documents['runtime-detection-cache'] as RuntimeCacheFile | undefined
    );
    this.extractLegacyRuntimeCache(config, runtimeCache);
    const routing = config.routing!;
    routeStateManager.applySnapshotToRouting(routing, {
      runtime: {
        version: '1',
        stats: {},
        routePathStates: {},
        routeEndpointCapabilities: {},
        health: {},
        last_updated: 0,
        ...documents['route-runtime-state'],
      },
      analytics: {
        version: '1',
        buckets: {},
        last_updated: 0,
        ...documents['route-analytics-state'],
      },
      modelSources: {
        version: '1',
        sources: [],
        last_updated: 0,
        ...documents['model-registry-source-state'],
      },
    });
    routing.endpointTests = {
      ...documents['route-endpoint-test-state']?.targets,
      ...routing.endpointTests,
    };
    const instances = { ...documents['route-session-activity']?.instances };
    for (const instance of Object.values(routing.sessionRouting?.instances ?? {})) {
      if (
        instance.profileId &&
        instance.lastRequestAt &&
        instance.lastRequestAt > (instances[instance.id]?.lastRequestAt ?? 0)
      ) {
        instances[instance.id] = {
          instanceId: instance.id,
          profileId: instance.profileId,
          lastRequestAt: instance.lastRequestAt,
        };
      }
    }
    this.cleanupLegacyCliCompatibility(config);
    return {
      ...documents,
      'stable-config': this.createPersistableConfig(config),
      'runtime-detection-cache': runtimeCache,
      'route-runtime-state': {
        version: '1',
        stats: routing.stats,
        routePathStates: routing.routePathStates,
        routeEndpointCapabilities: routing.routeEndpointCapabilities ?? {},
        health: routing.health,
        last_updated: 0,
      },
      'route-analytics-state': {
        version: '1',
        buckets: routing.analytics.buckets,
        last_updated: 0,
      },
      'model-registry-source-state': {
        version: '1',
        sources: routing.modelRegistry.sources,
        entries: routing.modelRegistry.entries,
        last_updated: 0,
      },
      'route-endpoint-test-state': {
        version: '1',
        targets: routing.endpointTests,
        last_updated: 0,
      },
      'route-session-activity': { version: '1', instances, lastUpdated: 0 },
    };
  }

  /**
   * 加载配置
   */
  /**
   * 返回已加载的配置，未加载则按需加载。
   * 与 loadConfig 的区别：loadConfig 会强制从磁盘重读并替换整个内存对象
   * （包括代理正在读写的 routing.stats 等运行态），调用方应只在
   * WebDAV 备份恢复等确实需要重载磁盘的场景使用 loadConfig。
   */
  async getConfig(): Promise<UnifiedConfig> {
    if (!this.config) {
      return this.loadConfig();
    }
    return this.config;
  }

  async loadConfig(): Promise<UnifiedConfig> {
    if (getApplicationStorage()) runtimeCacheManager.invalidate();
    let loadError: any = null;

    try {
      const {
        config,
        runtimeCache,
        needsSave,
        repairedLegacyAccounts,
        migratedManagedSiteLegacyAuth,
      } = await this.readConfigFromPathWithRetries(this.configPath);
      this.config = config;
      runtimeCacheManager.setCache(runtimeCache);
      if (needsSave) {
        Logger.info(
          `💾 [UnifiedConfigManager] 加载时检测到配置迁移/修复，准备持久化（补建默认账户 ${repairedLegacyAccounts} 个，迁移站点级认证 ${migratedManagedSiteLegacyAuth} 个）`
        );
        await this.saveConfig();
      }
      await routeSessionActivityService.hydrate(this.config.routing?.sessionRouting);
      Logger.info(
        `✅ [UnifiedConfigManager] 加载配置成功，${this.config.sites.length} 个站点，${this.config.accounts.length} 个账户`
      );
      return this.config;
    } catch (error: any) {
      if (getApplicationStorage()) throw error;
      loadError = error;
      if (error.code !== 'ENOENT') {
        Logger.error('❌ [UnifiedConfigManager] 加载配置失败:', error.message);
      } else {
        Logger.warn(`⚠️ [UnifiedConfigManager] 配置文件不存在: ${this.configPath}`);
      }
    }

    const recoveredConfig = await this.tryRestoreFromBackup();
    if (recoveredConfig) {
      this.config = recoveredConfig.config;
      runtimeCacheManager.setCache(recoveredConfig.runtimeCache);
      if (recoveredConfig.needsSave) {
        await this.saveConfig();
      }
      await routeSessionActivityService.hydrate(this.config.routing?.sessionRouting);
      Logger.warn(
        `♻️ [UnifiedConfigManager] 已从备份恢复配置，${this.config.sites.length} 个站点，${this.config.accounts.length} 个账户`
      );
      return this.config;
    }

    if (loadError?.code !== 'ENOENT') {
      await this.preserveCorruptedConfig();
    }

    Logger.info('📝 [UnifiedConfigManager] 创建默认配置...');
    this.config = this.createDefaultConfig();
    runtimeCacheManager.setCache(this.createEmptyRuntimeCache());
    await this.saveConfig();
    await routeSessionActivityService.hydrate(this.config.routing?.sessionRouting);
    return this.config;
  }

  /**
   * 从指定路径读取并规范化配置
   */
  private async readConfigFromPathWithRetries(configPath: string): Promise<ReadConfigResult> {
    let lastError: any = null;

    for (let attempt = 0; attempt <= CONFIG_READ_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await this.readConfigFromPath(configPath);
      } catch (error: any) {
        lastError = error;
        if (!this.shouldRetryConfigReadError(error)) {
          throw error;
        }

        const retryDelay = CONFIG_READ_RETRY_DELAYS_MS[attempt];
        if (retryDelay === undefined) {
          break;
        }

        Logger.warn(
          `⚠️ [UnifiedConfigManager] 配置读取失败，${retryDelay}ms 后重试 (${attempt + 1}/${CONFIG_READ_RETRY_DELAYS_MS.length}): ${error?.message || error}`
        );
        await this.delay(retryDelay);
      }
    }

    throw lastError;
  }

  private shouldRetryConfigReadError(error: any): boolean {
    return error?.code !== 'ENOENT';
  }

  private async delay(ms: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * 从指定路径读取并规范化配置
   */
  private async readConfigFromPath(configPath: string): Promise<ReadConfigResult> {
    const data = await readStorageText(configPath);
    const parsed = JSON.parse(data);
    if (parsed.version && compareVersions(parsed.version, CONFIG_VERSION) > 0)
      throw new Error('Unsupported future configuration version');

    this.assertConfigShape(parsed, configPath);

    // 解密敏感字段
    let config: UnifiedConfig = decryptConfigFields(parsed);
    let needsSave = false;

    // 配置版本迁移
    const currentVersion = config.version || 'unknown';
    if (currentVersion !== CONFIG_VERSION) {
      // v2 → v3 迁移
      if (!config.version || config.version.startsWith('2.')) {
        config = await this.migrateToV3(config);
        needsSave = true;
      }

      // v3.0.5 或更早 → v3.0.6 迁移
      if (config.version && compareVersions(config.version, CONFIG_VERSION) < 0) {
        config = await this.migrateToV306(config);
        needsSave = true;
      }

      // 如果版本仍不匹配，强制更新版本号
      if (config.version !== CONFIG_VERSION) {
        Logger.warn(
          `⚠️ [UnifiedConfigManager] 配置版本不匹配: ${config.version} → ${CONFIG_VERSION}，强制更新`
        );
        config.version = CONFIG_VERSION;
        needsSave = true;
      }
    }

    const repairedLegacyAccounts = this.repairLegacySiteAccounts(config);
    if (repairedLegacyAccounts > 0) {
      needsSave = true;
    }

    const migratedManagedSiteLegacyAuth = this.migrateManagedSiteLegacyAuthToAccounts(config);
    if (migratedManagedSiteLegacyAuth > 0) {
      needsSave = true;
    }

    if (this.migrateCanonicalRouteRules(config) > 0) {
      needsSave = true;
    }

    const runtimeCache = this.createRuntimeCacheSnapshot(
      runtimeCacheManager.exportCacheSync() || (await runtimeCacheManager.loadCache())
    );
    if (this.cleanupLegacyOpenCodeRouteProtocol(config)) {
      needsSave = true;
    }
    if (this.cleanupLegacyRouteRedirectionExample(config)) {
      needsSave = true;
    }
    const accountRouteSettingsBefore = snapshotAccountRouteSettings(config.accounts || []);
    config = this.normalizeConfig(config);
    if (snapshotAccountRouteSettings(config.accounts) !== accountRouteSettingsBefore) {
      needsSave = true;
    }
    const [routeStateSnapshot, endpointTests] = await Promise.all([
      routeStateManager.loadSnapshot(),
      endpointTestStateService.loadTargets(config.routing!.endpointTests),
    ]);
    const hasRouteRuntimePayload = this.hasPersistedRouteRuntimePayload(config);
    routeStateManager.applySnapshotToRouting(config.routing!, routeStateSnapshot);
    config.routing!.endpointTests = endpointTests;
    if (hasRouteRuntimePayload) {
      needsSave = true;
    }
    if (this.extractLegacyRuntimeCache(config, runtimeCache)) {
      needsSave = true;
    }
    const hydratedConfig = this.applyRuntimeCacheToConfig(config, runtimeCache);
    if (this.cleanupLegacyCliCompatibility(hydratedConfig)) {
      needsSave = true;
    }

    return {
      config: hydratedConfig,
      runtimeCache,
      needsSave,
      repairedLegacyAccounts,
      migratedManagedSiteLegacyAuth,
    };
  }

  /**
   * 校验配置文件根结构，避免将损坏文件静默规范化为空配置
   */
  private assertConfigShape(config: any, configPath: string): void {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error(`配置文件根对象无效: ${configPath}`);
    }

    if (!Array.isArray(config.sites)) {
      throw new Error(`配置文件缺少有效的 sites 数组: ${configPath}`);
    }
  }

  /**
   * 尝试从最近的有效备份恢复
   */
  private async tryRestoreFromBackup(): Promise<ReadConfigResult | null> {
    const backups = backupManager.listBackups();

    for (const backup of backups) {
      try {
        await backupManager.readConfigFromBackup?.(backup.path);
        const restored = await backupManager.restoreFromBackup(backup.filename, this.configPath);

        if (!restored) {
          Logger.warn(
            `⚠️ [UnifiedConfigManager] 恢复备份失败，继续尝试更早备份: ${backup.filename}`
          );
          continue;
        }

        const recovered = await this.readConfigFromPath(this.configPath);
        Logger.warn(`♻️ [UnifiedConfigManager] 使用备份恢复配置: ${backup.filename}`);
        return recovered;
      } catch (error: any) {
        Logger.warn(
          `⚠️ [UnifiedConfigManager] 跳过无效备份 ${backup.filename}: ${error?.message || error}`
        );
      }
    }

    return null;
  }

  /**
   * 保留损坏配置副本，避免空配置覆盖现场
   */
  private async preserveCorruptedConfig(): Promise<void> {
    try {
      await fs.access(this.configPath);
    } catch {
      return;
    }

    const ext = path.extname(this.configPath);
    const base = this.configPath.slice(0, this.configPath.length - ext.length);
    const corruptedPath = `${base}.corrupted.${Date.now()}${ext}`;

    try {
      await fs.rename(this.configPath, corruptedPath);
      Logger.warn(`🧯 [UnifiedConfigManager] 已保留损坏配置副本: ${corruptedPath}`);
    } catch (error: any) {
      Logger.warn(`⚠️ [UnifiedConfigManager] 保留损坏配置副本失败: ${error.message}`);
    }
  }

  private createEmptyRuntimeCache(): RuntimeCacheFile {
    return {
      ...DEFAULT_RUNTIME_CACHE_FILE,
      site_shared_by_site_id: {},
      site_runtime_by_site_id: {},
      account_runtime_by_account_id: {},
      site_daily_snapshots_by_site_id: {},
      last_updated: 0,
    };
  }

  private createRuntimeCacheSnapshot(cache?: RuntimeCacheFile | null): RuntimeCacheFile {
    return {
      version: cache?.version || DEFAULT_RUNTIME_CACHE_FILE.version,
      site_shared_by_site_id: { ...(cache?.site_shared_by_site_id || {}) },
      site_runtime_by_site_id: { ...(cache?.site_runtime_by_site_id || {}) },
      account_runtime_by_account_id: { ...(cache?.account_runtime_by_account_id || {}) },
      site_daily_snapshots_by_site_id: { ...(cache?.site_daily_snapshots_by_site_id || {}) },
      last_updated: cache?.last_updated || 0,
    };
  }

  private mergeDefinedCache<T extends object>(current?: T, incoming?: T): T | undefined {
    if (!current && !incoming) {
      return undefined;
    }

    // 如果只有一个有值，直接返回那个
    if (!current) {
      return incoming;
    }
    if (!incoming) {
      return current;
    }

    // 两个都有值，合并
    const merged: Record<string, unknown> = {
      ...((current || {}) as Record<string, unknown>),
    };
    for (const [key, value] of Object.entries((incoming || {}) as Record<string, unknown>)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }

    return merged as T;
  }

  private applyRuntimeCacheToConfig(
    config: UnifiedConfig,
    runtimeCache: RuntimeCacheFile
  ): UnifiedConfig {
    config.sites = config.sites.map(site => ({
      ...site,
      cached_data: this.mergeDefinedCache(
        mergeDetectionCacheData(
          runtimeCache.site_shared_by_site_id[site.id],
          runtimeCache.site_runtime_by_site_id[site.id]
        ),
        site.cached_data
      ),
    }));

    config.accounts = config.accounts.map(account => {
      const hydratedFromRuntime = mergeDetectionCacheData(
        runtimeCache.site_shared_by_site_id[account.site_id],
        runtimeCache.account_runtime_by_account_id[account.id]
      );
      const merged = this.mergeDefinedCache(hydratedFromRuntime, account.cached_data);

      return {
        ...account,
        // 如果合并结果为空但原始账户有 cached_data，保留原始值
        cached_data: merged || account.cached_data,
      };
    });

    return config;
  }

  private extractLegacyRuntimeCache(
    config: UnifiedConfig,
    runtimeCache: RuntimeCacheFile
  ): boolean {
    let changed = false;
    const siteIdsWithAccounts = new Set(config.accounts.map(account => account.site_id));

    for (const site of config.sites) {
      if (!site.cached_data) {
        continue;
      }

      const { shared, runtime } = splitDetectionCacheData(site.cached_data);
      if (shared) {
        runtimeCache.site_shared_by_site_id[site.id] = this.mergeDefinedCache(
          runtimeCache.site_shared_by_site_id[site.id],
          shared
        )!;
        changed = true;
      }
      if (!siteIdsWithAccounts.has(site.id) && runtime) {
        runtimeCache.site_runtime_by_site_id[site.id] = this.mergeDefinedCache(
          runtimeCache.site_runtime_by_site_id[site.id],
          runtime
        )!;
        changed = true;
      }
    }

    for (const account of config.accounts) {
      if (!account.cached_data) {
        continue;
      }

      const { shared, runtime } = splitDetectionCacheData(account.cached_data);
      if (shared) {
        runtimeCache.site_shared_by_site_id[account.site_id] = this.mergeDefinedCache(
          runtimeCache.site_shared_by_site_id[account.site_id],
          shared
        )!;
        changed = true;
      }
      if (runtime) {
        runtimeCache.account_runtime_by_account_id[account.id] = this.mergeDefinedCache(
          runtimeCache.account_runtime_by_account_id[account.id],
          runtime
        )!;
        changed = true;
      }
    }

    return changed;
  }

  private syncRuntimeCacheFromConfig(config: UnifiedConfig): RuntimeCacheFile {
    const currentCache = this.createRuntimeCacheSnapshot(runtimeCacheManager.exportCacheSync());
    const runtimeCache = this.createEmptyRuntimeCache();
    runtimeCache.site_daily_snapshots_by_site_id = {
      ...currentCache.site_daily_snapshots_by_site_id,
    };

    for (const site of config.sites) {
      const { shared, runtime } = splitDetectionCacheData(site.cached_data);
      if (shared) {
        runtimeCache.site_shared_by_site_id[site.id] = this.mergeDefinedCache(
          runtimeCache.site_shared_by_site_id[site.id],
          shared
        )!;
      }
      if (runtime && !config.accounts.some(account => account.site_id === site.id)) {
        runtimeCache.site_runtime_by_site_id[site.id] = runtime;
      }
    }

    for (const account of config.accounts) {
      const { shared, runtime } = splitDetectionCacheData(account.cached_data);
      if (shared) {
        runtimeCache.site_shared_by_site_id[account.site_id] = this.mergeDefinedCache(
          runtimeCache.site_shared_by_site_id[account.site_id],
          shared
        )!;
      }
      if (runtime) {
        runtimeCache.account_runtime_by_account_id[account.id] = runtime;
      }
    }

    runtimeCache.last_updated = Date.now();
    return runtimeCache;
  }

  private createPersistableConfig(config: UnifiedConfig): UnifiedConfig {
    return {
      ...config,
      version: CONFIG_VERSION,
      sites: config.sites.map(site => {
        const siteCopy: UnifiedSite = { ...site };
        delete siteCopy.cached_data;
        return siteCopy;
      }),
      accounts: config.accounts.map(account => {
        const accountCopy = { ...account } as AccountCredential & { status?: unknown };
        delete accountCopy.status;
        delete accountCopy.cached_data;
        return accountCopy;
      }),
      routing: config.routing
        ? {
            ...config.routing,
            storageVersion: undefined,
            rules: config.routing.rules.map(({ storageVersion: _version, ...rule }) => rule),
            sessionRouting: config.routing.sessionRouting
              ? {
                  ...config.routing.sessionRouting,
                  instances: Object.fromEntries(
                    Object.entries(config.routing.sessionRouting.instances || {}).map(
                      ([instanceId, instance]) => {
                        const persistableInstance = { ...instance };
                        delete persistableInstance.lastRequestAt;
                        return [instanceId, persistableInstance];
                      }
                    )
                  ),
                }
              : undefined,
            stats: {},
            routePathStates: {},
            routeEndpointCapabilities: {},
            health: {},
            modelRegistry: {
              ...config.routing.modelRegistry,
              storageVersion: undefined,
              displayItems: config.routing.modelRegistry.displayItems.map(
                ({ storageVersion: _version, ...item }) => item
              ),
              sources: [],
              entries: {},
              lastAggregatedAt: undefined,
            },
            endpointTests: {},
            analytics: {
              config: { ...config.routing.analytics.config },
              buckets: {},
            },
          }
        : undefined,
    };
  }

  private hasPersistedRouteRuntimePayload(config: UnifiedConfig): boolean {
    const routing = config.routing;
    if (!routing) {
      return false;
    }

    return (
      Object.keys(routing.stats || {}).length > 0 ||
      Object.keys(routing.routePathStates || {}).length > 0 ||
      Object.keys(routing.health || {}).length > 0 ||
      Object.keys(routing.endpointTests || {}).length > 0 ||
      Object.keys(routing.analytics?.buckets || {}).length > 0 ||
      (routing.modelRegistry?.sources || []).length > 0 ||
      routing.modelRegistry?.lastAggregatedAt !== undefined
    );
  }

  /**
   * 规范化配置（补全缺失字段）
   */
  private normalizeConfig(config: UnifiedConfig): UnifiedConfig {
    // 确保 sites 是数组
    if (!Array.isArray(config.sites)) {
      config.sites = [];
    }

    // 确保每个站点有 ID
    config.sites = config.sites.map(site => {
      const { active_account_id: _legacyActiveAccountId, ...rest } = site as UnifiedSite & {
        active_account_id?: string;
      };
      return {
        ...rest,
        id: rest.id || generateSiteId(),
        site_type: rest.site_type,
        group: rest.group || 'default',
        enabled: rest.enabled !== false,
      };
    });

    // 确保 accounts 数组存在
    if (!Array.isArray(config.accounts)) {
      config.accounts = [];
    }
    config.accounts = config.accounts.map(account => {
      const normalized = { ...account } as AccountCredential & { status?: unknown };
      delete normalized.status;
      if (
        typeof normalized.routeTargetProtocol === 'string' &&
        CLI_TARGET_PROTOCOLS.includes(normalized.routeTargetProtocol)
      ) {
        normalized.routeTargetProtocol = normalizeCliTargetProtocol(normalized.routeTargetProtocol);
      } else {
        delete normalized.routeTargetProtocol;
        delete normalized.routeTargetProtocolNeedsConfirmation;
      }
      if (normalized.routeAuthScheme !== 'bearer' && normalized.routeAuthScheme !== 'x-api-key') {
        delete normalized.routeAuthScheme;
      }
      normalized.supportedProtocols = normalizeCliUpstreamProtocolsWithDefault(
        normalized.supportedProtocols
      );
      return normalized;
    });

    // 确保有分组
    if (!Array.isArray(config.siteGroups) || config.siteGroups.length === 0) {
      config.siteGroups = [DEFAULT_GROUP, UNAVAILABLE_GROUP];
    } else {
      if (!config.siteGroups.some(g => g.id === 'default')) {
        config.siteGroups.unshift(DEFAULT_GROUP);
      }
      if (!config.siteGroups.some(g => g.id === 'unavailable')) {
        config.siteGroups.push(UNAVAILABLE_GROUP);
      }
    }

    // 确保设置完整并规范范围
    config.settings = { ...DEFAULT_SETTINGS, ...config.settings };
    const maxConcurrent = config.settings.max_concurrent ?? DEFAULT_SETTINGS.max_concurrent!;
    config.settings.max_concurrent = Math.min(5, Math.max(1, maxConcurrent));

    const timeoutSeconds = config.settings.timeout ?? DEFAULT_SETTINGS.timeout!;
    config.settings.timeout = Math.max(5, timeoutSeconds);

    // 规范化路由配置
    this.normalizeRoutingConfig(config);

    return config;
  }

  /**
   * 修复“版本已升级但仍保留站点级认证、且缺少默认账户”的残留数据
   */
  private repairLegacySiteAccounts(config: UnifiedConfig): number {
    if (!Array.isArray(config.sites)) {
      return 0;
    }

    if (!Array.isArray(config.accounts)) {
      config.accounts = [];
    }

    let repairedCount = 0;
    const now = Date.now();

    for (const site of config.sites) {
      if (!site.id) {
        site.id = generateSiteId();
      }

      const existingAccounts = config.accounts.filter(account => account.site_id === site.id);
      if (existingAccounts.length > 0) {
        continue;
      }

      const accessToken = site.access_token || (site as any).system_token || '';
      const userId = site.user_id || '';

      config.accounts.push({
        id: generateAccountId(),
        site_id: site.id,
        account_name: '默认账户',
        user_id: userId,
        access_token: accessToken,
        auth_source: 'manual',
        cached_data: site.cached_data ? { ...site.cached_data } : undefined,
        cli_config: site.cli_config ? { ...site.cli_config } : undefined,
        created_at: now,
        updated_at: now,
      });
      repairedCount++;
      Logger.info(`🔧 [UnifiedConfigManager] 补建默认账户: ${site.name} (${site.id})`);
    }

    return repairedCount;
  }

  /**
   * 修复“账户已经存在，但站点级仍残留账户认证字段/账户级私有配置”的旧数据
   */
  private migrateManagedSiteLegacyAuthToAccounts(config: UnifiedConfig): number {
    if (!Array.isArray(config.sites) || !Array.isArray(config.accounts)) {
      return 0;
    }

    let migratedCount = 0;

    for (const site of config.sites) {
      const siteAccounts = config.accounts.filter(account => account.site_id === site.id);
      if (siteAccounts.length === 0) {
        continue;
      }

      const legacyAccessToken =
        site.access_token || (site as UnifiedSite & { system_token?: string }).system_token;
      const legacyUserId = site.user_id;
      const primaryAccount =
        siteAccounts.find(account => {
          const sameUser = legacyUserId ? account.user_id === legacyUserId : true;
          const sameToken = legacyAccessToken ? account.access_token === legacyAccessToken : true;
          return sameUser && sameToken;
        }) || siteAccounts[0];

      let changed = false;

      if (legacyAccessToken && !primaryAccount.access_token) {
        primaryAccount.access_token = legacyAccessToken;
        changed = true;
      }

      if (legacyUserId && !primaryAccount.user_id) {
        primaryAccount.user_id = legacyUserId;
        changed = true;
      }
      if (site.api_key && !primaryAccount.api_key) {
        primaryAccount.api_key = site.api_key;
        changed = true;
      }
      if (site.api_key !== undefined) {
        delete site.api_key;
        changed = true;
      }

      if (site.cached_data) {
        primaryAccount.cached_data = this.mergeDefinedCache(
          primaryAccount.cached_data,
          site.cached_data
        );
        changed = true;
      }

      if (site.cli_config && !primaryAccount.cli_config) {
        primaryAccount.cli_config = { ...site.cli_config };
        changed = true;
      }

      if (site.access_token !== undefined) {
        delete site.access_token;
        changed = true;
      }

      if (site.user_id !== undefined) {
        delete site.user_id;
        changed = true;
      }

      if (site.cached_data !== undefined) {
        delete site.cached_data;
        changed = true;
      }

      if (site.cli_config !== undefined) {
        delete site.cli_config;
        changed = true;
      }

      if (changed) {
        primaryAccount.updated_at = Date.now();
        migratedCount += 1;
        Logger.info(
          `🧹 [UnifiedConfigManager] 迁移站点级认证到账户级: ${site.name} (${site.id}) -> ${primaryAccount.id}`
        );
      }
    }

    return migratedCount;
  }

  /**
   * 规范化 routing 字段，补全缺失的默认值
   */
  private normalizeRoutingConfig(config: UnifiedConfig): void {
    if (!config.routing) {
      config.routing = structuredClone(DEFAULT_ROUTING_CONFIG);
    }
    const r = config.routing;
    const globalRouteIds = new Set<string>();
    const globalRequestModels = new Set<string>();
    r.globalModelRoutes = (Array.isArray(r.globalModelRoutes) ? r.globalModelRoutes : [])
      .map(normalizeGlobalModelRoute)
      .filter((route): route is GlobalModelRoute => {
        if (!route || globalRouteIds.has(route.id)) return false;
        globalRouteIds.add(route.id);
        if (route.enabled && globalRequestModels.has(route.requestModel)) route.enabled = false;
        if (route.enabled) globalRequestModels.add(route.requestModel);
        return true;
      });
    r.clientRouting = Object.fromEntries(
      Object.entries(r.clientRouting || {}).map(([profileId, value]) => [
        profileId,
        normalizeRouteClientRoutingConfig(value),
      ])
    );
    if (!r.server) r.server = { ...DEFAULT_ROUTING_CONFIG.server };
    r.server.maxRequestBodyBytes = normalizeRouteBodyLimit(r.server.maxRequestBodyBytes);
    if (!r.rules) r.rules = [];
    r.rules = r.rules.filter(rule => ROUTE_SOURCE_PROTOCOLS.includes(rule.sourceProtocol));
    if (!r.stats) r.stats = {};
    if (!r.routePathStates) r.routePathStates = {};
    if (!r.routeEndpointCapabilities) r.routeEndpointCapabilities = {};
    if (!r.health) r.health = {};
    if (!r.endpointTests) r.endpointTests = {};
    if (!r.cliModelSelections)
      r.cliModelSelections = { ...DEFAULT_ROUTING_CONFIG.cliModelSelections };
    r.cliThinkingEffortSelections = normalizeRouteThinkingEffortSelections(
      r.cliThinkingEffortSelections
    );
    const normalizedSessionOverrides = Object.values(r.sessionRouting?.overrides || {}).reduce<
      Record<string, RouteSessionOverride>
    >((result, override) => {
      try {
        const normalized = normalizeRouteSessionOverride(override);
        result[normalized.key] = normalized;
      } catch {
        // Ignore malformed legacy entries while preserving valid overrides.
      }
      return result;
    }, {});
    let hasArmedRouteInstance = false;
    const normalizedRouteInstances = Object.fromEntries(
      Object.entries(r.sessionRouting?.instances || {}).flatMap(([id, instance]) => {
        // armed 卡片允许模型留空（等待中选择），其余状态仍需模型+思考强度完整
        const armed = instance.routingState === 'armed';
        if (
          id !== instance.id ||
          !instance.reasoningEffort?.trim() ||
          (!armed && !instance.modelId?.trim())
        ) {
          return [];
        }
        if (instance.routingState === 'armed') {
          if (hasArmedRouteInstance) return [];
          hasArmedRouteInstance = true;
        }
        return [[id, { ...instance, display: { ...(instance.display || {}) } }]];
      })
    );
    r.sessionRouting = {
      instances: normalizedRouteInstances,
      currentRouteBySlot: { ...(r.sessionRouting?.currentRouteBySlot || {}) },
      extractionRules: r.sessionRouting?.extractionRules?.length
        ? r.sessionRouting.extractionRules
        : DEFAULT_ROUTE_SESSION_ROUTING_CONFIG.extractionRules.map(rule => ({ ...rule })),
      overrides: normalizedSessionOverrides,
      activeWindowMinutes:
        Number.isFinite(r.sessionRouting?.activeWindowMinutes) &&
        (r.sessionRouting?.activeWindowMinutes || 0) > 0
          ? Math.round(r.sessionRouting!.activeWindowMinutes)
          : DEFAULT_ROUTE_SESSION_ROUTING_CONFIG.activeWindowMinutes,
      recentWindowHours:
        Number.isFinite(r.sessionRouting?.recentWindowHours) &&
        (r.sessionRouting?.recentWindowHours || 0) > 0
          ? Math.round(r.sessionRouting!.recentWindowHours!)
          : DEFAULT_ROUTE_SESSION_ROUTING_CONFIG.recentWindowHours,
      historyRetentionDays:
        Number.isFinite(r.sessionRouting?.historyRetentionDays) &&
        (r.sessionRouting?.historyRetentionDays || 0) > 0
          ? Math.round(r.sessionRouting!.historyRetentionDays!)
          : DEFAULT_ROUTE_SESSION_ROUTING_CONFIG.historyRetentionDays,
      overrideRetentionDays:
        Number.isFinite(r.sessionRouting?.overrideRetentionDays) &&
        (r.sessionRouting?.overrideRetentionDays || 0) > 0
          ? Math.round(r.sessionRouting!.overrideRetentionDays!)
          : DEFAULT_ROUTE_SESSION_ROUTING_CONFIG.overrideRetentionDays,
      autoArchiveIdleHours:
        Number.isFinite(r.sessionRouting?.autoArchiveIdleHours) &&
        (r.sessionRouting?.autoArchiveIdleHours as number) >= 0
          ? Math.min(
              ROUTE_SESSION_AUTO_ARCHIVE_MAX_IDLE_HOURS,
              Math.round(r.sessionRouting!.autoArchiveIdleHours!)
            )
          : DEFAULT_ROUTE_SESSION_ROUTING_CONFIG.autoArchiveIdleHours,
    };
    if (!r.modelRegistry) {
      r.modelRegistry = { ...DEFAULT_MODEL_REGISTRY_CONFIG };
    } else {
      if (!r.modelRegistry.sources) {
        r.modelRegistry.sources = [];
      }

      if (!r.modelRegistry.displayItems) {
        r.modelRegistry.displayItems = [];
      }

      if (!r.modelRegistry.vendorPriorities) {
        r.modelRegistry.vendorPriorities = {};
      }
    }
    r.modelRegistry.displayItems = normalizeRouteModelDisplayItems(r.modelRegistry.displayItems);
    r.modelRegistry.vendorPriorities = Object.fromEntries(
      Object.entries(r.modelRegistry.vendorPriorities || {}).map(([vendor, priorityConfig]) => [
        vendor,
        normalizeVendorPriorityConfig(priorityConfig),
      ])
    ) as Partial<Record<RouteModelVendor, RouteVendorPriorityConfig>>;
    if (!r.analytics) {
      r.analytics = { config: { ...DEFAULT_ANALYTICS_CONFIG }, buckets: {} };
    } else {
      if (!r.analytics.config) r.analytics.config = { ...DEFAULT_ANALYTICS_CONFIG };
      if (!r.analytics.buckets) r.analytics.buckets = {};
    }
    // 补全 server 字段
    const s = r.server;
    if (s.host !== '0.0.0.0') s.host = '127.0.0.1';
    if (!s.port) s.port = 3210;
    if (!s.unifiedApiKey) {
      s.unifiedApiKey = `sk-route-${randomBytes(16).toString('hex')}`;
    }
    if (!s.requestTimeoutMs) s.requestTimeoutMs = 60000;
    if (s.retryCount === undefined || s.retryCount === null) s.retryCount = 1;
    if (!s.healthCheckIntervalMinutes) s.healthCheckIntervalMinutes = 60;
    if (s.upstreamProxyUrl === undefined || s.upstreamProxyUrl === null) {
      s.upstreamProxyUrl = '';
    } else {
      s.upstreamProxyUrl = String(s.upstreamProxyUrl).trim();
    }
    delete (s as typeof s & { responsesStateDefaultChannel?: unknown })
      .responsesStateDefaultChannel;
    delete (s as typeof s & { corsAllowedOrigins?: unknown }).corsAllowedOrigins;
    if (typeof s.enabled !== 'boolean') s.enabled = true;

    // v3.0.6: 账户级 cli_config 规范化
    for (const account of config.accounts || []) {
      migrateLegacyRouteTargetProtocol(
        account,
        account.cli_config as Partial<
          Record<RouteCliType, { targetProtocol?: CliTargetProtocol | null } | null>
        >
      );
      if (!account.routeTargetProtocol) {
        account.routeTargetProtocol = 'native';
        account.routeTargetProtocolNeedsConfirmation = false;
      }
      if (account.routeAuthScheme !== 'bearer' && account.routeAuthScheme !== 'x-api-key') {
        delete account.routeAuthScheme;
      }
      if (account.cli_config && !account.cli_config.grokBuild) {
        account.cli_config.grokBuild = { ...DEFAULT_CLI_CONFIG.grokBuild };
      }
      normalizeCliConfigTargetProtocols(
        account.cli_config as Partial<
          Record<RouteCliType, { targetProtocol?: CliTargetProtocol | null } | null>
        >
      );
    }

    r.stats = Object.fromEntries(
      Object.values(r.stats || {}).map(stats => {
        const targetProtocol = normalizeCliTargetProtocol(stats?.targetProtocol);
        const normalizedStats: RouteChannelStats = {
          ...stats,
          targetProtocol,
        };
        return [buildStatsKey(normalizedStats), normalizedStats];
      })
    );
    r.routePathStates = Object.fromEntries(
      Object.values(r.routePathStates || {}).map(state => {
        const targetProtocol = normalizeCliTargetProtocol(state?.targetProtocol);
        const normalizedState: RoutePathState = {
          ...state,
          targetProtocol,
        };
        return [buildRoutePathStateKey(normalizedState), normalizedState];
      })
    );
    r.routeEndpointCapabilities = Object.fromEntries(
      Object.values(r.routeEndpointCapabilities || {}).map(capability => {
        const targetProtocol = normalizeCliTargetProtocol(capability?.targetProtocol);
        const normalizedCapability: RouteEndpointCapabilityState = {
          ...capability,
          targetProtocol,
        };
        return [buildRouteEndpointCapabilityKey(normalizedCapability), normalizedCapability];
      })
    );
    r.health = Object.fromEntries(
      Object.values(r.health || {}).map(health => {
        const targetProtocol = normalizeCliTargetProtocol(health?.targetProtocol);
        const normalizedHealth: RouteChannelHealth = {
          ...health,
          targetProtocol,
        };
        return [buildStatsKey(normalizedHealth), normalizedHealth];
      })
    );

    // 重建 key 必须带上 targetEndpoint（与写入路径一致）；同 key 相遇时累加计数而非覆盖，
    // 避免同通道多端点桶在归一化时互相覆盖丢失 requestCount
    const normalizedBuckets = new Map<string, RouteAnalyticsBucket>();
    for (const bucket of Object.values(r.analytics.buckets || {})) {
      const targetProtocol = normalizeCliTargetProtocol(bucket?.targetProtocol);
      const normalizedBucketKey = buildBucketKey(
        bucket.bucketStart,
        bucket.cliType,
        targetProtocol,
        bucket.canonicalModel,
        bucket.siteId,
        bucket.accountId,
        bucket.apiKeyId,
        bucket.routeRuleId,
        bucket.targetEndpoint
      );
      const normalizedBucket: RouteAnalyticsBucket = {
        ...bucket,
        targetProtocol,
        bucketKey: normalizedBucketKey,
      };
      const existing = normalizedBuckets.get(normalizedBucketKey);
      normalizedBuckets.set(
        normalizedBucketKey,
        existing ? this.mergeAnalyticsBuckets(existing, normalizedBucket) : normalizedBucket
      );
    }
    r.analytics.buckets = Object.fromEntries(normalizedBuckets);

    r.cliModelSelections = normalizeRouteCliSelections(
      r.cliModelSelections,
      r.modelRegistry.entries
    );
  }

  /** key 归一化碰撞时累加计数与直方图（两桶为不相交请求集），避免 last-wins 覆盖丢数 */
  private mergeAnalyticsBuckets(
    base: RouteAnalyticsBucket,
    incoming: RouteAnalyticsBucket
  ): RouteAnalyticsBucket {
    const merged: RouteAnalyticsBucket = { ...base };
    for (const field of [
      'requestCount',
      'successCount',
      'failureCount',
      'neutralCount',
      'promptTokens',
      'completionTokens',
      'totalTokens',
      'cacheCreationTokens',
      'cacheReadTokens',
      'cachedTokens',
    ] as const) {
      merged[field] = (base[field] || 0) + (incoming[field] || 0);
    }
    if (base.estimatedCostUsd !== undefined || incoming.estimatedCostUsd !== undefined) {
      merged.estimatedCostUsd = (base.estimatedCostUsd || 0) + (incoming.estimatedCostUsd || 0);
    }
    for (const histogram of [
      'statusCodeHistogram',
      'latencyHistogram',
      'firstByteHistogram',
    ] as const) {
      merged[histogram] = { ...base[histogram] };
      for (const [label, count] of Object.entries(incoming[histogram] || {})) {
        merged[histogram][label] = (merged[histogram][label] || 0) + count;
      }
    }
    merged.updatedAt = Math.max(base.updatedAt || 0, incoming.updatedAt || 0) || base.updatedAt;
    return merged;
  }

  private cleanupLegacyOpenCodeRouteProtocol(config: UnifiedConfig): boolean {
    const routing = config.routing as
      | (RoutingConfig & { openCodeRouteProtocol?: unknown })
      | undefined;
    if (!routing || !Object.prototype.hasOwnProperty.call(routing, 'openCodeRouteProtocol')) {
      return false;
    }
    delete routing.openCodeRouteProtocol;
    return true;
  }

  private cleanupLegacyRouteRedirectionExample(config: UnifiedConfig): boolean {
    const routing = config.routing;
    if (!routing) {
      return false;
    }

    let changed = false;
    const registry = routing.modelRegistry;
    const displayItems = Array.isArray(registry?.displayItems) ? registry.displayItems : [];
    const hasManualSameNameDisplayItem = displayItems.some(
      item =>
        item?.mode === 'manual' &&
        item.canonicalName?.trim() === LEGACY_ROUTE_REDIRECTION_EXAMPLE_CANONICAL_NAME
    );

    if (registry && displayItems.length > 0) {
      const manualDisplayItems = displayItems.filter(item => item?.mode !== 'seeded');
      if (manualDisplayItems.length !== displayItems.length) {
        registry.displayItems = manualDisplayItems;
        changed = true;
      }
    }

    const rules = Array.isArray(routing.rules) ? routing.rules : [];
    const manualMatchingRuleExists = rules.some(
      rule =>
        rule.id !== LEGACY_ROUTE_REDIRECTION_EXAMPLE_AUTO_RULE_ID &&
        routeRuleMatchesProtocolModel(
          rule,
          'anthropic-messages',
          LEGACY_ROUTE_REDIRECTION_EXAMPLE_CANONICAL_NAME
        )
    );

    if (rules.length > 0) {
      const userRules = rules.filter(
        rule => rule.id !== LEGACY_ROUTE_REDIRECTION_EXAMPLE_AUTO_RULE_ID
      );
      if (userRules.length !== rules.length) {
        routing.rules = userRules;
        changed = true;
      }
    }

    if (
      routing.cliModelSelections?.claudeCode?.trim() ===
        LEGACY_ROUTE_REDIRECTION_EXAMPLE_CANONICAL_NAME &&
      !hasManualSameNameDisplayItem &&
      !manualMatchingRuleExists
    ) {
      routing.cliModelSelections = {
        ...routing.cliModelSelections,
        claudeCode: null,
      };
      changed = true;
    }

    return changed;
  }

  private migrateCanonicalRouteRules(config: UnifiedConfig): number {
    const routing = config.routing;
    if (!routing || !Array.isArray(routing.rules)) {
      return 0;
    }

    const validProtocols = new Set<string>(ROUTE_SOURCE_PROTOCOLS);
    const dropped: Array<{ id: string; name: string }> = [];
    const canonicalRules: RouteRule[] = [];

    for (const value of routing.rules as unknown[]) {
      if (!value || typeof value !== 'object') {
        dropped.push({ id: '<invalid>', name: '<invalid>' });
        continue;
      }

      const legacy = value as Record<string, unknown>;
      if (!validProtocols.has(String(legacy.sourceProtocol || ''))) {
        dropped.push({
          id: typeof legacy.id === 'string' ? legacy.id : '<invalid>',
          name: typeof legacy.name === 'string' ? legacy.name : '<unnamed>',
        });
        continue;
      }

      const {
        cliType: _cliType,
        legacyCliType: _legacyCliType,
        migrationState: _state,
        ...rule
      } = legacy;
      canonicalRules.push(rule as unknown as RouteRule);
    }

    routing.rules = canonicalRules;
    if (dropped.length > 0) {
      Logger.warn(
        `⚠️ [UnifiedConfigManager] 已删除 ${dropped.length} 条缺少有效 sourceProtocol 的旧路由规则: ${dropped
          .map(rule => `${rule.name} (${rule.id})`)
          .join(', ')}`
      );
    }
    return dropped.length;
  }

  private cleanupLegacyCliCompatibility(config: UnifiedConfig): boolean {
    let changed = false;
    const deleteLegacyField = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return false;
      const record = value as Record<string, unknown>;
      if (record.cli_compatibility === undefined) return false;
      delete record.cli_compatibility;
      return true;
    };

    for (const account of config.accounts) {
      changed = deleteLegacyField(account.cached_data) || changed;
    }

    for (const site of config.sites) {
      changed = deleteLegacyField(site.cached_data) || changed;
      changed = deleteLegacyField(site) || changed;
    }

    return changed;
  }

  /**
   * 创建默认配置
   */
  private createDefaultConfig(): UnifiedConfig {
    return {
      version: CONFIG_VERSION,
      sites: [],
      accounts: [],
      siteGroups: [DEFAULT_GROUP, UNAVAILABLE_GROUP],
      settings: DEFAULT_SETTINGS,
      last_updated: Date.now(),
    };
  }

  /**
   * 保存配置
   */
  async saveConfig(config?: UnifiedConfig): Promise<void> {
    if (getApplicationStorage()) {
      if (!this.mutationContext.getStore()?.open)
        return this.mutateConfig(() => this.saveConfig(config));
      if (config) {
        this.assertConfigShape(config, this.configPath);
        this.config = this.normalizeConfig(structuredClone(config));
      }
      if (!this.config) throw new Error('No config to save');
      this.mutationContext.getStore()!.dirty = true;
      return;
    }
    if (config) {
      this.assertConfigShape(config, this.configPath);
      this.config = this.normalizeConfig(config);
    }
    if (!this.config) {
      throw new Error('No config to save');
    }

    this.config.last_updated = Date.now();
    const runtimeCache = this.syncRuntimeCacheFromConfig(this.config);
    runtimeCacheManager.setCache(runtimeCache);

    const persistableConfig = this.createPersistableConfig(this.config);
    persistableConfig.last_updated = this.config.last_updated;

    // 加密敏感字段后再序列化
    const encryptedConfig = encryptConfigFields(persistableConfig);

    await writeTextFileAtomically(this.configPath, JSON.stringify(encryptedConfig, null, 2));
    if (getApplicationStorage()) {
      Logger.info('💾 [UnifiedConfigManager] Stable configuration committed to SQLite');
      return;
    }
    try {
      await runtimeCacheManager.saveCache(runtimeCache);
    } catch (error) {
      Logger.error('配置已保存，运行缓存写入失败:', error);
    }
    if (this.config.routing) {
      try {
        await routeStateManager.saveSnapshotFromRouting(this.config.routing);
      } catch (error) {
        Logger.error('配置已保存，路由快照写入失败:', error);
      }
    }
    Logger.info('💾 [UnifiedConfigManager] 配置已保存');

    // 自动备份
    try {
      await backupManager.backupFile(this.configPath);
    } catch (error) {
      Logger.error('⚠️ [UnifiedConfigManager] 自动备份失败:', error);
    }
  }

  private notifySiteConfigChanged(debounceMs: number = 120): void {
    const context = this.mutationContext.getStore();
    if (context?.open) {
      context.notify = true;
      return;
    }
    notifyAppDataChanged('site-config', debounceMs);
  }

  /**
   * runtime 状态全量写合并：并发触发的多次保存收敛为队列中的一或两次全量写。
   * 每次写入在执行时才读取 routing，因此必然携带到调用时刻为止的全部脏状态；
   * 调用方 await 返回时，其自身的变更已落盘。
   */
  private routeRuntimeStateWriteChain: Promise<void> = Promise.resolve();
  private routeRuntimeStateWriteQueued = false;

  private async saveRouteRuntimeState(): Promise<void> {
    if (!this.config?.routing) {
      return;
    }
    if (this.routeRuntimeStateWriteQueued) {
      return this.routeRuntimeStateWriteChain;
    }
    this.routeRuntimeStateWriteQueued = true;
    const run = async () => {
      this.routeRuntimeStateWriteQueued = false;
      if (this.config?.routing) {
        await routeStateManager.saveRuntimeState(this.config.routing);
      }
    };
    const next = this.routeRuntimeStateWriteChain.then(run, run);
    this.routeRuntimeStateWriteChain = next.catch(() => undefined);
    return next;
  }

  /** 把内存中已就地修改的 runtime 状态（如 routePathStates）落盘。 */
  persistRouteRuntimeState(): Promise<void> {
    return this.saveRouteRuntimeState();
  }

  /** 等待所有排队中的 runtime 状态写完成（退出前调用）。 */
  async flushRouteRuntimeState(): Promise<void> {
    await this.routeRuntimeStateWriteChain;
  }

  private async saveRouteAnalyticsState(): Promise<void> {
    if (!this.config?.routing) {
      return;
    }
    await routeStateManager.saveAnalyticsState(this.config.routing);
  }

  // ============= 配置迁移 =============

  /**
   * v2 → v3 迁移：为现有站点创建默认账户
   */
  private async migrateToV3(config: any): Promise<UnifiedConfig> {
    Logger.info('🔄 [UnifiedConfigManager] 开始 v2 → v3 迁移...');

    // 初始化 accounts 数组
    const accounts: AccountCredential[] = config.accounts || [];
    const sites: UnifiedSite[] = config.sites || [];

    for (const site of sites) {
      // 确保 site.id 存在（legacy 配置可能没有）
      if (!site.id) site.id = generateSiteId();
      const existingAccounts = accounts.filter(account => account.site_id === site.id);
      if (existingAccounts.length > 0) continue;

      // 仅当站点有认证信息时创建默认账户
      if (site.access_token && site.user_id) {
        accounts.push({
          id: generateAccountId(),
          site_id: site.id,
          account_name: '默认账户',
          user_id: site.user_id,
          access_token: site.access_token,
          auth_source: 'manual',
          cached_data: site.cached_data ? { ...site.cached_data } : undefined,
          cli_config: site.cli_config ? { ...site.cli_config } : undefined,
          created_at: Date.now(),
          updated_at: Date.now(),
        });
      }
    }

    config.version = CONFIG_VERSION;
    config.accounts = accounts;
    config.sites = sites;

    Logger.info(`✅ [UnifiedConfigManager] v3 迁移完成，创建了 ${accounts.length} 个默认账户`);
    return config as UnifiedConfig;
  }

  /**
   * v3.0.5 → v3.0.6 迁移：分离站点配置和账户凭证
   */
  private async migrateToV306(config: any): Promise<UnifiedConfig> {
    Logger.info('🔄 [UnifiedConfigManager] 开始 v3.0.5 → v3.0.6 迁移...');

    const accounts: AccountCredential[] = config.accounts || [];
    const sites: UnifiedSite[] = config.sites || [];
    let migratedApiKeys = 0;
    let migratedLegacyTokens = 0;
    let migratedSiteCliConfig = 0;

    // 1. 迁移站点级敏感字段和配置到账户
    for (const site of sites) {
      // 1.1 如果站点有 legacy token，创建默认账户
      if (site.access_token || site.user_id) {
        const existingAccount = accounts.find(a => a.site_id === site.id);
        if (!existingAccount) {
          const defaultAccount: AccountCredential = {
            id: generateAccountId(),
            site_id: site.id,
            account_name: '默认账户',
            user_id: site.user_id || 'unknown',
            access_token: site.access_token || '',
            api_key: site.api_key, // 同时迁移 api_key
            cli_config: site.cli_config ? { ...site.cli_config } : undefined, // 迁移 CLI 配置到账户
            cached_data: site.cached_data ? { ...site.cached_data } : undefined,
            auth_source: 'manual',
            created_at: Date.now(),
            updated_at: Date.now(),
          };
          accounts.push(defaultAccount);
          migratedLegacyTokens++;
        }
      }

      const firstAccount = accounts.find(a => a.site_id === site.id);

      // 1.2 如果站点有 api_key 但已有账户，迁移到第一个账户
      if (site.api_key && !site.access_token) {
        if (firstAccount && !firstAccount.api_key) {
          firstAccount.api_key = site.api_key;
          migratedApiKeys++;
        }
      }

      // 1.3 如果站点有 cli_config 但已有账户，迁移到第一个账户
      if (site.cli_config && !site.access_token) {
        if (firstAccount && !firstAccount.cli_config) {
          firstAccount.cli_config = { ...site.cli_config };
          migratedSiteCliConfig++;
        }
      }

      // 1.4 如果站点有运行时缓存但账户已存在，先迁移到账户再从配置中剥离
      if (site.cached_data && firstAccount) {
        firstAccount.cached_data = this.mergeDefinedCache(
          firstAccount.cached_data,
          site.cached_data
        );
      }

      // 1.4 删除站点级 legacy 字段
      delete site.access_token;
      delete site.user_id;
      delete site.api_key;
      delete site.cli_config; // v3.0.6: CLI 配置移至账户级
      delete site.cached_data; // 运行时缓存不再保存在站点级
    }

    config.version = CONFIG_VERSION;
    config.accounts = accounts;
    config.sites = sites;

    Logger.info(
      `✅ [UnifiedConfigManager] v3.0.6 迁移完成: ` +
        `迁移 ${migratedLegacyTokens} 个 legacy token, ` +
        `迁移 ${migratedApiKeys} 个 api_key, ` +
        `迁移 ${migratedSiteCliConfig} 个站点 cli_config`
    );
    return config as UnifiedConfig;
  }

  // ============= 站点操作 =============

  /**
   * 获取所有站点
   */
  getSites(): UnifiedSite[] {
    return this.entities.getSites();
  }

  /**
   * 根据 ID 获取站点
   */
  getSiteById(id: string): UnifiedSite | null {
    return this.entities.getSiteById(id);
  }

  /**
   * 根据 URL 获取站点
   */
  getSiteByUrl(url: string): UnifiedSite | null {
    return this.entities.getSiteByUrl(url);
  }

  /**
   * 添加站点
   */
  async addSite(site: Omit<UnifiedSite, 'id'> & { id?: string }): Promise<UnifiedSite> {
    return this.entities.addSite(site);
  }

  /**
   * 更新站点
   */
  async updateSite(id: string, updates: Partial<UnifiedSite>): Promise<boolean> {
    return this.entities.updateSite(id, updates);
  }

  /**
   * 删除站点（同时删除关联的所有账户）
   */
  async deleteSite(id: string): Promise<boolean> {
    return this.entities.deleteSite(id);
  }

  /**
   * 更新站点令牌
   */
  async updateSiteToken(id: string, accessToken: string): Promise<boolean> {
    return this.entities.updateSiteToken(id, accessToken);
  }

  /**
   * URL 匹配（比较 origin）
   */

  // ============= 账户操作 =============

  /**
   * 根据 ID 获取单个账户
   */
  getAccountById(accountId: string): AccountCredential | undefined {
    return this.entities.getAccountById(accountId);
  }

  /**
   * 获取站点的所有账户
   */
  getAccountsBySiteId(siteId: string): AccountCredential[] {
    return this.entities.getAccountsBySiteId(siteId);
  }

  /**
   * 添加账户
   */
  async addAccount(
    account: Omit<AccountCredential, 'id' | 'created_at' | 'updated_at'> & { id?: string }
  ): Promise<AccountCredential> {
    return this.entities.addAccount(account);
  }

  /**
   * 更新账户
   */
  async updateAccount(
    accountId: string,
    updates: Partial<
      Pick<
        AccountCredential,
        | 'account_name'
        | 'username'
        | 'access_token'
        | 'api_key'
        | 'user_id'
        | 'auto_refresh'
        | 'auto_refresh_interval'
        | 'routeTargetProtocol'
        | 'routeTargetProtocolNeedsConfirmation'
        | 'routeAuthScheme'
        | 'supportedProtocols'
        | 'cli_config'
        | 'anyRouterConfig'
        | 'auth_source'
        | 'browser_profile_path'
        | 'automation_slot'
        | 'local_api_keys'
      >
    >
  ): Promise<boolean> {
    return this.entities.updateAccount(accountId, updates);
  }

  /**
   * 更新账户级检测缓存
   */
  async updateAccountCachedData(
    accountId: string,
    updater: (current?: DetectionCacheData) => DetectionCacheData
  ): Promise<boolean> {
    return this.entities.updateAccountCachedData(accountId, updater);
  }

  /**
   * 删除账户
   */
  async deleteAccount(accountId: string): Promise<boolean> {
    return this.entities.deleteAccount(accountId);
  }

  // ============= 兼容层（供前端使用） =============

  /**
   * 获取兼容旧格式的配置（供前端使用）
   * 包含 cached_data 和 cli_config 以支持缓存数据显示和 CLI 配置
   */
  getLegacyConfig(): {
    sites: (SiteConfig & {
      cached_data?: UnifiedSite['cached_data'];
      cli_config?: UnifiedSite['cli_config'];
    })[];
    accounts: AccountCredential[];
    settings: Settings;
    siteGroups: SiteGroup[];
  } {
    return this.entities.getLegacyConfig();
  }

  /**
   * 从旧格式保存（兼容前端）
   */
  async saveLegacyConfig(legacyConfig: {
    sites: SiteConfig[];
    settings: Settings;
    siteGroups?: SiteGroup[];
  }): Promise<void> {
    return this.entities.saveLegacyConfig(legacyConfig);
  }

  // ============= 导入导出 =============

  /**
   * 导出完整配置
   */
  async exportConfig(): Promise<UnifiedConfig> {
    if (!this.config) await this.loadConfig();
    return { ...this.config! };
  }

  /**
   * 导入配置
   */
  async importConfig(data: UnifiedConfig | any): Promise<void> {
    const storage = getApplicationStorage();
    if (storage) {
      await storage.restore({ 'stable-config': data });
      return;
    }
    // 支持导入旧格式
    if (data.sites && !data.version) {
      // 旧格式，转换
      await this.saveLegacyConfig(data);
      return;
    }

    // 新格式
    this.assertConfigShape(data, 'imported config');
    this.config = this.normalizeConfig(data);
    await this.saveConfig();
    this.notifySiteConfigChanged();
  }

  // ============= 路由配置操作 =============

  /**
   * 获取路由配置
   */
  getRoutingConfig(): RoutingConfig {
    if (!this.config) throw new Error('Config not loaded');
    this.normalizeRoutingConfig(this.config);
    return this.config.routing!;
  }

  /**
   * 更新路由服务器配置
   */
  async updateRouteServerConfig(updates: Partial<RoutingConfig['server']>): Promise<void> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      if (
        updates.host !== undefined &&
        updates.host !== '127.0.0.1' &&
        updates.host !== '0.0.0.0'
      ) {
        throw new Error('监听地址仅支持本机或局域网模式');
      }
      this.normalizeRoutingConfig(this.config);
      this.config.routing!.server = { ...this.config.routing!.server, ...updates };
      await this.saveConfig();
    });
  }

  /**
   * 插入或更新路由规则
   */
  async upsertRouteRule(rule: RouteRule): Promise<RouteRule> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const rules = this.config.routing!.rules;
      const idx = rules.findIndex(r => r.id === rule.id);
      if (idx >= 0) {
        rules[idx] = { ...rule, updatedAt: Date.now() };
      } else {
        rules.push({ ...rule, createdAt: Date.now(), updatedAt: Date.now() });
      }
      await this.saveConfig();
      return idx >= 0 ? rules[idx] : rules[rules.length - 1];
    });
  }

  /**
   * 删除路由规则
   */
  async deleteRouteRule(ruleId: string): Promise<boolean> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const before = this.config.routing!.rules.length;
      this.config.routing!.rules = this.config.routing!.rules.filter(r => r.id !== ruleId);
      if (this.config.routing!.rules.length < before) {
        await this.saveConfig();
        return true;
      }
      return false;
    });
  }

  /**
   * 记录通道成功率统计
   */
  async recordRouteStats(
    key: RouteChannelKey & { targetProtocol?: RouteChannelStats['targetProtocol'] },
    outcome: RouteOutcome,
    meta?: { statusCode?: number; latencyMs?: number }
  ): Promise<void> {
    if (!this.config) throw new Error('Config not loaded');
    this.normalizeRoutingConfig(this.config);
    const statsKey = buildStatsKey(key);
    const existing: RouteChannelStats = this.config.routing!.stats[statsKey] || {
      ...key,
      successCount: 0,
      failureCount: 0,
      neutralCount: 0,
      consecutiveFailures: 0,
    };
    const now = Date.now();
    if (outcome === 'success') {
      existing.successCount++;
      existing.consecutiveFailures = 0;
      existing.lastSuccessAt = now;
    } else if (outcome === 'failure') {
      existing.failureCount++;
      existing.consecutiveFailures++;
      existing.lastFailureAt = now;
    } else {
      existing.neutralCount++;
    }
    existing.lastUsedAt = now;
    if (meta?.statusCode !== undefined) existing.lastStatusCode = meta.statusCode;
    if (meta?.latencyMs !== undefined) existing.lastLatencyMs = meta.latencyMs;
    this.config.routing!.stats[statsKey] = existing;
    await this.saveRouteRuntimeState();
  }

  /**
   * 批量覆写通道统计（route-stats-service flush 用）。
   * 传入对象是内存中已聚合的最终值，直接整对象覆写，不做增量累加；
   * 全部写入只触发一次 runtime 状态落盘。
   */
  async upsertRouteChannelStatsBatch(statsList: RouteChannelStats[]): Promise<void> {
    if (!this.config) throw new Error('Config not loaded');
    if (statsList.length === 0) return;
    this.normalizeRoutingConfig(this.config);
    for (const stats of statsList) {
      this.config.routing!.stats[buildStatsKey(stats)] = stats;
    }
    await this.saveRouteRuntimeState();
  }

  /**
   * 更新通道健康状态
   */
  async updateRouteHealth(healthList: RouteChannelHealth[]): Promise<void> {
    if (!this.config) throw new Error('Config not loaded');
    this.normalizeRoutingConfig(this.config);
    for (const h of healthList) {
      this.config.routing!.health[buildStatsKey(h)] = h;
    }
    await this.saveRouteRuntimeState();
  }

  /**
   * 重置统计数据
   */
  async resetRouteStats(ruleId?: string): Promise<void> {
    if (!this.config) throw new Error('Config not loaded');
    this.normalizeRoutingConfig(this.config);
    if (ruleId) {
      for (const k of Object.keys(this.config.routing!.stats)) {
        if (k.startsWith(`${ruleId}:`)) {
          delete this.config.routing!.stats[k];
        }
      }
      for (const k of Object.keys(this.config.routing!.routePathStates)) {
        if (k.startsWith(`${ruleId}|`)) {
          delete this.config.routing!.routePathStates[k];
        }
      }
    } else {
      this.config.routing!.stats = {};
      this.config.routing!.routePathStates = {};
      this.config.routing!.routeEndpointCapabilities = {};
    }
    await this.saveRouteRuntimeState();
  }

  /**
   * 重置路由路径禁用状态，不清除常规统计
   */
  async resetRoutePathStates(params: RoutePathStateResetParams = {}): Promise<number> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      // Runtime-only resets must also publish the SQLite mutation draft to memory.
      if (getApplicationStorage()) await this.saveConfig();

      const routeRuleId = params.routeRuleId?.trim();
      const canonicalModel = params.canonicalModel?.trim();
      const siteId = params.siteId?.trim();
      const accountId = params.accountId?.trim();
      const apiKeyId = params.apiKeyId?.trim();
      const resolvedModel = params.resolvedModel?.trim();
      const targetProtocol = params.targetProtocol
        ? normalizeCliTargetProtocol(params.targetProtocol)
        : undefined;
      const routePathStates = this.config.routing!.routePathStates;
      let cleared = 0;
      const suppressAffinity = Boolean(canonicalModel && siteId && accountId && apiKeyId);
      const suppressedStates: RoutePathState[] = [];
      const now = Date.now();

      if (suppressAffinity) {
        const displayItem = this.config.routing!.modelRegistry.displayItems.find(
          item => item.canonicalName === canonicalModel
        );
        if (displayItem) {
          const priorityConfig = normalizeDisplayItemPriorityConfig(displayItem.priorityConfig);
          displayItem.priorityConfig = {
            ...priorityConfig,
            affinityInvalidatedAt: nextAffinityInvalidationBoundary(
              priorityConfig.affinityInvalidatedAt,
              now
            ),
          };
          displayItem.updatedAt = now;
          await this.saveConfig();
        }
      }

      if (
        !routeRuleId &&
        !canonicalModel &&
        !siteId &&
        !accountId &&
        !apiKeyId &&
        !resolvedModel &&
        !targetProtocol
      ) {
        cleared = Object.keys(routePathStates).length;
        this.config.routing!.routePathStates = {};
        await this.saveRouteRuntimeState();
        return cleared;
      }

      for (const [key, state] of Object.entries(routePathStates)) {
        if (routeRuleId && state.routeRuleId !== routeRuleId) {
          continue;
        }

        if (canonicalModel && state.canonicalModel !== canonicalModel) {
          continue;
        }

        if (siteId && state.siteId !== siteId) {
          continue;
        }

        if (accountId && state.accountId !== accountId) {
          continue;
        }

        if (apiKeyId && state.apiKeyId !== apiKeyId) {
          continue;
        }

        if (resolvedModel && state.resolvedModel !== resolvedModel) {
          continue;
        }

        if (targetProtocol && normalizeCliTargetProtocol(state.targetProtocol) !== targetProtocol) {
          continue;
        }

        if (suppressAffinity) {
          suppressedStates.push({
            ...state,
            lastOutcome: undefined,
            lastSuccessAt: undefined,
            lastSuccessRequestStartedAt: undefined,
            affinitySuppressedAt: now,
            affinitySuppressedUntil: now + ROUTE_PRIORITY_HIT_RESET_SUPPRESSION_MS,
            updatedAt: now,
          });
        }

        delete routePathStates[key];
        cleared += 1;
      }

      if (suppressAffinity && (suppressedStates.length === 0 || !resolvedModel)) {
        suppressedStates.push({
          routeRuleId,
          siteId: siteId!,
          accountId: accountId!,
          apiKeyId: apiKeyId!,
          targetProtocol,
          canonicalModel,
          resolvedModel,
          windowStartedAt: now,
          windowRequestCount: 0,
          windowSuccessCount: 0,
          successRate: 1,
          affinitySuppressedAt: now,
          affinitySuppressedUntil: now + ROUTE_PRIORITY_HIT_RESET_SUPPRESSION_MS,
          updatedAt: now,
        });
      }

      for (const suppressedState of suppressedStates) {
        routePathStates[buildRoutePathStateKey(suppressedState)] = suppressedState;
      }

      await this.saveRouteRuntimeState();
      return cleared;
    });
  }

  /**
   * 更新单条路由路径短窗口运行态
   */
  async upsertRoutePathState(state: RoutePathState): Promise<void> {
    if (!this.config) throw new Error('Config not loaded');
    this.normalizeRoutingConfig(this.config);
    this.config.routing!.routePathStates[buildRoutePathStateKey(state)] = state;
    await this.saveRouteRuntimeState();
  }

  /**
   * 更新路由端点能力状态（例如某站点/API Key 不支持 Claude count_tokens）。
   */
  async upsertRouteEndpointCapabilityState(state: RouteEndpointCapabilityState): Promise<void> {
    if (!this.config) throw new Error('Config not loaded');
    this.normalizeRoutingConfig(this.config);
    this.config.routing!.routeEndpointCapabilities![buildRouteEndpointCapabilityKey(state)] = state;
    await this.saveRouteRuntimeState();
  }

  async ensureRouteRuleForCliModelSelection(
    _cliType: RouteCliType,
    _canonicalModel: string | null | undefined
  ): Promise<RouteRule | null> {
    return null;
  }

  async ensureRouteRuleForProtocolModelSelection(
    sourceProtocol: RouteSourceProtocol,
    canonicalModel: string | null | undefined
  ): Promise<RouteRule | null> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);

      const normalizedModel = canonicalModel?.trim();
      if (!normalizedModel) {
        return null;
      }

      const routing = this.config.routing!;
      if (
        routing.rules.some(rule =>
          routeRuleMatchesProtocolModel(rule, sourceProtocol, normalizedModel)
        )
      ) {
        return null;
      }

      const now = Date.now();
      const baseRuleId = buildAutoProtocolModelRouteRuleId(sourceProtocol, normalizedModel);
      const existingIds = new Set(routing.rules.map(rule => rule.id));
      let ruleId = baseRuleId;
      for (let suffix = 2; existingIds.has(ruleId); suffix += 1) {
        ruleId = `${baseRuleId}-${suffix}`;
      }
      const rule: RouteRule = {
        id: ruleId,
        name: `${sourceProtocol} / ${normalizedModel}`,
        enabled: true,
        priority: AUTO_CLI_MODEL_ROUTE_RULE_PRIORITY,
        sourceProtocol,
        patternType: 'exact',
        pattern: normalizedModel,
        notes: 'Auto-generated so the selected protocol and model have a matching route rule.',
        createdAt: now,
        updatedAt: now,
      };
      routing.rules.push(rule);
      await this.saveConfig();
      return rule;
    });
  }

  // ============= CLI 模型选择 =============

  async updateRouteCliModelSelections(
    selections: Partial<Record<RouteCliType, string | null>>
  ): Promise<Record<RouteCliType, string | null>> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const mergedSelections = {
        ...this.config.routing!.cliModelSelections,
        ...selections,
      };
      this.config.routing!.cliModelSelections = normalizeRouteCliSelections(
        mergedSelections,
        this.config.routing!.modelRegistry.entries
      );
      await this.saveConfig();
      return this.config.routing!.cliModelSelections;
    });
  }

  async updateRouteInstance(
    instanceId: string,
    updates: RouteInstanceUpdate
  ): Promise<RouteInstance> {
    return this.mutateConfig(async () => {
      const sessionRouting = this.getRoutingConfig().sessionRouting;
      if (!sessionRouting?.instances[instanceId]) throw new Error('路由实例不存在');
      const previous = structuredClone(sessionRouting.instances[instanceId]);
      try {
        const saved = updateRouteInstance(sessionRouting, instanceId, updates);
        await this.saveConfig();
        return saved;
      } catch (error) {
        const current = this.getRoutingConfig().sessionRouting;
        if (current) current.instances[instanceId] = previous;
        throw error;
      }
    });
  }

  async upsertGlobalModelRoute(
    id: string | undefined,
    updates: Partial<Omit<GlobalModelRoute, 'id'>>
  ): Promise<GlobalModelRoute> {
    return this.mutateConfig(async () => {
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        throw new Error('固定模型路由配置无效');
      }
      const routing = this.getRoutingConfig();
      const previous = routing.globalModelRoutes || [];
      const existing = id === undefined ? undefined : previous.find(route => route.id === id);
      if (id !== undefined && !existing) throw new Error('固定模型路由不存在');
      const next = normalizeGlobalModelRoute({
        enabled: true,
        reasoningEffort: 'medium',
        ...existing,
        ...updates,
        id: existing?.id || `global-model-${randomBytes(16).toString('hex')}`,
      });
      if (!next) throw new Error('请填写名称、匹配请求模型、目标模型和有效的思考强度');
      if (
        next.enabled &&
        previous.some(
          route => route.id !== next.id && route.enabled && route.requestModel === next.requestModel
        )
      )
        throw new Error('该请求模型已有启用的全局固定路由');
      routing.globalModelRoutes = existing
        ? previous.map(route => (route.id === next.id ? next : route))
        : [...previous, next];
      try {
        await this.saveConfig();
      } catch (error) {
        const latest = this.getRoutingConfig();
        latest.globalModelRoutes = (latest.globalModelRoutes || []).flatMap(route => {
          if (route.id !== next.id || JSON.stringify(route) !== JSON.stringify(next))
            return [route];
          return existing ? [existing] : [];
        });
        throw error;
      }
      return next;
    });
  }

  async deleteGlobalModelRoute(id: string): Promise<boolean> {
    return this.mutateConfig(async () => {
      const routing = this.getRoutingConfig();
      const previous = routing.globalModelRoutes || [];
      const removed = previous.find(route => route.id === id);
      if (!removed) return false;
      routing.globalModelRoutes = previous.filter(route => route.id !== id);
      try {
        await this.saveConfig();
      } catch (error) {
        const latest = this.getRoutingConfig();
        if (!(latest.globalModelRoutes || []).some(route => route.id === id)) {
          const restored = [...(latest.globalModelRoutes || [])];
          restored.splice(Math.min(previous.indexOf(removed), restored.length), 0, removed);
          latest.globalModelRoutes = restored;
        }
        throw error;
      }
      return true;
    });
  }

  async updateRouteClientRouting(
    profileId: string,
    updates: Partial<RouteClientRoutingConfig>
  ): Promise<RouteClientRoutingConfig> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      if (!profileId?.trim()) throw new Error('客户端 ID 不能为空');
      if (!updates || typeof updates !== 'object') throw new Error('路由配置无效');
      if (updates.mode !== undefined && !['client', 'session'].includes(updates.mode)) {
        throw new Error('路由模式无效');
      }
      if (
        updates.modelId !== undefined &&
        updates.modelId !== null &&
        typeof updates.modelId !== 'string'
      ) {
        throw new Error('路由模型无效');
      }
      if (
        updates.reasoningEffort !== undefined &&
        updates.reasoningEffort !== null &&
        typeof updates.reasoningEffort !== 'string'
      ) {
        throw new Error('思考强度无效');
      }
      if (updates.pinned !== undefined && typeof updates.pinned !== 'boolean') {
        throw new Error('钉住状态无效');
      }
      const routing = this.getRoutingConfig();
      const previous = routing.clientRouting || {};
      const next = normalizeRouteClientRoutingConfig({ ...previous[profileId], ...updates });
      routing.clientRouting = { ...previous, [profileId]: next };
      try {
        await this.saveConfig();
      } catch (error) {
        const latest = this.getRoutingConfig();
        const current = latest.clientRouting?.[profileId];
        if (
          current &&
          current.mode === next.mode &&
          current.modelId === next.modelId &&
          current.reasoningEffort === next.reasoningEffort &&
          current.pinned === next.pinned
        ) {
          const restored = { ...latest.clientRouting };
          if (previous[profileId]) restored[profileId] = previous[profileId];
          else delete restored[profileId];
          latest.clientRouting = restored;
        }
        throw error;
      }
      return next;
    });
  }

  async updateRouteCliThinkingEffortSelections(
    selections: Partial<Record<RouteCliType, RouteThinkingEffort | null>>
  ): Promise<Record<RouteCliType, RouteThinkingEffort | null>> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      this.config.routing!.cliThinkingEffortSelections = normalizeRouteThinkingEffortSelections({
        ...this.config.routing!.cliThinkingEffortSelections,
        ...selections,
      });
      await this.saveConfig();
      return this.config.routing!.cliThinkingEffortSelections;
    });
  }

  async upsertRouteSessionOverride(override: RouteSessionOverride): Promise<RouteSessionOverride> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const key = `${override.namespace.trim()}:${override.sessionId.trim()}`;
      const existing = this.config.routing!.sessionRouting!.overrides[key];
      const normalized = normalizeRouteSessionOverride(
        { ...override, updatedAt: Date.now() },
        existing?.associationLevel || 'exact'
      );
      this.config.routing!.sessionRouting!.overrides[normalized.key] = normalized;
      await this.saveConfig();
      return normalized;
    });
  }

  async deleteRouteSessionOverride(key: string): Promise<boolean> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const overrides = this.config.routing!.sessionRouting!.overrides;
      if (!overrides[key]) return false;
      delete overrides[key];
      await this.saveConfig();
      return true;
    });
  }

  async pruneExpiredRouteSessionOverrides(now = Date.now()): Promise<number> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const sessionRouting = this.config.routing!.sessionRouting!;
      const retentionMs = Math.max(1, sessionRouting.overrideRetentionDays || 90) * 86_400_000;
      let removed = 0;
      for (const [key, override] of Object.entries(sessionRouting.overrides)) {
        if (now - override.updatedAt <= retentionMs) continue;
        delete sessionRouting.overrides[key];
        removed += 1;
      }
      if (removed > 0) await this.saveConfig();
      return removed;
    });
  }

  async upsertRouteSessionRule(
    rule: RouteSessionExtractionRule
  ): Promise<RouteSessionExtractionRule> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const rules = this.config.routing!.sessionRouting!.extractionRules;
      const index = rules.findIndex(item => item.id === rule.id);
      const normalized = normalizeRouteSessionRule(rule, index >= 0 ? rules[index] : undefined);
      if (rules.some((item, itemIndex) => item.id === normalized.id && itemIndex !== index)) {
        throw new Error('会话规则 ID 必须唯一');
      }
      if (index >= 0) rules[index] = normalized;
      else rules.push(normalized);
      await this.saveConfig();
      return normalized;
    });
  }

  async deleteRouteSessionRule(ruleId: string): Promise<boolean> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const rules = this.config.routing!.sessionRouting!.extractionRules;
      const next = rules.filter(rule => rule.id !== ruleId);
      if (next.length === rules.length) return false;
      this.config.routing!.sessionRouting!.extractionRules = next;
      await this.saveConfig();
      return true;
    });
  }

  async updateRouteSessionSettings(settings: {
    activeWindowMinutes?: number;
    recentWindowHours?: number;
    historyRetentionDays?: number;
    overrideRetentionDays?: number;
    autoArchiveIdleHours?: number;
  }): Promise<void> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const sessionRouting = this.config.routing!.sessionRouting!;
      for (const [key, value] of Object.entries(settings)) {
        if (!Number.isFinite(value) || Number(value) <= 0)
          throw new Error('会话保留时间必须大于 0');
        Object.assign(sessionRouting, { [key]: Math.round(Number(value)) });
      }
      await this.saveConfig();
    });
  }

  // ============= 模型注册表 =============

  async updateRouteModelRegistry(registry: RouteModelRegistryConfig): Promise<void> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      this.config.routing!.modelRegistry = registry;
      this.config.routing!.cliModelSelections = normalizeRouteCliSelections(
        this.config.routing!.cliModelSelections,
        registry.entries
      );
      await this.saveConfig();
      const context = this.mutationContext.getStore();
      if (getApplicationStorage() && context?.open)
        context.documents['model-registry-source-state'] = {
          version: '1',
          sources: registry.sources,
          entries: registry.entries,
          last_updated: Date.now(),
        };
    });
  }

  async upsertRouteModelMappingOverride(
    override: RouteModelMappingOverride
  ): Promise<RouteModelMappingOverride> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const overrides = this.config.routing!.modelRegistry.overrides;

      const normalizedSourceKey = override.sourceKey?.trim();
      const normalizedCanonicalName = override.canonicalName.trim();
      if (!normalizedSourceKey) {
        throw new Error('Model mapping override requires sourceKey');
      }

      const normalizedOverride: RouteModelMappingOverride = {
        ...override,
        sourceKey: normalizedSourceKey,
        canonicalName: normalizedCanonicalName,
      };

      const idx = overrides.findIndex(existing => {
        if (existing.id === normalizedOverride.id) {
          return true;
        }

        return existing.sourceKey === normalizedSourceKey;
      });

      if (idx >= 0) {
        overrides[idx] = {
          ...overrides[idx],
          ...normalizedOverride,
          id: overrides[idx].id,
          createdAt: overrides[idx].createdAt,
          updatedAt: Date.now(),
        };
      } else {
        overrides.push({
          ...normalizedOverride,
          id: normalizedOverride.id,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
      await this.saveConfig();
      return idx >= 0 ? overrides[idx] : overrides[overrides.length - 1];
    });
  }

  async upsertRouteModelDisplayItem(
    displayItem: RouteModelDisplayItem
  ): Promise<RouteModelDisplayItem> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const items = this.config.routing!.modelRegistry.displayItems;

      const normalizedDisplayItem = normalizeRouteModelDisplayItem(displayItem);
      if (!normalizedDisplayItem.canonicalName) {
        throw new Error('Model display item requires canonicalName');
      }
      if (normalizedDisplayItem.sourceKeys.length === 0 && !normalizedDisplayItem.autoCollect) {
        throw new Error('Model display item requires sourceKeys');
      }

      const duplicate = items.find(
        existing =>
          existing.canonicalName === normalizedDisplayItem.canonicalName &&
          existing.id !== normalizedDisplayItem.id
      );
      if (duplicate) {
        throw new Error(
          `Model display item already exists for ${normalizedDisplayItem.canonicalName}`
        );
      }

      const idx = items.findIndex(existing => existing.id === normalizedDisplayItem.id);
      const existingItem = idx >= 0 ? items[idx] : undefined;
      const existingPriorityConfig = normalizeDisplayItemPriorityConfig(
        existingItem?.priorityConfig
      );
      const priorityChanged =
        !existingItem ||
        !hasSameRoutingPriorityConfig(
          existingPriorityConfig,
          normalizedDisplayItem.priorityConfig!
        );
      const affinityInvalidatedAt = priorityChanged
        ? nextAffinityInvalidationBoundary(existingPriorityConfig.affinityInvalidatedAt, Date.now())
        : existingPriorityConfig.affinityInvalidatedAt;
      const nextDisplayItem: RouteModelDisplayItem = {
        ...normalizedDisplayItem,
        priorityConfig: {
          ...normalizedDisplayItem.priorityConfig!,
          ...(affinityInvalidatedAt ? { affinityInvalidatedAt } : {}),
        },
      };

      if (idx >= 0) {
        items[idx] = {
          ...items[idx],
          ...nextDisplayItem,
          createdAt: items[idx].createdAt,
          updatedAt: Date.now(),
        };
      } else {
        items.push({
          ...nextDisplayItem,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      }

      await this.saveConfig();
      return idx >= 0 ? items[idx] : items[items.length - 1];
    });
  }

  async deleteRouteModelDisplayItem(displayItemId: string): Promise<boolean> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const items = this.config.routing!.modelRegistry.displayItems;
      const before = items.length;
      this.config.routing!.modelRegistry.displayItems = items.filter(
        item => item.id !== displayItemId
      );
      if (this.config.routing!.modelRegistry.displayItems.length < before) {
        await this.saveConfig();

        return true;
      }

      return false;
    });
  }

  async updateRouteVendorPriorityConfig(
    vendor: RouteModelVendor,
    priorityConfig: RouteVendorPriorityConfig
  ): Promise<RouteModelRegistryConfig> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      this.config.routing!.modelRegistry.vendorPriorities[vendor] =
        normalizeVendorPriorityConfig(priorityConfig);
      await this.saveConfig();
      return this.config.routing!.modelRegistry;
    });
  }

  async deleteRouteModelMappingOverride(overrideId: string): Promise<boolean> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      const overrides = this.config.routing!.modelRegistry.overrides;
      const before = overrides.length;
      this.config.routing!.modelRegistry.overrides = overrides.filter(o => o.id !== overrideId);
      if (this.config.routing!.modelRegistry.overrides.length < before) {
        await this.saveConfig();
        return true;
      }
      return false;
    });
  }

  // ============= 分析统计 =============

  async updateRouteAnalyticsConfig(
    updates: Partial<RouteAnalyticsConfig>
  ): Promise<RouteAnalyticsConfig> {
    return this.mutateConfig(async () => {
      if (!this.config) throw new Error('Config not loaded');
      this.normalizeRoutingConfig(this.config);
      this.config.routing!.analytics.config = {
        ...this.config.routing!.analytics.config,
        ...updates,
      };
      await this.saveConfig();
      return this.config.routing!.analytics.config;
    });
  }

  async upsertRouteAnalyticsBuckets(buckets: RouteAnalyticsBucket[]): Promise<void> {
    if (!this.config || buckets.length === 0) return;
    this.normalizeRoutingConfig(this.config);
    const storage = getApplicationStorage();
    if (storage) {
      storage.assertWritable();
      storage.documents.upsertCollection(
        'route-analytics-state',
        'buckets',
        Object.fromEntries(buckets.map(bucket => [bucket.bucketKey, bucket]))
      );
      storage.documents.pruneAnalytics();
    }
    for (const b of buckets) {
      this.config.routing!.analytics.buckets[b.bucketKey] = b;
    }
    if (!storage) await this.saveRouteAnalyticsState();
  }

  async resetRouteAnalytics(params?: {
    cliType?: RouteCliType;
    routeRuleId?: string;
  }): Promise<void> {
    if (!this.config) throw new Error('Config not loaded');
    this.normalizeRoutingConfig(this.config);
    if (!params?.cliType && !params?.routeRuleId) {
      this.config.routing!.analytics.buckets = {};
    } else {
      const buckets = this.config.routing!.analytics.buckets;
      for (const key of Object.keys(buckets)) {
        const b = buckets[key];
        if (params?.cliType && b.cliType !== params.cliType) continue;
        if (params?.routeRuleId && b.routeRuleId !== params.routeRuleId) continue;
        delete buckets[key];
      }
    }
    await this.saveRouteAnalyticsState();
  }

  async pruneRouteAnalyticsBuckets(retentionDays?: number, now?: number): Promise<number> {
    if (!this.config) return 0;
    this.normalizeRoutingConfig(this.config);
    const days = retentionDays ?? this.config.routing!.analytics.config.retentionDays;
    const cutoff = (now ?? Date.now()) - days * 24 * 60 * 60 * 1000;
    const buckets = this.config.routing!.analytics.buckets;
    let pruned = 0;
    for (const key of Object.keys(buckets)) {
      if (buckets[key].bucketStart < cutoff) {
        delete buckets[key];
        pruned++;
      }
    }
    if (pruned > 0) await this.saveRouteAnalyticsState();
    return pruned;
  }

  /**
   * 同步获取当前内存中的完整配置（不触发 IO）
   */
  exportConfigSync() {
    return this.config;
  }
}

// 导出单例
export const unifiedConfigManager = new UnifiedConfigManager();
