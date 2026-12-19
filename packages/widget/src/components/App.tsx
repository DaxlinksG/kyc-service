import React, { useEffect, useRef, useState } from 'react';
import { SessionClient, type KycCheck } from '../api/sessionClient.js';
import { WelcomeStep } from './WelcomeStep.js';
import { HandoffStep, shouldOfferPhoneHandoff } from './HandoffStep.js';
import { DocumentStep } from './DocumentStep.js';
import { SelfieStep } from './SelfieStep.js';
import { AddressStep } from './AddressStep.js';
import { ProcessingStep } from './ProcessingStep.js';
import { ResultStep } from './ResultStep.js';
import '../styles/widget.css';

type Step = 'loading' | 'handoff' | 'welcome' | 'document' | 'selfie' | 'address' | 'processing' | 'result';

const CHECK_TO_STEP: Record<KycCheck, Step> = {
  document: 'document',
  liveness: 'selfie',
  address: 'address',
};
const TERMINAL = new Set(['approved', 'rejected', 'manual_review', 'expired']);

interface AppProps {
  sessionToken: string;
  apiBaseUrl: string;
  onComplete: (decision: string) => void;
  onError: (message: string) => void;
}

export function App({ sessionToken, apiBaseUrl, onComplete, onError }: AppProps) {
  const [steps, setSteps] = useState<Step[]>(['loading']);
  const [stepIndex, setStepIndex] = useState(0);
  const [checks, setChecks] = useState<KycCheck[]>(['document', 'liveness', 'address']);
  const [testMode, setTestMode] = useState(false);
  const [result, setResult] = useState<{ state: string; score?: number; reason?: string } | null>(null);

  // The host re-renders with fresh callbacks; keep the latest without re-running effects.
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const client = React.useMemo(
    () => new SessionClient(sessionToken, apiBaseUrl),
    [sessionToken, apiBaseUrl],
  );

  // Ask the server which steps this session runs, and resume a finished or
  // in-flight session instead of restarting it.
  useEffect(() => {
    let cancelled = false;
    client.getStatus()
      .then((status) => {
        if (cancelled) return;
        const sessionChecks = status.checks?.length ? status.checks : (['document', 'liveness', 'address'] as KycCheck[]);
        setChecks(sessionChecks);
        setTestMode(!!status.test_mode);
        // On a computer, a fresh session first offers to move to the phone.
        const handoff = status.state === 'created' && shouldOfferPhoneHandoff();
        const flow: Step[] = [
          ...(handoff ? (['handoff'] as Step[]) : []),
          'welcome', ...sessionChecks.map((c) => CHECK_TO_STEP[c]), 'processing', 'result',
        ];
        setSteps(flow);
        if (TERMINAL.has(status.state)) {
          setResult({ state: status.state, score: status.risk_score?.score, reason: status.risk_score?.reason });
          setStepIndex(flow.indexOf('result'));
        } else if (status.state === 'processing' || status.state === 'address_submitted') {
          setStepIndex(flow.indexOf('processing'));
        } else if (status.state === 'document_submitted' && flow.includes('selfie')) {
          // ID already uploaded (e.g. the page was reloaded) — continue at liveness.
          setStepIndex(flow.indexOf('selfie'));
        } else {
          setStepIndex(0);
        }
      })
      .catch((err: Error) => {
        if (cancelled) return;
        // Fall back to the full flow; uploads will surface any real error.
        onErrorRef.current(err.message);
        setSteps(['welcome', 'document', 'selfie', 'address', 'processing', 'result']);
        setStepIndex(0);
      });
    return () => { cancelled = true; };
  }, [client]);

  const step = steps[stepIndex] ?? 'loading';
  const progressSteps = steps.filter((s) => s === 'document' || s === 'selfie' || s === 'address');

  const phoneLink = `${apiBaseUrl.replace(/\/$/, '')}/verify?session_token=${encodeURIComponent(sessionToken)}`;

  const advance = () => {
    if (stepIndex < steps.length - 1) setStepIndex((i) => i + 1);
  };

  const showResult = (state: string, score?: number, reason?: string) => {
    setResult({ state, score, reason });
    setStepIndex(steps.indexOf('result'));
    onComplete(state);
  };

  return (
    <div className="kyc-container">
      {testMode && <div className="kyc-test-banner">Test mode — no real checks run</div>}

      {progressSteps.length > 1 && progressSteps.includes(step) && (
        <div className="kyc-step-indicator">
          {progressSteps.map((s, i) => {
            const currentIdx = progressSteps.indexOf(step);
            const isDone = i < currentIdx;
            const isActive = i === currentIdx;
            return (
              <React.Fragment key={s}>
                <div className={`kyc-step-dot ${isDone ? 'done' : isActive ? 'active' : ''}`}>
                  {isDone ? '✓' : i + 1}
                </div>
                {i < progressSteps.length - 1 && (
                  <div className={`kyc-step-line ${isDone ? 'done' : ''}`} />
                )}
              </React.Fragment>
            );
          })}
        </div>
      )}

      <div className="kyc-body">
        {step === 'loading' && (
          <div className="kyc-result-center">
            <div className="kyc-spinner" />
          </div>
        )}
        {step === 'handoff' && (
          <HandoffStep
            client={client}
            link={phoneLink}
            onContinueHere={advance}
            onPhoneStarted={() => undefined}
            onFinished={showResult}
          />
        )}
        {step === 'welcome' && <WelcomeStep checks={checks} onNext={advance} />}
        {step === 'document' && <DocumentStep client={client} apiBaseUrl={apiBaseUrl} onNext={advance} onError={onError} />}
        {step === 'selfie' && <SelfieStep client={client} onNext={advance} onError={onError} />}
        {step === 'address' && <AddressStep client={client} onNext={advance} onError={onError} />}
        {step === 'processing' && <ProcessingStep client={client} onResult={showResult} />}
        {step === 'result' && result && <ResultStep state={result.state} reason={result.reason} onComplete={() => onComplete(result.state)} />}
      </div>
    </div>
  );
}
