import {LocalPlayer,activeLineId} from './music-player.mjs';
import {YouTubePlayer,EMBED_REFUSED} from './youtube-player.mjs';
import {songInfo} from './tags.mjs';
import {groupLyricResults,selectionMessage} from './results.mjs';
import {MusicAppPlayer,sameSong} from './music-app-player.mjs';
import {SetPlayer} from './set-player.mjs';

const $=id=>document.getElementById(id);
const root=document.documentElement;
const reduceMotion=matchMedia('(prefers-reduced-motion: reduce)').matches;
let track=null,selectedLyrics=null,artifact=null,running=false,choosing=false,searching=false,languages={},status={};
// Lyric view state.
let rowsById=new Map(),activeId,nextId,followPausedAt=0,ticking=false;
const FOLLOW_PAUSE_MS=5000;
const STEP={find_track:'Finding a playable song',validate_playlist:'Checking the playlist',save_playlist:'Saving the playlist',list_tracks:'Listening to your songs',song_summary:'Reading the lyrics',compare_all:'Comparing every pair of songs',transition_options:'Weighing transitions',choose_transition:'Choosing a transition',validate_set:'Checking the set',save_set:'Naming the set',search_lyrics:'Searching the lyric catalog',search_music_video:'Looking for a matching recording',select_recording:'Pairing lyrics with a recording',fetch_lyrics:'Fetching lyrics',transcribe_audio:'Listening to the song on this computer',align_lyrics:'Lining the lyrics up with the vocals',segment_transcript:'Writing lyric lines from what was heard',validate_lyrics:'Reading every line',wikipedia_search:'Searching Wikipedia',wikipedia_page:'Reading Wikipedia',validate_translation:'Checking the translation',save_translation:'Saving your translation'};
const TIMING={lrclib:['Synced','Line timestamps from LRCLIB'],aligned:['Auto-synced','Timed by listening to the audio on this computer'],transcribed:['Transcribed','Lyrics and timing heard by on-device speech recognition; expect misheard words'],none:['Unsynced','No timestamps for this recording; lyrics will not follow playback']};
let localFile=null;
// Which LLM runs the agents: 'azure' (GPT-6 Luna) or 'local' (open-weight model via Ollama).
const modelInfo=id=>(status.models||[]).find(m=>m.id===id);
const chosenModel=()=>$('model-toggle').dataset.value||'azure';
const modelLabel=name=>(status.models||[]).find(m=>m.name===name)?.label||name;
function renderModels(){
  const box=$('model-toggle');box.replaceChildren();
  const saved=store.get('lyric-model');
  const pick=modelInfo(saved)?.available?saved:(status.models||[]).find(m=>m.available)?.id||'azure';
  for(const m of status.models||[]){
    const b=element('button',m.label);b.type='button';b.dataset.model=m.id;b.disabled=!m.available;
    b.title=m.available?`${m.label} · ${m.where}`:(m.id==='local'?`Not available: start Ollama and pull ${m.name.replace('ollama/','')}`:'Not set up yet: open Settings (top right)');
    b.onclick=()=>setModel(m.id);box.append(b);
  }
  setModel(pick);
}
// Only offer target languages the chosen model officially supports.
function renderLanguages(){
  const allowed=modelInfo(chosenModel())?.languages||Object.keys(languages);
  const current=languages[$('language').value]?$('language').value:(languages[store.get('lyric-language')]?store.get('lyric-language'):null);
  $('language').replaceChildren(...allowed.filter(name=>languages[name]).map(name=>{const o=element('option',name);o.value=name;return o;}));
  $('language').value=allowed.includes(current)?current:(allowed.includes('Spanish')?'Spanish':allowed[0]);
  const hidden=Object.keys(languages).filter(name=>!allowed.includes(name));
  $('language-note').textContent=hidden.length?`Not offered with ${modelInfo(chosenModel()).label} (not in its official language list): ${hidden.join(', ')}.`:'';
  if(current&&!allowed.includes(current))message(`${current} isn’t supported by ${modelInfo(chosenModel()).label}; switched to ${$('language').value}.`,'info');
}
function setModel(id){
  $('model-toggle').dataset.value=id;store.set('lyric-model',id);
  if(Object.keys(languages).length)renderLanguages();
  for(const b of $('model-toggle').querySelectorAll('button'))b.setAttribute('aria-pressed',b.dataset.model===id);
  const m=modelInfo(id);
  $('model-note').textContent=!m?'':id==='local'?`${m.label} runs on ${m.where}: private and free, but several times slower than ${modelInfo('azure')?.label||'Azure'}.`:`${m.label} on ${m.where}.`;
  controls();
}
const canListen=()=>!!status.transcription?.available;

