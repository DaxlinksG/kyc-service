import { getDb } from '../db/client.js';
import type { DbSession } from '../db/schema.js';
import { env } from '../config/env.js';
import { nanoid } from 'nanoid';
import { signSessionToken, hashSessionToken } from '../lib/tokenManager.js';
import { KycError, NotFoundError, SessionExpiredError, InvalidStateError } from '../types/errors.js';
import { DEFAULT_CHECKS, type KycCheck, type SessionState } from '../config/constants.js';

export interface CreateSessionOptions {
  merchantId: string;
  externalId?: string;
  metadata?: Record<string, unknown>;
  redirectUrl?: string;
  /** Steps to run. Defaults to the full flow (document, liveness, address). */
  checks?: KycCheck[];
  /** True when created with a kyc_test_ key. */
  testMode?: boolean;
}

/** Parse a session's checks column; falls back to the full flow for legacy rows. */
export function sessionChecks(session: Pick<DbSession, 'checks'> | { checks?: string | null }): KycCheck[] {
  try {
    const parsed = JSON.parse(session.checks ?? '');
    if (Array.isArray(parsed) && parsed.length > 0) return parsed as KycCheck[];
  } catch { /* legacy row */ }
  return [...DEFAULT_CHECKS];
}

/**
 * Normalise a requested check list: liveness is mandatory, address requires a
 * document (its name is matched against the ID). Order is fixed so the widget
 * always runs document → liveness → address.
 */
export function normaliseChecks(requested?: string[] | null): KycCheck[] {
  if (!requested || requested.length === 0) return [...DEFAULT_CHECKS];
  const set = new Set(requested.map((c) => c.toLowerCase()));
  for (const c of set) {
    if (c !== 'document' && c !== 'liveness' && c !== 'address') {
      throw new InvalidChecksError(`Unknown check "${c}". Allowed: document, liveness, address.`);
    }
  }
  if (!set.has('liveness')) throw new InvalidChecksError('"liveness" is required in every session.');
  if (set.has('address') && !set.has('document')) {
    throw new InvalidChecksError('"address" needs "document" — the name on the address proof is matched against the ID.');
  }
  return (['document', 'liveness', 'address'] as KycCheck[]).filter((c) => set.has(c));
}

export class InvalidChecksError extends KycError {
  constructor(message: string) {
    super(message, 'INVALID_CHECKS', 422);
  }
}

export interface CreatedSession {
  sessionId: string;
  sessionToken: string;
  expiresAt: number;
  widgetUrl: string;
}

export class SessionService {
  create(opts: CreateSessionOptions): CreatedSession {
    const db = getDb();
    const sessionId = `ses_${nanoid(16)}`;
    const expiresAt = Math.floor(Date.now() / 1000) + env.SESSION_TTL_HOURS * 3600;

    const sessionToken = signSessionToken({
      sub: sessionId,
      merchant_id: opts.merchantId,
    });
    const tokenHash = hashSessionToken(sessionToken);

    db.prepare(`
      INSERT INTO sessions (id, merchant_id, state, session_token_hash, external_id, metadata, redirect_url, expires_at, checks, test_mode)
      VALUES (?, ?, 'created', ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      opts.merchantId,
      tokenHash,
      opts.externalId ?? null,
      opts.metadata ? JSON.stringify(opts.metadata) : null,
      opts.redirectUrl ?? null,
      expiresAt,
      JSON.stringify(opts.checks ?? DEFAULT_CHECKS),
      opts.testMode ? 1 : 0,
    );

    return {
      sessionId,
      sessionToken,
      expiresAt,
      widgetUrl: `/verify?session_token=${sessionToken}`,
    };
  }

  getById(sessionId: string, merchantId?: string): DbSession {
    const db = getDb();
    const row = db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as DbSession | undefined;

    if (!row) throw new NotFoundError('Session', sessionId);
    if (merchantId && row.merchant_id !== merchantId) throw new NotFoundError('Session', sessionId);

    return row;
  }

  assertNotExpired(session: DbSession): void {
    if (session.state === 'expired') throw new SessionExpiredError();
    const now = Math.floor(Date.now() / 1000);
    if (now > session.expires_at) {
      this.transition(session.id, 'expired');
      throw new SessionExpiredError();
    }
  }

  transition(sessionId: string, newState: SessionState): void {
    const db = getDb();
    const now = Math.floor(Date.now() / 1000);
    db.prepare(`
      UPDATE sessions SET state = ?, updated_at = ? WHERE id = ?
    `).run(newState, now, sessionId);
  }

  assertCanTransitionTo(session: DbSession, newState: SessionState): void {
    const allowed: Partial<Record<SessionState, SessionState[]>> = {
      // Liveness-only sessions go straight from created to selfie_submitted.
      created: ['document_submitted', 'selfie_submitted', 'expired'],
      document_submitted: ['selfie_submitted', 'expired'],
      selfie_submitted: ['address_submitted', 'processing', 'expired'],
      address_submitted: ['processing', 'expired'],
      processing: ['approved', 'rejected', 'manual_review'],
      manual_review: ['approved', 'rejected'],
    };
    const allowedNext = allowed[session.state] ?? [];
    if (!allowedNext.includes(newState)) {
      throw new InvalidStateError(session.state, newState);
    }
  }
}
