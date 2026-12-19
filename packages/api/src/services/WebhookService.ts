import { nanoid } from 'nanoid';
import { getDb } from '../db/client.js';
import type { DbWebhookEndpoint, DbWebhookDelivery } from '../db/schema.js';
import { signWebhookPayload, generateWebhookSecret } from '../lib/tokenManager.js';
import type { WebhookEvent } from '../config/constants.js';
import { enqueueJob } from '../workers/queue.js';
import { env } from '../config/env.js';

export class WebhookService {
  createEndpoint(merchantId: string, url: string, events: WebhookEvent[]): { id: string; signingSecret: string } {
    const db = getDb();
    const id = `whe_${nanoid(12)}`;
    const signingSecret = generateWebhookSecret();

    db.prepare(`
      INSERT INTO webhook_endpoints (id, merchant_id, url, events, signing_secret)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, merchantId, url, JSON.stringify(events), signingSecret);

    return { id, signingSecret };
  }

  listEndpoints(merchantId: string): DbWebhookEndpoint[] {
    return getDb()
      .prepare('SELECT * FROM webhook_endpoints WHERE merchant_id = ? AND active = 1')
      .all(merchantId) as DbWebhookEndpoint[];
  }

  deleteEndpoint(id: string, merchantId: string): void {
    getDb()
      .prepare('UPDATE webhook_endpoints SET active = 0 WHERE id = ? AND merchant_id = ?')
      .run(id, merchantId);
  }

  async dispatch(sessionId: string, event: WebhookEvent, data: Record<string, unknown>): Promise<void> {
    const db = getDb();
    const session = db.prepare('SELECT merchant_id, external_id, metadata FROM sessions WHERE id = ?').get(sessionId) as { merchant_id: string; external_id: string | null; metadata: string | null } | undefined;
    if (!session) return;

    const endpoints = db
      .prepare("SELECT * FROM webhook_endpoints WHERE merchant_id = ? AND active = 1")
      .all(session.merchant_id) as DbWebhookEndpoint[];

    for (const endpoint of endpoints) {
      const subscribedEvents: WebhookEvent[] = JSON.parse(endpoint.events);
      if (!subscribedEvents.includes(event) && !subscribedEvents.includes('*' as any)) continue;

      const deliveryId = `whd_${nanoid(12)}`;
      const payload = JSON.stringify({
        event,
        session_id: sessionId,
        external_id: session.external_id ?? null,
        metadata: session.metadata ? JSON.parse(session.metadata) : null,
        data,
        created_at: Date.now(),
      });

      // The first attempt is made by the DELIVER_WEBHOOK job. next_retry_at starts one
      // lease in the future so the retry sweeper leaves it alone while that job is queued;
      // if the job never runs, the sweeper picks it up once the lease has passed.
      db.prepare(`
        INSERT INTO webhook_deliveries (id, endpoint_id, event, payload, next_retry_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(deliveryId, endpoint.id, event, payload, nowSec() + WEBHOOK_CLAIM_LEASE_SEC);

      enqueueJob('DELIVER_WEBHOOK', { deliveryId });
    }
  }

  /**
   * Make one delivery attempt. Safe to call from several places at once: the attempt
   * only goes out after this caller wins an atomic claim on the row, so a delivery is
   * never sent twice in parallel (by the job and the sweeper, or by two sweeps).
   *
   * requireDue: the sweeper passes true so it only sends rows whose next_retry_at has
   * passed; the initial DELIVER_WEBHOOK job passes false.
   * Returns true if this call made an attempt.
   */
  async deliverWebhook(deliveryId: string, opts: { requireDue?: boolean } = {}): Promise<boolean> {
    const db = getDb();
    const delivery = db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(deliveryId) as DbWebhookDelivery | undefined;
    if (!delivery || delivery.status !== 'PENDING') return false;

    const now = nowSec();
    if (opts.requireDue && (delivery.next_retry_at ?? 0) > now) return false;

    // Claim: compare-and-swap on the row as we read it, pushing next_retry_at one lease
    // ahead. Whoever changes the row first sends; everyone else sees changes === 0.
    // If the process dies mid-send, the sweeper retries once the lease runs out.
    const claimed = db.prepare(`
      UPDATE webhook_deliveries SET next_retry_at = ?
      WHERE id = ? AND status = 'PENDING' AND attempts = ? AND next_retry_at IS ?
    `).run(now + WEBHOOK_CLAIM_LEASE_SEC, deliveryId, delivery.attempts, delivery.next_retry_at).changes;
    if (claimed === 0) return false;

    const attempt = delivery.attempts + 1;
    const endpoint = db.prepare('SELECT * FROM webhook_endpoints WHERE id = ?').get(delivery.endpoint_id) as DbWebhookEndpoint | undefined;
    if (!endpoint || !endpoint.active) {
      db.prepare("UPDATE webhook_deliveries SET status = 'FAILED', last_error = ?, next_retry_at = NULL WHERE id = ?")
        .run('Webhook endpoint deleted or inactive', deliveryId);
      return false;
    }

    const timestamp = nowSec();
    const signature = signWebhookPayload(delivery.payload, endpoint.signing_secret, timestamp);

    try {
      const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-KYC-Signature': signature,
          'X-KYC-Event': delivery.event,
          'User-Agent': 'KYC-Webhooks/1.0',
        },
        body: delivery.payload,
        signal: AbortSignal.timeout(10_000),
      });

