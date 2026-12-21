/**
 * 输入: ApiService、受 Bot/Cloudflare 保护的响应、浏览器会话传输模拟
 * 输出: 主进程浏览器会话回退与认证错误分流的回归测试
 * 定位: 测试层 - 验证站点检测不依赖页面内 fetch
 *
 * 🔄 自引用: 当此文件变更时，更新:
 * - src/__tests__/FOLDER_INDEX.md
 * - PROJECT_INDEX.md
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getCachedDetectionModels,
  mergeDetectionCacheData,
  splitDetectionCacheData,
  type DetectionCacheData,
} from '../shared/types/site';

interface LoadOptions {
  httpGetResult?: any;
  httpPostResult?: any;
  httpGetError?: any;
  httpPostError?: any;
}

async function loadApiService(options: LoadOptions = {}) {
  vi.resetModules();

  const httpGet = vi.fn(async () => {
    if (options.httpGetError) throw options.httpGetError;
    return options.httpGetResult;
  });
  const httpPost = vi.fn(async () => {
    if (options.httpPostError) throw options.httpPostError;
    return options.httpPostResult;
  });

  vi.doMock('../main/utils/http-client', () => ({ httpGet, httpPost }));
  vi.doMock('../main/utils/request-manager', () => ({
    requestManager: {
      request: vi.fn(async (_key: string, fetcher: () => Promise<any>) => fetcher()),
      invalidate: vi.fn(),
    },
    RequestManager: class RequestManager {
      static key(...parts: Array<string | number>) {
        return parts.join(':');
      }
    },
  }));
  vi.doMock('../main/utils/logger', () => ({
    default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }));
  const manager = {
    getSiteByUrl: vi.fn(),
    getSiteById: vi.fn(),
    getAccountById: vi.fn(),
    updateSite: vi.fn(async () => true),
    updateAccountCachedData:
      vi.fn<
        (id: string, update: (cache?: DetectionCacheData) => DetectionCacheData) => Promise<boolean>
      >(),
  };
  vi.doMock('../main/unified-config-manager', () => ({ unifiedConfigManager: manager }));
  vi.doMock('../main/overview-service', () => ({
    captureSiteDailySnapshot: vi.fn(async () => undefined),
  }));
  vi.doMock('../main/site-type-detector', () => ({
    detectSiteType: vi.fn(async () => ({ siteType: 'newapi', detectionMethod: 'fallback' })),
  }));

  return { ...(await import('../main/api-service')), httpGet, httpPost, manager };
}

afterEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

describe('ApiService browser-session fallback', () => {
  it.each(['success', 'multiple-keys', 'partial', 'failed-key', 'no-key', 'auth-error'] as const)(
    'handles AnyRouter model-only refresh: %s',
    async scenario => {
      const { ApiService, httpGet, manager } = await loadApiService();
      const site = {
        id: 'anyrouter',
        name: 'AnyRouter',
        url: 'https://anyrouter.example',
        site_type: 'newapi' as const,
        api_key: '',
        enabled: true,
        user_id: '7',
        system_token: 'session-token',
        proxy_url: 'http://127.0.0.1:1234',
      };
      const hasRemoteKeys = scenario === 'multiple-keys' || scenario === 'partial';
      const previous: DetectionCacheData = {
        models: ['shared-model'],
        balance: 123,
        today_usage: 2,
        today_requests: 6,
        has_checkin: true,
        can_check_in: false,
        last_refresh: 12345,
        ...(hasRemoteKeys
          ? {
              api_keys: [
                { key: 'remote-model-key', status: 'active' },
                { key: 'disabled-key', status: 'expired' },
              ],
            }
          : {}),
      };
      let stored: DetectionCacheData = previous;
      const localKey = scenario === 'no-key' ? 'masked****key' : 'local-model-key';
      manager.getSiteByUrl.mockReturnValue({ ...site, api_key: 'different-account-key' });
      manager.getAccountById.mockImplementation(() => ({
        id: 'account-a',
        site_id: site.id,
        access_token: site.system_token,
        user_id: site.user_id,
        routeAuthScheme: 'x-api-key',
        cached_data: stored,
        local_api_keys: [{ id: 'key-a', key: localKey, source: 'local' }],
      }));
      manager.updateAccountCachedData.mockImplementation(async (_id, update) => {
        stored = update(stored);
        return true;
      });

      httpGet.mockResolvedValueOnce(
        scenario === 'auth-error'
          ? { status: 401, data: { success: false, message: 'Unauthorized' } }
          : { status: 200, data: '<!doctype html><html><title>Just a moment...</title></html>' }
      );
      httpGet.mockResolvedValueOnce(
        scenario === 'failed-key'
          ? { status: 403, data: { error: 'Forbidden' } }
          : { status: 200, data: { data: [{ id: 'key-model' }] } }
      );
      if (hasRemoteKeys) {
        httpGet.mockResolvedValueOnce(
          scenario === 'partial'
            ? { status: 403, data: { error: 'Forbidden' } }
            : { status: 200, data: { data: [{ id: 'key-model' }, { id: 'extra-model' }] } }
        );
      }
      const portError = '端口 28541 在 30000ms 内未就绪';
      const chromeManager = { createPage: vi.fn().mockRejectedValue(new Error(portError)) };
      const result = await new ApiService({ chromeManager }).detectSite(
        site,
        15,
        true,
        undefined,
        false,
        { accountId: 'account-a' }
      );

      if (scenario === 'no-key' || scenario === 'auth-error') {
        expect(httpGet).toHaveBeenCalledTimes(1);
      } else {
        expect(httpGet).toHaveBeenCalledTimes(hasRemoteKeys ? 3 : 2);
        expect(httpGet).toHaveBeenNthCalledWith(
          2,
          `${site.url}/v1/models`,
          expect.objectContaining({
            headers: { 'x-api-key': localKey, 'Content-Type': 'application/json' },
            proxyUrl: site.proxy_url,
          })
        );
        if (hasRemoteKeys) {
          expect(httpGet).toHaveBeenNthCalledWith(
            3,
            `${site.url}/v1/models`,
            expect.objectContaining({
              headers: { 'x-api-key': 'sk-remote-model-key', 'Content-Type': 'application/json' },
            })
          );
        }
      }

      if (scenario !== 'success' && !hasRemoteKeys) {
        expect(result.status).toBe('失败');
        expect(result.error).toContain(scenario === 'auth-error' ? '登录' : portError);
        expect(stored.models_only).toBeUndefined();
        expect(stored.models).toEqual(previous.models);
        return;
      }

      expect(chromeManager.createPage).toHaveBeenCalledTimes(1);
      const expectedModels =
        scenario === 'multiple-keys' ? ['key-model', 'extra-model'] : ['key-model'];
      expect(result).toMatchObject({
        status: '成功',
        modelsOnly: true,
        models: expectedModels,
        balance: 123,
        todayUsage: 2,
        todayRequests: 6,
        can_check_in: false,
        lastRefresh: 12345,
      });
      if (scenario === 'partial') {
        expect(result.issues).toEqual(['部分 API Key 未返回模型，列表可能不完整']);
      }
      expect(stored).toEqual({ ...previous, models_only: expectedModels, status: '成功' });
      const { shared, runtime } = splitDetectionCacheData(stored);
      expect(getCachedDetectionModels(mergeDetectionCacheData(shared, runtime))).toEqual(
        expectedModels
      );
      expect(getCachedDetectionModels(mergeDetectionCacheData(shared))).toEqual(['shared-model']);
    }
  );

  it('普通 JSON 成功响应不应启动浏览器', async () => {
    const { ApiService } = await loadApiService({
      httpGetResult: { status: 200, data: { success: true, data: ['model-a'] } },
    });
    const chromeManager = {
      createPage: vi.fn(),
      requestWithBrowserSession: vi.fn(),
    };
    const service = new ApiService({ chromeManager } as any);

    const result = await (service as any).fetchWithBrowserFallback(
      'https://plain.example.com/api/user/models',
      { Authorization: 'Bearer durable-token' },
      {
        id: 'site-1',
        name: 'Plain Site',
        url: 'https://plain.example.com',
        site_type: 'newapi',
        user_id: '7',
        system_token: 'durable-token',
      },
      15,
      (data: any) => data.data
    );

    expect(result.result).toEqual(['model-a']);
    expect(chromeManager.createPage).not.toHaveBeenCalled();
    expect(chromeManager.requestWithBrowserSession).not.toHaveBeenCalled();
  });

  it('Bot HTML 后应使用主进程浏览器会话请求，并保留页面和释放函数', async () => {
    const { ApiService } = await loadApiService({
      httpGetResult: {
        status: 200,
        data: '<!doctype html><html><title>Just a moment...</title></html>',
      },
    });
    const page = {
      isClosed: vi.fn(() => false),
      evaluate: vi.fn(() => {
        throw new Error('page-context fetch must not be used');
      }),
    };
    const release = vi.fn();
    const requestWithBrowserSession = vi.fn(async () => ({
      status: 200,
      statusText: 'OK',
      text: '{"success":true,"data":[{"id":"gpt-4o-mini"}]}',
    }));
    const chromeManager = {
      createPage: vi.fn(async () => ({ page, release })),
      requestWithBrowserSession,
    };
    const service = new ApiService({ chromeManager } as any);
    vi.spyOn(service as any, 'waitForCloudflareChallenge').mockResolvedValue(undefined);

    const result = await (service as any).fetchWithBrowserFallback(
      'https://chy.example.com/api/user/models',
      { Authorization: 'Bearer durable-token' },
      {
        id: 'site-1',
        name: 'CHY',
        url: 'https://chy.example.com',
        site_type: 'newapi',
        user_id: '7',
        system_token: 'durable-token',
      },
      15,
      (data: any) => data.data.map((item: any) => item.id),
      undefined,
      undefined,
      { browserSlot: 2 }
    );

    expect(result.result).toEqual(['gpt-4o-mini']);
    expect(result.page).toBe(page);
    expect(result.pageRelease).toBe(release);
    expect(chromeManager.createPage).toHaveBeenCalledWith('https://chy.example.com', { slot: 2 });
    expect(requestWithBrowserSession).toHaveBeenCalledWith(
      page,
      'https://chy.example.com/api/user/models',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer durable-token',
          'New-API-User': '7',
        }),
        allowNodeFallback: false,
      })
    );
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('浏览器会话仍返回挑战页时只重试一次', async () => {
    const { ApiService } = await loadApiService({
      httpGetResult: {
        status: 403,
        data: '<html><title>Just a moment...</title></html>',
      },
    });
    const page = {
      isClosed: vi.fn(() => false),
      evaluate: vi.fn(async () => ({
        status: 200,
        statusText: 'OK',
        text: '{"success":true,"data":[{"id":"model-a"}]}',
      })),
    };
    const release = vi.fn();
    const requestWithBrowserSession = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        statusText: 'OK',
        text: '<html>checking your browser</html>',
      })
      .mockResolvedValueOnce({
        status: 200,
        statusText: 'OK',
        text: '{"success":true,"data":{"ok":true}}',
      });
    const chromeManager = {
      createPage: vi.fn(async () => ({ page, release })),
      requestWithBrowserSession,
    };
    const service = new ApiService({ chromeManager } as any);
    const waitForChallenge = vi
      .spyOn(service as any, 'waitForCloudflareChallenge')
      .mockResolvedValue(undefined);

    const result = await (service as any).fetchWithBrowserFallback(
      'https://chy.example.com/api/refresh',
      { Authorization: 'Bearer durable-token', 'Content-Type': 'application/json' },
      {
        id: 'site-1',
        name: 'CHY',
        url: 'https://chy.example.com',
        site_type: 'newapi',
        user_id: '7',
        system_token: 'durable-token',
      },
      15,
      (data: any) => data.data
    );

    expect(result.result).toEqual({ ok: true });
    expect(requestWithBrowserSession).toHaveBeenCalledTimes(2);
    expect(requestWithBrowserSession).toHaveBeenCalledWith(
      page,
      'https://chy.example.com/api/refresh',
      expect.objectContaining({
        method: 'GET',
        allowNodeFallback: false,
      })
    );
    expect(waitForChallenge).toHaveBeenCalledTimes(2);
  });

  it('TLS 握手失败（EPROTO/SSL alert）应回退到浏览器会话', async () => {
    const tlsError: any = new Error(
      'write EPROTO 9963776:error:10000410:SSL routines:OPENSSL_internal:SSLV3_ALERT_HANDSHAKE_FAILURE:../../../deps/boringssl/src/ssl/tls_record.cc:592:SSL alert number 40'
    );
    tlsError.code = 'EPROTO';
    const { ApiService } = await loadApiService({
      httpGetError: tlsError,
    });
    const page = {
      isClosed: vi.fn(() => false),
      evaluate: vi.fn(),
    };
    const release = vi.fn();
    const requestWithBrowserSession = vi.fn(async () => ({
      status: 200,
      statusText: 'OK',
      text: '{"success":true,"data":[{"id":"claude-opus-4-6"}]}',
    }));
    const chromeManager = {
      createPage: vi.fn(async () => ({ page, release })),
      requestWithBrowserSession,
    };
    const service = new ApiService({ chromeManager } as any);
    vi.spyOn(service as any, 'waitForCloudflareChallenge').mockResolvedValue(undefined);

    const result = await (service as any).fetchWithBrowserFallback(
      'https://anyrouter.top/api/user/models',
      { Authorization: 'Bearer durable-token' },
      {
        id: 'site-1',
        name: 'AnyRouter',
        url: 'https://anyrouter.top',
        site_type: 'newapi',
        user_id: '7',
        system_token: 'durable-token',
      },
      15,
      (data: any) => data.data.map((item: any) => item.id)
    );

    expect(result.result).toEqual(['claude-opus-4-6']);
    expect(chromeManager.createPage).toHaveBeenCalled();
    expect(requestWithBrowserSession).toHaveBeenCalled();
    expect(page.evaluate).not.toHaveBeenCalled();
  });

  it('ETIMEDOUT 应回退到浏览器会话', async () => {
    const timeoutError: any = new Error('connect ETIMEDOUT 108.160.166.9:443');
    timeoutError.code = 'ETIMEDOUT';
    const { ApiService } = await loadApiService({ httpGetError: timeoutError });
    const page = {
      isClosed: vi.fn(() => false),
      evaluate: vi.fn(async () => ({
        status: 200,
        statusText: 'OK',
        text: '{"success":true,"data":[{"id":"model-a"}]}',
      })),
    };
    const chromeManager = {
      createPage: vi.fn(async () => ({ page, release: vi.fn() })),
      requestWithBrowserSession: vi.fn(),
    };
    const service = new ApiService({ chromeManager } as any);
    vi.spyOn(service as any, 'waitForCloudflareChallenge').mockResolvedValue(undefined);

    const result = await (service as any).fetchWithBrowserFallback(
      'https://agentrouter.org/api/user/models',
      { Authorization: 'Bearer durable-token' },
      {
        id: 'site-1',
        name: 'AgentRouter',
        url: 'https://agentrouter.org',
        site_type: 'newapi',
        user_id: '7',
        system_token: 'durable-token',
      },
      15,
      (data: any) => data.data.map((item: any) => item.id)
    );

    expect(result.result).toEqual(['model-a']);
    expect(chromeManager.createPage).toHaveBeenCalled();
    expect(page.evaluate).toHaveBeenCalled();
    expect(chromeManager.requestWithBrowserSession).not.toHaveBeenCalled();
  });

  it('普通连接错误（非 TLS 握手）不应误入浏览器回退', async () => {
    const connErr: any = new Error('connect ECONNREFUSED 192.168.1.1:443');
    connErr.code = 'ECONNREFUSED';
    const { ApiService } = await loadApiService({
      httpGetError: connErr,
    });
    const chromeManager = {
      createPage: vi.fn(),
      requestWithBrowserSession: vi.fn(),
    };
    const service = new ApiService({ chromeManager } as any);

    await expect(
      (service as any).fetchWithBrowserFallback(
        'https://anyrouter.top/api/user/models',
        { Authorization: 'Bearer durable-token' },
        {
          id: 'site-1',
          name: 'AnyRouter',
          url: 'https://anyrouter.top',
          site_type: 'newapi',
          user_id: '7',
          system_token: 'durable-token',
        },
        15,
        (data: any) => data
      )
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(chromeManager.createPage).not.toHaveBeenCalled();
  });

  it.each([401, 403])('JSON HTTP %s 不应误入 Cloudflare 浏览器回退', async status => {
    const { ApiService } = await loadApiService({
      httpGetResult: { status, data: { success: false, message: 'Unauthorized' } },
    });
    const chromeManager = {
      createPage: vi.fn(),
      requestWithBrowserSession: vi.fn(),
    };
    const service = new ApiService({ chromeManager } as any);

    await expect(
      (service as any).fetchWithBrowserFallback(
        'https://chy.example.com/api/refresh',
        { Authorization: 'Bearer expired-token' },
        {
          id: 'site-1',
          name: 'CHY',
          url: 'https://chy.example.com',
          site_type: 'newapi',
          user_id: '7',
          system_token: 'expired-token',
        },
        15,
        (data: any) => data
      )
    ).rejects.toMatchObject({ response: { status } });
    expect(chromeManager.createPage).not.toHaveBeenCalled();
    expect(chromeManager.requestWithBrowserSession).not.toHaveBeenCalled();
  });
});
