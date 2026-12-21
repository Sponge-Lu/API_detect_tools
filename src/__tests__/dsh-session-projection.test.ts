import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../main/utils/logger', () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    scope: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  },
}));

import {
  clearDshSessionTurnStateCache,
  readDshSessionTurnState,
} from '../main/dsh-session-projection';

function projection(
  options: {
    turnOpen?: boolean;
    openStep?: unknown;
    inbox?: Record<string, unknown>;
    includeApproval?: boolean;
  } = {}
): string {
  const rows: Record<string, unknown> = {
    sessionStats: { val: { openStep: options.openStep ?? null } },
    inbox: { val: options.inbox ?? { 'next-turn': [], 'next-step': [] } },
  };
  if (options.includeApproval !== false) {
    rows.approvalState = { val: { policy: 'never', turnOpen: options.turnOpen === true } };
  }
  return JSON.stringify({ version: 1, record: { identity: {}, rows } });
}

describe('DSH session turn state', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-projection-'));
    clearDshSessionTurnStateCache();
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function writeSession(sessionId: string, content: string, mtimeMs?: number): void {
    const filePath = path.join(directory, `${sessionId}.json`);
    fs.writeFileSync(filePath, content, 'utf-8');
    if (mtimeMs !== undefined) {
      const seconds = mtimeMs / 1000;
      fs.utimesSync(filePath, seconds, seconds);
    }
  }

  it('reports a conversation still in flight as busy', () => {
    writeSession(
      'session-busy',
      projection({ turnOpen: true, openStep: { turn: 1, step: 2 } }),
      1_700_000_000_000
    );

    expect(readDshSessionTurnState('session-busy', { directory })).toEqual({
      status: 'busy',
      projectedAt: 1_700_000_000_000,
    });
  });

  it('reports a finished conversation as ended', () => {
    writeSession('session-ended', projection({ turnOpen: false }), 1_700_000_100_000);

    expect(readDshSessionTurnState('session-ended', { directory })).toEqual({
      status: 'ended',
      projectedAt: 1_700_000_100_000,
    });
  });

  it('keeps a conversation with queued input busy', () => {
    writeSession(
      'session-queued',
      projection({ turnOpen: false, inbox: { 'next-turn': ['again'], 'next-step': [] } })
    );

    expect(readDshSessionTurnState('session-queued', { directory }).status).toBe('busy');
  });

  it('stays unknown when the projection is missing, malformed, or incomplete', () => {
    writeSession('session-broken', '{not json');
    writeSession('session-incomplete', projection({ includeApproval: false }));

    expect(readDshSessionTurnState('session-missing', { directory })).toEqual({
      status: 'unknown',
      projectedAt: 0,
    });
    expect(readDshSessionTurnState('session-broken', { directory }).status).toBe('unknown');
    expect(readDshSessionTurnState('session-incomplete', { directory }).status).toBe('unknown');
    expect(readDshSessionTurnState('../escape', { directory })).toEqual({
      status: 'unknown',
      projectedAt: 0,
    });
  });

  it('re-reads the projection after it changes on disk', () => {
    writeSession(
      'session-1',
      projection({ turnOpen: true, openStep: { turn: 1 } }),
      1_700_000_000_000
    );
    expect(readDshSessionTurnState('session-1', { directory }).status).toBe('busy');

    writeSession('session-1', projection({ turnOpen: false }), 1_700_000_000_500);
    expect(readDshSessionTurnState('session-1', { directory })).toEqual({
      status: 'ended',
      projectedAt: 1_700_000_000_500,
    });
  });
});
