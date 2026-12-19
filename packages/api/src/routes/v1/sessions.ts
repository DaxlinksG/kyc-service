import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SessionService, normaliseChecks, sessionChecks } from '../../services/SessionService.js';
import { RiskScoringService } from '../../services/RiskScoringService.js';
import { getDb } from '../../db/client.js';
import type { DbDocument, DbSelfieCheck, DbAddressCheck, DbPepCheck } from '../../db/schema.js';

const sessionService = new SessionService();
const riskService = new RiskScoringService();

const createSessionSchema = z.object({
  externalId: z.string().optional(),
  external_id: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
  redirect_url: z.string().url().optional(),
  checks: z.array(z.string()).optional(),
});

const sessionResponseSchema = {
  type: 'object',
  properties: {
    session_id: { type: 'string', example: 'ses_abc123' },
    session_token: { type: 'string', description: 'Pass this to your frontend widget or upload calls, or send it as a hosted link. Lasts SESSION_TOKEN_TTL_HOURS (default 2; set it to SESSION_TTL_HOURS when you send links people open later).' },
    expires_at: { type: 'number', example: 1780180945 },
    widget_url: { type: 'string', example: 'https://kyc.zeehfi.ca/widget?token=eyJ...' },
    checks: { type: 'array', items: { type: 'string' }, example: ['document', 'liveness'] },
    test_mode: { type: 'boolean' },
  },
};

