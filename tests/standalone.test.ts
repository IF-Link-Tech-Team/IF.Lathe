import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { docAudits, pipelinesFromDoc } from "../src/apply.ts";
// @ts-expect-error plain JavaScript module without types
import { gitCredentialEnv } from "../runner/vm.mjs";
import { claimJob, registerRunner, runDetail, startRun, upsertPipeline } from "../src/ci.ts";
import { parseSchedule } from "../src/cron.ts";
import { hooks } from "../src/hooks.ts";
import { claimAndReport } from "../src/protocol.ts";
import { ciHealth, setState } from "../src/health.ts";
import { handleCommands, parseRerun, parseRun } from "../src/commands.ts";
import { createLatheServer } from "../src/server.ts";
import { ensureProject, listSecrets, openLathe, resolveSecret, seal, setGithubApp, setSecret, unseal } from "../src/standalone.ts";

/**
 * Lathe on its own: its database, vault and GitHub App storage, the runner
 * protocol server, the real runner (ci runner.mjs) running a pipeline from a
 * local git repository with a vault secret, and the command line.
 */

const root = mkdtempSync(join(tmpdir(), "lathe-standalone-"));
const dbPath = join(root, "data", "lathe.db");
const lathe = join(import.meta.dirname, "..");
let db: DatabaseSync;
let server: Server;
let base = "";
let runnerProc: ChildProcess | null = null;
let origin = "";
const SECRET = "s3cr3t-standalone-value";

