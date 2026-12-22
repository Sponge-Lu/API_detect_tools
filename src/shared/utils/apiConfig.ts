import { getApiKeyAvailability, type ApiKeyInfo, type RouteAuthScheme } from '../types/site';

export type ApiKeySource = 'remote' | 'local';

export function resolveApiKeyForUse(value: string, source: ApiKeySource = 'local'): string {
  const key = value.trim();
  if (!key || /\*|\.\.\.|…/.test(key)) return '';
  return source === 'remote' && !key.startsWith('sk-') ? `sk-${key}` : key;
}

export function getSub2ApiKeyCandidate(key: ApiKeyInfo) {
  const availability = getApiKeyAvailability(key);
  const expiresAt = key.expires_at ? Date.parse(key.expires_at) : (key.expired_time ?? 0) * 1000;
  if (availability === 'inactive' || (expiresAt > 0 && expiresAt <= Date.now())) return null;
  // Sub2API 返回完整密钥，允许站点自定义前缀。
  const value =
    (typeof key.key === 'string' && resolveApiKeyForUse(key.key)) ||
    (typeof key.token === 'string' && resolveApiKeyForUse(key.token));
  return value ? { value, rank: availability === 'active' ? 2 : 1 } : null;
}

export function selectSub2ApiKey(keys: ApiKeyInfo[] = []): string {
  let fallback = '';
  for (const key of keys) {
    const candidate = getSub2ApiKeyCandidate(key);
    if (!candidate) continue;
    if (candidate.rank === 2) return candidate.value;
    fallback ||= candidate.value;
  }
  return fallback;
}

export function buildApiKeyHeaders(
  apiKey: string,
  authScheme?: RouteAuthScheme
): Record<string, string> {
  return authScheme === 'x-api-key'
    ? { 'x-api-key': apiKey }
    : { Authorization: `Bearer ${apiKey}` };
}

export function buildVersionedApiUrl(baseUrl: string, endpoint = ''): string {
  const url = new URL(baseUrl.trim());
  let pathname = url.pathname.replace(/\/+$/, '');
  if (endpoint && pathname.endsWith(`/v1/${endpoint}`)) return url.toString();
  if (!/\/v1$/i.test(pathname)) pathname += '/v1';
  url.pathname = endpoint ? `${pathname}/${endpoint}` : pathname;
  return url.toString();
}
