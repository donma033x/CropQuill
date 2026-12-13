import {
  DISCLOSURE_VERSION, canonicalizeEndpoint, loadSettings, saveSettings,
  clearSettings, saveDisclosure, clearDisclosure, disclosureSuppressed,
} from './advanced.js';

const $=id=>document.getElementById(id);
const extension=Boolean(globalThis.chrome?.runtime?.id);
const fields=Object.fromEntries(['title','intro','drop','choose','file','stage','preview','crop-hint','image-info','stats','run','reopen','copy','clear','result','status','engine-note','settings','set-recipient','set-endpoint','set-token','set-save','set-test','set-clear','set-reset-disclosure','set-status','set-model','mode-row','mode-local','mode-advanced','dest-chip','disclosure','disclosure-dest','disclosure-remember','disclosure-ok','disclosure-cancel','workbench','work-info','work-zoom-out','work-zoom-in','work-zoom-fit','work-zoom-100','work-zoom-label','work-viewport','work-canvas','work-run-crop','work-run-full','work-back'].map(id=>[id,$(id)]));
const {drop,choose,file,stage,preview,run,copy,clear,result,status}=fields;
const pctx=preview.getContext('2d');
const wcanvas=fields['work-canvas'];
const wctx=wcanvas.getContext('2d');
const clock=new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
const sizes=new Set(['image/png','image/jpeg','image/webp','image/bmp','image/x-ms-bmp']);
let image=null, cropMode=false, selection=null, pointer=null, beforeDrag=null;
let workOpen=false, workFit=true, workZoom=1;
let worker=null, job=null, seq=0, pickSeq=0, loading=false;

// ---- 高级识别（内网服务）状态。默认 local；新开工作区始终回本机识别。 ----
const adv={
  settings:loadSettings(),   // 用户自填的 {endpoint, recipient}
  parsed:null,               // 规范化后的唯一目的地址
  permitted:false,           // 扩展：已获该主机权限；网页：无此概念
  modelLabel:'',
  token:'',                  // 访问令牌只活在内存里，关闭页面即丢弃
  mode:'local',
  shownThisWorkspace:new Set(), // 未勾选「不再提示」时，同一工作区同一接收方只提示一次
};
const advancedOn=()=>adv.mode==='advanced'&&Boolean(adv.parsed);

function statusLine(text,error=false){status.textContent=text;status.classList.toggle('error',error);}
function engineNote(threads){
  if(!threads)return;
  if(advancedOn())return; // 高级模式下接收方常驻显示，不覆盖
  const {cores,requested,effective,isolated}=threads;
  fields['engine-note'].textContent=effective===requested
    ?`本机处理 · CPU 线程 实际 ${effective} / 请求 ${requested}（逻辑核心 ${cores}）`
    :`本机处理 · CPU 线程 实际 ${effective} / 请求 ${requested}（逻辑核心 ${cores}，已回退到单线程）`;
  fields['engine-note'].title=effective===requested
    ?`WASM 按请求的线程数运行（${isolated?'已跨源隔离':'未跨源隔离'}）`
    :extension?'扩展的多线程未能启动，已改用单线程':'已改用单线程；HTTPS 网页通常需要同时配置 COOP 和 COEP 才能运行 WASM 多线程';
}
function recipientName(){return adv.settings?.recipient?.trim()||adv.parsed?.origin||'';}
function refreshAdvancedUI(){
  adv.parsed=adv.settings?canonicalizeEndpoint(adv.settings.endpoint):null;
  if(adv.parsed&&!adv.parsed.ok)adv.parsed=null;
  const usable=Boolean(adv.parsed&&adv.permitted);
  fields['mode-row'].hidden=!usable&&!advancedOn();
  fields['mode-advanced'].disabled=!usable;
  fields['mode-local'].classList.toggle('active',!advancedOn());
  fields['mode-advanced'].classList.toggle('active',advancedOn());
  const chip=fields['dest-chip'];
  if(advancedOn()){
    chip.hidden=false;
    chip.textContent=`发往：${recipientName()} · ${adv.parsed.canonical}${adv.parsed.loopback?'（本机测试）':''}`;
    fields['engine-note'].textContent=`高级识别 · ${recipientName()}`;
    fields['engine-note'].title=`识别像素将发往 ${adv.parsed.canonical}`;
  }else{
    chip.hidden=true;chip.textContent='';
    if(!job)fields['engine-note'].textContent='本机处理 · CPU 线程自动选择';
    fields['engine-note'].title='';
  }
  run.textContent=advancedOn()?'发送选区识别':cropMode?'识别选区':'识别文字';
  if(workOpen){paintWork();workButtons();}
  buttons();
}
function buttons(){
  const locked=Boolean(job||loading);
  choose.disabled=locked;
  run.disabled=locked||!image||((cropMode||advancedOn())&&!selection);
  fields.reopen.disabled=locked||!image;
  clear.disabled=(!image&&!job&&!loading&&!result.value);
  copy.disabled=locked||!result.value;
  if(workOpen)workButtons();
}
function setCrop(on){
  cropMode=on;
  preview.classList.toggle('cropping',on);
  if(on)preview.tabIndex=0;else preview.removeAttribute('tabindex');
  fields['crop-hint'].hidden=!on;
}
function resizePreview(){
  const ow=image.width,oh=image.height;
  const maxWidth=Math.max(1, Math.floor(stage.getBoundingClientRect().width)-12);
  const maxHeight=Math.max(1, Math.floor(innerHeight*0.50));
  const scale=Math.min(1,maxWidth/ow,maxHeight/oh);
  preview.width=Math.max(1,Math.round(ow*scale));preview.height=Math.max(1,Math.round(oh*scale));
  paint();
}
function paint(){
  if (!image) return;
  const w=preview.width,h=preview.height;
  pctx.clearRect(0,0,w,h);
  pctx.fillStyle='#fff';pctx.fillRect(0,0,w,h);
  pctx.drawImage(image,0,0,w,h);
  if (!cropMode||!selection) return;
  const x=selection.x/image.width*w,y=selection.y/image.height*h;
  const cw=selection.w/image.width*w,ch=selection.h/image.height*h;
  pctx.fillStyle='rgba(0, 33, 28, .52)';
  pctx.fillRect(0,0,w,y);pctx.fillRect(0,y+ch,w,h-y-ch);
  pctx.fillRect(0,y,x,ch);pctx.fillRect(x+cw,y,w-x-cw,ch);
  pctx.lineWidth=3;pctx.strokeStyle='#063a31';pctx.strokeRect(x,y,cw,ch);
  pctx.lineWidth=1.5;pctx.strokeStyle='#6cf6d6';pctx.strokeRect(x,y,cw,ch);
}
window.addEventListener('resize',()=>{if(image)resizePreview();if(workOpen&&workFit)applyZoom();});
function swap(bitmap,cropping=false){
  image?.close();image=bitmap;setCrop(cropping);selection=null;pointer=null;
  stage.hidden=false;drop.hidden=true;
  fields['image-info'].textContent=`${image.width} × ${image.height} px`;
  result.value='';fields.stats.textContent='';resizePreview();
  // 高级模式必须先框选再发送：网页选图后自动进入框选。
  if(advancedOn()&&!cropMode)setCrop(true);
  refreshAdvancedUI();
}
function reset(){
  pickSeq++; loading=false;
  if (job) {clearTimeout(job.timer);clearTimeout(job.initTimer);worker?.terminate();worker=null;job=null;}
  image?.close();image=null;setCrop(false);selection=null;pointer=null;beforeDrag=null;
  workOpen=false;fields.workbench.hidden=true;wcanvas.width=1;wcanvas.height=1;
  stage.hidden=true;drop.hidden=false;preview.width=1;preview.height=1;
  result.value='';fields['image-info'].textContent=fields.stats.textContent='';file.value='';
  adv.mode='local';adv.shownThisWorkspace.clear(); // 清空即新工作区，回本机默认
  refreshAdvancedUI();
  statusLine(extension?'已清空。要重新截图，请回到网页再点击工具栏图标。':'已清空。等待图片。');
}
clear.addEventListener('click',reset);
choose.addEventListener('click',()=>file.click());
file.addEventListener('change',()=>{const f=file.files[0];file.value='';if(f)loadFile(f);});

