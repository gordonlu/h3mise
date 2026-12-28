import { ref } from 'vue';

const key = 'h3mise-workspace-expanded-v1';
export const expandedWorkspace = ref(typeof localStorage !== 'undefined' && localStorage.getItem(key)==='1');
export function toggleWorkspace() {
  expandedWorkspace.value = !expandedWorkspace.value;
  localStorage.setItem(key, expandedWorkspace.value?'1':'0');
}