const sessionDetailSchema = {
  description: 'Session details',
  type: 'object',
  properties: {
    id: { type: 'string', example: 'ses_abc123' },
    external_id: { type: 'string', nullable: true, description: 'Your internal user ID passed at session creation.' },
    state: {
      type: 'string',
      enum: ['created', 'document_submitted', 'selfie_submitted', 'address_submitted', 'processing', 'approved', 'rejected', 'manual_review', 'expired'],
      description: '`approved` = verified ✓ · `rejected` = failed · `manual_review` = pending admin · `processing` = running checks',
    },
    created_at: { type: 'number', description: 'Unix timestamp.' },
    updated_at: { type: 'number', description: 'Unix timestamp of last state change.' },
    expires_at: { type: 'number', description: 'Unix timestamp. Session token is invalid after this.' },
    metadata: { type: 'object', nullable: true, additionalProperties: true, description: 'Arbitrary JSON stored at session creation.' },
    identity_reused: {
      type: 'boolean',
      description: 'True when this session matched a previously approved identity — document and address steps were auto-approved, only liveness was required.',
    },
    identity_id: {
      type: 'string',
      nullable: true,
      description: 'ID of the kyc_identities record linked to this session, if any.',
    },
    verification_link_id: {
      type: 'string',
      nullable: true,
      description: 'ID of the verification link that created this session, if opened via a no-code link.',
    },
    checks: {
      type: 'array',
      items: { type: 'string', enum: ['document', 'liveness', 'address'] },
      description: 'Steps this session runs.',
    },
    test_mode: { type: 'boolean', description: 'True for sessions created with a `kyc_test_` key — results are fixtures.' },
    review: {
      type: 'object',
      nullable: true,
      description: 'Present once a reviewer decided a `manual_review` session. `state` already reflects this decision; `risk_score` stays the automated result.',
      properties: {
        decision: { type: 'string', enum: ['approved', 'rejected'] },
        reason: { type: 'string', nullable: true },
        actor: { type: 'string', nullable: true },
        reviewed_at: { type: 'number' },
      },
    },
    document_check: {
      type: 'object',
      nullable: true,
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['PENDING', 'PROCESSING', 'DONE', 'FAILED'] },
        document_type: { type: 'string', example: 'PASSPORT' },
        side: { type: 'string', example: 'FRONT' },
        confidence: { type: 'number', nullable: true, description: '0–1. Confidence in OCR/MRZ extraction quality.' },
        parsed: {
          type: 'object',
          nullable: true,
          additionalProperties: true,
          description: 'Extracted fields: fullName, dateOfBirth, documentNumber, expiryDate, nationality, mrzDetected.',
        },
      },
    },
    selfie_check: {
      type: 'object',
      nullable: true,
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['PENDING', 'PROCESSING', 'DONE', 'FAILED'] },
        face_detected: { type: 'boolean' },
        liveness_score: { type: 'number', nullable: true, description: '0–1. ≥ 0.7 = live person confirmed.' },
        match_score: { type: 'number', nullable: true, description: '0–1. ≥ 0.6 = selfie matches ID document.' },
      },
    },
    address_check: {
      type: 'object',
      nullable: true,
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['PENDING', 'PROCESSING', 'DONE', 'FAILED'] },
        document_type: { type: 'string', example: 'UTILITY_BILL' },
        name_match_score: { type: 'number', nullable: true, description: '0–1. How closely the name on the address doc matches the ID.' },
        confidence: { type: 'number', nullable: true, description: '0–1. OCR confidence on the address document.' },
        parsed: {
          type: 'object',
          nullable: true,
          additionalProperties: true,
          description: 'Extracted fields: fullName, address, documentDate.',
        },
      },
    },
    risk_score: {
      type: 'object',
      nullable: true,
      description: 'Only present when state is `approved`, `rejected`, or `manual_review`.',
      properties: {
        decision: { type: 'string', enum: ['approved', 'rejected', 'manual_review'] },
        reason: { type: 'string', description: 'Human-readable explanation of a rejected/manual_review decision. Absent when approved.' },
        score: { type: 'number', description: 'Weighted aggregate 0–1. ≥ 0.80 = approved · 0.55–0.79 = manual_review · < 0.55 = rejected.' },
        factors: {
          type: 'object',
          properties: {
            documentConfidence: { type: 'number' },
            livenessScore: { type: 'number' },
            matchScore: { type: 'number', nullable: true, description: 'Null when the session has no document to match against.' },
            addressNameMatch: { type: 'number', nullable: true },
            hardFails: { type: 'array', items: { type: 'string' }, description: 'List of hard-fail conditions that forced score to 0.' },
          },
        },
      },
    },
    pep_check: {
      type: 'object',
      nullable: true,
      description: 'Present only if the merchant has PEP/sanctions screening enabled.',
      properties: {
        status: { type: 'string', enum: ['PENDING', 'DONE', 'FAILED'] },
        result: { type: 'string', nullable: true, enum: ['clear', 'pep_hit', 'sanctions_hit'], description: '`clear` = no match · `pep_hit` = politically exposed person → manual review · `sanctions_hit` = hard fail → rejected' },
        matched_name: { type: 'string', nullable: true },
        matched_list: { type: 'string', nullable: true, description: '`OFAC_SDN` or `UN_CONSOLIDATED`' },
        match_score: { type: 'number', nullable: true },
      },
    },
  },
};

