import * as path from 'node:path';
import {
  CLAUDE_DESKTOP_CONFIG_PROFILE_ID,
  DEFAULT_CONFIG_FILE_REPLACEMENT_TOKENS,
  type ConfigFileDefinition,
  type ConfigFileProfile,
  type ConfigFileResolvedTargetValues,
} from '../../shared/types/config-file-profile';
import {
  isRecord,
  mergeJsonPreservingSource,
  parseJsonObject,
  type FileState,
} from './config-content';

const PROFILE_ID = '3d9e9313-ca04-4807-ae65-a2d8e5fc0227';
const PROFILE_NAME = 'API Detect Tools';
const GATEWAY_FILE_ID = `${CLAUDE_DESKTOP_CONFIG_PROFILE_ID}:gateway`;
const LIBRARY_FILE_ID = `${CLAUDE_DESKTOP_CONFIG_PROFILE_ID}:library`;

function configRoot(): string {
  if (process.platform === 'win32') return '%LOCALAPPDATA%';
  if (process.platform === 'darwin') return '~/Library/Application Support';
  const configHome = process.env.XDG_CONFIG_HOME;
  return configHome && path.isAbsolute(configHome) ? configHome : '~/.config';
}

function gatewayConfig(baseUrl: string, apiKey: string, model: string) {
  if (!model) throw new Error('请选择要写入 Claude Desktop 的模型');
  return {
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: baseUrl,
    inferenceGatewayAuthScheme: 'bearer',
    inferenceGatewayApiKey: apiKey,
    inferenceModels: [model],
  };
}

function libraryEntry() {
  return { id: PROFILE_ID, name: PROFILE_NAME };
}

export function buildClaudeDesktopProfileFiles(): ConfigFileDefinition[] {
  const root = configRoot();
  const library = `${root}/Claude-3p/configLibrary`;
  const tokens = DEFAULT_CONFIG_FILE_REPLACEMENT_TOKENS;
  const deployment = { deploymentMode: '3p' };
  const file = (id: string, filePath: string, value: object): ConfigFileDefinition => ({
    id,
    path: filePath,
    template: JSON.stringify(value, null, 2),
    format: 'json',
  });
  return [
    file(
      GATEWAY_FILE_ID,
      `${library}/${PROFILE_ID}.json`,
      gatewayConfig(tokens.baseUrl, tokens.apiKey, tokens.model)
    ),
    file(LIBRARY_FILE_ID, `${library}/_meta.json`, {
      appliedId: PROFILE_ID,
      entries: [libraryEntry()],
    }),
    file(
      `${CLAUDE_DESKTOP_CONFIG_PROFILE_ID}:mode-3p`,
      `${root}/Claude-3p/claude_desktop_config.json`,
      deployment
    ),
    file(
      `${CLAUDE_DESKTOP_CONFIG_PROFILE_ID}:mode`,
      `${root}/Claude/claude_desktop_config.json`,
      deployment
    ),
  ];
}

export function validateClaudeDesktopConfigFileProfile(profile: ConfigFileProfile): void {
  const expectedFiles = buildClaudeDesktopProfileFiles();
  if (
    profile.id !== CLAUDE_DESKTOP_CONFIG_PROFILE_ID ||
    profile.target.kind !== 'local-route' ||
    profile.authMode === 'official' ||
    profile.credentialOnly ||
    profile.files.length !== expectedFiles.length ||
    expectedFiles.some((file, index) => {
      const actual = profile.files[index];
      return (
        actual.id !== file.id ||
        actual.path !== file.path ||
        actual.format !== file.format ||
        actual.template !== file.template
      );
    })
  ) {
    throw new Error('Claude Desktop 卡片使用本机 3P 配置和本地路由，请恢复最新内置示例');
  }
}

export function buildClaudeDesktopFilePreview(
  definition: ConfigFileDefinition,
  state: Pick<FileState, 'exists' | 'content'>,
  values: Pick<ConfigFileResolvedTargetValues, 'baseUrl' | 'apiKey' | 'model'>
) {
  const current = state.exists ? parseJsonObject(state.content, 'Claude Desktop 配置') : {};
  let patch = parseJsonObject(definition.template, 'Claude Desktop 配置模板');
  const matchCounts = { baseUrl: 0, apiKey: 0, model: 0 };
  if (definition.id === GATEWAY_FILE_ID) {
    patch = gatewayConfig(values.baseUrl, values.apiKey, values.model);
    matchCounts.baseUrl = 1;
    matchCounts.apiKey = 1;
    matchCounts.model = 1;
  } else if (definition.id === LIBRARY_FILE_ID) {
    if (current.entries !== undefined && !Array.isArray(current.entries)) {
      throw new Error('Claude Desktop 配置索引的 entries 必须是数组');
    }
    const entries = [...(current.entries ?? [])];
    const index = entries.findIndex(entry => isRecord(entry) && entry.id === PROFILE_ID);
    if (index === -1) entries.push(libraryEntry());
    else entries[index] = { ...entries[index], ...libraryEntry() };
    patch = { appliedId: PROFILE_ID, entries };
  }
  const changes = Object.entries(patch).filter(
    ([key, value]) => JSON.stringify(current[key]) !== JSON.stringify(value)
  );
  if (changes.length === 0) return { content: state.content, matchCounts };
  const generated = JSON.stringify(Object.fromEntries(changes), null, 2);
  const content = state.exists ? mergeJsonPreservingSource(state.content, generated) : generated;
  return { content, matchCounts };
}