const blobFailure='无法读取图片，请试试有效的 PNG、JPEG、WebP 或 BMP。';
async function checkBitmap(blob){
  const bitmap=await createImageBitmap(blob);
  if (bitmap.width>12000||bitmap.height>12000||bitmap.width*bitmap.height>40000000) {
    bitmap.close();throw new Error('图片尺寸过大，请先缩小后再试（最多 4,000 万像素，单边 12,000 像素）。');
  }
  return bitmap;
}
async function loadFile(blob){
  if(job) return;
  const current=++pickSeq;
  if (!sizes.has(blob.type)||!blob.size||blob.size>20*1024*1024){
    loading=false;buttons();statusLine('请选择不超过 20 MiB 的 PNG、JPEG、WebP 或 BMP。',true);return;
  }
  loading=true;buttons();statusLine('正在读取图片…');
  try {
    const bitmap=await checkBitmap(blob);
    if (current!==pickSeq) {bitmap.close();return;}
    swap(bitmap);
    statusLine(advancedOn()?'图片已就绪。在大图中框选后点「发送选区识别」，只发送选区像素。':'图片已就绪。在大图中框选后点「识别选区」，或点「整张图片本机识别」。');
    openWorkbench();
  } catch (error) {
    if(current===pickSeq)statusLine(error?.message?.startsWith('图片尺寸')?error.message:blobFailure,true);
  } finally {if(current===pickSeq){loading=false;buttons();}}
}
window.addEventListener('paste',event=>{
  const item=Array.from(event.clipboardData?.items||[]).find(i=>i.kind==='file'&&i.type.startsWith('image/'));
  if (!item) return;
  const f=item.getAsFile();
  if(!f)return;
  event.preventDefault();loadFile(f);
});
window.addEventListener('dragover',event=>{
  if(!Array.from(event.dataTransfer.types||[]).includes('Files'))return;
  event.preventDefault();drop.classList.add('over');
});
window.addEventListener('dragleave',event=>{if(!event.relatedTarget)drop.classList.remove('over');});
window.addEventListener('drop',event=>{
  if(!event.dataTransfer.files.length)return;
  event.preventDefault();drop.classList.remove('over');
  loadFile(event.dataTransfer.files[0]);
});
const clamp=(x,min,max)=>Math.min(max,Math.max(min,x));
function point(e){
  const rect=preview.getBoundingClientRect();
  return {x:clamp(Math.round((e.clientX-rect.left)/rect.width*image.width),0,image.width),y:clamp(Math.round((e.clientY-rect.top)/rect.height*image.height),0,image.height)};
}
function sizeHint(){
  fields['image-info'].textContent=selection?`选区 ${selection.w} × ${selection.h} px`:`${image.width} × ${image.height} px`;
}
function updateSelection(e){
  const p=point(e);
  selection={x:Math.min(pointer.x,p.x),y:Math.min(pointer.y,p.y),w:Math.abs(pointer.x-p.x),h:Math.abs(pointer.y-p.y)};
  paint();sizeHint();
}
preview.addEventListener('pointerdown',event=>{
  if(!cropMode||job||loading||pointer||event.button!==0)return;
  beforeDrag=selection;pointer={...point(event),id:event.pointerId};preview.setPointerCapture(event.pointerId);updateSelection(event);run.disabled=true;
});
preview.addEventListener('pointermove',e=>{if(pointer?.id===e.pointerId)updateSelection(e);});
preview.addEventListener('pointerup',e=>{
  if(pointer?.id!==e.pointerId)return;
  updateSelection(e);pointer=null;beforeDrag=null;
  if(selection.w<12||selection.h<12){selection=null;statusLine('选区太小，请重新框选（至少 12 × 12 像素）。',true);}
  else statusLine(advancedOn()?'选区已就绪。点击「发送选区识别」。':'选区已就绪。点击「识别选区」。');
  paint();sizeHint();buttons();
});
function cancelDrag(e){if(pointer?.id!==e.pointerId)return;pointer=null;selection=beforeDrag;beforeDrag=null;paint();sizeHint();buttons();}
preview.addEventListener('pointercancel',cancelDrag);
preview.addEventListener('lostpointercapture',cancelDrag);
preview.addEventListener('keydown',e=>{
  if(!cropMode||job||pointer)return;
  const moves={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
  if(e.key==='Escape'){selection=null;paint();sizeHint();buttons();return;}
  if(!moves[e.key])return;
  e.preventDefault();
  const [dx,dy]=moves[e.key];
  const step=e.altKey?1:12;
  if(!selection)selection={x:0,y:0,w:Math.max(12,Math.round(image.width*0.3)),h:Math.max(12,Math.round(image.height*0.25))};
  if(e.shiftKey){selection.w=clamp(selection.w+dx*step,12,image.width-selection.x);selection.h=clamp(selection.h+dy*step,12,image.height-selection.y);}
  else{selection.x=clamp(selection.x+dx*step,0,image.width-selection.w);selection.y=clamp(selection.y+dy*step,0,image.height-selection.h);}
  paint();sizeHint();buttons();statusLine(advancedOn()?'选区已就绪。点击「发送选区识别」。':'选区已就绪。点击「识别选区」。');
});

// ---- 大图工作台：粘贴、拖入或选择图片后统一打开。缩放查看细节，框选选区，或整张本机识别。 ----
const ZOOM_STEPS=[0.1,0.15,0.2,0.25,0.33,0.5,0.67,0.8,1,1.25,1.5,2,3,4,6,8];
function maxZoom(){
  // 画布有像素上限；超大图片限制最大缩放，避免画布分配失败。
  return Math.min(8,15000/image.width,15000/image.height,200000000/(image.width*image.height));
}
function fitZoom(){
  const vp=fields['work-viewport'];
  const w=Math.max(1,vp.clientWidth-14),h=Math.max(1,vp.clientHeight-14);
  return clamp(Math.min(w/image.width,h/image.height),0.05,maxZoom());
}
function workInfo(){
  fields['work-info'].textContent=selection?`选区 ${selection.w} × ${selection.h} px · 图片 ${image.width} × ${image.height} px`:`图片 ${image.width} × ${image.height} px`;
}
function paintWork(){
  if(!image||!workOpen)return;
  const w=wcanvas.width,h=wcanvas.height;
  wctx.imageSmoothingEnabled=workZoom<1;
  wctx.clearRect(0,0,w,h);
  wctx.fillStyle='#fff';wctx.fillRect(0,0,w,h);
  wctx.drawImage(image,0,0,w,h);
  if(!selection)return;
  const x=selection.x/image.width*w,y=selection.y/image.height*h;
  const cw=selection.w/image.width*w,ch=selection.h/image.height*h;
  wctx.fillStyle='rgba(0, 33, 28, .52)';
  wctx.fillRect(0,0,w,y);wctx.fillRect(0,y+ch,w,h-y-ch);
  wctx.fillRect(0,y,x,ch);wctx.fillRect(x+cw,y,w-x-cw,ch);
  wctx.lineWidth=3;wctx.strokeStyle='#063a31';wctx.strokeRect(x,y,cw,ch);
  wctx.lineWidth=1.5;wctx.strokeStyle='#6cf6d6';wctx.strokeRect(x,y,cw,ch);
}
function workButtons(){
  const ok=Boolean(image&&selection&&selection.w>=12&&selection.h>=12);
  fields['work-run-crop'].disabled=!ok||Boolean(job)||loading;
  fields['work-run-full'].disabled=!image||Boolean(job)||loading;
  fields['work-run-crop'].textContent=advancedOn()?'发送选区识别':'识别选区';
}
function applyZoom(){
  if(!image)return;
  if(workFit)workZoom=fitZoom();
  wcanvas.width=Math.max(1,Math.round(image.width*workZoom));
  wcanvas.height=Math.max(1,Math.round(image.height*workZoom));
  fields['work-zoom-label'].textContent=`${Math.round(workZoom*100)}%`;
  paintWork();
}
function viewAnchor(cx,cy){
  const rect=wcanvas.getBoundingClientRect(),vr=fields['work-viewport'].getBoundingClientRect();
  return {fx:clamp((cx-rect.left)/rect.width,0,1),fy:clamp((cy-rect.top)/rect.height,0,1),ox:cx-vr.left,oy:cy-vr.top};
}
function restoreAnchor(a){
  const vp=fields['work-viewport'];
  vp.scrollLeft=Math.max(0,a.fx*wcanvas.width+6-a.ox);
  vp.scrollTop=Math.max(0,a.fy*wcanvas.height+6-a.oy);
}
function stepZoom(dir){
  const z=workFit?fitZoom():workZoom;
  if(dir>0){for(const s of ZOOM_STEPS)if(s>z*1.02)return Math.min(s,maxZoom());return maxZoom();}
  for(let i=ZOOM_STEPS.length-1;i>=0;i--)if(ZOOM_STEPS[i]<z*0.98)return ZOOM_STEPS[i];
  return 0.05;
}
function changeZoom(next,anchor){
  const vp=fields['work-viewport'];
  if(!anchor){const r=vp.getBoundingClientRect();anchor=viewAnchor(r.left+r.width/2,r.top+r.height/2);}
  workFit=false;workZoom=clamp(next,0.05,maxZoom());
  applyZoom();restoreAnchor(anchor);
}
function openWorkbench(){
  if(!image||job)return;
  workOpen=true;workFit=true;
  fields.workbench.hidden=false;
  applyZoom();workInfo();workButtons();
  wcanvas.tabIndex=0;
  wcanvas.focus({preventScroll:true});
}
function closeWorkbench(keepSelection=false){
  workOpen=false;
  fields.workbench.hidden=true;
  wcanvas.removeAttribute('tabindex');
  if(!keepSelection&&selection){selection=null;paint();sizeHint();buttons();}
}
function wpoint(e){
  const rect=wcanvas.getBoundingClientRect();
  return {x:clamp(Math.round((e.clientX-rect.left)/rect.width*image.width),0,image.width),y:clamp(Math.round((e.clientY-rect.top)/rect.height*image.height),0,image.height)};
}
function wupdate(e){
  const p=wpoint(e);
  selection={x:Math.min(pointer.x,p.x),y:Math.min(pointer.y,p.y),w:Math.abs(pointer.x-p.x),h:Math.abs(pointer.y-p.y)};
  paintWork();workInfo();
}
wcanvas.addEventListener('pointerdown',e=>{
  if(!workOpen||!image||job||loading||pointer||e.button!==0)return;
  beforeDrag=selection;pointer={...wpoint(e),id:e.pointerId};wcanvas.setPointerCapture(e.pointerId);wupdate(e);
  fields['work-run-crop'].disabled=true;
});
wcanvas.addEventListener('pointermove',e=>{if(pointer?.id===e.pointerId)wupdate(e);});
wcanvas.addEventListener('pointerup',e=>{
  if(pointer?.id!==e.pointerId)return;
  wupdate(e);pointer=null;beforeDrag=null;
  if(selection.w<12||selection.h<12){selection=null;statusLine('选区太小，请重新框选（至少 12 × 12 像素）。',true);}
  else statusLine(advancedOn()?'选区已就绪。点击「发送选区识别」。':'选区已就绪。点击「识别选区」。');
  paintWork();workInfo();workButtons();
});
function wcancelDrag(e){if(pointer?.id!==e.pointerId)return;pointer=null;selection=beforeDrag;beforeDrag=null;paintWork();workInfo();workButtons();}
wcanvas.addEventListener('pointercancel',wcancelDrag);
wcanvas.addEventListener('lostpointercapture',wcancelDrag);
wcanvas.addEventListener('keydown',e=>{
  if(!workOpen||!image||job||pointer)return;
  if(e.key==='Escape'){
    e.preventDefault();
    if(selection){selection=null;paintWork();workInfo();workButtons();statusLine('已清除选区。');}
    else{closeWorkbench();statusLine(image?(advancedOn()?'已返回。仍可在小图上框选后发送，或重新打开大图。':'已返回。可点「识别文字」识别整张图片，或重新打开大图。'):'已返回。');}
    return;
  }
  if(e.ctrlKey&&(e.key==='+'||e.key==='=')){e.preventDefault();changeZoom(stepZoom(1));return;}
  if(e.ctrlKey&&e.key==='-'){e.preventDefault();changeZoom(stepZoom(-1));return;}
  if(e.ctrlKey&&e.key==='0'){e.preventDefault();workFit=true;applyZoom();return;}
  const moves={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
  if(!moves[e.key])return;
  e.preventDefault();
  const [dx,dy]=moves[e.key];
  const step=e.altKey?1:12;
  if(!selection)selection={x:0,y:0,w:Math.max(12,Math.round(image.width*0.3)),h:Math.max(12,Math.round(image.height*0.25))};
  if(e.shiftKey){selection.w=clamp(selection.w+dx*step,12,image.width-selection.x);selection.h=clamp(selection.h+dy*step,12,image.height-selection.y);}
  else{selection.x=clamp(selection.x+dx*step,0,image.width-selection.w);selection.y=clamp(selection.y+dy*step,0,image.height-selection.h);}
  paintWork();workInfo();workButtons();
  statusLine(advancedOn()?'选区已就绪。点击「发送选区识别」。':'选区已就绪。点击「识别选区」。');
});
fields['work-viewport'].addEventListener('wheel',e=>{
  if(!workOpen||!e.ctrlKey)return;
  e.preventDefault();
  changeZoom(stepZoom(e.deltaY<0?1:-1),viewAnchor(e.clientX,e.clientY));
},{passive:false});
fields['work-zoom-in'].addEventListener('click',()=>changeZoom(stepZoom(1)));
fields['work-zoom-out'].addEventListener('click',()=>changeZoom(stepZoom(-1)));
fields['work-zoom-fit'].addEventListener('click',()=>{workFit=true;applyZoom();});
fields['work-zoom-100'].addEventListener('click',()=>changeZoom(1));
fields['work-back'].addEventListener('click',()=>{
  closeWorkbench();
  statusLine(image?(advancedOn()?'已返回。仍可在小图上框选后发送，或重新打开大图。':'已返回。可点「识别文字」识别整张图片，或重新打开大图。'):'已返回。');
});
fields['work-run-crop'].addEventListener('click',()=>{
  if(!selection||selection.w<12||selection.h<12)return;
  closeWorkbench(true);
  void startRecognition();
});
fields['work-run-full'].addEventListener('click',()=>{
  closeWorkbench();
  void startFullLocal();
});
fields.reopen.addEventListener('click',()=>{
  openWorkbench();
  if(workOpen)statusLine(advancedOn()?'大图已打开。框选后点击「发送选区识别」。':'大图已打开。框选后点「识别选区」，或点「整张图片本机识别」。');
});

function fail(message){
  if(job){clearTimeout(job.timer);clearTimeout(job.initTimer);}
  worker?.terminate();worker=null;job=null;
  statusLine(message,true);buttons();
}
function getWorker(){
  if(worker)return worker;
  worker=new Worker('./ocr-worker.js',{type:'module'});
  const current=worker;
  worker.addEventListener('error',()=>{
    if(worker!==current)return;
    if(job?.initTimer)retrySingle(job);
    else fail('本地识别线程启动失败。请确认浏览器支持 WASM，且服务器正确提供 JS / MJS / WASM 文件。');
  });
  worker.addEventListener('messageerror',()=>fail('本地识别线程通信失败。可重试。'));
  worker.addEventListener('message',({data})=>{
    if(worker!==current||!job||data.id!==job.id)return;
    if(data.type==='init'){
      if(data.attempt>1&&!job.singleThread){const active=job;job.initTimer=setTimeout(()=>retrySingle(active),20000);}
      return;
    }
    if(data.type==='phase'){
      clearTimeout(job.initTimer);job.initTimer=null;
      engineNote(data.threads);statusLine('正在本机识别…');return;
    }
    if(data.type==='failure'){
      if(data.retry&&!job.singleThread)retrySingle(job);
      else fail(`识别失败：${data.reason}。请检查包内文件是否齐全，再重试。`);
      return;
    }
    if(data.type!=='result')return;
    const endMs=performance.now()-job.start;
    clearTimeout(job.timer);job=null;
    result.value=data.lines.join('\n');
    const threads=data.threads;
    fields.stats.textContent=`${data.lines.length} 行 · ${clock.format(endMs/1000)} 秒 · 线程 ${threads.effective}/${threads.requested}（实际/请求）`;
    result.dataset.loadMs=String(Math.round(data.loadMs));
    result.dataset.ocrMs=String(Math.round(data.ocrMs));
    result.dataset.totalMs=String(Math.round(endMs));
    result.dataset.cores=String(threads.cores);
    result.dataset.threadsRequested=String(threads.requested);
    result.dataset.threadsEffective=String(threads.effective);
    result.dataset.isolated=String(threads.isolated);
    statusLine(data.more?'识别完成，图片文字过多，只处理了置信度较高的 80 个区域。请分块识别。':data.lines.length?'识别完成。复制前请核对文字。':'未检测到可识别文字。可以改用更清晰或更小的区域。');
    buttons();
  });
  return worker;
}
async function startRecognition(){
  if(!image||job||loading||pointer||((cropMode||advancedOn())&&!selection))return;
  const id=++seq;
  job={id,start:performance.now(),timer:setTimeout(()=>fail(advancedOn()?'高级识别超过 120 秒，已停止。未自动重发。':'识别超过 90 秒，已停止。请尝试缩小图片范围。'),advancedOn()?120000:90000)};
  result.value='';fields.stats.textContent='';buttons();
  if(advancedOn()){await submitAdvanced(job);return;}
  statusLine('正在准备本地模型，首次识别可能稍慢…');
  try {
    if(selection){
      const {x,y,w,h}=selection;
      const cropped=await createImageBitmap(image,x,y,w,h);
      if(job?.id!==id){cropped.close();return;}
      swap(cropped); // Discard the full screenshot; retain only the committed crop in this tab.
    }
    await submit(job);
  } catch {if(job?.id===id)fail('无法启动本地识别。请试试更小的区域，或检查浏览器和资源文件。');}
}
run.addEventListener('click',()=>void startRecognition());
// 整张图片本机识别：即使已选高级模式，也只在本机运行，不上传任何像素。
async function startFullLocal(){
  if(!image||job||loading)return;
  selection=null;paint();sizeHint();buttons();
  const id=++seq;
  job={id,start:performance.now(),timer:setTimeout(()=>fail('识别超过 90 秒，已停止。请尝试缩小图片范围。'),90000)};
  result.value='';fields.stats.textContent='';buttons();
  statusLine(advancedOn()?'正在本机识别整张图片，不上传。首次识别可能稍慢…':'正在准备本地模型，首次识别可能稍慢…');
  try {await submit(job);}
  catch {if(job?.id===id)fail('无法启动本地识别。请试试更小的区域，或检查浏览器和资源文件。');}
}
async function submit(active){
  let transfer;
  try {
    const maxSide=Math.max(image.width,image.height);
    const scale=3072/maxSide;
    transfer=maxSide>3072?await createImageBitmap(image,{resizeWidth:Math.max(1,Math.round(image.width*scale)),resizeHeight:Math.max(1,Math.round(image.height*scale)),resizeQuality:'high'}):await createImageBitmap(image);
    if(job!==active){transfer.close();return;}
    getWorker().postMessage({type:'recognize',id:active.id,bitmap:transfer,singleThread:active.singleThread===true},[transfer]);
  } catch {transfer?.close();if(job===active)fail('无法启动本地识别。请试试更小的区域，或检查浏览器和资源文件。');}
}
function retrySingle(active){
  if(job!==active||active.singleThread)return;
  clearTimeout(active.initTimer); active.initTimer=null;
  worker?.terminate(); worker=null;
  active.singleThread=true;
  statusLine('正在改用本机单线程…');
  void submit(active);
}

// ---- 高级识别：只发送重新编码的选区像素，一次一发的显式请求 ----
function advancedFail(message){
  fail(`${message} 未自动重发，也不会改走其他地址。可点回「本机识别」。`);
}
async function submitAdvanced(active){
  statusLine(`正在向 ${recipientName()} 发送选区像素…`);
  try {
    const {x,y,w,h}=selection;
    const cropped=await createImageBitmap(image,x,y,w,h);
    if(job!==active){cropped.close();return;}
    // 重新编码为 PNG：只带选区像素，不带原图、文件名、页面地址或任何原始元数据。
    const canvas=new OffscreenCanvas(w,h);
    const ctx=canvas.getContext('2d',{alpha:false});
    ctx.drawImage(cropped,0,0);cropped.close();
    const blob=await canvas.convertToBlob({type:'image/png'});
    if(job!==active)return;
    const headers={'content-type':'image/png'};
    if(adv.token)headers.authorization=`Bearer ${adv.token}`;
    let response;
    try {
      response=await fetch(adv.parsed.ocrUrl,{method:'POST',headers,body:blob,
        redirect:'error',credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer',
        signal:AbortSignal.timeout(120000)});
    } catch {
      advancedFail(`无法连接 ${adv.parsed.origin}：服务不可达、证书不受信任、返回了跳转，或服务未允许本页面来源（CORS）。`);
      return;
    }
    if(job!==active)return;
    if(response.status===401){advancedFail('服务拒绝了访问令牌。请在设置里核对令牌（仅本次会话）。');return;}
    if(!response.ok){
      let code='';
      try{code=(await response.json())?.error?.message||'';}catch{/* non-JSON error body */}
      advancedFail(`服务返回错误 ${response.status}${code?`：${code}`:'。'}`);
      return;
    }
    const data=await response.json();
    const lines=Array.isArray(data.lines)?data.lines.map(String):[];
    clearTimeout(active.timer);job=null;
    result.value=lines.join('\n');
    const seconds=clock.format((performance.now()-active.start)/1000);
    fields.stats.textContent=`${lines.length} 行 · ${seconds} 秒 · 高级识别${data.model?.label?` · ${data.model.label}`:''}`;
    statusLine(data.more?'识别完成，选区文字过多，只处理了置信度较高的 80 个区域。请分块识别。':lines.length?'识别完成。复制前请核对文字。':'服务未检测到可识别文字。可以改用更清晰或更小的区域。');
    buttons();
  } catch {
    if(job?.id===active.id)advancedFail('高级识别发送失败。');
  }
}

// ---- 设置面板 ----
function setStatus(text,error=false){
  fields['set-status'].textContent=text;
  fields['set-status'].classList.toggle('error',error);
}
async function extensionPermit(parsed){
  if(!extension)return true;
  const origins=[`${parsed.origin}/*`];
  try {
    if(await chrome.permissions.contains({origins}))return true;
    return await chrome.permissions.request({origins}); // 必须由用户点击触发
  } catch {return false;}
}
async function refreshPermissionState(){
  if(!extension){adv.permitted=true;refreshAdvancedUI();return;}
  if(!adv.settings){adv.permitted=false;refreshAdvancedUI();return;}
  const parsed=canonicalizeEndpoint(adv.settings.endpoint);
  if(parsed.ok){
    try{adv.permitted=await chrome.permissions.contains({origins:[`${parsed.origin}/*`]});}
    catch{adv.permitted=false;}
  }else adv.permitted=false;
  refreshAdvancedUI();
}
fields['set-save'].addEventListener('click',async()=>{
  const recipient=fields['set-recipient'].value.trim();
  const parsed=canonicalizeEndpoint(fields['set-endpoint'].value);
  if(!parsed.ok){setStatus(parsed.error,true);return;}
  adv.token=fields['set-token'].value; // 仅会话内
  const granted=await extensionPermit(parsed);
  if(!granted){
    setStatus('浏览器未授权访问该主机，高级识别不可用。可在扩展详情页检查站点权限。',true);
    adv.settings={endpoint:fields['set-endpoint'].value.trim(),recipient};
    saveSettings(adv.settings);adv.permitted=false;refreshAdvancedUI();
    return;
  }
  adv.settings={endpoint:fields['set-endpoint'].value.trim(),recipient};
  saveSettings(adv.settings);
  adv.permitted=true;refreshAdvancedUI();
  fields['set-test'].disabled=false;fields['set-clear'].disabled=false;
  setStatus(`已保存。高级识别的唯一目的地址：${parsed.canonical}${parsed.loopback?'（本机测试地址）':''}`);
});
fields['set-test'].addEventListener('click',async()=>{
  const parsed=adv.settings?canonicalizeEndpoint(adv.settings.endpoint):null;
  if(!parsed?.ok){setStatus('请先保存有效的服务地址。',true);return;}
  setStatus('正在连接…');fields['set-model'].hidden=true;
  try {
    const headers={};
    if(adv.token)headers.authorization=`Bearer ${adv.token}`;
    const response=await fetch(parsed.infoUrl,{redirect:'error',credentials:'omit',
      cache:'no-store',referrerPolicy:'no-referrer',headers,signal:AbortSignal.timeout(10000)});
    if(response.status===401){setStatus('服务要求访问令牌：当前令牌缺失或错误。',true);return;}
    if(!response.ok){setStatus(`服务返回错误 ${response.status}。`,true);return;}
    const info=await response.json();
    adv.modelLabel=String(info?.model?.label||'');
    fields['set-model'].hidden=false;
    fields['set-model'].textContent=`服务正常。模型：${adv.modelLabel||'未报告'} · 说明版本 ${info?.disclosure_version||'?'} · 上限 ${info?.limits?.max_bytes||'?'} 字节`;
    setStatus('连接成功。');
  } catch {
    setStatus('连不上服务：地址、证书、跳转或来源许可（CORS）有问题，或服务未运行。',true);
  }
});
fields['set-clear'].addEventListener('click',()=>{
  clearSettings();adv.settings=null;adv.mode='local';adv.modelLabel='';
  fields['set-endpoint'].value='';fields['set-recipient'].value='';fields['set-token'].value='';adv.token='';
  fields['set-test'].disabled=true;fields['set-clear'].disabled=true;fields['set-model'].hidden=true;
  refreshAdvancedUI();setStatus('已清除。恢复为仅本机识别。');
});
fields['set-reset-disclosure'].addEventListener('click',()=>{
  clearDisclosure();adv.shownThisWorkspace.clear();
  setStatus('已重置上传提示：下次选择高级识别会再次显示说明。');
});

// ---- 模式切换与首次上传提示 ----
function showDisclosure(){
  return new Promise(resolve=>{
    const box=fields['disclosure'];
    fields['disclosure-dest'].textContent=`接收方：${recipientName()} · ${adv.parsed.canonical}`;
    fields['disclosure-remember'].checked=false;
    box.hidden=false;
    fields['disclosure-ok'].focus();
    const done=value=>{box.hidden=true;fields['disclosure-ok'].removeEventListener('click',ok);fields['disclosure-cancel'].removeEventListener('click',no);resolve(value);};
    const ok=()=>{
      adv.shownThisWorkspace.add(adv.parsed.canonical);
      if(fields['disclosure-remember'].checked){
        saveDisclosure({canonical:adv.parsed.canonical,recipient:recipientName(),version:DISCLOSURE_VERSION});
      }
      done(true);
    };
    const no=()=>done(false);
    fields['disclosure-ok'].addEventListener('click',ok);
    fields['disclosure-cancel'].addEventListener('click',no);
  });
}
async function disclosureGate(){
  if(!adv.parsed)return false;
  const canonical=adv.parsed.canonical,recipient=recipientName();
  if(disclosureSuppressed(canonical,recipient))return true;
  if(adv.shownThisWorkspace.has(canonical))return true;
  return await showDisclosure();
}
fields['mode-local'].addEventListener('click',()=>{
  adv.mode='local';refreshAdvancedUI();
  statusLine(image?(cropMode?'已切回本机识别。点击「识别选区」。':'已切回本机识别。点击「识别文字」。'):'已切回本机识别。');
});
fields['mode-advanced'].addEventListener('click',async()=>{
  if(!adv.parsed||!adv.permitted)return;
  if(!await disclosureGate()){statusLine('已取消。仍是本机识别，不会上传。');return;}
  adv.mode='advanced';
  if(image&&!cropMode)setCrop(true); // 高级模式必须框选
  refreshAdvancedUI();paint();
  statusLine(image?'高级识别已选。框选后点击「发送选区识别」。':'高级识别已选。先选择或粘贴图片。');
  // 选择模式时拉取一次模型信息，便于两端核对同一服务模型；本机模式不触网。
  try {
    const headers={};
    if(adv.token)headers.authorization=`Bearer ${adv.token}`;
    const response=await fetch(adv.parsed.infoUrl,{redirect:'error',credentials:'omit',
      cache:'no-store',referrerPolicy:'no-referrer',headers,signal:AbortSignal.timeout(10000)});
    if(response.ok){
      const info=await response.json();
      adv.modelLabel=String(info?.model?.label||'');
      if(adv.modelLabel)statusLine(`高级识别已选。服务模型：${adv.modelLabel}。${image?'框选后点击「发送选区识别」。':'先选择或粘贴图片。'}`);
    }
  } catch {statusLine('高级识别已选，但暂时连不上服务；本机识别不受影响。',true);}
});

copy.addEventListener('click',async()=>{
  if(!result.value)return;
  statusLine('正在复制…');
  try {await navigator.clipboard.writeText(result.value);statusLine('文字已复制到剪贴板。');}
  catch {result.focus();result.select();statusLine('浏览器阻止自动复制。文字已选中，请按 Ctrl / ⌘ + C 手动复制。');}
});

async function receiveCapture(code){
  fields.title.textContent='识别网页截图';
  fields.intro.textContent='截图来自当前网页可见区域。选错了？切回原网页，再按快捷键或点击插件图标重选。';
  if (code!=='ready'){
    statusLine(code==='restricted'?'此页面不允许框选截图。请在普通网页上重试，或用系统截图后在此粘贴／选择图片。':code==='changed'?'截图期间当前页面已切换。未使用任何截图，请回到原网页重试。':'浏览器未允许截图。请在可见的普通网页上重试，或直接选择图片。',true);
    return;
  }
  const token=location.hash.slice(1);
  history.replaceState(null,'',`${location.pathname}?capture=expired`);
  if(!token){statusLine('截图已失效。请回到网页，通过插件图标或快捷键再截一次。',true);return;}
  const requested=++pickSeq;
  loading=true;buttons();statusLine('正在打开截图…');
  try {
    const incoming=await chrome.runtime.sendMessage({type:'claim-capture',token});
    if(!incoming?.ok)throw new Error('expired');
    // Local data URI only, read directly without adding it to DOM or using fetch.
    const encoded=incoming.png.split(',')[1];
    const raw=Uint8Array.fromBase64?Uint8Array.fromBase64(encoded):Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
    let bitmap=await checkBitmap(new Blob([raw],{type:'image/png'}));
    if(!incoming.box?.full){
      const {x,y,w,h}=incoming.box;
      const [vw,vh]=incoming.geometry;
      const sx=bitmap.width/vw,sy=bitmap.height/vh;
      const l=Math.floor(x*sx),top=Math.floor(y*sy);
      const r=Math.min(bitmap.width,Math.ceil((x+w)*sx)),b=Math.min(bitmap.height,Math.ceil((y+h)*sy));
      let cropped;
      try { cropped=await createImageBitmap(bitmap,l,top,r-l,b-top); }
      finally { bitmap.close(); }
      bitmap=cropped;
    }
    if (requested!==pickSeq){bitmap.close();return;}
    swap(bitmap,false);
    statusLine(incoming.box.full?'已选整个可见网页。请核对图片，再点击「识别文字」。':'已选网页区域。请核对图片，再点击「识别文字」。');
  } catch {if(requested===pickSeq)statusLine('截图未打开或已失效。请回到网页，通过插件图标或快捷键再截一次。',true);}
  finally {if(requested===pickSeq){loading=false;buttons();}}
}

function setupCaptureShortcut() {
  const panel=$('capture-shortcuts');
  const state=$('capture-shortcut-status');
  const hint=$('capture-shortcut-hint');
  const settingsUrl=/\bEdg\//.test(navigator.userAgent)?'edge://extensions/shortcuts':'chrome://extensions/shortcuts';
  const refresh=async()=>{
    try {
      const commands=await chrome.commands.getAll();
      const active=commands.find(item=>item.name==='capture-and-crop')?.shortcut;
      state.textContent=active||'未分配';
      hint.textContent=active
        ?'在浏览器前台的普通网页上使用。若按键无反应，可能与系统或浏览器快捷键冲突，可改为其他按键，也可点击插件图标。'
        :'默认键可能被占用或已被清除。可在浏览器中分配其他按键，也可直接点击插件图标截图。';
      if(!active)panel.open=true;
    } catch {
      state.textContent='无法读取';
      hint.textContent='请到浏览器快捷键设置查看；仍可点击插件图标截图。';
    }
  };
  $('capture-shortcut-url').textContent=`也可在地址栏输入 ${settingsUrl}`;
  $('capture-shortcut-edit').addEventListener('click',async()=>{
    try {await chrome.tabs.create({url:settingsUrl});}
    catch {hint.textContent=`请在浏览器地址栏输入 ${settingsUrl}，不影响点击插件图标截图。`;}
  });
  panel.hidden=false;
  window.addEventListener('focus',refresh);
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')refresh();});
  refresh();
}

// ---- 启动 ----
if(extension)setupCaptureShortcut();
if(adv.settings){
  fields['set-endpoint'].value=adv.settings.endpoint;
  fields['set-recipient'].value=adv.settings.recipient;
  fields['set-test'].disabled=false;fields['set-clear'].disabled=false;
}
refreshPermissionState();
const capture=new URLSearchParams(location.search).get('capture');
if(extension&&capture)receiveCapture(capture);
else if(!isSecureContext)statusLine('建议用 HTTPS 打开。普通 HTTP 可能无法一键复制，可选中后手动复制。');
window.addEventListener('pagehide',()=>{
  // Clear even if the browser is going to put the document in its back/forward cache.
  worker?.terminate();worker=null;
  adv.token=''; // 会话令牌不落盘
  reset();
});
