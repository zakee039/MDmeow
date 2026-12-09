import {spawn} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const profile=mkdtempSync(join(tmpdir(),"mdmeow-toolbar-"));
const proc=spawn("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",["--headless=new","--disable-gpu","--no-first-run","--no-default-browser-check","--remote-debugging-port=19328","--user-data-dir="+profile,"--window-size=1400,900","http://127.0.0.1:1427/scripts/test-block-toolbar.html"],{stdio:"ignore",windowsHide:true});
const delay=ms=>new Promise(r=>setTimeout(r,ms));
try {
 let targets;for(let i=0;i<80;i++){try{targets=await (await fetch("http://127.0.0.1:19328/json")).json();if(targets.some(t=>t.type==="page"))break}catch{}await delay(250)}
 const tab=targets.find(t=>t.type==="page"&&t.url.includes("test-block-toolbar"))??targets.find(t=>t.type==="page");
 const ws=new WebSocket(tab.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener("open",r,{once:true});ws.addEventListener("error",j,{once:true})});
 let seq=0;const evalJS=expression=>new Promise((r,j)=>{const id=++seq;const cb=e=>{const x=JSON.parse(e.data);if(x.id!==id)return;ws.removeEventListener("message",cb);x.error?j(x.error):r(x.result?.result?.value)};ws.addEventListener("message",cb);ws.send(JSON.stringify({id,method:"Runtime.evaluate",params:{expression,returnByValue:true}}))});
 let result;for(let i=0;i<100;i++){result=await evalJS("document.querySelector('#result')?.textContent");if(result?.includes("ALL PASS")||result?.includes("FAIL"))break;await delay(300)}
 console.log(result??"No result");ws.close();if(!result?.includes("ALL PASS"))process.exitCode=1;
}finally{proc.kill();await delay(500);try{rmSync(profile,{recursive:true,force:true})}catch{}}
