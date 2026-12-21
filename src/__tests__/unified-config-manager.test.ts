/**
 * 输入: 临时 config.json、备份文件、Electron userData 模拟路径
 * 输出: UnifiedConfigManager 回归测试结果
 * 定位: 测试层 - 验证配置损坏恢复、legacy 默认账户修复与原子保存逻辑
 *
 * 🔄 自引用: 当此文件变更时，更新:
 * - src/__tests__/FOLDER_INDEX.md
 * - PROJECT_INDEX.md
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_ROUTING_CONFIG,
  buildBucketKey,
  buildRoutePathStateKey,
  buildStatsKey,
} from '../shared/types/route-proxy';
import { CLI_UPSTREAM_PROTOCOLS } from '../shared/types/cli-config';
import type { UnifiedConfig } from '../shared/types/site';
import { encryptField } from '../main/config-field-crypto';

interface BackupEntry {
  filename: string;
  path: string;
  timestamp: Date;
  size: number;
}

const createSampleConfig = () => ({
  version: '3.0',
  sites: [
    {
      id: 'site-1',
      name: 'Recovered Site',
      url: 'https://example.com',
      enabled: true,
      group: 'default',
      created_at: 1,
      updated_at: 1,
    },
  ],
  accounts: [],
  siteGroups: [
    { id: 'default', name: '默认分组' },
    { id: 'unavailable', name: '不可用' },
  ],
  settings: {
    timeout: 30,
    concurrent: true,
    max_concurrent: 3,
    show_disabled: false,
    browser_path: '',
  },
  last_updated: 1,
});

const createLegacyRouteExampleConfig = (withManualSameName = false) => {
  const config = createSampleConfig() as any;
  const canonicalName = 'claude-opus-4-6';
  const sourceKey = 'site-1:acct-default:claude-opus-4.6-20260201';
  const seededItem = {
    id: 'seeded:claude-opus-4-6',
    vendor: 'claude',
    canonicalName,
    sourceKeys: [sourceKey],
    originalModelOrder: ['claude-opus-4.6-20260201'],
    priorityConfig: { sitePriorities: {}, apiKeyPriorities: {} },
    mode: 'seeded',
    createdAt: 1,
    updatedAt: 1,
  };
  const manualSameNameItem = {
    ...seededItem,
    id: 'manual:claude-opus-4-6',
    mode: 'manual',
    createdAt: 2,
    updatedAt: 2,
  };

  config.version = '3.0.6';
  config.routing = {
    ...structuredClone(DEFAULT_ROUTING_CONFIG),
    rules: [
      {
        id: 'auto-cli-model-claudeCode-claude-opus-4-6',
        name: 'Claude Code / claude-opus-4-6',
        enabled: true,
        priority: 0,
        cliType: 'claudeCode',
        patternType: 'exact',
        pattern: canonicalName,
        createdAt: 1,
        updatedAt: 1,
      },
      ...(withManualSameName
        ? [
            {
              id: 'manual-opus-rule',
              name: 'Manual Opus Rule',
              enabled: true,
              priority: 10,
              sourceProtocol: 'anthropic-messages',
              patternType: 'exact',
              pattern: canonicalName,
              createdAt: 2,
              updatedAt: 2,
            },
          ]
        : []),
    ],
    cliModelSelections: {
      ...DEFAULT_ROUTING_CONFIG.cliModelSelections,
      claudeCode: canonicalName,
    },
    modelRegistry: {
      ...structuredClone(DEFAULT_ROUTING_CONFIG.modelRegistry),
      entries: {
        [canonicalName]: {
          canonicalName,
          vendor: 'claude',
          aliases: ['claude-opus-4.6-20260201'],
          sources: [],
          hasOverride: true,
          createdAt: 1,
          updatedAt: 1,
        },
      },
      overrides: withManualSameName
        ? [
            {
              id: 'manual-opus-override',
              sourceKey,
              canonicalName,
              action: 'rename',
              createdAt: 1,
              updatedAt: 1,
            },
          ]
        : [],
      displayItems: [
        seededItem,
        ...(withManualSameName ? [manualSameNameItem] : []),
        {
          id: 'manual:gpt-5.4',
          vendor: 'gpt',
          canonicalName: 'gpt-5.4',
          sourceKeys: ['site-1:acct-default:gpt-5.4-latest'],
          originalModelOrder: ['gpt-5.4-latest'],
          priorityConfig: { sitePriorities: {}, apiKeyPriorities: {} },
          mode: 'manual',
          createdAt: 3,
          updatedAt: 3,
        },
      ],
    },
  };

  return config;
};

describe('UnifiedConfigManager', () => {
  let userDataDir: string;
  let backups: BackupEntry[];
  let backupFiles: Map<string, string>;
  let backupManagerMock: {
    listBackups: ReturnType<typeof vi.fn>;
    restoreFromBackup: ReturnType<typeof vi.fn>;
    backupFile: ReturnType<typeof vi.fn>;
  };

  const loadManager = async (options?: {
    detectSiteTypeResult?: { siteType: string; detectionMethod: string };
  }) => {
    vi.resetModules();

    vi.doMock('electron', () => ({
      app: {
        getPath: vi.fn(() => userDataDir),
      },
      BrowserWindow: {
        getAllWindows: vi.fn(() => []),
      },
    }));

    vi.doMock('../main/utils/logger', () => ({
      default: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    }));

    vi.doMock('../main/backup-manager', () => ({
      backupManager: backupManagerMock,
    }));

    vi.doMock('../main/site-type-detector', () => ({
      detectSiteType: vi.fn(
        async () =>
          options?.detectSiteTypeResult || { siteType: 'newapi', detectionMethod: 'fallback' }
      ),
    }));

    const mod = await import('../main/unified-config-manager');
    return new mod.UnifiedConfigManager();
  };

  beforeEach(async () => {
    userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'api-hub-config-'));
    backups = [];
    backupFiles = new Map<string, string>();

    backupManagerMock = {
      listBackups: vi.fn(() => backups),
      restoreFromBackup: vi.fn(async (filename: string, targetPath: string) => {
        const sourcePath = backupFiles.get(filename);
        if (!sourcePath) {
          return false;
        }

        await fs.copyFile(sourcePath, targetPath);
        return true;
      }),
      backupFile: vi.fn(async () => true),
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.clearAllMocks();
    await fs.rm(userDataDir, { recursive: true, force: true });
  });

  it('benchmark saves a 1000-site synthetic configuration through the manager', async () => {
    const config = createSampleConfig();
    config.sites = Array.from({ length: 1000 }, (_, index) => ({
      ...config.sites[0],
      id: `site-${index}`,
      name: `Site ${index}`,
    }));
    await fs.writeFile(path.join(userDataDir, 'config.json'), JSON.stringify(config), 'utf8');
    const manager = await loadManager();
    await manager.loadConfig();
    const started = performance.now();
    await manager.saveConfig();
    console.log(
      JSON.stringify({ benchmark: 'config-save-1000-sites', ms: performance.now() - started })
    );
    expect(manager.exportConfigSync()?.sites).toHaveLength(1000);
  });

  it.each([false, true])(
    'preserves concurrent cache refreshes without replacing explicit draft caches (%s)',
    async replaceCache => {
      const manager = await loadManager();
      await manager.saveConfig(createSampleConfig() as UnifiedConfig);
      const committed = await manager.getConfig();
      committed.sites[0].cached_data = { balance: 1 };
      committed.accounts.push({
        id: 'account-1',
        site_id: 'site-1',
        account_name: 'Test account',
        user_id: 'user-1',
        access_token: '',
        auth_source: 'manual',
        created_at: 1,
        updated_at: 1,
        cached_data: { balance: 1 },
      });
      const storageModule = await import('../main/storage/application-storage');
      const commit = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(storageModule, 'getApplicationStorage').mockReturnValue({
        coordinator: { version: () => ({ generation: 'test', scope: 'app-config', revision: 1 }) },
        commitDocument: commit,
      } as unknown as ReturnType<typeof storageModule.getApplicationStorage>);
      let release!: () => void;
      let started!: () => void;
      const ready = new Promise<void>(resolve => {
        started = resolve;
      });
      const pending = manager.mutateConfig(async () => {
        const draft = await manager.getConfig();
        draft.settings.timeout = 42;
        if (replaceCache) {
          draft.sites[0].cached_data = { balance: 3 };
          draft.accounts[0].cached_data = { balance: 3 };
        }
        await manager.saveConfig();
        started();
        await new Promise<void>(resolve => {
          release = resolve;
        });
      });
      await ready;
      committed.sites[0].cached_data = { balance: 2 };
      committed.accounts[0].cached_data = { balance: 2 };
      release();
      await pending;
      expect(commit).toHaveBeenCalledOnce();
      const published = await manager.getConfig();
      expect(published.settings.timeout).toBe(42);
      expect(published.sites[0].cached_data?.balance).toBe(replaceCache ? 3 : 2);
      expect(published.accounts[0].cached_data?.balance).toBe(replaceCache ? 3 : 2);
    }
  );

  it.each([
    ['claude-opus-4.6', 'claude-opus-4-6'],
    ['model/name', 'model-name'],
    ['x'.repeat(81), `${'x'.repeat(80)}y`],
    ['claude-opus-4-6', 'claude-opus-4-6'],
  ])('persists unique automatic rule identities for %s and %s', async (firstModel, nextModel) => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as UnifiedConfig);
    const first = await manager.ensureRouteRuleForProtocolModelSelection(
      'anthropic-messages',
      firstModel
    );
    expect(first).not.toBeNull();
    if (firstModel === nextModel) {
      await manager.upsertRouteRule({ ...first!, enabled: false });
    }
    const before = structuredClone(manager.getRoutingConfig().rules);
    const storageModule = await import('../main/storage/application-storage');
    const { mapDocument } = await import('../main/storage/repositories/document-mapping');
    const commit = vi.fn(async (_id, _scope, _version, document) => {
      mapDocument('stable-config', document);
    });
    vi.spyOn(storageModule, 'getApplicationStorage').mockReturnValue({
      coordinator: { version: () => ({ generation: 'test', scope: 'app-config', revision: 1 }) },
      commitDocument: commit,
    } as unknown as ReturnType<typeof storageModule.getApplicationStorage>);

    const created = await manager.ensureRouteRuleForProtocolModelSelection(
      'anthropic-messages',
      nextModel
    );
    expect(created).toMatchObject({
      pattern: nextModel,
      enabled: true,
      sourceProtocol: 'anthropic-messages',
    });
    expect(created!.id).not.toBe(first!.id);
    expect(manager.getRoutingConfig().rules).toEqual([...before, created]);
    expect(commit).toHaveBeenCalledOnce();
    expect(
      await manager.ensureRouteRuleForProtocolModelSelection('anthropic-messages', nextModel)
    ).toBeNull();
    expect(commit).toHaveBeenCalledOnce();
  });

  it('restores the latest valid backup when config.json contains malformed JSON', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    await fs.writeFile(configPath, '{"version":"3.0","sites":[', 'utf-8');

    const backupPath = path.join(userDataDir, 'config_backup.json');
    const backupFileName = 'config_2026-03-16_10-00-00.json';
    await fs.writeFile(backupPath, JSON.stringify(createSampleConfig(), null, 2), 'utf-8');

    backups = [
      {
        filename: backupFileName,
        path: backupPath,
        timestamp: new Date('2026-03-16T10:00:00Z'),
        size: 0,
      },
    ];
    backupFiles.set(backupFileName, backupPath);

    const manager = await loadManager();
    const config = await manager.loadConfig();

    expect(config.sites).toHaveLength(1);
    expect(config.sites[0].name).toBe('Recovered Site');
    expect(backupManagerMock.restoreFromBackup).toHaveBeenCalledWith(backupFileName, configPath);

    const restored = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(restored.sites[0].name).toBe('Recovered Site');
  });

  it('persists global model cards independently and rejects duplicate enabled matches', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    const card = await manager.upsertGlobalModelRoute(undefined, {
      name: ' Grok Search ',
      requestModel: ' grok-wire ',
      modelId: 'target-a',
      reasoningEffort: ' HIGH ',
    });
    expect(card).toMatchObject({
      name: 'Grok Search',
      requestModel: 'grok-wire',
      reasoningEffort: 'high',
      enabled: true,
    });
    await expect(
      manager.upsertGlobalModelRoute(undefined, { ...card, name: 'Duplicate' })
    ).rejects.toThrow('已有启用');
    await manager.upsertGlobalModelRoute(card.id, { modelId: 'target-b', reasoningEffort: '8192' });
    await manager.loadConfig();
    expect(manager.getRoutingConfig().globalModelRoutes).toEqual([
      { ...card, modelId: 'target-b', reasoningEffort: '8192' },
    ]);
    expect(manager.getRoutingConfig().sessionRouting?.instances).toEqual({});
    const disabled = await manager.upsertGlobalModelRoute(undefined, { ...card, enabled: false });
    await expect(manager.upsertGlobalModelRoute(disabled.id, { enabled: true })).rejects.toThrow(
      '已有启用'
    );
    await manager.deleteGlobalModelRoute(card.id);
    await manager.upsertGlobalModelRoute(disabled.id, { enabled: true });
    await manager.loadConfig();
    expect(manager.getRoutingConfig().globalModelRoutes).toEqual([{ ...disabled, enabled: true }]);
  });

  it('validates fixed model cards and restores them when saving or deleting fails', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await expect(manager.upsertGlobalModelRoute(undefined, { name: 'Incomplete' })).rejects.toThrow(
      '请填写'
    );
    const card = await manager.upsertGlobalModelRoute(undefined, {
      name: 'Grok',
      requestModel: 'grok-wire',
      modelId: 'target',
      reasoningEffort: 'high',
    });
    await expect(manager.upsertGlobalModelRoute('missing', { modelId: 'other' })).rejects.toThrow(
      '不存在'
    );
    vi.spyOn(manager, 'saveConfig').mockRejectedValue(new Error('Disk unavailable'));
    await expect(manager.upsertGlobalModelRoute(card.id, { modelId: 'other' })).rejects.toThrow(
      'Disk unavailable'
    );
    expect(manager.getRoutingConfig().globalModelRoutes).toEqual([card]);
    await expect(manager.deleteGlobalModelRoute(card.id)).rejects.toThrow('Disk unavailable');
    expect(manager.getRoutingConfig().globalModelRoutes).toEqual([card]);
  });

  it.each(['update', 'delete'] as const)(
    'preserves another global card when a concurrent %s fails',
    async operation => {
      const manager = await loadManager();
      await manager.saveConfig(createSampleConfig() as any);
      const first = await manager.upsertGlobalModelRoute(undefined, {
        name: 'First',
        requestModel: 'first-wire',
        modelId: 'first-target',
        reasoningEffort: 'high',
      });
      let rejectFirst!: (error: Error) => void;
      vi.spyOn(manager, 'saveConfig')
        .mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectFirst = reject;
            })
        )
        .mockResolvedValue(undefined);
      const pending =
        operation === 'update'
          ? manager.upsertGlobalModelRoute(first.id, { modelId: 'changed' })
          : manager.deleteGlobalModelRoute(first.id);
      const rejected = expect(pending).rejects.toThrow('Disk unavailable');
      const second = await manager.upsertGlobalModelRoute(undefined, {
        name: 'Second',
        requestModel: 'second-wire',
        modelId: 'second-target',
        reasoningEffort: 'low',
      });
      rejectFirst(new Error('Disk unavailable'));
      await rejected;
      expect(manager.getRoutingConfig().globalModelRoutes).toEqual([first, second]);
    }
  );

  it('persists independent client modes, targets and pins across reload without changing session data', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    expect(manager.getRoutingConfig().clientRouting).toEqual({});
    await manager.updateRouteClientRouting('client-a', {
      mode: 'client',
      modelId: ' client-model ',
      reasoningEffort: ' HIGH ',
      pinned: true,
    });
    await manager.updateRouteClientRouting('client-b', { mode: 'session', modelId: 'other-model' });
    await manager.updateRouteClientRouting('client-a', { mode: 'session' });
    await manager.updateRouteClientRouting('client-a', { mode: 'client' });
    await manager.loadConfig();
    expect(manager.getRoutingConfig().clientRouting).toEqual({
      'client-a': {
        mode: 'client',
        modelId: 'client-model',
        reasoningEffort: 'high',
        pinned: true,
      },
      'client-b': { mode: 'session', modelId: 'other-model', reasoningEffort: null, pinned: false },
    });
    const persisted = JSON.parse(await fs.readFile(path.join(userDataDir, 'config.json'), 'utf-8'));
    expect(persisted.routing.clientRouting['client-a'].pinned).toBe(true);
    expect(manager.getRoutingConfig().sessionRouting?.instances).toEqual({});
  });

  it('rolls back client routing when persistence fails and rejects invalid modes', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.updateRouteClientRouting('client-a', { mode: 'client', pinned: true });
    vi.spyOn(manager, 'saveConfig').mockRejectedValue(new Error('Disk unavailable'));
    await expect(
      manager.updateRouteClientRouting('client-a', { mode: 'session', pinned: false })
    ).rejects.toThrow('Disk unavailable');
    expect(manager.getRoutingConfig().clientRouting?.['client-a']).toMatchObject({
      mode: 'client',
      pinned: true,
    });
    await expect(
      manager.updateRouteClientRouting('client-a', { mode: 'invalid' as never })
    ).rejects.toThrow('路由模式无效');
  });

  it('does not roll back another client when a concurrent client save fails', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    let rejectFirst!: (error: Error) => void;
    vi.spyOn(manager, 'saveConfig')
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          })
      )
      .mockResolvedValue(undefined);
    const firstSave = manager.updateRouteClientRouting('client-a', { mode: 'client' });
    const rejected = expect(firstSave).rejects.toThrow('Disk unavailable');
    await manager.updateRouteClientRouting('client-b', { mode: 'client', pinned: true });
    rejectFirst(new Error('Disk unavailable'));
    await rejected;
    expect(manager.getRoutingConfig().clientRouting?.['client-a']).toBeUndefined();
    expect(manager.getRoutingConfig().clientRouting?.['client-b']).toMatchObject({
      mode: 'client',
      pinned: true,
    });
  });

  it('preserves a pinned session when saving an unpin fails', async () => {
    const manager = await loadManager();
    const config = createSampleConfig() as any;
    config.routing = structuredClone(DEFAULT_ROUTING_CONFIG);
    config.routing.sessionRouting.instances.pinned = {
      id: 'pinned',
      profileId: 'client-a',
      pinned: true,
      display: {},
      modelId: 'model-a',
      reasoningEffort: 'high',
      routingState: 'closed',
      presenceState: 'unknown',
    };
    await manager.saveConfig(config);
    vi.spyOn(manager, 'saveConfig').mockRejectedValue(new Error('Disk unavailable'));
    await expect(manager.updateRouteInstance('pinned', { pinned: false })).rejects.toThrow(
      'Disk unavailable'
    );
    expect(manager.getRoutingConfig().sessionRouting?.instances.pinned.pinned).toBe(true);
  });

  it('keeps proxy settings and distinguishes sites under the same origin', async () => {
    const manager = await loadManager();
    const input = createSampleConfig() as any;
    input.sites[0].url = 'https://example.com/first';
    input.sites[0].proxy_url = 'socks5://127.0.0.1:1080';
    input.sites.push({
      ...input.sites[0],
      id: 'site-2',
      name: 'Second',
      url: 'https://example.com/second',
    });
    await manager.saveConfig(input);
    const legacy = manager.getLegacyConfig();
    expect(legacy.sites[0].proxy_url).toBe('socks5://127.0.0.1:1080');
    expect(manager.getSiteByUrl('https://example.com/second/')?.id).toBe('site-2');
    legacy.sites[0].proxy_url = '';
    await manager.saveLegacyConfig(legacy);
    expect(manager.getSiteById('site-1')?.proxy_url).toBe('');
    expect(manager.getSiteById('site-2')?.url).toBe('https://example.com/second');
  });

  it('removes newly added records from memory when persistence fails', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    const save = vi.spyOn(manager, 'saveConfig').mockRejectedValue(new Error('Disk unavailable'));
    await expect(
      manager.addSite({
        name: 'Failed',
        url: 'https://failed.example.com',
        enabled: true,
        group: 'default',
      })
    ).rejects.toThrow('Disk unavailable');
    expect(manager.getSites().map(site => site.name)).toEqual(['Recovered Site']);
    await expect(
      manager.addAccount({
        site_id: 'site-1',
        account_name: 'Failed',
        user_id: '1',
        access_token: 'access',
        auth_source: 'manual',
      })
    ).rejects.toThrow('Disk unavailable');
    expect(manager.getAccountsBySiteId('site-1')).toEqual([]);
    save.mockRestore();
  });

  it('keeps separate manual accounts without user IDs', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    for (const name of ['first', 'second']) {
      await manager.addAccount({
        site_id: 'site-1',
        account_name: name,
        api_key: `${name}-key`,
        user_id: '',
        access_token: '',
        auth_source: 'manual',
      });
    }
    expect(manager.getAccountsBySiteId('site-1').map(account => account.api_key)).toEqual([
      'first-key',
      'second-key',
    ]);
  });

  it('restores an account in memory when saving its edit fails', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    const account = await manager.addAccount({
      site_id: 'site-1',
      account_name: 'Original',
      user_id: '1',
      access_token: 'access',
      auth_source: 'manual',
    });
    const save = vi
      .spyOn(manager, 'saveConfig')
      .mockRejectedValueOnce(new Error('Disk unavailable'));
    await expect(
      manager.updateAccount(account.id, { account_name: 'Failed edit' })
    ).rejects.toThrow('Disk unavailable');
    expect(manager.getAccountById(account.id)?.account_name).toBe('Original');
    save.mockRestore();
  });

  it('retries transient config read failures before restoring from backup', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const recoveredConfig = { ...createSampleConfig(), version: '3.0.6' };
    await fs.writeFile(configPath, '\0'.repeat(64), 'utf-8');

    setTimeout(() => {
      void fs.writeFile(configPath, JSON.stringify(recoveredConfig, null, 2), 'utf-8');
    }, 5);

    const manager = await loadManager();
    const config = await manager.loadConfig();

    expect(config.sites).toHaveLength(1);
    expect(config.sites[0].name).toBe('Recovered Site');
    expect(backupManagerMock.restoreFromBackup).not.toHaveBeenCalled();
  });

  it('loads stable config when a rebuildable route state file is corrupted', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const stateDir = path.join(userDataDir, 'state');
    await fs.mkdir(stateDir, { recursive: true });
    await Promise.all([
      fs.writeFile(configPath, JSON.stringify(createSampleConfig(), null, 2), 'utf-8'),
      fs.writeFile(path.join(stateDir, 'route-analytics.json'), '\0'.repeat(64), 'utf-8'),
    ]);

    const manager = await loadManager();
    const config = await manager.loadConfig();

    expect(config.sites).toHaveLength(1);
    expect(config.routing?.analytics.buckets).toEqual({});
    expect(backupManagerMock.restoreFromBackup).not.toHaveBeenCalled();
  });

  it('restores the latest valid backup when config.json has an invalid structure', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    await fs.writeFile(configPath, JSON.stringify({ version: '3.0' }), 'utf-8');

    const backupPath = path.join(userDataDir, 'config_backup_structured.json');
    const backupFileName = 'config_2026-03-16_11-00-00.json';
    await fs.writeFile(backupPath, JSON.stringify(createSampleConfig(), null, 2), 'utf-8');

    backups = [
      {
        filename: backupFileName,
        path: backupPath,
        timestamp: new Date('2026-03-16T11:00:00Z'),
        size: 0,
      },
    ];
    backupFiles.set(backupFileName, backupPath);

    const manager = await loadManager();
    const config = await manager.loadConfig();

    expect(config.sites).toHaveLength(1);
    expect(config.sites[0].url).toBe('https://example.com');
    expect(backupManagerMock.restoreFromBackup).toHaveBeenCalledWith(backupFileName, configPath);
  });

  it('writes config through a temp file and cleans it up after save', async () => {
    const manager = await loadManager();
    const configPath = path.join(userDataDir, 'config.json');

    await manager.saveConfig(createSampleConfig() as any);

    const files = await fs.readdir(userDataDir);
    expect(files).toContain('config.json');
    expect(files.some(name => name.endsWith('.tmp'))).toBe(false);
    expect(backupManagerMock.backupFile).toHaveBeenCalledWith(configPath);

    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.sites[0].name).toBe('Recovered Site');
  });

  it('defaults a missing route server switch to enabled and preserves explicit choices', async () => {
    const manager = await loadManager();

    await manager.saveConfig(createSampleConfig() as any);
    expect(manager.getRoutingConfig().server.enabled).toBe(true);

    await manager.updateRouteServerConfig({ enabled: true });
    expect(manager.getRoutingConfig().server.enabled).toBe(true);

    await manager.updateRouteServerConfig({ enabled: false });
    expect(manager.getRoutingConfig().server.enabled).toBe(false);
  });

  it('defaults the switch to enabled when an older routing config omits it', async () => {
    const { enabled: _enabled, ...server } = DEFAULT_ROUTING_CONFIG.server;
    const rawConfig = {
      ...createSampleConfig(),
      routing: { ...DEFAULT_ROUTING_CONFIG, server },
    };
    await fs.writeFile(
      path.join(userDataDir, 'config.json'),
      JSON.stringify(rawConfig, null, 2),
      'utf-8'
    );

    const manager = await loadManager();
    await manager.loadConfig();

    expect(manager.getRoutingConfig().server.enabled).toBe(true);
  });

  it('persists LAN mode and rejects unsupported listener addresses', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as unknown as UnifiedConfig);
    expect(manager.getRoutingConfig().server.host).toBe('127.0.0.1');
    await manager.updateRouteServerConfig({ host: '0.0.0.0' });
    const reloaded = await loadManager();
    await reloaded.loadConfig();
    expect(reloaded.getRoutingConfig().server.host).toBe('0.0.0.0');
    await expect(manager.updateRouteServerConfig({ host: '::' as '127.0.0.1' })).rejects.toThrow(
      '监听地址'
    );
    await manager.updateRouteServerConfig({ host: '127.0.0.1' });
    expect(manager.getRoutingConfig().server.host).toBe('127.0.0.1');
  });

  it('drops legacy active_account_id from persisted config during normalize + save', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    rawConfig.sites[0] = {
      ...rawConfig.sites[0],
      active_account_id: 'acct_legacy_default',
    } as any;
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager();
    const loadedConfig = await manager.loadConfig();

    expect((loadedConfig.sites[0] as any).active_account_id).toBeUndefined();

    await manager.saveConfig(loadedConfig as any);
    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.sites[0].active_account_id).toBeUndefined();
  });

  it('drops the legacy Responses state default channel during normalize + save', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig() as any;
    rawConfig.routing = {
      server: {
        responsesStateDefaultChannel: {
          targetType: 'direct',
          directConfigId: 'direct-legacy',
        },
      },
    };
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager();
    const loadedConfig = await manager.loadConfig();

    expect(loadedConfig.routing?.server).not.toHaveProperty('responsesStateDefaultChannel');

    await manager.saveConfig(loadedConfig as any);
    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.routing.server).not.toHaveProperty('responsesStateDefaultChannel');
  });

  it('migrates one unique account CLI protocol before adding missing CLI defaults', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig() as any;
    rawConfig.accounts = [
      {
        id: 'account-1',
        site_id: 'site-1',
        account_name: 'Account',
        cli_config: {
          claudeCode: { targetProtocol: 'openai-chat-completions' },
          codex: { targetProtocol: 'openai-chat-completions' },
          openCode: { targetProtocol: 'openai-chat-completions' },
        },
      },
    ];
    await fs.writeFile(configPath, JSON.stringify(rawConfig), 'utf-8');

    const manager = await loadManager();
    const loadedConfig = await manager.loadConfig();

    expect(loadedConfig.accounts[0]).toMatchObject({
      routeTargetProtocol: 'openai-chat-completions',
      routeTargetProtocolNeedsConfirmation: false,
      supportedProtocols: CLI_UPSTREAM_PROTOCOLS,
    });
  });

  it('adds route protocol defaults to existing accounts without capability fields', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig() as any;
    rawConfig.version = '3.0.6';
    rawConfig.accounts = [
      {
        id: 'account-1',
        site_id: 'site-1',
        account_name: 'Account',
        user_id: '',
        access_token: '',
        auth_source: 'manual',
      },
    ];
    await fs.writeFile(configPath, JSON.stringify(rawConfig), 'utf-8');

    const manager = await loadManager();
    const loadedConfig = await manager.loadConfig();

    expect(loadedConfig.accounts[0]).toMatchObject({
      routeTargetProtocol: 'native',
      routeTargetProtocolNeedsConfirmation: false,
      supportedProtocols: CLI_UPSTREAM_PROTOCOLS,
    });
    expect(loadedConfig.accounts[0].routeAuthScheme).toBeUndefined();

    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.accounts[0]).toMatchObject({
      routeTargetProtocol: 'native',
      routeTargetProtocolNeedsConfirmation: false,
      supportedProtocols: CLI_UPSTREAM_PROTOCOLS,
    });
    expect(persisted.accounts[0].routeAuthScheme).toBeUndefined();
  });

  it('marks conflicting account CLI protocols for confirmation', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig() as any;
    rawConfig.accounts = [
      {
        id: 'account-1',
        site_id: 'site-1',
        account_name: 'Account',
        cli_config: {
          claudeCode: { targetProtocol: 'anthropic-messages' },
          codex: { targetProtocol: 'openai-responses' },
        },
      },
    ];
    await fs.writeFile(configPath, JSON.stringify(rawConfig), 'utf-8');

    const manager = await loadManager();
    const loadedConfig = await manager.loadConfig();

    expect(loadedConfig.accounts[0]).toMatchObject({
      routeTargetProtocol: 'native',
      routeTargetProtocolNeedsConfirmation: true,
    });
  });

  it('repairs v3 configs that still have legacy site-level auth without accounts', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    rawConfig.sites[0] = {
      ...rawConfig.sites[0],
      access_token: 'legacy-token',
      user_id: 'legacy-user',
      cached_data: {
        balance: 12.34,
      },
    } as any;
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager();
    const loadedConfig = await manager.loadConfig();

    expect(loadedConfig.accounts).toHaveLength(1);
    expect(loadedConfig.accounts[0]).toMatchObject({
      site_id: 'site-1',
      account_name: '默认账户',
      user_id: 'legacy-user',
      access_token: 'legacy-token',
      auth_source: 'manual',
    });
    expect(loadedConfig.accounts[0].cached_data).toMatchObject({
      balance: 12.34,
    });

    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.accounts).toHaveLength(1);
    expect(persisted.accounts[0].account_name).toBe('默认账户');
    expect(persisted.accounts[0].auth_source).toBe('manual');
    expect(persisted.accounts[0].cached_data).toBeUndefined();

    const persistedRuntimeCache = JSON.parse(
      await fs.readFile(path.join(userDataDir, 'runtime-cache.json'), 'utf-8')
    );
    expect(
      persistedRuntimeCache.account_runtime_by_account_id[loadedConfig.accounts[0].id]
    ).toMatchObject({
      balance: 12.34,
    });
    expect(backupManagerMock.backupFile).toHaveBeenCalledWith(configPath);

    const reloadedManager = await loadManager();
    const reloadedConfig = await reloadedManager.loadConfig();
    expect(reloadedConfig.accounts).toHaveLength(1);
  });

  it('repairs existing managed sites without credentials into maintainable accounts', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    await fs.writeFile(configPath, JSON.stringify(createSampleConfig(), null, 2), 'utf-8');

    const manager = await loadManager();
    const loadedConfig = await manager.loadConfig();

    expect(loadedConfig.accounts).toHaveLength(1);
    expect(loadedConfig.accounts[0]).toMatchObject({
      site_id: 'site-1',
      account_name: '默认账户',
      user_id: '',
      access_token: '',
      auth_source: 'manual',
    });
  });

  it('migrates legacy site-level auth into the existing managed account and clears site-level auth fields', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    rawConfig.version = '3.0.6';
    rawConfig.sites[0] = {
      ...rawConfig.sites[0],
      access_token: 'legacy-token',
      api_key: encryptField('sk-legacy-site-key'),
      user_id: 'legacy-user',
      cached_data: {
        balance: 66.6,
        today_usage: 12.3,
      },
    } as any;
    rawConfig.accounts = [
      {
        id: 'acct-existing',
        site_id: 'site-1',
        account_name: '现有账户',
        user_id: 'legacy-user',
        access_token: 'legacy-token',
        auth_source: 'manual',
        status: 'active',
        created_at: 1,
        updated_at: 1,
      },
    ] as any;
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager();
    const loadedConfig = await manager.loadConfig();

    expect(loadedConfig.accounts).toHaveLength(1);
    expect(loadedConfig.accounts[0]).toMatchObject({
      id: 'acct-existing',
      user_id: 'legacy-user',
      access_token: 'legacy-token',
    });
    expect(loadedConfig.accounts[0].api_key).toBe('sk-legacy-site-key');
    expect(loadedConfig.accounts[0].cached_data).toMatchObject({
      balance: 66.6,
      today_usage: 12.3,
    });
    expect((loadedConfig.sites[0] as any).access_token).toBeUndefined();
    expect(loadedConfig.sites[0].user_id).toBeUndefined();
    expect(loadedConfig.sites[0].cached_data).toBeUndefined();

    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.sites[0].access_token).toBeUndefined();
    expect(persisted.sites[0].api_key).toBeUndefined();
    expect(persisted.accounts[0].api_key).toMatch(/^encrypted:v1:/);
    expect(JSON.stringify(persisted)).not.toContain('sk-legacy-site-key');
    expect((await manager.loadConfig()).accounts[0].api_key).toBe('sk-legacy-site-key');
    expect(persisted.sites[0].user_id).toBeUndefined();
    expect(persisted.sites[0].cached_data).toBeUndefined();

    const persistedRuntimeCache = JSON.parse(
      await fs.readFile(path.join(userDataDir, 'runtime-cache.json'), 'utf-8')
    );
    expect(persistedRuntimeCache.account_runtime_by_account_id['acct-existing']).toMatchObject({
      balance: 66.6,
      today_usage: 12.3,
    });
  });

  it('persists cached_data into runtime-cache.json while keeping config.json stable', async () => {
    const manager = await loadManager();
    const config = createSampleConfig() as any;
    config.sites[0].cached_data = {
      balance: 23.45,
      models: ['gpt-4o-mini'],
      last_refresh: 1234567890,
    };

    await manager.saveConfig(config);

    const persisted = JSON.parse(await fs.readFile(path.join(userDataDir, 'config.json'), 'utf-8'));
    expect(persisted.sites[0].cached_data).toBeUndefined();

    const persistedRuntimeCache = JSON.parse(
      await fs.readFile(path.join(userDataDir, 'runtime-cache.json'), 'utf-8')
    );
    expect(persistedRuntimeCache.site_shared_by_site_id['site-1']).toMatchObject({
      models: ['gpt-4o-mini'],
      last_refresh: 1234567890,
    });
    expect(persistedRuntimeCache.site_runtime_by_site_id['site-1']).toMatchObject({
      balance: 23.45,
      last_refresh: 1234567890,
    });

    const reloadedManager = await loadManager();
    const reloadedConfig = await reloadedManager.loadConfig();
    expect(reloadedConfig.sites[0].cached_data).toMatchObject({
      balance: 23.45,
      models: ['gpt-4o-mini'],
      last_refresh: 1234567890,
    });
  });

  it('writes route runtime updates to state files without triggering config backup', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();
    backupManagerMock.backupFile.mockClear();

    const routeKey = {
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
    };
    const now = Date.now();
    const analyticsBucket = {
      bucketKey: 'bucket-1',
      bucketStart: now,
      bucketSize: 'hour',
      cliType: 'codex',
      routeRuleId: 'rule-1',
      canonicalModel: 'gpt-5',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      requestCount: 1,
      successCount: 1,
      failureCount: 0,
      neutralCount: 0,
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      statusCodeHistogram: { '200': 1 },
      latencyHistogram: {},
      firstByteHistogram: {},
      updatedAt: now,
    } as any;

    await manager.recordRouteStats(routeKey, 'success', { statusCode: 200, latencyMs: 123 });
    await manager.updateRouteHealth([
      {
        ...routeKey,
        cliType: 'codex',
        healthy: true,
        canonicalModel: 'gpt-5',
        rawModel: 'gpt-5',
        testedAt: now,
      } as any,
    ]);
    await manager.upsertRoutePathState({
      ...routeKey,
      cliType: 'codex',
      canonicalModel: 'gpt-5',
      resolvedModel: 'gpt-5',
      windowStartedAt: now,
      windowRequestCount: 1,
      windowSuccessCount: 1,
      successRate: 1,
      lastOutcome: 'success',
      updatedAt: now,
    } as any);
    await manager.upsertRouteAnalyticsBuckets([analyticsBucket]);

    expect(backupManagerMock.backupFile).not.toHaveBeenCalled();

    const persistedConfig = JSON.parse(
      await fs.readFile(path.join(userDataDir, 'config.json'), 'utf-8')
    );
    expect(persistedConfig.routing.stats).toEqual({});
    expect(persistedConfig.routing.routePathStates).toEqual({});
    expect(persistedConfig.routing.health).toEqual({});
    expect(persistedConfig.routing.endpointTests).toEqual({});
    expect(persistedConfig.routing.analytics.buckets).toEqual({});

    const runtimeState = JSON.parse(
      await fs.readFile(path.join(userDataDir, 'state', 'route-runtime.json'), 'utf-8')
    );
    expect(runtimeState.stats[buildStatsKey(routeKey)]).toMatchObject({
      successCount: 1,
      lastStatusCode: 200,
    });
    expect(Object.values(runtimeState.routePathStates)[0]).toMatchObject({
      routeRuleId: 'rule-1',
      successRate: 1,
    });

    const analyticsState = JSON.parse(
      await fs.readFile(path.join(userDataDir, 'state', 'route-analytics.json'), 'utf-8')
    );
    expect(analyticsState.buckets['bucket-1']).toMatchObject({
      requestCount: 1,
      totalTokens: 30,
    });
  });

  it('resets route path states by canonical model without clearing stats', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const routeKey = {
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
    };
    const matchingPathState = {
      ...routeKey,
      cliType: 'codex',
      canonicalModel: 'gpt-5',
      resolvedModel: 'gpt-5',
      windowStartedAt: 100,
      windowRequestCount: 1,
      windowSuccessCount: 0,
      successRate: 0,
      disabledUntil: 200,
      updatedAt: 100,
    } as any;
    const otherPathState = {
      ...routeKey,
      apiKeyId: 'key-2',
      cliType: 'codex',
      canonicalModel: 'gpt-4',
      resolvedModel: 'gpt-4',
      windowStartedAt: 100,
      windowRequestCount: 1,
      windowSuccessCount: 0,
      successRate: 0,
      disabledUntil: 200,
      updatedAt: 100,
    } as any;

    await manager.recordRouteStats(routeKey, 'failure', { statusCode: 503 });
    await manager.upsertRoutePathState(matchingPathState);
    await manager.upsertRoutePathState(otherPathState);

    const cleared = await manager.resetRoutePathStates({ canonicalModel: 'gpt-5' });
    const routing = manager.getRoutingConfig();

    expect(cleared).toBe(1);
    expect(routing.routePathStates[buildRoutePathStateKey(matchingPathState)]).toBeUndefined();
    expect(routing.routePathStates[buildRoutePathStateKey(otherPathState)]).toBeDefined();
    expect(routing.stats[buildStatsKey(routeKey)]).toMatchObject({
      failureCount: 1,
      lastStatusCode: 503,
    });
  });

  it.each([false, true])(
    'publishes rule suspension resets from the SQLite mutation draft (all models: %s)',
    async allModels => {
      const manager = await loadManager();
      await manager.saveConfig(createSampleConfig() as UnifiedConfig);
      const routing = manager.getRoutingConfig();
      const now = Date.now();
      routing.modelRegistry.displayItems.push({
        id: 'manual:gpt-5',
        vendor: 'gpt',
        canonicalName: 'gpt-5',
        sourceKeys: [],
        autoCollect: { modelKeys: ['gpt-5'] },
        mode: 'manual',
        createdAt: now,
        updatedAt: now,
        priorityConfig: {
          sitePriorities: { 'site-1': 0 },
          apiKeyPriorities: {},
          disabledSiteIds: ['site-1'],
          disabledApiKeyPriorityKeys: ['manual-disabled-key'],
        },
      });
      const manualPriority = structuredClone(routing.modelRegistry.displayItems[0].priorityConfig);
      const reasons = [
        'success_rate_below_threshold',
        'upstream_credential_rejected',
        'upstream_model_unavailable',
      ] as const;
      for (const [index, disabledReason] of reasons.entries()) {
        const state = {
          routeRuleId: 'rule-1',
          siteId: 'site-1',
          accountId: 'account-1',
          apiKeyId: `key-${index}`,
          canonicalModel: 'gpt-5',
          resolvedModel: `gpt-5-${index}`,
          windowStartedAt: now,
          windowRequestCount: 3,
          windowSuccessCount: 0,
          successRate: 0,
          disabledUntil: now + 60000,
          disabledReason,
          updatedAt: now,
        };
        routing.routePathStates[buildRoutePathStateKey(state)] = state;
      }
      const otherState = {
        ...Object.values(routing.routePathStates)[0],
        canonicalModel: 'gpt-4',
      };
      routing.routePathStates[buildRoutePathStateKey(otherState)] = otherState;
      const storageModule = await import('../main/storage/application-storage');
      vi.spyOn(storageModule, 'getApplicationStorage').mockReturnValue({
        coordinator: { version: () => ({ generation: 'test', scope: 'app-config', revision: 1 }) },
        commitDocument: vi.fn().mockResolvedValue(undefined),
      } as unknown as ReturnType<typeof storageModule.getApplicationStorage>);
      const { routeStateManager } = await import('../main/route-state-manager');
      const saveRuntime = vi.spyOn(routeStateManager, 'saveRuntimeState').mockResolvedValue();

      expect(await manager.resetRoutePathStates(allModels ? {} : { canonicalModel: 'gpt-5' })).toBe(
        allModels ? 4 : 3
      );
      const published = manager.getRoutingConfig();
      expect(Object.values(published.routePathStates).map(state => state.canonicalModel)).toEqual(
        allModels ? [] : ['gpt-4']
      );
      expect(published.modelRegistry.displayItems[0].priorityConfig).toEqual(manualPriority);
      expect(saveRuntime).toHaveBeenCalledOnce();
    }
  );

  it('resets one route path state by concrete priority hit identity', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const baseRouteKey = {
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
    };
    const matchingPathState = {
      ...baseRouteKey,
      apiKeyId: 'key-1',
      cliType: 'codex',
      targetProtocol: 'native',
      canonicalModel: 'gpt-5',
      resolvedModel: 'gpt-5-mini',
      windowStartedAt: 100,
      windowRequestCount: 1,
      windowSuccessCount: 1,
      successRate: 1,
      lastOutcome: 'success',
      lastSuccessAt: 100,
      updatedAt: 100,
    } as any;
    const otherApiKeyPathState = {
      ...matchingPathState,
      apiKeyId: 'key-2',
    };
    const otherResolvedModelPathState = {
      ...matchingPathState,
      apiKeyId: 'key-3',
      resolvedModel: 'gpt-5',
    };

    await manager.upsertRoutePathState(matchingPathState);
    await manager.upsertRoutePathState(otherApiKeyPathState);
    await manager.upsertRoutePathState(otherResolvedModelPathState);

    const cleared = await manager.resetRoutePathStates({
      routeRuleId: 'rule-1',
      canonicalModel: 'gpt-5',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      resolvedModel: 'gpt-5-mini',
      targetProtocol: 'native',
    });
    const routing = manager.getRoutingConfig();
    const suppressedState = routing.routePathStates[buildRoutePathStateKey(matchingPathState)];

    expect(cleared).toBe(1);
    expect(suppressedState).toMatchObject({
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      canonicalModel: 'gpt-5',
      resolvedModel: 'gpt-5-mini',
      targetProtocol: 'native',
      affinitySuppressedAt: expect.any(Number),
      affinitySuppressedUntil: expect.any(Number),
    });
    expect(suppressedState.lastOutcome).toBeUndefined();
    expect(suppressedState.lastSuccessAt).toBeUndefined();
    expect(suppressedState.affinitySuppressedUntil).toBeGreaterThan(
      suppressedState.affinitySuppressedAt!
    );
    expect(routing.routePathStates[buildRoutePathStateKey(otherApiKeyPathState)]).toBeDefined();
    expect(
      routing.routePathStates[buildRoutePathStateKey(otherResolvedModelPathState)]
    ).toBeDefined();
  });

  it('resets and suppresses every resolved model for a priority-hit route channel', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const firstResolvedPathState = {
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      cliType: 'codex' as const,
      targetProtocol: 'native' as const,
      canonicalModel: 'gpt-5',
      resolvedModel: 'gpt-5-mini',
      windowStartedAt: 100,
      windowRequestCount: 1,
      windowSuccessCount: 1,
      successRate: 1,
      lastOutcome: 'success' as const,
      lastSuccessAt: 100,
      updatedAt: 100,
    };
    const secondResolvedPathState = {
      ...firstResolvedPathState,
      resolvedModel: 'gpt-5-codex',
      lastSuccessAt: 200,
      updatedAt: 200,
    };
    const otherApiKeyPathState = {
      ...firstResolvedPathState,
      apiKeyId: 'key-2',
    };

    await manager.upsertRoutePathState(firstResolvedPathState);
    await manager.upsertRoutePathState(secondResolvedPathState);
    await manager.upsertRoutePathState(otherApiKeyPathState);

    const cleared = await manager.resetRoutePathStates({
      routeRuleId: 'rule-1',
      canonicalModel: 'gpt-5',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      targetProtocol: 'native',
    });
    const routing = manager.getRoutingConfig();
    const firstSuppressedState =
      routing.routePathStates[buildRoutePathStateKey(firstResolvedPathState)];
    const secondSuppressedState =
      routing.routePathStates[buildRoutePathStateKey(secondResolvedPathState)];
    const channelSuppressedState =
      routing.routePathStates[
        buildRoutePathStateKey({
          routeRuleId: 'rule-1',
          siteId: 'site-1',
          accountId: 'account-1',
          apiKeyId: 'key-1',
          targetProtocol: 'native',
          canonicalModel: 'gpt-5',
        })
      ];

    expect(cleared).toBe(2);
    expect(firstSuppressedState).toMatchObject({
      routeRuleId: 'rule-1',
      apiKeyId: 'key-1',
      resolvedModel: 'gpt-5-mini',
      affinitySuppressedAt: expect.any(Number),
      affinitySuppressedUntil: expect.any(Number),
    });
    expect(secondSuppressedState).toMatchObject({
      routeRuleId: 'rule-1',
      apiKeyId: 'key-1',
      resolvedModel: 'gpt-5-codex',
      affinitySuppressedAt: expect.any(Number),
      affinitySuppressedUntil: expect.any(Number),
    });
    expect(channelSuppressedState).toMatchObject({
      routeRuleId: 'rule-1',
      apiKeyId: 'key-1',
      canonicalModel: 'gpt-5',
      targetProtocol: 'native',
      affinitySuppressedAt: expect.any(Number),
      affinitySuppressedUntil: expect.any(Number),
    });
    expect(channelSuppressedState.resolvedModel).toBeUndefined();
    expect(firstSuppressedState.lastOutcome).toBeUndefined();
    expect(secondSuppressedState.lastOutcome).toBeUndefined();
    expect(routing.routePathStates[buildRoutePathStateKey(otherApiKeyPathState)]).toBeDefined();
  });

  it('resets and suppresses a priority-hit route channel across route rules', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const firstRulePathState = {
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      cliType: 'codex' as const,
      targetProtocol: 'native' as const,
      canonicalModel: 'gpt-5',
      resolvedModel: 'gpt-5-mini',
      windowStartedAt: 100,
      windowRequestCount: 1,
      windowSuccessCount: 1,
      successRate: 1,
      lastOutcome: 'success' as const,
      lastSuccessAt: 100,
      updatedAt: 100,
    };
    const secondRulePathState = {
      ...firstRulePathState,
      routeRuleId: 'rule-2',
      resolvedModel: 'gpt-5-codex',
      lastSuccessAt: 200,
      updatedAt: 200,
    };
    const otherApiKeyPathState = {
      ...firstRulePathState,
      routeRuleId: 'rule-2',
      apiKeyId: 'key-2',
    };

    await manager.upsertRoutePathState(firstRulePathState);
    await manager.upsertRoutePathState(secondRulePathState);
    await manager.upsertRoutePathState(otherApiKeyPathState);

    const cleared = await manager.resetRoutePathStates({
      canonicalModel: 'gpt-5',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      targetProtocol: 'native',
    });
    const routing = manager.getRoutingConfig();
    const firstSuppressedState =
      routing.routePathStates[buildRoutePathStateKey(firstRulePathState)];
    const secondSuppressedState =
      routing.routePathStates[buildRoutePathStateKey(secondRulePathState)];
    const channelSuppressedState =
      routing.routePathStates[
        buildRoutePathStateKey({
          siteId: 'site-1',
          accountId: 'account-1',
          apiKeyId: 'key-1',
          targetProtocol: 'native',
          canonicalModel: 'gpt-5',
        })
      ];

    expect(cleared).toBe(2);
    expect(firstSuppressedState).toMatchObject({
      routeRuleId: 'rule-1',
      apiKeyId: 'key-1',
      affinitySuppressedAt: expect.any(Number),
      affinitySuppressedUntil: expect.any(Number),
    });
    expect(secondSuppressedState).toMatchObject({
      routeRuleId: 'rule-2',
      apiKeyId: 'key-1',
      affinitySuppressedAt: expect.any(Number),
      affinitySuppressedUntil: expect.any(Number),
    });
    expect(channelSuppressedState).toMatchObject({
      routeRuleId: undefined,
      apiKeyId: 'key-1',
      canonicalModel: 'gpt-5',
      targetProtocol: 'native',
      affinitySuppressedAt: expect.any(Number),
      affinitySuppressedUntil: expect.any(Number),
    });
    expect(channelSuppressedState.resolvedModel).toBeUndefined();
    expect(firstSuppressedState.lastOutcome).toBeUndefined();
    expect(secondSuppressedState.lastOutcome).toBeUndefined();
    expect(routing.routePathStates[buildRoutePathStateKey(otherApiKeyPathState)]).toBeDefined();
  });

  it('creates channel-wide priority-hit reset suppression without an existing path state', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const routeKey = {
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      cliType: 'codex' as const,
      targetProtocol: 'native' as const,
      canonicalModel: 'gpt-5',
    };

    const cleared = await manager.resetRoutePathStates(routeKey);
    const suppressedState =
      manager.getRoutingConfig().routePathStates[buildRoutePathStateKey(routeKey)];

    expect(cleared).toBe(0);
    expect(suppressedState).toMatchObject({
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      canonicalModel: 'gpt-5',
      targetProtocol: 'native',
      affinitySuppressedAt: expect.any(Number),
      affinitySuppressedUntil: expect.any(Number),
    });
    expect(suppressedState.resolvedModel).toBeUndefined();
    expect(suppressedState.lastOutcome).toBeUndefined();
  });

  it('creates priority-hit reset suppression even when no existing path state matches', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const routeKey = {
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      cliType: 'codex' as const,
      targetProtocol: 'native' as const,
      canonicalModel: 'gpt-5',
      resolvedModel: 'gpt-5-mini',
    };

    const cleared = await manager.resetRoutePathStates(routeKey);
    const suppressedState =
      manager.getRoutingConfig().routePathStates[buildRoutePathStateKey(routeKey)];

    expect(cleared).toBe(0);
    expect(suppressedState).toMatchObject({
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      canonicalModel: 'gpt-5',
      resolvedModel: 'gpt-5-mini',
      targetProtocol: 'native',
      affinitySuppressedAt: expect.any(Number),
      affinitySuppressedUntil: expect.any(Number),
    });
    expect(suppressedState.lastOutcome).toBeUndefined();
  });

  it('hydrates route state files into the compatibility routing view', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    rawConfig.version = '3.0.6';
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const stateDir = path.join(userDataDir, 'state');
    await fs.mkdir(stateDir, { recursive: true });
    const routeKey = {
      routeRuleId: 'rule-1',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
    };
    const endpointTargetKey = 'managed:site-1:account-1';
    const analyticsBucketKey = buildBucketKey(1, 'codex', 'native');
    await fs.writeFile(
      path.join(stateDir, 'route-runtime.json'),
      JSON.stringify(
        {
          version: '1',
          stats: {
            [buildStatsKey(routeKey)]: {
              routeRuleId: 'rule-1',
              siteId: 'site-1',
              accountId: 'account-1',
              apiKeyId: 'key-1',
              successCount: 1,
              failureCount: 0,
              neutralCount: 0,
              consecutiveFailures: 0,
              lastUsedAt: 1,
            },
          },
          routePathStates: {},
          health: {},
          last_updated: 1,
        },
        null,
        2
      ),
      'utf-8'
    );
    await fs.writeFile(
      path.join(stateDir, 'route-endpoint-tests.json'),
      JSON.stringify(
        {
          version: '1',
          targets: {
            [endpointTargetKey]: {
              targetKey: endpointTargetKey,
              protocols: {
                'openai-responses': {
                  apiKeyId: 'key-1',
                  model: 'gpt-5',
                  latest: {
                    success: true,
                    endpoint: '/v1/responses',
                    apiKeyId: 'key-1',
                    apiKeyLabel: 'Key 1',
                    model: 'gpt-5',
                    testedAt: 1,
                    latencyMs: 12,
                    statusCode: 200,
                    summary: 'OK',
                  },
                },
              },
              updatedAt: 1,
            },
          },
          last_updated: 1,
        },
        null,
        2
      ),
      'utf-8'
    );
    await fs.writeFile(
      path.join(stateDir, 'route-analytics.json'),
      JSON.stringify(
        {
          version: '1',
          buckets: {
            [analyticsBucketKey]: {
              bucketKey: 'legacy-bucket-key',
              bucketStart: 1,
              bucketSize: 'hour',
              cliType: 'codex',
              requestCount: 1,
              successCount: 1,
              failureCount: 0,
              neutralCount: 0,
              promptTokens: 10,
              completionTokens: 20,
              totalTokens: 30,
              statusCodeHistogram: {},
              latencyHistogram: {},
              firstByteHistogram: {},
              updatedAt: 1,
            },
          },
          last_updated: 1,
        },
        null,
        2
      ),
      'utf-8'
    );
    await fs.writeFile(
      path.join(stateDir, 'route-model-sources.json'),
      JSON.stringify(
        {
          version: '1',
          sources: [
            {
              sourceKey: 'site-1:account-1:gpt-5',
              siteId: 'site-1',
              siteName: 'Recovered Site',
              accountId: 'account-1',
              accountName: '默认账户',
              sourceType: 'account',
              originalModel: 'gpt-5',
              vendor: 'gpt',
              firstSeenAt: 1,
              lastSeenAt: 1,
            },
          ],
          last_updated: 1,
        },
        null,
        2
      ),
      'utf-8'
    );

    const manager = await loadManager();
    await manager.loadConfig();
    const routing = manager.getRoutingConfig();

    expect(routing.stats[buildStatsKey(routeKey)]).toMatchObject({
      successCount: 1,
    });
    expect(routing.endpointTests[endpointTargetKey].protocols['openai-responses']).toMatchObject({
      apiKeyId: 'key-1',
      model: 'gpt-5',
      latest: { testedAt: 1, success: true },
    });
    expect(routing.analytics.buckets[analyticsBucketKey]).toMatchObject({
      bucketKey: analyticsBucketKey,
      totalTokens: 30,
    });
    expect(routing.modelRegistry.sources).toEqual([
      expect.objectContaining({
        sourceKey: 'site-1:account-1:gpt-5',
        originalModel: 'gpt-5',
      }),
    ]);
  });

  it('keeps endpoint-differentiated analytics buckets distinct and merges key collisions additively', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    rawConfig.version = '3.0.6';
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const stateDir = path.join(userDataDir, 'state');
    await fs.mkdir(stateDir, { recursive: true });
    const baseBucket = {
      bucketStart: 1,
      bucketSize: 'hour',
      cliType: 'claudeCode',
      targetProtocol: 'anthropic-messages',
      canonicalModel: 'glm-5.3',
      siteId: 'site-1',
      accountId: 'account-1',
      apiKeyId: 'key-1',
      routeRuleId: 'rule-1',
      successCount: 0,
      failureCount: 0,
      neutralCount: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      statusCodeHistogram: {},
      latencyHistogram: {},
      firstByteHistogram: {},
      updatedAt: 1,
    };
    const keyArgs = [
      1,
      'claudeCode',
      'anthropic-messages',
      'glm-5.3',
      'site-1',
      'account-1',
      'key-1',
      'rule-1',
    ] as const;
    const messagesKey = buildBucketKey(...keyArgs, '/v1/messages');
    const responsesKey = buildBucketKey(...keyArgs, '/v1/responses');
    // 历史缺陷遗留形态：key 丢失 endpoint 区分（:* 结尾），值中 endpoint 仍存在
    const orphanKey = buildBucketKey(...keyArgs);
    await fs.writeFile(
      path.join(stateDir, 'route-analytics.json'),
      JSON.stringify(
        {
          version: '1',
          buckets: {
            [messagesKey]: {
              ...baseBucket,
              bucketKey: messagesKey,
              targetEndpoint: '/v1/messages',
              requestCount: 30,
              successCount: 30,
            },
            [responsesKey]: {
              ...baseBucket,
              bucketKey: responsesKey,
              targetEndpoint: '/v1/responses',
              requestCount: 45,
              successCount: 40,
              failureCount: 5,
            },
            [orphanKey]: {
              ...baseBucket,
              bucketKey: orphanKey,
              targetEndpoint: '/v1/messages',
              requestCount: 50,
              successCount: 50,
            },
          },
          last_updated: 1,
        },
        null,
        2
      ),
      'utf-8'
    );

    const manager = await loadManager();
    await manager.loadConfig();
    const routing = manager.getRoutingConfig();

    // 不同端点保持独立桶，不再折叠覆盖
    expect(Object.keys(routing.analytics.buckets).sort()).toEqual(
      [messagesKey, responsesKey].sort()
    );
    // 孤儿桶与新桶 key 相遇时计数累加而非 last-wins 覆盖
    expect(routing.analytics.buckets[messagesKey]).toMatchObject({
      requestCount: 80,
      successCount: 80,
    });
    expect(routing.analytics.buckets[responsesKey]).toMatchObject({
      requestCount: 45,
      failureCount: 5,
    });

    // 归一化幂等：重复调用不再叠加
    manager.getRoutingConfig();
    expect(routing.analytics.buckets[messagesKey]).toMatchObject({ requestCount: 80 });
  });

  it('preserves persisted site daily snapshots when saveConfig rewrites runtime cache', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    const capturedAt = Date.now();

    const { runtimeCacheManager } = await import('../main/runtime-cache-manager');
    await runtimeCacheManager.updateSiteDailySnapshots('site-1', () => [
      {
        siteId: 'site-1',
        snapshotDate: '2026-04-25',
        capturedAt,
        balance: 88.8,
        todayUsage: 6.4,
        todayRequests: 42,
        todayPromptTokens: 1200,
        todayCompletionTokens: 3400,
        totalTokens: 4600,
      },
    ]);

    const nextConfig = createSampleConfig() as any;
    nextConfig.sites[0].name = 'Updated Site';
    await manager.saveConfig(nextConfig);

    const persistedRuntimeCache = JSON.parse(
      await fs.readFile(path.join(userDataDir, 'runtime-cache.json'), 'utf-8')
    );

    expect(persistedRuntimeCache.site_daily_snapshots_by_site_id['site-1']).toEqual([
      {
        siteId: 'site-1',
        snapshotDate: '2026-04-25',
        capturedAt,
        balance: 88.8,
        todayUsage: 6.4,
        todayRequests: 42,
        todayPromptTokens: 1200,
        todayCompletionTokens: 3400,
        totalTokens: 4600,
      },
    ]);
  });

  it('normalizes negative site balances when snapshots are captured and read', async () => {
    const manager = await loadManager();
    const config = createSampleConfig() as UnifiedConfig;
    config.sites[0].cached_data = {
      balance: -12.5,
      today_usage: 1,
      last_refresh: Date.now(),
    };
    await manager.saveConfig(config);

    vi.doMock('../main/unified-config-manager', () => ({ unifiedConfigManager: manager }));
    const { captureSiteDailySnapshot, getSiteDailySnapshots } = await import(
      '../main/overview-service'
    );
    vi.doUnmock('../main/unified-config-manager');
    const captured = await captureSiteDailySnapshot('site-1');
    expect(captured?.balance).toBe(0);

    const { runtimeCacheManager } = await import('../main/runtime-cache-manager');
    await runtimeCacheManager.updateSiteDailySnapshots('site-1', current => [
      ...(current || []),
      {
        siteId: 'site-1',
        snapshotDate: 'legacy-negative',
        capturedAt: Date.now(),
        balance: -99,
        todayUsage: 0,
        todayRequests: 0,
        todayPromptTokens: 0,
        todayCompletionTokens: 0,
        totalTokens: 0,
      },
    ]);

    expect(getSiteDailySnapshots({ siteId: 'site-1' })['site-1']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ snapshotDate: 'legacy-negative', balance: 0 }),
      ])
    );
  });

  it('keeps missing legacy site_type unresolved during offline migration', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    delete rawConfig.sites[0].site_type;
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager({
      detectSiteTypeResult: { siteType: 'sub2api', detectionMethod: 'html-marker' },
    });
    const loadedConfig = await manager.loadConfig();

    expect(loadedConfig.sites[0].site_type).toBeUndefined();
    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.sites[0].site_type).toBeUndefined();
  });

  it('drops orphan accounts when legacy save removes a site', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    rawConfig.accounts = [
      {
        id: 'account-1',
        site_id: 'site-1',
        account_name: '默认账户',
        user_id: 'user-1',
        access_token: 'token-1',
        auth_source: 'manual',
        status: 'active',
        created_at: 1,
        updated_at: 1,
      },
    ] as any;
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager();
    await manager.loadConfig();
    await manager.saveLegacyConfig({
      sites: [],
      settings: rawConfig.settings as any,
      siteGroups: rawConfig.siteGroups as any,
    });

    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.sites).toHaveLength(0);
    expect(persisted.accounts).toHaveLength(0);
  });

  it('keeps legacy sites without site_type unresolved when migration detection only falls back', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    delete rawConfig.sites[0].site_type;
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager({
      detectSiteTypeResult: { siteType: 'newapi', detectionMethod: 'fallback' },
    });
    const loadedConfig = await manager.loadConfig();

    expect(loadedConfig.sites[0].site_type).toBeUndefined();

    await manager.saveConfig(loadedConfig as any);
    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.sites[0].site_type).toBeUndefined();
  });

  it('does not auto-detect missing site_type on normal load when config is already current version', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    rawConfig.version = '3.0.6';
    delete rawConfig.sites[0].site_type;
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager({
      detectSiteTypeResult: { siteType: 'sub2api', detectionMethod: 'html-marker' },
    });
    const loadedConfig = await manager.loadConfig();

    expect(loadedConfig.sites[0].site_type).toBeUndefined();

    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.sites[0].site_type).toBeUndefined();
  });

  it('reuses existing account when adding the same site_id + user_id again', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const first = await manager.addAccount({
      site_id: 'site-1',
      account_name: '默认账户',
      user_id: '6110',
      access_token: 'token-old',
      auth_source: 'manual',
      status: 'active',
    } as any);

    const second = await manager.addAccount({
      site_id: 'site-1',
      account_name: '焕昭君',
      user_id: '6110',
      access_token: 'token-new',
      auth_source: 'manual',
      status: 'active',
    } as any);

    expect(second.id).toBe(first.id);

    // 验证磁盘上的配置：token 应该是加密的
    const persisted = JSON.parse(await fs.readFile(path.join(userDataDir, 'config.json'), 'utf-8'));
    expect(persisted.accounts).toHaveLength(1);
    expect(persisted.accounts[0].account_name).toBe('焕昭君');
    expect(persisted.accounts[0].access_token).toMatch(/^encrypted:v1:/); // 磁盘上是加密的

    // 验证内存中的配置：token 应该是明文的（通过返回的账户对象）
    expect(second.access_token).toBe('token-new'); // addAccount 返回的对象应该包含明文
  });

  it('allows a maintainable account container without credentials', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    const config = await manager.loadConfig();
    config.accounts = [];

    const account = await manager.addAccount({
      site_id: 'site-1',
      account_name: '默认账户',
      user_id: '',
      access_token: '',
      auth_source: 'manual',
    });

    expect(account).toMatchObject({
      site_id: 'site-1',
      account_name: '默认账户',
      user_id: '',
      access_token: '',
      routeTargetProtocol: 'native',
      routeTargetProtocolNeedsConfirmation: false,
      supportedProtocols: CLI_UPSTREAM_PROTOCOLS,
    });
    expect(manager.getAccountsBySiteId('site-1')).toHaveLength(1);
  });

  it('reuses the empty account container when credentials are added later', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    await fs.writeFile(configPath, JSON.stringify(createSampleConfig(), null, 2), 'utf-8');

    const manager = await loadManager();
    const loadedConfig = await manager.loadConfig();
    const placeholder = loadedConfig.accounts[0];

    const account = await manager.addAccount({
      site_id: 'site-1',
      account_name: '登录账户',
      user_id: 'user-1',
      access_token: 'token-1',
      auth_source: 'manual',
    });

    expect(account.id).toBe(placeholder.id);
    expect(manager.getAccountsBySiteId('site-1')).toHaveLength(1);
  });

  it('removes the site config when deleting the last account of a site', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const account = await manager.addAccount({
      site_id: 'site-1',
      account_name: '默认账户',
      user_id: '6110',
      access_token: 'token-only',
      auth_source: 'manual',
      status: 'active',
    } as any);

    const deleted = await manager.deleteAccount(account.id);
    expect(deleted).toBe(true);

    const persisted = JSON.parse(await fs.readFile(path.join(userDataDir, 'config.json'), 'utf-8'));
    expect(persisted.sites).toHaveLength(0);
    expect(persisted.accounts).toHaveLength(0);
  });

  it('keeps the site config when deleting one account but other accounts remain', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const first = await manager.addAccount({
      site_id: 'site-1',
      account_name: '账户1',
      user_id: '6110',
      access_token: 'token-1',
      auth_source: 'manual',
      status: 'active',
    } as any);

    const second = await manager.addAccount({
      site_id: 'site-1',
      account_name: '账户2',
      user_id: '6220',
      access_token: 'token-2',
      auth_source: 'manual',
      status: 'active',
    } as any);

    const deleted = await manager.deleteAccount(first.id);
    expect(deleted).toBe(true);

    const persisted = JSON.parse(await fs.readFile(path.join(userDataDir, 'config.json'), 'utf-8'));
    expect(persisted.sites).toHaveLength(1);
    expect(persisted.accounts).toHaveLength(1);
    expect(persisted.accounts[0].id).toBe(second.id);
  });

  it('normalizes legacy cli model selections to canonical names when routing config is loaded', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    rawConfig.routing = {
      server: {
        enabled: false,
        host: '127.0.0.1',
        port: 3210,
        unifiedApiKey: 'sk-route-test',
        requestTimeoutMs: 60000,
        retryCount: 1,
        healthCheckIntervalMinutes: 60,
      },
      rules: [],
      cliModelSelections: {
        claudeCode: 'claude-sonnet-4.6-20260201',
        codex: 'o3-latest',
      },
      stats: {},
      health: {},
      modelRegistry: {
        version: 1,
        sources: [],
        overrides: [],
        entries: {
          'claude-sonnet-4-6': {
            canonicalName: 'claude-sonnet-4-6',
            vendor: 'claude',
            aliases: ['claude-sonnet-4.6-20260201'],
            sources: [],
            hasOverride: true,
            createdAt: 1,
            updatedAt: 1,
          },
          o3: {
            canonicalName: 'o3',
            vendor: 'gpt',
            aliases: ['o3-latest'],
            sources: [],
            hasOverride: false,
            createdAt: 1,
            updatedAt: 1,
          },
        },
      },
      cliProbe: {
        config: {
          enabled: false,
          intervalMinutes: 240,
          modelsPerCli: 1,
          requestTimeoutMs: 30000,
          maxConcurrency: 3,
          retentionDays: 3,
          runOnStartup: false,
        },
        latest: {},
        history: {},
      },
      analytics: {
        config: {
          enabled: true,
          retentionDays: 3,
          bucketSizeMinutes: 60,
          recordTokenUsage: true,
          recordStatusCode: true,
          recordLatencyHistogram: true,
          latencyHistogramBuckets: [1000, 3000],
          firstByteHistogramBuckets: [200, 500],
        },
        buckets: {},
      },
    } as any;
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager();
    await manager.loadConfig();

    expect(manager.getRoutingConfig().cliModelSelections).toEqual({
      claudeCode: 'claude-sonnet-4-6',
      codex: 'o3',
      openCode: null,
      grokBuild: null,
    });
  });

  it('does not create a route rule when saving a CLI presentation model selection', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    await manager.updateRouteModelRegistry({
      version: 1,
      sources: [],
      overrides: [],
      displayItems: [],
      vendorPriorities: {},
      entries: {
        'claude-opus-4-6': {
          canonicalName: 'claude-opus-4-6',
          vendor: 'claude',
          aliases: ['claude-opus-4.6'],
          sources: [],
          hasOverride: false,
          createdAt: 1,
          updatedAt: 1,
        },
      },
    });

    const selections = await manager.updateRouteCliModelSelections({
      claudeCode: 'claude-opus-4.6',
    });

    expect(selections.claudeCode).toBe('claude-opus-4-6');
    expect(manager.getRoutingConfig().rules).toEqual([]);
  });

  it('does not duplicate or overwrite an existing matching manual route rule', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    await manager.updateRouteModelRegistry({
      version: 1,
      sources: [],
      overrides: [],
      displayItems: [],
      vendorPriorities: {},
      entries: {
        'claude-opus-4-6': {
          canonicalName: 'claude-opus-4-6',
          vendor: 'claude',
          aliases: ['claude-opus-4.6'],
          sources: [],
          hasOverride: false,
          createdAt: 1,
          updatedAt: 1,
        },
      },
    });
    await manager.upsertRouteRule({
      id: 'manual-opus-rule',
      name: 'Manual Opus Rule',
      enabled: true,
      priority: 100,
      sourceProtocol: 'anthropic-messages',
      patternType: 'exact',
      pattern: 'claude-opus-4-6',
      createdAt: 1,
      updatedAt: 1,
    });

    await manager.updateRouteCliModelSelections({
      claudeCode: 'claude-opus-4.6',
    });

    expect(manager.getRoutingConfig().rules).toEqual([
      expect.objectContaining({
        id: 'manual-opus-rule',
        name: 'Manual Opus Rule',
        priority: 100,
      }),
    ]);
  });

  it('persists automatic collection rules and exclusions even with no current sources', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as unknown as UnifiedConfig);
    await manager.loadConfig();
    await manager.upsertRouteModelDisplayItem({
      id: 'automatic',
      vendor: 'gpt',
      canonicalName: 'my-model',
      sourceKeys: [],
      originalModelOrder: [],
      autoCollect: {
        modelKeys: ['openai/gpt-5.4', 'gpt-5-4'],
        excludedModels: [' mirror/gpt-5.4 ', 'mirror/gpt-5.4'],
      },
      mode: 'manual',
      createdAt: 1,
      updatedAt: 1,
    });
    const persisted = JSON.parse(await fs.readFile(path.join(userDataDir, 'config.json'), 'utf-8'));
    expect(persisted.routing.modelRegistry.displayItems[0].autoCollect).toEqual({
      modelKeys: ['gpt-5-4'],
      excludedModels: ['mirror/gpt-5.4'],
    });
    await manager.loadConfig();
    expect(manager.getRoutingConfig().modelRegistry.displayItems[0]).toMatchObject({
      id: 'automatic',
      sourceKeys: [],
      autoCollect: {
        modelKeys: ['gpt-5-4'],
        excludedModels: ['mirror/gpt-5.4'],
      },
    });
  });

  it('persists display item priority config under routing.modelRegistry.displayItems', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const displayItem = await manager.upsertRouteModelDisplayItem({
      id: 'manual-claude-opus',
      vendor: 'claude' as any,
      canonicalName: 'claude-opus-4-6',
      sourceKeys: ['site-1:acct-default:claude-opus-4.6-20260201'],
      originalModelOrder: ['claude-opus-4.6-20260201'],
      priorityConfig: {
        sitePriorities: {
          'site-1': 2,
        },
        apiKeyPriorities: {
          'site-1:acct-default:key-1': 1,
        },
      },
      runtimeConfig: {
        maxAttemptsPerRoutePath: 2,
        successRateWindowMinutes: 12,
        disableDurationMinutes: 45,
        minSuccessRate: 0.75,
      },
      mode: 'manual',
      createdAt: 1,
      updatedAt: 1,
    });

    expect(displayItem.priorityConfig).toEqual({
      sitePriorities: {
        'site-1': 2,
      },
      apiKeyPriorities: {
        'site-1:acct-default:key-1': 1,
      },
      affinityInvalidatedAt: expect.any(Number),
    });
    expect(displayItem.runtimeConfig).toEqual({
      maxAttemptsPerRoutePath: 2,
      successRateWindowMinutes: 12,
      disableDurationMinutes: 45,
      minSuccessRate: 0.75,
    });

    const persisted = JSON.parse(await fs.readFile(path.join(userDataDir, 'config.json'), 'utf-8'));
    const persistedDisplayItem = persisted.routing.modelRegistry.displayItems.find(
      (item: { canonicalName: string }) => item.canonicalName === 'claude-opus-4-6'
    );

    expect(persistedDisplayItem.priorityConfig).toEqual({
      sitePriorities: {
        'site-1': 2,
      },
      apiKeyPriorities: {
        'site-1:acct-default:key-1': 1,
      },
      affinityInvalidatedAt: displayItem.priorityConfig!.affinityInvalidatedAt,
    });
    expect(persistedDisplayItem.runtimeConfig).toEqual({
      maxAttemptsPerRoutePath: 2,
      successRateWindowMinutes: 12,
      disableDurationMinutes: 45,
      minSuccessRate: 0.75,
    });
  });

  it('advances affinity invalidation only when routing priorities change', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const baseItem = {
      id: 'manual-claude-opus',
      vendor: 'claude' as any,
      canonicalName: 'claude-opus-4-6',
      sourceKeys: ['site-1:acct-default:claude-opus-4.6-20260201'],
      originalModelOrder: ['claude-opus-4.6-20260201'],
      priorityConfig: {
        sitePriorities: { 'site-1': 0 },
        apiKeyPriorities: { 'site-1:acct-default:key-1': 0 },
        disabledSiteIds: ['site-3', 'site-2'],
      },
      mode: 'manual' as const,
      createdAt: 1,
      updatedAt: 1,
    };
    const created = await manager.upsertRouteModelDisplayItem(baseItem);
    const initialBoundary = created.priorityConfig!.affinityInvalidatedAt!;

    const runtimeOnly = await manager.upsertRouteModelDisplayItem({
      ...created,
      priorityConfig: {
        ...created.priorityConfig!,
        disabledSiteIds: ['site-2', 'site-3'],
      },
      runtimeConfig: {
        maxAttemptsPerRoutePath: 2,
        successRateWindowMinutes: 10,
        disableDurationMinutes: 30,
        minSuccessRate: 0.8,
      },
    });
    expect(runtimeOnly.priorityConfig!.affinityInvalidatedAt).toBe(initialBoundary);

    const reprioritized = await manager.upsertRouteModelDisplayItem({
      ...runtimeOnly,
      priorityConfig: {
        ...runtimeOnly.priorityConfig!,
        sitePriorities: { 'site-1': 1 },
      },
    });
    expect(reprioritized.priorityConfig!.affinityInvalidatedAt).toBeGreaterThan(initialBoundary);
  });

  it('advances the persisted affinity invalidation boundary for a concrete reset', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    const displayItem = await manager.upsertRouteModelDisplayItem({
      id: 'manual-gpt-5',
      vendor: 'gpt' as any,
      canonicalName: 'gpt-5',
      sourceKeys: ['site-1:acct-default:gpt-5'],
      priorityConfig: { sitePriorities: {}, apiKeyPriorities: {} },
      mode: 'manual',
      createdAt: 1,
      updatedAt: 1,
    });
    const initialBoundary = displayItem.priorityConfig!.affinityInvalidatedAt!;

    await manager.resetRoutePathStates({
      canonicalModel: 'gpt-5',
      siteId: 'site-1',
      accountId: 'acct-default',
      apiKeyId: 'key-1',
      targetProtocol: 'native',
    });

    const resetItem = manager
      .getRoutingConfig()
      .modelRegistry.displayItems.find(item => item.id === displayItem.id)!;
    expect(resetItem.priorityConfig!.affinityInvalidatedAt).toBeGreaterThan(initialBoundary);

    const persisted = JSON.parse(await fs.readFile(path.join(userDataDir, 'config.json'), 'utf-8'));
    const persistedItem = persisted.routing.modelRegistry.displayItems.find(
      (item: { id: string }) => item.id === displayItem.id
    );
    expect(persistedItem.priorityConfig.affinityInvalidatedAt).toBe(
      resetItem.priorityConfig!.affinityInvalidatedAt
    );
  });

  it('rejects duplicate canonical names across different display items', async () => {
    const manager = await loadManager();
    await manager.saveConfig(createSampleConfig() as any);
    await manager.loadConfig();

    await manager.upsertRouteModelDisplayItem({
      id: 'manual-claude-opus',
      vendor: 'claude' as any,
      canonicalName: 'claude-opus-4-6',
      sourceKeys: ['site-1:acct-default:claude-opus-4.6-20260201'],
      originalModelOrder: ['claude-opus-4.6-20260201'],
      priorityConfig: {
        sitePriorities: {},
        apiKeyPriorities: {},
      },
      mode: 'manual',
      createdAt: 1,
      updatedAt: 1,
    });

    await expect(
      manager.upsertRouteModelDisplayItem({
        id: 'manual-claude-opus-2',
        vendor: 'claude' as any,
        canonicalName: 'claude-opus-4-6',
        sourceKeys: ['site-1:acct-default:claude-sonnet-4.6-20260201'],
        originalModelOrder: ['claude-sonnet-4.6-20260201'],
        priorityConfig: {
          sitePriorities: {},
          apiKeyPriorities: {},
        },
        mode: 'manual',
        createdAt: 2,
        updatedAt: 2,
      })
    ).rejects.toThrow('Model display item already exists for claude-opus-4-6');
  });

  it('removes the legacy route example, generated rule, and stale selection during load', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createLegacyRouteExampleConfig();
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager();
    await manager.loadConfig();

    const routing = manager.getRoutingConfig();
    expect(routing.modelRegistry.displayItems.map(item => item.canonicalName)).toEqual(['gpt-5.4']);
    expect(routing.rules).toEqual([]);
    expect(routing.cliModelSelections.claudeCode).toBeNull();

    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.routing.modelRegistry.displayItems).toHaveLength(1);
    expect(persisted.routing.rules).toEqual([]);
    expect(persisted.routing.cliModelSelections.claudeCode).toBeNull();
  });

  it('removes the obsolete OpenCode route protocol field during load', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = {
      ...createSampleConfig(),
      version: '3.0.6',
      routing: {
        ...structuredClone(DEFAULT_ROUTING_CONFIG),
        openCodeRouteProtocol: 'anthropic-messages',
      },
    };
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager();
    await manager.loadConfig();

    expect(manager.getRoutingConfig()).not.toHaveProperty('openCodeRouteProtocol');
    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.routing).not.toHaveProperty('openCodeRouteProtocol');
  });

  it('preserves same-name manual redirects and user-authored rules while cleaning the example', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify(createLegacyRouteExampleConfig(true), null, 2),
      'utf-8'
    );

    const manager = await loadManager();
    await manager.loadConfig();

    const routing = manager.getRoutingConfig();
    expect(routing.modelRegistry.displayItems).toEqual([
      expect.objectContaining({
        id: 'manual:claude-opus-4-6',
        canonicalName: 'claude-opus-4-6',
        mode: 'manual',
      }),
      expect.objectContaining({ id: 'manual:gpt-5.4' }),
    ]);
    expect(routing.rules).toEqual([
      expect.objectContaining({ id: 'manual-opus-rule', pattern: 'claude-opus-4-6' }),
    ]);
    expect(routing.cliModelSelections.claudeCode).toBe('claude-opus-4-6');
  });

  it('removes legacy cli_compatibility without creating endpoint test results', async () => {
    const configPath = path.join(userDataDir, 'config.json');
    const rawConfig = createSampleConfig();
    rawConfig.version = '3.0.6';
    rawConfig.accounts = [
      {
        id: 'acct-default',
        site_id: 'site-1',
        account_name: '默认账户',
        user_id: 'user-1',
        access_token: 'token-1',
        auth_source: 'manual',
        status: 'active',
        cached_data: {
          cli_compatibility: {
            codex: true,
            codexDetail: { responses: true },
            testedAt: 1234567890,
          },
        },
        created_at: 1,
        updated_at: 1,
      },
    ] as any;
    await fs.writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf-8');

    const manager = await loadManager();
    await manager.loadConfig();

    expect(manager.getRoutingConfig().endpointTests).toEqual({});

    const persisted = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(persisted.accounts[0].cached_data?.cli_compatibility).toBeUndefined();
  });
});
// @vitest-environment node
