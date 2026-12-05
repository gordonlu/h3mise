import type { RenderJob, RenderJobStatus } from '@h3mise/shared';
import type { EventBus } from '../events.js';

const TERMINAL = new Set<RenderJobStatus>(['SUCCEEDED', 'LOCAL_READY', 'FAILED', 'CANCELLED', 'EXPIRED']);

export function isRenderJobTerminal(status: RenderJobStatus): boolean {
  return TERMINAL.has(status);
}

export interface RenderWaitResult {
  job: RenderJob | null;
  terminal: boolean;
  timedOut: boolean;
  aborted: boolean;
}

/** Bounded, event-driven read. Events only wake the reader; the database remains
 * authoritative. Subscribe-before-read plus the notification counter closes the
 * missed-terminal windows on both sides of an asynchronous snapshot.
 * 有界等待、事件唤醒和清理逻辑 */
export async function waitForRenderJob(options: {
  bus: EventBus;
  jobId: string;
  projectId?: string;
  timeoutMs: number;
  resolve: (jobId: string, projectId?: string) => Promise<RenderJob | null>;
  signal?: AbortSignal;
}): Promise<RenderWaitResult> {
  const { bus, jobId, timeoutMs, resolve, signal } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be positive');
  const deadline = Date.now() + timeoutMs;
  let ownerProjectId = options.projectId;
  let notifications = 0;
  let wake: () => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let aborted = Boolean(signal?.aborted);

  const off = bus.on((event) => {
    if (!event.type.startsWith('render.job.') || !('jobId' in event) || !('projectId' in event) || event.jobId !== jobId) return;
    if (ownerProjectId && event.projectId !== ownerProjectId) return;
    const terminal = event.type === 'render.job.succeeded' || event.type === 'render.job.failed'
      || (event.type === 'render.job.updated' && isRenderJobTerminal(event.status));
    if (!terminal) return;
    notifications += 1;
    wake();
  });
  const onAbort = () => { aborted = true; wake(); };
  signal?.addEventListener('abort', onAbort, { once: true });

  const finish = (job: RenderJob | null, timedOut: boolean): RenderWaitResult => ({
    job, terminal: job ? isRenderJobTerminal(job.status) : false, timedOut, aborted,
  });

  try {
    if (signal?.aborted) return finish(null, false);
    for (;;) {
      const beforeRead = notifications;
      const job = await resolve(jobId, ownerProjectId);
      if (aborted) return finish(job, false);
      if (!job) return finish(null, false);
      ownerProjectId = job.projectId;
      if (isRenderJobTerminal(job.status)) return finish(job, false);
      if (Date.now() >= deadline) return finish(job, true);
      // A terminal event occurred while the asynchronous snapshot was read.
      // Re-read immediately rather than sleeping through the notification.
      if (beforeRead !== notifications) continue;

      let notified: () => void = () => undefined;
      const notification = new Promise<void>((resolveWake) => { notified = resolveWake; });
      wake = notified;
      const before = notifications;
      const timeout = new Promise<void>((resolveTimeout) => {
        timer = setTimeout(resolveTimeout, Math.max(1, deadline - Date.now()));
      });
      await Promise.race([notification, timeout]);
      if (timer) clearTimeout(timer);
      timer = null;
      wake = () => undefined;
      if (aborted) return finish(job, false);
      if (before === notifications && Date.now() >= deadline) {
        const latest = await resolve(jobId, ownerProjectId);
        const settled = Boolean(latest && isRenderJobTerminal(latest.status));
        return finish(latest, !settled);
      }
    }
  } finally {
    off();
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    wake();
  }
}
