import { lstatSync, realpathSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoFullName } from "./github.ts";
import type { DB } from "./util.ts";

const bundles: Record<string,string> = {
  "IF.Platform/canary-release":"platform-canary.tar.gz",
  "IF.Platform/adoption-check":"platform-canary.tar.gz",
  "IF.Login/accounts-canary":"accounts-linux-amd64-image.tar.gz",
};
// Additional mappings live beside the artifact root, outside any repository
// checkout. They can publish successful main pushes only, not PR/manual outputs.
function catalog(root:string) {
  const allowed=new Map(Object.entries(bundles));
  let raw:string;
  try {raw=readFileSync(join(dirname(root),"candidates.json"),"utf8");}
  catch(err) {if ((err as NodeJS.ErrnoException).code==="ENOENT") return allowed;throw err;}
  const policy=JSON.parse(raw);
  for(const [pipeline,name] of Object.entries(policy)){
    if(allowed.has(pipeline) || !/^[\w.-]+\/[\w.-]+$/.test(pipeline) ||
       typeof name!=="string" || !/^[\w][\w.-]{0,99}$/.test(name)) throw Error("Invalid candidate mapping: "+pipeline);
    allowed.set(pipeline,name);
  }
  return allowed;
}
type Row = {ref:string; trigger:string; id:string; run_id:string; job_id:string; name:string; path:string; size_bytes:number; repo:string; pipeline:string; sha:string};
type Scope = { artifact:string } | { run:string } | { repo:string; sha:string; project:string };

// This catalog is narrower than a CI project's artifact API. It never publishes
// fork/PR builds, scanner output, failed candidates or expired backing files.
export function candidates(db:DB, root:string|undefined, scope:Scope) {
  if (!root) return [];
  const allowed=catalog(root);
  const [condition, params] = "artifact" in scope ? ["a.id=?", [scope.artifact]] as const
    : "run" in scope ? ["r.id=?", [scope.run]] as const : ["r.commit_sha=? AND r.project_id=?", [scope.sha,scope.project]] as const;
  const rows = db.prepare(`SELECT r.trigger,r.ref,a.id,a.run_id,a.job_id,a.name,a.path,a.size_bytes,p.repo,p.name AS pipeline,r.commit_sha AS sha
    FROM ci_artifacts a JOIN ci_runs r ON r.id=a.run_id JOIN ci_pipelines p ON p.id=r.pipeline_id AND p.project_id=r.project_id
    JOIN projects proj ON proj.id=r.project_id
    WHERE proj.slug='iflink' AND EXISTS (SELECT 1 FROM github_installations i WHERE i.workspace_id=proj.workspace_id AND lower(i.account)='if-link-tech-team')
      AND a.kind='file' AND r.status='succeeded' AND r.trigger IN ('push','manual','after')
      AND p.name IN (SELECT value FROM json_each(?)) AND ${condition} ORDER BY r.finished_at DESC,a.id`)
    .all(JSON.stringify([...allowed.keys()]),...params) as unknown as Row[];
  return rows.flatMap(row=>{
    if(!Object.hasOwn(bundles,row.pipeline) && (row.trigger!=="push" || !["main","refs/heads/main"].includes(row.ref))) return [];
    const repo=repoFullName(row.repo), expected="IF-Link-Tech-Team/"+row.pipeline.split("/")[0];
    if (repo!==expected || ("repo" in scope && scope.repo!==repo) || row.name!==allowed.get(row.pipeline) ||
      !/^cia_[0-9a-f]{16}$/.test(row.id) || !/^run_[0-9a-f]{16}$/.test(row.run_id) || !/^job_[0-9a-f]{16}$/.test(row.job_id) ||
      !/^[0-9a-f]{40}$/.test(row.sha) || row.path!==join(root,row.run_id,row.job_id+"-"+row.name)) return [];
    try {
      const f=lstatSync(row.path);
      if (!f.isFile() || f.size<1 || f.size!==row.size_bytes || realpathSync(row.path)!==row.path) return [];
    } catch(err) {if ((err as NodeJS.ErrnoException).code==="ENOENT") return []; throw err;}
    return [{...row,url:"https://accounts.iflink.tech/ci-artifacts/"+row.id}];
  });
}
