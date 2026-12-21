/**
 * 接入点详情侧滑面板
 * 输入: AccessPoint (托管站点 | 直连配置), 账户数据, API Keys, 模型, CLI 配置
 * 输出: 三 tab 侧滑面板 UI（合并站点信息 / 模型 & 资源 / CLI 配置 & 测试）
 * 定位: 展示层 - 接入管理页行详情面板
 * 说明: 面板固定 720px，Tab 内容区独立滚动；托管/直连 Tab1 使用单一信息面承载名称、身份与凭证。
 *
 * 🔄 自引用: 当此文件变更时，更新:
 * - 本文件头注释
 * - src/renderer/components/dialogs/FOLDER_INDEX.md
 * - PROJECT_INDEX.md
 */

import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import {
  Info,
  Box,
  Link,
  Key,
  Copy,
  Eye,
  EyeOff,
  Save,
  Trash2,
  Plus,
  RefreshCw,
  Loader2,
  FlaskConical,
} from 'lucide-react';
import { OverlayDrawer } from '../overlays/OverlayDrawer';
import { AppButton } from '../AppButton/AppButton';
import { AppSwitch } from '../AppSwitch';
import { SiteCardDetails } from '../SiteCard/SiteCardDetails';
import { AnyRouterConfigSection } from '../AnyRouterConfigSection';
import { DirectCliConfigEditorContent } from './DirectCliConfigEditorContent';
import { EndpointTestPanel } from './EndpointTestPanel';
import {
  DEFAULT_SITE_TYPE,
  SITE_TYPE_LABELS,
  SITE_TYPES,
  isAnyRouterSite,
  type SiteConfig,
  type SiteGroup,
  type SiteType,
  type AccountBrowserProfileOptions,
  type AccountAuthSource,
  type BrowserProfileOptionId,
  type RouteAuthScheme,
} from '../../../shared/types/site';
import type { CustomCliConfig } from '../../../shared/types/custom-cli-config';
import { SITE_META_FIELDS, type SiteMetaUpdates } from '../../../shared/types/config-commands';
import type { DetectionResult } from '../../../shared/types/renderer-config';
import {
  CLI_TARGET_PROTOCOLS,
  CLI_UPSTREAM_PROTOCOLS,
  normalizeCliTargetProtocol,
  normalizeCliUpstreamProtocolsWithDefault,
  type CliTargetProtocol,
  type CliUpstreamProtocol,
} from '../../../shared/types/cli-config';
import type { ModelPricingData } from '../../../shared/types/site';
import { normalizeCircledGroupLabel } from '../../../shared/utils/groupLabel';
import { toast } from '../../store/toastStore';
import {
  AccessPointResourceSectionHeader,
  AccessPointResourceShell,
  accessPointFormFieldLabelClass,
  accessPointFormInputClass,
  accessPointResourceActionClass,
  accessPointResourceIconActionClass,
  accessPointResourceTokenListClass,
  accessPointResourceTokenRowClass,
} from './AccessPointResourcePrimitives';

interface LocalApiKeyView {
  id: string;
  name: string;
  maskedKey: string;
  group: string;
  groupMultiplier: number;
  models: string[];
  modelsFetchedAt?: number;
}

interface LocalApiKeyDraft {
  name: string;
  key: string;
  group: string;
  groupMultiplier: string;
}

const EMPTY_LOCAL_KEY_DRAFT: LocalApiKeyDraft = {
  name: '',
  key: '',
  group: '',
  groupMultiplier: '1',
};

// 账号信息接口（从 SitesPage 提取）
export interface AccountInfo {
  id: string;
  account_name: string;
  user_id: string;
  username?: string;
  access_token?: string;
  status?: string;
  auth_source: AccountAuthSource | 'browser' | 'custom-cli';
  browser_profile_path?: string;
  automation_slot?: number;
  auto_refresh?: boolean;
  auto_refresh_interval?: number;
  routeTargetProtocol?: CliTargetProtocol;
  routeTargetProtocolNeedsConfirmation?: boolean;
  routeAuthScheme?: RouteAuthScheme;
  supportedProtocols?: CliUpstreamProtocol[];
  anyRouterConfig?: {
    userHash?: string;
  };
}

// 选中项类型（托管站点或直连配置）
export type SelectedItem =
  | { type: 'managed'; site: SiteConfig; account: AccountInfo | null }
  | { type: 'custom-cli'; config: CustomCliConfig };

export type AccessPointType = 'managed' | 'direct';

export interface AccessPointDetailPanelProps {
  open: boolean;
  onClose: () => void;
  data: SelectedItem | null;
  // 托管站点相关数据
  siteResult?: DetectionResult;
  allAccounts?: AccountInfo[]; // 该站点的所有账号
  apiKeys?: any[];
  userGroups?: Record<string, { desc: string; ratio: number }>;
  modelPricing?: ModelPricingData | null;
  groups?: SiteGroup[];
  // 全局确认弹窗回调（供内嵌编辑器使用，替代嵌套 ConfirmDialog/AppModal）
  showDialog?: (options: {
    type?: 'confirm' | 'warning';
    title?: string;
    message: string;
    confirmText?: string;
    cancelText?: string;
  }) => Promise<boolean>;
  // 回调
  onAddAccount?: () => void;
  onDeleteAccount?: (accountId: string) => void | Promise<void>;
  onToggleGroupFilter?: (siteName: string, groupName: string | null) => void;
  onModelSearchChange?: (siteName: string, search: string) => void;
  onCopyToClipboard?: (text: string, label: string) => void;
  onOpenCreateTokenDialog?: (site: SiteConfig) => void;
  onRefreshToken?: (site: SiteConfig, token: any, index: number) => void;
  onDeleteToken?: (site: SiteConfig, token: any, index: number) => void;
  onSaveSiteMeta?: (siteId: string, updates: SiteMetaUpdates) => void | Promise<void>;
  onSaveAccount?: (
    accountId: string,
    updates: Partial<
      Pick<
        AccountInfo,
        | 'account_name'
        | 'user_id'
        | 'access_token'
        | 'auto_refresh'
        | 'auto_refresh_interval'
        | 'routeTargetProtocol'
        | 'routeTargetProtocolNeedsConfirmation'
        | 'routeAuthScheme'
        | 'supportedProtocols'
      >
    >
  ) => void | Promise<void>;
  onLoadBrowserProfileOptions?: (
    siteId: string,
    accountId: string
  ) => Promise<AccountBrowserProfileOptions>;
  onBindBrowserProfile?: (
    siteId: string,
    accountId: string,
    optionId: BrowserProfileOptionId
  ) => void | Promise<void>;
  onRefreshAccountInfo?: (site: SiteConfig, accountId: string) => void | Promise<void>;
  onDeleteDirectConfig?: (config: CustomCliConfig) => void;
  onUpdateAnyRouterUserHash?: (accountId: string, userHash: string) => void | Promise<void>;
  onConfigChanged?: () => void | Promise<void>;
}

type TabId = 'info' | 'resources' | 'test';

const TAB_META: Record<TabId, { id: TabId; label: string; icon: React.ComponentType<any> }> = {
  info: { id: 'info', label: '站点信息', icon: Info },
  resources: { id: 'resources', label: '模型 & 资源', icon: Box },
  test: { id: 'test', label: '测试', icon: FlaskConical },
};

function InfoField({
  label,
  value,
  mono = false,
  tone = 'primary',
  className,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  tone?: 'primary' | 'secondary' | 'accent' | 'warning';
  className?: string;
}) {
  const toneClass =
    tone === 'accent'
      ? 'text-[var(--accent-strong)]'
      : tone === 'warning'
        ? 'text-[var(--warning)]'
        : tone === 'secondary'
          ? 'text-[var(--text-secondary)]'
          : 'text-[var(--text-primary)]';

  return (
    <div className={`min-w-0 ${className ?? ''}`}>
      <div className="text-xs text-[var(--text-secondary)]">{label}</div>
      <div className={`mt-1 truncate text-sm font-medium ${toneClass} ${mono ? 'font-mono' : ''}`}>
        {value}
      </div>
    </div>
  );
}

