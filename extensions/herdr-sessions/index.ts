import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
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

/** Pi's command line as it was typed, without the key: the reader decides which options a resume keeps. */
export function commandLine(args:string[]):string[] {
 const words=['pi'];
 for(let i=0;i<args.length;i++){
  const word=args[i];
  if(word==='--api-key'&&i+1<args.length){words.push(word,'<redacted>');i++;}
  else words.push(word.startsWith('--api-key=')?'--api-key=<redacted>':word);
 }
 return words;
}

function alive(pid:number):boolean {
 try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}
}

export interface Options { agentDir?:string; env?:NodeJS.ProcessEnv; args?:string[]; start?:(pid:number)=>string|undefined }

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
 let procStart:string|undefined,asked=false,written:string|undefined;
 const name=(ctx:ExtensionContext)=>{
  if(!asked){procStart=(options.start??processStart)(process.pid);asked=true;}
  // An entry without its process's start is one no reader takes.
  if(!procStart)return;
  const sessionFile=ctx.sessionManager.getSessionFile();
  const entry=JSON.stringify({version:1,pid:process.pid,procStart,sessionId:ctx.sessionManager.getSessionId(),
   sessionFile:sessionFile&&isAbsolute(sessionFile)?sessionFile:null,argv,cwd:ctx.sessionManager.getCwd()});
  if(entry===written)return;
  try{
   mkdirSync(dir,{recursive:true,mode:0o700});chmodSync(dir,0o700);
   writeFileSync(`${file}.tmp`,entry,{mode:0o600});renameSync(`${file}.tmp`,file);
   written=entry;
  }catch{/* unwritten, the list asks before it closes this Pi */}
 };
 const clear=()=>{written=undefined;try{rmSync(file,{force:true});}catch{/* a stale entry names a process that is gone */}};
 const prune=()=>{
  try{
   for(const entry of readdirSync(dir)){
    const pid=/^(\d+)\.json$/.exec(entry)?.[1];
    if(pid&&Number(pid)!==process.pid&&!alive(Number(pid)))rmSync(join(dir,entry),{force:true});
   }
  }catch{/* nothing kept yet */}
 };
 pi.on('session_start',(_event,ctx)=>{prune();name(ctx);});
 pi.on('agent_start',(_event,ctx)=>{name(ctx);});
 pi.on('agent_settled',(_event,ctx)=>{name(ctx);});
 pi.on('session_shutdown',()=>{clear();});
}
