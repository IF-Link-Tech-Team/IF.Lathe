import { candidates } from "./candidates.ts";
import { deskFacts, deskSummary } from "./desk.ts";
import { installationPermissions, installationToken, prMayRun, type GithubCredentials, type OpenPullRequest } from "./github.ts";
import { setState } from "./health.ts";
import type { DB } from "./util.ts";

type Installation = {app: GithubCredentials; installationId: string};
type Receipt = { id: number; body: string; attempted?: boolean };

// One conversation note per active PR, edited only when the visible status changes.
export async function syncPrNote(db: DB, github: Installation, repo: string, pr: OpenPullRequest, pipelines: string[], newActivity: boolean, fetchImpl: typeof fetch = fetch) {
  const key = `pr-note:${repo}#${pr.number}`;
  const raw = db.prepare("SELECT value FROM lathe_state WHERE key=?").get(key)?.value;
  const root=process.env.IFLINK_CI_CANDIDATE_ROOT;
  const project=root && !pr.fork && pipelines.length ? db.prepare("SELECT project_id FROM ci_pipelines WHERE id=?").get(pipelines[0])?.project_id : null;
  const packages=typeof project==="string" ? candidates(db,root,{repo,sha:pr.head,project}) : [];
  if (!raw && !newActivity && !packages.length) return;
  const previous: Receipt | undefined = raw ? JSON.parse(String(raw)) : undefined;
  const marker = "<!-- iflink-lathe-pr-status -->";
  const facts=deskFacts(db,pipelines,pr.head,pr.number);
  const body = [marker,"**IF.Link CI**",deskSummary(repo,pr.head,facts),
    ...packages.map(a=>`候选包：[${a.name}](${a.url}) · IF.Link SSO 管理员验收`),
    ...(!prMayRun(pr) ? ["等待维护者添加 `ci-approved`；不会执行这个 fork 的代码。"] : []),
    "评论 `/ci explain` 可解读本次检查。"].join("\n\n");
  if (previous?.body === body && previous.id) return;
  const permission = await installationPermissions(github.app, github.installationId, fetchImpl);
  if (permission.pull_requests !== "write") {
    // Retain the request without repeatedly attempting a forbidden POST.
    if (!previous) setState(db,key,JSON.stringify({id:0,body:""}));
    return;
  }
  const token = await installationToken(github.app,github.installationId,fetchImpl);
  const headers = {authorization:`Bearer ${token}`,accept:"application/vnd.github+json","content-type":"application/json","user-agent":"iflink"};
  const base = `https://api.github.com/repos/${repo}/issues`;
  let id = previous?.id ?? 0;
  // If the previous POST lost its response, recover the App's own comment.
  if (previous?.attempted && !id) {
    for (let page=1;;page++) {
      const res = await fetchImpl(`${base}/${pr.number}/comments?per_page=100&page=${page}`,{headers});
      if (!res.ok) throw Error(`read PR comments: HTTP ${res.status}`);
      const rows=await res.json() as {id:number;body:string;performed_via_github_app?:{id:number}}[];
      id=rows.find(r=>String(r.performed_via_github_app?.id)===String(github.app.app_id) && r.body.startsWith(marker))?.id ?? 0;
      if(id || rows.length<100) break;
    }
  }
  if (!id) setState(db,key,JSON.stringify({id:0,body:"",attempted:true}));
  const res = await fetchImpl(id ? `${base}/comments/${id}` : `${base}/${pr.number}/comments`,{method:id?"PATCH":"POST",headers,body:JSON.stringify({body})});
  if (id && res.status===404) setState(db,key,JSON.stringify({id:0,body:""}));
  if (!res.ok) throw Error(`write PR comment: HTTP ${res.status}`);
  const result=await res.json() as {id:number};
  if (!Number.isSafeInteger(result.id) || result.id<=0) throw Error("GitHub did not return a comment ID");
  setState(db,key,JSON.stringify({id:result.id,body}));
}
