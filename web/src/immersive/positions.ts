// Independent per-mode layout positions for the immersive infinite canvas.
// The classic studio persists its lane/pinned layout to the server canvas
// layout document; the immersive free-form canvas keeps its own local
// positions in localStorage so dragging in one mode never rearranges the
// other mode. Project data (graph/annotations) is still shared via the server.

export type PositionMap = Record<string, { x: number; y: number }>;

const KEY_PREFIX = 'h3mise-immersive-positions:v1:';

function storageKey(projectId: string, storyId: string): string {
  return `${KEY_PREFIX}${projectId}:${storyId}`;
}

export function loadPositions(projectId: string | null | undefined, storyId: string | null | undefined): PositionMap {
  if (!projectId || !storyId) return {};
  try {
    const raw = localStorage.getItem(storageKey(projectId, storyId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as PositionMap;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function savePositions(projectId: string | null | undefined, storyId: string | null | undefined, map: PositionMap): void {
  if (!projectId || !storyId) return;
  try {
    localStorage.setItem(storageKey(projectId, storyId), JSON.stringify(map));
  } catch {
    /* storage full / private mode: positions stay in-memory */
  }
}
