/**
 * Commands in GitHub comments. GitHub's Re-run and Run workflow buttons
 * need webhooks this CI does not receive (it polls), so the watcher reads
 * each repository's new issue and PR comments instead:
 *
 *   /rerun                     (on a PR) every check of the PR, at its head
 *   /rerun check ios           (on a PR) only these checks
 *   /run <pipeline> [ref=<branch|tag|sha>] [NAME=value ...]
 *                              (anywhere) a manual run; NAME must be one of the
 *                              pipeline's `inputs`
 *
 * Who may: members of the organization that owns the repository (when the
 * App may read its members) and anyone with write access; /rerun also the
 * PR's own author (a first-time contributor's fork still needs ci-approved).
 * A pipeline that gets secrets or deploys (`secrets`, `environment`) runs by
 * /run only for the logins in its `run_by` (`@org`: every member of the
 * organization), only from its own branch or a commit on it. Each comment is acted on once. Replies confirm accepted commands; started runs also show who
 * asked in their check run; anything else is answered by a reply when the App
 * may comment, else by a neutral `rerun` / `run` check run saying why.
 */
import { gh, installationPermissions, installationToken, prMayRun, upsertCheckRun, type GithubCredentials, type OpenPullRequest } from "./github.ts";
import type { PipelineConfig } from "./ci.ts";
import { DESK_HELP, deskFacts, deskSummary, parseDesk } from "./desk.ts";
import { explainComment } from "./audit.ts";
import { setState } from "./health.ts";
import { nowIso, type DB } from "./util.ts";

