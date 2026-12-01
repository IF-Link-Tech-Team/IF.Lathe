// Forced-command protocol: exactly one opaque id on stdin. No runtime secrets,
// caller paths, shell commands or bearer tokens. stdout is header LF archive.
import {DatabaseSync} from "node:sqlite";
import {open} from "node:fs/promises";
import {pipeline} from "node:stream/promises";
import {candidates} from "../src/candidates.ts";
let input="";
for await (const chunk of process.stdin) {input+=chunk; if(input.length>22) process.exit(2);}
if(!/^cia_[a-f0-9]{16}\n$/.test(input)) process.exit(2);
const db=new DatabaseSync("/srv/iflink-ci/data/iflink.db",{readOnly:true});
const [a]=candidates(db,"/srv/iflink-ci/data/ci/artifacts",{artifact:input.trim()});
db.close();
if (!a) {process.stdout.write('{"status":404}\n');} else {
 const f=await open(a.path,"r"),stat=await f.stat();
 if(stat.size!==a.size_bytes) {await f.close();process.exit(1);}
 process.stdout.write(JSON.stringify({status:200,name:a.name+".tgz",size:stat.size})+"\n");
 await pipeline(f.createReadStream(),process.stdout);
}