export default async function sessionRoutes(app: FastifyInstance) {
  // POST /v1/sessions
  app.post('/sessions', {
    preHandler: [(app as any).verifyMerchantAuth],
    schema: {
      tags: ['Sessions'],
      summary: 'Create a KYC session',
      description: 'Creates a new verification session for a user. Call this from your server when a user begins KYC onboarding. Returns a `session_token` to pass to your frontend — never expose your API key in the browser.',
      security: [{ ApiKey: [] }],
      body: {
        type: 'object',
        properties: {
          externalId: {
            type: 'string',
            description: 'Your internal user or application ID. Used to correlate the KYC result with your own records.',
            example: 'user_123',
          },
          metadata: {
            type: 'object',
            description: 'Any additional data to store with this session (e.g. email, plan).',
            example: { email: 'jane@example.com', plan: 'premium' },
          },
          redirect_url: {
            type: 'string',
            description: 'URL to redirect the user to after the widget completes.',
            example: 'https://your-app.com/onboarding/complete',
          },
          checks: {
            type: 'array',
            items: { type: 'string' },
            description: 'Steps to run (`document`, `liveness`, `address`). `liveness` is always required; `address` needs `document`. Omit for the full flow. Examples: `["liveness"]`, `["document","liveness"]`, `["document","liveness","address"]`.',
            example: ['document', 'liveness'],
          },
        },
        required: [],
      },
      response: {
        201: {
          description: 'Session created successfully',
          ...sessionResponseSchema,
        },
      },
    },
  }, async (request, reply) => {
    const body = createSessionSchema.parse(request.body);
    const checks = normaliseChecks(body.checks);
    const result = sessionService.create({
      merchantId: request.merchantId!,
      externalId: body.externalId ?? body.external_id,
      metadata: body.metadata,
      redirectUrl: body.redirect_url,
      checks,
      testMode: request.apiKeyMode === 'test',
    });

    return reply.status(201).send({
      session_id: result.sessionId,
      session_token: result.sessionToken,
      expires_at: result.expiresAt,
      widget_url: result.widgetUrl,
      checks,
      test_mode: request.apiKeyMode === 'test',
    });
  });

  // GET /v1/sessions/:id
  app.get<{ Params: { id: string } }>('/sessions/:id', {
    preHandler: [(app as any).verifyMerchantAuth],
    schema: {
      tags: ['Sessions'],
      summary: 'Get session details',
      description: 'Returns the full session including document check results, selfie/liveness scores, address verification, and the final risk score decision.',
      security: [{ ApiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Session ID', example: 'ses_abc123' },
        },
      },
      response: {
        200: sessionDetailSchema,
      },
    },
  }, async (request, reply) => {
    const session = sessionService.getById(request.params.id, request.merchantId);
    return reply.send(formatSession(session.id));
  });

  // GET /v1/sessions — paginated list of THIS merchant's sessions
  app.get('/sessions', {
    preHandler: [(app as any).verifyMerchantAuth],
    schema: {
      tags: ['Sessions'],
      summary: 'List your sessions',
      description: 'Returns a paginated, filterable list of the KYC sessions belonging to your merchant account, newest first. Scoped automatically to your API key — you only ever see your own sessions.',
      security: [{ ApiKey: [] }],
      querystring: {
        type: 'object',
        properties: {
          page: { type: 'number', default: 1, description: 'Page number (1-based).' },
          limit: { type: 'number', default: 20, description: 'Results per page (max 100).' },
          state: {
            type: 'string',
            enum: ['created', 'document_submitted', 'selfie_submitted', 'address_submitted', 'processing', 'approved', 'rejected', 'manual_review', 'expired'],
            description: 'Filter by session state.',
          },
          search: { type: 'string', description: 'Match against session ID or your external_id.' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', example: 'ses_abc123' },
                  external_id: { type: 'string', nullable: true },
                  state: { type: 'string' },
                  created_at: { type: 'number' },
                  updated_at: { type: 'number' },
                  doc_confidence: { type: 'number', nullable: true },
                  liveness_score: { type: 'number', nullable: true },
                  match_score: { type: 'number', nullable: true },
                  name_match_score: { type: 'number', nullable: true },
                },
              },
            },
            pagination: {
              type: 'object',
              properties: {
                page: { type: 'number' },
                limit: { type: 'number' },
                total: { type: 'number' },
                pages: { type: 'number' },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = z.object({
      page: z.coerce.number().min(1).default(1),
      limit: z.coerce.number().min(1).max(100).default(20),
      state: z.string().optional(),
      search: z.string().trim().optional(),
    }).parse(request.query);

    const db = getDb();
    const offset = (query.page - 1) * query.limit;

    let where = 'WHERE s.merchant_id = ?';
    const params: unknown[] = [request.merchantId];

    if (query.state) { where += ' AND s.state = ?'; params.push(query.state); }
    if (query.search) {
      where += ' AND (s.id LIKE ? OR s.external_id LIKE ?)';
      const like = `%${query.search}%`;
      params.push(like, like);
    }

    const sessions = db.prepare(`
      SELECT s.id, s.external_id, s.state, s.created_at, s.updated_at,
             d.confidence as doc_confidence,
             sl.liveness_score, sl.match_score,
             a.name_match_score
      FROM sessions s
      LEFT JOIN documents d ON d.session_id = s.id AND d.side = 'FRONT'
      LEFT JOIN selfie_checks sl ON sl.session_id = s.id
      LEFT JOIN address_checks a ON a.session_id = s.id
      ${where}
      ORDER BY s.created_at DESC
      LIMIT ? OFFSET ?
    `).all([...params, query.limit, offset]);

    const total = (db.prepare(`SELECT COUNT(*) as n FROM sessions s ${where}`).get(params) as any).n;

    return reply.send({
      data: sessions,
      pagination: { page: query.page, limit: query.limit, total, pages: Math.ceil(total / query.limit) },
    });
  });

  // GET /v1/metrics — overview stats scoped to THIS merchant
  app.get('/metrics', {
    preHandler: [(app as any).verifyMerchantAuth],
    schema: {
      tags: ['Sessions'],
      summary: 'Your account metrics',
      description: 'Aggregate KYC statistics for your merchant account: session totals, decision breakdown, and approval rate. Scoped automatically to your API key.',
      security: [{ ApiKey: [] }],
      response: {
        200: {
          type: 'object',
          properties: {
            total_sessions: { type: 'number' },
            sessions_today: { type: 'number' },
            approved: { type: 'number' },
            rejected: { type: 'number' },
            manual_review: { type: 'number' },
            processing: { type: 'number', description: 'Sessions actively being scored.' },
            in_progress: { type: 'number', description: 'Sessions awaiting user uploads.' },
            approval_rate: { type: 'number', description: 'approved ÷ (approved + rejected + manual_review), 0–1. Null-safe: 0 when no completed sessions.' },
          },
        },
      },
    },
  }, async (request, reply) => {
    const db = getDb();
    const merchantId = request.merchantId;

    const total = (db.prepare('SELECT COUNT(*) as n FROM sessions WHERE merchant_id = ?').get(merchantId) as any).n;
    const byState = db.prepare('SELECT state, COUNT(*) as n FROM sessions WHERE merchant_id = ? GROUP BY state').all(merchantId) as { state: string; n: number }[];
    const today = Math.floor(Date.now() / 1000) - 86400;
    const todayCount = (db.prepare('SELECT COUNT(*) as n FROM sessions WHERE merchant_id = ? AND created_at > ?').get(merchantId, today) as any).n;

    const stateMap = Object.fromEntries(byState.map((r) => [r.state, r.n]));
    const approved = stateMap['approved'] ?? 0;
    const rejected = stateMap['rejected'] ?? 0;
    const manualReview = stateMap['manual_review'] ?? 0;
    const completed = approved + rejected + manualReview;

    return reply.send({
      total_sessions: total,
      sessions_today: todayCount,
      approved,
      rejected,
      manual_review: manualReview,
      processing: stateMap['processing'] ?? 0,
      in_progress: (stateMap['document_submitted'] ?? 0) + (stateMap['selfie_submitted'] ?? 0) + (stateMap['address_submitted'] ?? 0),
      approval_rate: completed > 0 ? approved / completed : 0,
    });
  });

  // GET /v1/me — identify the merchant behind the current API key
  app.get('/me', {
    preHandler: [(app as any).verifyMerchantAuth],
    schema: {
      tags: ['Sessions'],
      summary: 'Identify your account',
      description: 'Returns the merchant account associated with the current API key. Useful for confirming which account a key belongs to.',
      security: [{ ApiKey: [] }],
      response: {
        200: {
          type: 'object',
          properties: {
            merchant_id: { type: 'string' },
            name: { type: 'string', nullable: true },
            pep_screening_enabled: { type: 'boolean' },
            created_at: { type: 'number', nullable: true },
          },
        },
      },
    },
  }, async (request, reply) => {
    const db = getDb();
    const merchant = db.prepare('SELECT id, name, pep_screening_enabled, created_at FROM merchants WHERE id = ?')
      .get(request.merchantId) as any;
    return reply.send({
      merchant_id: request.merchantId,
      name: merchant?.name ?? null,
      pep_screening_enabled: !!merchant?.pep_screening_enabled,
      created_at: merchant?.created_at ?? null,
    });
  });

  // GET /v1/sessions/:id/status — accepts both merchant API key and session token
  app.get<{ Params: { id: string } }>('/sessions/:id/status', {
    preHandler: [(app as any).verifyAnyAuth],
    schema: {
      tags: ['Sessions'],
      summary: 'Poll session status',
      description: 'Lightweight endpoint to poll for the current state. Use this if you are not using webhooks.',
      security: [{ ApiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string', example: 'ses_abc123' },
        },
      },
      response: {
        200: sessionDetailSchema,
      },
    },
  }, async (request, reply) => {
    const session = sessionService.getById(request.params.id, request.merchantId);
    return reply.send(formatSession(session.id));
  });
}

function formatSession(sessionId: string) {
  const db = getDb();
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as any;

  const doc = db.prepare("SELECT * FROM documents WHERE session_id = ? AND side = 'FRONT' ORDER BY created_at DESC LIMIT 1")
    .get(sessionId) as DbDocument | undefined;
  const selfie = db.prepare('SELECT * FROM selfie_checks WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(sessionId) as DbSelfieCheck | undefined;
  const address = db.prepare('SELECT * FROM address_checks WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(sessionId) as DbAddressCheck | undefined;
  const pepCheck = db.prepare('SELECT * FROM pep_checks WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(sessionId) as DbPepCheck | undefined;

  const result: Record<string, unknown> = {
    id: session.id,
    external_id: session.external_id ?? null,
    state: session.state,
    created_at: session.created_at,
    updated_at: session.updated_at,
    expires_at: session.expires_at,
    metadata: session.metadata ? JSON.parse(session.metadata) : null,
    identity_reused: !!session.identity_id,
    identity_id: session.identity_id ?? null,
    verification_link_id: session.verification_link_id ?? null,
    checks: sessionChecks(session),
    test_mode: session.test_mode === 1,
    review: session.review_decision
      ? {
          decision: session.review_decision,
          reason: session.review_reason ?? null,
          actor: session.review_actor ?? null,
          reviewed_at: session.reviewed_at,
        }
      : null,
  };

  if (doc) {
    result['document_check'] = {
      id: doc.id,
      status: doc.status,
      document_type: doc.document_type,
      side: doc.side,
      parsed: doc.ocr_parsed ? JSON.parse(doc.ocr_parsed) : null,
      confidence: doc.confidence,
    };
  }

  if (selfie) {
    result['selfie_check'] = {
      id: selfie.id,
      status: selfie.status,
      face_detected: selfie.face_detected === 1,
      liveness_score: selfie.liveness_score,
      match_score: selfie.match_score,
    };
  }

  if (address) {
    result['address_check'] = {
      id: address.id,
      status: address.status,
      document_type: address.document_type,
      parsed: address.ocr_parsed ? JSON.parse(address.ocr_parsed) : null,
      name_match_score: address.name_match_score,
      confidence: address.confidence,
    };
  }

  if (['approved', 'rejected', 'manual_review'].includes(session.state)) {
    // Automated result. A reviewer's later decision is in `review` and `state`.
    result['risk_score'] = riskService.score(sessionId);
  }

  if (pepCheck) {
    result['pep_check'] = {
      status: pepCheck.status,
      result: pepCheck.result ?? null,
      matched_name: pepCheck.matched_name ?? null,
      matched_list: pepCheck.matched_list ?? null,
      match_score: pepCheck.match_score ?? null,
    };
  }

  return result;
}
