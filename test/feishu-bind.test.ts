import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStorage } from '../src/storage/database.js';
import { Topics } from '../src/v2/topic.js';
import type { Workbench } from '../src/v2/core.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'agentos-bind-'));
  const storage = openStorage(join(root, 'data'));
  const workbench = {
    inspection: false,
    topicTemplate: () => ({
      projectId: 'project', title: '任务', description: 'd', paths: ['README.md'],
      acceptance: '', runtimeId: 'deepseek', requireApproval: false,
    }),
    eventCursor: () => 0,
    detail: () => ({ task: { title: '演示任务' } }),
  } as unknown as Workbench;
  const topics = new Topics(storage, workbench);
  return {
    storage,
    topics,
    done: () => { storage.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test('飞书 /bind 首次返回 open_id，配置所有者后绑定话题', (t) => {
  const context = setup();
  const previous = process.env.FEISHU_OWNER_OPEN_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.FEISHU_OWNER_OPEN_ID;
    else process.env.FEISHU_OWNER_OPEN_ID = previous;
    context.done();
  });
  delete process.env.FEISHU_OWNER_OPEN_ID;
  const taskId = randomUUID();
  const db = context.storage.db;
  db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('project', 'project', '项目', '/tmp', 'active', 1, 1, 1);
  db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(taskId, 'project', null, '任务', '描述', 'draft', 1, 1);
  db.prepare('INSERT INTO m2_tasks VALUES (?, ?, ?)').run(taskId, '["README.md"]', '');
  const input = {
    channel: 'feishu-main', chatId: 'oc_1', threadId: 'omt_1',
    actorId: 'ou_owner', taskId, messageId: 'om_1',
  };
  const first = context.topics.bindFromMessage(input);
  assert.equal(first.ok, false);
  if (!first.ok) assert.match(first.error, /ou_owner/);

  process.env.FEISHU_OWNER_OPEN_ID = 'ou_owner';
  const wrong = context.topics.bindFromMessage({ ...input, actorId: 'ou_other' });
  assert.equal(wrong.ok, false);

  const bound = context.topics.bindFromMessage(input);
  assert.deepEqual(bound, { ok: true, taskTitle: '演示任务' });
  const row = context.storage.db.prepare('SELECT task_id, notify, anchor_message_id FROM m4_topics WHERE channel=?')
    .get('feishu-main') as { task_id?: string; notify?: number; anchor_message_id?: string } | undefined;
  assert.equal(row?.task_id, taskId);
  assert.equal(row?.notify, 1);
  assert.equal(row?.anchor_message_id, 'om_1');
});
