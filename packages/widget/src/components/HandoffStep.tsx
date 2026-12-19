import React, { useEffect, useMemo, useRef, useState } from 'react';
import qrcode from 'qrcode-generator';
import type { SessionClient } from '../api/sessionClient.js';

/**
 * True on a computer (mouse/trackpad, no phone or tablet user agent). Phones,
 * tablets and in-app web views go straight into the flow.
 */
export function shouldOfferPhoneHandoff(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle|Opera Mini|IEMobile/i.test(ua)) return false;
  // iPadOS reports itself as a Mac; touch points give it away.
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return false;
  const mq = (q: string) => !!window.matchMedia?.(q).matches;
  if (mq('(pointer: coarse)') && !mq('(pointer: fine)')) return false;
  return true;
}

const POLL_MS = 3000;
const TERMINAL = new Set(['approved', 'rejected', 'manual_review', 'expired']);

interface Props {
  client: SessionClient;
  link: string;
  /** Person chose to stay on this computer. */
  onContinueHere: () => void;
  /** Person started on their phone (first upload seen). */
  onPhoneStarted: () => void;
  /** Phone finished: final state reached. */
  onFinished: (state: string, score?: number, reason?: string) => void;
}

export function HandoffStep({ client, link, onContinueHere, onPhoneStarted, onFinished }: Props) {
  const [copied, setCopied] = useState(false);
  const [phoneActive, setPhoneActive] = useState(false);
  const cbs = useRef({ onPhoneStarted, onFinished });
  cbs.current = { onPhoneStarted, onFinished };

  const qrSvg = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  }, [link]);

  // Watch the session so this screen follows what happens on the phone.
  useEffect(() => {
    let stopped = false;
    let finished = false;
    let timer: ReturnType<typeof setTimeout>;
    const onFinishedOnce = (state: string, score?: number, reason?: string) => {
      if (finished) return;
      finished = true;
      cbs.current.onFinished(state, score, reason);
    };
    const tick = async () => {
      try {
        const s = await client.getStatus();
        if (stopped) return;
        if (TERMINAL.has(s.state)) {
          onFinishedOnce(s.state, s.risk_score?.score, s.risk_score?.reason);
          return;
        }
        if (s.state !== 'created') {
          setPhoneActive((was) => {
            if (!was) cbs.current.onPhoneStarted();
            return true;
          });
        }
      } catch {
        // Network blip: keep watching.
      }
      if (!stopped) timer = setTimeout(tick, POLL_MS);
    };
    timer = setTimeout(tick, POLL_MS);
    return () => { stopped = true; clearTimeout(timer); };
  }, [client]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked (e.g. insecure iframe): select-and-copy still works on the field.
    }
  };

  if (phoneActive) {
    return (
      <div className="kyc-result-center">
        <div className="kyc-spinner" />
        <h2 style={{ marginTop: 20 }}>Continuing on your phone</h2>
        <p>Finish the steps on your phone. This page will update by itself when you're done.</p>
      </div>
    );
  }

  return (
    <div className="kyc-handoff">
      <h2>Use your phone for this</h2>
      <p>Your phone's camera gives a clearer photo of your ID and face. Scan the code to continue there.</p>
      <div
        className="kyc-handoff-qr"
        role="img"
        aria-label="QR code that opens this verification on your phone"
        dangerouslySetInnerHTML={{ __html: qrSvg }}
      />
      <ol className="kyc-handoff-steps">
        <li>Open your phone's camera</li>
        <li>Point it at the code</li>
        <li>Tap the link that appears</li>
      </ol>
      <div className="kyc-handoff-link">
        <input readOnly value={link} aria-label="Verification link" onFocus={(e) => e.currentTarget.select()} />
        <button type="button" className="kyc-btn kyc-btn-secondary" onClick={copy}>
          {copied ? 'Copied' : 'Copy link'}
        </button>
      </div>
      <p className="kyc-handoff-wait">
        <span className="kyc-handoff-dot" aria-hidden="true" /> This page updates when you finish on your phone.
      </p>
      <div className="kyc-actions">
        <button type="button" className="kyc-btn kyc-btn-secondary" style={{ flex: 1 }} onClick={onContinueHere}>
          Continue on this computer
        </button>
      </div>
    </div>
  );
}
