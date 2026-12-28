import {readdirSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dictionaries, translate, type Locale } from '../src/i18n/index.js';
import { studioTranslations } from '../src/i18n/studio.js';
import { productionTranslations } from '../src/i18n/production.js';
import { workflowTranslations, workflowManualTranslations } from '../src/i18n/workflow.js';
import { shotTranslations } from '../src/i18n/shot.js';

test('every UI dictionary key resolves with matching interpolation fields in all locales', () => {
  const keys = new Set<string>();
  const collect=(value:unknown, path:string)=>{
    if(typeof value==='string') keys.add(path);
    else if(value && typeof value==='object'){
      for(const [name,item] of Object.entries(value))collect(item,path?path+'.'+name:name);
    }
  };
  const locales:Locale[]=['zh','en','ja'];
  for(const table of [dictionaries,studioTranslations,productionTranslations,workflowTranslations,workflowManualTranslations,shotTranslations]){
    for(const lang of locales)collect(table[lang],'');
  }
  const src=fileURLToPath(new URL('../src/',import.meta.url));
  for(const file of readdirSync(src,{recursive:true})){
    if(!/\.(vue|ts)$/.test(file))continue;
    const text=readFileSync(join(src,file),'utf8');
    for(const match of text.matchAll(/\b(?:t|tr)\(\s*['"]([\w.-]+)['"]\s*[,)]/g)){
      const key=(match[0].startsWith('tr(') && file.endsWith('ScriptSupervisor.vue')?'supervisor.':'')+match[1];
      assert.ok(keys.has(key),file+' unknown key '+key);
    }
  }
  const slots=(value:string)=>[...new Set(value.match(/{\w+}/g))].sort();
  for(const key of keys){
    const expected=slots(translate('zh',key));
    for(const lang of locales){
      const value=translate(lang,key);
      assert.ok(value.trim() && value!==key,lang+' missing '+key);
      assert.deepEqual(slots(value),expected,lang+' placeholders '+key);
    }
  }
});
