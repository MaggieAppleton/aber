import type { AgentDatabase, ToolLayer } from '../../server/src/agents/types.js';
import { nextUtcDay, scheduleDailyPurge } from '../../server/src/jobs/queue.js';
import { processJobs, recoverStaleJobs, type WorkerOptions } from '../../server/src/jobs/runner.js';

// A running job counts as stale after 10 minutes without a heartbeat (same rule as recoverStaleJobs).
export const STALE_AFTER_MS = 600_000;
// Fallback wake while anything is running, so a job orphaned by a crash is recovered even if its alarm is lost.
export const RECOVERY_CHECK_MS = STALE_AFTER_MS + 60_000;

/**
 * When the job queue next needs attention: the earliest queued job, the moment a running job would turn stale,
 * and the next UTC midnight (the daily bin purge). Alarms replace the Node server's 1 second poll.
 */
export function nextWake(db: AgentDatabase, now: Date): Date {
  const queued = db.prepare("SELECT MIN(run_after) AS at FROM jobs WHERE status='queued'").get() as { at: string | null };
  const running = db.prepare("SELECT MIN(COALESCE(locked_at,'')) AS at, COUNT(*) AS n FROM jobs WHERE status='running'").get() as { at: string | null; n: number };
  const candidates = [nextUtcDay(now).getTime()];
  if (queued.at) candidates.push(Date.parse(queued.at));
  if (running.n) candidates.push(Math.max(Date.parse(running.at || '') + STALE_AFTER_MS + 1000 || now.getTime(), now.getTime()));
  return new Date(Math.max(Math.min(...candidates), now.getTime()));
}

/** One alarm: recover stale jobs, make sure today's purge exists, drain everything due, and say when to wake next. */
export async function runQueue(db: AgentDatabase, tools: ToolLayer, options: WorkerOptions = {}): Promise<{ processed: number; recovered: number; next: Date }> {
  const now = options.now ?? (() => new Date());
  const recovered = recoverStaleJobs(db, options);
  scheduleDailyPurge(db, now());
  const processed = await processJobs(db, tools, options);
  return { processed, recovered, next: nextWake(db, now()) };
}
