// PR state for the Claude Code status line (used by baracuda-claude.omp.json).
//
//   node claude-pr-status.js <dir> [prNumber] [reviewState]
//
// Prints "kind|number|extra" from a cache and never waits for the network; a detached
// copy of this script ("--refresh") updates the cache. Prints nothing when there is
// nothing to show. kind: approved, changes_requested, draft, pending, merged, closed,
// reverted or conflict.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const REMOTE_INTERVAL = 2 * 60 * 1000; // GitHub query + git fetch
const MAX_AGE = 60 * 60 * 1000; // hide results older than this
const LOCK_STALE = 3 * 60 * 1000;
const ICON_OK = '\uf42e'; // nf-oct-check
const ICON_CONFLICT = '\uf421'; // nf-oct-alert
const REVIEW_STATES = ['approved', 'changes_requested', 'draft', 'pending'];

// The two overrides exist for testing.
const CACHE_DIR = process.env.CLAUDE_PR_STATUS_CACHE || path.join(os.homedir(), '.cache', 'claude-pr-status');
const FAKE_GH = process.env.CLAUDE_PR_STATUS_GH;

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'], ...opts,
  });
  return { code: r.error ? -1 : r.status, out: r.stdout || '' };
}

function readCache(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function writeCache(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (i === 5) { fs.rmSync(tmp, { force: true }); throw e; }
      sleep(50); // Windows refuses the rename while a reader has the file open
    }
  }
}

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

const fresh = (time, age) => Boolean(time) && Date.now() - time < age;

// An open PR always wins. A finished one counts only while HEAD is one of its commits.
function pickPr(prs, head) {
  return (prs || []).find((p) => p.state === 'OPEN')
    || (prs || []).find((p) => p.head === head || p.commits.includes(head));
}

// ---------------------------------------------------------------- status line

function show(dir, number, review) {
  const claudePr = number ? { kind: REVIEW_STATES.includes(review) ? review : 'pending', number } : null;
  const plain = claudePr ? `${claudePr.kind}|${claudePr.number}|` : '';

  const r = run('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir', 'HEAD', '--symbolic-full-name', 'HEAD'], { timeout: 3000 });
  const [gitDir, head, ref] = r.out.trim().split(/\r?\n/);
  if (r.code !== 0 || !ref || !ref.startsWith('refs/heads/')) return plain;
  const branch = ref.slice('refs/heads/'.length);

  const id = crypto.createHash('sha1').update(`${gitDir}\0${branch}`).digest('hex');
  const file = path.join(CACHE_DIR, `${id}.json`);
  const c = readCache(file);

  const remoteDue = !fresh(c.attemptedAt, REMOTE_INTERVAL);
  if (remoteDue || c.computedHead !== head) startRefresh(file, gitDir, branch, head);

  if (!c.supported || !fresh(c.fetchedAt, MAX_AGE)) return plain;
  const pr = pickPr(c.prs, head);

  if (pr && pr.state === 'MERGED' && (!claudePr || String(pr.number) === number)) {
    // Until the revert check for this PR has run, say nothing rather than guess.
    if (!c.revert || c.revert.number !== pr.number) return plain;
    return `${c.revert.reverted ? 'reverted' : 'merged'}|${pr.number}|`;
  }
  if (!claudePr && branch === c.defaultBranch) return '';
  if (claudePr || (pr && pr.state === 'OPEN')) {
    const same = pr && pr.state === 'OPEN' && (!claudePr || String(pr.number) === number);
    const shown = claudePr || { kind: pr.review, number: pr.number };
    return `${shown.kind}|${shown.number}|${same ? mergeInfo(c, pr, head) : ''}`;
  }
  if (pr && pr.state === 'CLOSED') return `closed|${pr.number}|`;
  const text = conflictText(currentConflict(c, head));
  return text ? `conflict||${text}` : '';
}

