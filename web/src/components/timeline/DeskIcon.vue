<script setup lang="ts">
const paths = {
  back:'M15 5l-7 7 7 7', next:'M9 5l7 7-7 7',
  play:'M6 4l13 8-13 8Z', pause:'M6 4h4v16H6zM14 4h4v16h-4z',
  prevClip:'M5 4h2v16H5zM19 5 8 12l11 7z', nextClip:'M17 4h2v16h-2zM5 5l11 7-11 7z',
  sound:'M3 9h4l5-4v14l-5-4H3z M16 8q4 4 0 8 M19 5q7 7 0 14',
  mute:'M3 9h4l5-4v14l-5-4H3z M16 9l6 6m0-6-6 6',
  expand:'M9 4H4v5 M15 4h5v5 M4 15v5h5 M20 15v5h-5',
  export:'M4 14v5q0 1 1 1h14q1 0 1-1v-5 M12 15V3m-5 5 5-5 5 5',
  check:'M4 12l5 5L20 6', scan:'M3 15v4a2 2 0 0 0 2 2h4M3 9V5q0-2 2-2h4m6 0h4q2 0 2 2v4m0 6v4q0 2-2 2h-4 M6 12h3l2-4 3 8 2-4h2',
  audio:'M2 10v4 M6 6v12m4-15v18m4-14v10m4-12v14m4-9v4',
  trim:'M9 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0m0 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0M8 9l13 11M8 15 21 4',
  add:'M12 4v16M4 12h16', minus:'M4 12h16', film:'M3 4h18v16H3z M7 4v16m10-16v16M3 9h4m10 0h4M3 15h4m10 0h4',
  layers:'M2 8l10-5 10 5-10 5z M2 12l10 5 10-5M2 16l10 5 10-5',
  split:'M3 5h18v14H3zM12 2v20',
};
defineProps<{name:keyof typeof paths}>();
</script>
<template><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"
  :fill="['play','pause','prevClip','nextClip'].includes(name)?'currentColor':'none'" stroke="currentColor"
  stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path :d="paths[name]"/></svg></template>
