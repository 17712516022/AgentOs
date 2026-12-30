// Run in the teacher checkout. Never execute project code when preparing NPC data.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const lessons = [
  ['01', 'd5282013e7867ae536cd29ce8e07888d0ee7ff0d', 'parse-text', 'build-reply'],
  ['02', '876b25957aa6704731721af4a936d45d67e5a0d4', 'parse-event', 'summarize-run'],
  ['03', 'd286de7b8c383ca303e9e6b9562f9c57962257dc', 'conversation-key', 'plan-session'],
  ['04', '0dffd7c161fee62ef18789303ff7554ef464665a', 'select-context', 'pack-context'],
];

function snapshot(name, commit, sections) {
  const parts = [`# 教师参考 · ${name}\n\n来源为教师仓库提交 \`${commit}\`。以下代码仅供对照，不执行。`];
  for (const [path, start, end] of sections) {
    const raw = execFileSync('git', ['show', `${commit}:${path}`], { cwd: root, encoding: 'utf8' });
    const lines = raw.trimEnd().split('\n');
    if (end > lines.length) throw new Error(`Invalid line range in ${path}`);
    const body = start ? lines.slice(start - 1, end).join('\n') : lines.join('\n');
    const anchor = start ? `#L${start}` : '';
    const label = start ? `${path} L${start}–${end}` : path;
    const url = `https://cnb.cool/jaguarliu.cool/agent-os/-/blob/${commit}/${path}${anchor}`;
    parts.push(`## [${label}](${url})\n\n\`\`\`ts\n${body.trimEnd()}\n\`\`\``);
  }
  const text = parts.join('\n\n') + '\n';
  const file = `${root}review/references/${name}.md`;
  if (process.argv.includes('--write')) writeFileSync(file, text);
  else if (readFileSync(file, 'utf8') !== text) throw new Error(`Stale reference: ${file}`);
}

for (const [id, commit, ...functions] of lessons) {
  snapshot(id, commit, [
    ...functions.map(fn => [`src/reference/${fn}.ts`]),
    ...(id === '04' ? [['src/context/types.ts']] : []),
    [`exercises/lesson-${id}.test.ts`],
    [id === '01' ? 'exercises/contract.ts' : `exercises/lesson${id}-contract.ts`],
  ]);
}
snapshot('mvp', '7474677b57542fd21526aee3e7d05dd1f72e7645', [
  ['src/core/session-manager.ts', 45, 51],
  ['src/core/session-manager.ts', 89, 119],
  ['src/index.ts', 261, 272],
  ['src/index.ts', 480, 505],
  ['src/index.ts', 718, 732],
  ['src/app/collaboration-service.ts', 29, 51],
  ['src/core/approval.ts', 84, 128],
]);
