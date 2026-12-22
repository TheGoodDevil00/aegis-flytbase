import type { FreshnessState } from '@cockpit/protocol';
import { FRESHNESS_LABELS } from '../utils/freshness';

export interface FreshnessPillProps {
  state: FreshnessState;
  detail?: string;
  testId?: string;
}

export function FreshnessPill({ state, detail, testId }: FreshnessPillProps) {
  const label = FRESHNESS_LABELS[state];
  return (
    <span className={`fresh-pill fresh-${state}`} data-testid={testId} data-freshness={state}>
      <span className="fresh-dot" />
      <span>{detail ? `${label} · ${detail}` : label}</span>
    </span>
  );
}