const time=t=>{t=Math.max(0,Number.isFinite(t)?t:0);return `${Math.floor(t/60)}:${String(Math.floor(t%60)).padStart(2,'0')}`;};
function element(tag,text,className){const e=document.createElement(tag);if(text!=null)e.textContent=text;if(className)e.className=className;return e;}
function message(text='',tone='error'){const m=$('message');m.textContent=text;m.dataset.tone=tone;clearTimeout(message.timer);if(text)message.timer=setTimeout(()=>{if(m.textContent===text)m.textContent='';},tone==='error'?10000:5000);}
$('message').onclick=()=>message();
async function api(path,body){const response=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Lyric-Agent':'1'},body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw Error(result.error||'Request failed.');return result;}
const store={get(k){try{return localStorage.getItem(k);}catch{return null;}},set(k,v){try{localStorage.setItem(k,v);}catch{}}};

// Song-derived colour: the same song always gets the same palette.
function hues(seed){let h=2166136261;for(const c of seed)h=Math.imul(h^c.codePointAt(0),16777619)>>>0;const a=h%360;return [a,(a+35+(h>>>9)%70)%360,(a+165+(h>>>17)%70)%360];}
function theme(seed){const [a,b,c]=hues(seed);root.style.setProperty('--h1',a);root.style.setProperty('--h2',b);root.style.setProperty('--h3',c);}
const initials=text=>(text||'♪').split(/\s+/).filter(Boolean).slice(0,2).map(w=>[...w][0]).join('').toUpperCase()||'♪';

// Exactly one player is the active clock: the local file or the YouTube embed.
const local=new LocalPlayer($('audio'),state=>{if(source===local)updatePlayer(state);},message);
const youtube=new YouTubePlayer($('video'),state=>{if(source===youtube)updatePlayer(state);},err=>{if(autoDjSet&&source===youtube)onAutoDJError(err);else message(err);},{onEnded:()=>onAutoDJEnded()});
// The macOS Music app (the user's own Apple Music playback), read through the local server.
const musicApp=new MusicAppPlayer(()=>api('/api/music/now'),body=>api('/api/music/control',body),
  state=>{if(source===musicApp)updatePlayer(state);renderMusicPanel();},{interval:()=>document.hidden?4000:1000});
// The AI DJ: the user's own files plus server-rendered transitions, played with Web Audio.
const djFiles=new Map();  // sha256 -> {file,name,state,detail,facts,artifact_id,error}
let djSet=null,djIndex=-1,djHandoffRun=0,djQueue=Promise.resolve();
let autoDjSet=null,autoDjIndex=-1,autoDjPlayRun=0;
const setPlayer=new SetPlayer(state=>{if(source===setPlayer)updatePlayer(state);},{
  loadTrack:async t=>{
    const f=djFiles.get(t.sha256)?.file;
    if(f)return f.arrayBuffer();
    if(t.audio){
      const r=await fetch(t.audio);
      if(!r.ok){
        let err='Could not load track audio.';
        try{err=(await r.json()).error||err;}catch{}
        throw Error(err);
      }
      return r.arrayBuffer();
    }
    throw Error(`Add “${t.file}” in the DJ tab to play this set.`);
  },
  loadTransition:async url=>{const r=await fetch(url);if(!r.ok)throw Error('A transition could not be loaded.');return r.arrayBuffer();}});
let source=local;
const SOURCE_LABEL=new Map([[local,'Your audio'],[youtube,'YouTube'],[musicApp,'Music app'],[setPlayer,'DJ set']]);
function useSource(next){
  if(source!==next){for(const p of [local,youtube,musicApp,setPlayer])if(p!==next)p.clear();source=next;if(next!==local)$('audio-file').value='';}
  $('dj-marks').hidden=next!==setPlayer;if(next!==setPlayer){djSet=null;djIndex=-1;renderDJOrder();}
  if(next!==youtube&&autoDjSet){autoDjSet=null;autoDjIndex=-1;renderAutoDJ();}
  $('source-label').textContent=SOURCE_LABEL.get(next);
  syncMusicPolling();updatePlayer(source.snapshot());
}
// Poll the Music app only while it drives the lyrics or its panel is open.
function syncMusicPolling(){if(status.apple_music?.available&&(source===musicApp||$('music-mode').open))musicApp.start();else if(source!==musicApp)musicApp.clear();}
function setNow(title,sub){$('now-title').textContent=title;$('now-playing').textContent=sub;$('cover-initials').textContent=initials(title);}

/* ---------- Tabs, view mode, controls ---------- */
function showTab(name){for(const b of document.querySelectorAll('.tabs [role=tab]')){const on=b.dataset.tab===name;b.setAttribute('aria-selected',on);$(b.getAttribute('aria-controls')).hidden=!on;}}
for(const b of document.querySelectorAll('.tabs [role=tab]'))b.onclick=()=>showTab(b.dataset.tab);
function setView(view){$('lyric-lines').dataset.view=view;for(const b of document.querySelectorAll('#view-toggle button'))b.setAttribute('aria-pressed',b.dataset.view===view);store.set('lyric-view',view);if(activeId||nextId)scrollToLine(activeId||nextId,true);}
for(const b of document.querySelectorAll('#view-toggle button'))b.onclick=()=>setView(b.dataset.view);
setView(['both','original','translation'].includes(store.get('lyric-view'))?store.get('lyric-view'):'both');

function controls(){
  const busy=running||choosing||searching;
  $('discover').disabled=busy||!modelInfo(chosenModel())?.available||!status.youtube_configured||!$('title').value.trim()||!$('artist').value.trim()||!languages[$('language').value];
  $('music-translate').disabled=busy||!modelInfo(chosenModel())?.available||!musicApp.track||!languages[$('language').value];
  $('prepare').disabled=busy||!modelInfo(chosenModel())?.available||!selectedLyrics||!track||!languages[$('language').value];
  $('transcribe').disabled=busy||!local.track||source!==local||!$('title').value.trim()||!$('artist').value.trim()||!languages[$('language').value];
  $('search-button').disabled=!local.track||source!==local||busy||!$('title').value.trim()||!$('artist').value.trim();
  $('audio-file').disabled=busy;
  $('title').disabled=$('artist').disabled=busy;
  $('language').disabled=running||!Object.keys(languages).length;
  $('play').disabled=$('position').disabled=!source.track||choosing;
  document.querySelector('.tabs').classList.toggle('running',running);
  for(const b of document.querySelectorAll('#results button,#library button,#dj-sets button,#dj-auto-sets button,#dj-tracks button'))b.disabled=busy;
  djControls();
  if(local.track&&source===local&&!busy&&!track){
    const missing=[!$('title').value.trim()&&'song title',!$('artist').value.trim()&&'artist'].filter(Boolean);
    $('selection').textContent=missing.length?`Add the ${missing.join(' and ')} above to find matching lyrics.`:'Ready: find matching lyrics.';
    $('artist').classList.toggle('needed',!$('artist').value.trim());$('title').classList.toggle('needed',!$('title').value.trim());
  }else{$('artist').classList.remove('needed');$('title').classList.remove('needed');}
}

/* ---------- Playback → transport + lyric sync ---------- */
const isLinked=state=>!!artifact?.music&&artifact.music.provider===state.provider&&(artifact.music.id===state.currentId||(artifact.music.alternates||[]).some(a=>a.id===state.currentId)||(state.provider==='apple_music'&&sameSong(artifact.music,state.track)));
function updatePlayer(state){
  const play=$('play');play.classList.toggle('playing',state.playing);play.setAttribute('aria-label',state.playing?'Pause':'Play');
  // A DJ set's transport runs on set time; its lyrics follow whichever song is heard.
  const clock=state.set?{seconds:state.set.seconds,duration:state.set.length}:state;
  const pos=$('position');pos.max=clock.duration||1;
  if(!pos.matches(':active'))pos.value=clock.seconds;
  pos.style.setProperty('--p',clock.duration?Math.min(1,pos.value/clock.duration):0);
  $('elapsed').textContent=time(clock.seconds);$('remaining').textContent='-'+time((clock.duration||0)-clock.seconds);
  if(state.set&&djSet&&state.set.index!==djIndex)djHandoff(state.set.index);
  const linked=isLinked(state);
  syncLyrics(state,linked);
  const following={youtube:'Following the YouTube player',apple_music:'Following the Music app'}[state.provider]||'Following your audio';
  const musicHint=artifact?.music?.provider==='apple_music'?(status.apple_music?.available?`Play “${artifact.title}” in the Music app to sync`:'Made with the Music app on a Mac; link a YouTube video to play it here'):null;
  $('playback-note').textContent=state.loading?'Loading…':artifact&&!linked&&musicHint?musicHint:artifact&&!linked&&state.currentId?'This recording isn’t linked to the open translation':artifact&&!linked?(artifact.music?.provider==='local_audio'?'Choose the original audio file to sync':'Open this translation’s recording to sync'):linked&&artifact.timing==='timed'?following:artifact?.timing==='untimed'?'Untimed lyrics — read along at your pace':state.currentId?'Ready':'Choose a song to begin';
  if(state.set&&djSet)$('playback-note').textContent=state.loading?'Loading the next songs…':djNote(state.set);
  else if(autoDjSet&&source===youtube)$('playback-note').textContent=state.loading?'Loading next song…':`Auto-DJ · Song ${autoDjIndex+1} of ${autoDjSet.tracks.length}`;
  if(state.playing&&!ticking){ticking=true;requestAnimationFrame(tick);}
}
// While playing, sample the player every frame so the line progress bar moves smoothly.
function tick(){const state=source.snapshot();if(!state.playing){ticking=false;updatePlayer(state);return;}updatePlayer(state);requestAnimationFrame(tick);}

const following=()=>Date.now()-followPausedAt>FOLLOW_PAUSE_MS;
const lyricOffset=()=>Number(artifact?.offset)||0;
function syncLyrics(raw,linked){
  // Positive offset = lyrics appear later than the stored timestamps (per-song nudge).
  const state={...raw,seconds:raw.seconds-lyricOffset()};
  const lines=artifact?.lines||[];
  const timed=linked&&artifact?.timing==='timed';
  // The Music app may report a different persistent ID for the same song (library vs. streamed).
  const current=timed&&state.provider==='apple_music'?artifact.music.id:state.currentId;
  const id=timed?activeLineId(lines,state.seconds,artifact.music,current,state.provider):null;
  let next=null;
  if(timed&&!id){const upcoming=lines.find(l=>l.start!=null&&l.start>state.seconds);if(upcoming&&upcoming.start-state.seconds>2)next=upcoming.id;}
  const resumed=following()&&syncLyrics.paused;syncLyrics.paused=!following();
  if(id!==activeId||next!==nextId){
    const focus=id||next;const index=focus?lines.findIndex(l=>l.id===focus):(timed&&lines.length&&state.seconds>=(lines.at(-1).end??Infinity)?lines.length:-1);
    lines.forEach((line,i)=>{const row=rowsById.get(line.id);if(!row)return;row.classList.toggle('active',line.id===id);row.classList.toggle('waiting',line.id===next);row.classList.toggle('past',index>=0&&i<index);if(line.id!==id){row.style.removeProperty('--p');clearWords(row);}});
    activeId=id;nextId=next;
    if(focus&&following())scrollToLine(focus);
  }else if(resumed&&(id||next))scrollToLine(id||next);
  if(id)lightWords(rowsById.get(id),state.seconds);
  if(id){const line=lines.find(l=>l.id===id);rowsById.get(id)?.style.setProperty('--p',Math.min(1,Math.max(0,(state.seconds-line.start)/Math.max(.1,line.end-line.start))).toFixed(4));}
  $('resync').hidden=!(timed&&!following()&&(id||next));
}
function scrollToLine(id,instant=false){
  const row=rowsById.get(id),box=$('lyric-lines');if(!row)return;
  const top=row.offsetTop+row.offsetHeight/2-box.clientHeight*0.36;
  box.scrollTo({top:Math.max(0,top),behavior:instant||reduceMotion?'auto':'smooth'});
}
// Manual scrolling pauses auto-follow briefly, then it resumes on its own.
for(const evt of ['wheel','touchmove'])$('lyric-lines').addEventListener(evt,()=>{if(artifact?.timing==='timed')followPausedAt=Date.now();},{passive:true});
$('lyric-lines').addEventListener('keydown',e=>{if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(e.key))followPausedAt=Date.now();});
$('resync').onclick=()=>{followPausedAt=0;syncLyrics.paused=false;const id=activeId||nextId;if(id)scrollToLine(id);$('resync').hidden=true;};

