import { registerProcessor } from './queue.js';
import { DocumentService } from '../services/DocumentService.js';
import { LivenessService } from '../services/LivenessService.js';
import { AddressService } from '../services/AddressService.js';
import { RiskScoringService } from '../services/RiskScoringService.js';
import { IdentityService } from '../services/IdentityService.js';
import { PepScreeningService } from '../services/PepScreeningService.js';
import { PepSyncService } from '../services/PepSyncService.js';
import { FaceIndexService } from '../services/FaceIndexService.js';
import { SessionService } from '../services/SessionService.js';
import { WebhookService } from '../services/WebhookService.js';
import { TestModeService } from '../services/TestModeService.js';
import { sessionChecks } from '../services/SessionService.js';
import { enqueueJob } from './queue.js';
import { getDb } from '../db/client.js';
import type { DbSession } from '../db/schema.js';

const sessionService = new SessionService();
const documentService = new DocumentService();
const livenessService = new LivenessService();
const addressService = new AddressService();
const riskService = new RiskScoringService();
const identityService = new IdentityService();
const pepService = new PepScreeningService();
const pepSyncService = new PepSyncService();
const faceIndexService = new FaceIndexService();
const webhookService = new WebhookService();
const testMode = new TestModeService();

export function registerAllProcessors(): void {
  registerProcessor('PROCESS_DOCUMENT', async ({ documentId, sessionId }) => {
    if (testMode.isTestSession(sessionId as string)) {
      try { testMode.completeDocument(documentId as string); } finally { checkAndScoreIfReady(sessionId as string); }
      return;
    }
    try {
      await documentService.process(documentId as string);
      const db = getDb();
      const session = db.prepare('SELECT merchant_id, pep_screening_enabled FROM sessions s JOIN merchants m ON m.id = s.merchant_id WHERE s.id = ?').get(sessionId as string) as { merchant_id: string; pep_screening_enabled: number } | undefined;
      if (session) {
        // Check if MRZ matches a known approved identity
        identityService.checkIdentityMatch(sessionId as string, session.merchant_id);
        // Enqueue PEP screening if merchant has it enabled
        if (session.pep_screening_enabled) {
          enqueueJob('SCREEN_PEP', { sessionId: sessionId as string });
        }
      }
    } finally {
      checkAndScoreIfReady(sessionId as string);
    }
  });

  registerProcessor('PROCESS_SELFIE', async ({ selfieId, sessionId }) => {
    if (testMode.isTestSession(sessionId as string)) {
      try { testMode.completeSelfie(selfieId as string, sessionId as string); } finally { checkAndScoreIfReady(sessionId as string); }
      return;
    }
    try {
      await livenessService.process(selfieId as string, sessionId as string);
    } finally {
      checkAndScoreIfReady(sessionId as string);
    }
  });

  registerProcessor('PROCESS_ADDRESS', async ({ addressId, sessionId }) => {
    if (testMode.isTestSession(sessionId as string)) {
      try { testMode.completeAddress(addressId as string); } finally { checkAndScoreIfReady(sessionId as string); }
      return;
    }
    try {
      await addressService.process(addressId as string);
    } finally {
      checkAndScoreIfReady(sessionId as string);
    }
  });

  registerProcessor('SCORE_SESSION', async ({ sessionId }) => {
    const id = sessionId as string;
    const result = riskService.score(id);
    sessionService.transition(id, result.decision);

    // If approved: record identity for reuse + index face for dedup.
    // Never for test sessions — fixtures must not pollute live identity data.
    if (result.decision === 'approved' && !testMode.isTestSession(id)) {
      const db = getDb();
      const session = db.prepare('SELECT merchant_id FROM sessions WHERE id = ?').get(id) as { merchant_id: string } | undefined;
      if (session) {
        await identityService.recordApprovedIdentity(id, session.merchant_id);

        // Index the face into the Rekognition collection for future dedup.
        // Active liveness selfies have empty storage_path (frame lives in AWS);
        // fall back to the ID document front photo which contains the user's face.
        const { readFileSync: _readFile } = await import('fs');
        const { join: _join } = await import('path');
        const { env: _env } = await import('../config/env.js');

        const selfieRow = db.prepare(`
          SELECT storage_path FROM selfie_checks
          WHERE session_id = ? AND status = 'DONE' ORDER BY created_at DESC LIMIT 1
        `).get(id) as { storage_path: string } | undefined;

        const faceImagePath = (selfieRow?.storage_path)
          ? _join(_env.STORAGE_PATH, selfieRow.storage_path)
          : (() => {
              const docRow = db.prepare(`
                SELECT storage_path FROM documents
                WHERE session_id = ? AND side = 'FRONT' AND status = 'DONE'
                ORDER BY created_at DESC LIMIT 1
              `).get(id) as { storage_path: string } | undefined;
              return docRow ? _join(_env.STORAGE_PATH, docRow.storage_path) : null;
            })();

        if (faceImagePath) {
          await faceIndexService.indexFace(id, session.merchant_id, _readFile(faceImagePath));
        } else {
          console.warn(`[FaceIndex] No face image available for session ${id} — skipping index`);
        }
      }
    }

    await webhookService.dispatch(id, `session.${result.decision}` as any, { result });
  });

  registerProcessor('DELIVER_WEBHOOK', async ({ deliveryId }) => {
    await webhookService.deliverWebhook(deliveryId as string, { requireDue: false });
  });

  registerProcessor('SCREEN_PEP', async ({ sessionId }) => {
    await pepService.screen(sessionId as string);
    checkAndScoreIfReady(sessionId as string);
  });

  registerProcessor('SYNC_PEP_LISTS', async () => {
    const result = await pepSyncService.syncAll();
    console.log(`[PEP sync] OFAC: ${result.ofac} entries, UN: ${result.un} entries`);
  });
}

