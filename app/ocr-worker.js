import * as ort from './vendor/ort/ort.wasm.min.mjs';

const asset = (name) => new URL(name, import.meta.url).href;
// 自动线程（1.1.0 起）：浏览器报告逻辑 CPU 数的一半，向上取整，最少 1，最多 4。
// WASM 线程实际不可用时（如网页未跨源隔离）ONNX Runtime 会把 numThreads 降回 1；
// 多线程初始化失败时，由界面重建 Worker，再以单线程重试一次。
const logicalCores = Math.max(1, navigator.hardwareConcurrency || 1);
const requestedThreads = Math.min(4, Math.ceil(logicalCores / 2));
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = {
  mjs: asset('./vendor/ort/ort-wasm-simd-threaded.mjs'),
  wasm: asset('./vendor/ort/ort-wasm-simd-threaded.wasm')
};
const MAX_SIDE = 3072;
const DET_SIDE = 960;
const LINE_LIMIT = 80;
const DET_MEAN = [0.485, 0.456, 0.406];
const DET_STD = [0.229, 0.224, 0.225];
let models;
let running = false;

async function initialize() {
  if (models) return models;
  let det, rec;
  try {
    const dictionary = await fetch(asset('./vendor/model/dictionary.json'));
    if (!dictionary.ok) throw new Error(`字典 HTTP ${dictionary.status}`);
    const chars = ['', ...await dictionary.json(), ' '];
    if (chars.length !== 18385) throw new Error('字典版本不匹配');
    const settings = {executionProviders: ['wasm'], graphOptimizationLevel:'all', logSeverityLevel:3};
    det = await ort.InferenceSession.create(asset('./vendor/model/det.onnx'), settings);
    rec = await ort.InferenceSession.create(asset('./vendor/model/rec.onnx'), settings);
    // numThreads 在初始化后是运行时实际生效值（不可多线程时已被降为 1）。
    models = {chars, det, rec, threads:{
      cores: logicalCores,
      requested: requestedThreads,
      effective: ort.env.wasm.numThreads,
      isolated: self.crossOriginIsolated === true
    }};
    return models;
  } catch (error) {
    for (const session of [det, rec].filter(Boolean)) {
      try { await session.release(); } catch { /* Preserve original initialization error. */ }
    }
    throw error;
  }
}

function blank(width, height) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', {alpha:false, willReadFrequently:true});
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  return [canvas,ctx];
}

function toInput(ctx, width, height, mode, usedWidth=width) {
  const rgba=ctx.getImageData(0,0,width,height).data;
  const pixels=width*height;
  const values=new Float32Array(3*pixels);
  for (let ch=0; ch<3; ch++) {
    const s = mode === 'det' ? DET_STD[ch] : 0.5;
    const m = mode === 'det' ? DET_MEAN[ch] : 0.5;
    const lookup=Float32Array.from({length:256}, (_, c)=>(c/255-m)/s);
    for (let y=0; y<height; y++) {
      let i=y*width;
      for (let x=0; x<usedWidth; x++,i++) values[ch*pixels+i]=lookup[rgba[i*4+2-ch]];
    }
  }
  return new ort.Tensor('float32',values,[1,3,height,width]);
}

