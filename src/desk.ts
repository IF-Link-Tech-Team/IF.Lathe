import type { DB } from "./util.ts";

export const DESK_HELP = "在当前 PR 评论 `/ci status` 看检查，或 `/ci explain` 请 DeepSeek 解释。Issue 默认查仓库主分支；也可指定提交，例如 `/ci explain 1234abc`。这些命令不会重跑或部署。";

export function parseDesk(body: string): { mode: "help" | "status" | "explain"; sha?: string } | undefined {
  const line = String(body).trim().split(/\r?\n/, 1)[0];
  if (!/^\/ci(?:\s|$)/i.test(line)) return undefined;
  const match = /^\/ci(?:\s+(status|状态|explain|解释))?(?:\s+([a-f\d]{7,40}))?\s*$/i.exec(line);
  return match ? { mode: /^(explain|解释)$/i.test(match[1] ?? "") ? "explain" : "status", sha: match[2] } : { mode: "help" };
}

export interface DeskFact { projectId: string; name: string; status: string; failedStep: string; check: string }

// Only configured pipelines from this repository, and only the requested commit.
// A PR displays its own runs; manual replays of the same SHA don't replace them.
export function deskFacts(db: DB, pipelineIds: string[], sha: string, pr?: number): DeskFact[] {
  return db.prepare(`WITH latest AS (
    SELECT r.*, p.name, row_number() OVER (PARTITION BY p.id ORDER BY r.created_at DESC,r.rowid DESC) AS n
    FROM ci_runs r JOIN ci_pipelines p ON p.id=r.pipeline_id
    WHERE r.commit_sha=? AND p.id IN (SELECT value FROM json_each(?))
    AND (? IS NULL OR (r.trigger='pull_request' AND r.ref LIKE ?))
  ) SELECT project_id AS projectId,name,status,check_run_id AS "check", coalesce((
    SELECT json_extract(s.value,'$.name') FROM ci_jobs j, json_each(j.steps_json) s
    WHERE j.run_id=latest.id AND json_extract(s.value,'$.status')='failed' LIMIT 1
  ),'') AS failedStep FROM latest WHERE n=1 ORDER BY name`).all(sha, JSON.stringify(pipelineIds), pr ?? null, `refs/pull/${pr}/%`) as unknown as DeskFact[];
}

const STATE: Record<string, string> = {queued:"排队中", running:"运行中", succeeded:"通过", failed:"失败", cancelled:"已取消", skipped:"已跳过"};
export function deskSummary(repo: string, sha: string, facts: DeskFact[]): string {
  return [`提交 [\`${sha.slice(0,7)}\`](https://github.com/${repo}/commit/${sha})`,
    ...facts.map(f => {
      const name = f.name.slice(f.name.indexOf("/") + 1);
      const label = /^\d+$/.test(f.check) ? `[${name}](https://github.com/${repo}/runs/${f.check})` : name;
      return `- ${label}：${STATE[f.status] ?? f.status}${f.failedStep ? `（${f.failedStep}）` : ""}`;
    }), ...(facts.length ? [] : ["还没有这次提交的 OVH 运行记录。"])].join("\n");
}
