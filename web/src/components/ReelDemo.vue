<script setup lang="ts">
import {ref} from 'vue';
import {useRouter} from 'vue-router';
import {useProjectStore} from '../stores/project';
import {t} from '../stores/locale';
import DeskIcon from './timeline/DeskIcon.vue';
const project=useProjectStore();
const router=useRouter();
const pending=ref(false),failure=ref('');
async function open(){
  if(pending.value)return;
  pending.value=true;
  failure.value='';
  try{
    const installed=await project.installDemo('last-film-reel');
    if(installed)await router.push('/timeline?reel=1');
  }catch(e){failure.value=e instanceof Error?e.message:String(e);}
  finally{pending.value=false;}
}
</script>
<template>
  <section class="reel">
    <img src="/reel-cover.jpg" alt="">
    <div>
      <span><DeskIcon name="film"/>{{t('desk.reelTag')}}</span>
      <h2>{{t('desk.demo')}}</h2>
      <p>{{t('desk.demoHint')}}</p>
      <button class="primary" data-testid="open-reel" :disabled="pending" @click="open"><DeskIcon name="play"/>{{t(pending?'studio.noProject.installing':'desk.openDemo')}}</button>
      <small>{{t('desk.local')}}</small>
      <p v-if="failure" role="alert">{{failure}}</p>
    </div>
  </section>
</template>
<style scoped>
.reel{position:relative;isolation:isolate;overflow:hidden;border-radius:16px;min-width:0;text-align:left;color:#fff;background:#101416;box-shadow:0 0 0 1px #ffffff16}
img{position:absolute;inset:0 0 0 auto;height:100%;width:64%;object-fit:cover;object-position:48% 29%;z-index:-2}
.reel:after{content:"";position:absolute;inset:0;z-index:-1;background:linear-gradient(90deg,#0e1214 0%,#0e1214fa 32%,#0e121450 57%,transparent 80%)}
.reel div{padding:clamp(24px,4vw,52px);max-width:min(58%,450px)}
.reel h2{font-size:clamp(27px,3vw,42px);font-weight:650;letter-spacing:-.035em;line-height:1.14;color:white;margin:18px 0 10px}
.reel p{font-size:14px;color:#d6d8da;line-height:1.65;margin:0 0 22px}
.reel span,.reel button.primary{display:inline-flex;gap:8px;align-items:center}
.reel span{font-size:13px;color:#ffad80}
.reel button.primary{font-weight:650;padding:11px 19px;cursor:pointer;background:#ff763b;border:none;color:#151312;border-radius:8px}
.reel button.primary:hover{background:#ff935c}
small{display:block;color:#c2c4c9;font-size:12px;margin-top:11px}
@media(max-width:650px){.reel div{max-width:none;padding-top:150px}.reel img{width:100%;height:220px}.reel:after{background:linear-gradient(transparent 10%,#101416 210px)}}
</style>
