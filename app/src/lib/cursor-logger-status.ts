import { useEffect, useState } from 'react';

const GRACE_MS = 5_000;

type CursorLoggerSignals = {
  enabled: boolean;
  streaming: boolean;
  recording: boolean;
  state?: string;
};

type CursorLoggerNoticeInput = CursorLoggerSignals & {
  now: number;
  streamingSince: number;
  markPendingSince?: number;
};

type CursorLoggerNotice = { tone: 'ok' | 'warn'; text: string };

export function cursorLoggerNotice({
  enabled, streaming, recording, state, now, streamingSince, markPendingSince = streamingSince,
}: CursorLoggerNoticeInput): CursorLoggerNotice | null {
  if (!enabled || !streaming) return null;
  if (state === 'marca puesta') return { tone: 'ok', text: 'Cursor: grabando · marca puesta' };
  if (state === 'grabando') {
    return recording && now - markPendingSince > GRACE_MS
      ? { tone: 'warn', text: 'Cursor: sin marca de sincronización' }
      : { tone: 'ok', text: 'Cursor: grabando' };
  }
  if (now - streamingSince < GRACE_MS) return null;
  return { tone: 'warn', text: `Cursor: no está grabando (${state ?? 'sin estado'})` };
}

function useObservedSince(active: boolean) {
  const [since, setSince] = useState<number | null>(null);
  const [, wake] = useState(0);
  useEffect(() => {
    if (!active) { setSince(null); return; }
    setSince(performance.now());
    // Recheck once, even if the program and logger send no more status updates.
    const timer = setTimeout(() => wake(n => n + 1), GRACE_MS + 1);
    return () => clearTimeout(timer);
  }, [active]);
  return since;
}

export function useCursorLoggerNotice(signals: CursorLoggerSignals): CursorLoggerNotice | null {
  const { streaming, recording, state } = signals;
  const streamingSince = useObservedSince(streaming);
  // A program recording that starts late still gets a full grace period for its mark.
  const markPendingSince = useObservedSince(streaming && recording && state === 'grabando');
  const now = performance.now();
  return cursorLoggerNotice({ ...signals, now, streamingSince: streamingSince ?? now, markPendingSince: markPendingSince ?? now });
}
