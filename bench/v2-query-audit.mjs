// Isolated query microbenchmark using the real schema; never opens application data.
// Run after pnpm build: node bench/v2-query-audit.mjs
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { migrateSchema } from '../dist/storage/migrations.js';

const db = new DatabaseSync(':memory:');
migrateSchema(db);
// Reconstruct the pre-optimization indexes to retain a comparable baseline.
db.exec('DROP INDEX tasks_by_session_created; DROP INDEX events_by_task');
db.exec(`INSERT INTO projects VALUES ('p','p','Fixture','/fixture','active',1,0,0)`);
db.exec('BEGIN');
const session = db.prepare("INSERT INTO sessions VALUES (?, 'p','fixture','local',?,NULL,'open',?)");
const task = db.prepare("INSERT INTO tasks VALUES (?, 'p', ?, 'Fixture','Fixture','completed',1,?)");
const event = db.prepare("INSERT INTO events(event_id,type,schema_version,project_id,task_id,correlation_id,payload_json,occurred_at) VALUES (?,'fixture',1,'p',?,'fixture','{}',?)");
for (let i = 0; i < 1000; i++) session.run('s' + i, '/fixture/' + i, i);
for (let i = 0; i < 100000; i++) {
  task.run('t' + i, 's' + (i % 1000), i);
  event.run('e' + i, 't' + (i % 1000), i);
}
db.exec('COMMIT');
const queries = {
  sessionFirstTask: ["SELECT id FROM tasks WHERE session_id = ? ORDER BY created_at, rowid LIMIT 1", 's999'],
  taskEvents: ['SELECT type, occurred_at FROM events WHERE task_id = ? ORDER BY seq', 't999'],
};
function measure() {
  return Object.fromEntries(Object.entries(queries).map(([name, [sql, parameter]]) => {
    const statement = db.prepare(sql);
    const expected = statement.all(parameter);
    const samples = [];
    for (let i = 0; i < 35; i++) {
      const start = performance.now();
      const result = statement.all(parameter);
      samples.push(performance.now() - start);
      assert.deepEqual(result, expected);
    }
    samples.sort((a, b) => a - b);
    return [name, { medianMs: samples[17], rows: expected.length,
      plan: db.prepare('EXPLAIN QUERY PLAN ' + sql).all(parameter).map(row => row.detail) }];
  }));
}
try {
  const before = measure();
  db.exec('CREATE INDEX tasks_by_session_created ON tasks(session_id, created_at); CREATE INDEX events_by_task ON events(task_id, seq)');
  const after = measure();
  console.log(JSON.stringify({ node: process.version, fixture: { tasks: 100000, events: 100000, sessions: 1000 },
    before, after, speedup: Object.fromEntries(Object.keys(queries).map(key => [key, before[key].medianMs / after[key].medianMs])) }, null, 2));
} finally { db.close(); }
