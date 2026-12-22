import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

describe('site-type-detector', () => {
  it.each([
    {
      settings: { site_name: 'Demo', backend_mode_enabled: false, custom_menu_items: [] },
      me: null,
      method: 'sub2api-settings',
    },
    {
      settings: null,
      me: { code: 401, reason: 'UNAUTHORIZED', message: 'Authorization header is required' },
      method: 'sub2api-envelope',
    },
    {
      settings: { site_name: 'Demo', registration_enabled: true },
      me: { code: 401, message: 'Unauthorized' },
      method: 'fallback',
    },
  ])('Sub2API detection via $method', async ({ settings, me, method }) => {
    const httpGet = vi.fn(async (url: string) => {
      if (url.endsWith('/settings/public'))
        return { status: 200, data: { code: 0, data: settings } };
      if (url.endsWith('/auth/me')) return { status: 401, data: me };
      return { status: 404, data: null };
    });
    vi.doMock('../main/utils/http-client', () => ({
      httpGet,
      httpRequest: async () => ({ data: '<title>Demo</title>' }),
    }));
    vi.doMock('../main/utils/logger', () => ({ default: { scope: () => ({ debug: vi.fn() }) } }));
    const { detectSiteType } = await import('../main/site-type-detector');
    expect(await detectSiteType('https://demo.example.com')).toMatchObject({
      siteType: method === 'fallback' ? 'newapi' : 'sub2api',
      detectionMethod: method,
    });
    if (settings && method !== 'fallback') expect(httpGet).toHaveBeenCalledTimes(2);
  });

  it('应从首页 title 识别 Sub2API', async () => {
    vi.doMock('../main/utils/http-client', () => ({
      httpGet: vi.fn(async () => ({ status: 404, data: null })),
      httpRequest: vi.fn(async () => ({
        status: 200,
        data: '<html><head><title>Sub2API 控制台</title></head></html>',
      })),
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: {
        scope: () => ({ debug: vi.fn() }),
      },
    }));

    const { detectSiteType } = await import('../main/site-type-detector');
    const result = await detectSiteType('https://demo.example.com');

    expect(result).toEqual({
      siteType: 'sub2api',
      detectionMethod: 'title',
      matchedValue: 'Sub2API 控制台',
    });
  });

  it('应从首页 HTML 标记识别未暴露标题的 Sub2API 站点', async () => {
    vi.doMock('../main/utils/http-client', () => ({
      httpGet: vi.fn(async () => ({ status: 404, data: null })),
      httpRequest: vi.fn(async () => ({
        status: 200,
        data: `<!doctype html><html><head><title>AC - AI API Gateway</title>
          <script>window.__APP_CONFIG__={"site_subtitle":"AC_公益站","custom_menu_items":[],"backend_mode_enabled":false};</script>
        </head></html>`,
      })),
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: {
        scope: () => ({ debug: vi.fn() }),
      },
    }));

    const { detectSiteType } = await import('../main/site-type-detector');
    const result = await detectSiteType('https://ai.acmi.run');

    expect(result.siteType).toBe('sub2api');
    expect(result.detectionMethod).toBe('html-marker');
  });

  it('应从 /api/status 识别 New API 家族站点', async () => {
    vi.doMock('../main/utils/http-client', () => ({
      httpGet: vi.fn(async () => ({
        status: 200,
        data: {
          success: true,
          data: {
            system_name: 'My New API',
          },
        },
      })),
      httpRequest: vi.fn(async () => ({
        status: 200,
        data: '<html><head><title>控制台</title></head></html>',
      })),
    }));
    vi.doMock('../main/utils/logger', () => ({
      default: {
        scope: () => ({ debug: vi.fn() }),
      },
    }));

    const { detectSiteType } = await import('../main/site-type-detector');
    const result = await detectSiteType('https://demo.example.com');

    expect(result.siteType).toBe('newapi');
    expect(result.detectionMethod).toBe('api-status');
  });
});