function currentConflict(c, head) {
  return c.computedHead === head && c.conflict && fresh(c.conflict.fetchedAt, MAX_AGE) ? c.conflict : null;
}

function conflictText(conflict) {
  if (!conflict || !conflict.files) return '';
  const n = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  return `${ICON_CONFLICT} ${n(conflict.count, 'conflict')} (${n(conflict.files, 'file')})`;
}

function mergeInfo(c, pr, head) {
  const conflict = currentConflict(c, head);
  if (conflict && conflict.unpushed) {
    // GitHub has not seen these commits, so only the local result applies.
    return conflict.files ? conflictText(conflict) : `${ICON_OK} Mergeable`;
  }
  if (c.computedHead !== head || pr.mergeable === 'UNKNOWN') return '';
  if (conflict && conflict.files) return conflictText(conflict);
  if (pr.mergeable === 'CONFLICTING') return conflict ? '' : `${ICON_CONFLICT} Conflicts`;
  return `${ICON_OK} Mergeable`;
}

function startRefresh(file, gitDir, branch, head) {
  try {
    if (fresh(fs.statSync(`${file}.lock`).mtimeMs, LOCK_STALE)) return;
  } catch { /* no lock */ }
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  spawn(process.execPath, [__filename, '--refresh', file, gitDir, branch, head], {
    cwd: CACHE_DIR, detached: true, stdio: 'ignore', windowsHide: true,
  }).unref();
}

// ---------------------------------------------------------------- background refresh

function refresh(file, gitDir, branch, head) {
  const lock = `${file}.lock`;
  try {
    if (!fresh(fs.statSync(lock).mtimeMs, LOCK_STALE)) fs.rmSync(lock, { force: true });
  } catch { /* no lock */ }
  try { fs.closeSync(fs.openSync(lock, 'wx')); } catch { return; }
  try {
    const c = readCache(file);
    try { update(c, gitDir, branch, head); } finally {
      c.computedHead = head;
      writeCache(file, c);
    }
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function update(c, gitDir, branch, head) {
  // Never let a background process ask for credentials.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1', GIT_OPTIONAL_LOCKS: '0' };
  const git = (args, opts = {}) => run('git', [`--git-dir=${gitDir}`, ...args], { env, ...opts });
  const config = (key) => git(['config', '--get', key]).out.trim();
  if (!env.GIT_SSH_COMMAND && !config('core.sshCommand')) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';

  const remoteDue = !fresh(c.attemptedAt, REMOTE_INTERVAL);
  if (remoteDue) c.attemptedAt = Date.now();

  // In a fork, PRs live in "upstream" and the branch in "origin".
  const githubRepo = (remote) => parseGithub(config(`remote.${remote}.url`)) || parseGithub(git(['remote', 'get-url', remote]).out.trim());
  const origin = githubRepo('origin');
  const upstream = githubRepo('upstream');
  const base = upstream || origin;
  const remote = upstream ? 'upstream' : 'origin';
  c.supported = Boolean(origin);
  c.conflict = null;
  if (!origin) return;

  if (remoteDue) {
    // The branch may have another name on GitHub than it has here.
    const tracked = config(`branch.${branch}.merge`).replace(/^refs\/heads\//, '');
    let data = queryPrs(env, base, origin.owner, branch);
    if (data && tracked && tracked !== branch && tracked !== data.defaultBranch && !data.prs.length) {
      data = queryPrs(env, base, origin.owner, tracked);
    }
    // GitHub computes mergeability on demand; ask once more if it was not ready.
    if (data && data.prs.some((p) => p.state === 'OPEN' && p.mergeable === 'UNKNOWN')) {
      sleep(FAKE_GH ? 0 : 5000);
      data = queryPrs(env, base, origin.owner, data.queried) || data;
    }
    if (data) Object.assign(c, data, { fetchedAt: Date.now() });
  }
  if (!c.defaultBranch) return;

  const pr = pickPr(c.prs, head);
  const target = pr ? pr.base : c.defaultBranch;
  if (!pr && branch === target) return;
  const targetRef = `refs/remotes/${remote}/${target}`;
  c.targets = c.targets || {};
  if (remoteDue || !c.targets[target]) {
    const f = git(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head',
      '--no-recurse-submodules', remote, `+refs/heads/${target}:${targetRef}`], { timeout: 90000 });
    if (f.code === 0) c.targets[target] = Date.now();
  }

  if (pr && pr.state === 'MERGED') {
    if (remoteDue || !c.revert || c.revert.number !== pr.number) {
      const reverted = isReverted(git, env, base, pr, targetRef);
      if (reverted !== null) c.revert = { number: pr.number, reverted };
    }
    return;
  }
  if (pr && pr.state === 'CLOSED') return;

  // Test HEAD, unless this clone is behind the pushed branch: then test what was pushed.
  const isAncestor = (a, b) => git(['merge-base', '--is-ancestor', a, b]).code === 0;
  const unpushed = Boolean(pr) && pr.head !== head && isAncestor(pr.head, head);
  const subject = pr && pr.head !== head && !unpushed ? pr.head : head;
  const result = countConflicts(git, env, gitDir, subject, targetRef);
  if (result) c.conflict = { ...result, unpushed, fetchedAt: c.targets[target] };
}

function parseGithub(url) {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|git:\/\/|[^@/:]+@)(?:www\.|ssh\.)?github\.com(?::\d+)?[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url || '');
  return m && { owner: m[1], name: m[2] };
}

function graphql(env, query, vars) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push('-f', `${k}=${v}`);
  const r = FAKE_GH ? run(process.execPath, [FAKE_GH, ...args], { env }) : run('gh', args, { env });
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out).data; } catch { return null; }
}

