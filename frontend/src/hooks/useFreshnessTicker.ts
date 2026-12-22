import { useEffect, useState } from 'react';

/** 1 Hz clock hook driving live elapsed timers and freshness state evaluation. */
export function useFreshnessTicker(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
