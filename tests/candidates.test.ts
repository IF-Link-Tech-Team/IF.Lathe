import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,mkdirSync,writeFileSync,unlinkSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {candidates} from "../src/candidates.ts";
test("publish only the successful project's immutable, extant candidate",t=>{
 const db=new DatabaseSync(":memory:");t.after(()=>db.close());
 const dir=mkdtempSync(join(tmpdir(),"candidates-")); t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const base=dir.startsWith("/var/")?"/private"+dir:dir;
 const root=join(base,"artifacts");mkdirSync(root);
 const run="run_"+"a".repeat(16), job="job_"+"b".repeat(16), id="cia_"+"c".repeat(16),name="platform-canary.tar.gz",sha="d".repeat(40);
 mkdirSync(join(root,run)); const path=join(root,run,job+"-"+name);writeFileSync(path,"hello");
 db.exec("CREATE TABLE ci_artifacts(id,run_id,job_id,name,path,size_bytes,kind);CREATE TABLE ci_runs(id,pipeline_id,project_id,status,trigger,commit_sha,finished_at,ref);CREATE TABLE ci_pipelines(id,project_id,name,repo);CREATE TABLE projects(id,slug,workspace_id);CREATE TABLE github_installations(workspace_id,account);INSERT INTO projects VALUES ('proj','iflink','w');INSERT INTO github_installations VALUES ('w','IF-Link-Tech-Team');INSERT INTO ci_pipelines VALUES ('p','proj','IF.Platform/canary-release','git@gh-IF.Platform:IF-Link-Tech-Team/IF.Platform.git')");
 db.prepare("INSERT INTO ci_runs VALUES (?,'p','proj','succeeded','manual',?,'1','main')").run(run,sha);
 db.prepare("INSERT INTO ci_artifacts VALUES (?,?,?,?,?,5,'file')").run(id,run,job,name,path);
 assert.equal(candidates(db,root,{artifact:id})[0].url,"https://accounts.iflink.tech/ci-artifacts/"+id);
 assert.equal(candidates(db,root,{repo:"IF-Link-Tech-Team/IF.Login",sha,project:"proj"}).length,0);
 for(const [key,value,original] of [["status","failed","succeeded"],["trigger","pull_request","manual"]]){
 db.prepare("UPDATE ci_runs SET "+key+"=?").run(value);assert.equal(candidates(db,root,{run}).length,0);db.prepare("UPDATE ci_runs SET "+key+"=?").run(original);}
 db.exec("UPDATE ci_artifacts SET name='sarif'");assert.equal(candidates(db,root,{run}).length,0);db.prepare("UPDATE ci_artifacts SET name=?").run(name);
 db.exec("UPDATE ci_pipelines SET name='demo/android',repo='git@gh-demo:IF-Link-Tech-Team/demo.git'");
 writeFileSync(join(base,"candidates.json"),JSON.stringify({"demo/android":name}));
 assert.equal(candidates(db,root,{artifact:id}).length,0);
 db.exec("UPDATE ci_runs SET trigger='push',ref='feature'");
 assert.equal(candidates(db,root,{artifact:id}).length,0);
 db.exec("UPDATE ci_runs SET ref='main'");
 assert.equal(candidates(db,root,{artifact:id}).length,1);
 db.exec("UPDATE ci_runs SET trigger='pull_request'");
 assert.equal(candidates(db,root,{artifact:id}).length,0);
 db.exec("UPDATE ci_runs SET trigger='push'");
 unlinkSync(path);assert.equal(candidates(db,root,{artifact:id}).length,0);
});
