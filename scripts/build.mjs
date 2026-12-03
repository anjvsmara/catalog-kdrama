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
const reference=new Set(manual.referenceIds.map(Number));
const norm=s=>String(s||'').toLowerCase().replace(/[^a-z0-9]/g,'');
const approvedNames=new Set(manual.networkNames.map(norm));
const blKeywords=new Set(['boys love','boy love','boys love bl','boy love bl','bl','yaoi','male male romance','gay romance','male male love'].map(norm));
function isBL(d){
 const tags=d.keywords?.results??d.keywords?.keywords??[];
 return tags.some(k=>blKeywords.has(norm(k.name)));
}
const korean=x=>x.origin_country?.includes('KR')||x.original_language==='ko';
const details=new Map(), networks=new Map(), candidates=new Map(), trend=new Map();
const reasons=new Map(), selected=[];
async function detail(id){
 if(!details.has(id))details.set(id,await api('/tv/'+id,{language:'en-US',append_to_response:'keywords'}));
 return details.get(id);
}
function learn(d){for(const n of d.networks||[])if(approvedNames.has(norm(n.name)))networks.set(n.id,n.name);}
for(const id of manual.networkSeeds){learn(await detail(id));}
for(const name of manual.networkSeedTitles){
 const r=await api('/search/tv',{query:name,language:'en-US'});
 const x=r.results?.find(x=>korean(x)&&norm(x.name)===norm(name));
 if(x)learn(await detail(x.id));
}
if(!networks.size)throw Error('No verified network IDs');
console.log('Verified network IDs:',JSON.stringify([...networks]));
const base={sort_by:'popularity.desc',language:'en-US',include_adult:false};
const window=mode==='latest'?{'air_date.gte':cutoff,'air_date.lte':today,timezone:'Asia/Seoul'}:{'first_air_date.gte':cutoff,'first_air_date.lte':today};
function add(x,priority=0){
 if(blocked.has(x.id)||!korean(x)||x.genre_ids?.some(g=>excluded.has(g)))return;
 const prev=candidates.get(x.id);
 candidates.set(x.id,{...prev,...x,priority:Math.max(priority,prev?.priority||0)});
}
async function pages(path,params,count,cb){
 for(let page=1;page<=count;page++){const r=await api(path,{...params,page});if(!Array.isArray(r.results))throw Error('Invalid results');r.results.forEach(cb);if(page>=r.total_pages)break;}
}
// Per-network searches prevent big global services from crowding out local channels.
for(const [id,name] of networks){
 for(const filter of [{with_origin_country:'KR'},{with_original_language:'ko'}]){
  await pages('/discover/tv',{...base,...filter,...window,with_networks:id},mode==='latest'?3:5,x=>add(x,2));
 }
}
for(const filter of [{with_origin_country:'KR'},{with_original_language:'ko'}]){
 await pages('/discover/tv',{...base,...filter,...window},15,x=>add(x,0));
 if(mode==='latest')await pages('/discover/tv',{...base,...filter,'first_air_date.gte':cutoff,'first_air_date.lte':today,sort_by:'first_air_date.desc'},10,x=>add(x,0));
}
await pages('/tv/on_the_air',{language:'en-US',timezone:'Asia/Seoul'},10,x=>add(x,0));
for(const period of ['day','week']){
 let rank=0;
 await pages('/trending/tv/'+period,{language:'en-US'},10,x=>{rank++;add(x,1);if(korean(x))trend.set(x.id,(trend.get(x.id)||0)+1/(rank+10));});
}
for(const id of [...included,...reference])if(!blocked.has(id))candidates.set(id,{...candidates.get(id),id,priority:3});
const pool=[...candidates.values()].sort((a,b)=>b.priority-a.priority||(b.popularity||0)-(a.popularity||0)).slice(0,500);
function reject(x,reason){reasons.set(x.id,{id:x.id,name:x.name,reason});}
for(let i=0;i<pool.length;i+=5){
 await Promise.all(pool.slice(i,i+5).map(async x=>{
  const d=await detail(x.id);x.name=d.name;
  if(isBL(d))return reject(x,'Boys Love keyword');
  const override=included.has(d.id);
  const networkMatch=d.networks?.some(n=>approvedNames.has(norm(n.name)));
  if((!korean(d)&&!override)||d.genres?.some(g=>excluded.has(g.id))||['Reality','Talk Show','Documentary','News','Video'].includes(d.type))return reject(x,'not Korean scripted drama');
  if(!networkMatch&&!override&&!(d.type==='Scripted'&&d.genres?.some(g=>g.id===18)&&d.vote_count>=10&&(d.episode_run_time||[]).some(t=>t>=15)))return reject(x,'unverified network / insufficient scripted-drama evidence');
  if(!d.name||!d.poster_path||!d.overview?.trim()||!d.number_of_episodes||!d.number_of_seasons)return reject(x,'incomplete metadata');
  // Reject vertical microdramas, but allow regular short-form series on verified networks.
  if(!override&&d.episode_run_time?.length&&d.episode_run_time.every(t=>t>0&&t<8))return reject(x,'microdrama runtime');
  const last=d.last_episode_to_air?.air_date;
  if(!last||last>today)return reject(x,'no aired episode');
  if(mode==='latest'&&last<cutoff)return reject(x,'outside latest window');
  if(mode==='popular'&&(!d.first_air_date||d.first_air_date>today||last<cutoff||(!override&&d.vote_count<3)))return reject(x,'outside popular criteria');
  const score=Math.log1p(d.popularity||0)+10*(trend.get(d.id)||0);
  selected.push({last,score,popularity:d.popularity||0,meta:{id:'tmdb:'+d.id,type:'series',name:d.name,poster:'https://image.tmdb.org/t/p/w500'+d.poster_path,description:d.overview,releaseInfo:d.first_air_date?.slice(0,4),...(d.backdrop_path?{background:'https://image.tmdb.org/t/p/w1280'+d.backdrop_path}:{})}});
 }));
}
selected.sort((a,b)=>mode==='latest'?b.last.localeCompare(a.last)||b.popularity-a.popularity||a.meta.id.localeCompare(b.meta.id):b.score-a.score||a.meta.id.localeCompare(b.meta.id));
const metas=selected.slice(0,mode==='latest'?50:100).map(x=>x.meta);
const published=new Set(metas.map(x=>Number(x.id.split(':')[1])));
const audit=[...reference].map(id=>({id,status:published.has(id)?'published':selected.some(x=>x.meta.id==='tmdb:'+id)?'capacity':reasons.get(id)?.reason||'not found'}));
console.log(JSON.stringify({mode,candidates:candidates.size,checked:pool.length,accepted:selected.length,published:metas.length,referenceAudit:audit,rejected:[...reasons.values()]},null,2));
if(!metas.length)throw Error('Empty result; preserving previous catalog');
const dir='catalog/series';
await fs.mkdir(dir,{recursive:true});
await fs.writeFile(dir+'/kdrama-'+mode+'.json',JSON.stringify({metas},null,2)+'\n');
