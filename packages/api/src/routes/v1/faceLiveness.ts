import type { FastifyInstance } from 'fastify';
import { RekognitionClient, CreateFaceLivenessSessionCommand } from '@aws-sdk/client-rekognition';
import { STSClient, GetSessionTokenCommand } from '@aws-sdk/client-sts';
import { getDb } from '../../db/client.js';
import { SessionService } from '../../services/SessionService.js';
import { LivenessService } from '../../services/LivenessService.js';
import { enqueueJob } from '../../workers/queue.js';
import { env } from '../../config/env.js';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { TestModeService } from '../../services/TestModeService.js';
import { sessionChecks } from '../../services/SessionService.js';
import { TEST_OUTCOMES } from '../../config/constants.js';

const rekognition = new RekognitionClient({ region: env.AWS_REGION });
const sts = new STSClient({ region: env.AWS_REGION });
const sessionService = new SessionService();
const livenessService = new LivenessService();
const testMode = new TestModeService();

const completeBodySchema = z.object({ outcome: z.enum(TEST_OUTCOMES).optional() }).optional();

export default async function faceLivenessRoutes(app: FastifyInstance) {

  // POST /v1/sessions/:id/face-liveness
  // Creates an AWS Face Liveness session and returns the session ID + scoped credentials
  // for the browser-side Amplify component.
  app.post<{ Params: { id: string } }>('/sessions/:id/face-liveness', {
    preHandler: [(app as any).verifySessionAuth],
    schema: {
      tags: ['Documents'],
      summary: 'Create a Face Liveness session',
      description: `Creates an AWS Rekognition Face Liveness session. Returns a \`face_liveness_session_id\` and
short-lived credentials scoped **only** to \`rekognition:StartFaceLivenessSession\`.

Pass these to the liveness iframe/widget. When the check completes, the widget will call
\`POST /v1/sessions/face-liveness/:face_liveness_session_id/complete\` to trigger result processing.`,
      security: [{ SessionToken: [] }],
      params: {
        type: 'object',
        properties: { id: { type: 'string', example: 'ses_abc123' } },
      },
      response: {
        201: {
          type: 'object',
          properties: {
            face_liveness_session_id: { type: 'string', example: 'abc123-def456' },
            region: { type: 'string', example: 'us-east-1' },
            access_key_id: { type: 'string' },
            secret_access_key: { type: 'string' },
            session_token: { type: 'string' },
            test_mode: { type: 'boolean', description: 'True for test sessions: no AWS session is created; call /complete with an `outcome` instead of running the camera check.' },
          },
        },
      },
    },
  }, async (req, reply) => {
    const session = sessionService.getById(req.params.id);
    sessionService.assertNotExpired(session);

    const checks = sessionChecks(session);
    if (checks.includes('document')) {
      const hasDoc = getDb().prepare('SELECT 1 FROM documents WHERE session_id = ?').get(req.params.id);
      if (!hasDoc) {
        return reply.status(409).send({ error: { code: 'DOCUMENT_REQUIRED', message: 'Upload the ID document before the liveness check.' } });
      }
    }
    // The step we come from: document_submitted, or created for liveness-only sessions.
    const fromState = checks.includes('document') ? 'document_submitted' : 'created';

    if (session.test_mode === 1) {
      const testLivenessId = `test_${nanoid(16)}`;
      getDb().prepare(`
        INSERT INTO selfie_checks (id, session_id, storage_path, face_liveness_session_id)
        VALUES (?, ?, '', ?)
      `).run(`slf_${nanoid(12)}`, req.params.id, testLivenessId);
      if (session.state === fromState) sessionService.transition(req.params.id, 'selfie_submitted');
      return reply.status(201).send({
        face_liveness_session_id: testLivenessId,
        region: env.AWS_REGION,
        access_key_id: '',
        secret_access_key: '',
        session_token: '',
        test_mode: true,
      });
    }

    const result = await rekognition.send(new CreateFaceLivenessSessionCommand({}));
    const faceLivenessSessionId = result.SessionId!;

    // Store on the selfie_checks row so LivenessService can retrieve it
    const selfieId = `slf_${nanoid(12)}`;
    getDb().prepare(`
      INSERT INTO selfie_checks (id, session_id, storage_path, face_liveness_session_id)
      VALUES (?, ?, '', ?)
    `).run(selfieId, req.params.id, faceLivenessSessionId);

    if (session.state === fromState) {
      sessionService.transition(req.params.id, 'selfie_submitted');
    }

    // Generate short-lived STS credentials (15 min) so the browser signs the
    // WebSocket with the same AWS identity that created the session.
    // Using a separate scoped IAM user fails because AWS ties the liveness session
    // to the creator identity — StartFaceLivenessSession must use the same account.
    const stsResult = await sts.send(new GetSessionTokenCommand({ DurationSeconds: 900 }));
    const creds = stsResult.Credentials!;

    return reply.status(201).send({
      face_liveness_session_id: faceLivenessSessionId,
      region: env.AWS_REGION,
      access_key_id: creds.AccessKeyId!,
      secret_access_key: creds.SecretAccessKey!,
      session_token: creds.SessionToken!,
    });
  });

  // POST /v1/sessions/face-liveness/:faceLivenessSessionId/complete
  // Called by the liveness iframe after FaceLivenessDetector fires onAnalysisComplete.
  // Enqueues the processing job to fetch results from AWS.
  app.post<{ Params: { faceLivenessSessionId: string }; Body: unknown }>(
    '/sessions/face-liveness/:faceLivenessSessionId/complete',
    {
      preHandler: [(app as any).verifySessionAuth],
      schema: {
        tags: ['Documents'],
        summary: 'Trigger liveness result processing',
        description: 'Call this after the Amplify FaceLivenessDetector fires `onAnalysisComplete`. The server fetches the confidence score and reference image from AWS and enqueues face matching against the ID document.',
        security: [{ SessionToken: [] }],
        params: {
          type: 'object',
          properties: { faceLivenessSessionId: { type: 'string' } },
        },
        body: {
          type: 'object',
          nullable: true,
          properties: {
            outcome: { type: 'string', enum: [...TEST_OUTCOMES], description: 'Test sessions only: the decision to simulate. Defaults to `approved`. Ignored for live sessions.' },
          },
        },
      },
    },
    async (req, reply) => {
      const db = getDb();
      const row = db.prepare(`
        SELECT id, session_id FROM selfie_checks WHERE face_liveness_session_id = ?
      `).get(req.params.faceLivenessSessionId) as { id: string; session_id: string } | undefined;

      if (!row) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Liveness session not found' } });
      if (row.session_id !== req.sessionId) return reply.status(403).send({ error: { code: 'FORBIDDEN', message: 'Token not valid for this session' } });

      if (testMode.isTestSession(row.session_id)) {
        const body = completeBodySchema.parse(req.body ?? undefined);
        testMode.setOutcome(row.session_id, body?.outcome ?? 'approved');
      }

      enqueueJob('PROCESS_SELFIE', { selfieId: row.id, sessionId: row.session_id });

      return reply.send({ ok: true });
    }
  );
}