function CopyInlineButton({
  title,
  onClick,
  children,
}: {
  title: string;
  onClick: () => void;
  children?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-3)] hover:text-[var(--text-primary)]"
      title={title}
      aria-label={title}
    >
      {children ?? <Copy className="h-3.5 w-3.5" />}
    </button>
  );
}

interface ManagedSiteDraft {
  name: string;
  url: string;
  site_type: SiteType;
  group: string;
  extra_links: string;
  force_enable_checkin: boolean;
}

function buildManagedSiteDraft(
  site: SiteConfig | null | undefined,
  defaultGroupId: string
): ManagedSiteDraft {
  return {
    name: site?.name ?? '',
    url: site?.url ?? '',
    site_type: site?.site_type || DEFAULT_SITE_TYPE,
    group: site?.group || defaultGroupId,
    extra_links: site?.extra_links ?? '',
    force_enable_checkin: Boolean(site?.force_enable_checkin),
  };
}

interface ManagedAccountDraft {
  account_name: string;
  user_id: string;
  access_token: string;
  auto_refresh: boolean;
  auto_refresh_interval: number;
  routeTargetProtocol: CliTargetProtocol;
  routeTargetProtocolNeedsConfirmation: boolean;
  routeAuthScheme?: RouteAuthScheme;
  supportedProtocols?: CliUpstreamProtocol[];
}

function buildManagedAccountDraft(
  account: AccountInfo | null,
  site?: SiteConfig | null
): ManagedAccountDraft {
  return {
    account_name: account?.account_name ?? '',
    user_id: account?.user_id ?? '',
    access_token: account?.access_token ?? '',
    auto_refresh: account?.auto_refresh ?? site?.auto_refresh ?? false,
    auto_refresh_interval: Math.max(
      15,
      account?.auto_refresh_interval ?? site?.auto_refresh_interval ?? 30
    ),
    routeTargetProtocol: normalizeCliTargetProtocol(account?.routeTargetProtocol),
    routeTargetProtocolNeedsConfirmation: Boolean(account?.routeTargetProtocolNeedsConfirmation),
    routeAuthScheme: account?.routeAuthScheme,
    supportedProtocols: normalizeCliUpstreamProtocolsWithDefault(account?.supportedProtocols),
  };
}

function formatBrowserProfileLabel(account: AccountInfo | null): string {
  if (!account) {
    return '未绑定浏览器';
  }

  if (account.auth_source === 'main_profile') {
    return account.automation_slot === 0 ? '应用内置浏览器' : '主浏览器 Profile';
  }

  if (account.auth_source === 'manual') {
    return '手动添加账户无绑定浏览器';
  }

  const normalizedPath = account.browser_profile_path?.replace(/\\/g, '/');
  const profileLeaf = normalizedPath?.split('/').filter(Boolean).pop() ?? '';
  const sharedSlotMatch = profileLeaf.match(/(?:^|-)slot-(\d+)$/i);
  const legacySlotMatch =
    profileLeaf.match(/(?:^|[-_])profile[-_]?(\d+)$/i) ?? profileLeaf.match(/(\d+)$/);
  const physicalSlot = sharedSlotMatch?.[1] ? Number.parseInt(sharedSlotMatch[1], 10) : null;
  const browserNumber =
    physicalSlot !== null && physicalSlot >= 2
      ? physicalSlot - 1
      : legacySlotMatch?.[1]
        ? Number.parseInt(legacySlotMatch[1], 10)
        : null;
  const isolatedProfileLabel = browserNumber ? `隔离浏览器 ${browserNumber}` : '隔离浏览器';

  if (account.auth_source === 'isolated_profile') {
    return isolatedProfileLabel;
  }

  if (account.auth_source === 'browser') {
    return account.browser_profile_path ? isolatedProfileLabel : '浏览器登录';
  }

  return account.browser_profile_path ? isolatedProfileLabel : '未绑定浏览器';
}

