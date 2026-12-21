import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Children, isValidElement, StrictMode, type ReactElement, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_COLUMN_WIDTHS } from '../shared/constants';
import { historyScopeKey } from '../shared/types/route-proxy';
import { SiteListHeader } from '../renderer/components/SiteListHeader';
import { SiteCard, SiteCardActions, SiteCardDetails } from '../renderer/components/SiteCard';
import { SiteCardHeader } from '../renderer/components/SiteCard/SiteCardHeader';
import { AccessPointDetailPanel } from '../renderer/components/dialogs/AccessPointDetailPanel';
import { HistoryBucketBars } from '../renderer/components/Route/Usability/HistoryBucketBars';
import { SitesPage } from '../renderer/pages/SitesPage';
import { useConfigStore } from '../renderer/store/configStore';
import { useCustomCliConfigStore } from '../renderer/store/customCliConfigStore';
import { useUIStore } from '../renderer/store/uiStore';
import { useToastStore } from '../renderer/store/toastStore';
import { useRouteStore } from '../renderer/store/routeStore';
import type { DetectionResult, SiteConfig } from '../renderer/App';
import type { CustomCliConfig } from '../shared/types/custom-cli-config';
import * as dailyStats from '../renderer/utils/siteDailyStats';

const baseSite: SiteConfig = {
  id: 'site-1',
  name: 'Claude Hub',
  url: 'https://example.com',
  site_type: 'newapi',
  enabled: true,
  group: 'default',
  apiKey: 'sk-test',
  auth_type: 'bearer',
  notes: '',
  extra_links: 'https://fuel.example.com',
  force_enable_checkin: true,
};

const primaryAccount = {
  id: 'account-1',
  site_id: 'site-1',
  account_name: 'Primary',
  user_id: '1',
  access_token: '',
  auth_source: 'manual' as const,
  created_at: 1,
  updated_at: 1,
};

function buildSiteCardProps(overrides: Record<string, unknown> = {}) {
  return {
    site: baseSite,
    index: 0,
    siteResult: { status: '成功', todayRequests: 2, todayTotalTokens: 3000, models: [] } as any,
    siteAccount: undefined,
    columnWidths: [...DEFAULT_COLUMN_WIDTHS],
    accountId: 'account-1',
    accountName: 'Primary Account',
    cardKey: 'site-1::account-1',
    modelPricing: null,
    isDetecting: false,
    checkingIn: null,
    dragOverIndex: null,
    refreshMessage: null,
    cliConfig: {
      claudeCode: {
        apiKeyId: 1,
        model: 'claude-3-5-sonnet',
        enabled: true,
        editedFiles: null,
        applyMode: 'merge',
      },
      codex: {
        apiKeyId: null,
        model: null,
        enabled: true,
        editedFiles: null,
        applyMode: 'merge',
      },
    },
    onDetect: vi.fn(),
    onCheckIn: vi.fn(),
    onOpenSite: vi.fn(),
    onOpenExtraLink: vi.fn(),
    onOpenCliConfig: vi.fn(),
    onApply: vi.fn(),
    onDragStart: vi.fn(),
    onDragEnd: vi.fn(),
    onDragOver: vi.fn(),
    onDragLeave: vi.fn(),
    onDrop: vi.fn(),
    ...overrides,
  };
}

function renderSiteCardDetails(overrides: Record<string, unknown> = {}) {
  return render(
    <SiteCardDetails
      site={baseSite}
      cardKey="site-1::account-1"
      siteResult={{ status: '成功', models: [] } as any}
      apiKeys={[]}
      userGroups={{}}
      modelPricing={null}
      selectedGroup={null}
      modelSearch=""
      globalModelSearch=""
      showTokens={{}}
      selectedModels={new Set<string>()}
      deletingTokenKey={null}
      refreshingTokenKey={null}
      onToggleGroupFilter={vi.fn()}
      onModelSearchChange={vi.fn()}
      onToggleTokenVisibility={vi.fn()}
      onToggleModelSelection={vi.fn()}
      onCopySelectedModels={vi.fn()}
      onClearSelectedModels={vi.fn()}
      onCopyToClipboard={vi.fn()}
      onOpenCreateTokenDialog={vi.fn()}
      onRefreshToken={vi.fn()}
      onDeleteToken={vi.fn()}
      {...overrides}
    />
  );
}

function getReactNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }

  if (Array.isArray(node)) {
    return node.map(getReactNodeText).join('');
  }

  if (isValidElement<{ children?: ReactNode }>(node)) {
    return getReactNodeText(node.props.children);
  }

  return '';
}

function findClickableAction(
  node: ReactNode,
  label: string
): ReactElement<{ children?: ReactNode; onClick: () => void }> | null {
  if (
    !isValidElement<{
      children?: ReactNode;
      onClick?: () => void;
      'aria-label'?: string;
      title?: string;
    }>(node)
  ) {
    return null;
  }

  const actionLabel =
    node.props['aria-label'] || node.props.title || getReactNodeText(node.props.children);
  if (typeof node.props.onClick === 'function' && actionLabel === label) {
    return node as ReactElement<{ children?: ReactNode; onClick: () => void }>;
  }

  for (const child of Children.toArray(node.props.children)) {
    const match = findClickableAction(child, label);
    if (match) {
      return match;
    }
  }

  return null;
}

const customCliConfig: CustomCliConfig = {
  id: 'cfg-1',
  name: 'Direct API',
  baseUrl: 'https://direct.example.com',
  apiKey: 'sk-direct',
  models: ['direct-model'],
  manualModels: [],
  notes: 'direct notes',
  cliSettings: {
    claudeCode: {
      enabled: true,
      model: 'direct-model',
    },
    codex: {
      enabled: false,
      model: null,
    },
  },
  createdAt: new Date('2026-06-17T00:00:00Z').getTime(),
  updatedAt: new Date('2026-06-17T00:00:00Z').getTime(),
};

