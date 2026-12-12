// Locale-aware labels for canvas domain enums. The shared constants ship
// Chinese labels because the classic canvas renders them directly; the
// immersive board resolves the active locale instead so one screen never mixes
// languages. Keys live under `studio.immersive.*` and are covered by the
// zh/en/ja parity test.
import type { CanvasPort, H3Mode, ShotUserStatus } from '@h3mise/shared';
import { t } from '../stores/locale';

export function shotStatusLabel(status: ShotUserStatus | null | undefined): string {
  return status ? t(`studio.immersive.status.${status}`) : '';
}

export function modeLabel(mode: H3Mode | null | undefined): string {
  return mode ? t(`studio.immersive.mode.${mode}`) : '—';
}

/** Port ids map 1:1 to `studio.immersive.port.*`; storyboard panels share one. */
export function portLabel(port: CanvasPort): string {
  if (port.id.startsWith('panel:')) {
    return t('studio.immersive.port.panel', { id: port.id.slice('panel:'.length) });
  }
  return t(`studio.immersive.port.${port.id}`);
}

/** Type class used for the port colour legend (BEAT / ENTITY / FRAME / …). */
export function portTypeClass(port: CanvasPort): string {
  return `t-${port.type}`;
}
