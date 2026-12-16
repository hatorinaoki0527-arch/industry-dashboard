const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const {createHash,webcrypto}=require('node:crypto');
const code=fs.readFileSync(require('node:path').join(__dirname,'../vault-cache.js'),'utf8');
const site='https://example.test/site/';
const url=site+'vault.json';
const digest=body=>createHash('sha256').update(body).digest('hex');
function encrypted(value) {
 return JSON.stringify({version:1,cipher:'AES-256-GCM',kdf:'PBKDF2-SHA256',iterations:600000,
  compression:'gzip',salt:Buffer.alloc(32,1).toString('base64'),iv:Buffer.alloc(12,2).toString('base64'),
  data:Buffer.alloc(40,value).toString('base64')});
}
const one=encrypted(3),two=encrypted(4);
const receipt=body=>new Response(JSON.stringify({version:1,vaultSha256:digest(body)}));
function fixture() {
 const disk=new Map(),calls=[];
 let network,hashes=0,bodyReads=0;
 const cache={
  async match(key) {
   const x=disk.get(key);if(!x)return;
   const r=x.clone();
   for(const name of ['json','arrayBuffer','text']) {
    const original=r[name].bind(r);r[name]=()=>{bodyReads++;return original();};
   }
   return r;
  },
  async put(key,response){disk.set(key,response.clone());}
 };
 const crypto={subtle:{digest:(...args)=>{hashes++;return webcrypto.subtle.digest(...args);}}};
 const c=vm.createContext({crypto,URL,TextEncoder,TextDecoder,atob,btoa,Headers,Response,AbortController,setTimeout,clearTimeout,
  location:{href:site},caches:{open:async()=>cache,delete:async()=>{disk.clear();return true;}},
  fetch:async(u,o)=>{calls.push({u,o});return network(new URL(u),o);}});
 vm.runInContext(code,c);
 const fixture={loader:c.DashboardVault,c,cache,disk,calls,get hashes(){return hashes;},get bodyReads(){return bodyReads;},
  set network(fn){network=fn;},
  seed(body,tagged=true,key=url){const headers={'etag':'"v1"','x-dashboard-cached-at':'2026-09-18'};if(tagged)headers['x-dashboard-sha256']=digest(body);
   disk.set(key,new Response(body,{headers}));},
  serve(body){network=(u)=>u.pathname.endsWith('release.json')?receipt(body):new Response(body,{headers:{etag:'"data"'}});}
 };return fixture;
}
test('cold download checks receipt and ciphertext SHA; same-version revisit touches only receipt',async()=>{
 const f=fixture();f.serve(one);
 const a=await f.loader.load();
 assert.equal(a.sha256,digest(one));assert.equal(a.receipt.vaultSha256,a.sha256);assert.ok(Number.isFinite(a.receipt.checkedAt));assert.equal(f.disk.size,0);assert.equal(a.source,'network');
 assert.equal(new URL(f.calls[1].u).searchParams.get('v'),digest(one));
 assert.equal(await a.persist(),true);assert.equal(f.disk.get(url).headers.get('x-dashboard-sha256'),digest(one));
 f.calls.length=0;const b=await f.loader.load();assert.equal(b.source,'cache');assert.equal(b.vault.data,JSON.parse(one).data);
 assert.equal(f.calls.length,1);assert.match(f.calls[0].u,/release.json/);assert.equal(f.hashes,1);
});
test('same-version old caches migrate on successful unlock without downloading a vault',async()=>{
 const f=fixture();f.seed(one,false);f.serve(one);
 const a=await f.loader.load();assert.equal(a.source,'cache');assert.equal(f.hashes,1);assert.equal(f.calls.length,1);
 assert.equal(f.disk.get(url).headers.has('x-dashboard-sha256'),false);
 assert.equal(await a.persist(),true);assert.equal(f.disk.get(url).headers.get('x-dashboard-sha256'),digest(one));
 await f.loader.load();assert.equal(f.hashes,1);
});
test('new receipt skips reading old body, corrupt download never replaces old, old candidate cannot roll back',async()=>{
 const f=fixture();f.serve(one);const first=await f.loader.load();
 f.seed(one);f.network=u=>u.pathname.endsWith('release.json')?receipt(two):new Response(one);
 await assert.rejects(f.loader.load(),/摘要不符/);assert.equal(f.bodyReads,0);
 f.serve(two);const next=await f.loader.load();assert.equal(f.disk.get(url).headers.get('x-dashboard-sha256'),digest(one));
 assert.equal(await next.persist(),true);assert.equal(await first.persist(),false);
 assert.equal(f.disk.get(url).headers.get('x-dashboard-sha256'),digest(two));assert.equal(f.bodyReads,0);
});
test('concurrent requests join the release and download; supplied receipt hash skips manifest fetch',async()=>{
 const f=fixture();f.serve(two);
 const [a,b]=await Promise.all([f.loader.load(),f.loader.load()]);
 assert.equal(f.calls.length,2);assert.equal(a,b);await Promise.all([a.persist(),b.persist()]);f.calls.length=0;
 const c=await f.loader.load({expectedSha:digest(two)});assert.equal(c.source,'cache');assert.equal(f.calls.length,0);
});
test('immutable history and price chunks are verified once and reused with zero requests',async()=>{
 const f=fixture();f.network=()=>new Response(two);
 for (const file of ['history/china-2026-09','prices/99/9984']) {
  const key=site+file+'.'+digest(two).slice(0,16)+'.json';const before=f.calls.length;
  const [a,b]=await Promise.all([f.loader.load({url:key}),f.loader.load({url:key})]);assert.equal(a,b);
  assert.equal(await a.persist(),true);assert.equal((await f.loader.load({url:key})).source,'cache');assert.equal(f.calls.length,before+1);
 }
 const wrong=url.replace('vault.json','history/test.aaaaaaaaaaaaaaaa.json');
 await assert.rejects(f.loader.load({url:wrong}),/摘要不符/);assert.equal(f.disk.has(wrong),false);
});
test('offline and temporary upstream failure use only the previously authenticated vault',async()=>{
 const f=fixture();f.seed(one);
 f.network=()=>{throw Error('offline');};const offline=await f.loader.load();assert.equal(offline.source,'offline');assert.equal(offline.receipt,null);
 f.network=()=>new Response('',{status:503});assert.equal((await f.loader.load()).sha256,digest(one));
 f.network=u=>u.pathname.endsWith('release.json')?receipt(two):new Response('',{status:503});
 assert.equal((await f.loader.load()).source,'offline');
 f.network=u=>u.pathname.endsWith('release.json')?receipt(two):new Response('',{status:404});
 await assert.rejects(f.loader.load(),/404/);
 await f.loader.clear();f.network=()=>{throw Error('offline');};await assert.rejects(f.loader.load(),/没有可用缓存/);
});
test('malformed release, orphan 304 and invalid ciphertext report explicit errors',async()=>{
 const f=fixture();f.seed(one);
 f.network=()=>new Response('{}');await assert.rejects(f.loader.load(),/版本清单校验异常/);
 f.network=()=>new Response(null,{status:304});await assert.rejects(f.loader.load(),/304/);
 f.serve('bad-envelope');await assert.rejects(f.loader.load(),/不完整/);assert.equal(f.disk.get(url).headers.get('x-dashboard-sha256'),digest(one));
});
test('HTTP-cache fallback for blocked CacheStorage, quota failure and clear during download',async()=>{
 const f=fixture();f.c.caches.open=async()=>{throw Error('blocked');};f.serve(one);
 const a=await f.loader.load();assert.equal(await a.persist(),false);assert.equal(f.calls[1].o.cache,'default');
 const q=fixture();q.serve(one);q.cache.put=async()=>{throw Error('quota');};assert.equal(await(await q.loader.load()).persist(),false);
 const c=fixture();c.serve(one);const waiting=await c.loader.load();await c.loader.clear();
 assert.equal(await waiting.persist(),false);assert.equal(c.disk.size,0);
});
test('slow transfer gets its own deadline, timed out body returns local data and truthful hash',async()=>{
 const f=fixture();f.seed(one);
 f.network=(u,{signal})=>{
  if(u.pathname.endsWith('release.json'))return receipt(two);
  return new Response(new ReadableStream({start(controller) {
   const id=setTimeout(()=>{controller.enqueue(new TextEncoder().encode(two));controller.close();},35);
   signal.addEventListener('abort',()=>{clearTimeout(id);controller.error(Error('interrupted'));});
  }}));
 };
 const ok=await f.loader.load({timeoutMs:10,downloadTimeoutMs:200});assert.equal(ok.source,'network');
 const old=await f.loader.load({timeoutMs:10,downloadTimeoutMs:10});assert.equal(old.source,'offline');assert.equal(old.sha256,digest(one));
});