      if (response.ok) {
        db.prepare(`
          UPDATE webhook_deliveries
          SET status = 'DELIVERED', delivered_at = ?, last_response_status = ?, last_error = NULL, attempts = ?, next_retry_at = NULL
          WHERE id = ?
        `).run(nowSec(), response.status, attempt, deliveryId);
      } else {
        const body = await response.text().catch(() => '');
        this.recordFailure(deliveryId, attempt, response.status, `HTTP ${response.status}: ${body.slice(0, 200)}`);
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.recordFailure(deliveryId, attempt, null, error);
    }
    return true;
  }

  /**
   * Retry sweeper: send every PENDING delivery whose next_retry_at has passed.
   * Deliveries created more than WEBHOOK_RETRY_MAX_AGE_HOURS ago are left untouched
   * (a very late webhook can confuse a receiver more than a missing one).
   */
  async retryDue(limit = 20): Promise<{ attempted: number }> {
    const db = getDb();
    const now = nowSec();
    const oldest = now - env.WEBHOOK_RETRY_MAX_AGE_HOURS * 3600;
    const due = db.prepare(`
      SELECT id FROM webhook_deliveries
      WHERE status = 'PENDING' AND next_retry_at <= ? AND created_at >= ?
      ORDER BY next_retry_at ASC
      LIMIT ?
    `).all(now, oldest, limit) as { id: string }[];

    let attempted = 0;
    for (const { id } of due) {
      try {
        if (await this.deliverWebhook(id, { requireDue: true })) attempted++;
      } catch (err) {
        console.error(`[Webhooks] retry of ${id} failed:`, err instanceof Error ? err.message : err);
      }
    }
    return { attempted };
  }

  private recordFailure(deliveryId: string, attempts: number, status: number | null, error: string): void {
    const db = getDb();
    if (attempts >= WEBHOOK_MAX_ATTEMPTS) {
      db.prepare(`
        UPDATE webhook_deliveries SET status = 'FAILED', last_error = ?, last_response_status = ?, attempts = ?, next_retry_at = NULL
        WHERE id = ?
      `).run(error, status, attempts, deliveryId);
      console.warn(`[Webhooks] delivery ${deliveryId} gave up after ${attempts} attempts: ${error.slice(0, 120)}`);
      return;
    }
    const nextRetry = nowSec() + (WEBHOOK_RETRY_DELAYS_SEC[attempts - 1] ?? WEBHOOK_RETRY_DELAYS_SEC.at(-1)!);
    db.prepare(`
      UPDATE webhook_deliveries
      SET status = 'PENDING', attempts = ?, last_error = ?, last_response_status = ?, next_retry_at = ?
      WHERE id = ?
    `).run(attempts, error, status, nextRetry, deliveryId);
  }
}

/** How long a claim on a delivery holds before the sweeper may try it again. */
export const WEBHOOK_CLAIM_LEASE_SEC = 120;
/** Total attempts, the first included. */
export const WEBHOOK_MAX_ATTEMPTS = 6;
/** Wait after attempt n before attempt n+1: 30s, 2m, 10m, 30m, 2h (~2h45m in all). */
export const WEBHOOK_RETRY_DELAYS_SEC = [30, 120, 600, 1800, 7200];

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

let sweepTimer: ReturnType<typeof setInterval> | null = null;
let sweeping = false;

/** Start the background retry sweeper (one sweep at a time per process). */
export function startWebhookRetrySweeper(service = new WebhookService()): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    service.retryDue()
      .then(({ attempted }) => { if (attempted) console.log(`[Webhooks] retried ${attempted} due deliveries`); })
      .catch((err) => console.error('[Webhooks] retry sweep failed:', err instanceof Error ? err.message : err))
      .finally(() => { sweeping = false; });
  }, env.WEBHOOK_RETRY_SWEEP_MS);
  sweepTimer.unref();
}

export function stopWebhookRetrySweeper(): void {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}
