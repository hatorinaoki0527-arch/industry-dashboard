'use strict';
const fs=require('node:fs'), crypto=require('node:crypto'), path=require('node:path');
function checkChunks(root){
 const vault=JSON.parse(fs.readFileSync(path.join(root,'vault.json')));
 const header=Buffer.concat([Buffer.from('IDASH01\n'),Buffer.from(vault.salt,'base64')]);
 if(header.length!==40)throw Error('Invalid vault salt');
 const name=/^(?:history\/japan-\d{4}-\d{2}(?:-\d{2})?|prices\/([a-zA-Z0-9]{2})\/\1[a-zA-Z0-9]{0,10})\.([a-f0-9]{16})\.(json|bin)$/;
 let total=0, count=0;
 function visit(dir){
  if(!fs.existsSync(path.join(root,dir)))return;
  if(!fs.lstatSync(path.join(root,dir)).isDirectory())throw Error('Invalid chunk directory');
  for(const entry of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){
   const file=dir+'/'+entry.name;
   if(dir==='prices'&&entry.isDirectory()&&/^[a-zA-Z0-9]{2}$/.test(entry.name)){visit(file);continue;}
   const match=file.match(name);
   if(!entry.isFile()||!match)throw Error('Unexpected asset');
   const data=fs.readFileSync(path.join(root,file));
   if(crypto.createHash('sha256').update(data).digest('hex').slice(0,16)!==match[2])throw Error('Invalid asset hash');
   if(match[3]==='bin'){
    if(data.length<=68||!header.equals(data.subarray(0,40)))throw Error('Invalid ciphertext header');
   }else{
    const v=JSON.parse(data);
    if(v.version!==1||v.salt!==vault.salt||v.cipher!=='AES-256-GCM'||v.iterations!==600000||
       Object.keys(v).sort().join(',')!=='cipher,compression,data,iterations,iv,kdf,salt,version')throw Error('Invalid JSON ciphertext');
   }
   total+=data.length;count++;
  }
 }
 visit('history');visit('prices');
 if(!count)throw Error('Missing encrypted history');
 return {count,total};
}
module.exports={checkChunks};
if(require.main===module)console.log('Verified encrypted assets',checkChunks('.'));
