import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';

/**
 * When `pid` started, byte-equal to what herdr-triage compares `procStart` against: field 22 of `/proc/<pid>/stat`
 * where there is a `/proc`, else `LC_ALL=C TZ=UTC /bin/ps -o lstart= -p <pid>` trimmed.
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

/** Which word Pi takes as the `--api-key` value depends on how it reads the words before it, so a keyed line keeps none. */
export function commandLine(args:string[]):string[] {
 const keyed=args.some(word=>word==='--api-key'||word.startsWith('--api-key='));
 return keyed?['pi','--api-key','<redacted>']:['pi',...args];
}

function alive(pid:number):boolean {
 try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}
}

export interface Options { agentDir?:string; env?:NodeJS.ProcessEnv; args?:string[]; start?:(pid:number)=>string|undefined; temp?:()=>string }

/**
 * Pi renames its process, so neither its session nor its command line can be read from outside. In a Herdr app
 * terminal this writes both to `<agent dir>/herdr-sessions/<pid>.json` for herdr-triage while a session is open.
 */
export default function herdrSessions(pi:ExtensionAPI,options:Options={}):void {
 if(!(options.env??process.env).HC_TERMINAL_ID)return;
 const dir=join(options.agentDir??getAgentDir(),'herdr-sessions');
 const file=join(dir,`${process.pid}.json`);
 const argv=commandLine(options.args??process.argv.slice(2));
 let procStart:string|undefined,asked=false;
 const bestEffort=(act:()=>void)=>{try{act();}catch{/* ignored */}};
 const dirIsNoSymlink=()=>{try{return lstatSync(dir).isDirectory();}catch{return false;}};
 const name=(ctx:ExtensionContext)=>{
  if(!asked){procStart=(options.start??processStart)(process.pid);asked=true;}
  if(!procStart)return;
  // Pi never changes its working directory, so resolving its relative session file here is right.
  const sessionFile=ctx.sessionManager.getSessionFile();
  const entry=JSON.stringify({version:1,pid:process.pid,procStart,sessionId:ctx.sessionManager.getSessionId(),
   sessionFile:sessionFile?resolve(sessionFile):null,argv,cwd:ctx.sessionManager.getCwd()});
  const temp=`${file}.${(options.temp??randomUUID)()}.tmp`;
  bestEffort(()=>{
   mkdirSync(dir,{recursive:true,mode:0o700});
   if(!dirIsNoSymlink())return;
   chmodSync(dir,0o700);
   const fd=openSync(temp,'wx',0o600);
   try{
    // The umask cuts the mode given to open().
    try{fchmodSync(fd,0o600);writeFileSync(fd,entry);}finally{closeSync(fd);}
    renameSync(temp,file);
   }catch(error){rmSync(temp,{force:true});throw error;}
  });
 };
 const clear=()=>bestEffort(()=>{if(dirIsNoSymlink())rmSync(file,{force:true});});
 const prune=()=>bestEffort(()=>{
  if(!dirIsNoSymlink())return;
  for(const entry of readdirSync(dir)){
   const pid=/^(\d+)\.json$/.exec(entry)?.[1];
   if(pid&&Number(pid)!==process.pid&&!alive(Number(pid)))bestEffort(()=>rmSync(join(dir,entry),{force:true}));
  }
 });
 pi.on('session_start',(_event,ctx)=>{prune();name(ctx);});
 pi.on('session_shutdown',()=>{clear();});
}
