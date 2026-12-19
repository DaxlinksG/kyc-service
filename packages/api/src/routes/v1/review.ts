import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { readFileSync, existsSync } from 'fs';
import { join, normalize } from 'path';
import { getDb } from '../../db/client.js';
import { env } from '../../config/env.js';
import { SessionService } from '../../services/SessionService.js';
import { WebhookService } from '../../services/WebhookService.js';
import { NotFoundError } from '../../types/errors.js';

const sessionService = new SessionService();
const webhookService = new WebhookService();

const decisionSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  reason: z.string().trim().max(500).optional(),
  actor: z.string().trim().max(200).optional(),
});

const IMAGE_KINDS = ['selfie', 'document', 'document_back', 'address'] as const;
type ImageKind = (typeof IMAGE_KINDS)[number];

function sniffContentType(buf: Buffer): string {
  if (buf[0] === 0x25 && buf[1] === 0x50) return 'application/pdf';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0x52 && buf[1] === 0x49) return 'image/webp';
  return 'image/jpeg';
}

/**
 * Merchant-side review: lets a merchant decide its own `manual_review` sessions
 * and fetch the captured images to review them. Scoped to the caller's merchant.
 */
export default async function reviewRoutes(app: FastifyInstance) {
  // POST /v1/sessions/:id/decision
  app.post<{ Params: { id: string } }>('/sessions/:id/decision', {
    preHandler: [(app as any).verifyMerchantAuth],
    schema: {
      tags: ['Sessions'],
      summary: 'Decide a session under review',
      description: 'Approve or reject one of your own sessions that is in `manual_review`. Fires the `session.approved` or `session.rejected` webhook with `data.manual = true`. The automated `risk_score` is kept; your decision is returned under `review`.',
      security: [{ ApiKey: [] }],
      params: { type: 'object', properties: { id: { type: 'string', example: 'ses_abc123' } } },
      body: {
        type: 'object',
        required: ['decision'],
        properties: {
          decision: { type: 'string', enum: ['approved', 'rejected'] },
          reason: { type: 'string', description: 'Why. Required when rejecting.', example: 'Photo on the ID does not match the person.' },
          actor: { type: 'string', description: 'Who decided (for your audit trail), e.g. a staff email.', example: 'ops@acme.com' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            state: { type: 'string' },
            review: {
              type: 'object',
              properties: {
                decision: { type: 'string' },
                reason: { type: 'string', nullable: true },
                actor: { type: 'string', nullable: true },
                reviewed_at: { type: 'number' },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const body = decisionSchema.parse(request.body);
    if (body.decision === 'rejected' && !body.reason) {
      return reply.status(422).send({ error: { code: 'REASON_REQUIRED', message: 'Give a reason when rejecting.' } });
    }

    const db = getDb();
    const session = sessionService.getById(request.params.id, request.merchantId);
    if (session.state !== 'manual_review') {
      return reply.status(409).send({
        error: { code: 'INVALID_STATE', message: `Only sessions under review can be decided. This one is ${session.state}.` },
      });
    }

    const now = Math.floor(Date.now() / 1000);
    // Conditional update guards against two reviewers deciding at once.
    const res = db.prepare(`
      UPDATE sessions
      SET state = ?, review_decision = ?, review_reason = ?, review_actor = ?, reviewed_at = ?, updated_at = ?
      WHERE id = ? AND state = 'manual_review'
    `).run(body.decision, body.decision, body.reason ?? null, body.actor ?? null, now, now, session.id);
    if (res.changes === 0) {
      return reply.status(409).send({ error: { code: 'INVALID_STATE', message: 'This session was already decided.' } });
    }

    await webhookService.dispatch(session.id, `session.${body.decision}` as any, {
      manual: true,
      decision: body.decision,
      reason: body.reason ?? null,
      actor: body.actor ?? null,
    });

    return reply.send({
      id: session.id,
      state: body.decision,
      review: { decision: body.decision, reason: body.reason ?? null, actor: body.actor ?? null, reviewed_at: now },
    });
  });

  // GET /v1/sessions/:id/images/:kind
  app.get<{ Params: { id: string; kind: string } }>('/sessions/:id/images/:kind', {
    preHandler: [(app as any).verifyMerchantAuth],
    schema: {
      tags: ['Sessions'],
      summary: 'Download a captured image',
      description: 'Returns the raw image for one of your sessions. `selfie` is the reference frame from the liveness check; `document` / `document_back` are the ID sides; `address` is the address proof. 404 when the step was not captured.',
      security: [{ ApiKey: [] }],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          kind: { type: 'string', enum: [...IMAGE_KINDS] },
        },
      },
    },
  }, async (request, reply) => {
    const kind = request.params.kind as ImageKind;
    const session = sessionService.getById(request.params.id, request.merchantId);
    const db = getDb();

    let row: { storage_path: string } | undefined;
    if (kind === 'selfie') {
      row = db.prepare(`SELECT storage_path FROM selfie_checks WHERE session_id = ? AND storage_path != '' ORDER BY created_at DESC LIMIT 1`).get(session.id) as any;
    } else if (kind === 'document' || kind === 'document_back') {
      row = db.prepare(`SELECT storage_path FROM documents WHERE session_id = ? AND side = ? ORDER BY created_at DESC LIMIT 1`)
        .get(session.id, kind === 'document' ? 'FRONT' : 'BACK') as any;
    } else if (kind === 'address') {
      row = db.prepare(`SELECT storage_path FROM address_checks WHERE session_id = ? ORDER BY created_at DESC LIMIT 1`).get(session.id) as any;
    }
    if (!row?.storage_path) throw new NotFoundError('Image', `${session.id}/${kind}`);

    // storage_path is written by this service, but keep reads inside STORAGE_PATH.
    const root = normalize(env.STORAGE_PATH);
    const full = normalize(join(root, row.storage_path));
    if (!full.startsWith(root) || !existsSync(full)) throw new NotFoundError('Image', `${session.id}/${kind}`);

    const buf = readFileSync(full);
    return reply
      .header('Content-Type', sniffContentType(buf))
      .header('Cache-Control', 'private, no-store')
      .send(buf);
  });
}