function binaryFrame() {
 return Buffer.concat([Buffer.from('IDASH01\n'), Buffer.alloc(32,4), Buffer.alloc(12,5), Buffer.alloc(64,7)]);
}
test('binary chunk uses a view of the original ciphertext and reads a cached frame offline',async()=>{
 const f=fixture(),raw=binaryFrame(),sha=digest(raw),key=site+'history/cn-price-2026-09.'+sha.slice(0,16)+'.bin';
 f.network=()=>new Response(raw);const a=await f.loader.load({url:key});
 const view=a.vault.data;
 assert.ok(ArrayBuffer.isView(view));assert.equal(view.byteOffset,52);assert.equal(view.buffer.byteLength,raw.length);
 assert.deepEqual(Buffer.from(view),raw.subarray(52));assert.equal(a.vault.salt,raw.subarray(8,40).toString('base64'));
 assert.equal(a.vault.iv,raw.subarray(40,52).toString('base64'));assert.equal(a.sha256,sha);
 assert.equal(await a.persist(),true);assert.equal(f.disk.get(key).headers.get('content-type'),'application/octet-stream');
 f.network=()=>{throw Error('offline');};const b=await f.loader.load({url:key});
 assert.equal(f.calls.length,1);assert.equal(b.source,'cache');assert.deepEqual(Buffer.from(b.vault.data),raw.subarray(52));
});
test('binary chunks require a content-named path, a matching ciphertext hash, magic, header and GCM payload',async()=>{
 const f=fixture(),raw=binaryFrame();
 for(const key of ['history/alpha.bin','prices/99/stock.wrong.bin','outside/file.0123456789abcdef.bin']){
  await assert.rejects(f.loader.load({url:site+key}),/摘要/);
 }assert.equal(f.calls.length,0);
 f.network=()=>new Response(raw);
 await assert.rejects(f.loader.load({url:site+'prices/99/stock.0000000000000000.bin'}),/摘要不符/);
 for(const broken of [Buffer.from('bad'),Buffer.concat([Buffer.alloc(8),raw.subarray(8)]),raw.subarray(0,52),raw.subarray(0,68)]){
  f.network=()=>new Response(broken);
  const key=site+'history/alpha.'+digest(broken).slice(0,16)+'.bin';
  await assert.rejects(f.loader.load({url:key}),/格式异常|不完整/);
  f.seed(broken,true,key);
  await assert.rejects(f.loader.load({url:key}),/格式异常|不完整/);
 }
});
