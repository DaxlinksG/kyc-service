-- Flexible checks, test mode and merchant review decisions.
--
-- checks: JSON array of the steps this session runs. Existing sessions keep the
-- original full flow, so behaviour for current merchants is unchanged.
ALTER TABLE sessions ADD COLUMN checks TEXT NOT NULL DEFAULT '["document","liveness","address"]';

-- test_mode = 1 when the session was created with a kyc_test_ key: no AWS calls,
-- no OCR, fixture results, outcome chosen by the integrator.
ALTER TABLE sessions ADD COLUMN test_mode INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN test_outcome TEXT;

-- Merchant's own decision on a manual_review session.
ALTER TABLE sessions ADD COLUMN review_decision TEXT;
ALTER TABLE sessions ADD COLUMN review_reason TEXT;
ALTER TABLE sessions ADD COLUMN review_actor TEXT;
ALTER TABLE sessions ADD COLUMN reviewed_at INTEGER;

-- 'live' | 'test'
ALTER TABLE api_keys ADD COLUMN mode TEXT NOT NULL DEFAULT 'live';
