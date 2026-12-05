#!/usr/bin/env node
// Cross-project reuse-library E2E:
//  Project A accumulates media/character/costume/prompt/plan assets and
//  publishes them to the GLOBAL library; Project B imports copies, binds
//  them, and proves project independence; after a server restart the
//  library persists and Project C reuses the same plan template again.
//
//   node scripts/reliability/library-e2e.mjs

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createApiClient } from '../../tools/h3mise-api.mjs';
import { McpClient, Recorder, ServiceProcess, freePort, writeJson } from './harness.mjs';

const exec = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const value = (name, fallback = null) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const OUTPUT = resolve(value('--output', join(ROOT, 'artifacts/reliability', `library-e2e-${Date.now()}`)));
process.env.H3MISE_RENDER_POLL_MS ??= '250';

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${String(detail).slice(0, 180)}` : ''}`);
  if (!ok) throw new Error(`check failed: ${name}`);
}

async function makeImages(work) {
  const dir = join(work, 'assets');
  await mkdir(dir, { recursive: true });
  const out = [];
  const colors = ['2255aa', 'aa3355'];
  for (let i = 0; i < 2; i += 1) {
    const p = join(dir, `lib-${i}.png`);
    if (!existsSync(p)) await exec('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x${colors[i]}:s=1024x1024:d=1`, '-frames:v', '1', p]);
    out.push(p);
  }
  return out;
}

function planItems(shots) {
  return shots.map((s, i) => ({ shotId: s.id, order: i + 1, title: s.title, plannedDurationSeconds: 3, h3Mode: 'i2va', planningStatus: 'planned' }));
}

async function boot(record, suffix = '') {
  const work = join(OUTPUT, 'work');
  await mkdir(work, { recursive: true });
  const service = new ServiceProcess({
    targetRoot: ROOT, home: join(work, 'home'), port: await freePort(),
    logPath: join(work, `service${suffix}.log`), record,
  });
  await service.start();
  const api = createApiClient(service.base);
  const mcp = new McpClient({ targetRoot: ROOT, apiBase: service.base, label: `library-e2e${suffix}`, logPath: join(work, `mcp${suffix}.log`), record });
  await mcp.initialize();
  return { work, service, api, mcp };
}

async function main() {
  await mkdir(OUTPUT, { recursive: true });
  const recorder = new Recorder(OUTPUT, { run_id: `library-e2e-${Date.now()}`, label: 'library-e2e' });
  const record = recorder.child({ case_id: 'library' });
  let stack = await boot(record);
  let { service, api, mcp, work } = stack;
  let projectA, projectB;
  try {
    const images = await makeImages(work);

    console.log('\n▶ Project A: accumulate and publish reusable assets');
    projectA = await mcp.call('create_project', { title: 'Library Source A', format: 'story', defaultAspectRatio: '16:9', force: true });
    const projectAId = projectA.id ?? projectA.meta.id;
    await mcp.call('update_story', { title: 'Library Source A', body: 'A reusable MV template source project.' });
    const beats = Array.from({ length: 6 }, (_, i) => ({
      title: `Beat ${i + 1}`, category: i === 0 ? 'setup' : 'rising_action', summary: `Reusable template beat ${i + 1}`, durationSeconds: 3,
    }));
    await mcp.call('apply_story_plan', { beats, mode: 'replace', createMissingShots: true });
    const shotsA = await mcp.call('list_shots');
    assert.equal(shotsA.length, 6);

    const media = await mcp.call('bulk_import_media', { paths: images });
    const [img1, img2] = media.imported;
    check('imported two source images', media.importedCount === 2);

    const character = await mcp.call('create_entity', {
      kind: 'character', name: 'Lin the Singer', description: 'Recurring lead with blue stage coat', tags: undefined,
      traits: { wardrobe: 'blue long coat', hair: 'short black' }, imageAssetId: img1.id,
    });
    const costume = await mcp.call('create_character_state', {
      characterId: character.id, name: 'Chorus Coat Look', costume: 'blue long coat with silver trim', hair: 'styled black',
    });

    // Compile prompts for two shots so the plan template carries prompt drafts.
    const prompt1 = await mcp.call('compile_prompt', { shotId: shotsA[0].id, mode: 'i2va' });
    const prompt2 = await mcp.call('compile_prompt', { shotId: shotsA[1].id, mode: 'i2va' });
    // A owns a first-frame binding that must remain untouched by Project B deletes.
    await mcp.call('create_reference_binding', { assetId: img1.id, shotId: shotsA[1].id, roles: ['first_frame'], framePolicy: 'reference_only' });
    await mcp.call('save_production_plan', { items: planItems(shotsA), goal: { title: 'Reusable MV Template' }, mode: 'replace' });

    const pubMedia = await mcp.call('publish_to_library', { kind: 'media', sourceId: img1.id, name: 'Lead reference plate', tags: ['mv', 'plate'] });
    const pubMedia2 = await mcp.call('publish_to_library', { kind: 'media', sourceId: img2.id, name: 'Throwaway texture', tags: ['tmp'] });
    const pubChar = await mcp.call('publish_to_library', { kind: 'character', sourceId: character.id, tags: ['character', 'lead'] });
    const pubCostume = await mcp.call('publish_to_library', { kind: 'costume', sourceId: costume.id, tags: ['costume'] });
    const pubPrompt = await mcp.call('publish_to_library', { kind: 'prompt', sourceId: prompt1.id, name: 'Chorus opening prompt', tags: ['prompt', 'chorus'] });
    const pubPlan = await mcp.call('publish_to_library', { kind: 'plan', sourceId: 'latest', tags: ['plan', 'mv-template'] });
    const entries = [pubMedia, pubChar, pubCostume, pubPrompt, pubPlan].map((r) => r.entry.id);
    check('published 5 reusable entries', entries.every(Boolean), entries.join(','));
    check('plan template captured beats/shots/prompts', pubPlan.entry.payload.beats.length === 6 && pubPlan.entry.payload.shots.length === 6 && pubPlan.entry.payload.prompts.length === 2);
    check('character entry carries image file', Boolean(pubChar.entry.fileRelPath));
    check('costume entry carries state payload', pubCostume.entry.payload.state.costume.includes('silver trim'));

    const dedup = await mcp.call('publish_to_library', { kind: 'media', sourceId: img1.id });
    check('identical republish deduplicates', dedup.deduplicated === true && dedup.entry.id === pubMedia.entry.id);

    console.log('\n▶ Global search / filter / management');
    const search = await mcp.call('search_library', { query: 'Lin Singer' });
    check('full-text search finds character', search.entries.some((e) => e.id === pubChar.entry.id), `${search.entries.length} hits`);
    const kindPlans = await mcp.call('list_library', { kind: 'plan' });
    check('kind filter returns plan', kindPlans.entries.length === 1 && kindPlans.entries[0].id === pubPlan.entry.id);
    const tagged = await mcp.call('search_library', { query: 'chorus' });
    check('tag/text search finds prompt', tagged.entries.some((e) => e.id === pubPrompt.entry.id));
    await mcp.call('update_library_item', { itemId: pubChar.entry.id, favorite: true, tags: ['character', 'lead', 'verified'] });
    const fav = await mcp.call('list_library', { favorite: true });
    check('favorite update persists', fav.entries.some((e) => e.id === pubChar.entry.id));

    console.log('\n▶ Project B: independent imports and reuse');
    projectB = await mcp.call('create_project', { title: 'Library Target B', format: 'story', defaultAspectRatio: '16:9', force: true });
    const projectBId = projectB.id ?? projectB.meta.id;
    const libraryOnB = await mcp.call('list_library', {});
    check('global library visible after switching projects', libraryOnB.entries.length >= 6, libraryOnB.entries.length);

    const mediaImport = await mcp.call('import_library_item', { itemId: pubMedia.entry.id });
    check('media copied into B', mediaImport.mediaIds.length === 1);
    const charImport = await mcp.call('import_library_item', { itemId: pubChar.entry.id });
    check('character + image copied into B', charImport.entityIds.length === 1 && charImport.mediaIds.length === 1);
    const costumeImport = await mcp.call('import_library_item', { itemId: pubCostume.entry.id });
    check('costume state imported into B', costumeImport.characterStateIds.length === 1);

    const planImport = await mcp.call('import_library_item', { itemId: pubPlan.entry.id, mode: 'append' });
    check('plan template instantiates 6 beats/shots + 2 prompts',
      planImport.beatIds.length === 6 && planImport.shotIds.length === 6 && planImport.promptIds.length === 2 && Boolean(planImport.planVersion),
      `b=${planImport.beatIds.length} s=${planImport.shotIds.length} p=${planImport.promptIds.length}`);
    const shotsB = await mcp.call('list_shots');
    assert.equal(shotsB.length, 6);
    const bShot0 = shotsB.slice().sort((a, b) => a.order - b.order)[0];
    const bShot1 = shotsB.slice().sort((a, b) => a.order - b.order)[1];

    const promptImport = await mcp.call('import_library_item', { itemId: pubPrompt.entry.id, shotId: bShot0.id });
    check('prompt imported as immutable version onto B shot', promptImport.promptIds.length === 1);
    const bound = await mcp.call('import_library_item', { itemId: pubMedia.entry.id, bindShotId: bShot1.id, roles: ['first_frame'] });
    check('media imported and bound to B shot', bound.bindingIds.length === 1 && bound.mediaIds.length === 1);

    const bEntities = await api('GET', '/api/assets/entities');
    const bCharacter = bEntities.find((e) => e.name === 'Lin the Singer');
    check('B has its own character row with copied image', Boolean(bCharacter) && Boolean(bCharacter.imageAssetId));
    const bShot0Detail = await api('GET', `/api/shots/${bShot0.id}`);
    check('B shot0 has imported prompt versions', bShot0Detail.prompts.length >= 2);

    console.log('\n▶ Independence: mutate B, verify library + Project A unchanged');
    await api('PATCH', `/api/assets/entities/${bCharacter.id}`, { name: 'Lin RENAMED in B' });
    const bBindings = await api('GET', `/api/assets/bindings?shotId=${bShot1.id}`);
    const bindingIdToDelete = bBindings[0]?.id;
    if (bindingIdToDelete) await api('DELETE', `/api/assets/bindings/${bindingIdToDelete}`);
    const libChar = await mcp.call('get_library_item', { itemId: pubChar.entry.id });
    check('library entry unaffected by B rename', libChar.payload.entity.name === 'Lin the Singer' && libChar.favorite === true);

    await api('POST', `/api/projects/${projectAId}/open`, { force: true });
    const aEntities = await api('GET', '/api/assets/entities');
    check('Project A source entity unchanged', aEntities.some((e) => e.name === 'Lin the Singer' && e.id === character.id));
    const aBindings = await api('GET', `/api/assets/bindings?shotId=${shotsA[1].id}`);
    check('Project A bindings intact after B-only delete', Array.isArray(aBindings) && aBindings.some((b) => b.roles?.includes('first_frame')), `${aBindings.length} bindings`);
    // Reopen B for subsequent steps.
    await api('POST', `/api/projects/${projectBId}/open`, { force: true });

    console.log('\n▶ Usage counts and library delete');
    const mediaEntryAfter = await mcp.call('get_library_item', { itemId: pubMedia.entry.id });
    check('usage count incremented by imports', mediaEntryAfter.useCount >= 2, mediaEntryAfter.useCount);
    const deleted = await mcp.call('delete_library_item', { itemId: pubMedia2.entry.id });
    check('throwaway entry deleted', deleted.ok === true);
    const deletedFileGone = !existsSync(join(work, 'home', 'library', pubMedia2.entry.fileRelPath ?? ''));
    check('deleted library file removed from global storage', deletedFileGone);
    const afterDelete = await mcp.call('list_library', {});
    check('deleted entry absent from list', !afterDelete.entries.some((e) => e.id === pubMedia2.entry.id));

    console.log('\n▶ Restart persistence + Project C reuse');
    const beforeRestart = (await mcp.call('list_library', { limit: 500 })).entries.length;
    await mcp.close();
    await service.stop('SIGTERM');
    stack = await boot(record, '-restart');
    service = stack.service; api = stack.api; mcp = stack.mcp;
    const afterRestart = await mcp.call('list_library', { limit: 500 });
    check('library persists across server restart', afterRestart.entries.length === beforeRestart, `${afterRestart.entries.length}/${beforeRestart}`);

    const projectC = await mcp.call('create_project', { title: 'Library Target C', format: 'story', force: true });
    const projectCId = projectC.id ?? projectC.meta.id;
    const planAgain = await mcp.call('import_library_item', { itemId: pubPlan.entry.id, mode: 'append' });
    check('same plan reused in Project C', planAgain.shotIds.length === 6 && planAgain.beatIds.length === 6);
    const cShots = await mcp.call('list_shots');
    check('Project C independent 6 shots', cShots.length === 6);
    const planEntry = await mcp.call('get_library_item', { itemId: pubPlan.entry.id });
    check('plan usage count tracks reuse across projects', planEntry.useCount >= 2, planEntry.useCount);

    const summary = {
      runId: recorder.metadata.run_id, output: OUTPUT, projects: { A: projectAId, B: projectBId, C: projectCId },
      checksTotal: checks.length, checksPassed: checks.filter((c) => c.ok).length,
      libraryCount: afterRestart.entries.length, entries, checks,
    };
    await writeJson(join(OUTPUT, 'summary.json'), summary);
    console.log('\n=== LIBRARY E2E PASSED ===', JSON.stringify({ checks: summary.checksPassed, library: summary.libraryCount }, null, 2));
  } catch (error) {
    await writeJson(join(OUTPUT, 'summary.json'), { failed: true, error: error.stack || error.message, checks });
    console.error('\nLIBRARY E2E FAILED:', error.stack || error.message);
    process.exitCode = 1;
  } finally {
    await mcp?.close().catch(() => {});
    await service?.stop('SIGTERM').catch(() => {});
    await recorder.close().catch(() => {});
  }
}

await main();
