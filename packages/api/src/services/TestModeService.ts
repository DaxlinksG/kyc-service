import { getDb } from '../db/client.js';
import type { TestOutcome } from '../config/constants.js';

/**
 * Test-mode fixtures. Sessions created with a kyc_test_ key never call AWS
 * Rekognition or run OCR: each step is marked DONE with fixed, realistic values
 * so integrators can exercise the whole flow (webhooks, review, images) for free.
 * The final decision comes from the outcome the integrator chose on the
 * liveness step (`approved` by default).
 */
export class TestModeService {
  isTestSession(sessionId: string): boolean {
    const row = getDb().prepare('SELECT test_mode FROM sessions WHERE id = ?').get(sessionId) as { test_mode: number } | undefined;
    return row?.test_mode === 1;
  }

  outcome(sessionId: string): TestOutcome {
    const row = getDb().prepare('SELECT test_outcome FROM sessions WHERE id = ?').get(sessionId) as { test_outcome: string | null } | undefined;
    const o = row?.test_outcome;
    return o === 'rejected' || o === 'manual_review' ? o : 'approved';
  }

  setOutcome(sessionId: string, outcome: TestOutcome): void {
    getDb().prepare('UPDATE sessions SET test_outcome = ? WHERE id = ?').run(outcome, sessionId);
  }

  completeDocument(documentId: string): void {
    const now = Math.floor(Date.now() / 1000);
    const parsed = {
      firstName: 'JANE',
      lastName: 'DOE',
      fullName: 'JANE DOE',
      dateOfBirth: '1990-01-15',
      documentNumber: 'TEST0000001',
      expiryDate: '2031-01-15',
      nationality: 'NGA',
      isExpired: false,
      mrzDetected: true,
    };
    getDb().prepare(`
      UPDATE documents SET status = 'DONE', ocr_raw = ?, ocr_parsed = ?, confidence = ?, updated_at = ? WHERE id = ?
    `).run(JSON.stringify({ test_mode: true }), JSON.stringify(parsed), 0.95, now, documentId);
  }

  completeAddress(addressId: string): void {
    const now = Math.floor(Date.now() / 1000);
    const parsed = {
      fullName: 'JANE DOE',
      addressLine1: '1 Test Close',
      city: 'Lagos',
      country: 'NG',
      issueDate: new Date().toISOString().slice(0, 10),
    };
    getDb().prepare(`
      UPDATE address_checks SET status = 'DONE', ocr_raw = ?, ocr_parsed = ?, name_match_score = ?, confidence = ?, updated_at = ? WHERE id = ?
    `).run(JSON.stringify({ test_mode: true }), JSON.stringify(parsed), 0.95, 0.95, now, addressId);
  }

  completeSelfie(selfieId: string, sessionId: string): void {
    const now = Math.floor(Date.now() / 1000);
    const db = getDb();
    const hasDoc = !!db.prepare('SELECT 1 FROM documents WHERE session_id = ?').get(sessionId);
    const failed = this.outcome(sessionId) === 'rejected';
    const liveness = failed ? 0.12 : 0.99;
    const match = hasDoc ? (failed ? 0.2 : 0.97) : null;
    db.prepare(`
      UPDATE selfie_checks SET status = 'DONE', face_detected = 1, liveness_score = ?, match_score = ?, updated_at = ? WHERE id = ?
    `).run(liveness, match, now, selfieId);
  }
}
