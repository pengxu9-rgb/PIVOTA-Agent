#!/usr/bin/env node
'use strict';
// P0-86 test material only. Do not change the embedded approval times or
// generate serving permissions. Only this archived input set is accepted.
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
const sha=b=>createHash('sha256').update(b).digest('hex');
const pins={
  'full-review':'e111f8d8a45052dcba80c6fb70ce5a67b193455f98cb82e4d89daf46e5b77f2e',
  canonical:'ce453e803697f8cb82f9578076cd38d3f99e14fc6c0c71bb84ce4cf691ec02a4',
  'full-translations':'7c634cf931d3efd1f0b3201d6904263169adb76773e9a46d22befffc099cf14f',
  structured:'9897c3993f29f6e89b78e00bbcbe34098691fa4d27fa2847de69194fd9fcbf19',
  facts:'0a9835d97434d50e5baf410664c49320d780e24c8e590e7dd82c71cd2a4f3ea8',
};
function pack(dir,file) {
  function load(name) {
    const p=path.join(dir,name+'.json'),stat=fs.lstatSync(p);
    if(!stat.isFile() || stat.size>8*1024*1024)throw Error();
    const input=fs.readFileSync(p);
    if(sha(input)!==pins[name])throw Error();
    return JSON.parse(input);
  }
  const payload={review:load('full-review'),canonical:load('canonical'),translations:load('full-translations'),
    validation:load('structured'),facts:load('facts')};
  const t=Date.now();
  const bytes=JSON.stringify({version:'p0-86-fixture-v1',issued_at:t,expires_at:t+3600000,payload});
  const absolute=path.resolve(file);
  fs.writeFileSync(absolute,bytes,{mode:0o600,flag:'wx'});
  return {NODE_ENV:'test',MERCHPAZ_REVIEWED_SKU_MODE:'fixture-v1',MERCHPAZ_REVIEWED_SKU_FILE:absolute,
    MERCHPAZ_REVIEWED_SKU_SHA256:sha(bytes),MERCHPAZ_REVIEWED_SKU_REVISION:payload.review.authority.revision,
    MERCHPAZ_REVIEWED_SKU_REVIEW_ID:payload.review.review_id};
}
if(require.main===module){
  try {
    if(process.argv.length!==4)throw Error();
    process.stdout.write(JSON.stringify(pack(...process.argv.slice(2)))+'\n');
  }catch{
    process.stderr.write('Expected frozen P0-86 feeds directory and new local output path.\n');
    process.exitCode=1;
  }
}
module.exports={pack};