/* ---------- Stage views ---------- */
function setHeading(title,artist,kicker='Lyric Agent'){$('song-title').textContent=title;$('song-artist').textContent=artist;$('kicker').textContent=kicker;}
function stage(...children){document.querySelector('.stage').classList.remove('bare');const box=$('lyric-lines');rowsById=new Map();activeId=nextId=undefined;box.classList.add('is-empty');box.classList.remove('untimed');box.replaceChildren(...children);$('resync').hidden=true;}
const DEFAULT_PROVENANCE='Lyrics from LRCLIB · translations saved locally · audio never downloaded.';
function welcome(){
  $('offset').hidden=true;$('time-words').hidden=true;$('link-video').hidden=true;$('link-form').hidden=true;$('roman-toggle').hidden=true;
  $('provenance').textContent=DEFAULT_PROVENANCE;
  root.style.setProperty('--h1',258);root.style.setProperty('--h2',316);root.style.setProperty('--h3',196);
  setHeading('Every line, understood.','Translations that move with the music.');$('timing-status').hidden=true;
  const box=element('div',null,'welcome');const h=element('h2','Name a song.\nRead it as it’s sung.');h.style.whiteSpace='pre-line';
  const steps=element('ol',null,'steps');
  for(const [n,t] of [['1','Enter a title and artist'],['2','The agent finds lyrics and audio'],['3','Follow along, line by line']]){const li=element('li');li.append(element('b',n),t);steps.append(li);}
  box.append(h,element('p','Lyric Agent searches the lyric catalog and YouTube, pairs a recording that matches the timestamps, and translates the whole song in context.'),steps);
  stage(box);document.querySelector('.stage').classList.add('bare');
}
function notice(title,text){const box=element('div',null,'notice');box.append(element('h2',title),element('p',text));stage(box);}
function progressView(title,artist,target,kicker=`Translating into ${target}`,note=`${modelInfo(chosenModel())?.label||'The agent'} is working. You can start listening as soon as a recording is chosen.`){
  theme(title+'\u0000'+artist);setHeading(title,artist,kicker);$('timing-status').hidden=true;
  const box=element('div',null,'agent-progress');box.append(element('div',null,'spinner'),Object.assign(element('h2','Starting the agent…'),{id:'progress-step'}),element('p',note,'sub'),Object.assign(element('ol'),{id:'progress-steps'}));
  stage(box);
}
function renderLyrics(data){
  closeExplain();
  document.querySelector('.stage').classList.remove('bare');const box=$('lyric-lines');rowsById=new Map();activeId=nextId=undefined;followPausedAt=0;
  box.classList.remove('is-empty');box.classList.toggle('untimed',data.timing!=='timed');box.replaceChildren();
  const lang=languages[data.target]||'';
  for(const line of data.lines){
    const row=element('div',null,'lyric');row.dataset.id=line.id;
    const times=data.timing==='timed'&&data.words?.lines?.[line.id];
    const orig=times?wordLine(line.original,times):element('p',line.original,'orig');orig.dir='auto';
    if(orig.words)row.words=orig.words;
    const trans=element('p',line.translation,'trans');trans.dir='auto';trans.lang=lang;
    // Latin-script readings (romanization), filled in by applyRoman when available.
    row.append(orig,element('p','','roman roman-orig'),trans,element('p','','roman roman-trans'));
    const ask=element('button',null,'explain-btn');ask.type='button';ask.title='Explain this line';ask.setAttribute('aria-label',`Explain: ${line.original}`);
    ask.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z"/></svg>';
    ask.onclick=e=>{e.stopPropagation();openExplain(line);};ask.onkeydown=e=>e.stopPropagation();
    row.append(ask);
    if(line.start!=null&&data.timing==='timed'){row.append(element('span',null,'bar'));row.tabIndex=0;row.title=`Play from ${time(line.start)}`;row.onclick=()=>seekToLine(line);row.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();seekToLine(line);}};}
    box.append(row);rowsById.set(line.id,row);
  }
  box.scrollTop=0;
}
// Karaoke: each word of the original is a span with its own timing (see words.py).
function wordLine(text,times){
  const p=element('p',null,'orig words'),spans=[];
  for(const part of text.split(/(\s+)/)){if(!part)continue;if(/^\s+$/.test(part)){p.append(part);continue;}const w=element('span',part,'w');spans.push(w);p.append(w);}
  if(spans.length!==times.length)return element('p',text,'orig');  // never mis-assign timings
  p.words={spans,times,lit:-1};return p;
}
function lightWords(row,seconds){
  const w=row?.words;if(!w)return;
  let k=0;while(k<w.times.length&&w.times[k][0]<=seconds)k++;  // words begun
  if(k!==w.lit){w.spans.forEach((s,i)=>{s.classList.toggle('on',i<k-1||(i===k-1&&seconds>=w.times[i][1]));s.classList.toggle('now',i===k-1&&seconds<w.times[i][1]);});w.lit=k;}
  const cur=w.spans[k-1];
  if(cur?.classList.contains('now')){const [a,b]=w.times[k-1];const f=Math.min(1,(seconds-a)/Math.max(.05,b-a));cur.style.setProperty('--wp',f.toFixed(3));if(f>=1){cur.classList.replace('now','on');}}
}
function clearWords(row){const w=row?.words;if(!w||w.lit===-1)return;for(const s of w.spans)s.classList.remove('on','now');w.lit=-1;}
async function seekToLine(line){
  const state=source.snapshot();if(!isLinked(state)){message('Load this translation’s recording first.','info');return;}
  followPausedAt=0;
  if(source===setPlayer)setPlayer.seekTrack(djIndex,Math.max(0,line.start+lyricOffset()));
  else source.seek(Math.max(0,line.start+lyricOffset()));
  if(!state.playing){try{await source.toggle();}catch(e){message(e.message);}}
}
const timingSource=data=>data.timing_source||(data.timing==='timed'?'lrclib':'none');
function provenance(data){
  const heard=data.transcription?`Whisper ${data.transcription.model} (${data.transcription.language}) on this computer`:'';
  const lyrics=data.source.provider==='fixture'?'Original sample':data.source.provider==='transcript'?`Lyrics heard by ${heard}`:`LRCLIB #${data.source.id}`;
  const music={youtube:'YouTube embed',local_audio:'your audio file',apple_music:'the Music app'}[data.music?.provider]||'no playback link';
  return `${lyrics} · ${data.model} · ${music}. ${data.timing_note||''}`;
}
function showArtifact(data){
  artifact=data;theme(data.title+'\u0000'+data.artist);
  setHeading(data.title,data.artist,`${data.target}${data.album?' · '+data.album:''}`);
  const [label,detail]=TIMING[timingSource(data)]||TIMING.none;const pill=$('timing-status');pill.hidden=false;pill.textContent=label;pill.title=data.timing_note||detail;pill.dataset.source=timingSource(data);
  renderLyrics(data);$('provenance').textContent=provenance(data);
  renderOffset();$('link-video').hidden=false;$('link-form').hidden=true;renderWordsButton();
  renderRomanToggle();ensureRomanization();
  $('link-video').textContent=data.music?.provider==='youtube'?'Use another YouTube video':'Link YouTube video';
  for(const b of document.querySelectorAll('#library .saved'))b.classList.toggle('current',b.dataset.id===data.id);
  updatePlayer(source.snapshot());
}

/* ---------- YouTube playback with alternates ---------- */
async function playVideo(music){
  useSource(youtube);$('cover').hidden=true;controls();
  const options=[music,...(music.alternates||[])];
  try{
    for(const [i,video] of options.entries()){
      setNow(video.title,`${video.channel}${i?' · alternate upload':''}`);
      try{await youtube.select(video);if(i)message('The first video can’t be embedded here, so an alternate upload of the same song is playing.','info');return;}
      catch(e){if(/replaced/.test(e.message))return;if(!EMBED_REFUSED.has(e.code)||i===options.length-1)throw e;}
    }
  }catch(e){message(e.message);setNow('Video unavailable','Use your own audio file, or run the agent again');$('cover').hidden=false;}
  finally{controls();updatePlayer(source.snapshot());}
}
// The agent waits for these verdicts: owner embed blocks only show up in the browser.
const verdicts=new Map();let probing=Promise.resolve();
async function checkPlayable(video){
  if(verdicts.has(video.id))return verdicts.get(video.id);
  let verdict;
  try{await youtube.select(video);verdict=await youtube.probe();}
  catch(e){verdict=EMBED_REFUSED.has(e.code)||e.code===100?{playable:false,code:e.code}:{playable:null,code:null};}
  if(verdict.playable!==null)verdicts.set(video.id,verdict);
  return verdict;
}
async function report(jobId,videoId,verdict){try{await api(`/api/jobs/${jobId}/playback`,{video_id:videoId,...verdict});}catch{}}
async function probeMany(videos,jobId,limit=6){
  await probing;useSource(youtube);$('cover').hidden=true;controls();
  let playable=0;
  for(const [i,video] of videos.entries()){
    // Enough confirmed options: report the rest as unchecked instead of probing them all.
    if(playable>=limit&&!verdicts.has(video.id)){await report(jobId,video.id,{playable:null,code:null});continue;}
    setNow('Checking which videos play here…',`${i+1} of ${videos.length} · ${video.channel}`);
    const verdict=await checkPlayable(video);if(verdict.playable)playable++;
    await report(jobId,video.id,verdict);
  }
  youtube.clear();$('cover').hidden=false;setNow('Choosing a recording…','Only videos that play here are offered to the agent');controls();
}
async function probeVideo(music,jobId){
  await probing;useSource(youtube);$('cover').hidden=true;setNow(music.title,music.channel);controls();
  const verdict=await checkPlayable(music);
  await report(jobId,music.id,verdict);
  if(verdict.playable===false){youtube.clear();setNow('Blocked by the video’s owner','The agent is looking for another upload…');$('cover').hidden=false;}
  else{try{await youtube.select(music);}catch(e){if(!/replaced/.test(e.message))message(e.message);}}
  controls();updatePlayer(source.snapshot());
}
async function openArtifact(data){
  autoDjSet=null;autoDjIndex=-1;renderAutoDJ();
  showArtifact(data);
  if(data.music?.provider==='youtube')await playVideo(data.music);
  else if(data.music?.provider==='apple_music'){
    if(status.apple_music?.available){youtube.clear();$('cover').hidden=false;useSource(musicApp);setNow(data.title,`${data.artist} · Music app`);}
    else message('This translation was made with the Music app on a Mac. Link a YouTube video (button above the lyrics) to play it here.','info');
  }
  else if(data.music?.provider==='local_audio'&&data.music.id!==local.track?.id){showTab('song');$('local-mode').open=true;message('Choose the original audio file to sync this translation.','info');}
}