export const COMMANDS_SCHEMA = `
CREATE TABLE IF NOT EXISTS lathe_reruns (
  comment_id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  author TEXT NOT NULL,
  outcome TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

/** The check names a comment asks for: null for all, undefined when it is no /rerun. */
export function parseRerun(body: string): string[] | null | undefined {
  const first = String(body ?? "").trim().split(/\r?\n/)[0].trim();
  const m = /^\/rerun(?:\s+(.*))?$/i.exec(first);
  if (!m) return undefined;
  const names = (m[1] ?? "").split(/[\s,]+/).filter(Boolean);
  return names.length === 0 || names.some((n) => n.toLowerCase() === "all") ? null : names;
}

export type RunCommand = { pipeline: string; ref?: string; inputs: Record<string, string> } | { error: string };

/** A /run comment's pipeline, ref and inputs; undefined when it is no /run. */
export function parseRun(body: string): RunCommand | undefined {
  const first = String(body ?? "").trim().split(/\r?\n/)[0].trim();
  const m = /^\/run(?:\s+(.*))?$/i.exec(first);
  if (!m) return undefined;
  const [pipeline, ...rest] = (m[1] ?? "").split(/\s+/).filter(Boolean);
  if (!pipeline) return { error: "用法：/run <流水线> [ref=<分支|标签|提交>] [输入名=值 ...]" };
  const inputs: Record<string, string> = {};
  let ref: string | undefined;
  for (const token of rest) {
    const eq = token.indexOf("=");
    if (eq <= 0) return { error: `看不懂 “${token}”：参数要写成 名=值` };
    const name = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (name === "ref") ref = value;
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && value.length <= 200) inputs[name] = value;
    else return { error: `输入名 ${name} 不合法` };
  }
  if (ref !== undefined && !/^[\w./-]{1,200}$/.test(ref)) return { error: `ref ${ref} 不合法` };
  return { pipeline, ref, inputs };
}

export interface CommandPipeline {
  id: string;
  /** `repo/check`. */
  name: string;
  /** Its name on GitHub (the status context). */
  status: string;
  config: PipelineConfig;
}

export interface CommandTarget {
  github: { app: GithubCredentials; installationId: string };
  /** `owner/name`. */
  repo: string;
  /** The repository's open PRs (for /rerun). */
  pulls: OpenPullRequest[];
  /** The repository's PR checks: their GitHub names (for /rerun). */
  checks: string[];
  /** Starts PR checks again (all when names is null); returns the names started. */
  rerun(pr: OpenPullRequest, names: string[] | null, requestedBy: string): string[];
  /** Every pipeline of the repository (for /run). */
  pipelines: CommandPipeline[];
  /** Starts a manual run; returns its id. */
  run(pipeline: CommandPipeline, input: { ref: string; commit: string; inputs: Record<string, string> }, requestedBy: string): string;
  fetchImpl?: typeof fetch;
  llmFetch?: typeof fetch;
  log?: (line: string) => void;
}

const WRITERS = new Set(["admin", "maintain", "write"]);
const MAINTAINER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const SHA = /^[0-9a-f]{7,40}$/;

/** A pipeline that gets secrets or deploys: /run needs its `run_by`. */
export function guardedPipeline(config: PipelineConfig): boolean {
  return Object.keys(config.secrets ?? {}).length > 0 || Boolean(config.environment) || Boolean(config.deploy);
}

/** Acts on the repository's new command comments; returns what was done, for logs and tests. */
export async function handleCommands(db: DB, target: CommandTarget): Promise<{ comment: string; outcome: string }[]> {
  const fetchImpl = target.fetchImpl ?? fetch;
  const cursorKey = `rerun_since:${target.repo}`;
  const cursor = (db.prepare("SELECT value FROM lathe_state WHERE key = ?").get(cursorKey) as { value: string } | undefined)?.value;
  const now = nowIso();
  // The first pass only marks where to start: old comments stay old.
  if (!cursor) {
    setState(db, cursorKey, now);
    return [];
  }
  // A comment can show up in the API a little after it was written: read
  // five minutes back and skip the ones already handled.
  const since = new Date(new Date(cursor).getTime() - 5 * 60_000).toISOString();
  const token = await installationToken(target.github.app, target.github.installationId, fetchImpl);
  const api = (path: string) => gh(`/repos/${target.repo}${path}`, token, fetchImpl);
  const comments: any[] = [];
  for (let page = 1; page <= 3; page += 1) {
    const batch = (await api(`/issues/comments?since=${encodeURIComponent(since)}&sort=created&direction=asc&per_page=100&page=${page}`)) as any[];
    comments.push(...batch);
    if (batch.length < 100) break;
  }

  const permissions = new Map<string, string>();
  async function canWrite(comment: any): Promise<boolean> {
    const login = String(comment.user?.login ?? "");
    if (!permissions.has(login)) {
      try {
        permissions.set(login, String((await api(`/collaborators/${encodeURIComponent(login)}/permission`)).permission ?? "none"));
      } catch {
        // Without the permission API, the comment's own association.
        permissions.set(login, MAINTAINER_ASSOCIATIONS.has(String(comment.author_association)) ? "write" : "none");
      }
    }
    return WRITERS.has(permissions.get(login)!);
  }

  // Organization membership, through the App's Members read permission:
  // GitHub hides private members (most of them) from everyone else, and the
  // comment's author_association shows them as CONTRIBUTOR.
  const owner = target.repo.split("/")[0];
  const members = new Map<string, boolean>();
  let canSeeMembers: boolean | null = null;
  async function isMember(comment: any): Promise<boolean> {
    const login = String(comment.user?.login ?? "");
    if (canSeeMembers === null) {
      canSeeMembers = await installationPermissions(target.github.app, target.github.installationId, fetchImpl).then((p) => Boolean(p.members), () => false);
    }
    if (!canSeeMembers) return false;
    if (!members.has(login)) {
      const res = await fetchImpl(`https://api.github.com/orgs/${encodeURIComponent(owner)}/members/${encodeURIComponent(login)}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "iflink" },
        redirect: "manual",
      }).catch(() => null);
      members.set(login, res?.status === 204);
    }
    return members.get(login)!;
  }
  const mayCommand = async (comment: any) => (await isMember(comment)) || (await canWrite(comment));

  const done: { comment: string; outcome: string }[] = [];
  for (const comment of comments) {
    const rerun = parseRerun(comment.body);
    const run = rerun === undefined ? parseRun(comment.body) : undefined;
    const desk = parseDesk(comment.body);
    if (rerun === undefined && run === undefined && !desk) continue;
    const id = String(comment.id);
    if (db.prepare("SELECT 1 FROM lathe_reruns WHERE comment_id = ?").get(id)) continue;
    if (comment.user?.type === "Bot") continue;
    const author = String(comment.user?.login ?? "");
    const number = Number(/\/issues\/(\d+)$/.exec(String(comment.issue_url ?? ""))?.[1]);
    const pr = target.pulls.find((p) => p.number === number);
    const command = desk ? "ci" : rerun !== undefined ? "rerun" : "run";

    let outcome: string;
    let started = false;
    let sha = pr?.head ?? "";
    if (desk) {
      if (desk.mode === "help") outcome = DESK_HELP;
      else if (desk.mode === "explain" && !(await mayCommand(comment))) outcome = "模型解读仅对组织成员和仓库维护者开放。可以用 `/ci status` 查看状态。";
      else {
        let prNumber = pr?.number;
        if (desk.sha) {
          sha = String((await api(`/commits/${desk.sha}`).catch(() => null))?.sha ?? "");
          prNumber = undefined;
        } else if (!pr) {
          const issue = await api(`/issues/${number}`);
          if (issue.pull_request) {
            sha = String((await api(`/pulls/${number}`)).head.sha);
            prNumber = number;
          } else {
            sha = String((await api(`/commits/${encodeURIComponent((await api("")).default_branch)}`)).sha);
          }
        }
        if (!/^[0-9a-f]{40}$/.test(sha)) outcome = "找不到这个提交。";
        else {
          const facts = deskFacts(db, target.pipelines.map(p => p.id), sha, prNumber);
          outcome = deskSummary(target.repo, sha, facts);
          if (pr && !desk.sha && !facts.length && !prMayRun(pr)) outcome += "\n此 fork 正在等待维护者添加 `ci-approved`。";
          if (desk.mode === "explain" && facts.length) outcome += "\n\n" + await explainComment(db, target.repo, id, facts, target.llmFetch);
        }
      }
    } else if (command === "rerun" && !pr) {
      outcome = "`/rerun` 需要一个打开的 PR；查看已合并提交请用 `/ci status <SHA>`。";
    } else if (pr && command === "rerun") {
      const names = rerun!;
      const unknown = (names ?? []).filter((n) => !target.checks.includes(n));
      if (!prMayRun(pr!)) {
        outcome = "这个 PR 来自首次贡献者的 fork，要先由维护者加上 ci-approved 标签";
      } else if (author !== pr!.author && !(await mayCommand(comment))) {
        outcome = `@${author} 不是组织成员，对仓库也没有写权限，也不是这个 PR 的作者，不能重跑`;
      } else if (unknown.length) {
        outcome = `没有这些检查：${unknown.join(", ")}（可选：${target.checks.join(", ")}）`;
      } else {
        const names2 = target.rerun(pr!, names, author);
        started = names2.length > 0;
        outcome = started ? `已重跑：${names2.join(", ")}` : "这些检查已经在排队或运行，没有再启动";
      }
    } else {
      const result = await runCommand(run!, author, comment);
      outcome = result.outcome;
      started = result.started;
      if (result.sha) sha = result.sha;
    }

    db.prepare("INSERT INTO lathe_reruns (comment_id, repo, pr, author, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, target.repo, number || 0, author, `/${command}: ${outcome}`, now);
    target.log?.(`[ci-watch] /${command} ${target.repo}#${number} by @${author}: ${outcome}`);
    done.push({ comment: id, outcome });
    await answer(command, author, comment, number, outcome, sha, started);
  }
  setState(db, cursorKey, now);
  return done;

  async function runCommand(cmd: RunCommand, author: string, comment: any): Promise<{ outcome: string; started: boolean; sha?: string }> {
    if ("error" in cmd) return { outcome: cmd.error, started: false };
    const short = (p: CommandPipeline) => p.name.slice(p.name.indexOf("/") + 1);
    const pipeline = target.pipelines.find((p) => p.name === cmd.pipeline || short(p) === cmd.pipeline || p.status === cmd.pipeline);
    if (!pipeline) return { outcome: `没有流水线 ${cmd.pipeline}（可选：${target.pipelines.map(short).join(", ")}）`, started: false };
    if (!(await mayCommand(comment))) return { outcome: `@${author} 不是组织成员，对仓库也没有写权限，不能手动运行`, started: false };
    const guarded = guardedPipeline(pipeline.config);
    const allowed = (pipeline.config.run_by ?? []).map((u) => u.toLowerCase());
    const byOrg = allowed.includes("@org");
    if ((guarded || allowed.length) && !allowed.includes(author.toLowerCase()) && !(byOrg && (await isMember(comment)))) {
      const who = allowed.map((u) => (u === "@org" ? `${owner} 的成员` : `@${u}`)).join("、");
      return {
        outcome: !allowed.length
          ? `${pipeline.name} 会用到凭据或部署，还没有配置 run_by，只能在控制台手动运行`
          : byOrg && canSeeMembers === false
            ? `${pipeline.name} 允许 ${who} 手动运行，但 App 还没有读组织成员的权限（Members 只读），现在认不出成员`
            : `${pipeline.name} 只允许 ${who} 手动运行`,
        started: false,
      };
    }
    const declared = new Set(pipeline.config.inputs ?? []);
    const undeclared = Object.keys(cmd.inputs).filter((n) => !declared.has(n));
    if (undeclared.length) return { outcome: `${pipeline.name} 没有这些输入：${undeclared.join(", ")}（可用：${[...declared].join(", ") || "无"}）`, started: false };

    // What to build: the pipeline's branch by default.
    const branch = pipeline.config.branch ?? "main";
    const wanted = cmd.ref ?? branch;
    let ref = "";
    let sha = "";
    try {
      if (SHA.test(wanted)) {
        sha = String((await api(`/commits/${wanted}`)).sha);
        const onBranch = await api(`/compare/${sha}...${encodeURIComponent(branch)}`).then((c: any) => ["ahead", "identical"].includes(c.status), () => false);
        if (!onBranch && guarded) return { outcome: `${sha.slice(0, 7)} 不在 ${branch} 上，${pipeline.name} 只部署 ${branch} 上的提交`, started: false, sha };
        ref = `refs/heads/${branch}`;
      } else {
        const asBranch = await api(`/branches/${encodeURIComponent(wanted)}`).catch(() => null);
        if (asBranch) {
          sha = String(asBranch.commit?.sha ?? "");
          ref = `refs/heads/${wanted}`;
        } else {
          sha = String((await api(`/commits/${encodeURIComponent(wanted)}`)).sha);
          ref = `refs/tags/${wanted}`;
        }
        if (guarded && ref !== `refs/heads/${branch}`) return { outcome: `${pipeline.name} 只从 ${branch} 运行（要部署某个提交，用 ref=<提交>）`, started: false, sha };
      }
    } catch {
      return { outcome: `找不到 ${wanted}`, started: false };
    }
    const runId = target.run(pipeline, { ref, commit: sha, inputs: cmd.inputs }, author);
    return { outcome: `已开始 ${pipeline.name} @ ${sha.slice(0, 7)}（运行 ${runId}）`, started: true, sha };
  }

  /** A reply when the App may comment; else a neutral check run on the commit concerned. */
  async function answer(command: string, author: string, comment: any, number: number, outcome: string, sha: string, started: boolean) {
    const checks = started && sha ? `\n[查看 ${sha.slice(0,7)} 的检查](https://github.com/${target.repo}/commit/${sha}/checks)` : "";
    const text = `@${author} 的 [/${command}](${String(comment.html_url ?? "")})：${outcome}${checks}`;
    const replied = await fetchImpl(`https://api.github.com/repos/${target.repo}/issues/${number}/comments`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "iflink", "content-type": "application/json" },
      body: JSON.stringify({ body: text }),
    }).then((r) => r.ok, () => false);
    if (replied || started) return; // A started run already has its own Check.
    if (!sha) {
      // Nothing resolved: the repository's default branch head.
      sha = await api("").then((repo: any) => api(`/commits/${encodeURIComponent(repo.default_branch)}`)).then((c: any) => String(c.sha), () => "");
    }
    if (!sha) return;
    await upsertCheckRun(target.github.app, target.github.installationId, target.repo, "", {
      name: command,
      head_sha: sha,
      status: "completed",
      conclusion: "neutral",
      output: { title: command === "ci" ? "CI 助手回执" : `/${command} 没有执行`, summary: text },
    }, fetchImpl).catch(() => {});
  }
}
