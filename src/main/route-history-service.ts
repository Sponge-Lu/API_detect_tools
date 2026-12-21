import {
  compareRouteHistoryEndpoints,
  historyScopeKey,
  normalizeRouteHistoryEndpoint,
  type HistoryBucket,
  type HistoryEndpointTrack,
  type RouteAnalyticsBucket,
  type RouteHistoryBucketsQuery,
  type RouteHistorySnapshot,
} from '../shared/types/route-proxy';
import { getCliTargetEndpoint } from '../shared/types/cli-config';
import { getAnalyticsBucketsInRange } from './route-analytics-service';

const WINDOW_48H_MS = 48 * 60 * 60 * 1000;
const BUCKET_2H_MS = 2 * 60 * 60 * 1000;
const BUCKET_COUNT = WINDOW_48H_MS / BUCKET_2H_MS;

function getBucketStartTime(timestamp: number): number {
  return Math.floor(timestamp / BUCKET_2H_MS) * BUCKET_2H_MS;
}

function endpointIdentity(bucket: RouteAnalyticsBucket): string | null {
  const observedEndpoint = normalizeRouteHistoryEndpoint(bucket.targetEndpoint);
  if (observedEndpoint) return observedEndpoint;
  if (!bucket.targetProtocol) return null;
  return normalizeRouteHistoryEndpoint(
    getCliTargetEndpoint(bucket.cliType, bucket.targetProtocol, bucket.canonicalModel)
  );
}

function buildTrack(
  routeBuckets: RouteAnalyticsBucket[],
  oldestBucketStart: number
): HistoryBucket[] {
  const aggregated = new Map<number, { success: number; total: number }>();
  for (const bucket of routeBuckets) {
    const bucketStart = getBucketStartTime(bucket.bucketStart);
    const existing = aggregated.get(bucketStart) || { success: 0, total: 0 };
    existing.total += bucket.successCount + bucket.failureCount;
    existing.success += bucket.successCount;
    aggregated.set(bucketStart, existing);
  }
  return Array.from({ length: BUCKET_COUNT }, (_, index) => {
    const bucketStart = oldestBucketStart + index * BUCKET_2H_MS;
    const data = aggregated.get(bucketStart);
    return {
      bucketStart,
      bucketEnd: bucketStart + BUCKET_2H_MS,
      successRate: data?.total ? data.success / data.total : null,
      routeCount: data?.total || 0,
    };
  });
}

type EndpointGroups = Map<string, RouteAnalyticsBucket[]>;

function groupBucket(groups: EndpointGroups, endpoint: string, bucket: RouteAnalyticsBucket) {
  const group = groups.get(endpoint);
  if (group) group.push(bucket);
  else groups.set(endpoint, [bucket]);
}

function buildTracks(groups: EndpointGroups, oldestBucketStart: number): HistoryEndpointTrack[] {
  return Array.from(groups, ([targetEndpoint, buckets]) => ({
    targetEndpoint,
    buckets: buildTrack(buckets, oldestBucketStart),
  })).sort((left, right) =>
    compareRouteHistoryEndpoints(left.targetEndpoint, right.targetEndpoint)
  );
}

function readHistoryWindow() {
  const end = getBucketStartTime(Date.now()) + BUCKET_2H_MS;
  const oldestBucketStart = end - WINDOW_48H_MS;
  return { oldestBucketStart, buckets: getAnalyticsBucketsInRange(oldestBucketStart, end) };
}

export function getHistoryBuckets(query: RouteHistoryBucketsQuery): HistoryEndpointTrack[] {
  const { oldestBucketStart, buckets } = readHistoryWindow();
  const groups: EndpointGroups = new Map();
  for (const bucket of buckets) {
    if (query.siteId && bucket.siteId !== query.siteId) continue;
    if (query.accountId && bucket.accountId !== query.accountId) continue;
    const identity = endpointIdentity(bucket);
    if (identity) groupBucket(groups, identity, bucket);
  }
  return buildTracks(groups, oldestBucketStart);
}

export function getHistorySnapshot(): RouteHistorySnapshot {
  const { oldestBucketStart, buckets } = readHistoryWindow();
  const endpoints = new Set<string>();
  const scopes = new Map<string, EndpointGroups>();
  function add(key: string, endpoint: string, bucket: RouteAnalyticsBucket) {
    let groups = scopes.get(key);
    if (!groups) {
      groups = new Map();
      scopes.set(key, groups);
    }
    groupBucket(groups, endpoint, bucket);
  }

  for (const bucket of buckets) {
    const endpoint = endpointIdentity(bucket);
    if (!endpoint) continue;
    endpoints.add(endpoint);
    if (!bucket.siteId) continue;
    add(historyScopeKey(bucket.siteId), endpoint, bucket);
    if (bucket.accountId) add(historyScopeKey(bucket.siteId, bucket.accountId), endpoint, bucket);
  }

  const tracksByScope: RouteHistorySnapshot['tracksByScope'] = {};
  for (const [key, groups] of scopes) {
    tracksByScope[key] = buildTracks(groups, oldestBucketStart);
  }
  return { endpoints: [...endpoints].sort(compareRouteHistoryEndpoints), tracksByScope };
}
