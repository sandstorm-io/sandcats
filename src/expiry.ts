// Idle-host expiry.
//
// A host whose server has not been seen for `config.idleDays` days has its IP and TXT records
// removed, so DNS answers NXDOMAIN for it. The registration itself (hostname, key, email) is
// kept: when the server comes back, its next ping gets a reply, it calls /update, and its
// records return. TXT records (ACME challenges) older than a day are deleted regardless.

import type { Config } from "./config.ts";
import type { Logger } from "./log.ts";
import type { Store } from "./store.ts";

export const TXT_MAX_AGE_SECONDS = 24 * 60 * 60;
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** Delay before the first sweep, so startup is not slowed and its log lines come first. */
export const FIRST_SWEEP_DELAY_MS = 30 * 1000;

export interface ExpiryTimer {
  stop(): void;
}

/** Run one sweep now: drop idle hosts and stale TXT records. Returns what was done. */
export function runExpirySweep(
  store: Store,
  config: Config,
  log: Logger,
): { droppedHosts: string[]; deletedTxt: number } {
  const droppedHosts = store.expireIdleHosts(config.idleDays * 24 * 60 * 60);
  for (const hostname of droppedHosts) {
    log.info("expiry.dropped", { host: hostname, idleDays: config.idleDays });
  }
  const deletedTxt = store.expireTxt(TXT_MAX_AGE_SECONDS);
  log.info("expiry.sweep", { droppedHosts: droppedHosts.length, deletedTxt });
  return { droppedHosts, deletedTxt };
}

/**
 * Run a sweep, logging any exception instead of throwing it, so that a failure (for example
 * the database being locked for longer than the busy timeout) does not stop later sweeps.
 * Returns true if the sweep succeeded.
 */
export function runExpirySweepSafely(store: Store, config: Config, log: Logger): boolean {
  try {
    runExpirySweep(store, config, log);
    return true;
  } catch (err) {
    log.error("expiry.failed", { error: err });
    return false;
  }
}

/** Run a sweep shortly after startup and then every hour. The timer does not keep the process alive. */
export function startExpiryTimer(store: Store, config: Config, log: Logger): ExpiryTimer {
  let interval: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    runExpirySweepSafely(store, config, log);
    interval = setInterval(() => runExpirySweepSafely(store, config, log), SWEEP_INTERVAL_MS);
    interval.unref();
  }, FIRST_SWEEP_DELAY_MS);
  first.unref();

  return {
    stop() {
      clearTimeout(first);
      if (interval !== undefined) clearInterval(interval);
    },
  };
}