export function AccessPointDetailPanel({
  open,
  onClose,
  data,
  siteResult,
  allAccounts = [],
  apiKeys = [],
  userGroups = {},
  modelPricing,
  groups = [],
  showDialog,
  onAddAccount,
  onDeleteAccount,
  onToggleGroupFilter,
  onModelSearchChange,
  onCopyToClipboard,
  onOpenCreateTokenDialog,
  onRefreshToken,
  onDeleteToken,
  onSaveSiteMeta,
  onSaveAccount,
  onLoadBrowserProfileOptions,
  onBindBrowserProfile,
  onRefreshAccountInfo,
  onDeleteDirectConfig,
  onUpdateAnyRouterUserHash,
  onConfigChanged,
}: AccessPointDetailPanelProps) {
  const directIdentityFormId = 'direct-config-identity-form';
  // activeTab 持久化到 localStorage
  const [activeTab, setActiveTab] = useState<TabId>(() => {
    const saved = localStorage.getItem('panel-active-tab');
    return (saved as TabId) || 'info';
  });

  const [selectedGroup, setSelectedGroup] = useState<string | null>(null);
  const [modelSearch, setModelSearch] = useState<string>('');
  const [showTokens, setShowTokens] = useState<Record<string, boolean>>({});
  const [selectedModels, setSelectedModels] = useState<Set<string>>(new Set());
  const [showAccessToken, setShowAccessToken] = useState(false);
  const defaultGroupId =
    groups.find(group => group.id === 'default')?.id || groups[0]?.id || 'default';
  const managedGroups = groups.length > 0 ? groups : [{ id: defaultGroupId, name: '默认分组' }];
  const [managedSiteDraft, setManagedSiteDraft] = useState<ManagedSiteDraft>(() =>
    buildManagedSiteDraft(null, defaultGroupId)
  );
  const [managedAccountDraft, setManagedAccountDraft] = useState<ManagedAccountDraft>(() =>
    buildManagedAccountDraft(null)
  );
  const [savingManagedAccount, setSavingManagedAccount] = useState(false);
  const [managedInfoError, setManagedInfoError] = useState('');
  const [refreshingAccountInfo, setRefreshingAccountInfo] = useState(false);
  const [browserProfileSelection, setBrowserProfileSelection] =
    useState<AccountBrowserProfileOptions | null>(null);
  const [selectedBrowserProfileId, setSelectedBrowserProfileId] =
    useState<BrowserProfileOptionId>('manual');
  const [loadingBrowserProfiles, setLoadingBrowserProfiles] = useState(false);
  const [browserProfileError, setBrowserProfileError] = useState('');
  const [directIdentityDirty, setDirectIdentityDirty] = useState(false);
  const [localApiKeys, setLocalApiKeys] = useState<LocalApiKeyView[]>([]);
  const [localKeyDraft, setLocalKeyDraft] = useState<LocalApiKeyDraft>(EMPTY_LOCAL_KEY_DRAFT);
  const [editingLocalKeyId, setEditingLocalKeyId] = useState<string | null>(null);
  const [showLocalKeyForm, setShowLocalKeyForm] = useState(false);
  const [savingLocalKey, setSavingLocalKey] = useState(false);
  const [revealedLocalKeys, setRevealedLocalKeys] = useState<Record<string, string>>({});
  const [refreshingLocalKeyId, setRefreshingLocalKeyId] = useState<string | null>(null);
  const localModelProjection = useMemo(() => {
    const models = siteResult?.modelsOnly
      ? siteResult.models
      : Array.from(
          new Set([...(siteResult?.models || []), ...localApiKeys.flatMap(item => item.models)])
        );
    const pricingData = { ...(modelPricing?.data || {}) };
    const projectedUserGroups = { ...userGroups };
    for (const item of localApiKeys) {
      const group = normalizeCircledGroupLabel(item.group);
      if (!group) continue;
      projectedUserGroups[group] ??= { desc: '本地 API Key 分组', ratio: item.groupMultiplier };
      for (const model of item.models) {
        const existing = pricingData[model] || {};
        pricingData[model] = {
          ...existing,
          enable_groups: Array.from(new Set([...(existing.enable_groups || []), group])),
        };
      }
    }
    return {
      siteResult: siteResult ? { ...siteResult, models } : { models },
      modelPricing: { ...(modelPricing || {}), data: pricingData },
      userGroups: projectedUserGroups,
    };
  }, [localApiKeys, modelPricing, siteResult, userGroups]);

  const localKeyGroupEntries = useMemo(
    () => Object.entries(localModelProjection.userGroups),
    [localModelProjection.userGroups]
  );
  const draftGroupMissingFromOptions =
    !!localKeyDraft.group &&
    !localKeyGroupEntries.some(([groupName]) => groupName === localKeyDraft.group);

  // 持久化 activeTab
  useEffect(() => {
    localStorage.setItem('panel-active-tab', activeTab);
  }, [activeTab]);

  const isManagedSite = data?.type === 'managed';
  const isDirectConfig = data?.type === 'custom-cli';

  // 获取站点/配置基础信息
  const { title } = useMemo(() => {
    if (!data) return { title: '' };

    if (data.type === 'managed') {
      return {
        title: data.site.name,
      };
    } else {
      return {
        title: data.config.name || '未命名配置',
      };
    }
  }, [data]);

  const currentAccount = useMemo(() => {
    if (!data || data.type !== 'managed') return null;
    return data.account;
  }, [data]);
  const selectedItemKey = useMemo(() => {
    if (!data) return null;
    if (data.type === 'custom-cli') {
      return `custom-cli:${data.config.id}`;
    }
    return `managed:${data.site.id}:${data.account?.id ?? 'site'}`;
  }, [data]);
  const previousOpenRef = useRef(false);
  const previousSelectedItemKeyRef = useRef<string | null>(null);
  const shouldShowAnyRouterConfig =
    data?.type === 'managed' &&
    currentAccount !== null &&
    (isAnyRouterSite(data.site.name) || Boolean(currentAccount.anyRouterConfig));

  const maskedAccessToken = useMemo(() => {
    const token = managedAccountDraft.access_token;
    if (!token) return '';

    return token.length <= 16
      ? `${token.slice(0, 4)}****${token.slice(-4)}`
      : `${token.slice(0, 8)}****${token.slice(-8)}`;
  }, [managedAccountDraft.access_token]);

  const savedManagedSiteDraft = useMemo(
    () => buildManagedSiteDraft(data?.type === 'managed' ? data.site : null, defaultGroupId),
    [data, defaultGroupId]
  );

  const savedManagedAccountDraft = useMemo(
    () => buildManagedAccountDraft(currentAccount, data?.type === 'managed' ? data.site : null),
    [currentAccount, data]
  );

  const isManagedSiteMetaDirty =
    data?.type === 'managed' &&
    ((managedSiteDraft.name.trim() || data.site.name) !== savedManagedSiteDraft.name ||
      managedSiteDraft.url !== savedManagedSiteDraft.url ||
      managedSiteDraft.site_type !== savedManagedSiteDraft.site_type ||
      managedSiteDraft.group !== savedManagedSiteDraft.group ||
      managedSiteDraft.extra_links !== savedManagedSiteDraft.extra_links ||
      managedSiteDraft.force_enable_checkin !== savedManagedSiteDraft.force_enable_checkin);

  const isManagedAccountFieldsDirty =
    currentAccount !== null &&
    (managedAccountDraft.account_name !== savedManagedAccountDraft.account_name ||
      managedAccountDraft.user_id !== savedManagedAccountDraft.user_id ||
      managedAccountDraft.access_token !== savedManagedAccountDraft.access_token ||
      managedAccountDraft.auto_refresh !== savedManagedAccountDraft.auto_refresh ||
      managedAccountDraft.auto_refresh_interval !==
        savedManagedAccountDraft.auto_refresh_interval ||
      managedAccountDraft.routeTargetProtocol !== savedManagedAccountDraft.routeTargetProtocol ||
      managedAccountDraft.routeTargetProtocolNeedsConfirmation !==
        savedManagedAccountDraft.routeTargetProtocolNeedsConfirmation ||
      managedAccountDraft.routeAuthScheme !== savedManagedAccountDraft.routeAuthScheme ||
      JSON.stringify(managedAccountDraft.supportedProtocols ?? undefined) !==
        JSON.stringify(savedManagedAccountDraft.supportedProtocols ?? undefined));
  const isBrowserProfileDirty =
    browserProfileSelection !== null &&
    selectedBrowserProfileId !== browserProfileSelection.selectedId;
  const isManagedAccountDirty = isManagedAccountFieldsDirty || isBrowserProfileDirty;

  const otherAccounts = useMemo(() => {
    if (!data || data.type !== 'managed') return [];
    return allAccounts.filter(a => a.id !== data.account?.id);
  }, [data, allAccounts]);

  const currentAccountProfileLabel = useMemo(
    () => formatBrowserProfileLabel(currentAccount),
    [currentAccount]
  );

  // 托管站点和直连配置共享同一组详情页。
  const visibleTabs = useMemo(() => {
    return [TAB_META.info, TAB_META.resources, TAB_META.test];
  }, []);

  // 打开面板或切换接入点时重置为 Tab1；同一接入点保存刷新时保留当前 Tab。
  useEffect(() => {
    const openedNow = open && !previousOpenRef.current;
    const selectedItemChanged = open && selectedItemKey !== previousSelectedItemKeyRef.current;

    if (openedNow || selectedItemChanged) {
      setActiveTab('info');
    }

    if (open) {
      setManagedSiteDraft(
        buildManagedSiteDraft(data?.type === 'managed' ? data.site : null, defaultGroupId)
      );
      setManagedAccountDraft(
        buildManagedAccountDraft(currentAccount, data?.type === 'managed' ? data.site : null)
      );
      setShowAccessToken(false);
      setManagedInfoError('');
      setDirectIdentityDirty(false);
    }

    previousOpenRef.current = open;
    previousSelectedItemKeyRef.current = selectedItemKey;
  }, [currentAccount, data, defaultGroupId, open, selectedItemKey]);

  useEffect(() => {
    const siteId = data?.type === 'managed' ? data.site.id : undefined;
    const accountId = currentAccount?.id;
    if (!open || !siteId || !accountId || !onLoadBrowserProfileOptions) {
      setBrowserProfileSelection(null);
      setBrowserProfileError('');
      return;
    }

    let cancelled = false;
    setLoadingBrowserProfiles(true);
    setBrowserProfileError('');
    void onLoadBrowserProfileOptions(siteId, accountId)
      .then(selection => {
        if (cancelled) return;
        setBrowserProfileSelection(selection);
        setSelectedBrowserProfileId(selection.selectedId);
      })
      .catch(error => {
        if (cancelled) return;
        setBrowserProfileSelection(null);
        setBrowserProfileError(error instanceof Error ? error.message : '加载浏览器 Profile 失败');
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingBrowserProfiles(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [currentAccount?.id, data, onLoadBrowserProfileOptions, open]);

  useEffect(() => {
    setLocalApiKeys([]);
    setRevealedLocalKeys({});
    setLocalKeyDraft(EMPTY_LOCAL_KEY_DRAFT);
    setEditingLocalKeyId(null);
    setShowLocalKeyForm(false);
    if (!open || data?.type !== 'managed' || !currentAccount?.id) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await window.electronAPI.token?.listLocalApiKeys?.(currentAccount.id);
        if (cancelled || !response) return;
        if (!response.success) throw new Error(response.error || '加载本地 API Key 失败');
        setLocalApiKeys(response.data || []);
      } catch (error) {
        if (!cancelled)
          toast.error(error instanceof Error ? error.message : '加载本地 API Key 失败');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentAccount?.id, data?.type, open]);

  const notifyLocalKeysChanged = useCallback(async () => {
    try {
      await onConfigChanged?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '刷新配置失败');
    }
  }, [onConfigChanged]);

  const saveLocalApiKey = useCallback(async () => {
    if (!currentAccount?.id || savingLocalKey) return;
    const input = {
      name: localKeyDraft.name,
      key: localKeyDraft.key,
      group: localKeyDraft.group,
      groupMultiplier: Number(localKeyDraft.groupMultiplier) || 1,
    };
    setSavingLocalKey(true);
    try {
      const response = editingLocalKeyId
        ? await window.electronAPI.token?.updateLocalApiKey?.(
            currentAccount.id,
            editingLocalKeyId,
            input
          )
        : await window.electronAPI.token?.addLocalApiKey?.(currentAccount.id, input);
      if (!response?.success) throw new Error(response?.error || '保存本地 API Key 失败');
      setLocalApiKeys(response.data || []);
      setRevealedLocalKeys({});
      setLocalKeyDraft(EMPTY_LOCAL_KEY_DRAFT);
      setEditingLocalKeyId(null);
      setShowLocalKeyForm(false);
      await notifyLocalKeysChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存本地 API Key 失败');
    } finally {
      setSavingLocalKey(false);
    }
  }, [
    currentAccount?.id,
    editingLocalKeyId,
    localKeyDraft,
    notifyLocalKeysChanged,
    savingLocalKey,
  ]);

  const readLocalApiKey = useCallback(
    async (keyId: string) => {
      if (!currentAccount?.id) throw new Error('未选择账户');
      const response = await window.electronAPI.token?.revealLocalApiKey?.(
        currentAccount.id,
        keyId
      );
      if (!response?.success || !response.data)
        throw new Error(response?.error || '读取本地 API Key 失败');
      return response.data;
    },
    [currentAccount?.id]
  );

  const revealLocalApiKey = useCallback(
    async (keyId: string) => {
      if (!currentAccount?.id) return;
      if (revealedLocalKeys[keyId]) {
        setRevealedLocalKeys(previous => {
          const next = { ...previous };
          delete next[keyId];
          return next;
        });
        return;
      }
      try {
        const key = await readLocalApiKey(keyId);
        setRevealedLocalKeys(previous => ({ ...previous, [keyId]: key }));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '读取本地 API Key 失败');
      }
    },
    [currentAccount?.id, readLocalApiKey, revealedLocalKeys]
  );

  const copyLocalApiKey = useCallback(
    async (item: LocalApiKeyView) => {
      try {
        onCopyToClipboard?.(await readLocalApiKey(item.id), `API Key: ${item.name}`);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '复制本地 API Key 失败');
      }
    },
    [onCopyToClipboard, readLocalApiKey]
  );

  const editLocalApiKey = useCallback(
    async (item: LocalApiKeyView) => {
      try {
        const key = await readLocalApiKey(item.id);
        setEditingLocalKeyId(item.id);
        setLocalKeyDraft({
          name: item.name,
          key,
          group: normalizeCircledGroupLabel(item.group),
          groupMultiplier: String(item.groupMultiplier),
        });
        setShowLocalKeyForm(true);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '读取本地 API Key 失败');
      }
    },
    [readLocalApiKey]
  );

  const deleteLocalApiKey = useCallback(
    async (keyId: string) => {
      if (!currentAccount?.id) return;
      try {
        const response = await window.electronAPI.token?.deleteLocalApiKey?.(
          currentAccount.id,
          keyId
        );
        if (!response?.success) throw new Error(response?.error || '删除本地 API Key 失败');
        setLocalApiKeys(response.data || []);
        setRevealedLocalKeys({});
        if (editingLocalKeyId === keyId) {
          setEditingLocalKeyId(null);
          setShowLocalKeyForm(false);
        }
        await notifyLocalKeysChanged();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '删除本地 API Key 失败');
      }
    },
    [currentAccount?.id, editingLocalKeyId, notifyLocalKeysChanged]
  );

  const refreshLocalApiKey = useCallback(
    async (keyId: string) => {
      if (!currentAccount?.id || data?.type !== 'managed') return;
      setRefreshingLocalKeyId(keyId);
      try {
        const response = await window.electronAPI.token?.refreshLocalApiKeys?.(
          currentAccount.id,
          data.site.url,
          keyId
        );
        if (!response?.success) throw new Error(response?.error || '刷新本地 API Key 模型失败');
        setLocalApiKeys(response.data?.keys || []);
        const failed = response.data?.results.find(
          (result: { success: boolean; error?: string }) => !result.success
        );
        if (failed) throw new Error(failed.error || '刷新本地 API Key 模型失败');
        await notifyLocalKeysChanged();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '刷新本地 API Key 模型失败');
      } finally {
        setRefreshingLocalKeyId(null);
      }
    },
    [currentAccount?.id, data, notifyLocalKeysChanged]
  );

  const updateManagedSiteDraft = useCallback(
    <K extends keyof ManagedSiteDraft>(key: K, value: ManagedSiteDraft[K]) => {
      setManagedSiteDraft(prev => ({ ...prev, [key]: value }));
    },
    []
  );

  const updateManagedAccountDraft = useCallback(
    <K extends keyof ManagedAccountDraft>(key: K, value: ManagedAccountDraft[K]) => {
      setManagedAccountDraft(prev => ({ ...prev, [key]: value }));
    },
    []
  );

  const handleSaveManagedInfo = useCallback(async () => {
    if (data?.type !== 'managed') return;

    const normalizedInterval = Math.max(
      15,
      Math.round(Number(managedAccountDraft.auto_refresh_interval) || 30)
    );
    const accountUpdates = currentAccount
      ? {
          account_name: managedAccountDraft.account_name.trim() || currentAccount.account_name,
          user_id: managedAccountDraft.user_id.trim(),
          access_token: managedAccountDraft.access_token,
          ...(managedAccountDraft.auto_refresh !== savedManagedAccountDraft.auto_refresh
            ? { auto_refresh: managedAccountDraft.auto_refresh }
            : {}),
          ...(normalizedInterval !== savedManagedAccountDraft.auto_refresh_interval
            ? { auto_refresh_interval: normalizedInterval }
            : {}),
          routeTargetProtocol: managedAccountDraft.routeTargetProtocol,
          routeTargetProtocolNeedsConfirmation: false,
          routeAuthScheme: managedAccountDraft.routeAuthScheme,
          supportedProtocols: managedAccountDraft.supportedProtocols,
        }
      : null;
    const normalizedSiteDraft: ManagedSiteDraft = {
      ...managedSiteDraft,
      name: managedSiteDraft.name.trim() || data.site.name,
      url: managedSiteDraft.url.trim(),
      extra_links: managedSiteDraft.extra_links.trim(),
    };

    setSavingManagedAccount(true);
    setManagedInfoError('');
    try {
      if (isManagedSiteMetaDirty && data.site.id && onSaveSiteMeta) {
        const changes = Object.fromEntries(
          SITE_META_FIELDS.filter(
            key => normalizedSiteDraft[key] !== savedManagedSiteDraft[key]
          ).map(key => [
            key,
            key === 'extra_links'
              ? normalizedSiteDraft[key] || undefined
              : normalizedSiteDraft[key],
          ])
        );
        if (Object.keys(changes).length) await onSaveSiteMeta(data.site.id, changes);
        else setManagedSiteDraft(normalizedSiteDraft);
      }
      if (currentAccount && data.site.id && isBrowserProfileDirty && onBindBrowserProfile) {
        await onBindBrowserProfile(data.site.id, currentAccount.id, selectedBrowserProfileId);
        setBrowserProfileSelection(prev =>
          prev ? { ...prev, selectedId: selectedBrowserProfileId } : prev
        );
      }
      if (currentAccount && accountUpdates && isManagedAccountFieldsDirty && onSaveAccount) {
        await onSaveAccount(currentAccount.id, accountUpdates);
        setManagedAccountDraft(previous => ({ ...previous, ...accountUpdates }));
      }
    } catch (error) {
      setManagedInfoError(error instanceof Error ? error.message : '保存站点信息失败');
    } finally {
      setSavingManagedAccount(false);
    }
  }, [
    currentAccount,
    data,
    isBrowserProfileDirty,
    isManagedAccountFieldsDirty,
    isManagedSiteMetaDirty,
    managedAccountDraft,
    managedSiteDraft,
    onBindBrowserProfile,
    onSaveAccount,
    onSaveSiteMeta,
    savedManagedAccountDraft,
    savedManagedSiteDraft,
    selectedBrowserProfileId,
  ]);

  const handleRefreshAccountInfo = useCallback(async () => {
    if (data?.type !== 'managed' || !currentAccount || !onRefreshAccountInfo) return;

    setRefreshingAccountInfo(true);
    setManagedInfoError('');
    try {
      await onRefreshAccountInfo(data.site, currentAccount.id);
    } catch (error) {
      setManagedInfoError(error instanceof Error ? error.message : '刷新账户信息失败');
    } finally {
      setRefreshingAccountInfo(false);
    }
  }, [currentAccount, data, onRefreshAccountInfo]);

  const handleToggleGroupFilter = useCallback(
    (siteName: string, groupName: string | null) => {
      setSelectedGroup(prev => (prev === groupName ? null : groupName));
      onToggleGroupFilter?.(siteName, groupName);
    },
    [onToggleGroupFilter]
  );

  const handleModelSearchChange = useCallback(
    (siteName: string, search: string) => {
      setModelSearch(search);
      onModelSearchChange?.(siteName, search);
    },
    [onModelSearchChange]
  );

  const handleToggleTokenVisibility = useCallback((key: string) => {
    setShowTokens(prev => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleToggleModelSelection = useCallback((model: string) => {
    setSelectedModels(prev => {
      const next = new Set(prev);
      if (next.has(model)) {
        next.delete(model);
      } else {
        next.add(model);
      }
      return next;
    });
  }, []);

  const handleCopySelectedModels = useCallback(() => {
    if (selectedModels.size === 0) return;
    const modelsText = Array.from(selectedModels).join(',');
    onCopyToClipboard?.(modelsText, '已选模型');
  }, [selectedModels, onCopyToClipboard]);

  const handleClearSelectedModels = useCallback(() => {
    setSelectedModels(new Set());
  }, []);

  return (
    <OverlayDrawer
      isOpen={open}
      onClose={onClose}
      widthClassName="max-w-[720px]"
      placement="end"
      contentClassName="flex flex-col overflow-hidden"
      title={title}
      titleIcon={
        <div
          className={`flex h-8 w-8 items-center justify-center rounded-[var(--radius-md)] ${
            isManagedSite
              ? 'bg-[var(--surface-3)] text-[var(--text-secondary)]'
              : 'bg-[var(--accent-soft)] text-[var(--accent-strong)]'
          }`}
        >
          {isManagedSite ? '站' : '直'}
        </div>
      }
    >
      {/* Tab 切换 */}
      <div className="mb-4 flex shrink-0 items-center gap-1 border-b border-[var(--line-soft)]">
        {visibleTabs.map(tab => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`flex items-center gap-2 border-b-2 px-4 py-2 text-sm font-medium transition-colors ${
                isActive
                  ? 'border-[var(--accent)] text-[var(--accent)]'
                  : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Icon className="h-4 w-4" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 内容 */}
      <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        {/* Tab1: 站点信息 */}
        {activeTab === 'info' && (
          <AccessPointResourceShell
            testId={isManagedSite ? 'managed-tab1-content' : 'direct-tab1-content'}
          >
            {isManagedSite && data.type === 'managed' && (
              <section className="space-y-0.5">
                <AccessPointResourceSectionHeader
                  title="站点与账户"
                  actions={
                    <AppButton variant="secondary" size="sm" onClick={onAddAccount}>
                      <Plus className="h-4 w-4" />
                      添加账户
                    </AppButton>
                  }
                />

                {currentAccount ? (
                  <div className="space-y-3 pt-3">
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                      <div>
                        <label className={accessPointFormFieldLabelClass}>站点类型</label>
                        <select
                          aria-label="站点类型"
                          value={managedSiteDraft.site_type}
                          onChange={event =>
                            updateManagedSiteDraft('site_type', event.target.value as SiteType)
                          }
                          className={accessPointFormInputClass}
                        >
                          {SITE_TYPES.map(siteType => (
                            <option key={siteType} value={siteType}>
                              {SITE_TYPE_LABELS[siteType]}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className={accessPointFormFieldLabelClass}>分组</label>
                        <select
                          aria-label="分组"
                          value={managedSiteDraft.group}
                          onChange={event => updateManagedSiteDraft('group', event.target.value)}
                          className={accessPointFormInputClass}
                        >
                          {managedGroups.map(group => (
                            <option key={group.id} value={group.id}>
                              {group.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      {onLoadBrowserProfileOptions ? (
                        <div>
                          <label className={accessPointFormFieldLabelClass}>浏览器 Profile</label>
                          <select
                            aria-label="浏览器 Profile"
                            value={browserProfileSelection ? selectedBrowserProfileId : ''}
                            onChange={event =>
                              setSelectedBrowserProfileId(
                                event.target.value as BrowserProfileOptionId
                              )
                            }
                            disabled={loadingBrowserProfiles || !browserProfileSelection}
                            className={`${accessPointFormInputClass} disabled:cursor-not-allowed disabled:opacity-60`}
                          >
                            {!browserProfileSelection && (
                              <option value="">
                                {loadingBrowserProfiles
                                  ? '正在加载...'
                                  : currentAccountProfileLabel}
                              </option>
                            )}
                            {browserProfileSelection?.options.map(option => (
                              <option key={option.id} value={option.id} disabled={option.disabled}>
                                {option.label}
                                {option.disabledReason ? `（${option.disabledReason}）` : ''}
                              </option>
                            ))}
                          </select>
                          {browserProfileError && (
                            <p className="mt-1 text-xs text-[var(--danger)]">
                              {browserProfileError}
                            </p>
                          )}
                        </div>
                      ) : (
                        <InfoField label="浏览器 Profile" value={currentAccountProfileLabel} />
                      )}
                    </div>

                    <div className="mt-3 grid grid-cols-1 gap-3 border-t border-[var(--line-soft)] pt-3 md:grid-cols-2">
                      <div>
                        <label className={accessPointFormFieldLabelClass}>站点名称</label>
                        <input
                          type="text"
                          aria-label="站点名称"
                          value={managedSiteDraft.name}
                          onChange={event => updateManagedSiteDraft('name', event.target.value)}
                          placeholder="站点名称"
                          className={accessPointFormInputClass}
                        />
                      </div>
                      <div>
                        <label className={accessPointFormFieldLabelClass}>站点 URL</label>
                        <div className="flex min-w-0 items-center gap-2 rounded-[var(--radius-md)] border border-[var(--line-soft)] bg-[var(--surface-1)] px-3 py-2">
                          <Link className="h-4 w-4 flex-shrink-0 text-[var(--text-secondary)]" />
                          <input
                            type="url"
                            aria-label="站点 URL"
                            value={managedSiteDraft.url}
                            onChange={event => updateManagedSiteDraft('url', event.target.value)}
                            placeholder="https://..."
                            className="min-w-0 flex-1 bg-transparent font-mono text-xs text-[var(--accent-strong)] outline-none placeholder:text-[var(--text-tertiary)]"
                          />
                          <CopyInlineButton
                            title="复制 URL"
                            onClick={() => onCopyToClipboard?.(managedSiteDraft.url, 'URL')}
                          />
                        </div>
                      </div>
                      <div>
                        <label className={accessPointFormFieldLabelClass}>加油站链接</label>
                        <input
                          type="url"
                          aria-label="加油站链接"
                          value={managedSiteDraft.extra_links}
                          onChange={event =>
                            updateManagedSiteDraft('extra_links', event.target.value)
                          }
                          placeholder="https://..."
                          className={accessPointFormInputClass}
                        />
                      </div>
                      <div>
                        <label className={accessPointFormFieldLabelClass}>账户名</label>
                        <input
                          type="text"
                          value={managedAccountDraft.account_name}
                          onChange={event =>
                            updateManagedAccountDraft('account_name', event.target.value)
                          }
                          className={accessPointFormInputClass}
                        />
                      </div>
                      <div>
                        <label className={accessPointFormFieldLabelClass}>User ID</label>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={managedAccountDraft.user_id}
                            onChange={event =>
                              updateManagedAccountDraft('user_id', event.target.value)
                            }
                            className={`min-w-0 flex-1 ${accessPointFormInputClass}`}
                          />
                          <CopyInlineButton
                            title="复制 User ID"
                            onClick={() =>
                              onCopyToClipboard?.(managedAccountDraft.user_id, 'User ID')
                            }
                          />
                        </div>
                      </div>
                      <div>
                        <label className={accessPointFormFieldLabelClass}>Access Token</label>
                        <div className="flex items-center gap-2">
                          <div className="relative min-w-0 flex-1">
                            <Key className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-tertiary)]" />
                            <input
                              type={showAccessToken ? 'text' : 'password'}
                              value={managedAccountDraft.access_token}
                              onChange={event =>
                                updateManagedAccountDraft('access_token', event.target.value)
                              }
                              placeholder={maskedAccessToken || 'Access Token'}
                              className={`h-8 w-full rounded-[var(--radius-md)] border border-[var(--line-soft)] bg-[var(--surface-1)] pl-8 pr-2.5 font-mono text-xs text-[var(--text-primary)] transition-colors focus:border-transparent focus:ring-1 focus:ring-[var(--accent)]`}
                            />
                          </div>
                          <CopyInlineButton
                            title={showAccessToken ? '隐藏 Token' : '显示 Token'}
                            onClick={() => setShowAccessToken(prev => !prev)}
                          >
                            {showAccessToken ? (
                              <EyeOff className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                          </CopyInlineButton>
                          <CopyInlineButton
                            title="复制 Access Token"
                            onClick={() =>
                              onCopyToClipboard?.(managedAccountDraft.access_token, 'Access Token')
                            }
                          />
                        </div>
                      </div>
                      <div>
                        <label className={accessPointFormFieldLabelClass}>路由上游协议</label>
                        <select
                          aria-label="路由上游协议"
                          value={managedAccountDraft.routeTargetProtocol}
                          onChange={event => {
                            updateManagedAccountDraft(
                              'routeTargetProtocol',
                              normalizeCliTargetProtocol(event.target.value)
                            );
                            updateManagedAccountDraft(
                              'routeTargetProtocolNeedsConfirmation',
                              false
                            );
                          }}
                          className={accessPointFormInputClass}
                        >
                          {CLI_TARGET_PROTOCOLS.map(protocol => (
                            <option
                              key={protocol}
                              value={protocol}
                              disabled={
                                protocol !== 'native' &&
                                managedAccountDraft.supportedProtocols !== undefined &&
                                !managedAccountDraft.supportedProtocols.includes(protocol)
                              }
                            >
                              {protocol === 'native'
                                ? '自动 / 原生'
                                : protocol === 'anthropic-messages'
                                  ? 'Anthropic Messages'
                                  : protocol === 'openai-chat-completions'
                                    ? 'OpenAI Chat Completions'
                                    : 'OpenAI Responses'}
                            </option>
                          ))}
                        </select>
                        {managedAccountDraft.routeTargetProtocolNeedsConfirmation ? (
                          <p className="mt-1.5 text-xs text-[var(--warning)]">
                            旧配置存在协议冲突，请确认当前选择后保存。
                          </p>
                        ) : null}
                        {managedAccountDraft.routeTargetProtocol !== 'native' &&
                        managedAccountDraft.supportedProtocols !== undefined &&
                        !managedAccountDraft.supportedProtocols.includes(
                          managedAccountDraft.routeTargetProtocol
                        ) ? (
                          <p className="mt-1.5 text-xs text-[var(--warning)]">
                            当前转换目标不在上游支持协议中；保存新的支持协议或切回自动后路由才会使用该上游。
                          </p>
                        ) : null}
                      </div>
                      <div>
                        <label className={accessPointFormFieldLabelClass}>上游鉴权方式</label>
                        <select
                          aria-label="上游鉴权方式"
                          value={managedAccountDraft.routeAuthScheme ?? ''}
                          onChange={event =>
                            updateManagedAccountDraft(
                              'routeAuthScheme',
                              event.target.value
                                ? (event.target.value as RouteAuthScheme)
                                : undefined
                            )
                          }
                          className={accessPointFormInputClass}
                        >
                          <option value="">自动（按协议）</option>
                          <option value="bearer">Bearer</option>
                          <option value="x-api-key">x-api-key</option>
                        </select>
                      </div>
                      <div className="md:col-span-2">
                        <label className={accessPointFormFieldLabelClass}>上游支持协议</label>
                        <div className="grid gap-2 sm:grid-cols-3">
                          {CLI_UPSTREAM_PROTOCOLS.map(protocol => {
                            const checked =
                              managedAccountDraft.supportedProtocols?.includes(protocol) ?? false;
                            const label =
                              protocol === 'anthropic-messages'
                                ? 'Anthropic Messages'
                                : protocol === 'openai-chat-completions'
                                  ? 'OpenAI Chat Completions'
                                  : 'OpenAI Responses';
                            return (
                              <label
                                key={protocol}
                                className="flex items-center gap-2 rounded-[var(--radius-md)] border border-[var(--line-soft)] bg-[var(--surface-1)] px-3 py-2 text-sm text-[var(--text-secondary)]"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={event => {
                                    const current = new Set(
                                      managedAccountDraft.supportedProtocols ?? []
                                    );
                                    if (event.target.checked) current.add(protocol);
                                    else current.delete(protocol);
                                    const nextProtocols = CLI_UPSTREAM_PROTOCOLS.filter(item =>
                                      current.has(item)
                                    );
                                    if (nextProtocols.length === 0) return;
                                    updateManagedAccountDraft('supportedProtocols', nextProtocols);
                                    if (
                                      managedAccountDraft.routeTargetProtocol !== 'native' &&
                                      nextProtocols.length > 0 &&
                                      !nextProtocols.includes(
                                        managedAccountDraft.routeTargetProtocol
                                      )
                                    ) {
                                      updateManagedAccountDraft('routeTargetProtocol', 'native');
                                      updateManagedAccountDraft(
                                        'routeTargetProtocolNeedsConfirmation',
                                        false
                                      );
                                    }
                                  }}
                                  className="h-4 w-4 rounded border-[var(--line-soft)]"
                                />
                                {label}
                              </label>
                            );
                          })}
                        </div>
                        <p className="mt-1.5 text-xs text-[var(--text-tertiary)]">
                          至少选择一种协议；旧配置默认启用全部三种协议。
                        </p>
                      </div>
                    </div>

                    <div className="mt-3 grid grid-cols-1 gap-3 border-t border-[var(--line-soft)] pt-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_180px]">
                      <div className="flex items-center justify-between gap-3 rounded-[var(--radius-md)] bg-[var(--surface-1)] px-3 py-2">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-[var(--text-secondary)]">
                            启用签到功能
                          </div>
                          <div className="mt-0.5 text-xs text-[var(--text-tertiary)]">
                            保存后按站点生效
                          </div>
                        </div>
                        <AppSwitch
                          checked={managedSiteDraft.force_enable_checkin}
                          onCheckedChange={checked =>
                            updateManagedSiteDraft('force_enable_checkin', checked)
                          }
                          ariaLabel="启用签到功能"
                        />
                      </div>
                      <div className="flex items-center justify-between gap-3 rounded-[var(--radius-md)] bg-[var(--surface-1)] px-3 py-2">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-[var(--text-secondary)]">
                            自动刷新
                          </div>
                          <div className="mt-0.5 text-xs text-[var(--text-tertiary)]">
                            保存后按账户生效
                          </div>
                        </div>
                        <AppSwitch
                          checked={managedAccountDraft.auto_refresh}
                          onCheckedChange={checked =>
                            updateManagedAccountDraft('auto_refresh', checked)
                          }
                          ariaLabel="启用账户自动刷新"
                        />
                      </div>
                      <div>
                        <label className={accessPointFormFieldLabelClass}>间隔分钟</label>
                        <input
                          type="number"
                          min={15}
                          step={1}
                          value={managedAccountDraft.auto_refresh_interval}
                          onChange={event =>
                            updateManagedAccountDraft(
                              'auto_refresh_interval',
                              Math.max(15, Number(event.target.value) || 15)
                            )
                          }
                          disabled={!managedAccountDraft.auto_refresh}
                          className={`${accessPointFormInputClass} disabled:opacity-50`}
                        />
                      </div>
                    </div>

                    {shouldShowAnyRouterConfig && (
                      <div className="mt-3 border-t border-[var(--line-soft)] pt-3">
                        <AnyRouterConfigSection
                          siteId={data.site.id!}
                          accountId={currentAccount.id}
                          userHash={currentAccount.anyRouterConfig?.userHash || ''}
                          onUserHashChange={newHash =>
                            onUpdateAnyRouterUserHash?.(currentAccount.id, newHash)
                          }
                          onConfigChanged={onConfigChanged}
                          variant="inline"
                          showManualHelp={false}
                        />
                      </div>
                    )}

                    {otherAccounts.length > 0 && (
                      <details className="mt-3 border-t border-[var(--line-soft)] pt-3">
                        <summary className="cursor-pointer text-sm font-semibold text-[var(--text-primary)] hover:text-[var(--accent)]">
                          其他账户 ({otherAccounts.length})
                        </summary>
                        <div className="mt-3 divide-y divide-[var(--line-soft)] overflow-hidden rounded-[var(--radius-md)] border border-[var(--line-soft)] bg-[var(--surface-1)]">
                          {otherAccounts.map(account => (
                            <div
                              key={account.id}
                              className="flex items-center justify-between gap-3 px-3 py-2"
                            >
                              <div className="min-w-0">
                                <div className="truncate text-sm font-medium text-[var(--text-primary)]">
                                  {account.account_name}
                                </div>
                                <div className="text-xs text-[var(--text-secondary)]">
                                  {formatBrowserProfileLabel(account)}
                                </div>
                              </div>
                              <AppButton
                                variant="tertiary"
                                size="sm"
                                onClick={() => {
                                  void onDeleteAccount?.(account.id);
                                }}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                删除
                              </AppButton>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line-soft)] pt-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <AppButton
                          variant="tertiary"
                          size="sm"
                          onClick={() => {
                            void onDeleteAccount?.(currentAccount.id);
                          }}
                        >
                          <Trash2 className="h-4 w-4" />
                          删除账户
                        </AppButton>
                        <AppButton
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            void handleRefreshAccountInfo();
                          }}
                          disabled={refreshingAccountInfo || savingManagedAccount}
                        >
                          {refreshingAccountInfo ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <RefreshCw className="h-4 w-4" />
                          )}
                          {refreshingAccountInfo ? '获取中...' : '重新获取站点账户信息'}
                        </AppButton>
                      </div>
                      <AppButton
                        variant={
                          isManagedAccountDirty || isManagedSiteMetaDirty ? 'danger' : 'primary'
                        }
                        size="sm"
                        data-testid="access-point-save-button"
                        data-dirty={
                          isManagedAccountDirty || isManagedSiteMetaDirty ? 'true' : 'false'
                        }
                        onClick={() => {
                          void handleSaveManagedInfo();
                        }}
                        disabled={
                          (!isManagedAccountDirty && !isManagedSiteMetaDirty) ||
                          savingManagedAccount
                        }
                      >
                        <Save className="h-4 w-4" />
                        {savingManagedAccount ? '保存中...' : '保存更改'}
                      </AppButton>
                    </div>
                    {managedInfoError && (
                      <p role="alert" className="text-xs text-[var(--danger)]">
                        {managedInfoError}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="pt-3 text-sm text-[var(--text-secondary)]">
                    该站点还没有账户。添加账户后可管理 API Key、User Hash、自动刷新与端点测试。
                  </div>
                )}
              </section>
            )}

            {isDirectConfig && data.type === 'custom-cli' && (
              <section className="space-y-0.5">
                <AccessPointResourceSectionHeader title="直连配置" />

                <div className="pt-3">
                  <DirectCliConfigEditorContent
                    section="identity"
                    showHeader={false}
                    showSaveAction={false}
                    showModelSummary={false}
                    identityFormId={directIdentityFormId}
                    config={data.config}
                    onSaved={onConfigChanged}
                    onDirtyChange={setDirectIdentityDirty}
                    showDialog={showDialog}
                  />
                </div>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line-soft)] pt-3">
                  <AppButton
                    variant="tertiary"
                    size="sm"
                    onClick={() => onDeleteDirectConfig?.(data.config)}
                  >
                    <Trash2 className="h-4 w-4" />
                    删除配置
                  </AppButton>
                  <AppButton
                    variant={directIdentityDirty ? 'danger' : 'primary'}
                    size="sm"
                    type="submit"
                    form={directIdentityFormId}
                    data-testid="access-point-direct-save-button"
                    data-dirty={directIdentityDirty ? 'true' : 'false'}
                  >
                    <Save className="h-4 w-4" />
                    保存配置
                  </AppButton>
                </div>
              </section>
            )}
          </AccessPointResourceShell>
        )}

        {/* Tab2: 模型 & 资源 */}
        {activeTab === 'resources' && (
          <div>
            {isManagedSite && data.type === 'managed' ? (
              currentAccount ? (
                <AccessPointResourceShell testId="managed-tab2-content">
                  <section className="space-y-0.5">
                    <AccessPointResourceSectionHeader
                      title="本地令牌管理"
                      meta={<> ({localApiKeys.length})</>}
                      actions={
                        <button
                          type="button"
                          className={accessPointResourceActionClass}
                          onClick={() => {
                            setEditingLocalKeyId(null);
                            setLocalKeyDraft(EMPTY_LOCAL_KEY_DRAFT);
                            setShowLocalKeyForm(true);
                          }}
                        >
                          <Plus className="h-3 w-3" />
                          手动添加
                        </button>
                      }
                    />
                    {showLocalKeyForm ? (
                      <div className="grid grid-cols-1 gap-2 rounded-[var(--radius-sm)] border border-[var(--line-soft)] bg-[var(--surface-1)] p-2 md:grid-cols-2">
                        <input
                          aria-label="本地 API Key 名称"
                          value={localKeyDraft.name}
                          onChange={event =>
                            setLocalKeyDraft(previous => ({
                              ...previous,
                              name: event.target.value,
                            }))
                          }
                          placeholder="名称"
                          className="rounded-[var(--radius-md)] border border-[var(--line-soft)] bg-[var(--surface-1)] px-2 py-1.5 text-xs focus:border-transparent focus:ring-1 focus:ring-[var(--accent)]"
                        />
                        {localKeyGroupEntries.length > 0 ? (
                          <select
                            aria-label="本地 API Key 分组"
                            value={localKeyDraft.group}
                            onChange={event =>
                              setLocalKeyDraft(previous => ({
                                ...previous,
                                group: event.target.value,
                              }))
                            }
                            className="rounded-[var(--radius-md)] border border-[var(--line-soft)] bg-[var(--surface-1)] px-2 py-1.5 text-xs text-[var(--text-primary)] focus:border-transparent focus:ring-1 focus:ring-[var(--accent)]"
                          >
                            <option value="">未指定分组</option>
                            {draftGroupMissingFromOptions && (
                              <option value={localKeyDraft.group}>{localKeyDraft.group}</option>
                            )}
                            {localKeyGroupEntries.map(([groupName, groupInfo]) => (
                              <option key={groupName} value={groupName}>
                                {groupName} - {groupInfo.desc} ({groupInfo.ratio}x)
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            aria-label="本地 API Key 分组"
                            value={localKeyDraft.group}
                            onChange={event =>
                              setLocalKeyDraft(previous => ({
                                ...previous,
                                group: event.target.value,
                              }))
                            }
                            onBlur={event =>
                              setLocalKeyDraft(previous => ({
                                ...previous,
                                group: normalizeCircledGroupLabel(event.target.value),
                              }))
                            }
                            placeholder="① 默认分组"
                            className="rounded-[var(--radius-md)] border border-[var(--line-soft)] bg-[var(--surface-1)] px-2 py-1.5 text-xs focus:border-transparent focus:ring-1 focus:ring-[var(--accent)]"
                          />
                        )}
                        <input
                          aria-label="本地 API Key"
                          value={localKeyDraft.key}
                          onChange={event =>
                            setLocalKeyDraft(previous => ({ ...previous, key: event.target.value }))
                          }
                          placeholder="sk-..."
                          className="rounded-[var(--radius-md)] border border-[var(--line-soft)] bg-[var(--surface-1)] px-2 py-1.5 font-mono text-xs focus:border-transparent focus:ring-1 focus:ring-[var(--accent)]"
                        />
                        <input
                          aria-label="本地 API Key 倍率"
                          type="number"
                          min="0.001"
                          step="0.001"
                          value={localKeyDraft.groupMultiplier}
                          onChange={event =>
                            setLocalKeyDraft(previous => ({
                              ...previous,
                              groupMultiplier: event.target.value,
                            }))
                          }
                          className="rounded-[var(--radius-md)] border border-[var(--line-soft)] bg-[var(--surface-1)] px-2 py-1.5 text-xs focus:border-transparent focus:ring-1 focus:ring-[var(--accent)]"
                        />
                        <div className="flex justify-end gap-2 md:col-span-2">
                          <AppButton
                            variant="tertiary"
                            size="sm"
                            onClick={() => setShowLocalKeyForm(false)}
                            disabled={savingLocalKey}
                          >
                            取消
                          </AppButton>
                          <AppButton
                            variant="primary"
                            size="sm"
                            onClick={() => void saveLocalApiKey()}
                            disabled={savingLocalKey}
                          >
                            {savingLocalKey ? '保存中...' : '保存'}
                          </AppButton>
                        </div>
                      </div>
                    ) : null}
                    <div className={accessPointResourceTokenListClass}>
                      {localApiKeys.map(item => {
                        const rawKey = revealedLocalKeys[item.id];
                        return (
                          <div
                            key={item.id}
                            className={accessPointResourceTokenRowClass}
                            data-testid="managed-local-api-key-row"
                          >
                            <span className="w-24 truncate font-semibold">{item.name}</span>
                            <span className="w-24 truncate text-[var(--text-secondary)]">
                              {item.group || '--'}
                            </span>
                            <span className="w-12 text-[var(--text-secondary)]">
                              ×{item.groupMultiplier}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-mono text-[var(--accent-strong)]">
                              {rawKey || item.maskedKey}
                            </span>
                            <span className="text-[var(--text-secondary)]">
                              {item.models.length} 模型
                            </span>
                            <button
                              type="button"
                              onClick={() => void revealLocalApiKey(item.id)}
                              className={accessPointResourceIconActionClass}
                              title={rawKey ? '隐藏' : '显示'}
                              aria-label={rawKey ? '隐藏本地 API Key' : '显示本地 API Key'}
                            >
                              {rawKey ? (
                                <EyeOff className="h-3.5 w-3.5" />
                              ) : (
                                <Eye className="h-3.5 w-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => void copyLocalApiKey(item)}
                              className={accessPointResourceIconActionClass}
                              title="复制"
                              aria-label="复制本地 API Key"
                            >
                              <Copy className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void refreshLocalApiKey(item.id)}
                              className={accessPointResourceIconActionClass}
                              title="刷新模型"
                              aria-label="刷新本地 API Key 模型"
                            >
                              <RefreshCw
                                className={`h-3.5 w-3.5 ${refreshingLocalKeyId === item.id ? 'animate-spin' : ''}`}
                              />
                            </button>
                            <button
                              type="button"
                              onClick={() => void editLocalApiKey(item)}
                              className={accessPointResourceIconActionClass}
                              title="编辑"
                              aria-label="编辑本地 API Key"
                            >
                              <Save className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void deleteLocalApiKey(item.id)}
                              className={`${accessPointResourceIconActionClass} text-[var(--danger)] hover:bg-[var(--danger-soft)]`}
                              title="删除"
                              aria-label="删除本地 API Key"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                  <SiteCardDetails
                    embedded
                    site={data.site}
                    cardKey={`${data.site.name}::${currentAccount.id}`}
                    siteResult={localModelProjection.siteResult}
                    apiKeys={apiKeys}
                    userGroups={localModelProjection.userGroups}
                    modelPricing={localModelProjection.modelPricing}
                    selectedGroup={selectedGroup}
                    modelSearch={modelSearch}
                    globalModelSearch=""
                    showTokens={showTokens}
                    selectedModels={selectedModels}
                    deletingTokenKey={null}
                    refreshingTokenKey={null}
                    onToggleGroupFilter={handleToggleGroupFilter}
                    onModelSearchChange={handleModelSearchChange}
                    onToggleTokenVisibility={handleToggleTokenVisibility}
                    onToggleModelSelection={handleToggleModelSelection}
                    onCopySelectedModels={handleCopySelectedModels}
                    onClearSelectedModels={handleClearSelectedModels}
                    onCopyToClipboard={onCopyToClipboard || (() => {})}
                    onOpenCreateTokenDialog={onOpenCreateTokenDialog || (() => {})}
                    onRefreshToken={onRefreshToken || (() => {})}
                    onDeleteToken={onDeleteToken || (() => {})}
                  />
                </AccessPointResourceShell>
              ) : (
                <div className="rounded-[var(--radius-lg)] border border-[var(--line-soft)] bg-[var(--surface-2)] p-4 text-sm text-[var(--text-secondary)]">
                  添加账户后可查看模型、用户组与 API Key。
                </div>
              )
            ) : isDirectConfig && data.type === 'custom-cli' ? (
              <DirectCliConfigEditorContent
                section="models"
                config={data.config}
                showHeader={false}
                onSaved={onConfigChanged}
                showDialog={showDialog}
              />
            ) : null}
          </div>
        )}

        {activeTab === 'test' && (
          <AccessPointResourceShell
            testId={isManagedSite ? 'managed-tab3-content' : 'direct-tab3-content'}
          >
            <section className="space-y-0.5">
              <AccessPointResourceSectionHeader title="端点测试" />
              <div className="space-y-3 pt-3">
                {isManagedSite && data.type === 'managed' && data.site.id && currentAccount ? (
                  <EndpointTestPanel
                    target={{ kind: 'managed', siteId: data.site.id, accountId: currentAccount.id }}
                    embedded
                  />
                ) : isManagedSite && data.type === 'managed' ? (
                  <div className="py-5 text-center text-sm text-[var(--text-secondary)]">
                    请选择账户后进行测试。
                  </div>
                ) : isDirectConfig && data.type === 'custom-cli' ? (
                  <EndpointTestPanel
                    target={{ kind: 'direct', configId: data.config.id }}
                    embedded
                  />
                ) : null}
              </div>
            </section>
          </AccessPointResourceShell>
        )}
      </div>
    </OverlayDrawer>
  );
}
