/**
 * 输入: DSH 会话投影文件（~/.dsh/storages/session_projcache/sessions/<sessionId>.json）
 * 输出: 该会话当前是否仍在回合中，以及投影的落盘时间
 * 定位: 主进程服务层 - 为会话卡片回收提供 DSH 自己的回合结束信号
 *
 * 回合进行中 DSH 会写入 approvalState.turnOpen=true 与 sessionStats.openStep；
 * 回合结束后写入 turnOpen=false 且 openStep=null。这是 DSH 的持久化状态，
 * 比按「最后请求距今多久」猜测可靠。
 *
 * 🔄 自引用: 当此文件变更时，更新:
 * - 本文件头注释
 * - src/main/FOLDER_INDEX.md
 */

import { readFileSync, statSync } from 'fs';
import * as path from 'path';
import Logger from './utils/logger';
import { resolveDshHome, resolveDshPaths } from './dsh-integration-service';

const log = Logger.scope('DshSessionProjection');

export type DshSessionTurnStatus = 'busy' | 'ended' | 'unknown';

export interface DshSessionTurnState {
  status: DshSessionTurnStatus;
  /** 投影文件落盘时间（毫秒）。卡片最后一次请求晚于它时，说明投影还没覆盖该请求。 */
  projectedAt: number;
}

interface CacheEntry extends DshSessionTurnState {
  mtimeMs: number;
  size: number;
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CACHE_LIMIT = 512;
const cache = new Map<string, CacheEntry>();

/** 清空投影状态缓存（测试隔离用）。 */
export function clearDshSessionTurnStateCache(): void {
  cache.clear();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function rowValue(rows: Record<string, unknown> | null, key: string): unknown {
  return asRecord(rows?.[key])?.val;
}

function hasPendingInbox(inbox: unknown): boolean {
  const record = asRecord(inbox);
  if (!record) return false;
  return ['next-turn', 'next-step'].some(key => {
    const value = record[key];
    return Array.isArray(value) && value.length > 0;
  });
}

function resolveTurnStatus(record: unknown): DshSessionTurnStatus {
  const rows = asRecord(asRecord(asRecord(record)?.record)?.rows);
  if (!rows) return 'unknown';
  const approval = asRecord(rowValue(rows, 'approvalState'));
  const stats = asRecord(rowValue(rows, 'sessionStats'));
  if (!approval || !stats) return 'unknown';
  if (approval.turnOpen === true) return 'busy';
  if (approval.turnOpen !== false) return 'unknown';
  if (stats.openStep !== null) return 'busy';
  if (hasPendingInbox(rowValue(rows, 'inbox'))) return 'busy';
  return 'ended';
}

function pruneCache(): void {
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) return;
    cache.delete(oldest);
  }
}

/**
 * 读取 DSH 会话的回合状态。目录与缓存都按 mtime + size 命中，
 * 高频轮询时只有文件真正变化才会重新解析。
 */
export function readDshSessionTurnState(
  sessionId: string,
  options: { directory?: string } = {}
): DshSessionTurnState {
  const id = sessionId.trim();
  if (!SESSION_ID_PATTERN.test(id)) return { status: 'unknown', projectedAt: 0 };
  const directory = options.directory ?? resolveDshPaths(resolveDshHome()).projcacheDir;
  const filePath = path.join(directory, `${id}.json`);
  let fileStats;
  try {
    fileStats = statSync(filePath);
  } catch {
    cache.delete(filePath);
    return { status: 'unknown', projectedAt: 0 };
  }
  const cached = cache.get(filePath);
  if (cached && cached.mtimeMs === fileStats.mtimeMs && cached.size === fileStats.size) {
    return { status: cached.status, projectedAt: cached.projectedAt };
  }
  let status: DshSessionTurnStatus = 'unknown';
  try {
    status = resolveTurnStatus(JSON.parse(readFileSync(filePath, 'utf-8')));
  } catch (error) {
    log.debug('Unreadable DSH session projection', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const state = { status, projectedAt: fileStats.mtimeMs };
  cache.set(filePath, { ...state, mtimeMs: fileStats.mtimeMs, size: fileStats.size });
  pruneCache();
  return state;
}
