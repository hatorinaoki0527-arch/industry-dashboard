/* CacheStorage holds authenticated ciphertext. Plain market data and keys stay in memory. */
globalThis.DashboardVault = (() => {
 'use strict';
 const CACHE = 'industry-dashboard-ciphertext-v1';
 const DIGEST = 'x-dashboard-sha256';
 const HEX = /^[0-9a-f]{64}$/;
 const inFlight = new Map();
 let nextRequest = 0;
 let current = null;
 let generation = 0;
 let mainWrites = Promise.resolve();

 function validate(v) {
  if (!v || v.version !== 1 || v.cipher !== 'AES-256-GCM' || v.kdf !== 'PBKDF2-SHA256' ||
      v.iterations !== 600000 || v.compression !== 'gzip' || typeof v.data !== 'string' ||
      v.data.length < 24 || v.data.length % 4 || typeof v.salt !== 'string' || typeof v.iv !== 'string' ||
      atob(v.salt).length !== 32 || atob(v.iv).length !== 12) throw Error('加密文件格式异常，请稍后重试。');
  return v;
 }

 async function storage() {
  try { return await caches.open(CACHE); } catch { return null; }
 }
 async function clear() {
  ++generation;
  current = null;
  inFlight.clear();
  try { await mainWrites; return await caches.delete(CACHE); } catch { return false; }
 }
 function shared(key, action) {
  let task = inFlight.get(key);
  if (!task) {
   task = action().finally(() => { if (inFlight.get(key) === task) inFlight.delete(key); });
   inFlight.set(key, task);
  }
  return task;
 }
 async function sha256(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
 }

 // Release and body timeouts are independent so a slow valid data download can finish.
 async function request(url, init, headerMs, bodyMs, read) {
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), headerMs);
  try {
   const response = await fetch(url, {...init, signal:controller.signal});
   clearTimeout(timer);
   if (!response.ok) return {response};
   timer = setTimeout(() => controller.abort(), bodyMs);
   return {response, body:await read(response)};
  } finally { clearTimeout(timer); }
 }
 function unavailable(status) { return status === 429 || status >= 500; }
 async function release(url, timeoutMs) {
  const receipt = new URL('release.json', url);
  receipt.searchParams.set('check', String(Date.now()));
  let result;
  try {
   result = await request(receipt.href, {cache:'no-store'}, timeoutMs, timeoutMs, r => r.text());
  } catch { return null; }
  const {response, body} = result;
  if (unavailable(response.status)) return null;
  if (!response.ok) throw Error('无法取得数据版本（HTTP ' + response.status + '）。');
  let info;
  try { info = JSON.parse(body); } catch { /* Report a single invalid receipt below. */ }
  if (info?.version !== 1 || !HEX.test(info.vaultSha256)) throw Error('数据版本清单校验异常，请重试。');
  return {version:1, vaultSha256:info.vaultSha256, builtAt:info.builtAt || null,
          modifiedAt:response.headers.get('last-modified'), checkedAt:Date.now()};
 }
 function downloadError() { return Error('网络连接失败，且本机没有可用缓存。请联网后重试。'); }
 const MAGIC = [73, 68, 65, 83, 72, 48, 49, 10]; // IDASH01 followed by LF
 function binaryEnvelope(buffer) {
  const bytes = new Uint8Array(buffer);
  // GZIP data must be present in addition to the 16-byte AES-GCM tag.
  if (bytes.length <= 52 + 16 || !MAGIC.every((v,i) => bytes[i] === v))
   throw Error('二进制加密文件格式异常或数据不完整。');
  const base64 = view => btoa(String.fromCharCode(...view));
  return {version:1, cipher:'AES-256-GCM', kdf:'PBKDF2-SHA256', iterations:600000, compression:'gzip',
          salt:base64(bytes.subarray(8,40)), iv:base64(bytes.subarray(40,52)), data:bytes.subarray(52)};
 }
 function readEnvelope(bytes, binary) {
  if (binary) return binaryEnvelope(bytes);
  try { return validate(JSON.parse(new TextDecoder().decode(bytes))); }
  catch { throw Error('加密数据不完整，原有缓存已保留。请稍后重试。'); }
 }
 async function load({notify=()=>{}, timeoutMs=30000, downloadTimeoutMs=180000,
                      url=new URL('vault.json', location.href).href, expectedSha}={}) {
  const resource = new URL(url, location.href);
  const mainUrl = new URL('vault.json', location.href);
  const primary = resource.origin === mainUrl.origin && resource.pathname === mainUrl.pathname;
  const binary = resource.pathname.endsWith('.bin');
  const chunk = resource.pathname.match(/\/(?:history|prices)\/(?:[^/]+\/)*[^/]+\.([a-f0-9]{16})\.(?:json|bin)$/)?.[1];
  if (binary && !chunk) throw Error('二进制历史文件名缺少有效版本摘要。');
  if (expectedSha != null && !HEX.test(expectedSha)) throw Error('数据版本摘要无效。');
  if (expectedSha && chunk && !expectedSha.startsWith(chunk)) throw Error('历史文件名与版本摘要不一致。');
  const order = ++nextRequest, epoch = generation;
  let expected = expectedSha || chunk, receipt = null;
  if (primary && !expected) {
   notify('正在检查数据版本…');
   receipt = await shared('release:'+resource.href, () => release(resource, timeoutMs));
   expected = receipt?.vaultSha256;
  }
  if (primary && expected && epoch === generation && (!current || order > current.order))
   current = {order, expected};
  return shared('body:'+resource.href+':'+(expected || 'unconfirmed'), async () => {
   const cache = await storage();
   let saved;
   try { saved = await cache?.match(resource.href); } catch { /* Continue without local data. */ }
   let oldSha = saved?.headers.get(DIGEST);
   if (!HEX.test(oldSha || '')) oldSha = null;
   let legacyBytes;
   if (saved && !oldSha) {
    // One-time migration: authenticate the old, untagged ciphertext before reusing it.
    try {
     legacyBytes = await saved.arrayBuffer();
     oldSha = await sha256(legacyBytes);
    } catch { saved = null; legacyBytes = null; }
   }
   function candidate(vault, sha, source, bytes, headers) {
    let write;
    const savedAt = headers?.get('x-dashboard-cached-at');
    async function commit() {
     if (!cache || epoch !== generation) return false;
     if (primary && current && current.expected !== sha) return false;
     const tagged = new Headers({'content-type':binary?'application/octet-stream':'application/json',[DIGEST]:sha,
        'x-dashboard-cached-at':savedAt || new Date().toISOString()});
     for (const key of ['etag','last-modified']) if (headers?.has(key)) tagged.set(key,headers.get(key));
     try {
      await cache.put(resource.href, new Response(bytes, {headers:tagged}));
      return true;
     } catch { return false; }
     finally { bytes = null; }
    }
    return {vault, sha256:sha, source, savedAt,
            receipt:source !== 'offline' && receipt?.vaultSha256 === sha ? receipt : null, persist() {
     if (!bytes) return write || Promise.resolve(true);
     if (!write) {
      if (primary) { write = mainWrites.then(commit); mainWrites = write.catch(() => false); }
      else write = commit();
     }
     return write;
    }};
   }
   async function local(source) {
    if (!saved) throw downloadError();
    let vault;
    try {
     if (legacyBytes) vault = readEnvelope(legacyBytes, binary);
     else if (binary) vault = binaryEnvelope(await saved.arrayBuffer());
     else vault = validate(await saved.json());
    }
    catch { throw Error('本机密文缓存无法读取，请联网重新载入。'); }
    return candidate(vault, oldSha, source, legacyBytes, saved.headers);
   }
   if (primary && !expected) return local('offline');
   if (saved && expected && oldSha.startsWith(expected)) {
    try { return await local('cache'); }
    catch { saved = null; legacyBytes = null; }
   }
   if (saved && legacyBytes && expected && !oldSha.startsWith(expected)) {
    // Release the old buffer before downloading its replacement. Reopen it only when offline.
    legacyBytes = null;
    try { saved = await cache.match(resource.href); } catch { saved = null; }
   }
   const headers = {};
   if (!expected && saved) {
    if (saved.headers.has('etag')) headers['If-None-Match'] = saved.headers.get('etag');
    else if (saved.headers.has('last-modified')) headers['If-Modified-Since'] = saved.headers.get('last-modified');
   }
   notify('正在下载加密数据…');
   // A new content identifier also bypasses stale CDN objects for the mutable main URL.
   const download = new URL(resource.href);
   if (primary) download.searchParams.set('v', expected);
   let result;
   try {
    result = await request(download.href, {cache:cache?'no-store':expected?'default':'no-cache',headers}, timeoutMs, downloadTimeoutMs, r => r.arrayBuffer());
   } catch {
    if (chunk) throw downloadError();
    return local('offline');
   }
   const {response, body} = result;
   if (response.status === 304) {
    if (!expected && saved) return local('cache');
    throw Error('数据版本校验异常，请重试。');
   }
   if (unavailable(response.status) && saved && !chunk) return local('offline');
   if (!response.ok) throw Error('无法取得加密数据（HTTP ' + response.status + '）。');
   const sha = await sha256(body);
   if (expected && !sha.startsWith(expected)) throw Error('下载的加密数据与版本摘要不符，原有缓存已保留。请稍后重试。');
   return candidate(readEnvelope(body, binary), sha, 'network', body, response.headers);
  });
 }
 return {load,clear};
})();
