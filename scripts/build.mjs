import fs from 'node:fs/promises';
const mode=process.argv[2];
if(!['latest','popular'].includes(mode)) throw Error('Expected latest or popular');
const key=process.env.TMDB_API_KEY;
if(!key) throw Error('TMDB_API_KEY missing');
const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const ago=n=>new Date(Date.parse(today+'T00:00:00Z')-n*86400000).toISOString().slice(0,10);
const cutoff=ago(mode==='latest'?45:730);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function api(path,params={}){
 for(let i=0;i<4;i++){
  try{
   const u=new URL('https://api.themoviedb.org/3'+path);
   for(const [k,v] of Object.entries(params))u.searchParams.set(k,v);
   const headers={accept:'application/json'};
   if(key.length===32)u.searchParams.set('api_key',key);else headers.Authorization='Bearer '+key;
   const r=await fetch(u,{headers,signal:AbortSignal.timeout(20000)});
   if(!r.ok)throw Error('TMDB HTTP '+r.status+' '+path);
   return await r.json();
  }catch(e){if(i===3)throw e;await sleep(1000*2**i);}
 }
}
const excluded=new Set([16,10764,10767,99,10763,10762]);
const manual=JSON.parse(await fs.readFile(new URL('./filters.json',import.meta.url),'utf8'));
const blocked=new Set(manual.excludeIds.map(Number));
const included=new Set(manual.includeIds.map(Number));
const korean=x=>x.origin_country?.includes('KR')||x.original_language==='ko';
const base={without_genres:[...excluded].join(','),sort_by:'popularity.desc',language:'en-US'};
const candidates=new Map(),trend=new Map();
function add(x){if(!blocked.has(x.id)&&korean(x)&&!x.genre_ids?.some(g=>excluded.has(g)))candidates.set(x.id,x);}
async function pages(path,params,count,cb){
 for(let page=1;page<=count;page++){const r=await api(path,{...params,page});if(!Array.isArray(r.results))throw Error('Invalid results');r.results.forEach(cb);if(page>=r.total_pages)break;}
}
const window=mode==='latest'?{'air_date.gte':cutoff,'air_date.lte':today,timezone:'Asia/Seoul'}:{'first_air_date.gte':cutoff,'first_air_date.lte':today};
for(const filter of [{with_origin_country:'KR'},{with_original_language:'ko'}]){
 await pages('/discover/tv',{...base,...filter,...window},20,add);
 if(mode==='latest')await pages('/discover/tv',{...base,...filter,'first_air_date.gte':cutoff,'first_air_date.lte':today,sort_by:'first_air_date.desc'},10,add);
}
await pages('/tv/on_the_air',{language:'en-US',timezone:'Asia/Seoul'},10,add);
for(const period of ['day','week']){
 let rank=0;
 await pages('/trending/tv/'+period,{language:'en-US'},10,x=>{rank++;add(x);if(korean(x))trend.set(x.id,(trend.get(x.id)||0)+1/(rank+10));});
}
for(const id of included)if(!blocked.has(id))candidates.set(id,{id});
const pool=[...candidates.values()].sort((a,b)=>Number(included.has(b.id))-Number(included.has(a.id))||(mode==='latest'?(b.first_air_date||'').localeCompare(a.first_air_date||''):0)||(b.popularity||0)-(a.popularity||0)).slice(0,500);
const valid=[], rejected=[];
function reject(x,reason){rejected.push({id:x.id,name:x.name,reason});}
for(let i=0;i<pool.length;i+=5){
 await Promise.all(pool.slice(i,i+5).map(async x=>{
  const d=await api('/tv/'+x.id,{language:'en-US',append_to_response:'external_ids'});
  if(!korean(d)||d.genres?.some(g=>excluded.has(g.id))||['Reality','Talk Show','Documentary','News'].includes(d.type))return reject(x,'not scripted Korean drama');
  if(!d.name||!d.poster_path||!d.number_of_episodes||!d.number_of_seasons)return reject(x,'incomplete metadata');
  const last=d.last_episode_to_air?.air_date;
  if(!last||last>today)return reject(x,'no aired episode');
  if(mode==='latest'&&last<cutoff)return reject(x,'outside latest window');
  if(mode==='popular'&&(!d.first_air_date||d.first_air_date<cutoff||d.first_air_date>today||d.vote_count<3))return reject(x,'outside popular criteria');
  const score=Math.log1p(d.popularity||0)+10*(trend.get(d.id)||0);
  valid.push({last,score,popularity:d.popularity||0,meta:{id:'tmdb:'+d.id,type:'series',name:d.name,poster:'https://image.tmdb.org/t/p/w500'+d.poster_path,description:d.overview||undefined,releaseInfo:d.first_air_date?.slice(0,4),...(d.backdrop_path?{background:'https://image.tmdb.org/t/p/w1280'+d.backdrop_path}:{})}});
 }));
}
valid.sort((a,b)=>mode==='latest'?b.last.localeCompare(a.last)||b.popularity-a.popularity||a.meta.id.localeCompare(b.meta.id):b.score-a.score||a.meta.id.localeCompare(b.meta.id));
const metas=valid.slice(0,100).map(x=>x.meta);
console.log(JSON.stringify({mode,candidates:pool.length,accepted:valid.length,published:metas.length,rejected},null,2));
if(!metas.length)throw Error('Empty result; preserving previous catalog');
const dir='catalog/series';
await fs.mkdir(dir,{recursive:true});
await fs.writeFile(dir+'/kdrama-'+mode+'.json',JSON.stringify({metas},null,2)+'\n');
