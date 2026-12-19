const fs=require('fs'),path=require('path');
const root=process.env.HOME+'/.dsh/profiles/web/node_modules/@deepseek-ai/';
const core=root+'cordis-plugin-im-core/';
const pkg=JSON.parse(fs.readFileSync(core+'package.json'));console.log('deps',pkg.dependencies, pkg.peerDependencies);
const src=fs.readdirSync(core+'/src').join(',');console.log('files',src);
for(const f of ['factory.ts','element.ts','format.ts']){const p=core+'/src/'+f;if(fs.existsSync(p)){const L=fs.readFileSync(p,'utf8').split('\n');console.log('== '+f);L.forEach((l,i)=>{if(i>=28&&i<86)console.log((i+1)+'\t'+l)})}}
for(const n of ['cordis','@cordisjs/core']){try{const d=path.dirname(require.resolve(n,{paths:[core]}));console.log('cordis at',d);const t=fs.readFileSync(d+'/lib/index.d.ts','utf8').split('\n');t.forEach((l,i)=>{if(/effect/.test(l))console.log((i+1)+'\t'+l)})}catch(e){console.log(n,'no')}}
const im=root+'dsh-im/src/';for(const f of fs.readdirSync(im,{recursive:true})){const p=im+f;if(!fs.statSync(p).isFile())continue;fs.readFileSync(p,'utf8').split('\n').forEach((l,i)=>{if(/40034105|active messages|length limit|rejected messages/.test(l))console.log(f+':'+(i+1)+'\t'+l.trim().slice(0,140))})}