before(async () => {
  process.env.LATHE_SECRET_KEY = "test-secret-key-for-lathe";
  origin = join(root, "repo");
  mkdirSync(origin);
  writeFileSync(join(origin, "hello.txt"), "hello from the repo\n");
  const git = (...a: string[]) =>
    execFileSync("git", a, { cwd: origin, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "one");
  db = openLathe(dbPath);
  server = createLatheServer(db, { dataDir: join(root, "artifacts"), adminToken: "admin-token" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  runnerProc?.kill();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test("vault: sealed at rest in the kernel's iv:data:tag format, read back by key", () => {
  const project = ensureProject(db);
  const sealed = seal("x");
  assert.match(sealed, /^[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{32}$/);
  assert.equal(unseal(sealed), "x");
  setSecret(db, project.id, "APP__TOKEN", SECRET);
  assert.equal(resolveSecret(db, project.id, "APP__TOKEN"), SECRET);
  assert.deepEqual(listSecrets(db, project.id).map((s) => s.key), ["APP__TOKEN"]);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM lathe_secrets").all()).includes(SECRET));
  assert.throws(() => setSecret(db, project.id, "lower", "v"), /大写字母/);
});

test("GitHub App: stored sealed, handed to the engine through the githubApp hook", () => {
  const project = ensureProject(db);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  setGithubApp(db, project.workspace_id, { appId: "42", installationId: "7", privateKey: pem });
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM lathe_github").all()).includes("PRIVATE KEY"));
  assert.deepEqual(hooks.githubApp(db, project.workspace_id), { app: { app_id: "42", private_key: pem }, installationId: "7" });
  assert.throws(() => setGithubApp(db, project.workspace_id, { appId: "x", installationId: "7", privateKey: pem }), /App ID/);
});

test("pipeline files: clone URL, dormant files run only by hand, review follows PR checks", () => {
  const doc = { repo: "owner/name", branch: "main", dormant: true, pipelines: [{ name: "name/deploy", on: ["push"], after: ["name/check"], steps: [{ run: "x" }] }] };
  const [entry] = pipelinesFromDoc(doc);
  assert.equal(entry.repo, "https://github.com/owner/name.git");
  assert.deepEqual(entry.config.on, []);
  assert.equal(entry.config.after, undefined);
  assert.equal(docAudits({ repo: "o/r", pipelines: [{ on: ["push", "pull_request"] }] }), true);
  assert.equal(docAudits({ repo: "o/r", audit: false, pipelines: [{ on: ["pull_request"] }] }), false);
  assert.deepEqual(parseSchedule("17 3 * * 1"), { kind: "cron", fields: [17, 3, -1, -1, 1] });
});

test("a failed job insert never leaves a queued run behind", () => {
  const project = ensureProject(db);
  db.exec("BEGIN");
  try {
    const pipeline = upsertPipeline(db, project.id, {
      name: "repo/atomic",
      repo: origin,
      config: { steps: [{ name: "check", run: "true" }] },
    });
    db.exec("CREATE TEMP TRIGGER reject_job BEFORE INSERT ON ci_jobs BEGIN SELECT RAISE(ABORT, 'cannot enqueue'); END");
    assert.throws(() => startRun(db, pipeline.id), /cannot enqueue/);
    assert.equal(db.prepare("SELECT id FROM ci_runs WHERE pipeline_id=?").get(pipeline.id), undefined);
    db.exec("DROP TRIGGER reject_job");
    const run = startRun(db, pipeline.id);
    assert.equal(runDetail(db, project.id, run.run_id).job.id, run.job_id);
  } finally {
    db.exec("ROLLBACK");
  }
});

test("a runner runs a pipeline end to end with a vault secret, redacted in its log", async () => {
  const project = ensureProject(db);
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: origin, encoding: "utf8" }).trim();
  const pipeline = upsertPipeline(db, project.id, {
    name: "repo/check",
    repo: origin,
    config: { branch: "main", secrets: { TOKEN: "APP__TOKEN" }, steps: [{ name: "read", run: 'cat hello.txt && echo "token=$TOKEN"' }] },
  });
  const runner = registerRunner(db, { name: "local", labels: [] });
  runnerProc = spawn(process.execPath, [join(lathe, "runner", "runner.mjs")], {
    env: { PATH: process.env.PATH, HOME: root, IFLINK_CI_URL: base, IFLINK_CI_TOKEN: runner.token, IFLINK_CI_WORK: join(root, "work"), IFLINK_CI_POLL_MS: "200" },
    stdio: "ignore",
  });
  const run = startRun(db, pipeline.id, { trigger: "manual", ref: "main", commit: head });
  let detail: any;
  for (let i = 0; i < 150; i++) {
    detail = runDetail(db, project.id, run.run_id);
    if (detail.status === "succeeded" || detail.status === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(detail.status, "succeeded", JSON.stringify(detail.job));
  assert.match(detail.job.log, /hello from the repo/);
  assert.match(detail.job.log, /token=\*\*\*/);
  assert.ok(!detail.job.log.includes(SECRET));

  const anonymous = await fetch(`${base}/api/v1/runs`);
  assert.equal(anonymous.status, 401);
  const listed = (await fetch(`${base}/api/v1/runs`, { headers: { authorization: "Bearer admin-token" } }).then((r) => r.json())) as any;
  assert.equal(listed.runs[0].id, run.run_id);
  const fake = await fetch(`${base}/api/v1/ci/claim`, { method: "POST", headers: { authorization: "Bearer nope" } });
  assert.equal(fake.status, 401);
});

test("command line: runner tokens, secrets from stdin, runs and logs", () => {
  const cli = (args: string[], input?: string) =>
    spawnSync(process.execPath, [join(lathe, "bin", "lathe.mjs"), ...args], { encoding: "utf8", input, env: { ...process.env, LATHE_DB: dbPath } });
  const added = cli(["runner", "add", "cli-runner", "--labels", "linux,vm"]);
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /^IFLINK_CI_TOKEN=cir_/);
  const token = added.stdout.trim().split("=")[1];
  const relabeled = spawnSync(process.execPath, [join(lathe, "bin", "lathe.mjs"), "runner", "labels"], {
    encoding: "utf8", env: { ...process.env, LATHE_DB: dbPath, IFLINK_CI_TOKEN: token, IFLINK_CI_LABELS: "linux,vm,vm-windows" },
  });
  assert.equal(relabeled.status, 0, relabeled.stderr);
  assert.equal((db.prepare("SELECT labels FROM ci_runners WHERE name = 'cli-runner'").get() as any).labels, "linux,vm,vm-windows");
  const stored = cli(["secret", "set", "APP__OTHER"], "value-from-stdin\n");
  assert.equal(stored.status, 0, stored.stderr);
  assert.match(cli(["secret", "list"]).stdout, /APP__OTHER/);
  const runs = cli(["runs"]);
  assert.match(runs.stdout, /succeeded\trepo\/check\tmanual/);
  const id = runs.stdout.split("\t")[0];
  assert.match(cli(["logs", id]).stdout, /hello from the repo/);
});

test("a vm-only runner gets VM jobs and never a job for its host", async () => {
  // The end-to-end runner (no labels) would take the host job itself.
  if (runnerProc) {
    const proc = runnerProc;
    runnerProc = null;
    await new Promise((resolve) => {
      proc.once("exit", resolve);
      proc.kill();
    });
  }
  const project = ensureProject(db);
  const host = upsertPipeline(db, project.id, { name: "repo/host", repo: origin, config: { steps: [{ run: "true" }] } });
  const mac = upsertPipeline(db, project.id, { name: "repo/mac", repo: origin, config: { vm: { os: "macos" }, steps: [{ run: "true" }] } });
  const hostRun = startRun(db, host.id, { trigger: "manual" });
  const macRun = startRun(db, mac.id, { trigger: "manual" });
  const runner = { id: registerRunner(db, { name: "mac", labels: ["vm-macos", "vm-only"] }).id, labels: "vm-macos,vm-only" };
  const claimed = claimJob(db, runner);
  assert.equal(claimed?.job.run_id, macRun.run_id);
  assert.equal(claimJob(db, runner), null);
  assert.equal(runDetail(db, project.id, hostRun.run_id).status, "queued");
  db.prepare("UPDATE ci_jobs SET status = 'cancelled' WHERE run_id = ?").run(hostRun.run_id);
});

test("checkout.repos: a trusted run gets a token that reads only those repositories; a PR run gets none", async () => {
  const project = ensureProject(db);
  const pipeline = upsertPipeline(db, project.id, {
    name: "repo/deps",
    repo: origin,
    config: { branch: "main", checkout: { repos: ["acme/dep-one", "acme/dep-two", "not a repo"] }, steps: [{ run: "true" }] },
  });
  const requests: any[] = [];
  const fakeGithub = (async (url: string, init: any = {}) => {
    requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
    return Response.json({ token: "ghs_scoped_token", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
  }) as typeof fetch;
  const runner = { id: registerRunner(db, { name: "deps", labels: [] }).id, labels: "" };

  startRun(db, pipeline.id, { trigger: "manual", ref: "main" });
  const trusted: any = await claimAndReport(db, runner, fakeGithub);
  assert.equal(trusted.job.git_token, "ghs_scoped_token");
  assert.deepEqual(trusted.job.git_repos, ["acme/dep-one", "acme/dep-two"]);
  const tokenRequest = requests.find((r) => r.url.endsWith("/installations/7/access_tokens"));
  assert.deepEqual(tokenRequest.body, { repositories: ["dep-one", "dep-two"], permissions: { contents: "read" } });

  startRun(db, pipeline.id, { trigger: "pull_request", ref: "refs/pull/3/merge" });
  const untrusted: any = await claimAndReport(db, runner, fakeGithub);
  assert.equal(untrusted.job.git_token, undefined);
  assert.match(untrusted.job.git_token_error, /不可信/);
  db.prepare("UPDATE ci_jobs SET status = 'cancelled' WHERE status = 'running'").run();

  const env = gitCredentialEnv("ghs_scoped_token", ["acme/dep-one"]);
  assert.equal(env.GIT_CONFIG_COUNT, "4");
  const rules = Array.from({ length: 4 }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
  assert.ok(rules.every(([key]) => key === "url.https://x-access-token:ghs_scoped_token@github.com/acme/dep-one.insteadOf"));
  assert.deepEqual(rules.map(([, v]) => v), ["https://github.com/acme/dep-one", "git@github.com:acme/dep-one", "ssh://git@github.com/acme/dep-one", "git@gh-dep-one:acme/dep-one"]);
  assert.deepEqual(gitCredentialEnv("", ["acme/dep-one"]), {});
});

test("health: a stale watcher, a silent runner and an old queued job fail; a sleeping workstation only warns", () => {
  const project = ensureProject(db);
  const now = new Date("2030-01-01T12:00:00Z");
  db.prepare("UPDATE ci_runners SET status = 'revoked'").run();
  db.prepare("UPDATE ci_jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')").run();
  registerRunner(db, { name: "build", labels: ["vm"] });
  registerRunner(db, { name: "laptop", labels: ["vm-macos"] });
  db.prepare("UPDATE ci_runners SET last_seen_at = ? WHERE name = 'build'").run("2030-01-01T11:59:40Z");
  db.prepare("UPDATE ci_runners SET last_seen_at = ? WHERE name = 'laptop'").run("2030-01-01T09:00:00Z");
  setState(db, "watch_last_pass", "3 pipeline(s), 0 run(s) started, 0 warning(s)");
  db.prepare("UPDATE lathe_state SET updated_at = ? WHERE key = 'watch_last_pass'").run("2030-01-01T11:58:00Z");
  const quiet = upsertPipeline(db, project.id, { name: "repo/health", repo: origin, config: { steps: [{ run: "true" }] } });

  const healthy = ciHealth(db, { dataDir: root, optionalRunners: ["laptop"], minFreeBytes: 1, now });
  const by = (r: any, name: string) => r.checks.find((c: any) => c.name === name);
  assert.equal(by(healthy, "ci.watcher").ok, true);
  assert.equal(by(healthy, "ci.runner.build").ok, true);
  assert.deepEqual([by(healthy, "ci.runner.laptop").ok, by(healthy, "ci.runner.laptop").severity], [true, "warning"]);
  assert.match(by(healthy, "ci.runner.laptop").detail, /offline, optional/);
  assert.equal(by(healthy, "ci.queue").ok, true);
  assert.equal(by(healthy, "ci.disk").ok, true);

  db.prepare("UPDATE lathe_state SET updated_at = ? WHERE key = 'watch_last_pass'").run("2030-01-01T11:30:00Z");
  setState(db, "watch_warning_streak", "3");
  startRun(db, quiet.id, { trigger: "manual" });
  db.prepare("UPDATE ci_jobs SET created_at = ? WHERE status = 'queued'").run("2030-01-01T10:00:00Z");
  const broken = ciHealth(db, { dataDir: root, minFreeBytes: Number.MAX_SAFE_INTEGER, offsiteMarker: join(root, "missing"), now });
  assert.equal(broken.ok, false);
  assert.deepEqual(
    broken.checks.filter((c: any) => !c.ok).map((c: any) => `${c.name}:${c.severity}`).sort(),
    ["ci.disk:critical", "ci.offsite_backup:critical", "ci.queue:warning", "ci.runner.laptop:critical", "ci.watcher.warnings:warning", "ci.watcher:critical"],
  );
  db.prepare("UPDATE ci_jobs SET status = 'cancelled' WHERE status = 'queued'").run();
});

test("comment commands: /rerun and /run follow write access, run_by and the pipeline's branch; each comment once", async () => {
  assert.equal(parseRerun("/rerun"), null);
  assert.deepEqual(parseRerun("  /rerun check, ios\nthanks"), ["check", "ios"]);
  assert.equal(parseRerun("/RERUN all"), null);
  assert.equal(parseRerun("please /rerun"), undefined);
  assert.equal(parseRerun("/rerunning"), undefined);
  assert.deepEqual(parseRun("/run deploy ref=main RELEASE_SHA=abc"), { pipeline: "deploy", ref: "main", inputs: { RELEASE_SHA: "abc" } });
  assert.deepEqual(parseRun("/run app/check"), { pipeline: "app/check", ref: undefined, inputs: {} });
  assert.match((parseRun("/run") as any).error, /用法/);
  assert.match((parseRun("/run deploy oops") as any).error, /名=值/);
  assert.equal(parseRun("/running"), undefined);

  const project = ensureProject(db);
  const app = hooks.githubApp(db, project.workspace_id)!;
  const MAIN = "a".repeat(40);
  const FEATURE = "c".repeat(40);
  const OLD = "d".repeat(40);
  const STRAY = "e".repeat(40);
  const pulls = [
    { number: 5, head: "f".repeat(40), fork: false, association: "CONTRIBUTOR", labels: [], author: "alice" },
    { number: 6, head: "b".repeat(40), fork: true, association: "FIRST_TIME_CONTRIBUTOR", labels: [], author: "newbie" },
  ];
  const permission: Record<string, string> = { owner: "admin", alice: "read", mallory: "read", dev: "write", deployer: "write" };
  let comments: any[] = [];
  const checkRuns: any[] = [];
  const fakeGithub = (async (url: string, init: any = {}) => {
    const path = url.replace("https://api.github.com/repos/acme/app", "");
    if (url.endsWith("/access_tokens")) return Response.json({ token: "ghs_cmd", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    if (path.startsWith("/issues/comments")) return Response.json(comments);
    if (/^\/issues\/\d+\/comments$/.test(path)) return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    const who = /^\/collaborators\/([^/]+)\/permission$/.exec(path);
    if (who) return Response.json({ permission: permission[who[1]] ?? "none" });
    if (path === "/branches/main") return Response.json({ commit: { sha: MAIN } });
    if (path === "/branches/feature") return Response.json({ commit: { sha: FEATURE } });
    if (path.startsWith("/branches/")) return Response.json({ message: "Branch not found" }, { status: 404 });
    if (path === `/commits/${OLD}` || path === `/commits/${STRAY}`) return Response.json({ sha: path.slice(9) });
    if (path === `/compare/${OLD}...main`) return Response.json({ status: "ahead" });
    if (path === `/compare/${STRAY}...main`) return Response.json({ status: "diverged" });
    if (path === "") return Response.json({ default_branch: "main" });
    if (path === "/commits/main") return Response.json({ sha: MAIN });
    if (path.startsWith("/commits/")) return Response.json({ message: "No commit found" }, { status: 422 });
    if (path === "/check-runs") {
      checkRuns.push(JSON.parse(init.body));
      return Response.json({ id: 1 }, { status: 201 });
    }
    return Response.json({ message: "unexpected " + url }, { status: 404 });
  }) as typeof fetch;
  const reruns: any[] = [];
  const runs: any[] = [];
  const target = {
    github: app,
    repo: "acme/app",
    pulls,
    checks: ["check", "ios"],
    rerun: (pr: any, names: string[] | null, by: string) => {
      reruns.push({ pr: pr.number, names, by });
      return names ?? ["check", "ios"];
    },
    pipelines: [
      { id: "p1", name: "app/check", status: "check", config: { steps: [], branch: "main" } },
      { id: "p2", name: "app/deploy", status: "deploy", config: { steps: [], branch: "main", secrets: { KEY: "APP__KEY" }, inputs: ["RELEASE_SHA"], run_by: ["deployer"] } },
      { id: "p3", name: "app/release", status: "release", config: { steps: [], branch: "main", environment: { name: "production" } } },
    ] as any[],
    run: (pipeline: any, input: any, by: string) => {
      runs.push({ pipeline: pipeline.name, ...input, by });
      return `run_${runs.length}`;
    },
    fetchImpl: fakeGithub,
  };
  let next = 1;
  const comment = (login: string, issue: number, body: string, extra: any = {}) => ({
    id: next++, body, author_association: "NONE", user: { login, type: "User" }, issue_url: `https://api.github.com/repos/acme/app/issues/${issue}`,
    html_url: `https://github.com/acme/app/issues/${issue}#c`, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...extra,
  });

  // The first pass only sets the starting point.
  comments = [comment("owner", 5, "/rerun")];
  assert.deepEqual(await handleCommands(db, target), []);

  comments = [
    comment("owner", 5, "/rerun"),
    comment("alice", 5, "/rerun ios"),
    comment("mallory", 5, "/rerun"),
    comment("owner", 5, "/rerun nope"),
    comment("owner", 99, "/rerun"),
    comment("dependabot[bot]", 5, "/rerun", { user: { login: "dependabot[bot]", type: "Bot" } }),
    comment("owner", 6, "/rerun"),
    comment("owner", 5, "LGTM"),
    comment("dev", 12, "/run check ref=feature"),
    comment("mallory", 12, "/run check"),
    comment("dev", 12, "/run app/deploy"),
    comment("deployer", 12, "/run deploy RELEASE_SHA=abc1234"),
    comment("deployer", 12, "/run deploy NOPE=1"),
    comment("deployer", 12, "/run deploy ref=feature"),
    comment("deployer", 12, `/run deploy ref=${OLD}`),
    comment("deployer", 12, `/run deploy ref=${STRAY}`),
    comment("owner", 12, "/run release"),
    comment("dev", 12, "/run check ref=no-such-thing"),
    comment("dev", 12, "/run nothing"),
  ];
  const outcomes = await handleCommands(db, target);
  assert.match(outcomes.find(o => o.comment === String(comments[4].id))!.outcome, /打开的 PR/);
  const prior = outcomes.filter(o => o.comment !== String(comments[4].id));
  const said = (i: number) => prior[i].outcome;
  assert.deepEqual(reruns, [{ pr: 5, names: null, by: "owner" }, { pr: 5, names: ["ios"], by: "alice" }]);
  assert.match(said(2), /mallory 不是组织成员，对仓库也没有写权限/);
  assert.match(said(3), /没有这些检查：nope/);
  assert.match(said(4), /ci-approved/);
  assert.deepEqual(runs, [
    { pipeline: "app/check", ref: "refs/heads/feature", commit: FEATURE, inputs: {}, by: "dev" },
    { pipeline: "app/deploy", ref: "refs/heads/main", commit: MAIN, inputs: { RELEASE_SHA: "abc1234" }, by: "deployer" },
    { pipeline: "app/deploy", ref: "refs/heads/main", commit: OLD, inputs: {}, by: "deployer" },
  ]);
  assert.match(said(5), /已开始 app\/check @ ccccccc/);
  assert.match(said(6), /mallory 不是组织成员，对仓库也没有写权限，不能手动运行/);
  assert.match(said(7), /只允许 @deployer 手动运行/);
  assert.match(said(9), /没有这些输入：NOPE（可用：RELEASE_SHA）/);
  assert.match(said(10), /只从 main 运行/);
  assert.match(said(12), /不在 main 上/);
  assert.match(said(13), /还没有配置 run_by/);
  assert.match(said(14), /找不到 no-such-thing/);
  assert.match(said(15), /没有流水线 nothing（可选：check, deploy, release）/);
  // Replies are refused (no comment permission): neutral check runs instead,
  // on the PR head for /rerun and on the default branch head when no commit resolved.
  assert.equal(checkRuns.filter((c) => c.name === "rerun").length, 4);
  assert.ok(checkRuns.filter((c) => c.name === "run").every((c) => c.conclusion === "neutral" && c.head_sha));
  assert.equal(checkRuns.find((c) => /找不到 no-such-thing/.test(c.output.summary)).head_sha, MAIN);

  // The same comments again: nothing is done twice.
  assert.deepEqual(await handleCommands(db, target), []);
  assert.equal(runs.length + reruns.length, 5);
});

test("run_by @org: any organization member, once the App may read members; until then a clear refusal", async () => {
  const project = ensureProject(db);
  const app = hooks.githubApp(db, project.workspace_id)!;
  const MAIN = "9".repeat(40);
  const fake = (membersPermission: boolean) => {
    const checkRuns: any[] = [];
    let comments: any[] = [];
    const fetchImpl = (async (url: string, init: any = {}) => {
      if (url.endsWith("/access_tokens")) return Response.json({ token: "ghs_org", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
      if (/\/app\/installations\/\d+$/.test(url)) return Response.json({ permissions: membersPermission ? { members: "read", checks: "write" } : { checks: "write" } });
      const member = /\/orgs\/acme\/members\/([^/]+)$/.exec(url);
      if (member) return new Response(null, { status: membersPermission && member[1] === "teammate" ? 204 : 404 });
      const path = url.replace("https://api.github.com/repos/acme/svc", "");
      if (path.startsWith("/issues/comments")) return Response.json(comments);
      if (/^\/issues\/\d+\/comments$/.test(path)) return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
      if (/^\/collaborators\/[^/]+\/permission$/.test(path)) return Response.json({ permission: "read" });
      if (path === "/branches/main") return Response.json({ commit: { sha: MAIN } });
      if (path === "/check-runs") {
        checkRuns.push(JSON.parse(init.body));
        return Response.json({ id: 1 }, { status: 201 });
      }
      return Response.json({ message: "unexpected " + url }, { status: 404 });
    }) as typeof fetch;
    return { fetchImpl, checkRuns, setComments: (c: any[]) => (comments = c) };
  };
  const runs: any[] = [];
  const target = (installationId: string, fetchImpl: typeof fetch) => ({
    github: { app: app.app, installationId },
    repo: "acme/svc",
    pulls: [],
    checks: [],
    rerun: () => [],
    pipelines: [
      { id: "d1", name: "svc/deploy", status: "deploy", config: { steps: [], branch: "main", secrets: { KEY: "SVC__KEY" }, run_by: ["@org"] } },
      { id: "c1", name: "svc/check", status: "check", config: { steps: [], branch: "main" } },
    ] as any[],
    run: (pipeline: any, input: any, by: string) => {
      runs.push({ pipeline: pipeline.name, commit: input.commit, by });
      return `run_${runs.length}`;
    },
    fetchImpl,
  });
  let next = 1000;
  const comment = (login: string, body: string) => ({
    id: next++, body, author_association: "CONTRIBUTOR", user: { login, type: "User" }, issue_url: "https://api.github.com/repos/acme/svc/issues/3",
    html_url: "https://github.com/acme/svc/issues/3#c", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });

  // With Members read: a member with only read access may deploy and run checks; an outsider may not.
  const granted = fake(true);
  await handleCommands(db, target("21", granted.fetchImpl));
  granted.setComments([comment("teammate", "/run deploy"), comment("teammate", "/run check"), comment("outsider", "/run check")]);
  const outcomes = await handleCommands(db, target("21", granted.fetchImpl));
  assert.deepEqual(runs.map((r) => [r.pipeline, r.by]), [["svc/deploy", "teammate"], ["svc/check", "teammate"]]);
  assert.match(outcomes[2].outcome, /outsider 不是组织成员，对仓库也没有写权限/);

  // Without it, members cannot be told apart, and the refusal says why.
  const missing = fake(false);
  await handleCommands(db, target("22", missing.fetchImpl));
  missing.setComments([comment("teammate", "/run deploy")]);
  const refused = await handleCommands(db, target("22", missing.fetchImpl));
  assert.match(refused[0].outcome, /不是组织成员/);
  assert.equal(runs.length, 2);
});

test("comment desk: replies with repo-scoped facts, authorized bounded advice and accepted command receipts", async () => {
  const project = ensureProject(db);
  const repo = "acme/desk";
  const sha = "7".repeat(40);
  const app = hooks.githubApp(db, project.workspace_id)!;
  const setup = (name: string, trigger: string, ref: string, check: string) => {
    const pipe = upsertPipeline(db,project.id,{name,repo:"https://github.com/"+repo+".git",config:{steps:[{name:"unit",run:"true"}]}});
    const run = startRun(db,pipe.id,{trigger,commit:sha,ref});
    db.prepare("UPDATE ci_runs SET status='failed', check_run_id=? WHERE id=?").run(check,run.run_id);
    db.prepare("UPDATE ci_jobs SET steps_json=?,log=? WHERE id=?").run(JSON.stringify([{name:"unit tests",status:"failed"}]),"PRIVATE BUILD OUTPUT",run.job_id);
    return pipe;
  };
  const p = setup("desk/check","pull_request","refs/pull/11/merge","515");
  setup("desk/check","manual","main","516");
  setup("other/private","pull_request","refs/pull/11/merge","517");
  setSecret(db,project.id,"LATHE__LLM_API_KEY","test-desk-key");
  // No automatic diff-review registration is needed for an authorized question.
  const posts: string[] = [], prompts: string[] = [];
  let sequence = 9100, calls = 0;
  const comments = [["owner","/ci explain\nPRIVATE COMMENT BODY"],["reader","/ci explain"],["reader","/ci status"],["owner","/rerun check"]].map(([login,body])=>({
    id:++sequence,body,author_association:"NONE",user:{login,type:"User"},issue_url:"https://api.github.com/repos/acme/desk/issues/11",html_url:"https://github.com/acme/desk/pull/11#discussion",
  }));
  const target = {
    repo,github:app,pulls:[{number:11,head:sha,author:"owner",association:"OWNER",fork:false,labels:[]}],
    checks:["check"],pipelines:[{id:p.id,name:"desk/check",status:"check",config:{steps:[]}}],
    rerun:()=>{calls++;return ["check"];},run:()=>{throw Error("unexpected run");},
    fetchImpl: (async (input,init) => {
      const url=String(input);
      if(url.endsWith("/access_tokens")) return Response.json({token:"test",expires_at:new Date(Date.now()+3600000).toISOString()},{status:201});
      if(url.includes("/issues/comments?")) return Response.json(comments);
      if(url.endsWith("/issues/11/comments")) {posts.push(JSON.parse(String(init?.body)).body); return Response.json({id:42},{status:201});}
      if(url.endsWith("/permission")) return Response.json({permission:url.includes("/owner/")?"write":"read"});
      return Response.json({message:"not found"},{status:404});
    }) as typeof fetch,
    llmFetch: (async (_input,init) => {
      prompts.push(String(init?.body));
      return Response.json({choices:[{message:{content:'{"reply":"看一下失败的测试步骤。"}'}}],usage:{prompt_tokens:28,completion_tokens:8}});
    }) as typeof fetch,
  };
  setState(db,"rerun_since:"+repo,new Date().toISOString());
  await handleCommands(db,target);
  assert.equal(posts.length,4);
  assert.match(posts[0], /DeepSeek：看一下/);
  assert.match(posts[0], /runs\/515/);
  assert.doesNotMatch(posts[0], /runs\/(516|517)|PRIVATE/);
  assert.match(posts[1], /仅对组织成员/);
  assert.match(posts[2], /unit tests/);
  assert.match(posts[3], /已重跑.*check[\s\S]*查看 7777777 的检查/);
  assert.equal(prompts.length,1);
  assert.doesNotMatch(prompts[0], /PRIVATE|test-desk-key|other\/private/);
  const usage=db.prepare("SELECT input_tokens,output_tokens FROM lathe_audits WHERE id=?").get("comment:9101");
  assert.deepEqual([usage?.input_tokens,usage?.output_tokens],[28,8]);
  await handleCommands(db,target);
  assert.deepEqual([posts.length,prompts.length,calls],[4,1,1]);
});

test("automatic PR note: ignore inactive PRs, create once, edit the same comment for the result", async () => {
  const {syncPrNote}=await import("../src/pr-note.ts");
  const project=ensureProject(db);
  const github={...hooks.githubApp(db,project.workspace_id)!,installationId:"37"};
  const repo="acme/card";
  const pr={number:7,head:"5".repeat(40),author:"dev",fork:true,association:"FIRST_TIMER",labels:[] as string[]};
  const pipe=upsertPipeline(db,project.id,{name:"card/unit",repo:"https://github.com/"+repo+".git",config:{steps:[]}});
  const writes:{method:string;body:string;url:string}[]=[];
  const f=(async(input,init)=>{
    const url=String(input);
    if(url.endsWith("/access_tokens"))return Response.json({token:"fixture",expires_at:new Date(Date.now()+3600000).toISOString()});
    if(url.endsWith("/app/installations/37"))return Response.json({permissions:{issues:"write",pull_requests:"write"}});
    if(url.endsWith("/app/installations/36"))return Response.json({permissions:{issues:"write",pull_requests:"read"}});
    if(init?.method==="POST" || init?.method==="PATCH"){
      writes.push({method:init.method,body:JSON.parse(String(init.body)).body,url});
      return Response.json({id:81});
    }
    throw Error("unexpected "+url);
  }) as typeof fetch;
  await syncPrNote(db,github,repo,pr,[pipe.id],false,f);
  assert.equal(writes.length,0);
  await syncPrNote(db,{...github,installationId:"36"},repo,pr,[pipe.id],true,f);
  assert.equal(writes.length,0);
  await syncPrNote(db,github,repo,pr,[pipe.id],false,f);
  assert.match(writes[0].body,/ci-approved/);
  pr.labels.push("ci-approved");
  const run=startRun(db,pipe.id,{trigger:"pull_request",ref:"refs/pull/7/merge",commit:pr.head});
  db.prepare("UPDATE ci_runs SET status='succeeded',check_run_id='902' WHERE id=?").run(run.run_id);
  await syncPrNote(db,github,repo,pr,[pipe.id],false,f);
  await syncPrNote(db,github,repo,pr,[pipe.id],false,f);
  assert.deepEqual(writes.map(w=>w.method),["POST","PATCH"]);
  assert.match(writes[1].url,/issues\/comments\/81$/);
  assert.match(writes[1].body,/runs\/902.*通过/);
});
