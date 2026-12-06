import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import herdrSessions, { commandLine, processStart } from './index.ts';

function started(pid:number):string {
 if(existsSync('/proc/self/stat'))return readFileSync(`/proc/${pid}/stat`,'utf8').split(') ').at(-1)!.split(' ')[19];
 return execFileSync('/bin/ps',['-o','lstart=','-p',String(pid)],{encoding:'utf8',env:{LC_ALL:'C',TZ:'UTC'}}).trim();
}
function harness(t:{after(fn:()=>void):void},options:Record<string,unknown>={}) {
 const dir=mkdtempSync(join(tmpdir(),'pi-herdr-sessions-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const handlers=new Map<string,(event:any,ctx:any)=>unknown>();
 herdrSessions({on:(event:string,handler:any)=>{handlers.set(event,handler);}} as any,
  {agentDir:dir,env:{HC_TERMINAL_ID:'t7'},args:['--model','opus','fix it'],...options});
 const session=(id:string,file:string|undefined,cwd='/work/garden')=>({sessionManager:{getSessionId:()=>id,getSessionFile:()=>file,getCwd:()=>cwd}});
 const entry=join(dir,'herdr-sessions',`${process.pid}.json`);
 const fire=(event:string,ctx:unknown={},reason='startup')=>handlers.get(event)?.({reason},ctx);
 return {dir,entry,fire,session,handlers,read:()=>JSON.parse(readFileSync(entry,'utf8'))};
}

test('a running Pi names its session by its process, and stops when the session ends',async t=>{
 const at=harness(t);
 assert.equal(existsSync(join(at.dir,'herdr-sessions')),false,'nothing is written before a session starts');
 await at.fire('session_start',at.session('s1','/agent/sessions/--work--/2026_s1.jsonl'));
 assert.deepEqual(at.read(),{version:1,pid:process.pid,procStart:started(process.pid),sessionId:'s1',
  sessionFile:'/agent/sessions/--work--/2026_s1.jsonl',argv:['pi','--model','opus','fix it'],cwd:'/work/garden'});
 assert.equal(statSync(at.entry).mode&0o777,0o600);
 assert.equal(statSync(join(at.dir,'herdr-sessions')).mode&0o777,0o700);
 assert.deepEqual(readdirSync(join(at.dir,'herdr-sessions')),[`${process.pid}.json`],'no half-written file is left beside it');

 await at.fire('session_shutdown',{},'new');
 assert.equal(existsSync(at.entry),false,'between two sessions it names none');
 await at.fire('session_start',at.session('s2','/agent/sessions/--work--/2026_s2.jsonl'),'new');
 assert.equal(at.read().sessionId,'s2');

 assert.deepEqual([...at.handlers.keys()].sort(),['session_shutdown','session_start'],'Pi starts a session anew for new, resume, fork and reload');

 await at.fire('session_shutdown',{},'quit');
 assert.equal(existsSync(at.entry),false);
});

test('a Pi that saves no session says so, and one outside the Herdr app writes nothing',async t=>{
 const unsaved=harness(t);
 await unsaved.fire('session_start',unsaved.session('s1',undefined));
 assert.equal(unsaved.read().sessionFile,null);
 await unsaved.fire('session_start',unsaved.session('s1','kept/2026_s1.jsonl'));
 assert.equal(unsaved.read().sessionFile,resolve('kept/2026_s1.jsonl'),'a file Pi names from where it runs is named whole');

 for(const env of [{},{HC_TERMINAL_ID:''}]){
  const outside=harness(t,{env});
  assert.equal(outside.handlers.size,0);
  assert.equal(existsSync(join(outside.dir,'herdr-sessions')),false);
 }
});

test('entries left by processes that are gone are cleared, and a live one is kept',async t=>{
 const at=harness(t);
 const entries=join(at.dir,'herdr-sessions');
 mkdirSync(entries);
 const gone=spawnSync(process.execPath,['-e','']).pid;
 const later=spawnSync(process.execPath,['-e','']).pid;
 mkdirSync(join(entries,`${gone}.json`));
 for(const name of [`${later}.json`,`${process.ppid}.json`,'notes.txt','x.json'])writeFileSync(join(entries,name),'{}');
 await at.fire('session_start',at.session('s1','/agent/sessions/a/2026_s1.jsonl'));
 assert.deepEqual(readdirSync(entries).sort(),[`${gone}.json`,`${process.pid}.json`,`${process.ppid}.json`,'notes.txt','x.json'].sort(),
  'what cannot be cleared stops nothing after it');
});

test('an entry is never written through something left in its way',async t=>{
 const at=harness(t);
 const entries=join(at.dir,'herdr-sessions');
 mkdirSync(entries);
 writeFileSync(`${at.entry}.tmp`,'old',{mode:0o644});chmodSync(`${at.entry}.tmp`,0o644);
 await at.fire('session_start',at.session('s1','/agent/sessions/a/2026_s1.jsonl'));
 assert.equal(statSync(at.entry).mode&0o777,0o600,'a file left where it is written does not lend the entry its mode');
 await at.fire('session_shutdown',{},'quit');
 assert.deepEqual(readdirSync(entries),[`${process.pid}.json.tmp`],'and nothing of its own is left behind');

 const linked=harness(t);
 const elsewhere=join(linked.dir,'elsewhere');
 mkdirSync(elsewhere,{mode:0o755});chmodSync(elsewhere,0o755);
 const gone=spawnSync(process.execPath,['-e','']).pid;
 writeFileSync(join(elsewhere,`${gone}.json`),'{}');
 symlinkSync(elsewhere,join(linked.dir,'herdr-sessions'));
 await linked.fire('session_start',linked.session('s1','/agent/sessions/a/2026_s1.jsonl'));
 assert.deepEqual(readdirSync(elsewhere),[`${gone}.json`],'a link where its folder goes is neither written through nor cleared');
 assert.equal(statSync(elsewhere).mode&0o777,0o755);

 const open=harness(t);
 mkdirSync(join(open.dir,'herdr-sessions'),{mode:0o755});chmodSync(join(open.dir,'herdr-sessions'),0o755);
 await open.fire('session_start',open.session('s1','/agent/sessions/a/2026_s1.jsonl'));
 assert.equal(statSync(join(open.dir,'herdr-sessions')).mode&0o777,0o700,'a folder already there is made private before an entry goes in');
 assert.equal(existsSync(open.entry),true);
});

test('an entry is readable by its own user whatever the umask',async t=>{
 const at=harness(t);
 const was=process.umask(0o477);
 try{await at.fire('session_start',at.session('s1','/agent/sessions/a/2026_s1.jsonl'));}finally{process.umask(was);}
 assert.equal(statSync(at.entry).mode&0o777,0o600);
 assert.equal(at.read().sessionId,'s1');
});

test('nothing in a linked folder is removed for an entry that was never written',async t=>{
 const at=harness(t,{temp:()=>'fixed'});
 const elsewhere=join(at.dir,'elsewhere');
 mkdirSync(elsewhere);
 const theirs=join(elsewhere,`${process.pid}.json.fixed.tmp`);
 writeFileSync(theirs,'theirs');
 symlinkSync(elsewhere,join(at.dir,'herdr-sessions'));
 await at.fire('session_start',at.session('s1','/agent/sessions/a/2026_s1.jsonl'));
 assert.equal(readFileSync(theirs,'utf8'),'theirs');
});

const keyed=['pi','--api-key','<redacted>'];

test('a key on the command line is never written, nor any word beside it',()=>{
 assert.deepEqual(commandLine(['--api-key','sk-1','--model','x','hi']),keyed);
 assert.deepEqual(commandLine(['--model','x','--api-key=sk-2']),keyed);
 assert.deepEqual(commandLine(['--name','--api-key','--api-key','sk-3']),keyed);
 assert.deepEqual(commandLine(['--api-key']),keyed);
 assert.deepEqual(commandLine([]),['pi']);
});

test('a key after `--` is still a key, since Pi takes `--` as an option value too',()=>{
 assert.deepEqual(commandLine(['--name','--','--api-key','sk-4']),keyed);
 assert.deepEqual(commandLine(['--agent-dir','--','--api-key=sk-5']),keyed);
 assert.deepEqual(commandLine(['--model','x','--','say --no-api-key']),['pi','--model','x','--','say --no-api-key']);
});

test('a process start is told as the readers tell it, and not at all for a process that is gone',()=>{
 assert.equal(processStart(process.pid),started(process.pid));
 assert.equal(processStart(spawnSync(process.execPath,['-e','']).pid),undefined);
});

test('a Pi whose own start cannot be told names no session',async t=>{
 const at=harness(t,{start:()=>undefined});
 await at.fire('session_start',at.session('s1','/agent/sessions/a/2026_s1.jsonl'));
 assert.equal(existsSync(at.entry),false,'an entry no reader could trust is not written');
});