/* ---------- Agent jobs ---------- */
const fmtArg=v=>v===null?'null':typeof v==='string'?`“${v}”`:String(v);
function eventText(e){
  if(e.kind==='tool')return `→ ${e.message}(${Object.entries(e.args||{}).map(([k,v])=>`${k}: ${fmtArg(v)}`).join(', ')})`;
  if(e.kind==='model')return e.message.replace('Model turn','Thinking · turn');
  if(e.kind==='tool_result')return `${STEP[e.tool]||e.tool} — ${e.message}`;
  if(e.kind==='selection')return `Chose ${e.message}`;
  if(e.kind==='complete')return `Saved · ${e.tokens} tokens · ${e.seconds} s`;
  if(e.kind==='progress')return e.message;
  if(e.kind==='stopped')return `${e.message} · ${e.tokens} tokens used`;
  return e.message;
}
function renderEvents(events){
  const lastProgress=events.findLastIndex(e=>e.kind==='progress');
  const shown=events.filter((e,i)=>e.kind!=='progress'||i===lastProgress);
  $('events').replaceChildren(...shown.map(e=>element('li',eventText(e),e.ok===false?'error':e.kind==='selection'?'selection':e.kind==='complete'||e.kind==='stopped'?'done':e.kind==='tool'?'call':e.kind==='tool_result'?'ok':'')));
  $('events').scrollTop=$('events').scrollHeight;
  const list=$('progress-steps');if(!list)return;
  const steps=[];
  for(const e of events){
    if(e.kind==='tool')steps.push({tool:e.message,state:'running'});
    else if(e.kind==='tool_result'&&steps.length){const s=steps.at(-1);s.state=e.ok===false?'error':'ok';s.detail=e.message;}
    else if(e.kind==='progress'&&steps.at(-1)?.state==='running')steps.at(-1).detail=e.message;
  }
  list.replaceChildren(...steps.slice(-7).map(s=>{const li=element('li',STEP[s.tool]||s.tool,s.state);if(s.detail)li.append(' ',element('small',s.detail));return li;}));
  const last=steps.at(-1);$('progress-step').textContent=!last?'Starting the agent…':last.state==='running'?`${STEP[last.tool]||last.tool}…`:last.state==='error'?'Adjusting and retrying…':'Thinking…';
}
async function watchJob(job_id,onEvent=()=>{},render=renderEvents){
  let seen=0;
  for(;;){
    const job=await api('/api/jobs/'+job_id);render(job.events);
    for(const event of job.events.slice(seen))onEvent(event,job_id);seen=job.events.length;
    if(job.status!=='running')return job;
    await new Promise(r=>setTimeout(r,700));
  }
}
async function runJob(start,onEvent){
  running=true;controls();message();$('run-state').textContent='Running';$('events').replaceChildren(element('li','Submitting request…'));
  try{
    const {job_id}=await start();const job=await watchJob(job_id,onEvent);
    $('run-state').textContent={complete:'Saved',needs_input:'Needs a new song'}[job.status]||'Failed';
    if(job.status==='complete'){await openArtifact(job.artifact);await library();}
    else if(job.status==='needs_input'){youtube.clear();useSource(local);$('cover').hidden=false;setNow('Nothing playing','Try another song');notice('Let’s try a different song',job.error);showTab('song');$('title').focus();$('title').select();}
    else{notice(/YouTube's daily search quota/.test(job.error||'')?'YouTube’s search limit is reached':'The agent couldn’t finish',job.error||'Unknown error.');showTab('activity');}
  }catch(e){$('run-state').textContent='Not completed';notice(/YouTube's daily search quota/.test(e.message)?'YouTube’s search limit is reached':'Something went wrong',e.message);}
  finally{running=false;refreshStatus().catch(()=>{}).finally(controls);}
}
$('song-form').onsubmit=async e=>{
  e.preventDefault();if(running||choosing||searching)return;
  const title=$('title').value.trim(),artist=$('artist').value.trim(),target=$('language').value;
  artifact=null;progressView(title,artist,target);
  await runJob(()=>api('/api/discover',{title,artist,target,model:chosenModel()}),(event,jobId)=>{
    if(event.kind==='probe'&&event.videos)probing=probeMany(event.videos,jobId);
    if(event.kind!=='selection'||!event.music)return;
    if(event.verify)probeVideo(event.music,jobId);else playVideo(event.music);
  });
};

/* ---------- Own audio file ---------- */
$('audio-file').onchange=async()=>{
  const file=$('audio-file').files[0];if(!file)return;localFile=null;$('transcribe').hidden=true;choosing=true;track=null;selectedLyrics=null;$('results').replaceChildren();message();
  const saved=artifact;useSource(local);$('cover').hidden=false;controls();$('file-state').textContent='Reading audio and identifying the file…';
  // Preserve a saved artifact only when its exact file fingerprint matches.
  try{
    const audioTrack=await local.select(file);localFile=file;const name=file.name.replace(/\.[^.]+$/,'');
    $('file-state').textContent=`${file.name} · ${time(audioTrack.duration)} · ready`;setNow(name,'Your audio file');
    if(saved?.music?.provider==='local_audio'&&saved.music.id===audioTrack.id){track={...audioTrack,title:saved.title,artist:saved.artist};$('title').value=saved.title;$('artist').value=saved.artist;showArtifact(saved);$('selection').textContent='Original audio matched. Press play to follow along.';}
    else{
      // Pre-fill from embedded MP3 tags, else from "Artist - Title (Official Audio)" filenames.
      const info=await songInfo(file);
      artifact=null;$('title').value=info.title||name;$('artist').value=info.artist;
      theme($('title').value);setHeading($('title').value,info.artist||'Your audio file','Ready');$('timing-status').hidden=true;
      const from=info.source==='tags'?'from the file’s tags':'from the filename';
      notice('Your audio is ready.',info.artist?`Title and artist were filled in ${from}; check them, then find matching lyrics in the panel on the left.`:'Add the artist (and check the title) in the panel on the left, then find matching lyrics.');
      if(!info.artist)$('artist').focus();
    }
  }catch(e){artifact=null;welcome();$('file-state').textContent='Audio could not be loaded.';setNow('Nothing playing','Name a song to begin');message(e.message);}
  finally{choosing=false;controls();}
};
for(const id of ['title','artist'])$(id).oninput=()=>{track=null;selectedLyrics=null;$('results').replaceChildren();if(local.track)$('selection').textContent='Find lyrics for the updated title and artist.';controls();};
$('language').onchange=controls;
$('search-button').onclick=async()=>{
  if(!local.track||running||choosing||searching)return;
  track={...local.track,title:$('title').value.trim(),artist:$('artist').value.trim()};selectedLyrics=null;searching=true;message();controls();$('results').replaceChildren(element('p','Finding matching lyrics…','hint'));
  try{const {results}=await api('/api/lyrics',{track});$('results').replaceChildren();
    const groups=groupLyricResults(results,canListen());
    $('transcribe').hidden=!canListen();
    if(!groups.length){$('results').append(element('p',canListen()?'No lyrics found in the catalog. The agent can transcribe them from your audio instead.':'No usable lyrics found. Try a shorter title or the main artist credit.','hint'));$('selection').textContent='No lyrics returned by the provider.';return;}
    $('results').append(element('p','Choose the recording that matches your song. Synced results come first.','hint'));
    for(const group of groups){
      const section=element('section',null,`result-group ${group.key}`);
      const head=element('div',null,'result-head');head.append(element('span',group.title),element('span',String(group.items.length),'count'));
      section.append(head,element('p',group.note,'hint'));
      for(const item of group.items){
        const b=element('button',null,'result');b.type='button';
        const top=element('span',null,'result-top');top.append(element('strong',`${item.trackName} · ${item.albumName||'Unknown album'}`),element('span',group.label,`badge ${group.key}`));
        b.append(top,element('small',`${item.artistName} · ${time(item.duration)}${item.line_count?` · ${item.line_count} lines`:''}`));
        if(!item.compatible&&item.reasons?.length)b.append(element('small',item.reasons.join(' · ')));
        b.onclick=()=>{selectedLyrics=item;for(const other of $('results').querySelectorAll('.result'))other.classList.remove('selected');b.classList.add('selected');$('selection').textContent=selectionMessage(item,canListen());controls();};
        section.append(b);
      }
      $('results').append(section);
    }
    $('selection').textContent='Confirm the matching lyric recording above.';
  }catch(error){$('results').replaceChildren();message(error.message);}finally{searching=false;controls();}
};
// Share the chosen file with the local transcriber (this computer only) when listening may be needed.
async function shareAudio(){
  if(!canListen()||!localFile||!local.track)return;
  const response=await fetch('/api/audio',{method:'POST',headers:{'Content-Type':'application/octet-stream','X-Lyric-Agent':'1','X-Audio-Sha256':local.track.id},body:localFile});
  if(!response.ok)throw Error((await response.json().catch(()=>({}))).error||'Could not share audio with the transcriber.');
}
$('prepare').onclick=async()=>{
  if(!track||!selectedLyrics||running)return;
  progressView(track.title,track.artist,$('language').value);
  const needsListening=!(selectedLyrics.compatible&&selectedLyrics.has_timestamps);
  await runJob(async()=>{if(needsListening)await shareAudio();return api('/api/prepare',{record_id:selectedLyrics.id,target:$('language').value,track,allow_mismatch:!selectedLyrics.compatible,model:chosenModel()});});
};
$('transcribe').onclick=async()=>{
  if(!local.track||running)return;
  track={...local.track,title:$('title').value.trim(),artist:$('artist').value.trim()};
  progressView(track.title,track.artist,$('language').value);
  await runJob(async()=>{await shareAudio();return api('/api/prepare',{record_id:null,target:$('language').value,track,model:chosenModel()});});
};

/* ---------- Music app (macOS) ---------- */
function renderMusicPanel(){
  const now=musicApp.now,t=musicApp.track,box=$('music-now');
  box.dataset.state=musicApp.error?'error':now?.state||'';
  $('music-state').textContent=musicApp.error?musicApp.error:!now?'Checking the Music app…':!now.running?'The Music app isn’t open. Open it and play a song.'
    :!t?'Nothing is playing in the Music app.':`${now.state==='playing'?'Playing':'Paused'}: “${t.title}” — ${t.artist} · ${time(t.duration)}`;
  controls();
}
$('music-mode').addEventListener('toggle',()=>{syncMusicPolling();renderMusicPanel();});
$('music-translate').onclick=async()=>{
  const t=musicApp.track;if(!t||running)return;
  artifact=null;progressView(t.title,t.artist,$('language').value);
  youtube.clear();$('cover').hidden=false;useSource(musicApp);setNow(t.title,`${t.artist} · Music app`);
  await runJob(()=>api('/api/music/translate',{target:$('language').value,model:chosenModel()}));
};

/* ---------- Transport ---------- */
$('play').onclick=async()=>{try{message();await source.toggle();}catch(e){message('Playback could not start: '+e.message);}};
$('position').oninput=()=>{const p=$('position');p.style.setProperty('--p',p.max>0?p.value/p.max:0);$('elapsed').textContent=time(Number(p.value));};
$('position').onchange=()=>{try{followPausedAt=0;source.seek(Number($('position').value));}catch(e){message(e.message);}};
document.addEventListener('keydown',e=>{
  if(e.code!=='Space'||e.metaKey||e.ctrlKey||e.altKey||e.target.closest('input,select,textarea,button,summary,[contenteditable]'))return;
  if(!source.track)return;e.preventDefault();source.toggle().catch(err=>message(err.message));
});

/* ---------- Explain this line ---------- */
let explainRun=0;
const WIKI=/^https:\/\/[a-z]{2,3}\.wikipedia\.org\/wiki\//;
function closeExplain(){explainRun++;$('explain').hidden=true;for(const r of rowsById.values())r.classList.remove('explaining');}
function renderExplanation(data){
  const body=$('explain-body');body.replaceChildren();
  for(const block of data.explanation.split(/\n\s*\n/)){
    const rows=block.split('\n').map(r=>r.trim()).filter(Boolean);
    if(rows.length&&rows.every(r=>/^[-•]\s+/.test(r))){const ul=element('ul');for(const r of rows)ul.append(element('li',r.replace(/^[-•]\s+/,'')));body.append(ul);}
    else if(rows.length){const p=element('p',rows.join(' '));p.dir='auto';body.append(p);}
  }
  body.lang=languages[data.language]||'';
  const sources=$('explain-sources');sources.replaceChildren();
  for(const s of data.sources||[]){if(!WIKI.test(s.url))continue;const a=element('a','Wikipedia · '+s.title);a.href=s.url;a.target='_blank';a.rel='noopener noreferrer';sources.append(a);}
  const badge=$('explain-badge');badge.hidden=false;badge.textContent=data.used_wikipedia?(data.sources?.length?'Checked Wikipedia':'Searched Wikipedia'):'From the model’s own knowledge';
  $('explain-lookup').hidden=!!data.used_wikipedia;
}
function renderExplainTrace(events){
  const steps=events.filter(e=>e.kind==='tool_result').map(e=>e.message);
  const box=element('div');const t=element('div',null,'thinking');t.append(element('div',null,'spinner'),element('span',steps.length?'Putting it together…':'Thinking about this line…'));box.append(t);
  if(steps.length){const ul=element('ul',null,'trace');for(const s of steps)ul.append(element('li',s));box.append(ul);}
  $('explain-body').replaceChildren(box);
}
async function openExplain(line,lookup=false){
  if(!artifact)return;
  const run=++explainRun;
  for(const [id,r] of rowsById)r.classList.toggle('explaining',id===line.id);
  $('explain').hidden=false;$('explain').dataset.line=line.id;
  $('explain-line').querySelector('.orig').textContent=line.original;
  const t=$('explain-line').querySelector('.trans');t.textContent=line.translation;t.lang=languages[artifact.target]||'';
  $('explain-sources').replaceChildren();$('explain-badge').hidden=true;$('explain-lookup').hidden=true;
  renderExplainTrace([]);
  try{
    const res=await api('/api/explain',{artifact_id:artifact.id,line_id:line.id,lookup,model:chosenModel()});
    let data=res.explanation;
    if(!data){const job=await watchJob(res.job_id,()=>{},events=>{if(run===explainRun)renderExplainTrace(events);});if(job.status!=='complete')throw Error(job.error||'The explanation failed.');data=job.artifact;}
    if(run===explainRun)renderExplanation(data);
  }catch(e){if(run===explainRun)$('explain-body').replaceChildren(element('p',e.message));}
}
$('explain-close').onclick=closeExplain;
$('explain-lookup').onclick=()=>{const id=$('explain').dataset.line;const line=artifact?.lines.find(l=>l.id===id);if(line)openExplain(line,true);};
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!$('explain').hidden)closeExplain();});

/* ---------- Reading aid: romanization / transliteration ---------- */
// A word needs a reading when most of its letters are non-Latin (look-alike letters hidden in
// Latin words, e.g. a Cyrillic "е" in French lyrics, do not count). Mirrors romanize.py.
const FOREIGN=/(?![\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}])\p{L}/u;
const foreignWord=w=>{const letters=[...w].filter(c=>/\p{L}/u.test(c));return letters.length&&letters.filter(c=>FOREIGN.test(c)).length*2>letters.length;};
const needsReading=text=>(text||'').split(/\s+/).some(foreignWord);
const needsRoman=data=>!!data?.lines?.some(l=>needsReading(l.original)||needsReading(l.translation));
const STYLES=['off','romanized','transliterated'];
const romanStyle=()=>STYLES.includes(store.get('lyric-roman'))?store.get('lyric-roman'):'off';
const romanizing=new Set();  // "artifactId:style" being generated
function renderRomanToggle(){
  const box=$('roman-toggle');box.hidden=!needsRoman(artifact);
  for(const b of box.querySelectorAll('button')){
    const busy=romanizing.has(`${artifact?.id}:${b.dataset.style}`);
    b.setAttribute('aria-pressed',b.dataset.style===romanStyle());b.classList.toggle('busy',busy);
    b.textContent={off:'Script',romanized:'Romanized',transliterated:'Transliterated'}[b.dataset.style]+(busy?'…':'');
  }
  applyRoman();
}
function applyRoman(){
  const style=romanStyle(),data=style==='off'?null:artifact?.romanization?.[style];
  $('lyric-lines').dataset.roman=data?'on':'off';
  if(!data||!artifact)return;
  for(const line of artifact.lines){
    const row=rowsById.get(line.id);if(!row)continue;
    row.querySelector('.roman-orig').textContent=data.original?.[line.id]||'';
    row.querySelector('.roman-trans').textContent=data.translation?.[line.id]||'';
  }
  if(activeId||nextId)scrollToLine(activeId||nextId,true);
}
// Generated once per song and style by the romanizer agent, then stored with the translation.
async function ensureRomanization(style=romanStyle()){
  const data=artifact,key=`${data?.id}:${style}`;
  if(style==='off'||!data||data.romanization?.[style]||!needsRoman(data)||romanizing.has(key))return;
  romanizing.add(key);renderRomanToggle();
  try{
    const res=await api('/api/romanize',{artifact_id:data.id,style,model:chosenModel()});
    let roman=res.romanization;
    if(!roman){const job=await watchJob(res.job_id,()=>{},()=>{});if(job.status!=='complete')throw Error(job.error||'It failed.');roman=job.artifact;}
    data.romanization={...data.romanization,[style]:roman};
  }catch(e){message(`${style==='romanized'?'Romanization':'Transliteration'}: ${e.message}`);}
  finally{
    romanizing.delete(key);
    // The song may have been reopened (a new object) while this ran.
    if(artifact?.id===data.id){if(data.romanization?.[style]&&!artifact.romanization?.[style])artifact.romanization={...artifact.romanization,[style]:data.romanization[style]};renderRomanToggle();}
  }
}
function setRomanStyle(style){
  if(!needsRoman(artifact))return;
  store.set('lyric-roman',style);renderRomanToggle();ensureRomanization(style);
}
for(const b of $('roman-toggle').querySelectorAll('button'))b.onclick=()=>setRomanStyle(b.dataset.style);
document.addEventListener('keydown',e=>{
  if(e.key.toLowerCase()!=='r'||e.metaKey||e.ctrlKey||e.altKey||e.target.closest('input,select,textarea,[contenteditable]'))return;
  setRomanStyle(STYLES[(STYLES.indexOf(romanStyle())+1)%STYLES.length]);
});

