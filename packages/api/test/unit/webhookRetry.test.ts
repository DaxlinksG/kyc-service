import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// env.ts validates process.env at import time, so set it before loading the service.
const dir = mkdtempSync(join(tmpdir(), 'kyc-webhook-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  JWT_SECRET: 'x'.repeat(32),
  MASTER_API_KEY: 'kyc_master_test_only',
  AWS_ACCESS_KEY_ID: 'TESTTESTTESTTEST',
  AWS_SECRET_ACCESS_KEY: 'TESTTESTTESTTEST',
  AWS_LIVENESS_ACCESS_KEY_ID: 'TESTTESTTESTTEST',
  AWS_LIVENESS_SECRET_ACCESS_KEY: 'TESTTESTTESTTEST',
  DB_PATH: join(dir, 'kyc.db'),
});

const { getDb, closeDb } = await import('../../src/db/client.js');
const { runMigrations } = await import('../../src/db/migrate.js');
const { WebhookService, WEBHOOK_MAX_ATTEMPTS } = await import('../../src/services/WebhookService.js');

const svc = new WebhookService();
const now = () => Math.floor(Date.now() / 1000);

function insertDelivery(id: string, fields: { attempts?: number; next_retry_at?: number; created_at?: number } = {}) {
  getDb().prepare(`
    INSERT INTO webhook_deliveries (id, endpoint_id, event, payload, attempts, next_retry_at, created_at)
    VALUES (?, 'whe_test', 'session.approved', '{"event":"session.approved"}', ?, ?, ?)
  `).run(id, fields.attempts ?? 1, fields.next_retry_at ?? now() - 1, fields.created_at ?? now() - 60);
}
const row = (id: string) => getDb().prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(id) as any;

function mockFetch(status: number, delayMs = 0) {
  const fn = vi.fn(async () => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    return new Response('body', { status });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

beforeAll(() => {
  runMigrations();
  const db = getDb();
  db.prepare("INSERT INTO merchants (id, name) VALUES ('m_test', 'Test')").run();
  db.prepare(`INSERT INTO webhook_endpoints (id, merchant_id, url, events, signing_secret)
              VALUES ('whe_test', 'm_test', 'https://receiver.test/hook', '["*"]', 'secret')`).run();
});
beforeEach(() => {
  getDb().prepare('DELETE FROM webhook_deliveries').run();
  vi.unstubAllGlobals();
});
afterAll(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

describe('webhook retry sweeper', () => {
  it('retries a due delivery and marks it delivered', async () => {
    insertDelivery('whd_due');
    const fetch = mockFetch(200);
    expect(await svc.retryDue()).toEqual({ attempted: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const r = row('whd_due');
    expect(r.status).toBe('DELIVERED');
    expect(r.attempts).toBe(2);
    expect(r.next_retry_at).toBeNull();
  });

  it('leaves deliveries that are not yet due', async () => {
    insertDelivery('whd_later', { next_retry_at: now() + 300 });
    const fetch = mockFetch(200);
    expect(await svc.retryDue()).toEqual({ attempted: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('leaves deliveries older than the max age untouched', async () => {
    insertDelivery('whd_old', { created_at: now() - 30 * 86400 });
    const fetch = mockFetch(200);
    expect(await svc.retryDue()).toEqual({ attempted: 0 });
    expect(fetch).not.toHaveBeenCalled();
    const r = row('whd_old');
    expect(r.status).toBe('PENDING');
    expect(r.attempts).toBe(1);
  });

  it('schedules a later retry with backoff on failure', async () => {
    insertDelivery('whd_fail', { attempts: 2 });
    mockFetch(500);
    await svc.retryDue();
    const r = row('whd_fail');
    expect(r.status).toBe('PENDING');
    expect(r.attempts).toBe(3);
    expect(r.last_response_status).toBe(500);
    expect(r.next_retry_at).toBeGreaterThanOrEqual(now() + 599); // 3rd failure → 10 min
  });

  it('gives up with FAILED after the last attempt', async () => {
    insertDelivery('whd_last', { attempts: WEBHOOK_MAX_ATTEMPTS - 1 });
    mockFetch(500);
    await svc.retryDue();
    const r = row('whd_last');
    expect(r.status).toBe('FAILED');
    expect(r.attempts).toBe(WEBHOOK_MAX_ATTEMPTS);
    expect(r.next_retry_at).toBeNull();
  });

  it('never sends the same delivery twice when two sweeps overlap', async () => {
    insertDelivery('whd_race');
    const fetch = mockFetch(200, 50);
    const [a, b] = await Promise.all([svc.retryDue(), svc.retryDue()]);
    expect(a.attempted + b.attempted).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('the initial job and a sweep cannot both send', async () => {
    insertDelivery('whd_first', { attempts: 0, next_retry_at: now() - 1 });
    const fetch = mockFetch(200, 50);
    await Promise.all([svc.deliverWebhook('whd_first', { requireDue: false }), svc.retryDue()]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a newly dispatched delivery is not swept while its first job is pending', async () => {
    const db = getDb();
    db.prepare("INSERT INTO sessions (id, merchant_id, session_token_hash, expires_at) VALUES ('ses_t', 'm_test', 'x', unixepoch() + 3600)").run();
    await svc.dispatch('ses_t', 'session.approved' as any, {});
    const fetch = mockFetch(200);
    expect(await svc.retryDue()).toEqual({ attempted: 0 });
    expect(fetch).not.toHaveBeenCalled();
    db.prepare("DELETE FROM jobs").run();
    db.prepare("DELETE FROM webhook_deliveries").run();
    db.prepare("DELETE FROM sessions WHERE id = 'ses_t'").run();
  });
});
