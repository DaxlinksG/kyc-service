import React from 'react';
import type { KycCheck } from '../api/sessionClient.js';

interface Props {
  checks: KycCheck[];
  onNext: () => void;
}

const ITEMS: Record<KycCheck, string> = {
  document: 'Government-issued ID (passport, national ID, or driver\'s license)',
  liveness: 'A short live face check to confirm it\'s you',
  address: 'Proof of address (utility bill or bank statement)',
};

export function WelcomeStep({ checks, onNext }: Props) {
  const minutes = checks.length === 1 ? 'under a minute' : checks.length === 2 ? 'about 1–2 minutes' : 'about 2–3 minutes';
  return (
    <>
      <h2>Identity Verification</h2>
      <p>We need to verify your identity to continue. This takes {minutes}.</p>
      <ul className="kyc-check-list" style={{ marginTop: 20 }}>
        {checks.map((c) => <li key={c}>{ITEMS[c]}</li>)}
      </ul>
      <p style={{ marginTop: 16, fontSize: 12 }}>
        🌍 Available worldwide · Your data is encrypted and processed securely. We never store raw video.
      </p>
      <div className="kyc-actions">
        <button className="kyc-btn kyc-btn-primary" style={{ flex: 1 }} onClick={onNext}>
          Start Verification →
        </button>
      </div>
    </>
  );
}
