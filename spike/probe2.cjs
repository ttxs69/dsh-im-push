const fs=require('fs'),path=require('path');
const base='/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/';
for(const n of ['satori-element','cordis']){const d=base+n;if(!fs.existsSync(d)){console.log('missing',d);continue;}console.log('== '+n, fs.readdirSync(d+'/src').join(','));
if(n==='satori-element'){for(const f of fs.readdirSync(d+'/src')){const L=fs.readFileSync(d+'/src/'+f,'utf8').split('\n');L.forEach((l,i)=>{if(/attrs|children|content/.test(l)&&i<120)console.log(f+':'+(i+1)+'\t'+l.trim().slice(0,140))})}}
else{for(const f of fs.readdirSync(d+'/src')){if(!f.endsWith('.ts'))continue;fs.readFileSync(d+'/src/'+f,'utf8').split('\n').forEach((l,i)=>{if(/effect/.test(l))console.log(f+':'+(i+1)+'\t'+l.trim().slice(0,140))})}}}