import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(new URL('../scripts/review-branches.sh', import.meta.url));
const env = {
  ...process.env,
  GIT_ALLOW_PROTOCOL: 'file', // Even the failed-fetch test must stay offline.
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  CNB_REPO_SLUG_LOWERCASE: 'fixture/homework',
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agentos-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const teacher = join(root, 'teacher.git');
  const source = join(root, 'student');
  const checkout = join(root, 'job');
  function git(cwd: string, ...args: string[]) {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  }
  function commit(path?: string) {
    if (path) {
      const file = join(source, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, path);
      git(source, 'add', '--', path);
    }
    git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'fixture');
    return git(source, 'rev-parse', 'HEAD');
  }
  git(root, 'init', '-q', '-b', 'main', source);
  const original = commit('README.md');
  git(root, 'clone', '-q', '--bare', source, teacher);
  function branch(name: string, from = 'main') {
    git(source, 'checkout', '-q', '-b', name, from);
  }
  function clone() {
    git(root, 'clone', '-q', '--depth=1', '-b', 'main', '--single-branch',
      pathToFileURL(source).href, checkout);
    return checkout;
  }
  function scan() {
    const result = execFileSync('sh', [script, teacher], { cwd: checkout, env, encoding: 'utf8' });
    const [coverage, , ...rows] = result.trimEnd().split('\n');
    const branches = new Map(rows.map(line => {
      const [status, name, tip, baseline, delta, hints] = line.split('\t');
      return [name, { status, tip, baseline, delta, hints }] as const;
    }));
    return { coverage, branches };
  }
  return { git, source, original, branch, commit, clone, scan };
}

test('默认分支为原版，识别四课并从上游作业计算扩展增量', t => {
  const { branch, commit, clone, scan, git, original } = fixture(t);
  const names = ['parse-text', 'summarize-run', 'conversation-key', 'pack-context'];
  const tips = names.map((name, index) => {
    branch('homework/week-' + (index + 1));
    return commit('src/exercises/' + name + '.ts');
  });
  branch('feature/plus', 'homework/week-4');
  const project = commit('src/plus/engine.ts');
  const cwd = clone();
  assert.equal(git(cwd, 'rev-parse', '--is-shallow-repository'), 'true');
  const { branches, coverage } = scan();
  assert.equal(coverage, 'coverage\tall-heads');
  assert.equal(branches.size, 6);
  assert.equal(branches.get('main')?.status, 'template');
  tips.forEach((tip, i) => assert.deepEqual(branches.get('homework/week-' + (i + 1)), {
    status: 'candidate', tip, baseline: original, delta: original, hints: '0' + (i + 1),
  }));
  assert.deepEqual(branches.get('feature/plus'), {
    status: 'candidate', tip: project, baseline: original, delta: tips[3], hints: 'project',
  });
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), original);
  assert.equal(git(cwd, 'status', '--porcelain'), '');
  assert.match(git(cwd, 'show', project + ':src/plus/engine.ts'), /engine/);
});

test('同树别名和空提交不重复计入，模板与资料单独标记', t => {
  const { branch, commit, clone, scan } = fixture(t);
  branch('copy');
  commit();
  branch('study/03');
  commit('src/exercises/plan-session.ts');
  branch('alias', 'study/03');
  const first = commit(); // alphabetically first, but identical to its parent
  branch('notes');
  commit('docs/log.md');
  clone();
  const { branches } = scan();
  assert.equal(branches.get('copy')?.status, 'template');
  assert.equal(branches.get('alias')?.hints, '03');
  assert.equal(branches.get('study/03')?.status, 'duplicate');
  assert.equal(branches.get('study/03')?.delta, first);
  assert.equal(branches.get('notes')?.hints, 'support');
});

test('无共同历史的独立实现保留为综合候选，分支名不作为课程依据', t => {
  const { git, source, commit, clone, scan } = fixture(t);
  git(source, 'checkout', '-q', '--orphan', 'study/01');
  const tip = commit('app.py');
  clone();
  assert.deepEqual(scan().branches.get('study/01'), {
    status: 'candidate', tip, baseline: '-', delta: '-', hints: 'project',
  });
});

test('远程不可用时明确降级，不能将残留分支算作本次扫描', t => {
  const { git, branch, commit, clone, scan } = fixture(t);
  branch('previous');
  commit('app.go');
  const cwd = clone();
  assert.equal(scan().branches.size, 2);
  git(cwd, 'remote', 'remove', 'origin');
  const { coverage, branches } = scan();
  assert.equal(coverage, 'coverage\tcheckout-only');
  assert.deepEqual([...branches.keys()], ['(checkout)']);
});
