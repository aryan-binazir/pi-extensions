import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';

/**
 * When the process started, in the form herdr-triage checks an entry against (the one Claude Code writes as
 * `procStart`): field 22 of `/proc/<pid>/stat` where there is a `/proc`, else `ps -o lstart=` in the C locale and UTC.
 */
export function processStart(pid:number):string|undefined {
 try{
  if(existsSync('/proc/self/stat')){
   const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
   return stat.slice(stat.lastIndexOf(')')+1).trim().split(/\s+/)[19]||undefined;
  }
  const said=execFileSync('/bin/ps',['-o','lstart=','-p',String(pid)],
   {encoding:'utf8',timeout:2000,stdio:['ignore','pipe','ignore'],env:{...process.env,LC_ALL:'C',TZ:'UTC'}}).trim();
  return said&&!said.includes('\n')?said:undefined;
 }catch{return undefined;}
}

/**
 * Pi's command line as it was typed, for the reader to decide which options a resume keeps. One with the key
 * option anywhere in it is told as that alone: which word is the key, and whether a `--` before it ends the
 * options, depends on how Pi reads the words before it, and the reader resumes no Pi started with a key.
 */
export function commandLine(args:string[]):string[] {
 const keyed=args.some(word=>word==='--api-key'||word.startsWith('--api-key='));
 return keyed?['pi','--api-key','<redacted>']:['pi',...args];
}

function alive(pid:number):boolean {
 try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}
}

export interface Options { agentDir?:string; env?:NodeJS.ProcessEnv; args?:string[]; start?:(pid:number)=>string|undefined; temp?:()=>string }

/**
 * Pi names no session by its process, and renames the process so its command line cannot be read. In a Herdr app
 * terminal this writes both to `<agent dir>/herdr-sessions/<pid>.json`, where herdr-triage's list and MCP server
 * read them to close, reopen and read a Pi thread. The entry is gone while no session is open.
 */
export default function herdrSessions(pi:ExtensionAPI,options:Options={}):void {
 if(!(options.env??process.env).HC_TERMINAL_ID)return;
 const dir=join(options.agentDir??getAgentDir(),'herdr-sessions');
 const file=join(dir,`${process.pid}.json`);
 const argv=commandLine(options.args??process.argv.slice(2));
 let procStart:string|undefined,asked=false;
 const name=(ctx:ExtensionContext)=>{
  if(!asked){procStart=(options.start??processStart)(process.pid);asked=true;}
  // An entry without its process's start is one no reader takes.
  if(!procStart)return;
  // Pi never changes its working directory, so a file it names from there is still found from there.
  const sessionFile=ctx.sessionManager.getSessionFile();
  const entry=JSON.stringify({version:1,pid:process.pid,procStart,sessionId:ctx.sessionManager.getSessionId(),
   sessionFile:sessionFile?resolve(sessionFile):null,argv,cwd:ctx.sessionManager.getCwd()});
  const temp=`${file}.${(options.temp??randomUUID)()}.tmp`;
  let made=false;
  try{
   mkdirSync(dir,{recursive:true,mode:0o700});
   if(!ownFolder())return;
   chmodSync(dir,0o700);
   writeFileSync(temp,entry,{mode:0o600,flag:'wx'});made=true;
   renameSync(temp,file);made=false;
  }catch{/* unwritten, the list asks before it closes this Pi */}
  finally{if(made)try{rmSync(temp,{force:true});}catch{/* left: it holds what the entry would */}}
 };
 // A link where the folder goes would have entries written and cleared somewhere else.
 const ownFolder=()=>{try{return lstatSync(dir).isDirectory();}catch{return false;}};
 const clear=()=>{try{if(ownFolder())rmSync(file,{force:true});}catch{/* a stale entry names a process that is gone */}};
 const prune=()=>{
  let entries:string[]=[];
  try{if(ownFolder())entries=readdirSync(dir);}catch{/* a folder that cannot be listed holds nothing to clear */}
  for(const entry of entries){
   const pid=/^(\d+)\.json$/.exec(entry)?.[1];
   try{if(pid&&Number(pid)!==process.pid&&!alive(Number(pid)))rmSync(join(dir,entry),{force:true});}
   catch{/* left for a later Pi: readers take no entry of a process that is gone */}
  }
 };
 pi.on('session_start',(_event,ctx)=>{prune();name(ctx);});
 pi.on('session_shutdown',()=>{clear();});
}
