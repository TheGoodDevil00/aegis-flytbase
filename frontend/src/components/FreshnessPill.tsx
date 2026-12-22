import type { FreshnessState } from '@cockpit/protocol';
import { FRESHNESS_LABELS } from '../utils/freshness';

export interface FreshnessPillProps {
  state: FreshnessState;
  detail?: string;
  testId?: string;
}

export function FreshnessPill({ state, detail, testId }: FreshnessPillProps) {
  const label = FRESHNESS_LABELS[state];
  const fullLabel = detail ? `${label} · ${detail}` : label;
  return (
    <span
      className={`fresh-pill fresh-${state}`}
      role="status"
      aria-live="polite"
      aria-label={`Status: ${fullLabel}`}
      data-testid={testId}
      data-freshness={state}
    >
      <span className="fresh-dot" aria-hidden="true" />
      <span>{fullLabel}</span>
    </span>
  );
}
