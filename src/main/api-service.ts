/**
 * 输入: TokenService (获取 Token), HttpClient (HTTP 请求), RequestManager (请求管理), UnifiedConfigManager (配置管理)
 * 输出: DetectionResult (含签到统计, 检测状态持久化), BalanceInfo, StatusInfo, API 响应数据与认证失败状态
 * 定位: 服务层 - 处理所有外部站点的 API 请求，管理请求生命周期和错误处理，获取签到统计，持久化检测状态
 *
 * DetectionRequestContext: 多账户检测上下文
 * - accountId: 账户 ID，用于账户级缓存写入
 * - browserSlot: 浏览器槽位索引（0=主浏览器，N=隔离浏览器），由账户在站点中的位置决定
 *
 * 并发安全: fetchWithBrowserFallback 在 sharedPage 被并发任务关闭时
 * 自动检测 Target closed 等异常并重试创建新页面
 * Bot/Cloudflare 回退复用浏览器 Cookie/UA，但 API 请求始终由 Electron 主进程网络栈发起
 * AnyRouter 完整刷新失败时，可汇总已有 API Key 直连获取的模型
 *
 * 🔄 自引用: 当此文件变更时，更新:
 * - 本文件头注释
 * - src/main/FOLDER_INDEX.md
 * - PROJECT_INDEX.md
 */

import type { SiteConfig } from './types/token';
import { BUILTIN_GROUP_IDS, getApiKeyAvailability, isAnyRouterSite } from '../shared/types/site';
import { httpGet } from './utils/http-client';
import { requestManager, RequestManager } from './utils/request-manager';
import {
  buildLoginExpiredErrorMessage,
  isAuthFailureResponse,
  isAuthFailureText,
  mergeApiKeysPreservingRawValue,
} from './token-service';
import { getAllUserIdHeaders } from '../shared/utils/headers';
import { isSameLocalDay } from '../shared/utils/date';
import Logger from './utils/logger';
import { unifiedConfigManager } from './unified-config-manager';
import { captureSiteDailySnapshot } from './overview-service';
import { fetchApiKeyModels } from './local-api-key-service';
import { runOnPageQueue } from './utils/page-exec-queue';
import {
  isModelLog,
  aggregateUsageData as sharedAggregateUsageData,
  type LogItem,
} from '../shared/utils/log-filter';
import type { CheckinStats, DetectionCacheData } from '../shared/types/site';
import {
  getSiteTypeProfile as getRegisteredSiteTypeProfile,
  resolveSiteType,
} from './site-type-registry';
import { detectSiteType } from './site-type-detector';
import {
  buildApiKeyHeaders,
  buildVersionedApiUrl,
  resolveApiKeyForUse,
} from '../shared/utils/apiConfig';

interface DetectionResult {
  name: string;
  url: string;
  status: string;
  models: string[];
  modelsOnly?: boolean;
  balance?: number;
  todayUsage?: number;
  todayPromptTokens?: number;
  todayCompletionTokens?: number;
  todayTotalTokens?: number;
  todayRequests?: number;
  error?: string;
  issues?: string[];
  has_checkin: boolean;
  can_check_in?: boolean;
  apiKeys?: any[];
  userGroups?: Record<string, { desc: string; ratio: number }>;
  modelPricing?: any;
  lastRefresh?: number;
  accountId?: string;
  checkinStats?: CheckinStats;
}

function collectApiKeyGroupIssues(
  apiKeys: Array<{ id?: unknown; token_id?: unknown; name?: unknown; group?: unknown }> | undefined,
  userGroups: Record<string, unknown> | undefined
): string[] {
  if (!apiKeys || !userGroups) {
    return [];
  }

  const knownGroups = new Set(Object.keys(userGroups));
  const issues = new Set<string>();

  for (const apiKey of apiKeys) {
    const group = typeof apiKey.group === 'string' ? apiKey.group.trim() : '';
    if (!group || knownGroups.has(group)) {
      continue;
    }

    const name = typeof apiKey.name === 'string' ? apiKey.name.trim() : '';
    const identifier = name || apiKey.id || apiKey.token_id || '未命名 API Key';
    issues.add(`API Key「${identifier}」所属分组「${group}」不在当前用户分组列表中`);
  }

  return [...issues];
}

function shouldPreserveCompletedCheckin(params: {
  previousCanCheckIn?: boolean;
  previousLastRefresh?: number;
  nextHasCheckin?: boolean;
  nextCanCheckIn?: boolean;
}): boolean {
  return (
    params.nextHasCheckin !== false &&
    params.nextCanCheckIn !== false &&
    params.previousCanCheckIn === false &&
    isSameLocalDay(params.previousLastRefresh)
  );
}

function mapCachedCheckinStats(cache?: DetectionCacheData): CheckinStats | undefined {
  if (!cache?.checkin_stats) {
    return undefined;
  }

  return {
    todayQuota: cache.checkin_stats.today_quota,
    checkinCount: cache.checkin_stats.checkin_count,
    totalCheckins: cache.checkin_stats.total_checkins,
    siteType: cache.checkin_stats.site_type,
  };
}

function resolveNextApiKeysCache(
  existingApiKeys: any[] | undefined,
  incomingApiKeys: any[] | undefined
): any[] | undefined {
  if (!Array.isArray(incomingApiKeys)) {
    return existingApiKeys;
  }

  if (
    incomingApiKeys.length === 0 &&
    Array.isArray(existingApiKeys) &&
    existingApiKeys.length > 0
  ) {
    return existingApiKeys;
  }

  return mergeApiKeysPreservingRawValue(existingApiKeys, incomingApiKeys);
}

function resolveNextModelsCache(
  existingModels: string[] | undefined,
  incomingModels: string[] | undefined
): string[] {
  if (!Array.isArray(incomingModels)) {
    return Array.isArray(existingModels) ? existingModels : [];
  }

  if (incomingModels.length === 0 && Array.isArray(existingModels) && existingModels.length > 0) {
    return existingModels;
  }

  return incomingModels;
}

function resolveNextRecordCache<T extends Record<string, unknown>>(
  existingValue: T | undefined,
  incomingValue: T | undefined
): T | undefined {
  if (!incomingValue) {
    return existingValue;
  }

  if (
    Object.keys(incomingValue).length === 0 &&
    existingValue &&
    Object.keys(existingValue).length > 0
  ) {
    return existingValue;
  }

  return incomingValue;
}

function extractModelIdsFromPricing(modelPricing: any): string[] {
  if (
    !modelPricing?.data ||
    typeof modelPricing.data !== 'object' ||
    Array.isArray(modelPricing.data)
  ) {
    return [];
  }

  return Object.keys(modelPricing.data)
    .map(modelId => modelId.trim())
    .filter(Boolean);
}

function resolveNextModelPricingCache(
  existingModelPricing: any | undefined,
  incomingModelPricing: any | undefined
): any | undefined {
  if (!incomingModelPricing) {
    return existingModelPricing;
  }

  if (
    extractModelIdsFromPricing(incomingModelPricing).length === 0 &&
    extractModelIdsFromPricing(existingModelPricing).length > 0
  ) {
    return existingModelPricing;
  }

  return incomingModelPricing;
}

