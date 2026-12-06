import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

 const forked={sessionManager:{getSessionId:()=>'s3',getSessionFile:()=>'/agent/sessions/--work--/2026_s3.jsonl',getCwd:()=>'/work/garden'}};
 await at.fire('agent_settled',forked);
 assert.equal(at.read().sessionFile,'/agent/sessions/--work--/2026_s3.jsonl','a session that changed under it is named by the turn\'s end');

 await at.fire('session_shutdown',{},'quit');
 assert.equal(existsSync(at.entry),false);
});

test('a Pi that saves no session says so, and one outside the Herdr app writes nothing',async t=>{
 const unsaved=harness(t);
 await unsaved.fire('session_start',unsaved.session('s1',undefined));
 assert.equal(unsaved.read().sessionFile,null);
 await unsaved.fire('session_start',unsaved.session('s1','relative.jsonl'));
 assert.equal(unsaved.read().sessionFile,null,'a file not named whole is no file to come back to');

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
 for(const name of [`${gone}.json`,`${process.ppid}.json`,'notes.txt','x.json'])writeFileSync(join(entries,name),'{}');
 await at.fire('session_start',at.session('s1','/agent/sessions/a/2026_s1.jsonl'));
 assert.deepEqual(readdirSync(entries).sort(),[`${process.pid}.json`,`${process.ppid}.json`,'notes.txt','x.json'].sort());
});

test('a key on the command line is never written',()=>{
 assert.deepEqual(commandLine(['--api-key','sk-1','--model','x','--api-key=sk-2','hi']),
  ['pi','--api-key','<redacted>','--model','x','--api-key=<redacted>','hi']);
 assert.deepEqual(commandLine(['--api-key']),['pi','--api-key']);
 assert.deepEqual(commandLine([]),['pi']);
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
