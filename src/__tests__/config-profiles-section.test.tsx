/**
 * 配置文件卡片区 UI 回归测试
 * 覆盖: 整卡点击编辑、卡片按钮 stopPropagation、徽章、删除确认、
 *       segmented 模型范围、本地配置直接保存、行级 diff 预览、会话关联卡片已移除
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigProfilesSection } from '../renderer/components/Route/ConfigProfilesSection';
import type { DshRoutingStatus } from '../shared/types/dsh-integration';
import { parse } from 'yaml';

vi.mock('../renderer/store/toastStore', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

function makeProfile(overrides: Record<string, unknown> = {}) {
  return {
    id: 'profile-1',
    name: '测试方案',
    files: [{ id: 'file-1', path: 'C:/test/config.json', template: '{"model":"{{MODEL}}"}' }],
    sessionRecordConnectors: [],
    sessionRecordPaths: [],
    target: { kind: 'local-route', model: null },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const LOCAL_ROUTE_CATALOG = [
  {
    value: 'local-route',
    kind: 'local-route',
    label: '本地路由',
    available: true,
    apiKeys: [],
    models: [],
    allModels: [],
  },
];

function api() {
  return window.electronAPI.configFileProfiles as unknown as Record<
    string,
    ReturnType<typeof vi.fn>
  >;
}

beforeEach(() => {
  vi.clearAllMocks();
  const config = api();
  window.electronAPI.appData = {
    onChanged: vi.fn(() => vi.fn()),
  };
  config.load.mockResolvedValue([]);
  config.getTargetCatalog.mockResolvedValue(LOCAL_ROUTE_CATALOG);
  config.upsert.mockImplementation(async ({ profile }: { profile: unknown }) => profile);
  config.delete.mockResolvedValue(undefined);
  config.readFiles.mockResolvedValue([]);
  config.listBackups = vi.fn().mockResolvedValue([]);
  config.previewBackupRestore = vi.fn();
  config.preview.mockResolvedValue({ files: [] });
  config.previewDirectEdit.mockResolvedValue({ files: [] });
  config.previewRouteKeyRotation.mockResolvedValue({ transactionId: 'rotation-tx', files: [] });
  config.commit.mockResolvedValue(undefined);
});

it('lets Claude Desktop select any model in the local route catalog', async () => {
  const config = api();
  config.load.mockResolvedValue([
    makeProfile({
      id: 'example:claude-desktop',
      name: 'Claude Desktop',
      isExample: true,
      builtin: { clientType: 'claudeDesktop', version: 6, fingerprint: 'test' },
    }),
  ]);
  config.getTargetCatalog.mockResolvedValue([
    { ...LOCAL_ROUTE_CATALOG[0], allModels: ['claude-sonnet-4-6', 'deepseek-v4-pro'] },
  ]);

  render(<ConfigProfilesSection />);
  const card = await screen.findByLabelText('Claude Desktop 配置卡片');
  await act(async () => {
    fireEvent.click(card);
  });

  expect(screen.getByDisplayValue('本地路由')).toHaveAttribute('readonly');
  expect(screen.getByLabelText('Claude Desktop 文件路径')).toHaveAttribute('readonly');
  const modelSelect = screen.getByLabelText('Claude Desktop 模型');
  const modelPicker = within(modelSelect);
  expect(modelPicker.getByRole('option', { name: '选择模型' })).toBeInTheDocument();
  expect(modelPicker.queryByRole('option', { name: '自动发现模型' })).not.toBeInTheDocument();
  const previewButton = screen.getByRole('button', { name: '预览写入' });
  expect(previewButton).toBeDisabled();
  expect(modelPicker.getByRole('option', { name: 'claude-sonnet-4-6' })).toBeInTheDocument();
  expect(modelPicker.getByRole('option', { name: 'deepseek-v4-pro' })).toBeInTheDocument();
  await act(async () => {
    fireEvent.change(modelSelect, { target: { value: 'deepseek-v4-pro' } });
  });
  expect(modelSelect).toHaveValue('deepseek-v4-pro');
  expect(previewButton).toBeEnabled();
  expect(screen.queryByRole('button', { name: '覆盖' })).toBeNull();
});

describe('DSH builtin configuration card', () => {
  function setup(overrides: Partial<DshRoutingStatus> = {}) {
    const card = makeProfile({
      id: 'legacy-dsh',
      name: 'DeepSeek Harness',
      isExample: true,
      builtin: { clientType: 'deepseekHarness', version: 1, fingerprint: 'test' },
      dsh: {},
      files: [
        {
          id: 'patch',
          path: 'C:/test/dsh/cordis.patch.yml',
          template:
            '- id: llm-deepseek\n  config:\n    models:\n      - id: "{{MODEL}}"\n        name: "{{MODEL}}"\n- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: "{{MODEL}}"\n',
          format: 'yaml',
        },
        {
          id: 'credentials',
          path: 'C:/test/dsh/.credentials.yaml',
          template: 'version: 1',
          format: 'yaml',
        },
      ],
      localRouteCredential: { id: 'key', apiKey: 'sk-dsh-test', createdAt: 1 },
      revision: 2,
    });
    api().load.mockResolvedValue([card]);
    api().getTargetCatalog.mockResolvedValue([
      { ...LOCAL_ROUTE_CATALOG[0], allModels: ['local-a', 'local-b'] },
      {
        value: 'managed:s:a',
        kind: 'managed',
        label: 'Provider',
        available: true,
        allModels: ['provider-a'],
        models: ['provider-a'],
        apiKeys: [],
      },
    ]);
    const status = {
      installed: true,
      configured: true,
      running: false,
      drift: ['ok'],
      expectedBaseUrl: 'http://127.0.0.1:3210',
      configuredModelCount: 2,
      sessionsOnLegacyProvider: 2,
      sessionsTotal: 3,
      matchedModelSourceId: 'local-route',
      summary: 'DSH 已接入',
      ...overrides,
    };
    const integration = {
      status: vi.fn().mockResolvedValue({ ok: true, data: status }),
      migrateSessions: vi.fn().mockResolvedValue({ ok: true, data: { changedRefs: 2 } }),
    };
    Object.assign(window.electronAPI, { dshIntegration: integration });
    return { card, integration };
  }

  it('keeps only DSH advanced actions immediately below basic information', async () => {
    setup();
    render(<ConfigProfilesSection />);
    const card = await screen.findByLabelText('DeepSeek Harness 配置卡片');
    // 卡片只保留配置类字段，DSH 的接入状态与待迁移会话不再在卡片上展示
    expect(within(card).queryByText('接入状态')).not.toBeInTheDocument();
    expect(within(card).queryByText('待迁移会话')).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('DeepSeek Harness 配置卡片'));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('region', { name: 'DSH 接入设置' })).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText('DSH 模型来源')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('子 Agent 可用模型')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('DSH 已接入')).not.toBeInTheDocument();
    const basic = within(dialog).getByText('基本信息').closest('section');
    const advanced = within(dialog).getByLabelText('DSH 高级操作');
    expect(basic?.nextElementSibling).toBe(advanced);
    expect(
      advanced.compareDocumentPosition(within(dialog).getByText('文件规则')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: '官方账号登录' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('group', { name: '预览写入模式' })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '添加文件' })).toBeDisabled();
    expect(within(dialog).getAllByLabelText('DeepSeek Harness 文件路径')[0]).toHaveAttribute(
      'readonly'
    );
  });

  it('persists model source and default model while retaining the local route and previews both files', async () => {
    const { card } = setup();
    Object.assign(card, { dsh: { modelSourceId: 'managed:s:a' } });
    render(<ConfigProfilesSection />);
    fireEvent.click(await screen.findByLabelText('DeepSeek Harness 配置卡片'));
    fireEvent.change(screen.getByLabelText('DeepSeek Harness 模型'), {
      target: { value: 'provider-a' },
    });
    fireEvent.click(screen.getByRole('button', { name: '预览写入' }));
    await waitFor(() =>
      expect(api().preview).toHaveBeenCalledWith({
        profileId: 'legacy-dsh',
        expectedRevision: 2,
        applyMode: 'merge',
      })
    );
    expect(api().upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({
          target: { kind: 'local-route', model: 'provider-a' },
          dsh: expect.objectContaining({ modelSourceId: 'managed:s:a' }),
        }),
      })
    );
  });

  it('updates the model template between all models and one model without changing subagent settings', async () => {
    setup();
    render(<ConfigProfilesSection />);
    await screen.findByLabelText('DeepSeek Harness 配置卡片');
    fireEvent.click(screen.getByLabelText('DeepSeek Harness 配置卡片'));
    expect(screen.getByRole('option', { name: '全部模型（2 个）' })).toBeInTheDocument();
    // 配置模板默认隐藏，点击文件行的开关后才展开为 1 行 3 列
    expect(screen.queryByLabelText('DeepSeek Harness 文件模板')).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('DeepSeek Harness 文件 1 配置模板开关'));
    const template = screen.getAllByLabelText(
      'DeepSeek Harness 文件模板'
    )[0] as HTMLTextAreaElement;
    const rows = () =>
      parse(template.value) as Array<{
        id: string;
        config: { models?: Array<{ id: string }>; enabled?: boolean; allowedModels?: unknown[] };
      }>;
    const models = () =>
      rows()
        .find(item => item.id === 'llm-deepseek')
        ?.config.models?.map(model => model.id);
    expect(models()).toEqual(['local-a', 'local-b']);
    expect(template.value).not.toContain('subagent-model-selection-settings');
    const policy = rows().find(item => item.id === 'subagent-model-selection-settings')?.config;
    fireEvent.change(screen.getByLabelText('DeepSeek Harness 模型'), {
      target: { value: 'local-b' },
    });
    expect(models()).toEqual(['local-b']);
    expect(rows().find(item => item.id === 'subagent-model-selection-settings')?.config).toEqual(
      policy
    );
    fireEvent.change(screen.getByLabelText('DeepSeek Harness 模型'), { target: { value: '' } });
    expect(models()).toEqual(['local-a', 'local-b']);
  });

  it('previews restoring DSH configuration before committing it', async () => {
    setup();
    api().preview.mockResolvedValue({
      transactionId: 'restore-dsh',
      operation: 'dsh-rollback',
      files: [],
    });
    render(<ConfigProfilesSection />);
    fireEvent.click(await screen.findByLabelText('DeepSeek Harness 配置卡片'));
    fireEvent.click(screen.getByRole('button', { name: '预览恢复接入前配置' }));
    await waitFor(() =>
      expect(api().preview).toHaveBeenCalledWith({
        profileId: 'legacy-dsh',
        expectedRevision: 2,
        restoreDsh: true,
      })
    );
    expect(api().commit).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '确认写入' }));
    await waitFor(() =>
      expect(api().commit).toHaveBeenCalledWith({ transactionId: 'restore-dsh' })
    );
  });

  it('requires DSH to exit before migrating existing sessions', async () => {
    const { integration } = setup({ running: true });
    render(<ConfigProfilesSection />);
    await screen.findByLabelText('DeepSeek Harness 配置卡片');
    fireEvent.click(screen.getByLabelText('DeepSeek Harness 配置卡片'));
    expect(screen.getByRole('button', { name: '迁移旧会话' })).toBeDisabled();
    expect(integration.migrateSessions).not.toHaveBeenCalled();
  });

  it('migrates old sessions explicitly and refreshes status', async () => {
    const { integration } = setup();
    render(<ConfigProfilesSection />);
    await screen.findByLabelText('DeepSeek Harness 配置卡片');
    fireEvent.click(screen.getByLabelText('DeepSeek Harness 配置卡片'));
    fireEvent.click(screen.getByRole('button', { name: '迁移旧会话' }));
    await waitFor(() => expect(integration.migrateSessions).toHaveBeenCalledOnce());
    await waitFor(() => expect(integration.status).toHaveBeenCalledTimes(2));
  });

  it('refreshes DSH model choices from detection while the configuration card stays open', async () => {
    const { integration } = setup();
    render(<ConfigProfilesSection />);
    await screen.findByLabelText('DeepSeek Harness 配置卡片');
    fireEvent.click(screen.getByLabelText('DeepSeek Harness 配置卡片'));
    const previous = (await integration.status.mock.results[0].value).data;
    integration.status.mockResolvedValue({
      ok: true,
      data: {
        ...previous,
        modelSources: [
          { id: 'local-route', kind: 'local-route', label: '本地路由', models: ['new-model'] },
        ],
      },
    });
    fireEvent(window, new Event('focus'));
    expect(await screen.findByRole('option', { name: 'new-model' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'local-a' })).not.toBeInTheDocument();
  });
});

describe('ConfigProfilesSection UI refresh', () => {
  it('previews a backup without exposing contents and preserves edits to other files on restore', async () => {
    const config = api();
    config.load.mockResolvedValue([
      makeProfile({
        revision: 2,
        files: [
          { id: 'file-1', path: 'C:/test/config.json', template: '{}' },
          { id: 'file-2', path: 'C:/test/other.json', template: '{}' },
        ],
      }),
    ]);
    const snapshots = [
      {
        fileId: 'file-1',
        path: 'C:/test/config.json',
        exists: true,
        content: 'current',
        hash: 'h1',
        mtimeMs: 1,
      },
      {
        fileId: 'file-2',
        path: 'C:/test/other.json',
        exists: true,
        content: 'other',
        hash: 'h2',
        mtimeMs: 1,
      },
    ];
    config.readFiles.mockResolvedValue(snapshots);
    let resolveBackups!: (entries: unknown[]) => void;
    config.listBackups.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveBackups = resolve;
        })
    );
    config.previewBackupRestore.mockResolvedValue({
      transactionId: 'restore-tx',
      profileId: 'profile-1',
      operation: 'backup-restore',
      files: [{ ...snapshots[0], nextContent: 'secret-backup-credential', changed: true }],
    });
    render(<ConfigProfilesSection />);
    fireEvent.click(await screen.findByLabelText('测试方案 配置卡片'));
    fireEvent.click(screen.getAllByRole('button', { name: '读取' })[0]);
    const otherEditor = await screen.findByLabelText('测试方案 本地文件 C:/test/other.json');
    fireEvent.click(screen.getAllByRole('button', { name: '备份' })[0]);
    fireEvent.change(otherEditor, { target: { value: 'unsaved other file' } });
    await act(async () =>
      resolveBackups([
        { id: 'original', kind: 'original', createdAt: 1, size: 24, sha256: 'backup-hash' },
      ])
    );
    const dialog = await screen.findByRole('dialog', { name: '配置文件备份' });
    fireEvent.click(within(dialog).getByRole('button', { name: '预览恢复' }));
    await waitFor(() =>
      expect(config.previewBackupRestore).toHaveBeenCalledWith({
        profileId: 'profile-1',
        fileId: 'file-1',
        expectedRevision: 2,
        backupId: 'original',
        expectedHash: 'backup-hash',
      })
    );
    expect(config.commit).not.toHaveBeenCalled();
    expect(screen.queryByText('secret-backup-credential')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认写入' }));
    await waitFor(() =>
      expect(config.commit).toHaveBeenCalledWith({ transactionId: 'restore-tx' })
    );
    expect(await screen.findByLabelText('测试方案 本地文件 C:/test/other.json')).toHaveValue(
      'unsaved other file'
    );
    expect(
      screen.queryByLabelText('测试方案 本地文件 C:/test/config.json')
    ).not.toBeInTheDocument();
    expect(config.readFiles).toHaveBeenCalledTimes(1);
  });

  it('shows an empty backup list without starting a restore', async () => {
    const config = api();
    config.load.mockResolvedValue([makeProfile()]);
    render(<ConfigProfilesSection />);
    fireEvent.click(await screen.findByLabelText('测试方案 配置卡片'));
    fireEvent.click(screen.getByRole('button', { name: '备份' }));
    expect(await screen.findByText('暂无备份')).toBeInTheDocument();
    expect(config.previewBackupRestore).not.toHaveBeenCalled();
    expect(config.commit).not.toHaveBeenCalled();
  });

  it('reloads the API key shown in the editor when route credentials change', async () => {
    const config = api();
    const previous = makeProfile({
      revision: 2,
      localRouteCredential: { id: 'credential-a', apiKey: 'old-key', createdAt: 1 },
    });
    config.load.mockResolvedValueOnce([previous]).mockResolvedValue([
      {
        ...previous,
        revision: 3,
        localRouteCredential: { id: 'credential-a', apiKey: 'new-key', createdAt: 1, rotatedAt: 2 },
      },
    ]);
    render(<ConfigProfilesSection />);
    fireEvent.click(await screen.findByLabelText('测试方案 配置卡片'));
    expect(screen.getByLabelText('测试方案 API Key')).toHaveValue('old-key');

    fireEvent.change(screen.getByLabelText('配置名称'), { target: { value: '未保存草稿' } });
    const onChanged = (
      window.electronAPI.appData?.onChanged as ReturnType<typeof vi.fn>
    ).mock.calls.at(-1)?.[0];
    await act(async () => {
      onChanged({ domains: ['config-file-profiles'], emittedAt: Date.now() });
    });
    expect(config.load).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(await screen.findByRole('button', { name: '放弃更改' }));
    await waitFor(() => expect(config.load).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByLabelText('测试方案 配置卡片'));
    expect(screen.getByLabelText('测试方案 API Key')).toHaveValue('new-key');
  });

  it('opens the editor when the whole card is clicked and keeps card buttons isolated', async () => {
    const config = api();
    config.load.mockResolvedValue([makeProfile()]);
    render(<ConfigProfilesSection />);

    const card = await screen.findByLabelText('测试方案 配置卡片');
    expect(card).toHaveClass('shadow-[var(--shadow-md)]', 'hover:shadow-[var(--shadow-lg)]');
    expect(card).toHaveClass('bg-[var(--surface-2)]');
    expect(card).toHaveClass('cursor-pointer');

    // 标题下的副标题整行已移除（信息与「配置目标」字段重复），不再占位
    const cardHeader = card.firstElementChild as HTMLElement;
    expect(within(cardHeader).queryByText('本地路由')).not.toBeInTheDocument();
    expect(cardHeader.querySelector('p')).toBeNull();

    fireEvent.click(card);
    expect(await screen.findByText('基本信息')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    // 常驻卡片操作不应触发整卡编辑
    expect(screen.queryByRole('button', { name: '应用到本地' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '测试方案 编辑' })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '测试方案 删除配置' }));
    expect(screen.queryByText('基本信息')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: '删除配置' })).toBeInTheDocument();
  });

  it('shows saved resolved values when a profile has never been applied', async () => {
    const config = api();
    config.load.mockResolvedValue([makeProfile()]);
    config.resolveValues.mockResolvedValue({
      targetLabel: '本地路由',
      baseUrl: 'http://127.0.0.1:8787',
      apiKeyName: 'API Key',
      apiKey: 'sk-local',
      model: 'claude-sonnet',
    });
    render(<ConfigProfilesSection />);

    fireEvent.click(await screen.findByLabelText('测试方案 配置卡片'));
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(config.upsert).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    const card = await screen.findByLabelText('测试方案 配置卡片');
    expect(within(card).getByText('http://127.0.0.1:8787')).toBeInTheDocument();
    expect(within(card).getByText('API Key')).toBeInTheDocument();
    expect(within(card).getByText('claude-sonnet')).toBeInTheDocument();
  });

  it('renders 内置 and 需修复 as token-backed badges', async () => {
    const config = api();
    config.load.mockResolvedValue([
      makeProfile({ id: 'p1', name: '内置方案', isExample: true }),
      makeProfile({
        id: 'p2',
        name: '异常方案',
        target: { kind: 'direct', configId: 'gone', model: null },
      }),
    ]);
    render(<ConfigProfilesSection />);

    const builtinBadge = await screen.findByText('内置');
    expect(builtinBadge).toHaveClass('bg-[var(--success-soft)]', 'text-[var(--success)]');
    const repairBadge = await screen.findByText('需修复');
    expect(repairBadge).toHaveClass('bg-[var(--danger-soft)]', 'text-[var(--danger)]');
  });

  it('confirms before deleting a configuration', async () => {
    const config = api();
    config.load.mockResolvedValue([makeProfile()]);
    config.delete = vi.fn().mockResolvedValue(undefined);
    render(<ConfigProfilesSection />);

    await screen.findByText('测试方案');
    fireEvent.click(screen.getByRole('button', { name: '测试方案 删除配置' }));
    expect(screen.getByRole('dialog', { name: '删除配置' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByText('测试方案')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '测试方案 删除配置' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(config.delete).toHaveBeenCalled());
    expect(screen.queryByText('测试方案')).not.toBeInTheDocument();
  });

  it('confirms before removing a file rule', async () => {
    const config = api();
    config.load.mockResolvedValue([makeProfile()]);
    render(<ConfigProfilesSection />);

    fireEvent.click(await screen.findByLabelText('测试方案 配置卡片'));
    fireEvent.click(await screen.findByRole('button', { name: '测试方案 删除文件 1' }));
    expect(screen.getByRole('dialog', { name: '删除文件' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    expect(screen.queryByText('文件 1')).not.toBeInTheDocument();
    expect(screen.getByText('添加一个文件后开始编辑')).toBeInTheDocument();
  });

  it('switches the model scope with an explicit segmented control', async () => {
    const config = api();
    config.load.mockResolvedValue([
      makeProfile({
        id: 'managed-1',
        name: '托管方案',
        target: { kind: 'managed', siteId: 's', accountId: 'a', apiKeyId: 'k1', model: null },
      }),
    ]);
    config.getTargetCatalog.mockResolvedValue([
      {
        value: 'managed:s:a',
        kind: 'managed',
        label: '站点 A',
        available: true,
        apiKeys: [{ id: 'k1', label: 'Key 1', scopedModels: ['claude-sonnet'] }],
        models: ['claude-sonnet'],
        allModels: ['claude-sonnet', 'claude-opus'],
      },
    ]);
    render(<ConfigProfilesSection />);

    fireEvent.click(await screen.findByLabelText('托管方案 配置卡片'));
    const group = await screen.findByRole('group', { name: '模型显示范围' });
    expect(within(group).getByRole('button', { name: '按分组' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(within(group).getByRole('button', { name: '显示全部' })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
    expect(screen.queryByRole('option', { name: 'claude-opus' })).not.toBeInTheDocument();

    fireEvent.click(within(group).getByRole('button', { name: '显示全部' }));
    expect(within(group).getByRole('button', { name: '显示全部' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByRole('option', { name: 'claude-opus' })).toBeInTheDocument();
  });

  it('exposes a direct-edit save button in the local config column', async () => {
    const config = api();
    config.load.mockResolvedValue([makeProfile()]);
    config.readFiles.mockResolvedValue([
      {
        fileId: 'file-1',
        path: 'C:/test/config.json',
        exists: true,
        content: '{"model":"old"}',
        hash: 'h',
        mtimeMs: 1,
      },
    ]);
    const previewDirectEdit = vi.fn().mockResolvedValue({ files: [] });
    config.previewDirectEdit = previewDirectEdit;
    render(<ConfigProfilesSection />);

    fireEvent.click(await screen.findByLabelText('测试方案 配置卡片'));
    const saveButton = screen.getByRole('button', { name: '保存' });
    expect(saveButton).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '读取' }));
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);
    await waitFor(() => expect(previewDirectEdit).toHaveBeenCalled());
  });

  it('renders a line diff with a change summary in the write preview', async () => {
    const config = api();
    config.load.mockResolvedValue([makeProfile()]);
    config.upsert.mockImplementation(async ({ profile }: { profile: { revision?: number } }) => ({
      ...profile,
      revision: 1,
    }));
    config.preview = vi.fn().mockResolvedValue({
      transactionId: 'tx-1',
      profileId: 'profile-1',
      createdAt: 1,
      expiresAt: 999999,
      files: [
        {
          fileId: 'file-1',
          path: 'C:/test/config.json',
          exists: true,
          content: 'line1\nbefore\nline3',
          hash: 'h',
          mtimeMs: 1,
          nextContent: 'line1\nafter\nline3',
          matchCounts: { baseUrl: 0, apiKey: 0, model: 1 },
          changed: true,
        },
      ],
    });
    render(<ConfigProfilesSection />);

    fireEvent.click(await screen.findByLabelText('测试方案 配置卡片'));
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }));
    fireEvent.click(screen.getByRole('button', { name: '预览写入' }));

    await waitFor(() =>
      expect(config.preview).toHaveBeenCalledWith(
        expect.objectContaining({ applyMode: 'overwrite' })
      )
    );

    expect(await screen.findByText('确认写入内容')).toBeInTheDocument();
    expect(screen.getByText('+ after')).toBeInTheDocument();
    expect(screen.getByText('- before')).toBeInTheDocument();
    expect(screen.getByText(/新增 1 行 · 删除 1 行/)).toBeInTheDocument();
    const addedLine = screen.getByText('+ after');
    expect(addedLine).toHaveClass('bg-[var(--success-soft)]', 'text-[var(--success)]');
    const removedLine = screen.getByText('- before');
    expect(removedLine).toHaveClass('bg-[var(--danger-soft)]', 'text-[var(--danger)]');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('rotates an existing route key without opening the generic write preview', async () => {
    const config = api();
    const profile = makeProfile({
      revision: 3,
      localRouteCredential: {
        id: 'credential-1',
        apiKey: 'sk-route-old',
        createdAt: 1,
      },
    });
    config.load.mockResolvedValue([profile]);
    render(<ConfigProfilesSection />);

    fireEvent.click(await screen.findByLabelText('测试方案 配置卡片'));
    fireEvent.click(screen.getByRole('button', { name: '重新生成 API Key' }));

    expect(screen.getByRole('dialog', { name: '重新生成 API Key' })).toBeInTheDocument();
    expect(screen.queryByText('确认写入内容')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认重新生成' }));

    await waitFor(() =>
      expect(config.previewRouteKeyRotation).toHaveBeenCalledWith({
        profileId: 'profile-1',
        expectedRevision: 3,
      })
    );
    await waitFor(() =>
      expect(config.commit).toHaveBeenCalledWith({ transactionId: 'rotation-tx' })
    );
    expect(screen.queryByText('确认写入内容')).not.toBeInTheDocument();
  });

  it('does not render the session association card in the editor', async () => {
    const config = api();
    config.load.mockResolvedValue([makeProfile()]);
    render(<ConfigProfilesSection />);

    fireEvent.click(await screen.findByLabelText('测试方案 配置卡片'));
    expect(await screen.findByDisplayValue('测试方案')).toBeInTheDocument();
    expect(screen.queryByText('会话关联')).not.toBeInTheDocument();
  });

  it('switches a built-in profile to official account login', async () => {
    const config = api();
    const profile = makeProfile({
      isExample: true,
      builtin: { clientType: 'codex', version: 6, fingerprint: 'fingerprint' },
      authMode: 'third-party',
      revision: 2,
    });
    config.load.mockResolvedValue([profile]);
    config.switchAuthMode.mockImplementation(async ({ authMode }: { authMode: string }) => ({
      ...profile,
      authMode,
      revision: 3,
      files: [{ id: 'file-1', path: 'C:/test/config.toml', template: 'model = "gpt-6-sol"' }],
    }));
    render(<ConfigProfilesSection />);

    fireEvent.click(await screen.findByLabelText('测试方案 配置卡片'));
    fireEvent.click(await screen.findByRole('button', { name: '官方账号登录' }));
    expect(screen.getByRole('dialog', { name: '切换接入方式' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认切换' }));

    await waitFor(() =>
      expect(config.switchAuthMode).toHaveBeenCalledWith({
        profileId: 'profile-1',
        authMode: 'official',
        expectedRevision: 2,
      })
    );
    expect(await screen.findByText(/官方账号登录由客户端自行完成/)).toBeInTheDocument();
  });

  it('restores deleted built-in templates from the header', async () => {
    const config = api();
    config.load.mockResolvedValue([]);
    render(<ConfigProfilesSection />);

    fireEvent.click(await screen.findByRole('button', { name: '恢复内置模板' }));
    await waitFor(() => expect(config.restoreMissingBuiltins).toHaveBeenCalledTimes(1));
  });
});