const cross = (a,b,c) => (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
function hull(points) {
  points.sort((a,b)=>(a[0]-b[0])||(a[1]-b[1]));
  const half = list => {
    const line=[];
    for (const p of list) {
      while (line.length>1 && cross(line.at(-2),line.at(-1),p)<=0) line.pop();
      line.push(p);
    }
    return line.slice(0,-1);
  };
  return [...half(points), ...half(points.reverse())];
}

// Fit an oriented rectangle around a detection component, then expand it.
function orientedBox(points) {
  const poly=hull(points);
  let best;
  for (let i=0;i<poly.length;i++) {
    const [x,y]=poly[i], [x2,y2]=poly[(i+1)%poly.length];
    const len=Math.hypot(x2-x,y2-y);
    if (!len) continue;
    let u=(x2-x)/len,v=(y2-y)/len;
    let lo=Infinity,hi=-Infinity,top=Infinity,bottom=-Infinity;
    for (const [px,py] of poly) {
      const a=px*u+py*v, b=-px*v+py*u;
      lo=Math.min(lo,a); hi=Math.max(hi,a); top=Math.min(top,b); bottom=Math.max(bottom,b);
    }
    const w=hi-lo+1,h=bottom-top+1;
    const area=w*h;
    if (best && area>=best.area) continue;
    const cx=(hi+lo)*0.5*u-(bottom+top)*0.5*v;
    const cy=(hi+lo)*0.5*v+(bottom+top)*0.5*u;
    const wide=Math.max(w,h), short=Math.min(w,h);
    if (w<h) [u,v]=[-v,u];
    if (u<0 || (Math.abs(u)<0.0001 && v<0)) [u,v]=[-u,-v];
    best={cx,cy,w:wide,h:short,u,v,area};
  }
  if (!best || best.h<3 || best.w<6) return null;
  const padding=best.area*1.5/(2*(best.w+best.h));
  best.w+=2*padding; best.h+=2*padding;
  return best;
}

function boxesFromMap(scores, width, height) {
  const seen=new Uint8Array(width*height);
  const queue=new Int32Array(width*height);
  const boxes=[];
  for (let p=0;p<scores.length;p++) {
    if (seen[p] || scores[p]<0.3) continue;
    let read=0, write=1, total=0;
    const points=[];
    queue[0]=p; seen[p]=1;
    while (read<write) {
      const i=queue[read++];
      const x=i%width, y=Math.floor(i/width);
      let boundary=false;
      total+=scores[i];
      for (let dy=-1;dy<=1;dy++) for (let dx=-1;dx<=1;dx++) {
        if (!dx&&!dy) continue;
        const nx=x+dx, ny=y+dy;
        const j=i+dy*width+dx;
        if (nx<0 || nx>=width || ny<0 || ny>=height || scores[j]<0.3) { boundary=true; continue; }
        if (!seen[j]) { seen[j]=1; queue[write++]=j; }
      }
      if (boundary) points.push([x,y]);
    }
    if (write<12 || total/write<0.60) continue;
    const box=orientedBox(points);
    if (box) boxes.push({...box,score:total/write});
  }
  return boxes;
}

function mapToImage(box, scaleX, scaleY) {
  // Model dimensions are rounded independently. Map every rectangle corner back via each axis.
  return [
    [-1,-1], [1,-1], [1,1], [-1,1],
  ].map(([a,b])=>({
    x:(box.cx+a*box.w/2*box.u-b*box.h/2*box.v)*scaleX,
    y:(box.cy+a*box.w/2*box.v+b*box.h/2*box.u)*scaleY,
  }));
}

function lineInput(image, quad) {
  const [a,b,,d]=quad;
  const ux=b.x-a.x,uy=b.y-a.y,vx=d.x-a.x,vy=d.y-a.y;
  const ratio=Math.hypot(ux,uy)/Math.max(1,Math.hypot(vx,vy));
  const usedWidth=Math.min(1024,Math.max(8,Math.ceil(48*ratio)));
  const width=Math.max(64,Math.ceil(usedWidth/32)*32);
  const [,ctx]=blank(width,48);
  // Affine resampling of the detected (possibly tilted) line. The unused right pad is zero after normalization.
  const ax=ux/usedWidth,bx=uy/usedWidth,cx=vx/48,dx=vy/48;
  const det=ax*dx-bx*cx;
  if (!det) return null;
  ctx.save();
  ctx.beginPath();ctx.rect(0,0,usedWidth,48);ctx.clip();
  ctx.setTransform(dx/det,-bx/det,-cx/det,ax/det,(-dx*a.x+cx*a.y)/det,(bx*a.x-ax*a.y)/det);
  ctx.drawImage(image,0,0);
  ctx.restore();
  return toInput(ctx,width,48,'rec',usedWidth);
}

function recognize(output, chars) {
  const [,steps,classes]=output.dims;
  if (classes!==chars.length) throw new Error('识别模型输出与字典不匹配');
  let text='',last=-1;
  for (let step=0; step<steps; step++) {
    const offset=step*classes;
    let best=0;
    for (let k=1;k<classes;k++) if (output.data[offset+k]>output.data[offset+best]) best=k;
    if (best && best!==last) text+=chars[best];
    last=best;
  }
  return text.trim();
}

async function run(session,input,callback) {
  let results;
  try {
    results=await session.run({[session.inputNames[0]]:input});
    return callback(results[session.outputNames[0]]);
  } finally {
    input.dispose();
    if (results) for (const tensor of Object.values(results)) tensor.dispose();
  }
}

async function process(bitmap, {chars,det,rec}) {
  const fullRes = Math.min(1,MAX_SIDE/Math.max(bitmap.width,bitmap.height));
  const nw=Math.max(1,Math.round(bitmap.width*fullRes)),nh=Math.max(1,Math.round(bitmap.height*fullRes));
  const [full,fctx]=blank(nw,nh);
  fctx.drawImage(bitmap,0,0,nw,nh);
  const ratio=Math.min(1.35, DET_SIDE/Math.max(nw,nh));
  const round32=v=>Math.max(32,Math.round(v/32)*32);
  const dw=round32(nw*ratio), dh=round32(nh*ratio);
  const [,dctx]=blank(dw,dh);
  dctx.drawImage(full,0,0,dw,dh);
  const boxes=await run(det,toInput(dctx,dw,dh,'det'), output=>{
    const [batch,channels,h,w]=output.dims;
    if (batch!==1||channels!==1||!h||!w) throw new Error('检测模型输出尺寸不符');
    return boxesFromMap(output.data,w,h).map(box=>({...box, quad:mapToImage(box,nw/w,nh/h)}));
  });
  const more=boxes.length>LINE_LIMIT;
  // Limit by confidence, then group similar baselines left to right.
  const keep=boxes.sort((a,b)=>b.score-a.score).slice(0,LINE_LIMIT).sort((a,b)=>a.cy-b.cy);
  const rows=[];
  for (const box of keep) {
    const row=rows.at(-1);
    if (row && Math.abs(box.cy-row[0].cy)<Math.max(3,Math.min(box.h,row[0].h)*0.35)) row.push(box);
    else rows.push([box]);
  }
  const lines=[];
  for (const row of rows) {
    const fragments=[];
    for (const {quad} of row.sort((a,b)=>a.cx-b.cx)) {
      const input=lineInput(full,quad);
      if (input) {
        const text=await run(rec,input,output=>recognize(output,chars));
        if (text) fragments.push(text);
      }
    }
    if (fragments.length) lines.push(fragments.join('  '));
  }
  return {lines,more};
}

self.onmessage=async ({data})=>{
  if (data?.type!=='recognize'||running) return;
  const {id, bitmap}=data;
  running=true;
  const start=performance.now();
  try {
    if (!models) {
      ort.env.wasm.numThreads = data.singleThread ? 1 : requestedThreads;
      self.postMessage({type:'init',id,attempt:ort.env.wasm.numThreads});
    }
    const engine=await initialize();
    const loaded=performance.now();
    self.postMessage({type:'phase',id,threads:engine.threads});
    const {lines,more}=await process(bitmap,engine);
    self.postMessage({type:'result',id,lines,more,loadMs:loaded-start,ocrMs:performance.now()-loaded,threads:engine.threads});
  } catch (error) {
    self.postMessage({type:'failure',id,retry:!models && ort.env.wasm.numThreads>1,reason:String(error?.message || error).slice(0,500)});
  } finally {
    bitmap.close(); running=false;
  }
};