/* ---------- Sync nudge and YouTube linking ---------- */
function renderOffset(){
  const show=!!artifact&&artifact.timing==='timed';$('offset').hidden=!show;
  const o=lyricOffset();$('offset-value').textContent=`Sync ${o>0?'+':''}${o.toFixed(o%1?2:1)} s`;
  $('offset-value').classList.toggle('changed',o!==0);
}
function nudge(delta){
  if(!artifact||artifact.timing!=='timed')return;
  artifact.offset=Math.max(-30,Math.min(30,Math.round((lyricOffset()+delta)*100)/100));
  renderOffset();activeId=nextId=undefined;updatePlayer(source.snapshot());
  const id=artifact.id,value=artifact.offset;clearTimeout(nudge.timer);
  nudge.timer=setTimeout(()=>api(`/api/library/${id}/offset`,{offset:value}).catch(e=>message(e.message)),600);
}
$('offset-earlier').onclick=e=>nudge(e.shiftKey?-1:-0.25);
$('offset-later').onclick=e=>nudge(e.shiftKey?1:0.25);
$('offset-value').ondblclick=()=>nudge(-lyricOffset());
document.addEventListener('keydown',e=>{
  if(e.metaKey||e.ctrlKey||e.altKey||e.target.closest('input,select,textarea,[contenteditable]'))return;
  if(e.key==='[')nudge(-0.25);else if(e.key===']')nudge(0.25);
});
$('link-video').onclick=()=>{$('link-form').hidden=false;$('link-url').value='';$('link-url').focus();};
$('link-cancel').onclick=()=>{$('link-form').hidden=true;};
$('link-form').onsubmit=async e=>{
  e.preventDefault();if(!artifact)return;
  const button=$('link-form').querySelector('button[type=submit]');button.disabled=true;
  try{
    const {artifact:linked}=await api(`/api/library/${artifact.id}/link`,{url:$('link-url').value.trim()});
    $('link-form').hidden=true;await library();await openArtifact(linked);
    message(`Linked “${linked.music.title}”. The original stays in your library.`,'info');
  }catch(err){message(err.message);}
  finally{button.disabled=false;}
};