function checkAndScoreIfReady(sessionId: string): void {
  const db = getDb();
  const session = db.prepare(`
    SELECT s.*, m.pep_screening_enabled
    FROM sessions s JOIN merchants m ON m.id = s.merchant_id
    WHERE s.id = ?
  `).get(sessionId) as (DbSession & { pep_screening_enabled: number }) | undefined;
  if (!session) return;

  // Score once all checks are terminal (DONE or FAILED). For documents we must wait
  // for EVERY uploaded document to reach a terminal state — not just one — so that a
  // late-arriving BACK-of-card side (whose AAMVA barcode is the authoritative identity)
  // is fully processed before scoring runs. Scoring off a half-processed document set
  // would ignore the barcode entirely.
  const docExists = db.prepare("SELECT 1 FROM documents WHERE session_id = ?").get(sessionId);
  const docPending = db.prepare("SELECT 1 FROM documents WHERE session_id = ? AND status NOT IN ('DONE','FAILED')").get(sessionId);
  const selfieTerminal = db.prepare("SELECT 1 FROM selfie_checks WHERE session_id = ? AND status IN ('DONE','FAILED')").get(sessionId);
  const addressTerminal = db.prepare("SELECT 1 FROM address_checks WHERE session_id = ? AND status IN ('DONE','FAILED')").get(sessionId);

  // Only wait for the steps this session actually runs.
  const checks = sessionChecks(session);
  if (checks.includes('document') && (!docExists || docPending)) return;
  if (!selfieTerminal) return;
  if (checks.includes('address') && !addressTerminal) return;

  // Already scored (e.g. a late duplicate job) — never re-score a decided session.
  if (!['created', 'document_submitted', 'selfie_submitted', 'address_submitted'].includes(session.state)) return;

  // If PEP screening is enabled, also wait for the pep_check to complete.
  // PEP needs a name from the ID, so it only runs for sessions with a document,
  // and never in test mode.
  if (session.pep_screening_enabled && checks.includes('document') && session.test_mode !== 1) {
    const pepTerminal = db.prepare("SELECT 1 FROM pep_checks WHERE session_id = ? AND status IN ('DONE','FAILED')").get(sessionId);
    if (!pepTerminal) return;
  }

  sessionService.transition(sessionId, 'processing');
  enqueueJob('SCORE_SESSION', { sessionId });
}
