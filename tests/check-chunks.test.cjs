const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),os=require('node:os');
const {checkChunks}=require('../check-chunks.cjs');
test('staging checks file name, digest, format and salt before deploying chunks',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'encrypted-parts-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const salt=crypto.randomBytes(32);
 fs.writeFileSync(path.join(root,'vault.json'),JSON.stringify({salt:salt.toString('base64')}));
 const raw=Buffer.concat([Buffer.from('IDASH01\n'),salt,crypto.randomBytes(64)]);
 const suffix='.'+crypto.createHash('sha256').update(raw).digest('hex').slice(0,16)+'.bin';
 for(const name of ['history/japan-2026-12-10','prices/99/99840','prices/pt/pt0011223344']){
  const file=path.join(root,name+suffix);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,raw);
 }
 assert.deepEqual(checkChunks(root),{count:3,total:3*raw.length});
 const file=path.join(root,'history','japan-2026-12-10'+suffix);
 fs.appendFileSync(file,'x');
 assert.throws(()=>checkChunks(root),/hash/);
 fs.writeFileSync(file,raw);
 fs.writeFileSync(path.join(root,'prices','private.json.gz'),'unpublished');
 assert.throws(()=>checkChunks(root),/Unexpected/);
});