/* ---------- Library and startup ---------- */
async function library(){
  const q=$('lib-q').value.trim(),asked=++library.seq;
  const {artifacts}=await api('/api/library'+(q?'?q='+encodeURIComponent(q):''));
  if(asked!==library.seq)return;  // a newer search already answered
  $('library').replaceChildren();
  if(!artifacts.length)$('library').append(element('p',q?`No saved songs match “${q}”.`:'No translations yet. Your saved songs will appear here.','hint'));
  for(const item of artifacts){
    const b=element('button',null,'saved');b.type='button';b.dataset.id=item.id;
    const tile=element('span',initials(item.title),'tile');const [h1,h2]=hues(item.title+'\u0000'+item.artist);tile.style.background=`linear-gradient(135deg,hsl(${h1} 75% 55%),hsl(${h2} 70% 42%))`;
    const where={youtube:'YouTube',local_audio:'Your audio',apple_music:'Music app'}[item.playback]||'No audio link';
    const timingLabel={aligned:' · auto-synced',transcribed:' · transcribed',none:' · unsynced'}[item.timing_source||(item.timing==='timed'?'lrclib':'none')]||'';
    b.append(tile,element('strong',item.title),element('small',`${item.artist} · ${item.target} · ${where}${timingLabel}${item.model?.startsWith('ollama/')?' · '+modelLabel(item.model):''}`));
    b.classList.toggle('current',item.id===artifact?.id);
    if(item.match){const m=element('small',`“${item.match.text}”`,'match');m.dir='auto';b.append(m);}
    b.onclick=async()=>{try{message();await openArtifact(await api('/api/library/'+item.id));if(item.match)showFound(item.match.line_id);}catch(e){message(e.message);}};
    const row=element('div',null,'saved-row');row.dataset.id=item.id;
    const remove=element('button','×','remove');remove.type='button';remove.title='Remove from library';remove.setAttribute('aria-label',`Remove ${item.title} (${item.target}) from library`);
    remove.onclick=()=>confirmRemove(remove,item);
    row.append(b,remove);$('library').append(row);
  }
  controls();
}
/* ---------- Word-by-word timing (on-device listening) ---------- */
const timingWords=new Set();  // artifact ids being timed
function canTimeWords(data){
  const p=data?.music?.provider;
  return !!data&&data.timing==='timed'&&!data.words?.lines&&canListen()&&(p==='local_audio'||(p==='youtube'&&!!status.transcription?.youtube_audio));
}
function renderWordsButton(){
  const b=$('time-words'),busy=timingWords.has(artifact?.id);
  b.hidden=!canTimeWords(artifact)&&!busy;b.disabled=busy;b.textContent=busy?'Listening…':'Word by word';
}
$('time-words').onclick=async()=>{
  const data=artifact;if(!canTimeWords(data)||timingWords.has(data.id))return;
  timingWords.add(data.id);renderWordsButton();message();
  try{
    if(data.music.provider==='local_audio'&&local.track?.id===data.music.id)await shareAudio();
    const res=await api('/api/words',{artifact_id:data.id});
    let saved=res.words?{...data,words:res.words}:null;
    if(!saved){
      const job=await watchJob(res.job_id,e=>{if(e.kind==='progress'&&artifact?.id===data.id)$('time-words').textContent=e.message.startsWith('Listening')?e.message.replace(/ of .*/,''):'Listening…';},()=>{});
      if(job.status!=='complete')throw Error(job.error||'Word timing failed.');
      saved=job.artifact;
    }
    const n=Object.keys(saved.words.lines).length;
    if(artifact?.id===data.id){showArtifact(saved);message(`Word timing ready for ${n} of ${saved.words.timed_lines} lines${saved.words.vocals?' (vocals isolated first)':''}.`,'info');}
  }catch(e){message(`Word by word: ${e.message}`);}
  finally{timingWords.delete(data.id);if(artifact?.id===data.id)renderWordsButton();}
};