function asObjectPayload(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 检测请求上下文（多账户支持） */
export interface DetectionRequestContext {
  accountId?: string;
  /** 浏览器槽位索引（0=主浏览器，N=第N+1个账号的隔离浏览器） */
  browserSlot?: number;
  /** 跳过 requestManager HTTP 响应缓存（手动强制刷新时置 true） */
  skipHttpCache?: boolean;
}

interface DetectionAuthContext {
  userId?: string;
  accessToken?: string;
}

// 今日使用统计
interface TodayUsageStats {
  todayUsage: number;
  todayPromptTokens: number;
  todayCompletionTokens: number;
  todayTotalTokens: number;
  todayRequests: number;
}

// 日志响应接口
interface LogResponse {
  success: boolean;
  data: {
    items: LogItem[];
    total: number;
  };
  message?: string;
}

// 端点缓存条目
interface EndpointCacheEntry {
  authFingerprint: string;
  modelsEndpoint?: string;
  balanceEndpoint?: string;
  updatedAt: number;
}

export class ApiService {
  private tokenService: any;
  /** 同站点检测串行队列 */
  private siteDetectionTails = new Map<string, Promise<void>>();
  /** 端点缓存：记住每个站点上次成功的 models/balance 端点 */
  private endpointCache = new Map<string, EndpointCacheEntry>();
  private static readonly EP_CACHE_TTL = 30 * 60 * 1000; // 30 分钟
  private static readonly EP_CACHE_MAX = 500;

  constructor(tokenService?: any, _tokenStorage?: any) {
    this.tokenService = tokenService;
    // tokenStorage 参数已废弃，使用 unifiedConfigManager 替代
  }

  invalidate(): void {
    this.endpointCache.clear();
    this.siteDetectionTails.clear();
  }

  // ============= 多账户缓存辅助 =============

  private resolveCacheOwner(siteUrl: string, explicitAccountId?: string) {
    const site = unifiedConfigManager.getSiteByUrl(siteUrl);
    if (!site) return { site: undefined, account: undefined };
    if (!explicitAccountId) return { site, account: undefined };
    const account = unifiedConfigManager.getAccountById(explicitAccountId);
    if (!account || account.site_id !== site.id) return { site, account: undefined };
    return { site, account };
  }

  private resolveDetectionAuth(
    site: SiteConfig,
    context?: DetectionRequestContext
  ): DetectionAuthContext {
    if (context?.accountId) {
      const { account } = this.resolveCacheOwner(site.url, context.accountId);
      if (account?.access_token && account.user_id) {
        return {
          accessToken: account.access_token,
          userId: String(account.user_id),
        };
      }
    }

    const legacyAccessToken =
      typeof (site as { access_token?: unknown }).access_token === 'string'
        ? (site as { access_token?: string }).access_token
        : undefined;

    return {
      accessToken: site.system_token || legacyAccessToken,
      userId: site.user_id ? String(site.user_id) : undefined,
    };
  }

  private resolveSiteType(site: SiteConfig) {
    return resolveSiteType(site);
  }

  private getSiteTypeProfile(site: SiteConfig) {
    return getRegisteredSiteTypeProfile(this.resolveSiteType(site));
  }

  private async ensureSiteType(site: SiteConfig): Promise<SiteConfig> {
    if (site.site_type) {
      return site;
    }

    const detection = await detectSiteType(site.url);
    const resolvedSite: SiteConfig = {
      ...site,
      site_type: detection.siteType,
    };

    if (detection.detectionMethod === 'fallback') {
      Logger.warn('⚠️ [ApiService] 旧站点 site_type 未识别成功，本次运行回退默认类型但不持久化', {
        siteUrl: site.url,
      });
      delete resolvedSite.site_type;
      return resolvedSite;
    }

    const persistedSite = site.id
      ? unifiedConfigManager.getSiteById(site.id)
      : unifiedConfigManager.getSiteByUrl(site.url);

    if (persistedSite) {
      await unifiedConfigManager.updateSite(persistedSite.id, {
        site_type: detection.siteType,
      });
    }

    Logger.info('🧭 [ApiService] 首次检测并持久化旧站点 site_type', {
      siteUrl: site.url,
      siteType: detection.siteType,
      detectionMethod: detection.detectionMethod,
    });

    return resolvedSite;
  }

  private async updateDetectionCache(
    siteUrl: string,
    accountId: string | undefined,
    updater: (current?: DetectionCacheData) => DetectionCacheData
  ): Promise<void> {
    const { site, account } = this.resolveCacheOwner(siteUrl, accountId);
    if (!site) return;
    if (account) {
      await unifiedConfigManager.updateAccountCachedData(account.id, updater);
      return;
    }
    await unifiedConfigManager.updateSite(site.id, { cached_data: updater(site.cached_data) });
  }

  private getPersistedDetectionCache(
    siteUrl: string,
    accountId?: string
  ): DetectionCacheData | undefined {
    const { site, account } = this.resolveCacheOwner(siteUrl, accountId);
    return account?.cached_data ?? site?.cached_data;
  }

  private async runSerializedForSite<T>(site: SiteConfig, task: () => Promise<T>): Promise<T> {
    const siteKey = (site.id || site.url.replace(/\/$/, '').toLowerCase()).toString();
    const previous = this.siteDetectionTails.get(siteKey) || Promise.resolve();
    let releaseCurrent = () => {};
    const current = new Promise<void>(resolve => {
      releaseCurrent = resolve;
    });
    const tail = previous.catch(() => {}).then(() => current);
    this.siteDetectionTails.set(siteKey, tail);
    await previous.catch(() => {});
    try {
      return await task();
    } finally {
      releaseCurrent();
      if (this.siteDetectionTails.get(siteKey) === tail) {
        this.siteDetectionTails.delete(siteKey);
      }
    }
  }

  // ============= 端点缓存方法 =============

  private epCacheKey(site: SiteConfig): string {
    return `${site.url.replace(/\/$/, '').toLowerCase()}|${site.user_id || 'anon'}`;
  }

  private epAuthFP(site: SiteConfig): string {
    const ak = site.api_key || '';
    const st = site.system_token || '';
    const combined = ak + '|' + st;
    let h = 0;
    for (let i = 0; i < combined.length; i++) h = ((h << 5) - h + combined.charCodeAt(i)) | 0;
    return `${site.user_id || ''}|${combined.length}|${h}`;
  }

  private getPersistedEpHints(site: SiteConfig) {
    return unifiedConfigManager.getSiteByUrl(site.url)?.cached_data?.endpoint_hints;
  }

  /** 读取端点缓存（内存 → 持久化回填） */
  private getEpCache(site: SiteConfig, type: 'models' | 'balance'): string | undefined {
    const key = this.epCacheKey(site);
    const fp = this.epAuthFP(site);

    // 1. 内存缓存命中
    const e = this.endpointCache.get(key);
    if (e && e.authFingerprint === fp && Date.now() - e.updatedAt <= ApiService.EP_CACHE_TTL) {
      e.updatedAt = Date.now();
      return type === 'models' ? e.modelsEndpoint : e.balanceEndpoint;
    }
    if (e) this.endpointCache.delete(key);

    // 2. 持久化回填（应用重启后恢复）
    const hints = this.getPersistedEpHints(site);
    if (hints) {
      const ep = type === 'models' ? hints.models_endpoint : hints.balance_endpoint;
      if (ep) {
        this.endpointCache.set(key, {
          authFingerprint: fp,
          modelsEndpoint: hints.models_endpoint,
          balanceEndpoint: hints.balance_endpoint,
          updatedAt: Date.now(),
        });
        return ep;
      }
    }
    return undefined;
  }

  /** 写入端点缓存（内存 + 持久化） */
  private setEpCache(site: SiteConfig, type: 'models' | 'balance', ep: string): void {
    const key = this.epCacheKey(site);
    const fp = this.epAuthFP(site);
    const prev = this.endpointCache.get(key);
    this.endpointCache.set(key, {
      authFingerprint: fp,
      modelsEndpoint: type === 'models' ? ep : prev?.modelsEndpoint,
      balanceEndpoint: type === 'balance' ? ep : prev?.balanceEndpoint,
      updatedAt: Date.now(),
    });
    // LRU 淘汰
    if (this.endpointCache.size > ApiService.EP_CACHE_MAX) {
      const oldest = Array.from(this.endpointCache.entries()).sort(
        (a, b) => a[1].updatedAt - b[1].updatedAt
      );
      for (let i = 0; i < this.endpointCache.size - ApiService.EP_CACHE_MAX; i++) {
        this.endpointCache.delete(oldest[i][0]);
      }
    }
    // 持久化（fire-and-forget）
    this.persistEpHints(site);
  }

  /** 清除端点缓存（内存 + 持久化） */
  private invalidateEpCache(site: SiteConfig, type?: 'models' | 'balance'): void {
    const key = this.epCacheKey(site);

    if (!type) {
      this.endpointCache.delete(key);
      this.persistEpHints(site, true);
      return;
    }

    // 仅清理当前类型，避免余额端点回退把模型端点缓存一并抹掉。
    const existing = this.endpointCache.get(key);
    const hints = this.getPersistedEpHints(site);
    const nextEntry: EndpointCacheEntry = {
      authFingerprint: this.epAuthFP(site),
      modelsEndpoint:
        type === 'models' ? undefined : (existing?.modelsEndpoint ?? hints?.models_endpoint),
      balanceEndpoint:
        type === 'balance' ? undefined : (existing?.balanceEndpoint ?? hints?.balance_endpoint),
      updatedAt: Date.now(),
    };

    if (!nextEntry.modelsEndpoint && !nextEntry.balanceEndpoint) {
      this.endpointCache.delete(key);
      this.persistEpHints(site, true);
      return;
    }

    this.endpointCache.set(key, nextEntry);
    this.persistEpHints(site);
  }

  /** 持久化端点提示到 config.json */
  private persistEpHints(site: SiteConfig, clear = false): void {
    const u = unifiedConfigManager.getSiteByUrl(site.url);
    if (!u) return;
    const existing = u.cached_data || ({} as NonNullable<typeof u.cached_data>);
    unifiedConfigManager
      .updateSite(u.id, {
        cached_data: {
          ...existing,
          endpoint_hints: clear ? undefined : this.getEpHintsSnapshot(site),
        },
      })
      .catch(() => {});
  }

  private getEpHintsSnapshot(site: SiteConfig) {
    const e = this.endpointCache.get(this.epCacheKey(site));
    if (!e) return undefined;
    return { models_endpoint: e.modelsEndpoint, balance_endpoint: e.balanceEndpoint };
  }

  private isRecoverableEmptySystemModelError(
    site: SiteConfig,
    error: any,
    forceAcceptEmpty: boolean
  ): boolean {
    if (forceAcceptEmpty || site.api_key) {
      return false;
    }

    const message = String(error?.message || error || '');
    return (
      message.includes('模型接口返回空数据') &&
      message.includes('登录可能已过期') &&
      this.resolveSiteType(site) !== 'sub2api'
    );
  }

  private getCachedModelFallback(
    site: SiteConfig,
    cachedData?: DetectionResult,
    context?: DetectionRequestContext
  ): string[] {
    if (
      !cachedData?.modelsOnly &&
      Array.isArray(cachedData?.models) &&
      cachedData.models.length > 0
    ) {
      return cachedData.models;
    }

    const persistedCache = this.getPersistedDetectionCache(site.url, context?.accountId);
    return Array.isArray(persistedCache?.models) ? persistedCache.models : [];
  }

  private resolveRepresentativeApiKeyValue(apiKeys: any[] | undefined): string {
    let selectedValue = '';
    let selectedRank = Number.NEGATIVE_INFINITY;

    for (const apiKey of apiKeys || []) {
      const rawValue = this.resolveCachedApiKeyValue(apiKey);
      if (
        !rawValue ||
        rawValue.includes('*') ||
        rawValue.includes('...') ||
        rawValue.includes('…')
      ) {
        continue;
      }

      const rank = this.getSub2ApiKeyHealthRank(apiKey);
      if (rank < 0) {
        continue;
      }

      if (!selectedValue || rank > selectedRank) {
        selectedValue = rawValue;
        selectedRank = rank;
      }
    }

    return selectedValue;
  }

  private async fetchModelsWithRepresentativeApiKey(
    site: SiteConfig,
    timeout: number,
    apiKeys: any[] | undefined,
    context?: DetectionRequestContext
  ): Promise<string[]> {
    const representativeApiKey = this.resolveRepresentativeApiKeyValue(apiKeys);
    if (!representativeApiKey) {
      return [];
    }

    let page: any = null;
    let pageRelease: (() => void) | undefined;
    try {
      const result = await this.getModels(
        { ...site, api_key: representativeApiKey },
        timeout,
        true,
        context
      );
      page = result.page;
      pageRelease = result.pageRelease;
      return result.models;
    } catch (error: any) {
      Logger.warn('⚠️ [ApiService] 使用代表 API Key 获取模型失败:', error?.message || error);
      return [];
    } finally {
      if (pageRelease) {
        try {
          if (
            page &&
            typeof page.isClosed === 'function' &&
            typeof page.close === 'function' &&
            !page.isClosed()
          ) {
            await page.close();
          }
        } catch {
          // ignore
        }

        try {
          pageRelease();
        } catch (error: any) {
          Logger.warn(
            '[ApiService] representative API key model page release failed:',
            error?.message
          );
        }
      }
    }
  }

  async detectSite(
    site: SiteConfig,
    timeout: number,
    quickRefresh: boolean = false,
    cachedData?: DetectionResult,
    forceAcceptEmpty: boolean = false,
    context?: DetectionRequestContext
  ): Promise<DetectionResult> {
    const shouldSerialize = Boolean(context?.accountId);

    const run = async (): Promise<DetectionResult> => {
      // 手动强制刷新需穿透 requestManager 的 HTTP 响应缓存
      if (quickRefresh && !context?.skipHttpCache) {
        context = { ...context, skipHttpCache: true };
      }
      site = await this.ensureSiteType(site);
      const detectionAuth = this.resolveDetectionAuth(site, context);
      let sharedPage: any = null;
      let pageRelease: (() => void) | undefined = undefined;
      let balancePageRelease: (() => void) | undefined = undefined;

      try {
        // 获取模型列表（可能会创建浏览器页面）
        let models: string[] = [];
        let deferredModelError: any = null;
        const siteType = this.resolveSiteType(site);
        try {
          const modelsResult = await this.getModels(site, timeout, forceAcceptEmpty, context);
          models = modelsResult.models;
          sharedPage = modelsResult.page;
          pageRelease = modelsResult.pageRelease;
        } catch (modelError: any) {
          if (!this.isRecoverableEmptySystemModelError(site, modelError, forceAcceptEmpty)) {
            throw modelError;
          }

          deferredModelError = modelError;
          Logger.warn(
            '⚠️ [ApiService] 系统 token 模型端点返回空数据，继续获取扩展数据后再恢复模型:',
            modelError?.message || modelError
          );
        }

        // 如果创建了浏览器页面，确保Cloudflare验证完成
        if (sharedPage) {
          Logger.info('🛡️ [ApiService] 检测到使用浏览器页面，确保Cloudflare验证完成...');
          await this.waitForCloudflareChallenge(sharedPage, 120000);
        }

        // 获取余额和今日消费，复用浏览器页面
        const balanceData = await this.getBalanceAndUsage(site, timeout, sharedPage, context);

        // 如果 getBalanceAndUsage 创建了新的浏览器页面，需要在最后释放
        balancePageRelease = balanceData?.pageRelease;

        // 获取扩展数据，复用浏览器页面
        let apiKeys, userGroups, modelPricing;

        if (this.tokenService && detectionAuth.accessToken && detectionAuth.userId) {
          try {
            Logger.info('📦 [ApiService] 获取扩展数据...');
            const authUserId = parseInt(detectionAuth.userId, 10);
            const tokenRequestContext = {
              siteType,
              ...(context?.browserSlot !== undefined ? { browserSlot: context.browserSlot } : {}),
              proxyUrl: site.proxy_url,
            };

            // 并行获取所有扩展数据，传入共享的浏览器页面
            const [apiKeysResult, userGroupsResult, modelPricingResult] = await Promise.allSettled([
              this.tokenService.fetchApiTokens(
                site.url,
                authUserId,
                detectionAuth.accessToken,
                tokenRequestContext
              ),
              this.tokenService.fetchUserGroups(
                site.url,
                authUserId,
                detectionAuth.accessToken,
                sharedPage,
                siteType,
                { proxyUrl: site.proxy_url }
              ),
              this.tokenService.fetchModelPricing(
                site.url,
                authUserId,
                detectionAuth.accessToken,
                sharedPage,
                siteType,
                { proxyUrl: site.proxy_url }
              ),
            ]);

            const authFailureResult = [apiKeysResult, userGroupsResult, modelPricingResult].find(
              result => result.status === 'rejected' && this.isAuthError(result.reason)
            );
            if (authFailureResult?.status === 'rejected') {
              throw authFailureResult.reason;
            }

            if (apiKeysResult.status === 'fulfilled' && apiKeysResult.value) {
              apiKeys = apiKeysResult.value;
              Logger.info(`✅ [ApiService] 获取到 ${apiKeys?.length || 0} 个API Keys`);
            }

            if (userGroupsResult.status === 'fulfilled' && userGroupsResult.value) {
              userGroups = userGroupsResult.value;
              Logger.info(
                `✅ [ApiService] 获取到 ${Object.keys(userGroups || {}).length} 个用户分组`
              );
            }

            if (modelPricingResult.status === 'fulfilled' && modelPricingResult.value) {
              modelPricing = modelPricingResult.value;
              Logger.info(`✅ [ApiService] 获取到模型定价信息`);
            }

            if (
              this.resolveSiteType(site) === 'sub2api' &&
              Array.isArray(apiKeys) &&
              apiKeys.length > 0
            ) {
              const groupedModelData = await this.fetchSub2ApiGroupedModels(
                site,
                apiKeys,
                userGroups,
                context
              );
              if (groupedModelData.models.length > 0) {
                models = groupedModelData.models;
                modelPricing = groupedModelData.modelPricing;
                Logger.info(
                  `✅ [ApiService] sub2api 已按分组补全模型映射，共 ${models.length} 个模型`
                );
              }
            }

            if (models.length === 0) {
              const pricingModels = extractModelIdsFromPricing(modelPricing);
              if (pricingModels.length > 0) {
                models = pricingModels;
                Logger.info(
                  `✅ [ApiService] 已从模型定价数据恢复模型列表，共 ${models.length} 个模型`
                );
              }
            }

            if (
              models.length === 0 &&
              this.resolveSiteType(site) !== 'sub2api' &&
              Array.isArray(apiKeys) &&
              apiKeys.length > 0
            ) {
              const apiKeyModels = await this.fetchModelsWithRepresentativeApiKey(
                site,
                timeout,
                apiKeys,
                context
              );
              if (apiKeyModels.length > 0) {
                models = apiKeyModels;
                Logger.info(
                  `✅ [ApiService] 已通过代表 API Key 恢复模型列表，共 ${models.length} 个模型`
                );
              }
            }
          } catch (error: any) {
            if (this.isAuthError(error)) {
              throw error;
            }
            Logger.error('⚠️ [ApiService] 获取扩展数据失败:', error.message);
          }
        }

        if (models.length === 0 && deferredModelError) {
          const cachedModels = this.getCachedModelFallback(site, cachedData, context);
          if (cachedModels.length > 0) {
            models = cachedModels;
            Logger.info(`ℹ️ [ApiService] 已沿用缓存模型列表，共 ${models.length} 个模型`);
          } else {
            Logger.warn(
              '⚠️ [ApiService] 模型端点为空且无可用模型兜底，保留本次刷新为成功以避免误判登录过期'
            );
          }
        }

        Logger.info('📤 [ApiService] 准备返回结果:');
        Logger.info('   - name:', site.name);
        Logger.info('   - apiKeys:', apiKeys ? `${apiKeys.length}个` : '无');
        Logger.info('   - userGroups:', userGroups ? `${Object.keys(userGroups).length}个` : '无');
        Logger.info('   - modelPricing:', modelPricing ? '有' : '无');

        // 检测是否支持签到功能（智能两步检测）
        let hasCheckin = false;
        let canCheckIn: boolean | undefined = undefined;

        if (this.tokenService && detectionAuth.accessToken && detectionAuth.userId) {
          try {
            Logger.info('🔍 [ApiService] 开始签到功能检测...');

            // 步骤1：检查站点配置（/api/status 的 check_in_enabled）
            let siteConfigSupports = false;

            if (site.force_enable_checkin) {
              // 用户强制启用，跳过所有检查
              Logger.info('⚙️ [ApiService] 用户强制启用签到，跳过站点配置检查');
              siteConfigSupports = true;
            } else {
              // 检查站点配置（传入共享页面以绕过Cloudflare）
              siteConfigSupports = await this.tokenService.checkSiteSupportsCheckIn(
                site.url,
                sharedPage
              );
            }

            // 步骤2：获取签到状态（仅当站点配置支持或用户强制启用时）
            if (siteConfigSupports) {
              hasCheckin = true;

              // 站点配置支持签到（或用户强制启用），获取签到状态
              const checkInStatus = await this.tokenService.fetchCheckInStatus(
                site.url,
                parseInt(detectionAuth.userId, 10),
                detectionAuth.accessToken,
                sharedPage, // 传入共享页面以绕过Cloudflare
                site.site_type
              );

              // 如果签到状态接口返回了有效数据
              if (checkInStatus !== undefined) {
                canCheckIn = checkInStatus;
                Logger.info(
                  `✅ [ApiService] 签到功能检测: 支持=${hasCheckin}, 可签到=${canCheckIn}`
                );
              } else {
                // 签到状态接口不可用
                Logger.info(
                  '⚠️ [ApiService] 站点配置支持签到，但签到状态接口不可用，保留支持状态并标记可签到状态未知'
                );
              }
            } else {
              // 站点配置不支持签到，且用户未强制启用
              Logger.info('ℹ️ [ApiService] 站点不支持签到功能 (check_in_enabled=false)');
              Logger.info('💡 [ApiService] 如需强制启用，请在站点配置中勾选"强制启用签到"');
            }
          } catch (error: any) {
            Logger.info('⚠️ [ApiService] 签到功能检测失败:', error.message);
          }
        }

        // 获取签到统计数据（仅 New API 且已签到的站点）
        let checkinStats: CheckinStats | undefined = undefined;

        if (
          this.tokenService &&
          detectionAuth.accessToken &&
          detectionAuth.userId &&
          hasCheckin &&
          canCheckIn === false
        ) {
          try {
            Logger.info('📊 [ApiService] 获取签到统计数据...');
            checkinStats = await this.tokenService.fetchCheckinStats(
              site.url,
              parseInt(detectionAuth.userId, 10),
              detectionAuth.accessToken,
              sharedPage
            );
            if (checkinStats) {
              Logger.info(
                `✅ [ApiService] 签到统计获取成功: 今日=${checkinStats.todayQuota}, 本月=${checkinStats.checkinCount}次`
              );
            }
          } catch (error: any) {
            Logger.info('⚠️ [ApiService] 获取签到统计失败:', error.message);
          }
        }

        const persistedDetectionCache = this.getPersistedDetectionCache(
          site.url,
          context?.accountId
        );
        const preserveCompletedCheckinFromRuntime = shouldPreserveCompletedCheckin({
          previousCanCheckIn: cachedData?.can_check_in,
          previousLastRefresh: cachedData?.lastRefresh,
          nextHasCheckin: hasCheckin,
          nextCanCheckIn: canCheckIn,
        });
        const preserveCompletedCheckinFromPersistedCache = shouldPreserveCompletedCheckin({
          previousCanCheckIn: persistedDetectionCache?.can_check_in,
          previousLastRefresh: persistedDetectionCache?.last_refresh,
          nextHasCheckin: hasCheckin,
          nextCanCheckIn: canCheckIn,
        });
        const preserveCompletedCheckin =
          preserveCompletedCheckinFromRuntime || preserveCompletedCheckinFromPersistedCache;

        const effectiveCanCheckIn = preserveCompletedCheckin ? false : canCheckIn;
        const effectiveCheckinStats =
          checkinStats ||
          (preserveCompletedCheckin
            ? cachedData?.checkinStats || mapCachedCheckinStats(persistedDetectionCache)
            : undefined);
        const issues = collectApiKeyGroupIssues(apiKeys, userGroups);

        const result = {
          name: site.name,
          url: site.url,
          status: '成功',
          models,
          balance: balanceData?.balance,
          todayUsage: balanceData?.todayUsage,
          todayPromptTokens: balanceData?.todayPromptTokens,
          todayCompletionTokens: balanceData?.todayCompletionTokens,
          todayTotalTokens: balanceData?.todayTotalTokens,
          todayRequests: balanceData?.todayRequests,
          error: undefined,
          issues,
          has_checkin: hasCheckin,
          can_check_in: effectiveCanCheckIn, // 添加签到状态
          apiKeys,
          userGroups,
          modelPricing,
          lastRefresh: Date.now(), // 添加最后刷新时间
          checkinStats: effectiveCheckinStats, // 签到统计数据 (New API)
          accountId: context?.accountId,
        };

        // 保存缓存数据到统一配置（成功时）
        if (detectionAuth.accessToken && detectionAuth.userId) {
          try {
            await this.saveCachedDisplayData(site.url, result, context);
          } catch (error: any) {
            Logger.error('⚠️ [ApiService] 保存缓存数据失败:', error.message);
          }
        }

        return result;
      } catch (error: any) {
        if (isAnyRouterSite(site.name) && !error?.isIpBlocked && !this.isAuthError(error)) {
          try {
            const modelsOnly = await this.refreshAnyRouterModels(
              site,
              timeout,
              cachedData,
              context
            );
            if (modelsOnly) return modelsOnly;
          } catch {
            Logger.warn('[ApiService] 保存 AnyRouter 模型刷新结果失败');
          }
        }

        // 失败时保留上次成功的展示数据（cachedData），仅更新 status/error
        const failedResult: DetectionResult = {
          ...(cachedData || {}),
          name: site.name,
          url: site.url,
          status: '失败',
          error: error.message,
          models: cachedData?.models || [],
          balance: cachedData?.balance,
          todayUsage: cachedData?.todayUsage,
          has_checkin: cachedData?.has_checkin || false,
        };

        // 失败时也记录检测状态与错误信息，但不覆盖已有的缓存展示数据
        if (detectionAuth.accessToken && detectionAuth.userId) {
          try {
            await this.saveLastDetectionStatus(
              site.url,
              failedResult.status,
              failedResult.error,
              context
            );
          } catch (e: any) {
            Logger.error('⚠️ [ApiService] 保存失败检测状态失败:', e.message);
          }
        }

        return failedResult;
      } finally {
        // 释放浏览器引用（如果创建了页面）
        if (pageRelease) {
          try {
            Logger.info('🔒 [ApiService] 释放浏览器引用 (getModels)');
            pageRelease?.();
          } catch (error: any) {
            Logger.error('⚠️ [ApiService] 释放浏览器引用失败:', error.message);
          }
        }

        // 释放 getBalanceAndUsage 可能创建的浏览器引用
        if (balancePageRelease) {
          try {
            Logger.info('🔒 [ApiService] 释放浏览器引用 (getBalanceAndUsage)');
            balancePageRelease();
          } catch (error: any) {
            Logger.error('⚠️ [ApiService] 释放浏览器引用失败:', error.message);
          }
        }

        // ❗ 不再在这里主动关闭共享页面，交由 ChromeManager 统一管理生命周期
        // 原因：并发检测时多个站点可能复用同一个 Page，过早关闭会影响其他正在进行的检测任务
        // 如果需要彻底关闭浏览器，将由 ChromeManager 的引用计数与 cleanup 定时器负责清理
      }
    }; // end of run()

    return shouldSerialize ? this.runSerializedForSite(site, run) : run();
  }

  private async refreshAnyRouterModels(
    site: SiteConfig,
    timeout: number,
    cachedData?: DetectionResult,
    context?: DetectionRequestContext
  ): Promise<DetectionResult | undefined> {
    const accountId = context?.accountId;
    const owner = this.resolveCacheOwner(site.url, accountId);
    if (accountId && !owner.account) return undefined;

    const getKeys = ({ site: savedSite, account }: typeof owner) =>
      new Set(
        [
          resolveApiKeyForUse(
            (accountId ? account?.api_key : (savedSite?.api_key ?? site.api_key)) || ''
          ),
          ...(account?.local_api_keys || [])
            .filter(key => getApiKeyAvailability({ enabled: key.status }) !== 'inactive')
            .map(key => resolveApiKeyForUse(key.key, key.source)),
          ...((accountId ? account?.cached_data : savedSite?.cached_data)?.api_keys || [])
            .filter(key => getApiKeyAvailability(key) !== 'inactive')
            .map(key => this.resolveCachedApiKeyValue(key)),
        ].filter(Boolean)
      );

    const keys = [...getKeys(owner)];
    const deadline = Date.now() + timeout * 1000;
    const authScheme = owner.account?.routeAuthScheme;
    const modelLists = new Map<string, string[]>();
    const concurrency = 3;
    for (let start = 0; start < keys.length; start += concurrency) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const batch = keys.slice(start, start + concurrency);
      const results = await Promise.allSettled(
        batch.map(key =>
          fetchApiKeyModels(site.url, key, authScheme, {
            timeout: Math.min(remaining, 10000),
            proxyUrl: site.proxy_url,
          })
        )
      );
      for (const [index, result] of results.entries()) {
        if (result.status === 'fulfilled') modelLists.set(batch[index], result.value);
      }
    }
    if (modelLists.size === 0) return undefined;

    const latest = this.resolveCacheOwner(site.url, accountId);
    if (latest.site?.id !== owner.site?.id || latest.account?.routeAuthScheme !== authScheme) {
      return undefined;
    }
    const currentKeys = getKeys(latest);
    const lists = [...modelLists].filter(([key]) => currentKeys.has(key));
    if (lists.length === 0) return undefined;
    const models = [...new Set(lists.flatMap(([, modelList]) => modelList))];
    const previous = accountId ? latest.account?.cached_data : latest.site?.cached_data;
    await this.updateDetectionCache(site.url, accountId, existing => ({
      ...existing,
      models_only: models,
      status: '成功',
      error: undefined,
    }));

    const promptTokens = previous?.today_prompt_tokens ?? cachedData?.todayPromptTokens;
    const completionTokens = previous?.today_completion_tokens ?? cachedData?.todayCompletionTokens;
    Logger.info(`[ApiService] AnyRouter 仅刷新模型成功，共 ${models.length} 个模型`);
    return {
      ...cachedData,
      name: site.name,
      url: site.url,
      accountId,
      status: '成功',
      models,
      modelsOnly: true,
      error: undefined,
      issues:
        lists.length < currentKeys.size ? ['部分 API Key 未返回模型，列表可能不完整'] : undefined,
      balance: previous?.balance ?? cachedData?.balance,
      todayUsage: previous?.today_usage ?? cachedData?.todayUsage,
      todayPromptTokens: promptTokens,
      todayCompletionTokens: completionTokens,
      todayTotalTokens:
        promptTokens !== undefined && completionTokens !== undefined
          ? promptTokens + completionTokens
          : cachedData?.todayTotalTokens,
      todayRequests: previous?.today_requests ?? cachedData?.todayRequests,
      has_checkin: previous?.has_checkin ?? cachedData?.has_checkin ?? false,
      can_check_in: previous?.can_check_in ?? cachedData?.can_check_in,
      apiKeys: previous?.api_keys ?? cachedData?.apiKeys,
      userGroups: previous?.user_groups ?? cachedData?.userGroups,
      modelPricing: previous?.model_pricing ?? cachedData?.modelPricing,
      lastRefresh: previous?.last_refresh ?? cachedData?.lastRefresh,
      checkinStats: mapCachedCheckinStats(previous) ?? cachedData?.checkinStats,
    };
  }

  /**
   * 轻量级余额刷新（签到后使用）
   * 只获取余额和签到统计，不获取模型列表、API Keys 等
   *
   * @param site 站点配置
   * @param timeout 超时时间
   * @param checkinStats 签到统计数据（签到成功后传入）
   * @param browserPage 可选的浏览器页面（用于绕过Cloudflare）
   * @returns 更新后的余额和签到状态
   */
  async refreshBalanceOnly(
    site: SiteConfig,
    timeout: number,
    checkinStats?: CheckinStats,
    browserPage?: any,
    accountId?: string,
    options?: { skipHttpCache?: boolean }
  ): Promise<{
    success: boolean;
    balance?: number;
    canCheckIn?: boolean;
    checkinStats?: CheckinStats;
    error?: string;
  }> {
    Logger.info('💰 [ApiService] 轻量级余额刷新...');
    Logger.info(`📍 [ApiService] 站点: ${site.name}${accountId ? ` (account: ${accountId})` : ''}`);
    if (browserPage) {
      Logger.info('♻️ [ApiService] 使用浏览器页面刷新余额');
    }

    const authToken = site.system_token || site.api_key;
    const siteType = this.resolveSiteType(site);

    if (!authToken || (siteType !== 'sub2api' && !site.user_id)) {
      Logger.warn('⚠️ [ApiService] 缺少认证信息');
      return { success: false, error: '缺少认证信息' };
    }

    try {
      // 只获取余额（传入浏览器页面以绕过Cloudflare）；签到后跳过 HTTP 缓存避免回显签到前旧余额
      const balanceResult = await this.fetchBalance(
        site,
        timeout,
        authToken,
        browserPage,
        options?.skipHttpCache ? { skipHttpCache: true } : undefined
      );
      const balance = balanceResult?.balance;

      Logger.info(`✅ [ApiService] 余额刷新成功: ${balance}`);

      // 更新缓存数据（账户级或站点级）
      try {
        const checkinStatsCache = checkinStats
          ? {
              today_quota: checkinStats.todayQuota,
              checkin_count: checkinStats.checkinCount,
              total_checkins: checkinStats.totalCheckins,
              site_type: checkinStats.siteType,
            }
          : undefined;

        await this.updateDetectionCache(site.url, accountId, current => ({
          ...(current || {}),
          balance: balance,
          can_check_in: false,
          last_refresh: Date.now(),
          checkin_stats: checkinStatsCache || current?.checkin_stats,
        }));
        Logger.info('✅ [ApiService] 缓存数据已更新');
      } catch (cacheError: any) {
        Logger.warn('⚠️ [ApiService] 更新缓存数据失败:', cacheError.message);
      }

      return {
        success: true,
        balance,
        canCheckIn: false, // 签到成功后设为已签到
        checkinStats,
      };
    } catch (error: any) {
      Logger.error('❌ [ApiService] 余额刷新失败:', error.message);
      return { success: false, error: error.message };
    }
  }

  /**
   * 智能等待Cloudflare验证完成
   * @param page Puppeteer页面对象
   * @param maxWaitTime 最大等待时间（毫秒），默认2分钟；超时明确失败而非"继续执行"
   */
  private async waitForCloudflareChallenge(page: any, maxWaitTime: number = 120000): Promise<void> {
    Logger.info(
      `🛡️ [ApiService] 开始Cloudflare验证检测（最长等待${Math.round(maxWaitTime / 1000)}秒）...`
    );

    const startTime = Date.now();
    let lastLogTime = startTime;

    // 1. 等待body元素加载
    await page.waitForSelector('body', { timeout: 30000 });
    Logger.info('✅ [ApiService] 页面body已加载');

    // 2. 循环检测验证状态
    while (Date.now() - startTime < maxWaitTime) {
      try {
        // 检查页面是否已关闭（浏览器关闭会导致页面关闭）
        if (page.isClosed()) {
          throw new Error('浏览器已关闭，操作已取消');
        }

        // 2.1 检测是否仍在验证中
        const verificationStatus = await runOnPageQueue(page, () =>
          page.evaluate(() => {
            const doc = (globalThis as any).document;

            // 检测Cloudflare验证相关元素
            const cfChallenge = doc.querySelector('[class*="cf-challenge"]');
            const cfVerifying = doc.querySelector('[class*="cf-browser-verification"]');
            const cfLoading = doc.querySelector('[id*="challenge-stage"]');
            const cfSpinner = doc.querySelector('[class*="cf-spinner"]');

            // 检测标题
            const titleCheck =
              doc.title.includes('Just a moment') ||
              doc.title.includes('Checking your browser') ||
              doc.title.includes('Please wait');

            // 检测body class
            const bodyCheck =
              doc.body.className.includes('no-js') || doc.body.className.includes('cf-challenge');

            // 检测iframe（某些站点使用iframe进行验证）
            const iframeCheck = doc.querySelector('iframe[src*="challenges.cloudflare.com"]');

            const isVerifying = !!(
              cfChallenge ||
              cfVerifying ||
              cfLoading ||
              cfSpinner ||
              titleCheck ||
              bodyCheck ||
              iframeCheck
            );

            return {
              isVerifying,
              title: doc.title,
              bodyClass: doc.body.className,
            };
          })
        );

        // 每30秒输出一次日志
        const elapsed = Date.now() - startTime;
        if (elapsed - (lastLogTime - startTime) >= 30000) {
          Logger.info(
            `⏳ [ApiService] Cloudflare验证中... (${Math.floor(elapsed / 1000)}s / ${Math.floor(maxWaitTime / 1000)}s)`
          );
          lastLogTime = Date.now();
        }

        if (!verificationStatus.isVerifying) {
          Logger.info('✅ [ApiService] Cloudflare验证已完成');
          Logger.info(`   - 页面标题: ${verificationStatus.title}`);

          // 验证完成后额外等待2秒确保页面稳定
          await new Promise(resolve => setTimeout(resolve, 2000));

          // 等待网络空闲（最多3秒）
          try {
            await page.waitForNetworkIdle({ timeout: 3000 });
            Logger.info('✅ [ApiService] 网络已空闲');
          } catch (e) {
            Logger.info('⚠️ [ApiService] 网络未完全空闲，继续执行');
          }

          return;
        }

        // 仍在验证中，等待2秒后重新检测
        await new Promise(resolve => setTimeout(resolve, 2000));
      } catch (error: any) {
        // 如果是浏览器关闭错误，直接抛出
        if (error.message.includes('浏览器已关闭') || error.message.includes('操作已取消')) {
          Logger.info('⚠️ [ApiService] 检测到浏览器已关闭，停止Cloudflare验证等待');
          throw error;
        }

        // 检查页面是否已关闭
        if (page.isClosed()) {
          throw new Error('浏览器已关闭，操作已取消');
        }

        Logger.error('❌ [ApiService] 验证检测错误:', error.message);
        // 检测错误，等待3秒后继续
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }

    // 超时：明确失败，交由上层标记站点失败并提示用户完成人机验证
    throw new Error('Cloudflare 人机验证等待超时，请在弹出的浏览器窗口中完成验证后重新刷新');
  }

  /**
   * 检测是否为Cloudflare保护
   */
  private isCloudflareProtection(error: any): boolean {
    if (error.response?.status === 403) {
      const data = error.response?.data || '';
      const dataStr = typeof data === 'string' ? data : JSON.stringify(data);
      // 检测Cloudflare特征
      if (
        dataStr.includes('Just a moment') ||
        dataStr.includes('cf-mitigated') ||
        error.response?.headers?.['cf-mitigated'] === 'challenge'
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * 检测响应数据是否包含 IP 封锁信息
   */
  private isIpBlockedResponse(data: any): boolean {
    if (typeof data === 'string') {
      return data.includes('IP已被封锁') || data.includes('IP has been blocked');
    }
    const msg = data?.message || data?.error?.message || '';
    return msg.includes('IP已被封锁') || msg.includes('IP has been blocked');
  }

  private isBotDetectionPage(data: any): boolean {
    if (typeof data === 'string') {
      const lowerData = data.toLowerCase();
      // 检测常见的 Bot Detection 特征
      return (
        lowerData.includes('<!doctype html') ||
        lowerData.includes('<html') ||
        lowerData.includes('bot detection') ||
        lowerData.includes('bunkerweb') ||
        lowerData.includes('please wait while we check') ||
        lowerData.includes('checking your browser') ||
        lowerData.includes('just a moment')
      );
    }
    return false;
  }

  /**
   * 判断HTTP状态码是否为致命错误
   * 对于这些错误码，继续重试其它端点通常没有意义，可以直接结束当前站点检测
   *
   * 说明：
   * - 401/403/5xx 基本可以确认是权限/服务异常，继续尝试其它端点成功概率极低
   * - 404 在部分站点可能表示"当前端点不存在，但其它备用端点可用"，为兼容性考虑不视为致命
   */
  private isFatalHttpStatus(status?: number): boolean {
    if (!status) return false;
    const fatalStatuses = [400, 401, 403, 500, 502, 503, 504, 522];
    return fatalStatuses.includes(status);
  }

  /**
   * 判断是否为认证/授权错误（401/403）
   */
  private isAuthError(error: any): boolean {
    const status = error?.response?.status;
    if (isAuthFailureResponse(error?.response?.data, status)) {
      return true;
    }

    return isAuthFailureText(error?.message || error);
  }

  /**
   * 判断是否为证书错误（如证书过期/不受信任）
   */
  private isCertError(error: any): boolean {
    const code = error?.code;
    const msg = (error?.message || '').toLowerCase();
    return (
      code === 'CERT_HAS_EXPIRED' ||
      code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
      msg.includes('certificate has expired') ||
      msg.includes('certificate expired') ||
      msg.includes('unable to verify the first certificate')
    );
  }

  /**
   * 判断是否为 TLS 握手失败（连接建立阶段被中断，非证书/非 HTTP 错误）。
   *
   * 特征：Node/BoringSSL 在建立 TLS 连接时报 EPROTO，且伴随 handshake alert；
   * Electron net (Chromium) 则报 net::ERR_SSL_* 系列错误。
   * 典型场景：直连被网络阻断（需走代理），表现为 SSLV3_ALERT_HANDSHAKE_FAILURE。
   * 此类错误无 error.response，需要回退到浏览器会话（Chromium 会读取系统代理）才能连通。
   */
  private isTlsHandshakeError(error: any): boolean {
    const code = error?.code;
    const msg = (error?.message || '').toUpperCase();
    if (code === 'EPROTO') return true;
    return (
      msg.includes('HANDSHAKE_FAILURE') ||
      msg.includes('SSLV3_ALERT') ||
      msg.includes('TLSV1_ALERT') ||
      msg.includes('SSL ALERT') ||
      msg.includes('ERR_SSL')
    );
  }

  /** 站点级不可用错误（5xx / 连接失败 / DNS 解析失败），不应继续尝试其他端点 */
  private isSiteUnavailableError(error: any): boolean {
    // 直接检查 HTTP 响应状态码（覆盖 521 等 Cloudflare 错误）
    const status = error?.response?.status;
    if (status && status >= 500) return true;
    const msg = error?.message || '';
    const codeMatch = msg.match(/HTTP\s+(\d{3})/i);
    if (codeMatch && parseInt(codeMatch[1]) >= 500) return true;
    // 同时匹配 Node (E*) 与 Electron net (net::ERR_*) 两种错误形态，保证开发/打包一致
    const combined = `${error?.code || ''} ${msg}`.toUpperCase();
    return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|ERR_CONNECTION_REFUSED|ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_CLOSED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/.test(
      combined
    );
  }

  /**
   * 为认证错误添加友好提示
   *
   * 错误码语义：
   * - 401 Unauthorized: 未认证或认证失效（登录过期、access_token 失效）
   * - 403 Forbidden: 已认证但权限不足（账号被禁用、无权访问该资源）
   */
  private formatAuthError(error: any, originalMessage: string): string {
    const status = error?.response?.status;
    if (status === 401) {
      // 401 通常表示认证失效，可能是登录过期或 access_token 失效
      // 引导用户重新登录站点，这会同时更新 Cookie 和 access_token
      return `${originalMessage} (登录已过期或未登录，请点击"重新获取"登录站点)`;
    } else if (status === 403) {
      // 403 表示权限不足，可能是账号状态异常
      return `${originalMessage} (权限不足，请检查账号状态是否正常)`;
    }
    return originalMessage;
  }

  /**
   * 判断是否为超时错误
   */
  private isTimeoutError(error: any): boolean {
    if (!error) return false;
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') return true;
    const msg = String(error.message || '').toLowerCase();
    // axios: "timeout of Nms exceeded"; electronFetch: "Request timeout after Nms"; Chromium: "net::ERR_TIMED_OUT"
    if (msg.includes('err_timed_out') || msg.includes('etimedout')) return true;
    return msg.includes('timeout') && (msg.includes('exceeded') || msg.includes('after'));
  }

  /**
   * 仅保存最近一次检测状态和错误信息（不更新展示数据）
   * 当检测到认证失败（401）时，自动标记当前检测账户为 expired
   */
  private async saveLastDetectionStatus(
    siteUrl: string,
    status: string,
    error?: string,
    context?: DetectionRequestContext
  ): Promise<void> {
    try {
      const { site, account } = this.resolveCacheOwner(siteUrl, context?.accountId);
      if (!site) return;

      await this.updateDetectionCache(siteUrl, context?.accountId, existing => ({
        ...existing,
        status,
        error,
        last_refresh: Date.now(),
      }));
      Logger.info('✅ [ApiService] 最近一次检测状态已保存:', {
        siteUrl,
        status,
        accountId: account?.id,
      });
    } catch (e: any) {
      Logger.error('❌ [ApiService] 保存最近检测状态失败:', e.message);
    }
  }

  /**
   * 通用的带 Cloudflare 回退的 HTTP 请求
   * @param url 请求URL
   * @param headers 请求头
   * @param site 站点配置
   * @param timeout 超时时间（秒）
   * @param parseResponse 响应解析函数
   * @returns 解析后的数据
   */
  private async fetchWithBrowserFallback<T>(
    url: string,
    headers: Record<string, string>,
    site: SiteConfig,
    timeout: number,
    parseResponse: (data: any) => T,
    sharedPage?: any,
    cacheOptions?: { ttl?: number; skipCache?: boolean },
    context?: DetectionRequestContext
  ): Promise<{ result: T; page?: any; pageRelease?: () => void }> {
    Logger.info('📡 [ApiService] 发起请求:', url);

    // 生成缓存 key（基于 URL 和用户 ID）
    const cacheKey = RequestManager.key(url, site.user_id || 'anonymous');

    const fetchInBrowser = async (
      fallbackError?: any
    ): Promise<{
      result: T;
      page?: any;
      pageRelease?: () => void;
    }> => {
      // 如果有共享页面，优先复用；否则创建新页面
      let page = sharedPage;
      let pageRelease: (() => void) | null = null;

      const isClosed =
        page && typeof page.isClosed === 'function' ? Boolean(page.isClosed()) : false;
      if (isClosed) page = null;

      if (!page) {
        if (!this.tokenService) {
          throw new Error('TokenService 未初始化，无法创建浏览器页面');
        }

        const chromeManager = (this.tokenService as any).chromeManager;
        if (!chromeManager) {
          throw new Error('ChromeManager不可用');
        }

        Logger.info('🌐 [ApiService] 创建新浏览器页面...');
        const pageResult = await chromeManager.createPage(site.url, {
          slot: context?.browserSlot,
        });
        page = pageResult.page;
        pageRelease = pageResult.release;

        await this.waitForCloudflareChallenge(page, 120000); // 2分钟，超时明确失败
      } else {
        Logger.info('♻️ [ApiService] 复用共享浏览器页面');
      }

      try {
        Logger.info('📡 [ApiService] 使用浏览器会话调用 API...');
        const chromeManager = (this.tokenService as any).chromeManager;
        const userIdHeaders =
          site.user_id && this.getSiteTypeProfile(site).includeUserIdHeaders
            ? getAllUserIdHeaders(site.user_id)
            : {};
        const requestHeaders = { ...headers, ...userIdHeaders };

        const requestOnce = async () => {
          if (fallbackError && this.isTimeoutError(fallbackError)) {
            return (await runOnPageQueue(page, () =>
              page.evaluate(
                async (
                  requestUrl: string,
                  requestHeaders: Record<string, string>,
                  timeoutMs: number
                ) => {
                  const controller = new AbortController();
                  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
                  try {
                    const response = await fetch(requestUrl, {
                      method: 'GET',
                      headers: requestHeaders,
                      credentials: 'include',
                      signal: controller.signal,
                    });
                    return {
                      status: response.status,
                      statusText: response.statusText,
                      text: await response.text(),
                    };
                  } finally {
                    clearTimeout(timeoutId);
                  }
                },
                url,
                requestHeaders,
                timeout * 1000
              )
            )) as { status: number; statusText: string; text: string };
          }

          return chromeManager.requestWithBrowserSession(page, url, {
            method: 'GET',
            headers: requestHeaders,
            timeoutMs: timeout * 1000,
            allowNodeFallback: false,
          });
        };

        let response = await requestOnce();
        if (this.isBotDetectionPage(response.text)) {
          Logger.warn('⚠️ [ApiService] 浏览器会话仍收到挑战页，等待验证后重试一次');
          await this.waitForCloudflareChallenge(page, 60000);
          response = await requestOnce();
        }

        let responseData: any = response.text;
        try {
          responseData = response.text ? JSON.parse(response.text) : null;
        } catch {
          // 非 JSON 响应由下面的 HTTP/Bot 分支保留原始内容用于诊断。
        }

        if (response.status < 200 || response.status >= 300) {
          throw {
            message: `HTTP ${response.status}: ${response.statusText}`,
            response: { status: response.status, data: responseData },
          };
        }
        if (this.isBotDetectionPage(responseData)) {
          throw {
            isBotDetection: true,
            message: '浏览器会话通过验证后仍收到 Bot Detection 页面',
            response: { status: response.status, data: responseData },
          };
        }
        if (typeof responseData === 'string') {
          throw new Error('浏览器会话响应不是有效 JSON');
        }

        Logger.info('✅ [ApiService] 浏览器模式请求成功');
        return {
          result: parseResponse(responseData),
          page,
          pageRelease: pageRelease || undefined,
        };
      } catch (evalError) {
        pageRelease?.();
        throw evalError;
      }
    };

    // 如果本次站点刷新一开始就已进入浏览器模式（已有 sharedPage），后续端点直接走浏览器模式，
    // 避免每个端点都先 axios 再 browser 的额外延迟与噪音日志。
    if (sharedPage) {
      try {
        return await fetchInBrowser();
      } catch (error: any) {
        const msg = String(error?.message || '');
        const isPageClosed =
          msg.includes('Target closed') ||
          msg.includes('Session closed') ||
          msg.includes('Execution context was destroyed') ||
          msg.includes('Cannot find context');
        if (isPageClosed) {
          Logger.warn('⚠️ [ApiService] 共享页面已失效，置空后重试');
          sharedPage = undefined;
          return await fetchInBrowser(error);
        }
        throw error;
      }
    }

    try {
      // 使用 requestManager 包装请求，实现去重和缓存
      // httpGet 在打包环境自动使用 Electron net 模块（Chromium 网络栈）
      const response = await requestManager.request(
        cacheKey,
        () =>
          httpGet(url, {
            timeout: timeout * 1000,
            headers,
            proxyUrl: site.proxy_url,
          }),
        {
          ttl: cacheOptions?.ttl ?? 30000,
          skipCache: cacheOptions?.skipCache ?? Boolean(context?.skipHttpCache),
        }
      );

      // 非 2xx 响应统一恢复 HTTP 错误语义（两栈一致），交由上层按状态码/响应体分类
      if (response.status < 200 || response.status >= 300) {
        throw {
          message: `HTTP ${response.status}`,
          response: { status: response.status, data: response.data },
        };
      }

      // 检测 IP 封锁（优先级最高，直接中断，不走浏览器回退）
      if (this.isIpBlockedResponse(response.data)) {
        const err: any = new Error('IP已被封锁，停止后续请求');
        err.isIpBlocked = true;
        throw err;
      }

      // 检测是否返回了 Bot Detection 页面（200 状态码但内容是 HTML）
      if (this.isBotDetectionPage(response.data)) {
        Logger.info('🛡️ [ApiService] 检测到 Bot Detection 页面，需要浏览器验证...');
        throw {
          isBotDetection: true,
          message: 'Bot Detection page detected',
          response: { status: 200, data: response.data },
        };
      }

      Logger.info('✅ [ApiService] HTTP请求成功');
      return { result: parseResponse(response.data), page: sharedPage };
    } catch (error: any) {
      // 失败请求（含 401 等授权失败、5xx）不保留缓存，避免 token 刷新后重试仍命中旧错误响应
      requestManager.invalidate(cacheKey);
      Logger.error('❌ [ApiService] HTTP请求失败:', {
        message: error.message,
        status: error.response?.status,
      });

      // IP 封锁：直接抛出，不走浏览器回退
      if (error.isIpBlocked) throw error;

      // 第二步：检测是否为Cloudflare保护、Bot Detection，或 TLS 握手失败（直连被阻断需走代理）
      const needBrowserFallback =
        this.isCloudflareProtection(error) ||
        this.isBotDetectionPage(error?.response?.data) ||
        error.isBotDetection === true ||
        this.isTlsHandshakeError(error) ||
        this.isTimeoutError(error);
      if (needBrowserFallback) {
        Logger.info('🛡️ [ApiService] 检测到Bot/Cloudflare保护，切换到浏览器模式...');

        // 已经判定需要浏览器模式：直接使用浏览器请求（优先复用 sharedPage）。
        // 注：后续旧的 fallback 分支保留作为兜底，但正常情况下不会执行到。
        try {
          return await fetchInBrowser(error);
        } catch (browserError: any) {
          Logger.error('❌ [ApiService] 浏览器模式也失败:', browserError.message);
          throw browserError;
        }
      }

      // 如果不是Cloudflare保护，直接抛出原错误
      throw error;
    }
  }

  private async getModels(
    site: SiteConfig,
    timeout: number,
    forceAcceptEmpty: boolean = false,
    context?: DetectionRequestContext
  ): Promise<{ models: string[]; page?: any; pageRelease?: () => void }> {
    const siteType = this.resolveSiteType(site);
    const profile = this.getSiteTypeProfile(site);
    const hasApiKey = !!site.api_key;
    const authToken = site.api_key || site.system_token;

    if (!authToken) {
      Logger.error('❌ [ApiService] 没有可用的认证令牌');
      throw new Error('缺少认证令牌');
    }

    if (siteType === 'sub2api' && !site.api_key) {
      Logger.info('ℹ️ [ApiService] sub2api 未配置 API Key，跳过模型列表获取');
      return { models: [] };
    }

    const endpoints = hasApiKey ? profile.apiKeyModelEndpoints : profile.modelEndpoints;
    if (endpoints.length === 0) {
      Logger.info(`ℹ️ [ApiService] 站点类型 ${siteType} 未定义模型列表端点`);
      return { models: [] };
    }

    // 端点缓存：站点类型固定，缓存命中直接用，失败才全量尝试
    const cachedModelsEp = hasApiKey ? undefined : this.getEpCache(site, 'models');
    let currentEndpoints = cachedModelsEp ? [cachedModelsEp] : endpoints;
    let epCacheRetried = false;

    const headers: any = {
      ...(hasApiKey
        ? buildApiKeyHeaders(
            authToken,
            context?.accountId
              ? unifiedConfigManager.getAccountById(context.accountId)?.routeAuthScheme
              : undefined
          )
        : { Authorization: `Bearer ${authToken}` }),
      'Content-Type': 'application/json',
    };

    if (!hasApiKey && site.user_id && profile.includeUserIdHeaders) {
      const userIdHeaders = getAllUserIdHeaders(site.user_id);
      Object.assign(headers, userIdHeaders);
    }

    // 尝试端点（缓存命中 → 单端点；未命中/失败 → 全量）
    let lastError: any = null;
    let sharedPage: any = null;
    let sharedPageRelease: (() => void) | undefined = undefined;
    let hasEmptyResponse = false;
    let lastEmptyResponseHint: string | undefined = undefined;

    while (true) {
      for (const endpoint of currentEndpoints) {
        const url =
          endpoint === '/v1/models'
            ? buildVersionedApiUrl(site.url, 'models')
            : `${site.url.replace(/\/$/, '')}${endpoint}`;

        try {
          Logger.info('📡 [ApiService] 尝试获取模型列表:', {
            url,
            authMethod: hasApiKey ? 'api_key' : 'system_token (access_token)',
            endpoint,
          });

          const result = await this.fetchWithBrowserFallback(
            url,
            headers,
            site,
            timeout,
            (data: any) => {
              const payload = asObjectPayload(data);
              const payloadData = payload?.data;

              // 打印完整响应结构用于调试
              Logger.info('📦 [ApiService] 模型列表响应结构:', {
                hasSuccess: !!payload && 'success' in payload,
                hasData: !!payload && 'data' in payload,
                isDataArray: Array.isArray(payloadData),
                dataType: typeof payloadData,
                codeValue: payload?.code,
                messageValue: payload?.message,
                topLevelKeys: payload
                  ? Object.keys(payload)
                  : Array.isArray(data)
                    ? Object.keys(data)
                    : [],
                dataKeys:
                  payloadData && typeof payloadData === 'object' ? Object.keys(payloadData) : [],
              });

              // 格式4: 直接数组 [...]
              if (Array.isArray(data)) {
                const models = data.map((m: any) => m.id || m.name || m);
                Logger.info(`✅ [ApiService] 成功获取 ${models.length} 个模型 (直接数组格式)`);
                return models;
              }

              if (isAuthFailureResponse(payload)) {
                Logger.warn('⚠️ [ApiService] 模型接口返回认证失败:', payload?.message);
                throw new Error(buildLoginExpiredErrorMessage('模型接口', payload));
              }

              // 某些站点可能返回 { success: true, message: "..." } 没有data字段
              // 这不一定是认证问题，可能只是该端点不适用于此站点类型
              // 返回空数组，继续尝试其他端点
              if (!payload || !('data' in payload)) {
                const hintParts = [payload?.code, payload?.message]
                  .filter(
                    (part): part is string => typeof part === 'string' && part.trim().length > 0
                  )
                  .map(part => part.trim());
                lastEmptyResponseHint = hintParts.length > 0 ? hintParts.join(': ') : undefined;
                Logger.info('ℹ️ [ApiService] 响应中没有data字段，尝试下一个端点');
                return [];
              }

              // 格式1: Done Hub嵌套data { success: true, data: { data: [...], total_count } }
              if (data?.data?.data && Array.isArray(data.data.data)) {
                const models = data.data.data.map((m: any) => m.id || m.name || m);
                Logger.info(
                  `✅ [ApiService] 成功获取 ${models.length} 个模型 (data.data.data格式) ✅`
                );
                return models;
              }

              // 格式2: { success: true, data: [...] } 或 { data: [...] }
              if (data?.data && Array.isArray(data.data)) {
                const models = data.data.map((m: any) => m.id || m.name || m);
                Logger.info(`✅ [ApiService] 成功获取 ${models.length} 个模型 (data数组格式)`);
                return models;
              }

              // 格式3: { success: true, data: { models: [...] } }
              if (data?.data?.models && Array.isArray(data.data.models)) {
                const models = data.data.models.map((m: any) => m.id || m.name || m);
                Logger.info(`✅ [ApiService] 成功获取 ${models.length} 个模型 (data.models格式)`);
                return models;
              }

              // 格式5: { models: [...] } 直接字段
              if (data?.models && Array.isArray(data.models)) {
                const models = data.models.map((m: any) => m.id || m.name || m);
                Logger.info(`✅ [ApiService] 成功获取 ${models.length} 个模型 (models字段)`);
                return models;
              }

              // 格式6: Done Hub /api/available_model 对象格式
              // { success: true, data: { "ModelName1": {...}, "ModelName2": {...} } }
              if (
                data?.success &&
                data?.data &&
                typeof data.data === 'object' &&
                !Array.isArray(data.data)
              ) {
                // 检查是否为 Done Hub 格式（对象的值包含 price 或 groups 字段）
                const values = Object.values(data.data);
                if (values.length > 0) {
                  const firstValue = values[0] as any;
                  if (firstValue && (firstValue.price || firstValue.groups)) {
                    // 模型名称就是对象的 keys
                    const models = Object.keys(data.data);
                    Logger.info(
                      `✅ [ApiService] 成功获取 ${models.length} 个模型 (Done Hub对象格式)`
                    );
                    return models;
                  }
                }
              }

              Logger.warn('⚠️ [ApiService] 未识别的响应格式，返回空数组');
              Logger.info('   完整响应:', JSON.stringify(data).substring(0, 200));
              return [];
            },
            undefined,
            undefined,
            context
          );

          // 如果成功获取到模型，返回结果
          if (result.result && result.result.length > 0) {
            if (!hasApiKey) this.setEpCache(site, 'models', endpoint);
            return {
              models: result.result,
              page: result.page,
              pageRelease: result.pageRelease,
            };
          }

          // 如果返回空数组，标记并继续尝试下一个端点（不存在站点没有模型的情况，空数组可能是session过期）
          hasEmptyResponse = true;
          Logger.info(`ℹ️ [ApiService] 端点 ${endpoint} 返回空模型列表，尝试下一个端点...`);

          // 保存 page 和 pageRelease 以便后续复用
          // 注意：只在有新的 pageRelease 时覆盖，避免丢失首次创建页面时的释放函数，防止引用计数泄漏
          if (result.page) {
            sharedPage = result.page;
          }
          if (result.pageRelease) {
            sharedPageRelease = result.pageRelease;
          }
        } catch (error: any) {
          // IP 封锁：直接向上抛出，不尝试其他端点
          if (error.isIpBlocked) throw error;
          // 站点不可用（5xx / 连接失败）：直接向上抛出，不尝试其他端点
          if (this.isSiteUnavailableError(error)) throw error;
          if (!hasApiKey && this.isAuthError(error)) this.invalidateEpCache(site, 'models');
          Logger.warn(`⚠️ [ApiService] 端点 ${endpoint} 失败:`, error.message);
          lastError = error;
          // 继续尝试下一个端点，不提前终止
          continue;
        }
      }

      // 缓存端点失败 → 清缓存，回退全量扫描（仅重试一次）
      if (cachedModelsEp && !epCacheRetried && !hasApiKey) {
        Logger.info('ℹ️ [ApiService] 缓存端点失败，回退全量扫描');
        this.invalidateEpCache(site, 'models');
        epCacheRetried = true;
        currentEndpoints = endpoints;
        lastError = null;
        hasEmptyResponse = false;
        continue;
      }
      break;
    } // end while

    // 所有端点都尝试完毕，综合判断结果
    // 优先处理空响应
    // 但如果 forceAcceptEmpty 为 true，则接受空数据（用户确认站点确实没有模型）
    if (hasEmptyResponse && !forceAcceptEmpty) {
      Logger.error(
        `❌ [ApiService] 模型接口返回空数组，认证方式=${hasApiKey ? 'api_key' : 'system_token'}`
      );
      if (!hasApiKey) this.invalidateEpCache(site, 'models');
      // 该分支会直接 throw，detectSite 无法拿到 pageRelease；需要在这里释放浏览器引用，避免批量检测泄漏
      if (sharedPageRelease) {
        try {
          if (
            sharedPage &&
            typeof sharedPage.isClosed === 'function' &&
            typeof sharedPage.close === 'function' &&
            !sharedPage.isClosed()
          ) {
            await sharedPage.close();
          }
        } catch {
          // ignore
        }

        try {
          sharedPageRelease();
        } catch (e: any) {
          Logger.warn('[ApiService] getModels empty-response release failed:', e?.message);
        }
      }

      if (hasApiKey) {
        throw new Error(
          `模型接口返回空数据 (API Key 可能已失效或无权访问，请检查或重新同步 API Key${lastEmptyResponseHint ? `: ${lastEmptyResponseHint}` : ''})`
        );
      }

      throw new Error('模型接口返回空数据 (登录可能已过期，请点击"重新获取"登录站点)');
    }

    // 强制接受空数据模式：返回空数组作为成功结果
    if (hasEmptyResponse && forceAcceptEmpty) {
      Logger.info('ℹ️ [ApiService] 强制接受空数据模式：模型列表为空');
      return { models: [], page: sharedPage, pageRelease: sharedPageRelease };
    }

    // 所有端点都抛出错误
    if (lastError) {
      Logger.error('❌ [ApiService] 所有模型接口都失败');
      let baseMessage = `模型接口请求失败: ${lastError.message || lastError}`;
      if (this.isCertError(lastError)) {
        baseMessage += ' (证书错误，站点 HTTPS 证书可能已过期或不受信任)';
      } else {
        baseMessage = this.formatAuthError(lastError, baseMessage);
      }
      // 该分支会直接 throw，detectSite 无法拿到 pageRelease；需要在这里释放浏览器引用，避免批量检测泄漏
      if (sharedPageRelease) {
        try {
          if (
            sharedPage &&
            typeof sharedPage.isClosed === 'function' &&
            typeof sharedPage.close === 'function' &&
            !sharedPage.isClosed()
          ) {
            await sharedPage.close();
          }
        } catch {
          // ignore
        }

        try {
          sharedPageRelease();
        } catch (e: any) {
          Logger.warn('[ApiService] getModels error-path release failed:', e?.message);
        }
      }

      throw new Error(baseMessage);
    }

    return { models: [], page: sharedPage, pageRelease: sharedPageRelease };
  }

  private resolveSub2ApiGroupName(
    apiKey: any,
    userGroups?: Record<string, { id?: number | string; desc: string; ratio: number }>
  ): string {
    const directGroup = typeof apiKey?.group === 'string' ? apiKey.group.trim() : '';
    if (directGroup) {
      return directGroup;
    }

    const groupId = apiKey?.group_id ?? apiKey?.groupId ?? apiKey?.group?.id;
    if (groupId !== undefined && groupId !== null && userGroups) {
      const normalizedGroupId = String(groupId);
      for (const [groupName, groupInfo] of Object.entries(userGroups)) {
        if (groupInfo?.id !== undefined && groupInfo?.id !== null) {
          if (String(groupInfo.id) === normalizedGroupId) {
            return groupName;
          }
        }
      }
    }

    const groupNames = Object.keys(userGroups || {});
    if (groupNames.length === 1) {
      return groupNames[0];
    }

    return BUILTIN_GROUP_IDS.DEFAULT;
  }

  private resolveCachedApiKeyValue(apiKey: { key?: string; token?: string }): string {
    if (typeof apiKey?.key === 'string') {
      return resolveApiKeyForUse(apiKey.key, 'remote');
    }

    if (typeof apiKey?.token === 'string') {
      return resolveApiKeyForUse(apiKey.token, 'remote');
    }

    return '';
  }

  private getSub2ApiKeyHealthRank(apiKey: any): number {
    const availability = getApiKeyAvailability(apiKey);
    if (availability === 'active') return 2;
    if (availability === 'inactive') return -1;
    return 1;
  }

  private extractSub2ApiModelIds(payload: any): string[] {
    if (Array.isArray(payload?.data)) {
      return payload.data
        .map((model: any) => String(model?.id || model?.name || model || '').trim())
        .filter(Boolean);
    }

    if (Array.isArray(payload)) {
      return payload
        .map((model: any) => String(model?.id || model?.name || model || '').trim())
        .filter(Boolean);
    }

    return [];
  }

  private async fetchSub2ApiGroupedModels(
    site: SiteConfig,
    apiKeys: any[],
    userGroups: Record<string, { id?: number | string; desc: string; ratio: number }> | undefined,
    context?: DetectionRequestContext
  ): Promise<{
    models: string[];
    modelPricing: { data: Record<string, { enable_groups: string[] }> };
  }> {
    const representativeKeys = new Map<string, { value: string; rank: number }>();

    for (const apiKey of apiKeys || []) {
      const rawValue = this.resolveCachedApiKeyValue(apiKey);

      if (
        !rawValue ||
        rawValue.includes('*') ||
        rawValue.includes('...') ||
        rawValue.includes('…')
      ) {
        continue;
      }

      const rank = this.getSub2ApiKeyHealthRank(apiKey);
      if (rank < 0) {
        continue;
      }

      const groupName = this.resolveSub2ApiGroupName(apiKey, userGroups);
      const current = representativeKeys.get(groupName);
      if (!current || rank > current.rank) {
        representativeKeys.set(groupName, { value: rawValue, rank });
      }
    }

    const modelGroups = new Map<string, Set<string>>();

    for (const [groupName, representativeKey] of representativeKeys) {
      try {
        const response = await httpGet(buildVersionedApiUrl(site.url, 'models'), {
          headers: {
            ...buildApiKeyHeaders(
              representativeKey.value,
              context?.accountId
                ? unifiedConfigManager.getAccountById(context.accountId)?.routeAuthScheme
                : undefined
            ),
            'Content-Type': 'application/json',
          },
          timeout: 10000,
          proxyUrl: site.proxy_url,
        });

        if (this.isBotDetectionPage(response.data)) {
          Logger.warn(`⚠️ [ApiService] sub2api 分组 ${groupName} 的模型接口返回挑战页，已跳过`);
          continue;
        }

        const modelIds = this.extractSub2ApiModelIds(response.data);
        for (const modelId of modelIds) {
          if (!modelGroups.has(modelId)) {
            modelGroups.set(modelId, new Set<string>());
          }
          modelGroups.get(modelId)?.add(groupName);
        }
      } catch (error: any) {
        Logger.warn(`⚠️ [ApiService] sub2api 分组 ${groupName} 获取模型失败: ${error.message}`);
      }
    }

    const modelPricing = {
      data: Object.fromEntries(
        Array.from(modelGroups.entries()).map(([modelName, groups]) => [
          modelName,
          { enable_groups: Array.from(groups) },
        ])
      ),
    };

    return {
      models: Array.from(modelGroups.keys()),
      modelPricing,
    };
  }

  private async getBalanceAndUsage(
    site: SiteConfig,
    timeout: number,
    sharedPage?: any,
    context?: DetectionRequestContext
  ): Promise<
    | {
        balance?: number;
        todayUsage?: number;
        todayPromptTokens?: number;
        todayCompletionTokens?: number;
        todayTotalTokens?: number;
        todayRequests?: number;
        pageRelease?: () => void;
      }
    | undefined
  > {
    Logger.info('💰 [ApiService] 获取余额和今日消费...');

    if (this.resolveSiteType(site) === 'sub2api') {
      return this.getSub2ApiBalanceAndUsage(site, timeout, sharedPage, context);
    }

    const authToken = site.system_token || site.api_key;

    if (!authToken || !site.user_id) {
      Logger.warn('⚠️ [ApiService] 缺少认证信息');
      return undefined;
    }

    try {
      // 并行获取余额和今日消费，传入共享页面
      const [balanceResult, usageStats] = await Promise.all([
        this.fetchBalance(site, timeout, authToken, sharedPage, context),
        this.fetchTodayUsageFromLogs(site, timeout, sharedPage, context),
      ]);

      return {
        balance: balanceResult?.balance,
        todayUsage: usageStats.todayUsage,
        todayPromptTokens: usageStats.todayPromptTokens,
        todayCompletionTokens: usageStats.todayCompletionTokens,
        todayTotalTokens: usageStats.todayTotalTokens,
        todayRequests: usageStats.todayRequests,
        pageRelease: balanceResult?.pageRelease,
      };
    } catch (error: any) {
      Logger.error('❌ [ApiService] 获取余额或今日消费失败:', error.message);
      // 将错误抛给上层，由 detectSite 结束当前站点检测并在卡片显示错误信息
      throw new Error(`余额/消费接口请求失败: ${error.message}`);
    }
  }

  private async getSub2ApiBalanceAndUsage(
    site: SiteConfig,
    timeout: number,
    sharedPage?: any,
    context?: DetectionRequestContext
  ): Promise<{
    balance?: number;
    todayUsage?: number;
    todayPromptTokens?: number;
    todayCompletionTokens?: number;
    todayTotalTokens?: number;
    todayRequests?: number;
    pageRelease?: () => void;
  }> {
    const authToken = site.system_token;
    if (!authToken) {
      throw new Error('sub2api 缺少 JWT 凭证');
    }

    const baseUrl = site.url.replace(/\/$/, '');
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
      Pragma: 'no-cache',
    };

    const meResult = await this.fetchWithBrowserFallback(
      `${baseUrl}/api/v1/auth/me`,
      headers,
      site,
      timeout,
      (data: any) => (data?.code === 0 ? data.data : undefined),
      sharedPage,
      undefined,
      context
    );

    let usagePayload: any = {};
    let usagePageRelease: (() => void) | undefined;
    try {
      const usageResult = await this.fetchWithBrowserFallback(
        `${baseUrl}/api/v1/usage/stats`,
        headers,
        site,
        timeout,
        (data: any) => (data?.code === 0 ? data.data : undefined),
        sharedPage,
        undefined,
        context
      );
      usagePayload = usageResult.result || {};
      usagePageRelease = usageResult.pageRelease;
    } catch (error: any) {
      Logger.warn(`⚠️ [ApiService] sub2api 使用量接口失败，按 0 处理: ${error.message}`);
    }

    const balance =
      this.getNestedValue(meResult.result, 'balance') ??
      this.getNestedValue(meResult.result, 'quota') ??
      this.getNestedValue(meResult.result, 'remaining_balance');
    const todayPromptTokens =
      this.getNestedValue(usagePayload, 'today_prompt_tokens') ??
      this.getNestedValue(usagePayload, 'prompt_tokens') ??
      0;
    const todayCompletionTokens =
      this.getNestedValue(usagePayload, 'today_completion_tokens') ??
      this.getNestedValue(usagePayload, 'completion_tokens') ??
      0;

    return {
      balance: typeof balance === 'number' ? balance : undefined,
      todayUsage:
        this.getNestedValue(usagePayload, 'today_actual_cost') ??
        this.getNestedValue(usagePayload, 'today_cost') ??
        this.getNestedValue(usagePayload, 'today_total_cost') ??
        this.getNestedValue(usagePayload, 'today_usage') ??
        0,
      todayPromptTokens,
      todayCompletionTokens,
      todayTotalTokens: todayPromptTokens + todayCompletionTokens,
      todayRequests:
        this.getNestedValue(usagePayload, 'today_requests') ??
        this.getNestedValue(usagePayload, 'requests') ??
        0,
      pageRelease: meResult.pageRelease || usagePageRelease,
    };
  }

  /**
   * 获取账户余额（简化版）
   */
  private async fetchBalance(
    site: SiteConfig,
    timeout: number,
    authToken: string,
    sharedPage?: any,
    context?: DetectionRequestContext
  ): Promise<{ balance?: number; pageRelease?: () => void } | undefined> {
    const profile = this.getSiteTypeProfile(site);
    const endpoints = profile.balanceEndpoints;
    let lastError: any = null;
    let pageRelease: (() => void) | undefined = undefined;

    // 端点缓存：站点类型固定，缓存命中直接用，失败才全量尝试
    const cachedBalanceEp = this.getEpCache(site, 'balance');
    let currentEndpoints = cachedBalanceEp ? [cachedBalanceEp] : endpoints;
    let epCacheRetried = false;

    while (true) {
      for (const endpoint of currentEndpoints) {
        try {
          const url = `${site.url.replace(/\/$/, '')}${endpoint}`;
          const headers: any = {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`,
            Pragma: 'no-cache',
          };

          if (site.user_id && profile.includeUserIdHeaders) {
            const userIdHeaders = getAllUserIdHeaders(site.user_id);
            Object.assign(headers, userIdHeaders);
          }

          // 使用通用的带回退的请求方法，传入共享页面
          const result = await this.fetchWithBrowserFallback(
            url,
            headers,
            site,
            timeout,
            (data: any) => {
              // 200 + 认证失败载荷：显式抛错，避免被 extractBalance 静默吞成 undefined 余额
              const payload = asObjectPayload(data);
              if (isAuthFailureResponse(payload)) {
                throw new Error(buildLoginExpiredErrorMessage('余额接口', payload));
              }
              return this.extractBalance(data);
            },
            sharedPage,
            undefined,
            context
          );

          // 保存 pageRelease（如果有）
          if (result.pageRelease) {
            pageRelease = result.pageRelease;
          }

          const balance = result.result;

          if (balance !== undefined) {
            this.setEpCache(site, 'balance', endpoint);
            return { balance, pageRelease };
          }
        } catch (error: any) {
          // 站点不可用（5xx / 连接失败）：直接向上抛出，不尝试其他端点
          if (error.isIpBlocked || this.isSiteUnavailableError(error)) throw error;
          if (this.isAuthError(error)) this.invalidateEpCache(site, 'balance');
          Logger.info(`⚠️ [ApiService] 端点 ${endpoint} 获取余额失败，尝试下一个...`);
          lastError = error;
          // 继续尝试下一个端点，不提前终止
          continue;
        }
      }

      // 缓存端点失败 → 清缓存，回退全量扫描（仅重试一次）
      if (cachedBalanceEp && !epCacheRetried) {
        Logger.info('ℹ️ [ApiService] 余额缓存端点失败，回退全量扫描');
        this.invalidateEpCache(site, 'balance');
        epCacheRetried = true;
        currentEndpoints = endpoints;
        lastError = null;
        continue;
      }
      break;
    } // end while

    // 所有端点都失败，抛出错误结束当前站点检测
    if (lastError) {
      Logger.error('❌ [ApiService] 所有余额接口都失败');
      let baseMessage = `余额接口请求失败: ${lastError.message || lastError}`;
      if (this.isCertError(lastError)) {
        baseMessage += ' (证书错误，站点 HTTPS 证书可能已过期或不受信任)';
      } else {
        baseMessage = this.formatAuthError(lastError, baseMessage);
      }
      throw new Error(baseMessage);
    }

    return { balance: undefined, pageRelease };
  }

  private extractBalance(data: any): number | undefined {
    // 检查是否为无限额度
    if (data?.data?.unlimited_quota === true) return -1;

    // 多路径尝试（按优先级排序，参考all-api-hub）
    const paths = [
      'data.quota', // 最常见 (New API, Veloera)
      'data.total_available', // One Hub
      'data.user_info.quota', // 嵌套格式
      'data.balance', // 某些站点
      'data.remain_quota', // 剩余额度
      'data.total_balance', // 总余额
      'data.available_quota', // 可用额度
      'quota', // 直接字段
      'balance', // 直接字段
    ];

    for (const path of paths) {
      const value = this.getNestedValue(data, path);
      if (typeof value === 'number' && value !== null && value !== undefined) {
        // 根据数值大小判断是否需要转换
        // 如果>1000，认为是以内部单位存储（1 USD = 500000单位）
        const converted = value > 1000 ? value / 500000 : value;
        Logger.info(`✅ [ApiService] 从 ${path} 提取余额: ${converted} (原始值: ${value})`);
        return converted;
      }
    }

    Logger.warn('⚠️ [ApiService] 未找到余额字段');
    return undefined;
  }

  /**
   * 获取今日时间戳范围（UTC+8时区）
   */
  private getTodayTimestampRange(): { start: number; end: number } {
    const today = new Date();

    // 今日开始时间戳
    today.setHours(0, 0, 0, 0);
    const start = Math.floor(today.getTime() / 1000);

    // 今日结束时间戳
    today.setHours(23, 59, 59, 999);
    const end = Math.floor(today.getTime() / 1000);

    return { start, end };
  }

  /**
   * 聚合日志数据计算今日消费和 Token 统计
   * 使用共享的聚合函数以保持一致性
   */
  private aggregateUsageData(items: LogItem[]): {
    quota: number;
    promptTokens: number;
    completionTokens: number;
  } {
    const stats = sharedAggregateUsageData(items);
    return {
      quota: stats.quota,
      promptTokens: stats.promptTokens,
      completionTokens: stats.completionTokens,
    };
  }

  /**
   * 获取今日消费数据（通过日志API）
   */
  /**
   * 通过日志API计算今日消费（更健壮的解析与容错）
   * - 兼容多种响应结构：data.items、data.data、data.list、顶层数组等
   * - 发生格式不符、404/403/5xx或超时时不再抛出错误，返回已累计或0
   */
  private async fetchTodayUsageFromLogs(
    site: SiteConfig,
    timeout: number,
    sharedPage?: any,
    context?: DetectionRequestContext
  ): Promise<TodayUsageStats> {
    const emptyStats: TodayUsageStats = {
      todayUsage: 0,
      todayPromptTokens: 0,
      todayCompletionTokens: 0,
      todayTotalTokens: 0,
      todayRequests: 0,
    };

    try {
      const authToken = site.system_token || site.api_key;
      if (!authToken || !site.user_id) {
        Logger.info('⚠️ [ApiService] 缺少认证信息，跳过今日消费查询');
        return emptyStats;
      }

      const { start: startTimestamp, end: endTimestamp } = this.getTodayTimestampRange();

      let currentPage = 1;
      const maxPages = 100;
      const pageSize = 100; // 每页100条
      let totalQuota = 0;
      let totalPromptTokens = 0;
      let totalCompletionTokens = 0;
      let totalRequests = 0;

      Logger.info(
        `📊 [ApiService] 开始查询今日消费: ${new Date(startTimestamp * 1000).toLocaleString()} ~ ${new Date(endTimestamp * 1000).toLocaleString()}`
      );

      // 循环获取所有分页数据
      while (currentPage <= maxPages) {
        const params = new URLSearchParams({
          p: currentPage.toString(),
          page_size: pageSize.toString(),
          type: '0',
          token_name: '',
          model_name: '',
          start_timestamp: startTimestamp.toString(),
          end_timestamp: endTimestamp.toString(),
          group: '',
        });

        const logUrl = `${site.url.replace(/\/$/, '')}/api/log/self?${params.toString()}`;

        const headers: any = {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
          Pragma: 'no-cache',
        };

        // 添加所有User-ID头（兼容各种站点）
        const userIdHeaders = getAllUserIdHeaders(site.user_id!);
        Object.assign(headers, userIdHeaders);

        try {
          const result = await this.fetchWithBrowserFallback<LogResponse | any>(
            logUrl,
            headers,
            site,
            timeout,
            (data: any) => {
              const normalize = (resp: any): { items: LogItem[]; total: number } => {
                if (!resp) return { items: [], total: 0 };
                const d = resp.data ?? resp;
                let items: any = [];
                if (Array.isArray(d)) items = d;
                else if (Array.isArray(d?.items)) items = d.items;
                else if (Array.isArray(d?.data)) items = d.data;
                else if (Array.isArray(d?.list)) items = d.list;
                else if (Array.isArray(resp?.items)) items = resp.items;
                const total = (d?.total ?? d?.total_count ?? resp?.total ?? 0) as number;
                return {
                  items,
                  total:
                    typeof total === 'number' ? total : Array.isArray(items) ? items.length : 0,
                };
              };
              const { items, total } = normalize(data);
              return { success: true, data: { items, total } } as LogResponse;
            },
            sharedPage,
            undefined,
            context
          );

          const logData = result.result as LogResponse;
          const items = logData.data.items || [];

          // 过滤非模型日志，只保留有效的模型调用日志
          const modelLogs = items.filter(isModelLog);
          const modelLogCount = modelLogs.length;

          const pageStats = this.aggregateUsageData(modelLogs);
          totalQuota += pageStats.quota;
          totalPromptTokens += pageStats.promptTokens;
          totalCompletionTokens += pageStats.completionTokens;
          totalRequests += modelLogCount;

          const pageConsumption = pageStats.quota / 500000;
          Logger.info(
            `📄 [ApiService] 第${currentPage}页: ${items.length}条记录, 模型日志: ${modelLogCount}条, 消费: $${pageConsumption.toFixed(4)}`
          );

          const totalPages = Math.ceil((logData.data.total || 0) / pageSize);
          if (currentPage >= totalPages || items.length === 0) {
            Logger.info(`✅ [ApiService] 日志查询完成，共${currentPage}页`);
            break;
          }

          currentPage++;
        } catch (error: any) {
          const status = error?.response?.status;
          // 如果是第一页就遇到401/403认证错误，抛出带提示的错误
          if (currentPage === 1 && this.isAuthError(error)) {
            const baseMessage = `日志接口请求失败: ${error.message || error}`;
            throw new Error(this.formatAuthError(error, baseMessage));
          }
          if (this.isFatalHttpStatus(status) || this.isTimeoutError(error)) {
            Logger.warn(
              `⚠️ [ApiService] 日志接口不可用或超时(HTTP ${status || 'N/A'})，返回已累计数据`
            );
            break;
          }
          Logger.error(`❌ [ApiService] 日志查询异常(第${currentPage}页):`, error.message);
          break;
        }
      }

      if (currentPage > maxPages) {
        Logger.info(`⚠️ [ApiService] 达到最大分页限制(${maxPages}页)，停止查询`);
      }

      const todayUsage = totalQuota / 500000;
      const todayTotalTokens = totalPromptTokens + totalCompletionTokens;

      Logger.info(
        `💰 [ApiService] 今日统计: 消费=$${todayUsage.toFixed(4)}, 请求=${totalRequests}, Token=${todayTotalTokens}`
      );

      return {
        todayUsage,
        todayPromptTokens: totalPromptTokens,
        todayCompletionTokens: totalCompletionTokens,
        todayTotalTokens,
        todayRequests: totalRequests,
      };
    } catch (error: any) {
      Logger.warn('⚠️ [ApiService] 今日消费查询失败，返回0:', error.message);
      return emptyStats;
    }
  }

  private getNestedValue(obj: any, path: string): any {
    return path.split('.').reduce((current, key) => current?.[key], obj);
  }

  /**
   * 保存缓存显示数据到统一配置
   */
  private async saveCachedDisplayData(
    siteUrl: string,
    detectionResult: DetectionResult,
    context?: DetectionRequestContext
  ): Promise<void> {
    try {
      const { site } = this.resolveCacheOwner(siteUrl, context?.accountId);
      if (!site) {
        Logger.info('⚠️ [ApiService] 未找到对应站点，跳过缓存保存');
        return;
      }

      await this.updateDetectionCache(siteUrl, context?.accountId, existing => {
        const preserveCompletedCheckin = shouldPreserveCompletedCheckin({
          previousCanCheckIn: existing?.can_check_in,
          previousLastRefresh: existing?.last_refresh,
          nextHasCheckin: detectionResult.has_checkin,
          nextCanCheckIn: detectionResult.can_check_in,
        });
        const nextCheckinStats = detectionResult.checkinStats
          ? {
              today_quota: detectionResult.checkinStats.todayQuota,
              checkin_count: detectionResult.checkinStats.checkinCount,
              total_checkins: detectionResult.checkinStats.totalCheckins,
              site_type: detectionResult.checkinStats.siteType,
            }
          : preserveCompletedCheckin
            ? existing?.checkin_stats
            : undefined;

        return {
          ...existing,
          models: resolveNextModelsCache(existing?.models, detectionResult.models),
          models_only: undefined,
          balance: detectionResult.balance,
          today_usage: detectionResult.todayUsage,
          today_prompt_tokens: detectionResult.todayPromptTokens,
          today_completion_tokens: detectionResult.todayCompletionTokens,
          today_requests: detectionResult.todayRequests,
          api_keys: resolveNextApiKeysCache(existing?.api_keys, detectionResult.apiKeys),
          user_groups: resolveNextRecordCache(existing?.user_groups, detectionResult.userGroups),
          model_pricing: resolveNextModelPricingCache(
            existing?.model_pricing,
            detectionResult.modelPricing
          ),
          last_refresh: Date.now(),
          has_checkin: detectionResult.has_checkin,
          can_check_in: preserveCompletedCheckin ? false : detectionResult.can_check_in,
          checkin_stats: nextCheckinStats,
          status: detectionResult.status,
          error: detectionResult.error,
        };
      });

      // 站点级 legacy 字段更新
      await unifiedConfigManager.updateSite(site.id, {
        has_checkin: detectionResult.has_checkin,
        last_sync_time: Date.now(),
      });

      Logger.info('✅ [ApiService] 缓存数据已保存到 config.json', {
        accountId: context?.accountId,
      });
      if (site.id) {
        await captureSiteDailySnapshot(site.id);
      }
    } catch (error: any) {
      Logger.error('❌ [ApiService] 保存缓存数据失败:', error.message);
    }
  }
}
