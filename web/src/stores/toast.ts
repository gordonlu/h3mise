// Global toast notifications — fed by SSE events and page actions.

import { defineStore } from 'pinia';
import { ref } from 'vue';

export interface Toast {
  id: number;
  kind: 'ok' | 'err' | 'info';
  text: string;
  actionLabel?: string;
  actionTo?: string;
  action?: () => void;
  timeout?: number;
  leaving?: boolean;
  group?: string;
  count?: number;
}

let nextToastId = 1;

export const useToastStore = defineStore('toast', () => {
  const toasts = ref<Toast[]>([]);

  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  function dismiss(id: number) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    const t = toasts.value.find((x) => x.id === id);
    if (!t || t.leaving) return;
    t.leaving = true;
    setTimeout(() => {
      toasts.value = toasts.value.filter((x) => x.id !== id);
    }, 180);
  }

  function push(input: { kind?: Toast['kind']; text: string; actionLabel?: string; actionTo?: string; action?: () => void; timeout?: number }) {
    const t: Toast = { id: nextToastId++, kind: input.kind ?? 'info', text: input.text, actionLabel: input.actionLabel, actionTo: input.actionTo, action: input.action };
    toasts.value.push(t);
    // Errors persist until the user dismisses them (✕) — they often carry
    // actionable info (timeouts, job failures). Info/ok still auto-dismiss.
    const ms = input.timeout ?? (t.kind === 'err' ? 0 : 4200);
    if (ms > 0) timers.set(t.id, setTimeout(() => dismiss(t.id), ms));
    return t.id;
  }

  // Collapse related SSE bursts in place. Preserve a single event's direct
  // shot link and use the queue (all affected shots) for the batch.
  function grouped(group: string, single: Parameters<typeof push>[0], summary: (n: number) => Parameters<typeof push>[0]) {
    const found = toasts.value.find(item => item.group === group && !item.leaving);
    if (!found) {
      const id = push(single);
      const t = toasts.value.find(item => item.id === id)!;
      t.group = group;
      t.count = 1;
      return id;
    }
    const count = (found.count ?? 1) + 1;
    const batch = summary(count);
    Object.assign(found, { count, text: batch.text, kind: batch.kind ?? 'info',
      action: batch.action, actionTo: batch.actionTo, actionLabel: batch.actionLabel });
    clearTimeout(timers.get(found.id));
    timers.delete(found.id);
    if (found.kind !== 'err') timers.set(found.id, setTimeout(() => dismiss(found.id), 4200));
    return found.id;
  }

  return { toasts, push, grouped, dismiss };
});

/** Convenience for non-component callers. */
export function toast(text: string, kind: Toast['kind'] = 'info', extra?: { actionLabel?: string; actionTo?: string }) {
  // Lazily import to avoid circular deps at module scope.
  const store = useToastStore();
  store.push({ text, kind, ...extra });
}