library.seq=0;
let searchTimer;
$('lib-q').addEventListener('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>library().catch(e=>message(e.message)),180);});
$('lib-q').addEventListener('keydown',e=>{if(e.key==='Escape'&&e.target.value){e.target.value='';library().catch(()=>{});}e.stopPropagation();});
// A search that matched a lyric opens the song at that line.
function showFound(id){
  const row=rowsById.get(id);if(!row)return;
  followPausedAt=Date.now();scrollToLine(id);row.classList.remove('found');void row.offsetWidth;row.classList.add('found');
}
// Two clicks to delete: the first arms the button for a few seconds, the second removes.
function confirmRemove(button,item){
  if(!button.classList.contains('confirm')){
    button.classList.add('confirm');button.textContent='Remove?';button.setAttribute('aria-label',`Confirm removing ${item.title}`);
    clearTimeout(button.timer);button.timer=setTimeout(()=>{button.classList.remove('confirm');button.textContent='×';},4000);
    return;
  }
  clearTimeout(button.timer);removeFromLibrary(item);
}
async function removeFromLibrary(item){
  try{
    await api(`/api/library/${item.id}/delete`,{});
    if(artifact?.id===item.id){
      closeExplain();youtube.clear();musicApp.clear();useSource(local);$('cover').hidden=false;
      setNow('Nothing playing','Name a song to begin');$('cover-initials').textContent='♪';
      artifact=null;welcome();updatePlayer(source.snapshot());
    }
    message(`Removed “${item.title}” (${item.target}) from your library.`,'info');
    await library();
  }catch(e){message(e.message);}
}
// Status chips, YouTube quota and model availability; re-run after failed jobs.
async function refreshStatus(){
  status=await api('/api/status');
  const chip=(id,ok,title)=>{$(id).classList.toggle('ok',ok);$(id).classList.toggle('off',!ok);$(id).title=title;};
  const localModel=modelInfo('local');
  if(localModel){$('local-chip').replaceChildren(element('i'),localModel.label);chip('local-chip',localModel.available,localModel.available?`${localModel.label} on ${localModel.where}`:`Start Ollama and pull ${localModel.name.replace('ollama/','')}`);}else $('local-chip').hidden=true;
  chip('azure-chip',status.azure_configured,status.azure_configured?`Azure model: ${status.model}`:'Azure is not set up: open Settings');
  const quota=status.youtube_quota||{};
  chip('youtube-chip',status.youtube_configured&&!quota.exhausted,!status.youtube_configured?'No YouTube key: open Settings':quota.exhausted?quota.message+' Artist-channel lookups still work.':'YouTube search ready');
  const tx=status.transcription||{};
  chip('whisper-chip',!!tx.available,tx.available?`On-device speech recognition: ${tx.model}${tx.youtube_audio?' · can listen to YouTube songs':' · YouTube listening off'}`:'Install requirements-audio.txt to enable on-device transcription');
  $('music-mode').hidden=!status.apple_music?.available;
  if(!status.dj?.available)$('dj-note').textContent='The AI DJ needs the optional packages: .venv/bin/pip install -r requirements-dj.txt, then restart the server.';
  $('discover-note').textContent=!status.youtube_configured?'Open Settings (top right) and add a free YouTube API key to let the agent find songs. You can still use your own audio file below.'
    :quota.exhausted?'YouTube’s search limit is reached for now, so the agent will only look on the artist’s official YouTube channel (that needs no search quota). Saved songs and your own audio still work.'
    :tx.available&&tx.youtube_audio?'The agent finds the lyrics and a matching recording, then translates. If the lyrics are unsynced or missing, it listens to the song on this computer to time or transcribe them.'
    :'The agent finds the lyrics and a recording whose length matches them, then translates the whole song. Nothing is downloaded.';
  $('discover-note').classList.toggle('warn',!!quota.exhausted);
  $('settings-open').classList.toggle('attention',!status.azure_configured||!status.youtube_configured);
  controls();
}
/* ---------- Settings: keys and endpoint without editing .env ---------- */
const SETTING_INPUTS=['set-endpoint','set-deployment','set-azure-key','set-youtube-key'];
function fillSettings(){
  const saved=status.settings||{};
  for(const id of SETTING_INPUTS){
    const input=$(id),info=saved[input.dataset.name]||{};
    if(info.secret){input.value='';input.placeholder=info.set?'Saved · leave blank to keep it':'Paste your key';}
    else input.value=info.value||'';
  }
}
function openSettings(){
  fillSettings();$('settings-checks').replaceChildren();
  $('settings').showModal();
  ($(SETTING_INPUTS.find(id=>!(status.settings||{})[$(id).dataset.name]?.set)||'set-endpoint')).focus();
}
function closeSettings(){$('settings').close();}
$('settings-open').onclick=openSettings;
$('settings-close').onclick=closeSettings;$('settings-cancel').onclick=closeSettings;
$('settings-form').onsubmit=async e=>{
  e.preventDefault();
  const saved=status.settings||{},values={};
  for(const id of SETTING_INPUTS){
    const input=$(id),name=input.dataset.name,value=input.value.trim();
    if(value&&value!==(saved[name]?.value||''))values[name]=value;
  }
  const button=$('settings-save'),checks=$('settings-checks');
  button.disabled=true;button.textContent='Saving and testing…';checks.replaceChildren();
  try{
    const result=await api('/api/settings',{values,test:true});
    await refreshStatus();renderModels();fillSettings();
    const rows=Object.values(result.checks).filter(Boolean);
    if(result.saved.length)checks.append(element('li',`Saved ${result.saved.length} setting${result.saved.length>1?'s':''}.`,'ok'));
    for(const c of rows)checks.append(element('li',c.message,c.ok?'ok':'bad'));
    if(!status.azure_configured)checks.append(element('li','Azure still needs '+['AZURE_OPENAI_ENDPOINT','AZURE_OPENAI_DEPLOYMENT','AZURE_OPENAI_API_KEY'].filter(n=>!status.settings[n].set).map(n=>({AZURE_OPENAI_ENDPOINT:'the endpoint',AZURE_OPENAI_DEPLOYMENT:'the deployment name',AZURE_OPENAI_API_KEY:'the API key'})[n]).join(', ')+'.','bad'));
    if(!status.youtube_configured)checks.append(element('li','No YouTube key yet: you can still translate your own audio files.','bad'));
  }catch(err){checks.append(element('li',err.message,'bad'));}
  finally{button.disabled=false;button.textContent='Save & test';}
};
async function init(){
  welcome();
  try{
    await refreshStatus();
    languages=status.languages;
    renderModels();  // also renders the languages the chosen model supports
    if(!status.azure_configured&&!status.youtube_configured)openSettings();  // first run: nothing set up yet
    $('language').addEventListener('change',()=>store.set('lyric-language',$('language').value));
    await library();
    await autoDjSavedSets();
    if(status.dj?.available)await djSavedSets();
  }catch(e){message(e.message);}
  finally{controls();}
}
window.addEventListener('beforeunload',()=>{local.clear();youtube.clear();musicApp.clear();setPlayer.clear();});

/* ---------- AI DJ ---------- */
const djArtifacts=new Map();
let autoMixInitialized=false;
const MIX_LABEL={bass_swap:'Bass swap',stem_swap:'Harmony swap',echo_out:'Echo out'};
async function sha256(file){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()))].map(b=>b.toString(16).padStart(2,'0')).join('');}
function djControls(){
  const entries=[...djFiles.values()],ready=entries.filter(e=>e.state==='ready').length,busy=entries.some(e=>['hashing','uploading','analyzing'].includes(e.state));
  $('dj-plan').disabled=running||!status.dj?.available||!modelInfo('azure')?.available||ready<2||busy||ready>12;
  $('dj-files').disabled=!status.dj?.available||running;
  const canMix=!!status.dj?.youtube_mix;
  if(!autoMixInitialized&&status.dj){$('dj-auto-mix').checked=canMix;autoMixInitialized=true;}
  if(!canMix)$('dj-auto-mix').checked=false;
  $('dj-auto-mix').disabled=running||!canMix;
  $('dj-auto-mix-wrap').classList.toggle('disabled',!canMix);
  const mixing=canMix&&$('dj-auto-mix').checked;
  const canAuto=!running&&!!modelInfo(chosenModel())?.available&&!!status.youtube_configured;
  $('dj-auto-start').disabled=!canAuto||!$('dj-genre').value.trim()||!$('dj-mood').value.trim();
  $('dj-auto-start-label').textContent=mixing?'Mix Auto-DJ set':'Start Auto-DJ';
  $('dj-genre').disabled=$('dj-mood').disabled=$('dj-count').disabled=running;
  $('dj-auto-prev').disabled=!autoDjSet||autoDjIndex<=0;
  $('dj-auto-next').disabled=!autoDjSet||autoDjIndex>=autoDjSet.tracks.length-1;
  $('dj-auto-more').disabled=!canAuto||!autoDjSet;
  $('dj-auto-note').textContent=!status.youtube_configured?'Open Settings (top right) and add a free YouTube API key to use Auto-DJ.'
    :mixing?'Pick a genre and mood. The DJ agent finds songs, downloads audio to a temp folder, separates stems, and renders beatmatched, clash-free transitions.'
    :!canMix?'Pick a genre and mood to play YouTube songs back-to-back. To mix audio with real DJ transitions, install requirements-dj.txt and set YOUTUBE_AUDIO_DOWNLOAD=1 in .env.'
    :'Pick a genre and mood. Turn on “Mix audio” for beatmatched DJ transitions, or leave it off for instant YouTube playback.';
}
function renderDJTracks(){
  $('dj-tracks').replaceChildren(...[...djFiles.entries()].map(([sha,e])=>{
    const li=element('li',null,['hashing','uploading','analyzing'].includes(e.state)?'busy':e.state==='error'?'error':'');
    const f=e.facts;
    const remove=element('button','×','remove');remove.type='button';remove.title='Remove from this set';remove.setAttribute('aria-label',`Remove ${e.name}`);
    remove.onclick=()=>{djFiles.delete(sha);renderDJTracks();};remove.disabled=running||li.classList.contains('busy');
    const detail=e.state==='ready'?`${Math.abs(f.bpm_start-f.bpm_end)<1?Math.round(f.bpm):Math.round(f.bpm_start)+'→'+Math.round(f.bpm_end)} BPM · ${f.key} · ${f.length} · ${/^saved/.test(f.lyrics)?(/timed/.test(f.lyrics)?'lyrics synced':'lyrics')+' ✓':'no lyrics saved'}`
      :e.state==='error'?e.error:e.detail||{hashing:'Reading the file…',uploading:'Sending to the local server…',analyzing:'Analyzing…'}[e.state];
    li.append(element('strong',f?.title||e.name),remove,element('small',detail));
    return li;
  }));
  djControls();
}
async function djProcess(file){
  const temp=Symbol();djFiles.set(temp,{file,name:file.name,state:'hashing'});renderDJTracks();
  let sha;
  try{sha=await sha256(file);}catch{djFiles.delete(temp);message(`Could not read “${file.name}”.`);renderDJTracks();return;}
  djFiles.delete(temp);
  if(djFiles.get(sha)?.state==='ready'){djFiles.get(sha).file=file;renderDJTracks();return;}
  const entry={file,name:file.name,state:'uploading'};djFiles.set(sha,entry);renderDJTracks();
  try{
    const response=await fetch('/api/dj/track',{method:'POST',headers:{'Content-Type':'application/octet-stream','X-Lyric-Agent':'1','X-Audio-Sha256':sha,'X-File-Name':encodeURIComponent(file.name)},body:file});
    const started=await response.json();if(!response.ok)throw Error(started.error||'Upload failed.');
    entry.state='analyzing';renderDJTracks();
    const job=await watchJob(started.job_id,()=>{},events=>{const last=events.findLast(e=>e.kind==='progress');if(last&&entry.detail!==last.message){entry.detail=last.message;renderDJTracks();}});
    if(job.status!=='complete')throw Error(job.error||'Analysis failed.');
    Object.assign(entry,{state:'ready',facts:job.artifact.facts,artifact_id:job.artifact.artifact_id,detail:null});
  }catch(e){Object.assign(entry,{state:'error',error:e.message});}
  renderDJTracks();
}
$('dj-files').onchange=()=>{for(const file of $('dj-files').files)djQueue=djQueue.then(()=>djProcess(file));$('dj-files').value='';};
$('dj-plan').onclick=async()=>{
  const shas=[...djFiles.entries()].filter(([,e])=>e.state==='ready').map(([sha])=>sha);
  if(shas.length<2||running)return;
  running=true;controls();message();$('run-state').textContent='Running';$('events').replaceChildren(element('li','Submitting request…'));
  setPlayer.clear();progressView('Planning your set',`${shas.length} songs`,null,'AI DJ',`${modelInfo('azure')?.label||'The model'} is ordering your songs and choosing each mix; the server checks every choice, then renders the transitions.`);
  try{
    const {job_id}=await api('/api/dj/plan',{tracks:shas,brief:$('dj-brief').value.trim()||null,model:'azure'});
    const job=await watchJob(job_id);
    $('run-state').textContent=job.status==='complete'?'Set ready':'Failed';
    if(job.status==='complete'){await openSet(job.artifact);await djSavedSets();}
    else{notice('The DJ couldn’t finish',job.error||'Unknown error.');showTab('activity');}
  }catch(e){$('run-state').textContent='Failed';notice('The DJ couldn’t start',e.message);}
  finally{running=false;controls();}
};
async function openSet(set){
  youtube.clear();musicApp.clear();$('cover').hidden=false;$('video').hidden=true;
  djSet=set;djIndex=-1;setPlayer.load(set);useSource(setPlayer);djSet=set;
  $('dj-set').hidden=false;$('dj-set-title').textContent=set.title;$('dj-set-desc').textContent=set.description;
  renderDJOrder();
  $('dj-marks').replaceChildren(...set.transitions.map(t=>{const m=element('span');m.style.left=`${100*t.start/set.length}%`;m.style.width=`${100*(t.end-t.start)/set.length}%`;m.title=`${MIX_LABEL[t.strategy]}: ${t.reason}`;return m;}));
  $('dj-marks').hidden=false;
  const missing=set.tracks.filter(t=>!t.audio&&!djFiles.get(t.sha256)?.file);
  if(missing.length)message(`To play this set, add ${missing.map(t=>`“${t.file}”`).join(', ')} in the DJ tab.`,'info');
  await djHandoff(0);updatePlayer(source.snapshot());
}
function renderDJOrder(){
  if(!djSet){$('dj-set').hidden=true;return;}
  const items=[];
  djSet.tracks.forEach((t,k)=>{
    const li=element('li',null,k===djIndex?'now':'');li.append(element('strong',`${k+1}. ${t.title}`));
    li.onclick=()=>{setPlayer.seekTrack(k,0);};li.style.cursor='pointer';items.push(li);
    const mix=djSet.transitions[k];
    if(mix){const m=element('li',null,'mix');m.append(element('b',MIX_LABEL[mix.strategy]),` · ${mix.reason}`);items.push(m);}
  });
  $('dj-order').replaceChildren(...items);
}
function djNote(s){
  const n=djSet.tracks.length,at=s.index+1;
  if(s.transition!=null)return `Mixing into song ${Math.min(n,s.transition+2)} · ${MIX_LABEL[djSet.transitions[s.transition].strategy].toLowerCase()}`;
  const next=djSet.transitions.find(t=>t.start>s.seconds);
  return next?`Song ${at} of ${n} · ${MIX_LABEL[next.strategy].toLowerCase()} in ${time(next.start-s.seconds)}`:`Song ${at} of ${n} · last song`;
}
// The stage hands over to the next song's lyrics when its voice takes over.
async function djHandoff(index){
  if(!djSet)return;
  djIndex=index;const run=++djHandoffRun;const t=djSet.tracks[index],n=djSet.tracks.length;
  setNow(t.title,`${djSet.title} · ${index+1} of ${n}`);renderDJOrder();
  let data=null;
  if(t.artifact_id){try{data=djArtifacts.get(t.artifact_id)||await api('/api/library/'+t.artifact_id);djArtifacts.set(t.artifact_id,data);}catch{data=null;}}
  if(run!==djHandoffRun)return;
  closeExplain();
  if(data){showArtifact(data);$('kicker').textContent=`AI DJ · ${index+1} of ${n} · ${data.target}`;$('link-video').hidden=true;}
  else{
    artifact=null;theme(t.title+'\u0000'+(t.artist||t.file));setHeading(t.title,t.artist||t.file,`AI DJ · ${index+1} of ${n}`);$('timing-status').hidden=true;$('link-video').hidden=true;$('roman-toggle').hidden=true;
    const box=element('div',null,'notice');
    box.append(element('h2',t.title),element('p',t.reason||(t.source==='youtube'?'Mixed by the AI DJ with beatmatched, vocal-clash-free transitions.':'No saved translation for this song yet. Translate it from the Song tab with this file and its lyrics will follow along in your sets.')));
    stage(box);
    $('provenance').textContent=t.source==='youtube'?'AI DJ · YouTube Auto-DJ mix · transitions rendered on this computer.':'AI DJ · your own audio files · transitions rendered on this computer.';
  }
  const box=$('lyric-lines');box.classList.remove('handoff');void box.offsetWidth;box.classList.add('handoff');
}
async function djSavedSets(){
  const {sets}=await api('/api/dj/sets');
  if(!sets.length){$('dj-sets').replaceChildren(element('p','No sets yet.','hint'));return;}
  $('dj-sets').replaceChildren(...sets.map(item=>{
    const b=element('button',null,'saved');b.type='button';
    const tile=element('span',initials(item.title),'tile');const [h1,h2]=hues(item.title);tile.style.background=`linear-gradient(135deg,hsl(${h1} 75% 55%),hsl(${h2} 70% 42%))`;
    b.append(tile,element('strong',item.title),element('small',`${item.tracks.length} songs · ${time(item.length)} · ${item.tracks.map(t=>t.title).join(' → ')}`));
    b.onclick=async()=>{try{message();await openSet(await api('/api/dj/sets/'+item.id));}catch(e){message(e.message);}};
    return b;
  }));
  controls();
}
/* ---------- Auto-DJ (YouTube, genre + mood) ---------- */
for(const b of document.querySelectorAll('#dj-mode-toggle button')){
  b.onclick=()=>{
    const mode=b.dataset.djMode;
    for(const other of document.querySelectorAll('#dj-mode-toggle button'))other.setAttribute('aria-pressed',other===b);
    $('dj-auto-pane').hidden=mode!=='auto';
    $('dj-local-pane').hidden=mode!=='local';
  };
}
$('dj-genre').addEventListener('input',controls);
$('dj-mood').addEventListener('input',controls);
$('dj-auto-mix').addEventListener('change',controls);