function queryPrs(env, base, headOwner, branch) {
  const data = graphql(env, `query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){
    defaultBranchRef{name}
    pullRequests(headRefName:$branch,first:10,orderBy:{field:CREATED_AT,direction:DESC}){nodes{
      number state isDraft reviewDecision mergeable baseRefName headRefOid mergeCommit{oid} headRepositoryOwner{login}
      commits(last:100){nodes{commit{oid}}}}}}}`, { owner: base.owner, name: base.name, branch });
  const repo = data && data.repository;
  if (!repo || !repo.defaultBranchRef) return null;
  const sameOwner = (p) => !p.headRepositoryOwner || p.headRepositoryOwner.login.toLowerCase() === headOwner.toLowerCase();
  return {
    queried: branch,
    defaultBranch: repo.defaultBranchRef.name,
    prs: repo.pullRequests.nodes.filter(sameOwner).map((p) => ({
      number: p.number,
      state: p.state,
      review: p.isDraft ? 'draft' : { APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested' }[p.reviewDecision] || 'pending',
      mergeable: p.mergeable,
      base: p.baseRefName,
      head: p.headRefOid,
      mergeCommit: p.mergeCommit && p.mergeCommit.oid,
      commits: p.state === 'OPEN' ? [] : p.commits.nodes.map((n) => n.commit.oid),
    })),
  };
}

// True, false, or null when GitHub could not be asked. A revert that was itself
// reverted does not count.
function isReverted(git, env, base, pr, targetRef) {
  const slug = `${base.owner}/${base.name}`.toLowerCase();
  // Every later change on the target: { sha, number, revertsShas, revertsPrs }
  const changes = new Map();
  const parse = (sha, number, text) => {
    const old = changes.get(sha) || { sha, number: null, revertsShas: [], revertsPrs: [] };
    old.number = old.number || number;
    for (const m of text.matchAll(/This reverts commit ([0-9a-f]{7,40})/g)) old.revertsShas.push(m[1]);
    for (const m of text.matchAll(/^\s*Reverts\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gim)) {
      if (!m[1] || m[1].toLowerCase() === slug) old.revertsPrs.push(Number(m[2]));
    }
    changes.set(sha, old);
  };

  if (pr.mergeCommit) {
    const log = git(['log', '-z', '--format=%H%n%B', `${pr.mergeCommit}..${targetRef}`]);
    for (const entry of log.out.split('\0').filter(Boolean)) {
      const [sha, title = ''] = entry.split('\n');
      const n = /^Merge pull request #(\d+)/.exec(title) || /\(#(\d+)\)\s*$/.exec(title);
      parse(sha, n ? Number(n[1]) : null, entry.slice(sha.length));
    }
  }

  // Revert PRs whose commit message no longer names the original.
  const asked = new Set();
  for (let queue = [pr.number]; queue.length && asked.size < 6;) {
    const number = queue.shift();
    if (asked.has(number)) continue;
    asked.add(number);
    const data = graphql(env, `query($q:String!){search(query:$q,type:ISSUE,first:20){nodes{... on PullRequest{
      number body baseRefName mergeCommit{oid}}}}}`, { q: `repo:${slug} is:pr is:merged in:body "Reverts ${slug}#${number}"` });
    if (!data || !data.search) return null;
    for (const p of data.search.nodes) {
      if (!p.mergeCommit || p.baseRefName !== pr.base) continue;
      parse(p.mergeCommit.oid, p.number, p.body || '');
      if (changes.get(p.mergeCommit.oid).revertsPrs.includes(number)) queue.push(p.number);
    }
  }

  // Undoing a merge commit also undoes the commits it brought in.
  const all = [...changes.values()];
  const targeted = (c) => all.filter((r) => r !== c && (r.revertsShas.some((s) => c.sha.startsWith(s)) || (c.number && r.revertsPrs.includes(c.number))));
  const parents = new Map();
  for (const merge of all.filter((c) => targeted(c).length)) {
    const list = git(['rev-list', `${merge.sha}^1..${merge.sha}`]);
    for (const sha of list.out.split('\n').filter(Boolean)) {
      if (sha !== merge.sha) parents.set(sha, [...(parents.get(sha) || []), merge]);
    }
  }
  const undone = (c, seen) => {
    if (seen.has(c)) return false;
    const next = new Set(seen).add(c);
    return targeted(c).some((r) => !undone(r, next)) || (parents.get(c.sha) || []).some((m) => undone(m, next));
  };
  return undone({ sha: pr.mergeCommit || '-', number: pr.number }, new Set());
}

// Merges in memory: no working tree, index or branch is touched, and the resulting
// objects go to a temporary folder instead of the repository.
function countConflicts(git, env, gitDir, subject, targetRef) {
  const tmp = fs.mkdtempSync(path.join(CACHE_DIR, 'objects-'));
  try {
    const opts = {
      env: { ...env, GIT_OBJECT_DIRECTORY: tmp, GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(gitDir, 'objects') }, timeout: 60000,
    };
    const merge = git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', subject, targetRef], opts);
    if (merge.code === 0) return { count: 0, files: 0 };
    if (merge.code !== 1) return null;
    const [tree, ...names] = merge.out.split('\0').filter(Boolean);
    const files = new Set(names);
    if (!files.size) return null;
    // Markers carry the commit id, so look-alike lines in the files do not count.
    const grep = git(['grep', '-a', '-c', '-z', `^<<<<<<< ${subject}`, tree], opts);
    const markers = new Map();
    for (const m of grep.out.matchAll(/([^\0]+)\0(\d+)\n/g)) markers.set(m[1].slice(tree.length + 1), Number(m[2]));
    // Files without markers (deleted on one side, binary) are one conflict each.
    let count = 0;
    for (const f of files) count += markers.get(f) || 1;
    return { count, files: files.size };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Errors must never reach the status line.
try {
  const [first, ...rest] = process.argv.slice(2);
  if (first === '--refresh') refresh(...rest);
  else process.stdout.write(show(first || process.cwd(), rest[0] || '', rest[1] || ''));
} catch { /* show nothing */ }
