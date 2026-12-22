import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'module';
import { EventEmitter } from 'node:events';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetModules();
  vi.clearAllMocks();
});

describe('browser login flow', () => {
  it('Sub2API waits for a fresh browser JWT and resolves a missing user from auth/me', async () => {
    vi.doMock('puppeteer-core', () => ({ default: {} }));
    vi.doMock('electron', () => ({ app: { getPath: () => 'C:/tmp' } }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const url = 'https://demo.example.com';
    const page = { isClosed: () => false, url: () => url };
    const login = manager as unknown as {
      loginBrowserState: object;
      waitAndReadLocalStorage(): Promise<object>;
      tryGetFromLocalStorage(): Promise<object>;
      sleepWithAbort(): Promise<void>;
    };
    login.loginBrowserState = {
      browser: { pages: async () => [page] },
      isClosed: false,
      abortController: new AbortController(),
    };
    const stale = { userId: 11, accessToken: 'old', storageOrigin: url };
    vi.spyOn(login, 'waitAndReadLocalStorage').mockResolvedValue(stale);
    vi.spyOn(login, 'sleepWithAbort').mockResolvedValue(undefined);
    vi.spyOn(login, 'tryGetFromLocalStorage')
      .mockRejectedValueOnce(new Error('Execution context was destroyed during navigation'))
      .mockResolvedValueOnce({
        ...stale,
        storageOrigin: 'https://other.example',
        accessToken: 'other',
      })
      .mockResolvedValueOnce(stale)
      .mockResolvedValue({ userId: null, accessToken: 'new', storageOrigin: url });
    const request = vi
      .spyOn(manager, 'requestWithBrowserSession')
      .mockResolvedValueOnce({ status: 401, statusText: 'Unauthorized', text: '{"code":401}' })
      .mockResolvedValue({
        status: 200,
        statusText: 'OK',
        text: '{"code":0,"data":{"id":7,"username":"demo"}}',
      });
    const result = await manager.getLocalStorageData(url, true, 5000, undefined, {
      loginMode: true,
      siteType: 'sub2api',
    });
    expect(result).toMatchObject({ userId: 7, username: 'demo', accessToken: 'new' });
    expect(
      request.mock.calls.map(([, path, options]) => [path, options?.headers?.Authorization])
    ).toEqual([
      [url + '/api/v1/auth/me', 'Bearer old'],
      [url + '/api/v1/auth/me', 'Bearer new'],
    ]);
  });

  it.each(['error', 'exit'] as const)(
    'reports browser process %s before the port timeout and allows a fresh login',
    async event => {
      vi.useFakeTimers();
      const browser = { on: vi.fn(), pages: vi.fn(async () => [{}]) };
      const connect = vi.fn(async () => browser);
      vi.doMock('puppeteer-core', () => ({ default: { connect } }));
      vi.doMock('electron', () => ({ app: { getPath: () => 'C:/test-user-data' } }));
      vi.doMock('../main/utils/logger', () => ({
        default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      }));
      const childProcess = createRequire(import.meta.url)(
        'child_process'
      ) as typeof import('node:child_process');
      const firstProcess = new EventEmitter();
      const spawn = vi
        .spyOn(childProcess, 'spawn')
        .mockReturnValueOnce(firstProcess as ReturnType<typeof childProcess.spawn>)
        .mockReturnValueOnce(new EventEmitter() as ReturnType<typeof childProcess.spawn>);
      const { ChromeManager } = await import('../main/chrome-manager');
      const manager = new ChromeManager();
      const startup = manager as unknown as {
        getChromePath: () => string;
        cleanupSessionFiles: (directory: string) => void;
        pickDebugPort: () => Promise<number>;
        waitForPortFree: () => Promise<void>;
        isPortInUse: (port: number) => Promise<boolean>;
      };
      vi.spyOn(startup, 'getChromePath').mockReturnValue(process.execPath);
      vi.spyOn(startup, 'cleanupSessionFiles').mockImplementation(() => undefined);
      vi.spyOn(startup, 'pickDebugPort').mockResolvedValue(9333);
      vi.spyOn(startup, 'waitForPortFree').mockResolvedValue();
      const probe = vi.spyOn(startup, 'isPortInUse').mockResolvedValue(false);

      const failed = manager.launchForLogin('about:blank');
      await vi.advanceTimersByTimeAsync(0);
      const exitReason = process.platform === 'win32' ? '0x80000003' : '2147483651';
      if (event === 'error') firstProcess.emit('error', new Error('spawn EACCES'));
      else firstProcess.emit('exit', 0x80000003, null);
      await vi.advanceTimersByTimeAsync(500);
      await expect(failed).resolves.toEqual({
        success: false,
        message:
          event === 'error'
            ? '启动失败: spawn EACCES'
            : `启动失败: 登录浏览器进程提前退出（${exitReason}）`,
      });
      expect(connect).not.toHaveBeenCalled();

      probe.mockResolvedValue(true);
      const retried = manager.launchForLogin('about:blank');
      await vi.advanceTimersByTimeAsync(500);
      await expect(retried).resolves.toMatchObject({ success: true });
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(spawn.mock.calls[1][1]).toEqual(spawn.mock.calls[0][1]);
      expect(connect).toHaveBeenCalledWith({
        browserURL: 'http://127.0.0.1:9333',
        protocolTimeout: 60000,
      });
    }
  );

  it.each([1, 2])(
    'cleans session files only for app-managed profiles (slot %i)',
    async slotIndex => {
      const mainProfile = { userDataDir: 'C:/system-browser', profileDirectory: 'Profile 1' };
      const getMainProfileLaunchOptions = vi.fn(async () => ({
        success: true,
        options: mainProfile,
      }));
      vi.doMock('../main/browser-profile-manager', () => ({
        browserProfileManager: { getMainProfileLaunchOptions },
      }));
      vi.doMock('../main/utils/http-client', () => ({}));
      vi.doMock('../main/utils/logger', () => ({
        default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      }));
      vi.doMock('electron', () => ({ app: { getPath: () => 'C:/test-user-data' } }));
      vi.doMock('puppeteer-core', () => ({
        default: { connect: vi.fn(async () => ({ on: vi.fn() })) },
      }));
      const childProcess = createRequire(import.meta.url)(
        'child_process'
      ) as typeof import('child_process');
      const spawn = vi.spyOn(childProcess, 'spawn').mockReturnValue({
        on: vi.fn(),
      } as unknown as ReturnType<typeof childProcess.spawn>);
      const { ChromeManager } = await import('../main/chrome-manager');
      const manager = new ChromeManager() as unknown as {
        launchBrowserForSlot: (slot: number, url: string) => Promise<void>;
        getChromePath: () => string;
        getSlotUserDataDir: (slot: number) => string;
        cleanupSessionFiles: (directory: string) => void;
        pickDebugPort: () => Promise<number>;
        waitForPortFree: () => Promise<void>;
        waitForPortReady: () => Promise<void>;
      };
      vi.spyOn(manager, 'getChromePath').mockReturnValue(process.execPath);
      vi.spyOn(manager, 'getSlotUserDataDir').mockReturnValue('C:/isolated-browser');
      vi.spyOn(manager, 'pickDebugPort').mockResolvedValue(9333);
      vi.spyOn(manager, 'waitForPortFree').mockResolvedValue();
      vi.spyOn(manager, 'waitForPortReady').mockResolvedValue();
      const cleanup = vi.spyOn(manager, 'cleanupSessionFiles').mockImplementation(() => undefined);

      await manager.launchBrowserForSlot(slotIndex, 'about:blank');

      if (slotIndex === 1) {
        expect(cleanup).not.toHaveBeenCalled();
        expect(spawn.mock.calls[0][1]).toContain('--user-data-dir=C:/system-browser');
        expect(spawn.mock.calls[0][1]).toContain('--profile-directory=Profile 1');
      } else {
        expect(getMainProfileLaunchOptions).not.toHaveBeenCalled();
        expect(cleanup).toHaveBeenCalledWith('C:/isolated-browser');
      }
    }
  );

  it('uses the persistent login directory for slot zero and releases ownership on completion', async () => {
    vi.doMock('../main/utils/http-client', () => ({
      httpGet: vi.fn(),
      httpPost: vi.fn(),
      httpRequest: vi.fn(),
    }));
    vi.doMock('../main/browser-profile-manager', () => ({ browserProfileManager: {} }));
    vi.doMock('puppeteer-core', () => ({ default: {} }));
    vi.doMock('electron', () => ({ app: { getPath: () => 'C:/test-user-data' } }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    vi.spyOn(manager as any, 'getBrowserProfilesRoot').mockReturnValue('C:/profiles');
    expect((manager as any).getSlotUserDataDir(0)).toBe(manager.getDefaultLoginProfilePath());
    expect(manager.getDefaultLoginProfilePath().replaceAll('\\', '/')).toBe('C:/profiles/login');
    (manager as any).loginBrowserState = { busy: true };
    manager.completeLogin();
    expect((manager as any).loginBrowserState.busy).toBe(false);
  });
  it('initializeSiteAccount uses login browser state when loginMode is enabled', async () => {
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/utils/http-client', () => ({
      httpGet: vi.fn(),
      httpPost: vi.fn(),
      httpRequest: vi.fn(),
    }));
    vi.doMock('../main/utils/page-exec-queue', () => ({
      runOnPageQueue: vi.fn(),
    }));
    vi.doMock('../main/site-type-detector', () => ({
      detectSiteType: vi.fn(async () => ({
        siteType: 'newapi',
        detectionMethod: 'fallback',
      })),
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        getSiteByUrl: vi.fn(() => ({
          id: 'site-1',
          url: 'https://demo.example.com',
          site_type: 'newapi',
        })),
      },
    }));

    const { TokenService } = await import('../main/token-service');

    const chromeManager = {
      getLocalStorageData: vi.fn(async (_url, _wait, _max, _status, options) => {
        expect(options).toEqual({ loginMode: true, siteType: 'newapi' });
        return {
          userId: 7,
          username: 'demo',
          systemName: 'Demo Site',
          accessToken: null,
          supportsCheckIn: true,
          canCheckIn: true,
        };
      }),
      createAccessTokenForLogin: vi.fn(async () => 'login-browser-token'),
    };

    const service = new TokenService(chromeManager as any);
    const result = await service.initializeSiteAccount(
      'https://demo.example.com',
      true,
      600000,
      undefined,
      { loginMode: true }
    );

    expect(chromeManager.createAccessTokenForLogin).toHaveBeenCalledWith(
      'https://demo.example.com',
      7
    );
    expect(result.access_token).toBe('login-browser-token');
  });

  it('initializeSiteAccount uses modern session bearer only to create the persistent token', async () => {
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/utils/http-client', () => ({
      httpGet: vi.fn(),
      httpPost: vi.fn(),
      httpRequest: vi.fn(),
    }));
    vi.doMock('../main/utils/page-exec-queue', () => ({
      runOnPageQueue: vi.fn(),
    }));
    vi.doMock('../main/site-type-detector', () => ({
      detectSiteType: vi.fn(async () => ({
        siteType: 'newapi',
        detectionMethod: 'fallback',
      })),
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        getSiteByUrl: vi.fn(() => ({
          id: 'site-1',
          url: 'https://demo.example.com',
          site_type: 'newapi',
        })),
      },
    }));

    const { TokenService } = await import('../main/token-service');

    const chromeManager = {
      getLocalStorageData: vi.fn(async () => ({
        userId: 7,
        username: 'demo',
        systemName: 'Demo Site',
        accessToken: null,
        sessionAccessToken: 'short-lived-session-bearer',
        dataSource: 'api',
      })),
      createAccessTokenForLogin: vi.fn(async () => 'persistent-panel-token'),
    };

    const service = new TokenService(chromeManager as any);
    const result = await service.initializeSiteAccount(
      'https://demo.example.com',
      true,
      600000,
      undefined,
      { loginMode: true }
    );

    expect(chromeManager.createAccessTokenForLogin).toHaveBeenCalledWith(
      'https://demo.example.com',
      7,
      'short-lived-session-bearer'
    );
    expect(result.access_token).toBe('persistent-panel-token');
    expect(result.account_info.access_token).toBe('persistent-panel-token');
    expect(result).not.toHaveProperty('sessionAccessToken');
  });

  it('recreateSub2ApiAccessTokenFromBrowser reads and validates browser JWT', async () => {
    const runOnPageQueue = vi.fn(async (_page: any, task: () => Promise<any>) => task());
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/utils/http-client', () => ({
      httpGet: vi.fn(),
      httpPost: vi.fn(),
      httpRequest: vi.fn(),
    }));
    vi.doMock('../main/utils/page-exec-queue', () => ({
      runOnPageQueue,
    }));
    vi.doMock('../main/site-type-detector', () => ({
      detectSiteType: vi.fn(async () => ({
        siteType: 'sub2api',
        detectionMethod: 'html-marker',
      })),
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        getSiteByUrl: vi.fn(() => ({
          id: 'site-sub2',
          url: 'https://sub2.example.com',
          site_type: 'sub2api',
        })),
      },
    }));

    const { TokenService } = await import('../main/token-service');

    const page = {
      content: vi.fn(async () => '<html><body>ok</body></html>'),
      isClosed: vi.fn(() => false),
      close: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_fn: any, apiUrl: string, token: string) => {
        expect(apiUrl).toBe('https://sub2.example.com/api/v1/auth/me');
        expect(token).toBe('fresh-jwt');
        return {
          ok: true,
          status: 200,
          data: { code: 0, message: 'success', data: { id: 11154 } },
          text: '',
        };
      }),
    };
    const release = vi.fn();
    const chromeManager = {
      createPage: vi.fn(async () => ({ page, release })),
      readAuthDataFromPage: vi.fn(async () => ({
        userId: 11154,
        username: 'demo',
        systemName: 'Sub2 Site',
        accessToken: 'fresh-jwt',
        siteTypeHint: 'sub2api',
        dataSource: 'localStorage',
      })),
    };

    const service = new TokenService(chromeManager as any);
    const token = await service.recreateSub2ApiAccessTokenFromBrowser(
      'https://sub2.example.com/',
      11154,
      {
        browserSlot: 2,
        challengeWaitMs: 1,
      }
    );

    expect(token).toBe('fresh-jwt');
    expect(chromeManager.createPage).toHaveBeenCalledWith('https://sub2.example.com', {
      slot: 2,
    });
    expect(chromeManager.readAuthDataFromPage).toHaveBeenCalledWith(
      page,
      'https://sub2.example.com',
      { siteType: 'sub2api' }
    );
    expect(runOnPageQueue).toHaveBeenCalledTimes(1);
    expect(page.close).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('createAccessTokenForLogin 应优先复用已回到目标站点的登录页', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();

    const oauthPage = {
      url: vi.fn(() => 'https://accounts.example.com/oauth'),
      goto: vi.fn(async () => undefined),
      evaluate: vi.fn(),
      isClosed: vi.fn(() => false),
    };
    const sitePage = {
      url: vi.fn(() => 'https://demo.example.com/dashboard'),
      goto: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_fn: any, apiUrl: string, uid: number) => {
        expect(apiUrl).toBe('https://demo.example.com/api/user/token');
        expect(uid).toBe(7);
        return 'login-browser-token';
      }),
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: {
        pages: vi.fn(async () => [oauthPage, sitePage]),
      },
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };

    const token = await manager.createAccessTokenForLogin('https://demo.example.com', 7);

    expect(token).toBe('login-browser-token');
    expect(sitePage.evaluate).toHaveBeenCalledTimes(1);
    expect(sitePage.goto).not.toHaveBeenCalled();
    expect(oauthPage.goto).not.toHaveBeenCalled();
  });

  it('createAccessTokenForLogin 在当前页不在目标域名时应先导航回站点', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();

    const page = {
      url: vi.fn(() => 'https://accounts.example.com/oauth'),
      goto: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_fn: any, apiUrl: string, uid: number) => {
        expect(apiUrl).toBe('https://demo.example.com/api/user/token');
        expect(uid).toBe(7);
        return 'login-browser-token';
      }),
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: {
        pages: vi.fn(async () => [page]),
      },
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };

    const token = await manager.createAccessTokenForLogin('https://demo.example.com', 7);

    expect(token).toBe('login-browser-token');
    expect(page.goto).toHaveBeenCalledWith('https://demo.example.com', {
      waitUntil: 'networkidle0',
      timeout: 10000,
    });
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });

  it('createAccessTokenForLogin 应使用当前页面的 https origin 修正 http 站点基址', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();

    const page = {
      url: vi.fn(() => 'https://demo.example.com/dashboard'),
      goto: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_fn: any, apiUrl: string, uid: number) => {
        expect(apiUrl).toBe('https://demo.example.com/api/user/token');
        expect(uid).toBe(7);
        return 'login-browser-token';
      }),
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: {
        pages: vi.fn(async () => [page]),
      },
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };

    const token = await manager.createAccessTokenForLogin('http://demo.example.com', 7);

    expect(token).toBe('login-browser-token');
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });

  it('createAccessTokenForLogin 应使用短期 Bearer 调用长期令牌接口', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ success: true, data: 'persistent-panel-token' }),
    }));

    const page = {
      url: vi.fn(() => 'https://demo.example.com/dashboard'),
      goto: vi.fn(async () => undefined),
      evaluate: vi.fn(async (fn: (...args: any[]) => Promise<any>, ...args: any[]) => {
        vi.stubGlobal('fetch', fetchMock);
        try {
          return await fn(...args);
        } finally {
          vi.unstubAllGlobals();
        }
      }),
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: {
        pages: vi.fn(async () => [page]),
      },
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };

    const token = await manager.createAccessTokenForLogin(
      'https://demo.example.com',
      7,
      'short-lived-session-bearer'
    );

    expect(token).toBe('persistent-panel-token');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://demo.example.com/api/user/token',
      expect.objectContaining({
        method: 'GET',
        credentials: 'include',
        headers: expect.objectContaining({
          Authorization: 'Bearer short-lived-session-bearer',
        }),
      })
    );
  });

  it('getUserDataFromApi 应通过 modern refresh AuthBundle 识别登录状态', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const page = {
      url: vi.fn(() => 'https://demo.example.com/dashboard/overview'),
      createCDPSession: vi.fn(async () => ({
        send: vi.fn(async () => ({
          cookies: [
            {
              name: 'new_api_refresh',
              value: 'refresh-cookie',
              domain: '.demo.example.com',
              path: '/api/user/auth',
              secure: true,
              httpOnly: true,
            },
          ],
        })),
        detach: vi.fn(async () => undefined),
      })),
      evaluate: vi.fn(async (_fn: any, url: string) => {
        expect(url).toBe('https://demo.example.com/api/user/auth/refresh');
        return {
          status: 200,
          statusText: 'OK',
          text: JSON.stringify({
            success: true,
            data: {
              access_token: 'short-lived-session-bearer',
              token_type: 'Bearer',
              user: {
                id: 7,
                username: 'demo',
              },
              session: {
                sid: 'session-1',
                current: true,
              },
            },
          }),
        };
      }),
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: null,
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };
    vi.spyOn(manager as any, 'getSystemNameFromApi').mockResolvedValue('Demo Site');

    const result = await (manager as any).getUserDataFromApi(
      page,
      'https://demo.example.com',
      'newapi',
      true
    );

    expect(result).toMatchObject({
      userId: 7,
      username: 'demo',
      systemName: 'Demo Site',
      accessToken: null,
      sessionAccessToken: 'short-lived-session-bearer',
      dataSource: 'api',
    });
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });

  it('getUserDataFromApi 应立即返回 modern refresh 会话冲突', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const page = {
      url: vi.fn(() => 'https://demo.example.com/dashboard/overview'),
      createCDPSession: vi.fn(async () => ({
        send: vi.fn(async () => ({
          cookies: [
            {
              name: 'new_api_refresh',
              value: 'refresh-cookie',
              domain: '.demo.example.com',
              path: '/api/user/auth',
              secure: true,
              httpOnly: true,
            },
          ],
        })),
        detach: vi.fn(async () => undefined),
      })),
      evaluate: vi.fn(async () => ({
        status: 409,
        statusText: 'Conflict',
        text: JSON.stringify({
          success: false,
          code: 'AUTH_SESSION_MISMATCH',
          message: 'session mismatch',
        }),
      })),
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: null,
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };

    await expect(
      (manager as any).getUserDataFromApi(page, 'https://demo.example.com', 'newapi', true)
    ).rejects.toThrow('新版登录会话刷新失败 (HTTP 409)');
  });

  it('getLocalStorageData 遇到 modern 终止认证错误时不应进入长轮询', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const page = {
      url: vi.fn(() => 'https://demo.example.com/dashboard/overview'),
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: {
        pages: vi.fn(async () => [page]),
      },
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };
    vi.spyOn(manager as any, 'waitAndReadLocalStorage').mockResolvedValue({
      userId: null,
      username: null,
      systemName: null,
      accessToken: null,
      dataSource: 'localStorage',
    });
    vi.spyOn(manager as any, 'getUserDataFromApi').mockRejectedValue(
      new Error('新版登录会话刷新失败 (HTTP 401): invalid access token')
    );
    const waitForUserLoginSpy = vi.spyOn(manager as any, 'waitForUserLogin');

    await expect(
      manager.getLocalStorageData('https://demo.example.com', true, 600000, undefined, {
        loginMode: true,
        siteType: 'newapi',
      })
    ).rejects.toThrow('新版登录会话刷新失败 (HTTP 401)');
    expect(waitForUserLoginSpy).not.toHaveBeenCalled();
  });

  it('getUserDataFromApi 应在 API 验证阶段使用页面实际的 https origin', async () => {
    const electronRequests: any[] = [];
    const cookieSet = vi.fn(async () => undefined);
    const clearStorageData = vi.fn(async () => undefined);
    const fromPartition = vi.fn(() => ({
      clearStorageData,
      cookies: {
        set: cookieSet,
      },
    }));
    const netRequest = vi.fn((options: any) => {
      electronRequests.push(options);
      const handlers = new Map<string, (...args: any[]) => void>();
      const request = {
        setHeader: vi.fn(),
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          handlers.set(event, handler);
          return request;
        }),
        end: vi.fn(() => {
          const responseHandlers = new Map<string, (...args: any[]) => void>();
          const response =
            options.url === 'https://demo.example.com/api/status'
              ? {
                  success: true,
                  data: {
                    system_name: 'Demo Site',
                  },
                }
              : {
                  success: true,
                  data: {
                    id: 7,
                    username: 'demo',
                  },
                };
          handlers.get('response')?.({
            statusCode: 200,
            statusMessage: 'OK',
            on: vi.fn((event: string, handler: (...args: any[]) => void) => {
              responseHandlers.set(event, handler);
              if (event === 'data') {
                handler(Buffer.from(JSON.stringify(response)));
              }
              if (event === 'end') {
                handler();
              }
              return undefined;
            }),
          });
        }),
        abort: vi.fn(),
      };
      return request;
    });
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
      net: {
        request: netRequest,
      },
      session: {
        fromPartition,
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const page = {
      url: vi.fn(() => ':'),
      goto: vi.fn(async () => undefined),
      evaluate: vi
        .fn()
        .mockResolvedValueOnce('https://demo.example.com/dashboard')
        .mockResolvedValueOnce(7),
      createCDPSession: vi.fn(async () => ({
        send: vi.fn(async () => ({
          cookies: [
            {
              name: 'new-api-user',
              value: 'browser-session',
              domain: '.demo.example.com',
              path: '/',
              secure: true,
            },
          ],
        })),
        detach: vi.fn(async () => undefined),
      })),
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: null,
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };

    const result = await (manager as any).getUserDataFromApi(
      page,
      'http://demo.example.com',
      'newapi',
      true
    );

    expect(result).toMatchObject({
      userId: 7,
      username: 'demo',
      systemName: 'Demo Site',
    });
    expect(electronRequests.map(request => request.url)).toEqual([
      'https://demo.example.com/api/user/self',
      'https://demo.example.com/api/status',
    ]);
    expect(electronRequests.every(request => request.credentials === 'include')).toBe(true);
  });

  it('getUserDataFromApi 应使用主进程携带浏览器 Cookie 请求，避免 CSP/CORS 卡住登录检测', async () => {
    const electronRequests: any[] = [];
    const headerWrites: Array<Record<string, string>> = [];
    const cookieSet = vi.fn(async () => undefined);
    const clearStorageData = vi.fn(async () => undefined);
    const fromPartition = vi.fn(() => ({
      clearStorageData,
      cookies: {
        set: cookieSet,
      },
    }));
    const netRequest = vi.fn((options: any) => {
      electronRequests.push(options);
      const writtenHeaders: Record<string, string> = {};
      headerWrites.push(writtenHeaders);
      const handlers = new Map<string, (...args: any[]) => void>();
      const request = {
        setHeader: vi.fn((key: string, value: string) => {
          writtenHeaders[key] = value;
        }),
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          handlers.set(event, handler);
          return request;
        }),
        end: vi.fn(() => {
          const response =
            options.url === 'https://demo.example.com/api/status'
              ? {
                  success: true,
                  data: {
                    system_name: 'Demo Site',
                  },
                }
              : {
                  success: true,
                  data: {
                    id: 7,
                    username: 'demo',
                    access_token: 'fresh-token',
                  },
                };
          handlers.get('response')?.({
            statusCode: 200,
            statusMessage: 'OK',
            on: vi.fn((event: string, handler: (...args: any[]) => void) => {
              if (event === 'data') {
                handler(Buffer.from(JSON.stringify(response)));
              }
              if (event === 'end') {
                handler();
              }
              return undefined;
            }),
          });
        }),
        abort: vi.fn(),
      };
      return request;
    });
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
      net: {
        request: netRequest,
      },
      session: {
        fromPartition,
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const detach = vi.fn(async () => undefined);
    const page = {
      url: vi.fn(() => 'https://demo.example.com/dashboard'),
      evaluate: vi.fn(async (...args: any[]) => {
        const fn = args[0];
        if (typeof fn === 'function' && fn.toString().includes('fetch(')) {
          throw new Error('page-context fetch should not be used');
        }
        if (typeof fn === 'function' && fn.toString().includes('userAgent')) {
          return 'Demo Browser/123';
        }
        return 7;
      }),
      createCDPSession: vi.fn(async () => ({
        send: vi.fn(async (method: string) => {
          expect(method).toBe('Network.getAllCookies');
          return {
            cookies: [
              {
                name: 'new-api-user',
                value: 'browser-session',
                domain: '.demo.example.com',
                path: '/',
                secure: true,
              },
            ],
          };
        }),
        detach,
      })),
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: null,
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };

    const result = await (manager as any).getUserDataFromApi(
      page,
      'http://demo.example.com',
      'newapi',
      true
    );

    expect(result).toMatchObject({
      userId: 7,
      username: 'demo',
      accessToken: 'fresh-token',
      systemName: 'Demo Site',
      dataSource: 'api',
    });
    expect(electronRequests[0]).toMatchObject({
      method: 'GET',
      url: 'https://demo.example.com/api/user/self',
      credentials: 'include',
    });
    expect(cookieSet).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://demo.example.com/',
        name: 'new-api-user',
        value: 'browser-session',
        domain: '.demo.example.com',
        path: '/',
        secure: true,
      })
    );
    expect(headerWrites[0]).toEqual(
      expect.objectContaining({
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        'New-API-User': '7',
        'Veloera-User': '7',
        'voapi-user': '7',
        'User-id': '7',
        'User-Agent': 'Demo Browser/123',
      })
    );
    expect(headerWrites[0]).not.toHaveProperty('Cookie');
    expect(headerWrites[0]).not.toHaveProperty('Origin');
    expect(headerWrites[0]).not.toHaveProperty('Referer');
    expect(netRequest).toHaveBeenCalledTimes(2);
    expect(page.evaluate).toHaveBeenCalledTimes(3);
    expect(detach).toHaveBeenCalledTimes(3);
  });

  it('requestWithBrowserSession 应同步页面 UA 和任意名称 Cookie，并支持 POST body', async () => {
    const cookieSet = vi.fn(async () => undefined);
    const clearStorageData = vi.fn(async () => undefined);
    const fromPartition = vi.fn(() => ({
      clearStorageData,
      cookies: { set: cookieSet },
    }));
    const writtenHeaders: Record<string, string> = {};
    const write = vi.fn();
    const netRequest = vi.fn((_options: any) => {
      const handlers = new Map<string, (...args: any[]) => void>();
      const request = {
        setHeader: vi.fn((key: string, value: string) => {
          writtenHeaders[key] = value;
        }),
        write,
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          handlers.set(event, handler);
          return request;
        }),
        end: vi.fn(() => {
          handlers.get('response')?.({
            statusCode: 200,
            statusMessage: 'OK',
            on: vi.fn((event: string, handler: (...args: any[]) => void) => {
              if (event === 'data') handler(Buffer.from('{"success":true}'));
              if (event === 'end') handler();
            }),
          });
        }),
        abort: vi.fn(),
      };
      return request;
    });
    vi.doMock('puppeteer-core', () => ({ default: {} }));
    vi.doMock('electron', () => ({
      app: { getPath: vi.fn(() => 'C:/tmp') },
      net: { request: netRequest },
      session: {
        fromPartition,
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const page = {
      isClosed: vi.fn(() => false),
      evaluate: vi.fn(async () => 'Chrome/123 CHY-UA'),
      createCDPSession: vi.fn(async () => ({
        send: vi.fn(async () => ({
          cookies: [
            {
              name: 'opaque_clearance_name',
              value: 'clearance-value',
              domain: '.example.com',
              path: '/',
              secure: true,
              httpOnly: true,
            },
            {
              name: 'other_path_cookie',
              value: 'excluded',
              domain: '.example.com',
              path: '/admin',
              secure: true,
            },
          ],
        })),
        detach: vi.fn(async () => undefined),
      })),
    };

    const body = JSON.stringify({ page: 1 });
    const response = await manager.requestWithBrowserSession(
      page as any,
      'https://api.example.com/api/user/models',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer durable-token', 'New-API-User': '7' },
        body,
        allowNodeFallback: false,
      }
    );

    expect(response).toEqual({ status: 200, statusText: 'OK', text: '{"success":true}' });
    expect(netRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: 'https://api.example.com/api/user/models',
        credentials: 'include',
      })
    );
    expect(cookieSet).toHaveBeenCalledTimes(1);
    expect(cookieSet).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'opaque_clearance_name', value: 'clearance-value' })
    );
    expect(writtenHeaders).toMatchObject({
      Authorization: 'Bearer durable-token',
      'New-API-User': '7',
      'User-Agent': 'Chrome/123 CHY-UA',
    });
    expect(writtenHeaders).not.toHaveProperty('Cookie');
    expect(write).toHaveBeenCalledWith(body);
    expect(clearStorageData).toHaveBeenCalledWith({
      origin: 'https://api.example.com',
      storages: ['cookies'],
    });
    expect(clearStorageData).toHaveBeenCalledTimes(2);
    expect(fromPartition).toHaveBeenCalledWith(expect.stringMatching(/^browser-api-/));
  });

  it('浏览器会话请求应按 origin 串行执行', async () => {
    vi.doMock('puppeteer-core', () => ({ default: {} }));
    vi.doMock('electron', () => ({ app: { getPath: vi.fn(() => 'C:/tmp') } }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    const first = (manager as any).withBrowserSessionRequestLock(
      'https://api.example.com',
      async () => {
        events.push('first:start');
        await firstGate;
        events.push('first:end');
      }
    );
    const second = (manager as any).withBrowserSessionRequestLock(
      'https://api.example.com',
      async () => {
        events.push('second:start');
        events.push('second:end');
      }
    );

    await vi.waitFor(() => expect(events).toEqual(['first:start']));
    releaseFirst();
    await Promise.all([first, second]);

    expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
  });

  it('禁止 Node 回退时应明确暴露 Electron net 错误', async () => {
    const clearStorageData = vi.fn(async () => undefined);
    const netRequest = vi.fn(() => {
      const handlers = new Map<string, (...args: any[]) => void>();
      const request = {
        setHeader: vi.fn(),
        write: vi.fn(),
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          handlers.set(event, handler);
          return request;
        }),
        end: vi.fn(() => handlers.get('error')?.(new Error('net::ERR_FAILED'))),
        abort: vi.fn(),
      };
      return request;
    });
    vi.doMock('puppeteer-core', () => ({ default: {} }));
    vi.doMock('electron', () => ({
      app: { getPath: vi.fn(() => 'C:/tmp') },
      net: { request: netRequest },
      session: {
        fromPartition: vi.fn(() => ({
          clearStorageData,
          cookies: { set: vi.fn(async () => undefined) },
        })),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const originalFetch = globalThis.fetch;
    const nodeFetch = vi.fn();
    globalThis.fetch = nodeFetch as typeof fetch;
    try {
      const { ChromeManager } = await import('../main/chrome-manager');
      const manager = new ChromeManager();
      const page = {
        isClosed: vi.fn(() => false),
        evaluate: vi.fn(async () => 'Chrome/123'),
        createCDPSession: vi.fn(async () => ({
          send: vi.fn(async () => ({ cookies: [] })),
          detach: vi.fn(async () => undefined),
        })),
      };

      await expect(
        manager.requestWithBrowserSession(page as any, 'https://api.example.com/api/user/models', {
          allowNodeFallback: false,
        })
      ).rejects.toThrow('Electron net 浏览器会话请求失败: net::ERR_FAILED');
      expect(nodeFetch).not.toHaveBeenCalled();
      expect(clearStorageData).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('getLocalStorageData 在首次 API 验证成功后不应重复请求 API 补全', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();

    const page = {
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: {
        pages: vi.fn(async () => [page]),
      },
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };

    vi.spyOn(manager as any, 'waitAndReadLocalStorage').mockResolvedValue({
      userId: 7,
      username: 'demo',
      systemName: 'Demo Site',
      accessToken: null,
      siteTypeHint: null,
      resolvedBaseUrl: null,
      dataSource: 'localStorage',
      supportsCheckIn: true,
      canCheckIn: true,
    });
    const getUserDataFromApiSpy = vi.spyOn(manager as any, 'getUserDataFromApi').mockResolvedValue({
      userId: 7,
      username: 'demo',
      systemName: 'Demo Site',
      accessToken: null,
      siteTypeHint: null,
      resolvedBaseUrl: null,
      dataSource: 'api',
      supportsCheckIn: true,
      canCheckIn: true,
    });
    vi.spyOn(manager as any, 'resolveEffectiveBaseUrl').mockResolvedValue(
      'https://demo.example.com'
    );

    const result = await (manager as any).getLocalStorageData(
      'http://demo.example.com',
      true,
      600000,
      undefined,
      {
        loginMode: true,
        siteType: 'newapi',
      }
    );

    expect(getUserDataFromApiSpy).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      userId: 7,
      dataSource: 'mixed',
      resolvedBaseUrl: 'https://demo.example.com',
    });
  });

  it('getLocalStorageData 应选择目标域页面而不是固定 pages[0]', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const firstPage = {
      url: vi.fn(() => 'edge://newtab/'),
      isClosed: vi.fn(() => false),
    };
    const targetPage = {
      url: vi.fn(() => 'https://demo.example.com/dashboard'),
      isClosed: vi.fn(() => false),
    };

    (manager as any).loginBrowserState = {
      browser: {
        pages: vi.fn(async () => [firstPage, targetPage]),
      },
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };

    const waitAndReadLocalStorageSpy = vi
      .spyOn(manager as any, 'waitAndReadLocalStorage')
      .mockResolvedValue({
        userId: 7,
        username: 'demo',
        systemName: 'Demo Site',
        accessToken: 'persistent-panel-token',
        dataSource: 'localStorage',
      });
    vi.spyOn(manager as any, 'resolveEffectiveBaseUrl').mockResolvedValue(
      'https://demo.example.com'
    );

    const result = await manager.getLocalStorageData(
      'https://demo.example.com',
      false,
      60000,
      undefined,
      { loginMode: true, siteType: 'newapi' }
    );

    expect(waitAndReadLocalStorageSpy).toHaveBeenCalledWith(
      targetPage,
      'https://demo.example.com',
      undefined,
      true,
      'newapi'
    );
    expect(result.userId).toBe(7);
  });

  it('waitForUserLogin 应在每轮轮询重新选择目标页面', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();
    const closedPage = {
      url: vi.fn(() => 'https://demo.example.com/login'),
      isClosed: vi.fn(() => true),
    };
    const oauthPage = {
      url: vi.fn(() => 'https://accounts.example.com/oauth'),
      isClosed: vi.fn(() => false),
    };
    const targetPage = {
      url: vi.fn(() => 'https://demo.example.com/dashboard'),
      isClosed: vi.fn(() => false),
    };
    const browser = {
      pages: vi
        .fn()
        .mockResolvedValueOnce([closedPage, oauthPage])
        .mockResolvedValueOnce([closedPage, targetPage]),
    };

    (manager as any).loginBrowserState = {
      browser,
      chromeProcess: null,
      debugPort: 0,
      isClosed: false,
      abortController: new AbortController(),
    };
    vi.spyOn(manager as any, 'sleepWithAbort').mockResolvedValue(undefined);
    const tryGetFromLocalStorageSpy = vi
      .spyOn(manager as any, 'tryGetFromLocalStorage')
      .mockImplementation(async (page: any) =>
        page === targetPage
          ? {
              userId: 7,
              username: 'demo',
              systemName: 'Demo Site',
              accessToken: 'persistent-panel-token',
              dataSource: 'localStorage',
            }
          : {
              userId: null,
              username: null,
              systemName: null,
              accessToken: null,
              dataSource: 'localStorage',
            }
      );

    const result = await (manager as any).waitForUserLogin(
      browser,
      'https://demo.example.com',
      60000,
      undefined,
      true,
      'newapi'
    );

    expect(result.userId).toBe(7);
    expect(browser.pages).toHaveBeenCalledTimes(2);
    expect(tryGetFromLocalStorageSpy.mock.calls.map(call => call[0])).toEqual([
      oauthPage,
      targetPage,
    ]);
  });

  it('close-login-browser only cleans the login browser state', async () => {
    const handlers = new Map<string, (...args: any[]) => any>();

    vi.doMock('electron', () => ({
      ipcMain: {
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          handlers.set(channel, handler);
        }),
        on: vi.fn(),
      },
      shell: { openExternal: vi.fn() },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        getAccountById: vi.fn(),
        getAccountsBySiteId: vi.fn(() => []),
      },
    }));
    vi.doMock('../main/config-detection-service', () => ({
      configDetectionService: {
        detectClaudeCode: vi.fn(),
        detectCodex: vi.fn(),
        detectAll: vi.fn(),
      },
    }));

    const { registerDetectionHandlers } = await import('../main/handlers/detection-handlers');
    const chromeManager = {
      cleanup: vi.fn(),
      cleanupLoginBrowser: vi.fn(),
      launchForLogin: vi.fn(),
    };

    registerDetectionHandlers({} as any, chromeManager as any, {} as any);
    await handlers.get('close-login-browser')?.({});

    expect(chromeManager.cleanupLoginBrowser).toHaveBeenCalledTimes(1);
    expect(chromeManager.cleanup).not.toHaveBeenCalled();
  });

  it('openSiteWithProfileForCheckin 应复用账户 Profile 登录态并在识别后等待关闭', async () => {
    vi.useFakeTimers();

    try {
      vi.doMock('puppeteer-core', () => ({
        default: {},
      }));
      vi.doMock('electron', () => ({
        app: {
          getPath: vi.fn(() => 'C:/tmp'),
        },
      }));
      vi.doMock('../main/utils/logger', () => ({
        default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      }));

      const { ChromeManager } = await import('../main/chrome-manager');
      const manager = new ChromeManager();
      const launchForLoginSpy = vi
        .spyOn(manager, 'launchForLogin')
        .mockResolvedValue({ success: true, message: 'ok' });
      const getLocalStorageDataSpy = vi.spyOn(manager, 'getLocalStorageData').mockResolvedValue({
        userId: 7,
        username: 'demo',
        systemName: 'Any Router',
        accessToken: 'token',
        siteTypeHint: 'newapi',
        resolvedBaseUrl: 'https://anyrouter.top',
        dataSource: 'mixed',
        supportsCheckIn: true,
        canCheckIn: false,
      } as any);
      const cleanupLoginBrowserSpy = vi
        .spyOn(manager, 'cleanupLoginBrowser')
        .mockImplementation(() => {});

      const resultPromise = manager.openSiteWithProfileForCheckin(
        'https://anyrouter.top',
        { userDataDir: 'C:/profiles/acct-1' },
        {
          siteType: 'newapi',
          maxWaitTimeMs: 30000,
          closeDelayMs: 2000,
        }
      );

      await vi.advanceTimersByTimeAsync(2000);
      const result = await resultPromise;

      expect(launchForLoginSpy).toHaveBeenCalledWith(
        'https://anyrouter.top',
        { userDataDir: 'C:/profiles/acct-1' },
        { preserveSession: true }
      );
      expect(getLocalStorageDataSpy).toHaveBeenCalledWith(
        'https://anyrouter.top',
        true,
        30000,
        undefined,
        {
          loginMode: true,
          siteType: 'newapi',
        }
      );
      expect(cleanupLoginBrowserSpy).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        success: true,
        message: '已识别到账户登录状态并完成签到浏览器流程',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('browser-profile:open-site-for-checkin uses the account profile and a 15 second close delay', async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const loadConfig = vi.fn(async () => undefined);
    const getSiteById = vi.fn(() => ({
      id: 'site-1',
      site_type: 'newapi',
    }));
    const getAccountById = vi.fn(() => ({
      id: 'acct-1',
      site_id: 'site-1',
      auth_source: 'isolated_profile',
      browser_profile_path: 'C:/profiles/acct-1',
    }));
    const openSiteWithProfileForCheckin = vi.fn(async () => ({ success: true }));

    vi.doMock('electron', () => ({
      ipcMain: {
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          handlers.set(channel, handler);
        }),
      },
      shell: { openExternal: vi.fn() },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        loadConfig,
        getConfig: loadConfig,
        getAccountById,
        getSiteById,
      },
    }));
    vi.doMock('../main/browser-profile-manager', () => ({
      browserProfileManager: {
        ensureAutomationSlot: vi.fn(async () => 0),
        detectMainChromeProfile: vi.fn(),
        getIsolatedProfileLaunchOptions: vi.fn(),
        deleteIsolatedProfile: vi.fn(),
        getMainProfileLaunchOptions: vi.fn(),
        isChromeRunning: vi.fn(),
      },
    }));
    vi.doMock('../main/site-type-detector', () => ({
      detectSiteType: vi.fn(),
    }));
    vi.doMock('../main/site-type-registry', () => ({
      getSiteTypeProfile: vi.fn(() => ({ accessTokenMode: 'create-if-missing' })),
    }));

    const { registerBrowserProfileHandlers } = await import(
      '../main/handlers/browser-profile-handlers'
    );
    registerBrowserProfileHandlers(
      {
        openSiteWithProfileForCheckin,
      } as any,
      () => null
    );

    const result = await handlers.get('browser-profile:open-site-for-checkin')?.(
      {},
      'site-1',
      'https://anyrouter.top',
      'acct-1'
    );

    expect(loadConfig).toHaveBeenCalledTimes(3);
    expect(getAccountById).toHaveBeenCalledWith('acct-1');
    expect(getSiteById).toHaveBeenCalledWith('site-1');
    expect(openSiteWithProfileForCheckin).toHaveBeenCalledWith(
      'https://anyrouter.top',
      {
        userDataDir: 'C:/profiles/acct-1',
      },
      {
        siteType: 'newapi',
        maxWaitTimeMs: 120000,
        closeDelayMs: 15000,
      }
    );
    expect(result).toEqual({ success: true });
  });

  it('browser-profile Profile 选择 IPC 应透传列表与绑定请求', async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const selection = {
      selectedId: 'manual',
      options: [
        { id: 'manual', label: '手动添加账户无绑定浏览器', authSource: 'manual' },
        { id: 'main_profile', label: '主浏览器 Profile', authSource: 'main_profile' },
      ],
    };
    const listAccountProfileOptions = vi.fn(async () => selection);
    const bindAccountProfile = vi.fn(async () => selection.options[1]);

    vi.doMock('electron', () => ({
      ipcMain: {
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          handlers.set(channel, handler);
        }),
      },
      shell: { openExternal: vi.fn() },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        loadConfig: vi.fn(),
        getAccountById: vi.fn(),
      },
    }));
    vi.doMock('../main/browser-profile-manager', () => ({
      browserProfileManager: {
        ensureAutomationSlot: vi.fn(async () => 0),
        listAccountProfileOptions,
        bindAccountProfile,
        detectMainChromeProfile: vi.fn(),
        getIsolatedProfileLaunchOptions: vi.fn(),
        deleteIsolatedProfile: vi.fn(),
        getMainProfileLaunchOptions: vi.fn(),
        isChromeRunning: vi.fn(),
      },
    }));
    vi.doMock('../main/site-type-detector', () => ({
      detectSiteType: vi.fn(),
    }));
    vi.doMock('../main/site-type-registry', () => ({
      getSiteTypeProfile: vi.fn(() => ({ accessTokenMode: 'create-if-missing' })),
    }));

    const { registerBrowserProfileHandlers } = await import(
      '../main/handlers/browser-profile-handlers'
    );
    registerBrowserProfileHandlers({} as any, () => null);

    const listResult = await handlers.get('browser-profile:list-account-options')?.(
      {},
      'site-1',
      'manual-account'
    );
    const bindResult = await handlers.get('browser-profile:bind-account')?.(
      {},
      'site-1',
      'manual-account',
      'main_profile'
    );

    expect(listAccountProfileOptions).toHaveBeenCalledWith('site-1', 'manual-account');
    expect(bindAccountProfile).toHaveBeenCalledWith('site-1', 'manual-account', 'main_profile');
    expect(listResult).toEqual({ success: true, data: selection });
    expect(bindResult).toEqual({ success: true, data: selection.options[1] });
  });

  it('browser-profile:open-site-for-checkin 应让 manual 默认账户复用默认浏览器链路', async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const loadConfig = vi.fn(async () => undefined);
    const getAccountById = vi.fn(() => ({
      id: 'acct-default',
      site_id: 'site-1',
      account_name: '默认账户',
      auth_source: 'manual',
    }));
    const openExternal = vi.fn(async () => undefined);
    const openSiteWithProfileForCheckin = vi.fn(async () => ({ success: true }));

    vi.doMock('electron', () => ({
      ipcMain: {
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          handlers.set(channel, handler);
        }),
      },
      shell: { openExternal },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        loadConfig,
        getConfig: loadConfig,
        getAccountById,
      },
    }));
    vi.doMock('../main/browser-profile-manager', () => ({
      browserProfileManager: {
        ensureAutomationSlot: vi.fn(async () => 0),
        detectMainChromeProfile: vi.fn(),
        getIsolatedProfileLaunchOptions: vi.fn(),
        deleteIsolatedProfile: vi.fn(),
        getMainProfileLaunchOptions: vi.fn(),
        isChromeRunning: vi.fn(),
      },
    }));
    vi.doMock('../main/site-type-detector', () => ({
      detectSiteType: vi.fn(),
    }));
    vi.doMock('../main/site-type-registry', () => ({
      getSiteTypeProfile: vi.fn(() => ({ accessTokenMode: 'create-if-missing' })),
    }));

    const { registerBrowserProfileHandlers } = await import(
      '../main/handlers/browser-profile-handlers'
    );
    registerBrowserProfileHandlers(
      {
        openSiteWithProfileForCheckin,
      } as any,
      () => null
    );

    const result = await handlers.get('browser-profile:open-site-for-checkin')?.(
      {},
      'site-1',
      'https://anyrouter.top',
      'acct-default'
    );

    expect(loadConfig).toHaveBeenCalledTimes(2);
    expect(getAccountById).toHaveBeenCalledWith('acct-default');
    expect(openExternal).toHaveBeenCalledWith('https://anyrouter.top');
    expect(openSiteWithProfileForCheckin).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: true,
      message: '已使用默认浏览器打开站点并记为签到完成',
    });
  });

  it('browser-profile:persist-checkin-completion 应将签到状态写入账户 cached_data', async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const loadConfig = vi.fn(async () => undefined);
    const getAccountById = vi.fn(() => ({
      id: 'acct-anyrouter',
      site_id: 'site-1',
    }));
    const updateAccountCachedData = vi.fn(async (_accountId: string, updater: any) => {
      const next = updater({
        has_checkin: true,
        can_check_in: true,
        checkin_stats: {
          checkin_count: 3,
        },
      });
      expect(next).toEqual({
        has_checkin: true,
        can_check_in: false,
        last_refresh: 1234567890,
        checkin_stats: {
          today_quota: 12500000,
          checkin_count: 3,
          site_type: 'newapi',
        },
      });
      return true;
    });

    vi.doMock('electron', () => ({
      ipcMain: {
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          handlers.set(channel, handler);
        }),
      },
      shell: { openExternal: vi.fn() },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        loadConfig,
        getConfig: loadConfig,
        getAccountById,
        updateAccountCachedData,
      },
    }));
    vi.doMock('../main/browser-profile-manager', () => ({
      browserProfileManager: {
        ensureAutomationSlot: vi.fn(async () => 0),
        detectMainChromeProfile: vi.fn(),
        getIsolatedProfileLaunchOptions: vi.fn(),
        deleteIsolatedProfile: vi.fn(),
        getMainProfileLaunchOptions: vi.fn(),
        isChromeRunning: vi.fn(),
      },
    }));
    vi.doMock('../main/site-type-detector', () => ({
      detectSiteType: vi.fn(),
    }));
    vi.doMock('../main/site-type-registry', () => ({
      getSiteTypeProfile: vi.fn(() => ({ accessTokenMode: 'create-if-missing' })),
    }));

    const { registerBrowserProfileHandlers } = await import(
      '../main/handlers/browser-profile-handlers'
    );
    registerBrowserProfileHandlers({} as any, () => null);

    const result = await handlers.get('browser-profile:persist-checkin-completion')?.(
      {},
      'site-1',
      'acct-anyrouter',
      {
        has_checkin: true,
        can_check_in: false,
        last_refresh: 1234567890,
        checkin_stats: {
          today_quota: 12500000,
          checkin_count: 3,
          site_type: 'newapi',
        },
      }
    );

    expect(loadConfig).toHaveBeenCalledTimes(2);
    expect(getAccountById).toHaveBeenCalledWith('acct-anyrouter');
    expect(updateAccountCachedData).toHaveBeenCalledWith('acct-anyrouter', expect.any(Function));
    expect(result).toEqual({ success: true });
  });

  it('tryGetFromLocalStorage 应从 __APP_CONFIG__.site_subtitle 提取 sub2api 公益站名称', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();

    const page = {
      evaluate: vi.fn(async (fn: () => any) => {
        const originalLocalStorage = (globalThis as any).localStorage;
        const originalAppConfig = (globalThis as any).__APP_CONFIG__;

        (globalThis as any).localStorage = {
          getItem: (key: string) => {
            if (key === 'auth_token') return 'jwt-token';
            if (key === 'token') return 'stale-token';
            if (key === 'auth_user') return JSON.stringify({ id: 9, username: 'sub-user' });
            return null;
          },
        };
        (globalThis as any).__APP_CONFIG__ = {
          site_subtitle: 'AC_公益站',
          custom_menu_items: [],
          backend_mode_enabled: false,
        };

        try {
          return fn();
        } finally {
          (globalThis as any).localStorage = originalLocalStorage;
          (globalThis as any).__APP_CONFIG__ = originalAppConfig;
        }
      }),
    };

    const result = await (manager as any).tryGetFromLocalStorage(page);

    expect(result.systemName).toBe('AC_公益站');
    expect(result.accessToken).toBe('jwt-token');
    expect(result.storageOrigin).toBe(globalThis.location.origin);
    expect(result.siteTypeHint).toBe('sub2api');
  });

  it('tryGetFromLocalStorage 不应仅因 auth_user/auth_token 推断为 sub2api', async () => {
    vi.doMock('puppeteer-core', () => ({
      default: {},
    }));
    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => 'C:/tmp'),
      },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    const { ChromeManager } = await import('../main/chrome-manager');
    const manager = new ChromeManager();

    const page = {
      evaluate: vi.fn(async (fn: () => any) => {
        const originalLocalStorage = (globalThis as any).localStorage;
        const originalAppConfig = (globalThis as any).__APP_CONFIG__;

        (globalThis as any).localStorage = {
          getItem: (key: string) => {
            if (key === 'auth_token') return 'jwt-token';
            if (key === 'auth_user') return JSON.stringify({ id: 9, username: 'newapi-user' });
            return null;
          },
        };
        delete (globalThis as any).__APP_CONFIG__;

        try {
          return fn();
        } finally {
          (globalThis as any).localStorage = originalLocalStorage;
          (globalThis as any).__APP_CONFIG__ = originalAppConfig;
        }
      }),
    };

    const result = await (manager as any).tryGetFromLocalStorage(page);

    expect(result.userId).toBe(9);
    expect(result.accessToken).toBe('jwt-token');
    expect(result.siteTypeHint).toBeNull();
  });

  it('detect-site for account uses canonical site info and retries once after refreshing token', async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const updateAccount = vi.fn(async () => true);
    const getAccountById = vi.fn(() => ({
      id: 'acct-1',
      site_id: 'site-1',
      user_id: '6110',
      access_token: 'old-token',
    }));
    const getSiteById = vi.fn(() => ({
      id: 'site-1',
      name: 'Huan API',
      url: 'https://ai.huan666.de/',
      enabled: true,
      group: 'default',
    }));

    vi.doMock('electron', () => ({
      ipcMain: {
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          handlers.set(channel, handler);
        }),
        on: vi.fn(),
      },
      shell: { openExternal: vi.fn() },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        loadConfig: vi.fn(async () => true),
        getConfig: vi.fn(async () => true),
        getAccountById,
        getSiteById,
        getAccountsBySiteId: vi.fn(() => [{ id: 'acct-1' }]),
        updateAccount,
      },
    }));
    vi.doMock('../main/config-detection-service', () => ({
      configDetectionService: {
        detectClaudeCode: vi.fn(),
        detectCodex: vi.fn(),
        detectAll: vi.fn(),
      },
    }));

    const { registerDetectionHandlers } = await import('../main/handlers/detection-handlers');
    const apiService = {
      detectSite: vi
        .fn()
        .mockResolvedValueOnce({
          name: 'Huan API',
          url: 'https://ai.huan666.de/',
          status: '失败',
          error: '模型接口返回空数据 (登录可能已过期，请点击"重新获取"登录站点)',
          models: [],
          has_checkin: false,
        })
        .mockResolvedValueOnce({
          name: 'Huan API',
          url: 'https://ai.huan666.de/',
          status: '成功',
          models: ['gpt-4o'],
          has_checkin: false,
        }),
    };
    const tokenService = {
      recreateAccessTokenFromBrowser: vi.fn(async () => 'new-token'),
    };

    registerDetectionHandlers(apiService as any, {} as any, tokenService as any);

    const detectHandler = handlers.get('detect-site');
    const result = await detectHandler?.(
      {},
      { id: 'site-1', name: 'stale-name', url: 'https://stale.example.com/' },
      30,
      true,
      undefined,
      false,
      'acct-1'
    );

    expect(apiService.detectSite).toHaveBeenCalledTimes(2);
    expect(apiService.detectSite.mock.calls[0][0]).toMatchObject({
      id: 'site-1',
      name: 'Huan API',
      url: 'https://ai.huan666.de/',
      system_token: 'old-token',
      user_id: '6110',
    });
    expect(tokenService.recreateAccessTokenFromBrowser).toHaveBeenCalledWith(
      'https://ai.huan666.de/',
      6110,
      {
        browserSlot: 0,
        challengeWaitMs: 10000,
      }
    );
    expect(updateAccount).toHaveBeenCalledWith('acct-1', {
      access_token: 'new-token',
    });
    expect(apiService.detectSite.mock.calls[1][0]).toMatchObject({
      url: 'https://ai.huan666.de/',
      system_token: 'new-token',
    });
    expect(result?.status).toBe('成功');
  });

  it('detect-site for sub2api account re-reads browser JWT instead of creating access token', async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const updateAccount = vi.fn(async () => true);
    const getAccountById = vi.fn(() => ({
      id: 'acct-sub2',
      site_id: 'site-sub2',
      user_id: '11154',
      access_token: 'old-jwt',
    }));
    const getSiteById = vi.fn(() => ({
      id: 'site-sub2',
      name: 'Sub2 Site',
      url: 'https://sub2.example.com/',
      enabled: true,
      group: 'default',
      site_type: 'sub2api',
    }));

    vi.doMock('electron', () => ({
      ipcMain: {
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          handlers.set(channel, handler);
        }),
        on: vi.fn(),
      },
      shell: { openExternal: vi.fn() },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        loadConfig: vi.fn(async () => true),
        getConfig: vi.fn(async () => true),
        getAccountById,
        getSiteById,
        getAccountsBySiteId: vi.fn(() => [{ id: 'acct-sub2' }]),
        updateAccount,
      },
    }));
    vi.doMock('../main/config-detection-service', () => ({
      configDetectionService: {
        detectClaudeCode: vi.fn(),
        detectCodex: vi.fn(),
        detectAll: vi.fn(),
      },
    }));

    const { registerDetectionHandlers } = await import('../main/handlers/detection-handlers');
    const apiService = {
      detectSite: vi
        .fn()
        .mockResolvedValueOnce({
          name: 'Sub2 Site',
          url: 'https://sub2.example.com/',
          status: '失败',
          error:
            '登录已过期或未登录，请点击"重新获取"登录站点 (sub2api API Key 接口返回: Token has expired)',
          models: [],
          has_checkin: false,
        })
        .mockResolvedValueOnce({
          name: 'Sub2 Site',
          url: 'https://sub2.example.com/',
          status: '成功',
          models: ['gpt-4o'],
          has_checkin: false,
        }),
    };
    const tokenService = {
      recreateSub2ApiAccessTokenFromBrowser: vi.fn(async () => 'fresh-sub2-jwt'),
      recreateAccessTokenFromBrowser: vi.fn(async () => 'generic-token'),
    };

    registerDetectionHandlers(apiService as any, {} as any, tokenService as any);

    const detectHandler = handlers.get('detect-site');
    const result = await detectHandler?.(
      {},
      { id: 'site-sub2', name: 'stale-name', url: 'https://stale.example.com/' },
      30,
      true,
      undefined,
      false,
      'acct-sub2'
    );

    expect(tokenService.recreateSub2ApiAccessTokenFromBrowser).toHaveBeenCalledWith(
      'https://sub2.example.com/',
      11154,
      {
        browserSlot: 0,
        challengeWaitMs: 10000,
      }
    );
    expect(tokenService.recreateAccessTokenFromBrowser).not.toHaveBeenCalled();
    expect(updateAccount).toHaveBeenCalledWith('acct-sub2', {
      access_token: 'fresh-sub2-jwt',
    });
    expect(apiService.detectSite.mock.calls[1][0]).toMatchObject({
      url: 'https://sub2.example.com/',
      system_token: 'fresh-sub2-jwt',
      user_id: '11154',
    });
    expect(result?.status).toBe('成功');
  });

  it('detect-site for sub2api account keeps the first failure when browser JWT renewal fails', async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const updateAccount = vi.fn(async () => true);
    vi.doMock('electron', () => ({
      ipcMain: {
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          handlers.set(channel, handler);
        }),
        on: vi.fn(),
      },
      shell: { openExternal: vi.fn() },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        loadConfig: vi.fn(async () => true),
        getConfig: vi.fn(async () => true),
        getAccountById: vi.fn(() => ({
          id: 'acct-sub2',
          site_id: 'site-sub2',
          user_id: '11154',
          access_token: 'old-jwt',
        })),
        getSiteById: vi.fn(() => ({
          id: 'site-sub2',
          name: 'Sub2 Site',
          url: 'https://sub2.example.com/',
          enabled: true,
          group: 'default',
          site_type: 'sub2api',
        })),
        getAccountsBySiteId: vi.fn(() => [{ id: 'acct-sub2' }]),
        updateAccount,
      },
    }));
    vi.doMock('../main/config-detection-service', () => ({
      configDetectionService: {
        detectClaudeCode: vi.fn(),
        detectCodex: vi.fn(),
        detectAll: vi.fn(),
      },
    }));

    const { registerDetectionHandlers } = await import('../main/handlers/detection-handlers');
    const firstFailure = {
      name: 'Sub2 Site',
      url: 'https://sub2.example.com/',
      status: '失败',
      error:
        '登录已过期或未登录，请点击"重新获取"登录站点 (sub2api API Key 接口返回: Token has expired)',
      models: [],
      has_checkin: false,
    };
    const apiService = {
      detectSite: vi.fn().mockResolvedValue(firstFailure),
    };
    const tokenService = {
      recreateSub2ApiAccessTokenFromBrowser: vi.fn(async () => {
        throw new Error('sub2api 浏览器登录态中未找到 JWT 凭证，请重新登录站点');
      }),
      recreateAccessTokenFromBrowser: vi.fn(async () => 'generic-token'),
    };

    registerDetectionHandlers(apiService as any, {} as any, tokenService as any);

    const detectHandler = handlers.get('detect-site');
    const result = await detectHandler?.(
      {},
      { id: 'site-sub2', name: 'stale-name', url: 'https://stale.example.com/' },
      30,
      true,
      undefined,
      false,
      'acct-sub2'
    );

    expect(apiService.detectSite).toHaveBeenCalledTimes(1);
    expect(tokenService.recreateSub2ApiAccessTokenFromBrowser).toHaveBeenCalledTimes(1);
    expect(tokenService.recreateAccessTokenFromBrowser).not.toHaveBeenCalled();
    expect(updateAccount).not.toHaveBeenCalled();
    expect(result).toBe(firstFailure);
  });

  it('detect-site for account should not retry access_token refresh when error points to invalid api_key', async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const updateAccount = vi.fn(async () => true);
    const getAccountById = vi.fn(() => ({
      id: 'acct-1',
      site_id: 'site-1',
      user_id: '6173',
      access_token: 'old-token',
    }));
    const getSiteById = vi.fn(() => ({
      id: 'site-1',
      name: 'API Site',
      url: 'https://sub.jlypx.de/',
      enabled: true,
      group: 'default',
      site_type: 'sub2api',
    }));

    vi.doMock('electron', () => ({
      ipcMain: {
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          handlers.set(channel, handler);
        }),
        on: vi.fn(),
      },
      shell: { openExternal: vi.fn() },
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    vi.doMock('../main/unified-config-manager', () => ({
      unifiedConfigManager: {
        loadConfig: vi.fn(async () => true),
        getConfig: vi.fn(async () => true),
        getAccountById,
        getSiteById,
        getAccountsBySiteId: vi.fn(() => [{ id: 'acct-1' }]),
        updateAccount,
      },
    }));
    vi.doMock('../main/config-detection-service', () => ({
      configDetectionService: {
        detectClaudeCode: vi.fn(),
        detectCodex: vi.fn(),
        detectAll: vi.fn(),
      },
    }));

    const { registerDetectionHandlers } = await import('../main/handlers/detection-handlers');
    const apiService = {
      detectSite: vi.fn().mockResolvedValue({
        name: 'API Site',
        url: 'https://sub.jlypx.de/',
        status: '失败',
        error: '模型接口返回空数据 (API Key 可能已失效或无权访问，请检查或重新同步 API Key)',
        models: [],
        has_checkin: false,
      }),
    };
    const tokenService = {
      recreateAccessTokenFromBrowser: vi.fn(async () => 'new-token'),
    };

    registerDetectionHandlers(apiService as any, {} as any, tokenService as any);

    const detectHandler = handlers.get('detect-site');
    const result = await detectHandler?.(
      {},
      { id: 'site-1', name: 'stale-name', url: 'https://stale.example.com/' },
      30,
      true,
      undefined,
      false,
      'acct-1'
    );

    expect(apiService.detectSite).toHaveBeenCalledTimes(1);
    expect(tokenService.recreateAccessTokenFromBrowser).not.toHaveBeenCalled();
    expect(updateAccount).not.toHaveBeenCalled();
    expect(result?.status).toBe('失败');
  });
});
