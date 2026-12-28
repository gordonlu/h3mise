// Render store: job list + queue drawer state, driven by SSE events.

import { defineStore } from 'pinia';
import { ref } from 'vue';
import { get } from '../api/client';
import type { RenderJob } from '@h3mise/shared';

export const useRenderStore = defineStore('render', () => {
  const jobs = ref<RenderJob[]>([]);
  const drawerOpen = ref(false);
  const loaded = ref(false);
  const mvMonitoring = ref(false);
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshSeq = 0;

  async function refresh() {
    const seq = ++refreshSeq;
    const result = await get<RenderJob[]>('/api/render?scope=all');
    if (seq !== refreshSeq) return;
    jobs.value = result;
    loaded.value = true;
  }

  function findJob(jobId: string, projectId?: string): RenderJob | undefined {
    return jobs.value.find((j) => j.id === jobId && (!projectId || j.projectId === projectId));
  }

  /** Handle a server event; returns true when jobs changed. */
  function onEvent(type: string, payload: Record<string, unknown>): boolean {
    const jobId = payload.jobId as string | undefined;
    if (!jobId) return false;
    const job = findJob(jobId, payload.projectId as string | undefined);
    switch (type) {
      case 'render.job.created':
      case 'render.job.queued':
      case 'render.job.running':
      case 'render.job.updated':
      case 'render.job.succeeded':
      case 'render.job.failed':
        // A bulk submission can publish hundreds of events in one turn.
        if (!refreshTimer) refreshTimer = setTimeout(() => {
          refreshTimer = undefined;
          void refresh();
        }, 180);
        return true;
      default:
        return Boolean(job);
    }
  }

  return { jobs, drawerOpen, loaded, mvMonitoring, refresh, findJob, onEvent };
});