describe('sites page redesign', () => {
  it('uses actual midday time for card rates and refreshes at the next local day', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(dailyStats, 'getSiteDailyStats');
    const noon = new Date(2026, 10, 12, 12, 0, 0);
    vi.setSystemTime(noon);
    const view = render(
      <SiteCard
        {...buildSiteCardProps({
          siteResult: {
            name: baseSite.name,
            status: '成功',
            models: [],
            todayRequests: 720,
            todayTotalTokens: 1440,
            lastRefresh: noon.getTime(),
          },
        })}
      />
    );
    try {
      expect(spy.mock.calls.at(-1)?.[1]?.getTime()).toBe(noon.getTime());
      expect(spy.mock.results.at(-1)?.value.rpm).toBe(1);
      expect(spy.mock.results.at(-1)?.value.tpm).toBe(2);
      vi.setSystemTime(new Date(2026, 10, 13, 0, 0, 0));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60000);
      });
      expect(spy.mock.results.at(-1)?.value.todayRequests).toBe(0);
      expect(spy.mock.results.at(-1)?.value.rpm).toBe(0);
    } finally {
      view.unmount();
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
  beforeEach(() => {
    localStorage.removeItem('panel-active-tab');
    window.electronAPI.saveConfig = vi.fn().mockResolvedValue(undefined);
    window.electronAPI.openUrl = vi.fn().mockResolvedValue(undefined);
    window.electronAPI.browserProfile.openSite = vi.fn().mockResolvedValue({ success: true });
    useConfigStore.setState({
      config: null,
      loading: false,
      saving: false,
    });
    useCustomCliConfigStore.setState({
      configs: [],
      activeConfigId: null,
      loading: false,
      saving: false,
      fetchingModels: {},
    });
    useUIStore.setState({
      activeSiteGroupFilter: 'default',
      columnWidths: [...DEFAULT_COLUMN_WIDTHS],
      sortField: null,
      sortOrder: 'desc',
      globalModelSearch: '',
      modelSearch: {},
      selectedGroup: {},
      draggedIndex: null,
      dragOverIndex: null,
      dragOverGroupId: null,
      historyCliType: 'claudeCode',
      historyTargetEndpoint: null,
    });
    useToastStore.setState({
      toasts: [],
      eventHistory: [],
    });
    (window.electronAPI as any).route.getHistoryBuckets = vi.fn(() => new Promise(() => {}));
    window.electronAPI.route!.getHistorySnapshot = vi.fn().mockResolvedValue({
      success: true,
      data: { endpoints: [], tracksByScope: {} },
    });
    (window.electronAPI as any).accounts.list = vi
      .fn()
      .mockResolvedValue({ success: true, data: [] });
    (window.electronAPI as any).customCliConfig.load = vi.fn().mockResolvedValue({
      configs: [],
      activeConfigId: null,
    });
    (window.electronAPI as any).route.getConfig = vi
      .fn()
      .mockResolvedValue({ success: true, data: null });
    (window.electronAPI as any).loadConfig = vi.fn().mockResolvedValue({
      sites: [],
      accounts: [],
    });
    (window.electronAPI as any).endpointTest = {
      getState: vi.fn().mockResolvedValue({
        success: true,
        data: {
          target: { kind: 'direct', configId: 'cfg-1' },
          targetKey: 'direct:cfg-1',
          apiKeys: [],
          models: [],
          protocols: {
            'anthropic-messages': { apiKeyId: null, model: null },
            'openai-responses': { apiKeyId: null, model: null },
            'openai-chat-completions': { apiKeyId: null, model: null },
          },
        },
      }),
      saveSelection: vi.fn().mockResolvedValue({ success: true }),
      run: vi.fn().mockResolvedValue({ success: true }),
    };
    useRouteStore.setState({
      config: null,
      loading: false,
    });
  });

  it('restores the PRD page-header detection settings and detect-all actions', () => {
    const source = readSitesSource();

    expect(source).not.toContain('<div className="w-[48px]" aria-hidden="true" />');
    expect(source).toContain('handleOpenDetectionSettings');
    expect(source).toContain('SiteSettingsDialog');
    expect(source).not.toContain('fetchRouteConfig');
    expect(source).toContain('setShowSiteSettings(true)');
    expect(source).not.toContain('runRouteProbeNow');
    expect(source).not.toContain("setActiveSettingsSection('detection')");
    expect(source).not.toContain('handleDetectAllSites');
    expect(source).toContain('aria-label="设置"');
    expect(source).not.toContain('aria-label="立即探测"');
    expect(source).toContain('siteRefreshSettings={config.settings}');
    expect(source).not.toContain('立即探测');
    expect(source).not.toContain('<SlidersHorizontal className="w-4 h-4"');
    expect(source).not.toContain('<Play className="w-4 h-4"');
  });

  it('uses the saved sort revision when saving refresh settings without reloading', async () => {
    const storageVersion = { scope: 'app-config' as const, generation: 'test', revision: 1 };
    const saveConfig = vi.fn(async config => ({
      ...config,
      storageVersion: { ...storageVersion, revision: config.storageVersion.revision + 1 },
    }));
    window.electronAPI.saveConfig = saveConfig;

    useConfigStore.setState({
      config: {
        storageVersion,
        sites: [],
        settings: {
          timeout: 30,
          concurrent: false,
          show_disabled: true,
        },
        siteGroups: [{ id: 'default', name: '默认分组' }],
      },
    });

    let headerActions: ReactNode | null = null;
    const setPageHeaderActions = vi.fn((actions: ReactNode | null) => {
      headerActions = actions;
    });

    render(<SitesPage setPageHeaderActions={setPageHeaderActions} />);
    await waitFor(() => expect(setPageHeaderActions).toHaveBeenCalled());
    act(() => useUIStore.getState().toggleSort('balance'));
    await waitFor(
      () => expect(useConfigStore.getState().config?.storageVersion?.revision).toBe(2),
      { timeout: 3000 }
    );
    expect(saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        storageVersion,
        settings: expect.objectContaining({ sort: { field: 'balance', order: 'desc' } }),
      })
    );

    const settingsAction = findClickableAction(headerActions, '设置');
    expect(settingsAction).not.toBeNull();

    await act(async () => {
      await settingsAction?.props.onClick();
    });

    expect(await screen.findByRole('dialog', { name: '站点刷新设置' })).toBeInTheDocument();
    expect(screen.queryByText('CLI 探测')).not.toBeInTheDocument();
    expect(screen.getByLabelText('请求超时（秒）')).toHaveValue(30);
    fireEvent.change(screen.getByLabelText('请求超时（秒）'), {
      target: { value: '45' },
    });

    await act(async () => {
      fireEvent.click(screen.getByText('保存设置'));
    });

    expect(saveConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        storageVersion: { ...storageVersion, revision: 2 },
        settings: expect.objectContaining({ timeout: 45, show_disabled: true }),
      })
    );
    expect(useConfigStore.getState().config?.storageVersion?.revision).toBe(3);
  });

  it('keeps the site settings dialog open when saving site refresh settings fails', async () => {
    const saveConfig = vi.fn().mockRejectedValue(new Error('disk unavailable'));
    window.electronAPI.saveConfig = saveConfig;
    useConfigStore.setState({
      config: {
        sites: [],
        settings: {
          timeout: 30,
          concurrent: false,
          show_disabled: true,
        },
        siteGroups: [{ id: 'default', name: '默认分组' }],
      },
    });

    let headerActions: ReactNode | null = null;
    const setPageHeaderActions = vi.fn((actions: ReactNode | null) => {
      headerActions = actions;
    });

    render(<SitesPage setPageHeaderActions={setPageHeaderActions} />);
    await waitFor(() => expect(setPageHeaderActions).toHaveBeenCalled());

    const settingsAction = findClickableAction(headerActions, '设置');
    await act(async () => {
      await settingsAction?.props.onClick();
    });

    fireEvent.change(screen.getByLabelText('请求超时（秒）'), {
      target: { value: '45' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));

    await waitFor(() => expect(saveConfig).toHaveBeenCalledOnce());
    expect(screen.getByRole('dialog', { name: '站点刷新设置' })).toBeInTheDocument();
  });

  it('defaults the group filter to 默认分组 and does not render an 全部 tab', () => {
    const source = readSitesSource();

    expect(source).toContain(
      'const effectiveActiveSiteGroupFilter = activeSiteGroupFilter ?? defaultGroupId;'
    );
    expect(source).not.toContain('<span className="font-semibold">全部</span>');
  });

  it('keeps direct custom CLI configs wired into the merged Sites page', () => {
    const source = readSitesSource();

    expect(source).toContain('useCustomCliConfigStore');
    expect(source).toContain("type: 'custom-cli'");
    expect(source).toContain('buildCustomCliVirtualSite');
    expect(
      readFileSync(join(process.cwd(), 'src/renderer/pages/sites/site-projections.ts'), 'utf8')
    ).toContain('buildCustomCliRouteSiteId');
    expect(source).not.toContain(['CustomCliConfig', 'EditorDialog'].join(''));
    expect(source).toContain('handleAddDirectConfig');
    expect(source).not.toContain('直连配置功能即将推出');
    expect(source).not.toContain('const customConfigs = 0');
  });

  it('keeps page-level batch refresh and check-in on the legacy behavior paths', () => {
    const source = readSitesSource();

    expect(source).toContain('const { handleCheckIn, handleCheckInAll } = useCheckIn');
    expect(source).toContain('if (config.sites.length > 0)');
    expect(source).toContain('await detectAllSites(config, accountsBySite)');
    // 一键签到通过 ref 调用最新 handleCheckInAll，避免闭包捕获过期引用
    expect(source).toContain('await handleCheckInAllRef.current()');
    expect(source).toContain('refreshAllDirectConfigModels');
    expect(source).toContain(
      'disabled={!config || config.sites.length === 0 || Boolean(checkingIn)}'
    );
    expect(source).not.toContain('checkinableSitesCount');
    expect(source).not.toContain('sites.refreshAll()');
    expect(source).not.toContain('sites.checkinAll()');
  });

  it('creates new managed sites through site-plus-account persistence instead of site-level legacy credentials', () => {
    const source = readSitesSource();

    expect(source).toContain('const createSiteWithDefaultAccount = useCallback(');
    expect(source).toContain('window.electronAPI.sites?.add(buildSitePayloadForCreate(site))');
    expect(source).toContain('window.electronAPI.accounts?.add({');
    expect(source).toContain("user_id: auth.userId?.trim() || ''");
    expect(source).toContain("access_token: auth.systemToken?.trim() || ''");
    expect(source).toContain('auth_source: auth.authSource');
    expect(source).toContain(
      'const hasCredentials = Boolean(auth.systemToken?.trim() && auth.userId?.trim())'
    );
    expect(source).toContain('if (!hasCredentials) return;');
    expect(source).not.toContain('const accountResult = hasCredentials');
    expect(source).toContain("setSiteEditorInitialMode('auto')");
    expect(source).toContain("setSiteEditorInitialMode('manual')");
    expect(source).toContain('initialMode={siteEditorInitialMode}');
    expect(source).toContain('browserProfile?.listAccountOptions(siteId, accountId)');
    expect(source).toContain('browserProfile?.bindAccount(');
    expect(source).toContain(
      'await detectSingle(refreshedSite, false, undefined, accountResult.data.id)'
    );
    expect(source).toContain('await createSiteWithDefaultAccount(site, auth);');
    expect(source).not.toContain('await storeAddSite(site);');
    expect(source).not.toContain('system_token: autoInfo.systemToken');
    expect(source).not.toContain('user_id: autoInfo.userId');
  });

  it('opens operation records from the Sites page header and excludes toast-only notifications', async () => {
    useConfigStore.setState({
      config: {
        sites: [],
        settings: {
          timeout: 30,
          concurrent: false,
          show_disabled: true,
        },
        siteGroups: [{ id: 'default', name: '默认分组' }],
      },
    });
    useToastStore.setState({
      eventHistory: [
        {
          id: 'event-action-1',
          kind: 'action',
          level: 'success',
          source: 'sites',
          message: '已删除站点：Claude Hub',
          createdAt: 100,
        },
        {
          id: 'event-toast-1',
          kind: 'toast',
          level: 'info',
          source: 'notification',
          message: '普通通知不应显示',
          createdAt: 200,
        },
      ],
    });

    let headerActions: ReactNode | null = null;
    const setPageHeaderActions = vi.fn((actions: ReactNode | null) => {
      headerActions = actions;
    });

    render(<SitesPage setPageHeaderActions={setPageHeaderActions} />);

    await waitFor(() => expect(setPageHeaderActions).toHaveBeenCalled());
    const operationAction = findClickableAction(headerActions, '操作记录');
    expect(operationAction).not.toBeNull();

    act(() => {
      operationAction?.props.onClick();
    });

    expect(await screen.findByRole('dialog', { name: '操作记录' })).toBeInTheDocument();
    expect(screen.getByText('已删除站点：Claude Hub')).toBeInTheDocument();
    expect(screen.getByText('sites')).toBeInTheDocument();
    expect(screen.queryByText('普通通知不应显示')).not.toBeInTheDocument();
  });

  it('renders direct custom CLI rows without managed-site action buttons', () => {
    render(
      <SiteCard
        {...buildSiteCardProps({
          site: {
            ...baseSite,
            id: 'custom-cli-site-cfg-1',
            name: 'Direct API',
            url: 'https://direct.example.com',
            extra_links: undefined,
            force_enable_checkin: false,
          },
          siteResult: {
            status: '成功',
            models: ['direct-model'],
            has_checkin: false,
          },
          accountId: 'custom-cli-account-cfg-1',
          accountName: '直连配置',
          cardKey: 'custom-cli::cfg-1',
          accessPointType: 'custom-cli',
          modelPricing: null,
        })}
      />
    );

    expect(screen.getByText('Direct API')).toBeInTheDocument();
    expect(screen.getByText('直连配置')).toBeInTheDocument();
    expect(screen.queryByText('身份、凭证和备注在此统一编辑')).not.toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
    expect(screen.queryByLabelText('刷新检测')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('点击签到')).not.toBeInTheDocument();
  });

  it('keeps direct custom CLI rows visible when there are no managed sites', async () => {
    (window.electronAPI as any).customCliConfig.load = vi.fn().mockResolvedValue({
      configs: [customCliConfig],
      activeConfigId: null,
    });
    useConfigStore.setState({
      config: {
        sites: [],
        settings: {
          timeout: 30,
          concurrent: false,
          show_disabled: true,
        },
        siteGroups: [{ id: 'default', name: '默认分组' }],
      },
    });
    useCustomCliConfigStore.setState({ configs: [customCliConfig] });

    render(<SitesPage />);

    expect(await screen.findByText('Direct API')).toBeInTheDocument();
    expect(screen.getByText('默认分组')).toBeInTheDocument();
    expect(screen.getByText('1 个')).toBeInTheDocument();
    expect(screen.queryByText('还没有添加任何接入点')).not.toBeInTheDocument();
    await waitFor(() =>
      expect((window.electronAPI as any).customCliConfig.load).toHaveBeenCalled()
    );
  });

  it('groups accounts from the current snapshot and removes only deleted rows without list IPC', async () => {
    const secondary = { ...primaryAccount, id: 'account-2', account_name: 'Secondary' };
    const config = {
      sites: [baseSite, { ...baseSite, id: 'site-2', name: 'Other Hub' }],
      accounts: [primaryAccount, secondary],
      settings: { timeout: 30, concurrent: false, show_disabled: true },
      siteGroups: [{ id: 'default', name: '默认分组' }],
    };
    useConfigStore.setState({ config });
    await act(async () => {
      render(<SitesPage />);
    });
    expect(screen.getAllByTestId('site-card-row')).toHaveLength(3);
    expect(screen.getByText('Primary')).toBeInTheDocument();
    expect(screen.getByText('Secondary')).toBeInTheDocument();
    act(() => useConfigStore.getState().setConfig({ ...config, accounts: [secondary] }));
    expect(screen.getAllByTestId('site-card-row')).toHaveLength(2);
    expect(screen.queryByText('Primary')).not.toBeInTheDocument();
    expect(screen.getByText('Secondary')).toBeInTheDocument();
    expect(window.electronAPI.accounts.list).not.toHaveBeenCalled();
  });

  it.each(['managed', 'custom-cli'] as const)(
    'opens %s names in the system browser without opening the detail panel',
    async type => {
      const site = { ...baseSite, url: 'https://example.com/portal/' };
      const directConfig = { ...customCliConfig, baseUrl: 'https://direct.example.com/v1/' };
      const directConfigs = type === 'custom-cli' ? [directConfig] : [];
      window.electronAPI.customCliConfig.load = vi.fn().mockResolvedValue({
        configs: directConfigs,
        activeConfigId: null,
      });
      useConfigStore.setState({
        config: {
          sites: type === 'managed' ? [site] : [],
          accounts: type === 'managed' ? [primaryAccount] : [],
          settings: { timeout: 30, concurrent: false, show_disabled: true },
          siteGroups: [{ id: 'default', name: '默认分组' }],
        },
      });
      useCustomCliConfigStore.setState({ configs: directConfigs });

      render(<SitesPage />);
      if (type === 'managed') {
        await screen.findByText('Primary');
      }
      fireEvent.click(
        await screen.findByRole('button', {
          name: type === 'managed' ? site.name : directConfig.name,
        })
      );

      await waitFor(() => expect(window.electronAPI.openUrl).toHaveBeenCalledTimes(1));
      expect(window.electronAPI.openUrl).toHaveBeenCalledWith(
        type === 'managed' ? site.url : directConfig.baseUrl
      );
      expect(window.electronAPI.browserProfile.openSite).not.toHaveBeenCalled();
      expect(screen.queryByTestId('access-point-save-button')).not.toBeInTheDocument();
      expect(screen.queryByTestId('access-point-direct-save-button')).not.toBeInTheDocument();
    }
  );

  it('saves only the fields edited in an open site detail and displays the canonical site', async () => {
    const config = {
      sites: [baseSite],
      accounts: [primaryAccount],
      settings: { timeout: 30, concurrent: false, show_disabled: true },
      siteGroups: [{ id: 'default', name: '默认分组' }],
      storageVersion: { scope: 'app-config' as const, generation: 'test', revision: 1 },
    };
    const backgroundSite = { ...baseSite, extra_links: 'https://refill.example.com' };
    const saved = {
      ...config,
      sites: [{ ...backgroundSite, name: 'Edited Hub' }],
      storageVersion: { ...config.storageVersion, revision: 3 },
    };
    const saveSiteMetadata = vi.fn().mockResolvedValue(saved);
    window.electronAPI.saveSiteMetadata = saveSiteMetadata;
    useConfigStore.setState({ config });
    render(<SitesPage />);
    await screen.findByText('Primary');
    fireEvent.click(screen.getByTestId('site-card-row'));
    fireEvent.change(await screen.findByRole('textbox', { name: '站点名称' }), {
      target: { value: 'Edited Hub' },
    });
    act(() => {
      useConfigStore.getState().setConfig({
        ...config,
        sites: [backgroundSite],
        storageVersion: { ...config.storageVersion, revision: 2 },
      });
    });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));

    await waitFor(() => expect(useConfigStore.getState().config).toEqual(saved));
    expect(saveSiteMetadata).toHaveBeenCalledWith(config.storageVersion, {
      id: baseSite.id,
      fields: { name: 'Edited Hub' },
      previous: { name: baseSite.name },
    });
    expect(screen.getByRole('textbox', { name: '加油站链接' })).toHaveValue(
      backgroundSite.extra_links
    );
  });

  it('includes manually added models in direct custom CLI row summaries', async () => {
    const configWithManualModels = {
      ...customCliConfig,
      manualModels: ['manual-model-a', 'manual-model-b'],
    };
    (window.electronAPI as any).customCliConfig.load = vi.fn().mockResolvedValue({
      configs: [configWithManualModels],
      activeConfigId: null,
    });
    useConfigStore.setState({
      config: {
        sites: [],
        settings: {
          timeout: 30,
          concurrent: false,
          show_disabled: true,
        },
        siteGroups: [{ id: 'default', name: '默认分组' }],
      },
    });
    useCustomCliConfigStore.setState({ configs: [configWithManualModels] });

    render(<SitesPage />);

    expect(await screen.findByText('Direct API')).toBeInTheDocument();
    const row = screen.getByTestId('site-card-row');
    expect(within(row).getByText('3')).toBeInTheDocument();
  });

  it('does not make direct custom CLI rows draggable into managed site ordering', () => {
    const onDragStart = vi.fn();

    const { container } = render(
      <SiteCard
        {...buildSiteCardProps({
          site: {
            ...baseSite,
            id: 'custom-cli-site-cfg-1',
            name: 'Direct API',
            url: 'https://direct.example.com',
            extra_links: undefined,
            force_enable_checkin: false,
          },
          siteResult: {
            status: '成功',
            models: ['direct-model'],
            has_checkin: false,
          },
          accountId: 'custom-cli-account-cfg-1',
          accountName: '直连配置',
          cardKey: 'custom-cli::cfg-1',
          accessPointType: 'custom-cli',
          draggable: false,
          modelPricing: null,
          onDragStart,
        })}
      />
    );

    const row = screen.getByTestId('site-card-row');
    expect(container.querySelector('[data-perf-monitor="blur"]')).not.toBeInTheDocument();
    expect(row).toHaveAttribute('draggable', 'false');
    expect(row).not.toHaveClass('cursor-move');
    fireEvent.dragStart(row);
    expect(onDragStart).not.toHaveBeenCalled();
  });

  it('counts duplicate direct custom CLI models once in the row summary', () => {
    render(
      <SiteCard
        {...buildSiteCardProps({
          site: {
            ...baseSite,
            id: 'custom-cli-site-cfg-1',
            name: 'Direct API',
            url: 'https://direct.example.com',
            extra_links: undefined,
            force_enable_checkin: false,
          },
          siteResult: {
            status: '成功',
            models: ['direct-model', 'direct-model', 'manual-model'],
            has_checkin: false,
          },
          accountId: 'custom-cli-account-cfg-1',
          accountName: '直连配置',
          cardKey: 'custom-cli::cfg-1',
          accessPointType: 'custom-cli',
          draggable: false,
          modelPricing: null,
        })}
      />
    );

    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.queryByText('3')).not.toBeInTheDocument();
  });

  it(
    'keeps direct config identity, models, and native endpoint tests in the side panel',
    { timeout: 20000 },
    async () => {
      const onDeleteDirectConfig = vi.fn();

      render(
        <AccessPointDetailPanel
          open={true}
          onClose={vi.fn()}
          data={{ type: 'custom-cli', config: customCliConfig }}
          onDeleteDirectConfig={onDeleteDirectConfig}
        />
      );

      expect(screen.getByText('直连配置')).toBeInTheDocument();
      expect(screen.queryByText('身份、凭证和备注在此统一编辑')).not.toBeInTheDocument();
      expect(screen.queryByText('直连配置身份')).not.toBeInTheDocument();
      expect(screen.queryByText('配置 ID')).not.toBeInTheDocument();
      expect(screen.queryByText('创建时间')).not.toBeInTheDocument();
      expect(screen.queryByText('更新时间')).not.toBeInTheDocument();
      expect(screen.getByPlaceholderText('例如: 我的 API')).toBeInTheDocument();
      expect(screen.getByPlaceholderText('https://api.example.com')).toBeInTheDocument();
      expect(screen.queryByPlaceholderText('sk-...')).not.toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: '保存配置' })).toHaveLength(1);
      expect(screen.getByRole('combobox', { name: '路由上游协议' })).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: '上游鉴权方式' })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '删除配置' }));
      expect(onDeleteDirectConfig).toHaveBeenCalledWith(customCliConfig);

      fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));
      expect(screen.getByTestId('direct-tab2-content')).toBeInTheDocument();
      expect(screen.getByText(/^手动模型 \(\d+\)$/)).toBeInTheDocument();

      expect(screen.queryByRole('button', { name: 'CLI 配置' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '测试' }));
      expect(await screen.findByTitle('测试 /v1/messages')).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: '路由上游协议' })).not.toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: '上游鉴权方式' })).not.toBeInTheDocument();
    }
  );

  it('keeps the direct config side panel on tab2 after saving the same config', async () => {
    const initialConfig: CustomCliConfig = {
      ...customCliConfig,
      updatedAt: new Date('2026-06-17T00:00:00Z').getTime(),
    };
    const refreshedConfig: CustomCliConfig = {
      ...initialConfig,
      updatedAt: new Date('2026-06-18T00:00:00Z').getTime(),
      notes: 'saved',
    };
    const updateConfig = vi.fn((id: string, updates: Partial<CustomCliConfig>) => {
      useCustomCliConfigStore.setState(state => ({
        configs: state.configs.map(config =>
          config.id === id
            ? { ...config, ...updates, updatedAt: refreshedConfig.updatedAt }
            : config
        ),
      }));
    });
    const saveConfigs = vi.fn().mockResolvedValue(undefined);
    const onConfigChanged = vi.fn();

    useCustomCliConfigStore.setState({
      configs: [initialConfig],
      activeConfigId: null,
      loading: false,
      saving: false,
      fetchingModels: {},
      updateConfig,
      saveConfigs,
      fetchModels: vi.fn().mockResolvedValue(initialConfig.models),
    });

    const { rerender } = render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{ type: 'custom-cli', config: initialConfig }}
        onConfigChanged={onConfigChanged}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));
    expect(screen.getByTestId('direct-tab2-content')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    });

    await waitFor(() => expect(saveConfigs).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onConfigChanged).toHaveBeenCalledTimes(1));

    await act(async () => {
      useCustomCliConfigStore.setState({ configs: [refreshedConfig] });
      rerender(
        <AccessPointDetailPanel
          open={true}
          onClose={vi.fn()}
          data={{ type: 'custom-cli', config: refreshedConfig }}
          onConfigChanged={onConfigChanged}
        />
      );
    });

    expect(screen.getByTestId('direct-tab2-content')).toBeInTheDocument();
    expect(screen.getByText(/^手动模型 \(\d+\)$/)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('例如: 我的 API')).not.toBeInTheDocument();
  });

  it('uses the shared site resource shell for managed tab2', async () => {
    render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary Account',
            user_id: 'user-1',
            status: 'active',
            auth_source: 'manual',
          },
        }}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));

    const content = screen.getByTestId('managed-tab2-content');
    expect(content).toHaveClass(
      'border-t',
      'bg-[color-mix(in_srgb,var(--surface-2)_92%,transparent)]',
      'px-[var(--spacing-md)]',
      'py-[var(--spacing-sm)]'
    );
    expect(within(content).getByText(/^本地令牌管理 \(0\)$/)).toBeInTheDocument();
    expect(within(content).getByText(/^令牌管理 \(0\/0\)$/)).toBeInTheDocument();
  });

  it('lets manually added local tokens select existing user groups', async () => {
    const addLocalApiKey = vi.fn().mockResolvedValue({ success: true, data: [] });
    (window.electronAPI as any).token = {
      ...(window.electronAPI as any).token,
      listLocalApiKeys: vi.fn().mockResolvedValue({ success: true, data: [] }),
      addLocalApiKey,
    };

    render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary Account',
            user_id: 'user-1',
            status: 'active',
            auth_source: 'manual',
          },
        }}
        userGroups={{
          default: { desc: '默认分组', ratio: 1 },
          vip: { desc: 'VIP 分组', ratio: 2 },
        }}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));
    const content = screen.getByTestId('managed-tab2-content');
    fireEvent.click(within(content).getByRole('button', { name: '手动添加' }));

    const groupSelect = within(content).getByLabelText('本地 API Key 分组') as HTMLSelectElement;
    expect(groupSelect.tagName).toBe('SELECT');
    expect(
      within(groupSelect).getByRole('option', { name: 'default - 默认分组 (1x)' })
    ).toBeInTheDocument();
    expect(
      within(groupSelect).getByRole('option', { name: 'vip - VIP 分组 (2x)' })
    ).toBeInTheDocument();

    fireEvent.change(groupSelect, { target: { value: 'vip' } });
    fireEvent.change(within(content).getByLabelText('本地 API Key 名称'), {
      target: { value: '本地令牌' },
    });
    fireEvent.change(within(content).getByLabelText('本地 API Key'), {
      target: { value: 'sk-local' },
    });

    await act(async () => {
      fireEvent.click(within(content).getByRole('button', { name: '保存' }));
    });

    expect(addLocalApiKey).toHaveBeenCalledWith(
      'account-1',
      expect.objectContaining({ name: '本地令牌', group: 'vip', groupMultiplier: 1 })
    );
  });

  it('copies a hidden local API key using its actual value', async () => {
    const key = {
      id: 'local-1',
      name: 'Manual',
      maskedKey: 'us****ey',
      group: '',
      groupMultiplier: 1,
      models: [],
    };
    const onCopyToClipboard = vi.fn();
    (window.electronAPI as any).token = {
      ...(window.electronAPI as any).token,
      listLocalApiKeys: vi.fn().mockResolvedValue({ success: true, data: [key] }),
      revealLocalApiKey: vi.fn().mockResolvedValue({ success: true, data: 'user-supplied-key' }),
    };
    render(
      <AccessPointDetailPanel
        open
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary',
            user_id: '',
            status: 'active',
            auth_source: 'manual',
          },
        }}
        onCopyToClipboard={onCopyToClipboard}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));
    fireEvent.click(await screen.findByRole('button', { name: '复制本地 API Key' }));
    await waitFor(() =>
      expect(onCopyToClipboard).toHaveBeenCalledWith('user-supplied-key', 'API Key: Manual')
    );
    expect(screen.queryByText('user-supplied-key')).not.toBeInTheDocument();
  });

  it('retains a local API key draft when persistence fails and allows retry', async () => {
    const addLocalApiKey = vi
      .fn()
      .mockResolvedValueOnce({ success: false, error: 'disk full' })
      .mockResolvedValueOnce({ success: true, data: [] });
    const onConfigChanged = vi.fn();
    (window.electronAPI as any).token = {
      ...(window.electronAPI as any).token,
      listLocalApiKeys: vi.fn().mockResolvedValue({ success: true, data: [] }),
      addLocalApiKey,
    };
    render(
      <AccessPointDetailPanel
        open
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary',
            user_id: '',
            status: 'active',
            auth_source: 'manual',
          },
        }}
        onConfigChanged={onConfigChanged}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));
    fireEvent.click(screen.getByRole('button', { name: '手动添加' }));
    fireEvent.change(screen.getByLabelText('本地 API Key'), { target: { value: 'manual-key' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some(item => item.message === 'disk full')).toBe(true)
    );
    expect(screen.getByLabelText('本地 API Key')).toHaveValue('manual-key');
    expect(onConfigChanged).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onConfigChanged).toHaveBeenCalledTimes(1));
    expect(screen.queryByLabelText('本地 API Key')).not.toBeInTheDocument();
  });

  it('reports local key operation failures without removing a key or opening an empty editor', async () => {
    const key = {
      id: 'local-1',
      name: 'Manual',
      maskedKey: 'us****ey',
      group: '',
      groupMultiplier: 1,
      models: ['existing-model'],
    };
    (window.electronAPI as any).token = {
      ...(window.electronAPI as any).token,
      listLocalApiKeys: vi.fn().mockResolvedValue({ success: true, data: [key] }),
      revealLocalApiKey: vi.fn().mockRejectedValue(new Error('read failed')),
      deleteLocalApiKey: vi.fn().mockResolvedValue({ success: false, error: 'delete failed' }),
      refreshLocalApiKeys: vi.fn().mockResolvedValue({
        success: true,
        data: {
          keys: [key],
          results: [{ keyId: key.id, success: false, models: key.models, error: 'HTTP 401' }],
        },
      }),
    };
    render(
      <AccessPointDetailPanel
        open
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary',
            user_id: '',
            status: 'active',
            auth_source: 'manual',
          },
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑本地 API Key' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some(item => item.message === 'read failed')).toBe(
        true
      )
    );
    expect(screen.queryByLabelText('本地 API Key')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '删除本地 API Key' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some(item => item.message === 'delete failed')).toBe(
        true
      )
    );
    expect(screen.getByTestId('managed-local-api-key-row')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '刷新本地 API Key 模型' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some(item => item.message === 'HTTP 401')).toBe(true)
    );
    expect(screen.getByTestId('managed-local-api-key-row')).toHaveTextContent('1 模型');
  });

  it('discards a local key list response after switching accounts', async () => {
    let resolveFirst!: (value: unknown) => void;
    (window.electronAPI as any).token = {
      ...(window.electronAPI as any).token,
      listLocalApiKeys: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveFirst = resolve;
            })
        )
        .mockResolvedValueOnce({ success: true, data: [] }),
    };
    const account = {
      id: 'account-1',
      account_name: 'Primary',
      user_id: '',
      status: 'active',
      auth_source: 'manual' as const,
    };
    const { rerender } = render(
      <AccessPointDetailPanel
        open
        onClose={vi.fn()}
        data={{ type: 'managed', site: baseSite, account }}
      />
    );
    rerender(
      <AccessPointDetailPanel
        open
        onClose={vi.fn()}
        data={{ type: 'managed', site: baseSite, account: { ...account, id: 'account-2' } }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));
    await act(async () => {
      resolveFirst({
        success: true,
        data: [
          {
            id: 'old-key',
            name: 'Old account',
            maskedKey: 'old****',
            group: '',
            groupMultiplier: 1,
            models: [],
          },
        ],
      });
    });
    expect(screen.queryByTestId('managed-local-api-key-row')).not.toBeInTheDocument();
  });

  it('keeps account edits available for retry after the save callback rejects', async () => {
    const onSaveAccount = vi
      .fn()
      .mockRejectedValueOnce(new Error('disk unavailable'))
      .mockResolvedValueOnce(undefined);
    render(
      <AccessPointDetailPanel
        open
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary',
            user_id: 'user-1',
            status: 'active',
            auth_source: 'manual',
          },
        }}
        onSaveAccount={onSaveAccount}
      />
    );
    fireEvent.change(screen.getByDisplayValue('Primary'), { target: { value: 'Edited' } });
    fireEvent.click(screen.getByTestId('access-point-save-button'));
    expect(await screen.findByRole('alert')).toHaveTextContent('disk unavailable');
    expect(screen.getByDisplayValue('Edited')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('access-point-save-button'));
    await waitFor(() => expect(onSaveAccount).toHaveBeenCalledTimes(2));
  });

  it('keeps a free-text group input for local tokens when no user groups exist', () => {
    render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary Account',
            user_id: 'user-1',
            status: 'active',
            auth_source: 'manual',
          },
        }}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));
    const content = screen.getByTestId('managed-tab2-content');
    fireEvent.click(within(content).getByRole('button', { name: '手动添加' }));

    const groupInput = within(content).getByLabelText('本地 API Key 分组');
    expect(groupInput.tagName).toBe('INPUT');
    expect(groupInput).toHaveAttribute('placeholder', '① 默认分组');
  });

  it('uses shared resource-shell chrome across all detail tabs for managed and direct access points', async () => {
    const expectSharedShell = (testId: string) => {
      expect(screen.getByTestId(testId)).toHaveClass(
        'cursor-default',
        'space-y-[var(--spacing-sm)]',
        'border-t',
        'bg-[color-mix(in_srgb,var(--surface-2)_92%,transparent)]',
        'px-[var(--spacing-md)]',
        'py-[var(--spacing-sm)]'
      );
    };

    const managed = render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary Account',
            user_id: 'user-1',
            status: 'active',
            auth_source: 'manual',
          },
        }}
      />
    );

    expectSharedShell('managed-tab1-content');
    fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));
    expectSharedShell('managed-tab2-content');
    fireEvent.click(screen.getByRole('button', { name: '测试' }));
    await screen.findByTitle('测试 /v1/messages');
    expectSharedShell('managed-tab3-content');
    expect(
      within(screen.getByTestId('managed-tab3-content')).getByText('端点测试')
    ).toBeInTheDocument();

    managed.unmount();

    render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{ type: 'custom-cli', config: customCliConfig }}
      />
    );

    expectSharedShell('direct-tab1-content');
    fireEvent.click(screen.getByRole('button', { name: '模型 & 资源' }));
    expectSharedShell('direct-tab2-content');
    fireEvent.click(screen.getByRole('button', { name: '测试' }));
    await screen.findByTitle('测试 /v1/messages');
    expectSharedShell('direct-tab3-content');
    expect(
      within(screen.getByTestId('direct-tab3-content')).getByText('端点测试')
    ).toBeInTheDocument();
  });

  it('merges managed side-panel tab1 into one editable information surface', async () => {
    const onSaveAccount = vi.fn().mockResolvedValue(undefined);
    const onRefreshAccountInfo = vi.fn().mockResolvedValue(undefined);
    const onAddAccount = vi.fn();
    const onDeleteAccount = vi.fn();

    render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary Account',
            user_id: 'user-1',
            access_token: 'sk-managed-access-token',
            status: 'active',
            auth_source: 'main_profile',
            browser_profile_path: 'profiles/chrome-primary',
            auto_refresh: true,
            auto_refresh_interval: 30,
          },
        }}
        allAccounts={[
          {
            id: 'account-2',
            account_name: 'Backup Account',
            user_id: 'user-2',
            status: 'active',
            auth_source: 'isolated_profile',
            browser_profile_path: 'profiles/slot-2',
          },
        ]}
        onSaveAccount={onSaveAccount}
        onRefreshAccountInfo={onRefreshAccountInfo}
        onAddAccount={onAddAccount}
        onDeleteAccount={onDeleteAccount}
      />
    );

    expect(screen.getByText('站点与账户')).toBeInTheDocument();
    expect(
      screen.queryByText('当前账户的身份、凭证和自动刷新在此统一编辑')
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '添加账户' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Primary Account')).toBeInTheDocument();
    expect(screen.getByDisplayValue('user-1')).toBeInTheDocument();
    const userIdField = screen.getByText('User ID').parentElement;
    const accessTokenField = screen.getByText('Access Token').parentElement;
    expect(accessTokenField).toBe(userIdField?.nextElementSibling);
    expect(accessTokenField).not.toHaveClass('md:col-span-2');
    expect(screen.getByDisplayValue('https://fuel.example.com')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '启用签到功能' })).toHaveAttribute(
      'aria-checked',
      'true'
    );
    expect(screen.getByDisplayValue('30')).toBeInTheDocument();
    expect(screen.getByText('浏览器 Profile')).toBeInTheDocument();
    expect(screen.getByText('主浏览器 Profile')).toBeInTheDocument();
    expect(screen.getByText('隔离浏览器 1')).toBeInTheDocument();
    expect(screen.queryByText('profiles/chrome-primary')).not.toBeInTheDocument();
    expect(screen.getByText('其他账户 (1)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存更改' })).toBeDisabled();

    fireEvent.change(screen.getByDisplayValue('Primary Account'), {
      target: { value: 'Primary Account Edited' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: '上游鉴权方式' }), {
      target: { value: 'bearer' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: '路由上游协议' }), {
      target: { value: 'openai-responses' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));

    await waitFor(() => expect(onSaveAccount).toHaveBeenCalledTimes(1));
    expect(onSaveAccount).toHaveBeenCalledWith(
      'account-1',
      expect.objectContaining({
        account_name: 'Primary Account Edited',
        user_id: 'user-1',
        access_token: 'sk-managed-access-token',
        routeTargetProtocol: 'openai-responses',
        routeTargetProtocolNeedsConfirmation: false,
        routeAuthScheme: 'bearer',
      })
    );
    expect(onSaveAccount.mock.calls[0][1]).not.toHaveProperty('auto_refresh');
    expect(onSaveAccount.mock.calls[0][1]).not.toHaveProperty('auto_refresh_interval');

    fireEvent.click(screen.getByRole('button', { name: '重新获取站点账户信息' }));
    await waitFor(() => expect(onRefreshAccountInfo).toHaveBeenCalledTimes(1));
    expect(onRefreshAccountInfo).toHaveBeenCalledWith(baseSite, 'account-1');

    fireEvent.click(screen.getByRole('button', { name: '添加账户' }));
    expect(onAddAccount).toHaveBeenCalledTimes(1);

    expect(screen.queryByText('当前账户')).not.toBeInTheDocument();
    expect(screen.queryByText('站点访问凭证')).not.toBeInTheDocument();
    expect(screen.queryByText('站点基础信息')).not.toBeInTheDocument();
    expect(screen.queryByText('上次探测')).not.toBeInTheDocument();
    expect(screen.queryByText('立即探测全部 CLI')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑账户' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '自动刷新' })).not.toBeInTheDocument();
  });

  it('shows manual accounts as unbound even when legacy data contains a profile path', () => {
    render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'manual-account',
            account_name: 'Manual Account',
            user_id: 'manual-user',
            status: 'active',
            auth_source: 'manual',
            browser_profile_path: 'profiles/slot-2',
          },
        }}
      />
    );

    expect(screen.getByText('手动添加账户无绑定浏览器')).toBeInTheDocument();
    expect(screen.queryByText('隔离浏览器 1')).not.toBeInTheDocument();
  });

  it('allows a historical manual account to select the main browser Profile in place', async () => {
    const onLoadBrowserProfileOptions = vi.fn().mockResolvedValue({
      selectedId: 'manual',
      options: [
        {
          id: 'manual',
          label: '手动添加账户无绑定浏览器',
          authSource: 'manual',
        },
        {
          id: 'main_profile',
          label: '主浏览器 Profile',
          authSource: 'main_profile',
        },
      ],
    });
    const onBindBrowserProfile = vi.fn().mockResolvedValue(undefined);

    render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'manual-account',
            account_name: 'Manual Account',
            user_id: 'manual-user',
            status: 'active',
            auth_source: 'manual',
            browser_profile_path: 'profiles/slot-2',
          },
        }}
        onLoadBrowserProfileOptions={onLoadBrowserProfileOptions}
        onBindBrowserProfile={onBindBrowserProfile}
      />
    );

    const selector = await screen.findByRole('combobox', { name: '浏览器 Profile' });
    expect(selector).toHaveValue('manual');
    expect(screen.getByRole('option', { name: '手动添加账户无绑定浏览器' })).toBeEnabled();
    expect(screen.getByRole('option', { name: '主浏览器 Profile' })).toBeEnabled();

    fireEvent.change(selector, { target: { value: 'main_profile' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));

    await waitFor(() =>
      expect(onBindBrowserProfile).toHaveBeenCalledWith('site-1', 'manual-account', 'main_profile')
    );
  });

  it('allows managed side-panel tab1 to edit site metadata fields', async () => {
    const onSaveSiteMeta = vi.fn().mockResolvedValue(undefined);

    render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary Account',
            user_id: 'user-1',
            access_token: 'sk-managed-access-token',
            status: 'active',
            auth_source: 'manual',
          },
        }}
        groups={[
          { id: 'default', name: '默认分组' },
          { id: 'priority', name: '优先分组' },
        ]}
        onSaveSiteMeta={onSaveSiteMeta}
      />
    );

    const siteTypeSelect = screen.getByRole('combobox', { name: '站点类型' });
    const groupSelect = screen.getByRole('combobox', { name: '分组' });
    const siteNameInput = screen.getByRole('textbox', { name: '站点名称' });
    const siteUrlInput = screen.getByRole('textbox', { name: '站点 URL' });
    const extraLinksInput = screen.getByRole('textbox', { name: '加油站链接' });
    const checkinSwitch = screen.getByRole('switch', { name: '启用签到功能' });
    expect(siteTypeSelect).toHaveValue('newapi');
    expect(groupSelect).toHaveValue('default');
    expect(siteNameInput).toHaveValue('Claude Hub');
    expect(siteUrlInput).toHaveValue('https://example.com');
    expect(extraLinksInput).toHaveValue('https://fuel.example.com');
    expect(checkinSwitch).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('option', { name: 'Sub2API' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '优先分组' })).toBeInTheDocument();

    fireEvent.change(siteTypeSelect, { target: { value: 'sub2api' } });
    fireEvent.change(groupSelect, { target: { value: 'priority' } });
    fireEvent.change(siteNameInput, { target: { value: 'Claude Hub Edited' } });
    fireEvent.change(siteUrlInput, { target: { value: 'https://edited.example.com' } });
    fireEvent.change(extraLinksInput, { target: { value: 'https://fuel-edited.example.com' } });
    fireEvent.click(checkinSwitch);
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));

    await waitFor(() => expect(onSaveSiteMeta).toHaveBeenCalledTimes(1));
    expect(onSaveSiteMeta).toHaveBeenCalledWith(
      'site-1',
      expect.objectContaining({
        name: 'Claude Hub Edited',
        url: 'https://edited.example.com',
        site_type: 'sub2api',
        group: 'priority',
        extra_links: 'https://fuel-edited.example.com',
        force_enable_checkin: false,
      })
    );
  });

  it('keeps the current managed site name when tab1 name edit is blank', async () => {
    const onSaveSiteMeta = vi.fn().mockResolvedValue(undefined);

    render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: baseSite,
          account: {
            id: 'account-1',
            account_name: 'Primary Account',
            user_id: 'user-1',
            access_token: 'sk-managed-access-token',
            status: 'active',
            auth_source: 'manual',
          },
        }}
        onSaveSiteMeta={onSaveSiteMeta}
      />
    );

    fireEvent.change(screen.getByRole('textbox', { name: '站点名称' }), {
      target: { value: '   ' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: '站点 URL' }), {
      target: { value: 'https://edited.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));

    await waitFor(() => expect(onSaveSiteMeta).toHaveBeenCalledTimes(1));
    expect(onSaveSiteMeta).toHaveBeenCalledWith('site-1', { url: 'https://edited.example.com' });
  });

  it(
    'exposes managed native endpoint tests without an embedded CLI editor',
    { timeout: 20000 },
    async () => {
      const onSaveCliConfig = vi.fn();
      const baseCliConfig = buildSiteCardProps().cliConfig;

      render(
        <AccessPointDetailPanel
          open={true}
          onClose={vi.fn()}
          data={{
            type: 'managed',
            site: baseSite,
            account: {
              id: 'account-1',
              account_name: 'Primary Account',
              user_id: 'user-1',
              status: 'active',
              auth_source: 'manual',
            },
          }}
          cliConfig={baseCliConfig}
          apiKeys={[{ id: 1, name: 'Primary Key', key: 'sk-primary' }]}
          siteResult={{ status: '成功', models: ['claude-3-5-sonnet'] } as any}
          onSaveCliConfig={onSaveCliConfig}
        />
      );

      expect(screen.queryByRole('button', { name: 'CLI 配置' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '测试' }));
      expect(await screen.findByTitle('测试 /v1/messages')).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: '路由上游协议' })).not.toBeInTheDocument();
      expect(onSaveCliConfig).not.toHaveBeenCalled();
    }
  );

  it('keeps the managed side panel on the test tab after refreshing the same account', async () => {
    const onSaveCliConfig = vi.fn();
    const initialData = {
      type: 'managed' as const,
      site: baseSite,
      account: {
        id: 'account-1',
        account_name: 'Primary Account',
        user_id: 'user-1',
        status: 'active',
        auth_source: 'manual',
      },
    };
    const refreshedData = {
      type: 'managed' as const,
      site: { ...baseSite },
      account: {
        ...initialData.account,
      },
    };
    const initialCliConfig = buildSiteCardProps().cliConfig;
    const refreshedCliConfig = {
      ...initialCliConfig,
      claudeCode: {
        ...initialCliConfig.claudeCode,
        enabled: true,
      },
    };

    const { rerender } = render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={initialData}
        cliConfig={initialCliConfig}
        apiKeys={[{ id: 1, name: 'Primary Key', key: 'sk-primary' }]}
        siteResult={{ status: '成功', models: ['claude-3-5-sonnet'] } as any}
        onSaveCliConfig={onSaveCliConfig}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '测试' }));
    expect(await screen.findByTitle('测试 /v1/messages')).toBeInTheDocument();

    await act(async () => {
      rerender(
        <AccessPointDetailPanel
          open={true}
          onClose={vi.fn()}
          data={refreshedData}
          cliConfig={refreshedCliConfig}
          apiKeys={[{ id: 1, name: 'Primary Key', key: 'sk-primary' }]}
          siteResult={{ status: '成功', models: ['claude-3-5-sonnet'] } as any}
          onSaveCliConfig={onSaveCliConfig}
        />
      );
    });

    expect(await screen.findByTitle('测试 /v1/messages')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'CLI 配置' })).not.toBeInTheDocument();
    expect(onSaveCliConfig).not.toHaveBeenCalled();
    expect(screen.queryByText('站点与账户')).not.toBeInTheDocument();
  });

  it('shows AnyRouter user hash controls even before an account has saved config', () => {
    const onUpdateAnyRouterUserHash = vi.fn();

    render(
      <AccessPointDetailPanel
        open={true}
        onClose={vi.fn()}
        data={{
          type: 'managed',
          site: { ...baseSite, name: 'Any Router' },
          account: {
            id: 'account-1',
            account_name: 'Primary Account',
            user_id: 'user-1',
            status: 'active',
            auth_source: 'manual',
          },
        }}
        onUpdateAnyRouterUserHash={onUpdateAnyRouterUserHash}
      />
    );

    const userHashInput = screen.getByLabelText('User Hash');
    fireEvent.change(userHashInput, { target: { value: 'a'.repeat(64) } });

    expect(userHashInput).toBeInTheDocument();
    expect(onUpdateAnyRouterUserHash).toHaveBeenCalledWith('account-1', 'a'.repeat(64));
  });

  it('persists AnyRouter user hash edits from the side panel callback', () => {
    const source = readSitesSource();
    const panelSource = readFileSync(
      join(process.cwd(), 'src/renderer/components/dialogs/AccessPointDetailPanel.tsx'),
      'utf8'
    );

    expect(source).toContain('handleUpdateAnyRouterUserHash');
    expect(source).toContain('window.electronAPI.accounts?.update(accountId');
    expect(source).toContain('anyRouterConfig: nextAnyRouterConfig');
    expect(panelSource).toContain('onUpdateAnyRouterUserHash?.(currentAccount.id, newHash)');
    expect(panelSource).not.toContain('User hash changed');
  });

  it('managed side-panel account refresh uses browser basic-info refresh instead of site detection', () => {
    const source = readSitesSource();
    const handlerStart = source.indexOf('const handleRefreshPanelAccountInfo = useCallback');
    const handlerEnd = source.indexOf(
      'const handleOpenDetectionSettings = useCallback',
      handlerStart
    );
    const handlerSource = source.slice(handlerStart, handlerEnd);

    expect(handlerSource).toContain(
      'window.electronAPI.token?.refreshAccountBasicInfo?.(accountId)'
    );
    expect(handlerSource).not.toContain('detectSingle(');
  });

  it('keeps row click from firing when nested row controls are used', () => {
    const onRowClick = vi.fn();
    const onOpenSite = vi.fn();
    const onDetect = vi.fn();

    render(
      <div onClick={onRowClick}>
        <SiteCard
          {...buildSiteCardProps({
            onOpenSite,
            onDetect,
          })}
        />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Claude Hub' }));
    expect(onOpenSite).toHaveBeenCalledWith(baseSite, 'account-1');
    expect(onRowClick).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '刷新检测' }));
    expect(onDetect).toHaveBeenCalledWith(baseSite);
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it.each([1, 10, 30])('shares one History poll across the header and %i rows', async count => {
    vi.useFakeTimers();
    const route = window.electronAPI.route!;
    const accounts = Array.from({ length: count }, (_, i) => ({
      ...primaryAccount,
      id: `account-${i + 1}`,
      account_name: `Account ${i + 1}`,
    }));
    useConfigStore.setState({
      config: {
        sites: [baseSite],
        accounts,
        settings: { timeout: 30, concurrent: false, show_disabled: true },
        siteGroups: [{ id: 'default', name: '默认分组' }],
      },
    });
    const getSnapshot = vi.fn().mockResolvedValue({
      success: true,
      data: {
        endpoints: ['/v1/custom'],
        tracksByScope: {
          [historyScopeKey('site-1', 'account-1')]: [
            {
              targetEndpoint: '/v1/custom',
              buckets: [{ bucketStart: 0, bucketEnd: 7200000, routeCount: 4, successRate: 0.75 }],
            },
          ],
        },
      },
    });
    route.getHistorySnapshot = getSnapshot;
    useUIStore.getState().setHistoryTargetEndpoint('/v1/custom');
    try {
      const view = render(
        <StrictMode>
          <SitesPage />
        </StrictMode>
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const summaries = screen.getAllByTestId('history-bucket-bars-summary');
      expect(summaries).toHaveLength(count);
      expect(summaries[0]).toHaveTextContent('4次');
      expect(summaries[0]).toHaveTextContent('75%');
      for (const summary of summaries.slice(1)) expect(summary).toHaveTextContent('0次');
      expect(useUIStore.getState().historyTargetEndpoint).toBe('/v1/custom');
      expect(getSnapshot).toHaveBeenCalledTimes(1);
      getSnapshot.mockRejectedValueOnce(new Error('read failed'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(getSnapshot).toHaveBeenCalledTimes(2);
      expect(window.electronAPI.saveConfig).not.toHaveBeenCalled();
      expect(summaries[0]).toHaveTextContent('4次');
      getSnapshot.mockResolvedValueOnce({
        success: true,
        data: { endpoints: [], tracksByScope: {} },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(summaries[0]).toHaveTextContent('0次');
      let completeOldRead!: (response: unknown) => void;
      getSnapshot.mockReturnValueOnce(
        new Promise(resolve => {
          completeOldRead = resolve;
        })
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(getSnapshot).toHaveBeenCalledTimes(4);
      expect(route.getHistoryBuckets).not.toHaveBeenCalled();
      await act(async () => {
        const config = useConfigStore.getState().config!;
        useConfigStore.getState().setConfig({
          ...config,
          storageVersion: { scope: 'app-config', generation: 'restored', revision: 1 },
        });
      });
      await act(async () => {
        completeOldRead({ success: true, data: { endpoints: [], tracksByScope: {} } });
      });
      expect(getSnapshot).toHaveBeenCalledTimes(5);
      expect(screen.getAllByTestId('history-bucket-bars-summary')[0]).toHaveTextContent('4次');
      view.unmount();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getSnapshot).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fetches 24 two-hour history buckets through the route IPC bridge', async () => {
    useUIStore.getState().setHistoryTargetEndpoint('/v1/responses');
    const getHistoryBuckets = vi.fn().mockResolvedValue({
      success: true,
      data: [
        {
          targetEndpoint: '/v1/responses',
          buckets: Array.from({ length: 24 }, (_, index) => ({
            bucketStart: index * 2 * 60 * 60 * 1000,
            bucketEnd: (index + 1) * 2 * 60 * 60 * 1000,
            successRate: index === 23 ? 1 : null,
            routeCount: 0,
          })),
        },
      ],
    });
    (window.electronAPI as any).route.getHistoryBuckets = getHistoryBuckets;

    await act(async () => {
      render(<HistoryBucketBars siteId="site-1" accountId="account-1" />);
    });

    await vi.waitFor(() => expect(getHistoryBuckets).toHaveBeenCalled());
    expect(getHistoryBuckets).toHaveBeenCalledWith({
      window: '48h',
      bucketSize: '2h',
      siteId: 'site-1',
      accountId: 'account-1',
    });
    expect(await screen.findAllByLabelText(/OpenAI · \/v1\/responses/)).toHaveLength(24);
    expect(screen.getByTestId('history-bucket-bars-track')).toHaveStyle({ height: '13px' });
    expect(await screen.findByTestId('history-bucket-bars-summary')).toHaveTextContent('0次');
    expect(screen.getByTestId('history-bucket-bars-summary')).toHaveTextContent('-');
  });

  it('shows request count and weighted success rate beside the history bars', async () => {
    const getHistoryBuckets = vi.fn().mockResolvedValue({
      success: true,
      data: [
        {
          targetEndpoint: '/v1/messages',
          buckets: Array.from({ length: 24 }, (_, index) => ({
            bucketStart: index * 2 * 60 * 60 * 1000,
            bucketEnd: (index + 1) * 2 * 60 * 60 * 1000,
            successRate: index === 22 ? 1 : index === 23 ? 0.5 : null,
            routeCount: index === 22 ? 4 : index === 23 ? 8 : 0,
          })),
        },
      ],
    });
    (window.electronAPI as any).route.getHistoryBuckets = getHistoryBuckets;

    render(<HistoryBucketBars siteId="site-1" accountId="account-1" />);

    await waitFor(() => {
      const summary = screen.getByTestId('history-bucket-bars-summary');
      expect(summary).toHaveTextContent('12次');
      expect(summary).toHaveTextContent('67%');
    });
  });

  it('renders separate target endpoint tracks without CLI probing', async () => {
    useUIStore.getState().setHistoryTargetEndpoint('/v1/messages');
    const getHistoryBuckets = vi.fn().mockResolvedValue({
      success: true,
      data: [
        {
          targetEndpoint: '/v1/messages',
          buckets: Array.from({ length: 24 }, (_, index) => ({
            bucketStart: index * 2 * 60 * 60 * 1000,
            bucketEnd: (index + 1) * 2 * 60 * 60 * 1000,
            successRate: index === 23 ? 1 : null,
            routeCount: index === 23 ? 1 : 0,
          })),
        },
      ],
    });
    window.electronAPI.route.getHistoryBuckets = getHistoryBuckets;

    await act(async () => {
      render(<HistoryBucketBars siteId="site-1" accountId="account-1" />);
    });

    await vi.waitFor(() => expect(getHistoryBuckets).toHaveBeenCalled());
    expect(getHistoryBuckets).toHaveBeenCalledWith({
      window: '48h',
      bucketSize: '2h',
      siteId: 'site-1',
      accountId: 'account-1',
    });
    expect(await screen.findAllByLabelText(/Anthropic · \/v1\/messages/)).toHaveLength(24);
    expect(screen.getByLabelText(/路由请求 1 次 100%/)).toBeInTheDocument();
  });

  it('keeps all standard History endpoint switches visible without matching history data', async () => {
    const getHistoryBuckets = vi.fn().mockResolvedValue({
      success: true,
      data: [{ targetEndpoint: '/v1/responses', buckets: [] }],
    });
    window.electronAPI.route.getHistoryBuckets = getHistoryBuckets;

    render(
      <SiteListHeader columnWidths={[...DEFAULT_COLUMN_WIDTHS]} onColumnWidthChange={vi.fn()} />
    );

    expect(await screen.findByRole('button', { name: '选择端点 Anthropic' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '选择端点 OpenAI' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '选择端点 OpenAI Chat' })).toBeInTheDocument();
  });

  it.each([
    ['/v1/messages', null],
    ['/v1/responses', '/v1/responses'],
  ])('migrates version 6 History selection %s to %s', async (previous, expected) => {
    localStorage.setItem(
      'api-hub-ui-storage',
      JSON.stringify({ version: 6, state: { historyTargetEndpoint: previous } })
    );
    await useUIStore.persist.rehydrate();
    expect(useUIStore.getState().historyTargetEndpoint).toBe(expected);
  });

  it('switches the shared History track from endpoint buttons and uses a success-rate gradient', async () => {
    const endpointA = '/v1/messages';
    const endpointB = '/v1/responses';
    const endpointC = '/v1/chat/completions';
    const makeBuckets = (successRate: number) =>
      Array.from({ length: 24 }, (_, index) => ({
        bucketStart: index * 2 * 60 * 60 * 1000,
        bucketEnd: (index + 1) * 2 * 60 * 60 * 1000,
        successRate: index === 23 ? successRate : null,
        routeCount: index === 23 ? 4 : 0,
      }));
    const getHistoryBuckets = vi.fn().mockResolvedValue({
      success: true,
      data: [
        { targetEndpoint: endpointA, buckets: makeBuckets(0.25) },
        { targetEndpoint: endpointB, buckets: makeBuckets(0.75) },
        { targetEndpoint: endpointC, buckets: makeBuckets(1) },
        { targetEndpoint: '未知端点', buckets: makeBuckets(0) },
      ],
    });
    (window.electronAPI as any).route.getHistoryBuckets = getHistoryBuckets;

    render(
      <>
        <SiteListHeader columnWidths={[...DEFAULT_COLUMN_WIDTHS]} onColumnWidthChange={vi.fn()} />
        <HistoryBucketBars siteId="site-1" accountId="account-1" />
      </>
    );

    const endpointButtonA = await screen.findByRole('button', { name: '选择端点 Anthropic' });
    const endpointButtonB = await screen.findByRole('button', { name: '选择端点 OpenAI' });
    expect(screen.getByRole('group', { name: '请求端点选择' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '选择端点 OpenAI Chat' })).toHaveTextContent(
      'OpenAI Chat'
    );
    expect(screen.queryByText('History')).not.toBeInTheDocument();
    expect(screen.queryByText('未知端点')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '选择端点 总计' })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      expect(screen.getByTestId('history-bucket-bars-summary')).toHaveTextContent('12次');
    });
    fireEvent.click(endpointButtonA);
    await waitFor(() => expect(useUIStore.getState().historyTargetEndpoint).toBe(endpointA));
    expect(endpointButtonA).toHaveAttribute('aria-pressed', 'true');

    const track = screen.getByTestId('history-bucket-bars-track');
    const firstColor = (track.children[23] as HTMLElement).style.backgroundColor;
    expect(firstColor).toContain('color-mix');

    fireEvent.click(endpointButtonB);
    await waitFor(() => expect(useUIStore.getState().historyTargetEndpoint).toBe(endpointB));
    expect(endpointButtonB).toHaveAttribute('aria-pressed', 'true');
    expect((track.children[23] as HTMLElement).style.backgroundColor).not.toBe(firstColor);
  });

  it('totals all History endpoints by time bucket and preserves the selection across remounts', async () => {
    const makeBucket = (bucketStart: number, routeCount: number, successRate: number | null) => ({
      bucketStart,
      bucketEnd: bucketStart + 2 * 60 * 60 * 1000,
      routeCount,
      successRate,
    });
    window.electronAPI.route.getHistoryBuckets = vi.fn().mockResolvedValue({
      success: true,
      data: [
        {
          targetEndpoint: '/v1/messages',
          buckets: [makeBucket(0, 2, 1), makeBucket(7200000, 0, null)],
        },
        {
          targetEndpoint: '/v1/responses',
          buckets: [makeBucket(7200000, 4, 0.5), makeBucket(0, 6, 0)],
        },
        { targetEndpoint: '/custom', buckets: [makeBucket(0, 2, 1)] },
      ],
    });
    const view = (
      <>
        <SiteListHeader columnWidths={[...DEFAULT_COLUMN_WIDTHS]} onColumnWidthChange={vi.fn()} />
        <HistoryBucketBars siteId="site-1" accountId="account-1" />
      </>
    );
    const { unmount } = render(view);
    fireEvent.click(await screen.findByRole('button', { name: '选择端点 总计' }));

    await waitFor(() => {
      expect(screen.getByTestId('history-bucket-bars-summary')).toHaveTextContent('14次');
      expect(screen.getByTestId('history-bucket-bars-summary')).toHaveTextContent('43%');
    });
    expect(screen.getByLabelText(/总计\s+路由请求 10 次 40%/)).toBeInTheDocument();
    expect(screen.getByLabelText(/总计\s+路由请求 4 次 50%/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '选择端点 总计' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );

    fireEvent.click(screen.getByRole('button', { name: '选择端点 OpenAI' }));
    await waitFor(() => {
      expect(screen.getByTestId('history-bucket-bars-summary')).toHaveTextContent('10次');
      expect(screen.getByTestId('history-bucket-bars-summary')).toHaveTextContent('20%');
    });
    fireEvent.click(screen.getByRole('button', { name: '选择端点 总计' }));
    unmount();
    render(view);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '选择端点 总计' })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      expect(screen.getByTestId('history-bucket-bars-summary')).toHaveTextContent('14次');
    });
  });

  it('shows empty History buckets for the total when no endpoints have data', async () => {
    window.electronAPI.route.getHistoryBuckets = vi.fn().mockResolvedValue({
      success: true,
      data: [],
    });
    render(
      <>
        <SiteListHeader columnWidths={[...DEFAULT_COLUMN_WIDTHS]} onColumnWidthChange={vi.fn()} />
        <HistoryBucketBars siteId="site-1" accountId="account-1" />
      </>
    );
    fireEvent.click(await screen.findByRole('button', { name: '选择端点 总计' }));
    await waitFor(() =>
      expect(screen.getAllByLabelText(/总计\s+路由请求 0 次 --/)).toHaveLength(24)
    );
    expect(screen.getByTestId('history-bucket-bars-summary')).toHaveTextContent('0次');
    expect(screen.getByTestId('history-bucket-bars-summary')).toHaveTextContent('-');
  });

  it('shows the check-in spinner only for the targeted account card key', () => {
    render(
      <>
        <SiteCardActions
          {...buildSiteCardProps({
            cardKey: 'Claude Hub::account-1',
            accountId: 'account-1',
            checkingIn: 'Claude Hub::account-1',
            siteResult: undefined,
            checkinStats: undefined,
          })}
        />
        <SiteCardActions
          {...buildSiteCardProps({
            cardKey: 'Claude Hub::account-2',
            accountId: 'account-2',
            checkingIn: 'Claude Hub::account-1',
            siteResult: undefined,
            checkinStats: undefined,
          })}
        />
      </>
    );

    const buttons = screen.getAllByRole('button', { name: '点击签到' });
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toBeDisabled();
    expect(buttons[1]).not.toBeDisabled();
  });

  it('uses muted borders for model quota badges in site details', () => {
    renderSiteCardDetails({
      siteResult: {
        status: '成功',
        todayRequests: 2,
        todayTotalTokens: 3000,
        models: ['call-model', 'token-model'],
      },
      modelPricing: {
        data: {
          'call-model': {
            quota_type: 1,
            model_price: 0.01,
            enable_groups: [],
          },
          'token-model': {
            quota_type: 0,
            model_ratio: 1,
            completion_ratio: 1,
            enable_groups: [],
          },
        },
      },
    });

    expect(screen.getByTitle('按次')).toHaveClass('border-[var(--line-muted)]');
    expect(screen.getByTitle('按量')).toHaveClass('border-[var(--line-muted)]');
  });

  it('renders only the visible folded-row columns inside the sticky header', () => {
    // 站点 / 账户 / 刷新时间 / 余额 / 今日消费 / 模型 / 请求端点
    expect(DEFAULT_COLUMN_WIDTHS).toEqual([180, 96, 72, 84, 70, 50, 400]);

    const { container } = render(
      <SiteListHeader
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        onColumnWidthChange={vi.fn()}
        sortField="totalTokens"
        sortOrder="desc"
        onToggleSort={vi.fn()}
      />
    );

    expect((container.firstElementChild as HTMLDivElement).className).toContain('sticky');
    // Phase 5/6: 精简列头，移除 Token统计、请求统计等列
    expect(screen.getByRole('button', { name: '站点' })).toBeInTheDocument();
    expect(screen.getByText('账户')).toBeInTheDocument();
    expect(screen.getByText('刷新时间')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '余额' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '今日消费' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '模型数' })).toBeInTheDocument();
    expect(screen.getByText('目标端点')).toBeInTheDocument();
    expect(screen.queryByText('History')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'CLI 类型选择' })).not.toBeInTheDocument();
    expect(screen.queryByText('操作')).not.toBeInTheDocument();
    // 已移除的列
    expect(screen.queryByText('站点类型')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Token统计' })).not.toBeInTheDocument();
    expect(screen.queryByText('请求统计')).not.toBeInTheDocument();
    expect(screen.queryByText('CLI可用性')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '更新时间' })).not.toBeInTheDocument();
  });

  it('allows the request endpoint column to be widened from the header resize handle', () => {
    const onColumnWidthChange = vi.fn();

    render(
      <SiteListHeader
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        onColumnWidthChange={onColumnWidthChange}
      />
    );

    fireEvent.mouseDown(screen.getByRole('separator', { name: '调整请求端点列宽' }), {
      clientX: 100,
    });
    fireEvent.mouseMove(document, { clientX: 180 });
    fireEvent.mouseUp(document);

    expect(onColumnWidthChange).toHaveBeenCalledWith(6, 480);
  });

  it('supports keyboard resizing on the request endpoint column handle', () => {
    const onColumnWidthChange = vi.fn();

    render(
      <SiteListHeader
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        onColumnWidthChange={onColumnWidthChange}
      />
    );

    const endpointHandle = screen.getByRole('separator', { name: '调整请求端点列宽' });
    expect(endpointHandle).toHaveAttribute('aria-valuenow', '400');
    expect(endpointHandle).toHaveAttribute('aria-valuemax', '480');

    fireEvent.keyDown(endpointHandle, { key: 'ArrowRight' });
    fireEvent.keyDown(endpointHandle, { key: 'End' });

    expect(onColumnWidthChange).toHaveBeenCalledWith(6, 410);
    expect(onColumnWidthChange).toHaveBeenCalledWith(6, 480);
  });

  it('renders token and request statistics as stacked two-line cells', () => {
    // Phase 5/6: Token 和 Request 统计已移除，迁移到侧滑面板 Tab1
    // 此测试不再适用，标记为跳过
    render(
      <SiteCardHeader
        site={baseSite}
        siteResult={undefined}
        lastSyncDisplay="12:34"
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        todayTotalTokens={4200}
        todayPromptTokens={3000}
        todayCompletionTokens={1200}
        todayRequests={6}
        rpm={0.5}
        tpm={350}
        modelCount={3}
        accountId="account-1"
        accountName="Primary Account"
        onOpenSite={vi.fn()}
        cliConfig={null}
        onOpenCliConfig={vi.fn()}
        onApply={vi.fn()}
      />
    );

    // Phase 5/6: 不再显示 Token/RPM/TPM 统计（已移至侧滑面板）
    expect(screen.queryByText('4.2K')).not.toBeInTheDocument();
    expect(screen.queryByText('In 3.0K / Out 1.2K')).not.toBeInTheDocument();
    expect(screen.queryByText('RPM 0.50 / TPM 350')).not.toBeInTheDocument();
  });

  it('renders the site type cell as plain left-aligned text instead of a badge', () => {
    // Phase 5/6: 站点类型列已移除
    render(
      <SiteCardHeader
        site={baseSite}
        siteResult={undefined}
        lastSyncDisplay="12:34"
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        todayTotalTokens={4200}
        todayPromptTokens={3000}
        todayCompletionTokens={1200}
        todayRequests={6}
        rpm={0.5}
        tpm={350}
        modelCount={3}
        accountId="account-1"
        accountName="Primary Account"
        onOpenSite={vi.fn()}
        cliConfig={null}
        onOpenCliConfig={vi.fn()}
        onApply={vi.fn()}
      />
    );

    // Phase 5/6: 站点类型列已移除，不再显示站点类型
    expect(screen.queryByTitle('New API')).not.toBeInTheDocument();
  });

  it('renders account and refresh time in dedicated columns outside the site cell', () => {
    const { container } = render(
      <SiteCardHeader
        site={baseSite}
        siteResult={{ status: '成功', balance: 1234.56, models: [] } as any}
        lastSyncDisplay="7天"
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        todayTotalTokens={0}
        todayPromptTokens={0}
        todayCompletionTokens={0}
        todayRequests={0}
        rpm={0}
        tpm={0}
        modelCount={3}
        accountId="account-1"
        accountName="Primary Account"
        onOpenSite={vi.fn()}
        cliConfig={null}
        onOpenCliConfig={vi.fn()}
        onApply={vi.fn()}
      />
    );

    const accountLabel = screen.getByText('Primary Account');
    const timeLabel = screen.getByText('7天');
    const grid = container.firstElementChild as HTMLDivElement;
    const siteCell = grid.children[0] as HTMLElement;
    const accountCell = grid.children[1] as HTMLElement;
    const refreshCell = grid.children[2] as HTMLElement;

    expect(accountLabel).toBeInTheDocument();
    expect(timeLabel).toBeInTheDocument();
    expect(within(siteCell).queryByText('Primary Account')).not.toBeInTheDocument();
    expect(within(siteCell).queryByText('7天')).not.toBeInTheDocument();
    expect(within(accountCell).getByText('Primary Account')).toBeInTheDocument();
    expect(within(refreshCell).getByText('7天')).toBeInTheDocument();
    expect(screen.queryByText('In 0 / Out 0')).not.toBeInTheDocument();
    expect(screen.queryByText('RPM 0.00 / TPM 0')).not.toBeInTheDocument();
    // CLI配置按钮已移到侧滑面板中，不再在卡片头部显示
    expect(screen.queryByRole('button', { name: 'CLI配置' })).not.toBeInTheDocument();
  });

  it('shows refresh issues beside the site name with their full details on hover', () => {
    const issue = 'API Key「key-a」所属分组「vip」不在当前用户分组列表中';

    render(
      <SiteCardHeader
        site={baseSite}
        siteResult={{ status: '成功', balance: 12, models: [], issues: [issue] } as any}
        lastSyncDisplay="12:34"
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        todayTotalTokens={0}
        todayPromptTokens={0}
        todayCompletionTokens={0}
        todayRequests={0}
        rpm={0}
        tpm={0}
        modelCount={0}
        accountId="account-1"
        accountName="Primary Account"
        onOpenSite={vi.fn()}
        cliConfig={null}
        onOpenCliConfig={vi.fn()}
        onApply={vi.fn()}
      />
    );

    const alert = screen.getByRole('img', { name: `站点异常：${issue}` });
    expect(alert).toHaveAttribute('title', issue);
  });

  it('formats balances below and above the 100000 threshold differently', () => {
    const { rerender } = render(
      <SiteCardHeader
        site={baseSite}
        siteResult={{ status: '成功', balance: 99999.99, models: [] } as any}
        lastSyncDisplay="12:34"
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        todayTotalTokens={4200}
        todayPromptTokens={3000}
        todayCompletionTokens={1200}
        todayRequests={6}
        rpm={0.5}
        tpm={350}
        modelCount={3}
        accountId="account-1"
        accountName="Primary Account"
        onOpenSite={vi.fn()}
        cliConfig={null}
        onOpenCliConfig={vi.fn()}
        onApply={vi.fn()}
      />
    );

    expect(screen.getByText('$99999.99')).toBeInTheDocument();

    rerender(
      <SiteCardHeader
        site={baseSite}
        siteResult={{ status: '成功', balance: 123456.78, models: [] } as any}
        lastSyncDisplay="12:34"
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        todayTotalTokens={4200}
        todayPromptTokens={3000}
        todayCompletionTokens={1200}
        todayRequests={6}
        rpm={0.5}
        tpm={350}
        modelCount={3}
        accountId="account-1"
        accountName="Primary Account"
        onOpenSite={vi.fn()}
        cliConfig={null}
        onOpenCliConfig={vi.fn()}
        onApply={vi.fn()}
      />
    );

    expect(screen.getByText('$123.5K')).toBeInTheDocument();
  });

  it('zeroes stale daily usage before rendering the merged stats cells', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-09T09:00:00'));

    render(
      <SiteCard
        site={baseSite}
        index={0}
        siteResult={
          {
            status: '成功',
            todayUsage: 12,
            todayPromptTokens: 9000,
            todayCompletionTokens: 1000,
            todayTotalTokens: 10000,
            todayRequests: 99,
            lastRefresh: new Date('2026-04-08T23:58:00').getTime(),
            models: [],
          } as any
        }
        siteAccount={undefined}
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        accountId={undefined}
        accountName={undefined}
        cardKey="site-1"
        modelPricing={null}
        isDetecting={false}
        checkingIn={null}
        dragOverIndex={null}
        refreshMessage={null}
        cliConfig={null}
        onDetect={vi.fn()}
        onCheckIn={vi.fn()}
        onOpenSite={vi.fn()}
        onOpenExtraLink={vi.fn()}
        onOpenCliConfig={vi.fn()}
        onApply={vi.fn()}
        onDragStart={vi.fn()}
        onDragEnd={vi.fn()}
        onDragOver={vi.fn()}
        onDragLeave={vi.fn()}
        onDrop={vi.fn()}
      />
    );

    expect(screen.getByText('$-0.00')).toBeInTheDocument();
    expect(screen.queryByText('In 0 / Out 0')).not.toBeInTheDocument();
    expect(screen.queryByText('RPM 0.00 / TPM 0')).not.toBeInTheDocument();

    vi.useRealTimers();
  });

  it('renders site rows without the AppCard shell', () => {
    const source = readFileSync(
      join(process.cwd(), 'src/renderer/components/SiteCard/SiteCard.tsx'),
      'utf8'
    );

    expect(source).not.toContain("from '../AppCard'");
    expect(source).not.toContain('<AppCard');
    expect(source).toContain('border-b border-[var(--line-muted)]');
  });

  it('renders a compact column header row with inline sorting and an actions slot', () => {
    const { container } = render(
      <SiteListHeader
        columnWidths={[260, 120, 90, 100, 86, 66, 360]}
        onColumnWidthChange={vi.fn()}
        sortField="balance"
        sortOrder="desc"
        onToggleSort={vi.fn()}
        actions={<button type="button">批量检测</button>}
      />
    );

    // 站点列表主列直接展示，账户和刷新时间不参与排序
    expect(screen.getByRole('button', { name: '站点' })).toBeInTheDocument();
    expect(screen.getByText('账户')).toBeInTheDocument();
    expect(screen.getByText('刷新时间')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '余额' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '今日消费' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '模型数' })).toBeInTheDocument();
    expect(screen.getByText('目标端点')).toBeInTheDocument();
    expect(screen.queryByText('History')).not.toBeInTheDocument();
    expect(screen.getByText('批量检测')).toBeInTheDocument();
    const header = container.firstElementChild as HTMLDivElement;
    // 前 6 列固定、History 弹性、末列为固定宽度的操作区（与数据行共用同一模板）
    expect(header.style.gridTemplateColumns).toBe(
      '260px 120px 90px 100px 86px 66px minmax(360px, 1fr) 96px'
    );
    expect(header).toHaveClass('px-3');
    expect(header.lastElementChild).toHaveClass('items-center', 'justify-end', 'gap-0.5');
  });

  it('filters by site type from the header select', () => {
    const onSiteTypeFilterChange = vi.fn();

    // Phase 5/6: 站点类型筛选已移除
    render(
      <SiteListHeader
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        onColumnWidthChange={vi.fn()}
        activeSiteTypeFilter={null}
        siteTypeFilterOptions={[
          { value: 'newapi', label: 'New API', count: 2 },
          { value: 'sub2api', label: 'Sub2API', count: 1 },
        ]}
        onSiteTypeFilterChange={onSiteTypeFilterChange}
      />
    );

    // Phase 5/6: 站点类型筛选已移除
    expect(screen.queryByRole('combobox', { name: '站点类型筛选' })).not.toBeInTheDocument();
  });

  it('toggles sorting from the visible sortable column labels directly', () => {
    const onToggleSort = vi.fn();

    render(
      <SiteListHeader
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        onColumnWidthChange={vi.fn()}
        sortField={null}
        sortOrder="desc"
        onToggleSort={onToggleSort}
      />
    );

    // Phase 5/6: 仅保留 4 个可排序列（站点、余额、今日消费、模型数）
    fireEvent.click(screen.getByRole('button', { name: '余额' }));
    fireEvent.click(screen.getByRole('button', { name: '今日消费' }));
    fireEvent.click(screen.getByRole('button', { name: '模型数' }));
    expect(screen.queryByRole('button', { name: '更新时间' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Token统计' })).not.toBeInTheDocument();

    expect(onToggleSort).toHaveBeenCalledWith('balance');
    expect(onToggleSort).toHaveBeenCalledWith('todayUsage');
    expect(onToggleSort).toHaveBeenCalledWith('modelCount');
    expect(onToggleSort).toHaveBeenCalledTimes(3);
  });

  it('keeps only high-frequency actions visible in the row action cell', () => {
    render(
      <SiteCardActions
        site={baseSite}
        cardKey="Claude Hub::account-1"
        accountId="account-1"
        siteResult={
          {
            status: '成功',
            can_check_in: true,
            has_checkin: true,
          } as any
        }
        isDetecting={false}
        checkingIn={null}
        onDetect={vi.fn()}
        onCheckIn={vi.fn()}
        onOpenExtraLink={vi.fn()}
      />
    );

    expect(screen.getByLabelText('打开加油站: https://fuel.example.com')).toBeInTheDocument();
    expect(screen.getByLabelText('点击签到')).toBeInTheDocument();
    expect(screen.getByLabelText('刷新检测')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '更多操作' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑账户' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '删除账户' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '添加账户' })).not.toBeInTheDocument();
  });

  it('keeps the site identity column compact enough for the default window width', () => {
    const { container } = render(
      <SiteCardHeader
        site={baseSite}
        siteResult={undefined}
        lastSyncDisplay="12:34"
        columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
        todayTotalTokens={4200}
        todayPromptTokens={0}
        todayCompletionTokens={0}
        todayRequests={6}
        rpm={0}
        tpm={0}
        modelCount={3}
        accountId="account-1"
        accountName="Primary Account"
        onOpenSite={vi.fn()}
        cliConfig={{
          claudeCode: {
            apiKeyId: 1,
            model: 'claude-3-5-sonnet',
            enabled: true,
            editedFiles: null,
            applyMode: 'merge',
          },
          codex: {
            apiKeyId: 2,
            model: 'gpt-4.1',
            enabled: true,
            editedFiles: null,
            applyMode: 'merge',
          },
        }}
        onOpenCliConfig={vi.fn()}
        onApply={vi.fn()}
      />
    );

    const grid = container.firstElementChild as HTMLDivElement;
    expect(grid.style.gridTemplateColumns).toBe(
      '180px 96px 72px 84px 70px 50px minmax(400px, 1fr) 96px'
    );
    expect(screen.getByText('Primary Account')).toBeInTheDocument();
    expect(screen.getByText('12:34')).toBeInTheDocument();
    // Phase 5/6: 站点类型列已移除
    expect(screen.queryByText('New API')).not.toBeInTheDocument();
    expect(screen.queryByText('default')).not.toBeInTheDocument();
    // History 端点选择器位于 History 列头，不再单独占据一列
    expect(screen.queryByAltText('Claude Code')).not.toBeInTheDocument();
    expect(screen.queryByAltText('Codex')).not.toBeInTheDocument();
    // CLI配置和CLI应用按钮已移到侧滑面板中
    expect(screen.queryByRole('button', { name: 'CLI配置' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'CLI应用' })).not.toBeInTheDocument();
    expect(screen.queryByTitle('测试 CLI 兼容性')).not.toBeInTheDocument();
    expect(screen.queryByTitle('应用 CLI 配置到本地文件')).not.toBeInTheDocument();
    expect(screen.queryByText('CLI 工作台')).not.toBeInTheDocument();
  });

  it('keeps primary site controls visible together inside a standard shell width', () => {
    render(
      <div className="w-[1024px]">
        <SiteListHeader
          columnWidths={[...DEFAULT_COLUMN_WIDTHS]}
          onColumnWidthChange={vi.fn()}
          sortField="balance"
          sortOrder="desc"
          onToggleSort={vi.fn()}
        />
        <SiteCard {...buildSiteCardProps()} />
      </div>
    );

    expect(screen.getByRole('button', { name: '余额' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '更多操作' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '刷新检测' })).toBeInTheDocument();
    expect(screen.getByText('Primary Account')).toBeInTheDocument();
    // CLI配置按钮已移到侧滑面板中
    expect(screen.queryByRole('button', { name: 'CLI配置' })).not.toBeInTheDocument();
    expect(screen.queryByText('CLI 工作台')).not.toBeInTheDocument();
  });

  it('shows gas station and model refresh actions for direct configs', () => {
    const onDetect = vi.fn();
    const onOpenExtraLink = vi.fn();

    render(
      <SiteCard
        {...buildSiteCardProps({
          accessPointType: 'custom-cli',
          accountName: '直连配置',
          onDetect,
          onOpenExtraLink,
        })}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '打开加油站: https://fuel.example.com' }));
    fireEvent.click(screen.getByRole('button', { name: '刷新模型' }));

    expect(onOpenExtraLink).toHaveBeenCalledWith('https://fuel.example.com');
    expect(onDetect).toHaveBeenCalledWith(baseSite);
    expect(screen.queryByRole('button', { name: /点击签到/ })).not.toBeInTheDocument();
  });

  it('keeps CLI icons inline in the header instead of a dedicated workbench slot', () => {
    const { getByTestId } = render(<SiteCard {...buildSiteCardProps()} />);

    const mainRow = getByTestId('site-card-main-row');
    // CLI配置按钮已移到侧滑面板中
    expect(within(mainRow).queryByRole('button', { name: 'CLI配置' })).not.toBeInTheDocument();
    expect(within(mainRow).queryByText('CLI 工作台')).not.toBeInTheDocument();
  });

  it('shows the live model-only list even when cached pricing has more models', () => {
    renderSiteCardDetails({
      siteResult: { models: ['fresh-model'], modelsOnly: true },
      modelPricing: { data: { 'old-model-a': {}, 'old-model-b': {} } },
    });

    expect(screen.getByText('fresh-model')).toBeInTheDocument();
    expect(screen.queryByText('old-model-a')).not.toBeInTheDocument();
    expect(screen.queryByText('old-model-b')).not.toBeInTheDocument();
  });

  it('shows sub2api string active API keys as enabled in site details', () => {
    renderSiteCardDetails({
      apiKeys: [
        {
          id: 1,
          name: 'Alpha Key',
          key: 'sk-alpha',
          group: 'alpha',
          status: 'active',
        },
        {
          id: 2,
          name: 'Expired Key',
          key: 'sk-expired',
          group: 'alpha',
          status: 'expired',
        },
      ],
      userGroups: {
        alpha: { desc: 'Alpha', ratio: 1 },
      },
    });

    expect(screen.getByText('Alpha Key')).toBeInTheDocument();
    expect(screen.getByText('Expired Key')).toBeInTheDocument();
    expect(screen.getByText('✓ 启用')).toHaveClass('text-[var(--success)]');
    expect(screen.getByText('✕ 禁用')).toHaveClass('text-[var(--text-secondary)]');
  });

  it('keeps API key metadata, masked key, and actions in one compact row', () => {
    renderSiteCardDetails({
      apiKeys: [
        {
          id: 1,
          name: 'Alpha Key',
          key: 'sk-abcdefghijklmnopqrstuvwxyz1234567890',
          group: 'alpha',
          status: 'active',
          unlimited_quota: true,
          used_quota: 500000,
        },
      ],
      userGroups: {
        alpha: { desc: 'Alpha', ratio: 1 },
      },
    });

    const row = screen.getByTestId('site-api-key-row');

    expect(row).toHaveClass('flex', 'items-center');
    expect(row).not.toHaveClass('flex-wrap');
    expect(within(row).getByText('Alpha Key')).toBeInTheDocument();
    expect(within(row).getByText('sk-ab...7890')).toBeInTheDocument();
    expect(within(row).getByText('Alpha Key')).toHaveClass('w-[4rem]');
    expect(within(row).getByText('✓ 启用')).toHaveClass('w-[4rem]');
    expect(within(row).getByText('alpha').closest('div')).toHaveClass('w-[6rem]');
    expect(within(row).getByText('限额: ∞').parentElement).toHaveClass('w-[4.5rem]');
    expect(within(row).getByText('$1.00').closest('div')).toHaveClass('w-[6.5rem]');
    expect(within(row).getByText('sk-ab...7890')).toHaveClass('w-[12ch]');
    expect(row).toHaveTextContent('限额: ∞');
    expect(row).toHaveTextContent('已使用: $1.00');
    expect(within(row).getAllByRole('button')).toHaveLength(4);
    expect(screen.queryByText('sk-abcdefghi...34567890')).not.toBeInTheDocument();
  });

  it('renders a per API key refresh button in site details', () => {
    const onRefreshToken = vi.fn();
    renderSiteCardDetails({
      apiKeys: [
        {
          id: 1,
          name: 'Alpha Key',
          key: 'sk-alpha',
          group: 'alpha',
          status: 'active',
        },
      ],
      userGroups: {
        alpha: { desc: 'Alpha', ratio: 1 },
      },
      onRefreshToken,
    });

    fireEvent.click(screen.getByRole('button', { name: '刷新 API Key: Alpha Key' }));

    expect(onRefreshToken).toHaveBeenCalledTimes(1);
    expect(onRefreshToken.mock.calls[0]?.[0]).toEqual(baseSite);
    expect(onRefreshToken.mock.calls[0]?.[1]).toMatchObject({ id: 1, name: 'Alpha Key' });
    expect(onRefreshToken.mock.calls[0]?.[2]).toBe(0);
  });
});

function readSitesSource(): string {
  return [
    'src/renderer/pages/sites/useSitesController.tsx',
    'src/renderer/pages/SitesPage.tsx',
    'src/renderer/pages/sites/SitesPageParts.tsx',
  ]
    .map(file => readFileSync(join(process.cwd(), file), 'utf8'))
    .join('\n');
}