function renderAutoDJ(){
  if(!autoDjSet){$('dj-auto-set').hidden=true;djControls();return;}
  $('dj-auto-set').hidden=false;
  $('dj-auto-title').textContent=autoDjSet.title;
  $('dj-auto-desc').textContent=autoDjSet.description;
  $('dj-auto-order').replaceChildren(...autoDjSet.tracks.map((t,k)=>{
    const li=element('li',null,k===autoDjIndex?'now':'');
    li.append(element('strong',`${k+1}. ${t.title}`),element('small',`${t.artist}${t.duration?` · ${time(t.duration)}`:''}`));
    li.style.cursor='pointer';
    li.onclick=()=>autoDjPlay(k,true);
    return li;
  }));
  djControls();
}
function renderAutoDJStage(){
  if(!autoDjSet||autoDjIndex<0)return;
  const t=autoDjSet.tracks[autoDjIndex],n=autoDjSet.tracks.length;
  artifact=null;closeExplain();
  theme(`${t.title}\u0000${t.artist}`);
  setHeading(t.title,t.artist,`Auto-DJ · ${autoDjSet.genre} · ${autoDjSet.mood} · ${autoDjIndex+1} of ${n}`);
  $('timing-status').hidden=true;$('link-video').hidden=true;$('time-words').hidden=true;$('roman-toggle').hidden=true;$('offset').hidden=true;
  const wrap=element('div');
  const note=element('div',null,'notice');
  note.append(element('h2',autoDjSet.title),element('p',t.reason||autoDjSet.description));
  const list=element('ol',null,'dj-stage-queue');
  autoDjSet.tracks.forEach((item,k)=>{
    const li=element('li',null,k===autoDjIndex?'now':'');
    li.append(element('strong',`${k+1}. ${item.title}`),
      element('div',`${item.artist}${item.duration?` · ${time(item.duration)}`:''}`,'dj-stage-meta'),
      element('div',item.reason,'dj-stage-reason'));
    li.onclick=()=>autoDjPlay(k,true);
    list.append(li);
  });
  wrap.append(note,list);
  stage(wrap);
  $('provenance').textContent='Auto-DJ · YouTube embedded player · plays back-to-back automatically.';
}
async function openAutoDJ(set,startIndex=0){
  useSource(youtube);
  autoDjSet=set;autoDjIndex=-1;
  renderAutoDJ();
  await autoDjPlay(startIndex,true);
}
async function autoDjPlay(index,autoplay=true){
  if(!autoDjSet||index<0||index>=autoDjSet.tracks.length)return;
  const run=++autoDjPlayRun;
  autoDjIndex=index;
  const t=autoDjSet.tracks[index],n=autoDjSet.tracks.length;
  setNow(t.title,`${t.artist} · Auto-DJ ${index+1} of ${n}`);
  $('cover').hidden=true;
  renderAutoDJ();
  renderAutoDJStage();
  try{
    await youtube.select({id:t.video_id,duration:t.duration,title:t.title,channel:t.channel});
    if(run!==autoDjPlayRun)return;
    if(autoplay){try{await youtube.play();}catch{}}
  }catch(e){
    if(run!==autoDjPlayRun||/replaced/.test(e.message))return;
    if(index+1<autoDjSet.tracks.length){
      message(`Skipped “${t.title}” (${e.message}) — playing next song.`,'info');
      await autoDjPlay(index+1,true);
    }else{
      message(e.message);
    }
  }finally{
    controls();
    updatePlayer(source.snapshot());
  }
}
function onAutoDJEnded(){
  if(!autoDjSet||source!==youtube)return;
  if(autoDjIndex+1<autoDjSet.tracks.length){autoDjPlay(autoDjIndex+1,true);}
  else{message('End of Auto-DJ set. Click “+ Queue more” to keep playing.','info');}
}
function onAutoDJError(err){
  if(!autoDjSet||source!==youtube){message(err);return;}
  if(autoDjIndex+1<autoDjSet.tracks.length){
    message(`Skipping track (${err}) — playing next song.`,'info');
    autoDjPlay(autoDjIndex+1,true);
  }else{message(err);}
}
$('dj-auto-prev').onclick=()=>{if(autoDjSet&&autoDjIndex>0)autoDjPlay(autoDjIndex-1,true);};
$('dj-auto-next').onclick=()=>{if(autoDjSet&&autoDjIndex+1<autoDjSet.tracks.length)autoDjPlay(autoDjIndex+1,true);};

async function runAutoDJ({genre,mood,count,append=false}){
  if(running)return;
  const mix=!append&&!$('dj-auto-mix').disabled&&$('dj-auto-mix').checked;
  running=true;controls();message();$('run-state').textContent='Running';$('events').replaceChildren(element('li','Submitting request…'));
  const keepPlaying=append&&autoDjSet&&source===youtube&&youtube.snapshot().playing;
  if(!append){
    autoDjSet=null;autoDjIndex=-1;renderAutoDJ();
    if(mix)setPlayer.clear();
    progressView(`${mood} · ${genre}`,`${count} songs`,null,mix?'Auto-DJ Mix':'Auto-DJ',
      mix?`${modelInfo(chosenModel())?.label||'The DJ agent'} is curating ${count} songs, downloading audio to a temp folder, separating stems, and rendering beatmatched transitions.`
        :`${modelInfo(chosenModel())?.label||'The DJ agent'} is picking ${count} songs, verifying playable YouTube uploads, and ordering the set.`);
  }else{
    message(`Finding ${count} more ${mood} ${genre} songs…`,'info');
  }
  const exclude=append&&autoDjSet?autoDjSet.tracks.map(t=>({video_id:t.video_id,title:t.title,artist:t.artist})):[];
  try{
    const {job_id}=await api('/api/dj/auto',{genre,mood,count,model:chosenModel(),exclude,append,mix});
    const job=await watchJob(job_id,(event,jobId)=>{
      if(event.kind!=='probe'||!event.videos)return;
      if(keepPlaying){
        // Don't interrupt the currently playing song while queuing more tracks.
        for(const v of event.videos)report(jobId,v.id,{playable:null,code:null});
      }else{
        probing=probeMany(event.videos,jobId,event.limit||2);
      }
    });
    $('run-state').textContent={complete:'Ready',needs_input:'Try another prompt'}[job.status]||'Failed';
    if(job.status==='complete'){
      if(job.artifact?.kind==='youtube_mix'){
        await openSet(job.artifact);
        await djSavedSets();
        try{await setPlayer.play();}catch{}
      }else if(append&&autoDjSet){
        const startAt=autoDjSet.tracks.length;
        autoDjSet={...autoDjSet,tracks:[...autoDjSet.tracks,...job.artifact.tracks]};
        renderAutoDJ();renderAutoDJStage();
        message(`Queued ${job.artifact.tracks.length} more songs.`,'info');
        if(!youtube.snapshot().playing&&autoDjIndex===startAt-1)await autoDjPlay(startAt,true);
      }else{
        await openAutoDJ(job.artifact,0);
        await autoDjSavedSets();
      }
    }else{
      const heading=job.status==='needs_input'?'Try a different genre or mood':'Auto-DJ couldn’t finish';
      if(append)message(job.error||'Could not queue more songs.');
      else{notice(heading,job.error||'Unknown error.');showTab('activity');}
    }
  }catch(e){
    $('run-state').textContent='Failed';
    if(append)message(e.message);
    else notice('Auto-DJ couldn’t start',e.message);
  }finally{
    running=false;refreshStatus().catch(()=>{}).finally(controls);
  }
}
$('dj-auto-form').onsubmit=e=>{
  e.preventDefault();
  const genre=$('dj-genre').value.trim(),mood=$('dj-mood').value.trim(),count=Number($('dj-count').value)||5;
  if(!genre||!mood)return;
  runAutoDJ({genre,mood,count,append:false});
};
$('dj-auto-more').onclick=()=>{
  if(!autoDjSet)return;
  runAutoDJ({genre:autoDjSet.genre,mood:autoDjSet.mood,count:Number($('dj-count').value)||5,append:true});
};
async function autoDjSavedSets(){
  try{
    const {sets}=await api('/api/dj/auto');
    if(!sets.length){$('dj-auto-sets').replaceChildren(element('p','No Auto-DJ sets yet.','hint'));return;}
    $('dj-auto-sets').replaceChildren(...sets.map(item=>{
      const b=element('button',null,'saved');b.type='button';
      const tile=element('span',initials(item.title),'tile');const [h1,h2]=hues(item.title);tile.style.background=`linear-gradient(135deg,hsl(${h1} 75% 55%),hsl(${h2} 70% 42%))`;
      b.append(tile,element('strong',item.title),element('small',`${item.tracks.length} songs · ${item.genre} · ${item.mood}`));
      b.onclick=async()=>{try{message();await openAutoDJ(await api('/api/dj/auto/'+item.id),0);}catch(e){message(e.message);}};
      return b;
    }));
  }catch{}
  controls();
}
init();
