import { DatabaseSync } from 'node:sqlite';

const APPLICATION_ID = 0x414F5332; // AOS2

const migrations = [
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
    version INTEGER NOT NULL CHECK (version > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    runtime_id TEXT NOT NULL,
    execution_env TEXT NOT NULL,
    workspace TEXT NOT NULL,
    native_session_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    created_at INTEGER NOT NULL,
    UNIQUE (id, project_id)
  ) STRICT;
  CREATE UNIQUE INDEX sessions_native_id
    ON sessions(runtime_id, execution_env, workspace, native_session_id)
    WHERE native_session_id IS NOT NULL;

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    session_id TEXT,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN (
      'draft','queued','running','waiting_approval','blocked',
      'review_required','completed','failed','cancelled'
    )),
    version INTEGER NOT NULL CHECK (version > 0),
    created_at INTEGER NOT NULL,
    FOREIGN KEY (session_id, project_id) REFERENCES sessions(id, project_id),
    UNIQUE (id, project_id)
  ) STRICT;
  CREATE INDEX tasks_by_project ON tasks(project_id, state, created_at);

  CREATE TABLE task_runs (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL CHECK (attempt_no > 0),
    state TEXT NOT NULL CHECK (state IN (
      'queued','starting','running','waiting_approval','succeeded','failed','cancelled','interrupted'
    )),
    config_snapshot_json TEXT NOT NULL CHECK (json_valid(config_snapshot_json)),
    created_at INTEGER NOT NULL,
    FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id),
    FOREIGN KEY (session_id, project_id) REFERENCES sessions(id, project_id),
    UNIQUE (task_id, attempt_no),
    UNIQUE (id, task_id),
    UNIQUE (id, task_id, project_id)
  ) STRICT;
  CREATE UNIQUE INDEX task_runs_active ON task_runs(task_id)
    WHERE state IN ('queued','starting','running','waiting_approval');

  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (run_id, task_id) REFERENCES task_runs(id, task_id)
  ) STRICT;
  CREATE INDEX artifacts_by_task ON artifacts(task_id, created_at);

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    schema_version INTEGER NOT NULL CHECK (schema_version > 0),
    project_id TEXT REFERENCES projects(id),
    task_id TEXT,
    run_id TEXT,
    correlation_id TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    occurred_at INTEGER NOT NULL,
    CHECK (task_id IS NULL OR project_id IS NOT NULL),
    CHECK (run_id IS NULL OR task_id IS NOT NULL),
    FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id),
    FOREIGN KEY (run_id, task_id, project_id) REFERENCES task_runs(id, task_id, project_id)
  ) STRICT;
  CREATE INDEX events_by_project ON events(project_id, seq);
  `,
  `
  CREATE TABLE legacy_import_batches (
    source_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    imported_at INTEGER NOT NULL,
    summary_json TEXT NOT NULL CHECK (json_valid(summary_json)),
    PRIMARY KEY (source_id, fingerprint)
  ) STRICT;

  CREATE TABLE legacy_records (
    id TEXT PRIMARY KEY NOT NULL,
    source_id TEXT NOT NULL,
    source_file TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
      'settings','bot','session','spec','approval','schedule','schedule_run','bot_identity','attachment'
    )),
    legacy_key TEXT NOT NULL,
    batch_fingerprint TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    UNIQUE (source_id, kind, legacy_key),
    FOREIGN KEY (source_id, batch_fingerprint) REFERENCES legacy_import_batches(source_id, fingerprint)
  ) STRICT;
  `,
  `
  CREATE TABLE m2_tasks (
    task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
    paths_json TEXT NOT NULL CHECK (json_valid(paths_json)),
    acceptance TEXT NOT NULL
  ) STRICT;

  CREATE TABLE m2_runs (
    run_id TEXT PRIMARY KEY NOT NULL REFERENCES task_runs(id),
    instruction TEXT NOT NULL,
    stop_requested INTEGER NOT NULL DEFAULT 0 CHECK (stop_requested IN (0, 1)),
    evidence_json TEXT CHECK (evidence_json IS NULL OR json_valid(evidence_json)),
    error TEXT,
    native_session_id TEXT,
    resumed INTEGER CHECK (resumed IS NULL OR resumed IN (0, 1)),
    started_at INTEGER,
    ended_at INTEGER
  ) STRICT;

  CREATE TABLE m2_requests (
    request_key TEXT PRIMARY KEY NOT NULL,
    fingerprint TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES m2_tasks(task_id)
  ) STRICT;
  `,
  `
  CREATE TABLE m3_task_policy (
    task_id TEXT PRIMARY KEY NOT NULL REFERENCES m2_tasks(task_id),
    approval_required INTEGER NOT NULL CHECK (approval_required IN (0,1))
  ) STRICT;
  CREATE TABLE m3_plans (
    task_id TEXT NOT NULL REFERENCES m2_tasks(task_id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    questions TEXT NOT NULL,
    spec TEXT NOT NULL,
    tickets TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    confirmed_at INTEGER,
    PRIMARY KEY(task_id, revision)
  ) STRICT;
  CREATE TABLE m3_reviews (
    parent_run_id TEXT PRIMARY KEY NOT NULL REFERENCES task_runs(id),
    child_task_id TEXT NOT NULL UNIQUE REFERENCES m2_tasks(task_id),
    requested_at INTEGER NOT NULL,
    returned_at INTEGER
  ) STRICT;
  CREATE TABLE m3_plan_jobs (
    task_id TEXT NOT NULL REFERENCES m2_tasks(task_id),
    expected_version INTEGER NOT NULL,
    child_task_id TEXT NOT NULL UNIQUE REFERENCES m2_tasks(task_id),
    created_at INTEGER NOT NULL,
    result_revision INTEGER,
    draft_json TEXT CHECK(draft_json IS NULL OR json_valid(draft_json)),
    PRIMARY KEY(task_id, expected_version),
    FOREIGN KEY(task_id, result_revision) REFERENCES m3_plans(task_id, revision)
  ) STRICT;
  CREATE TABLE m3_approvals (
    id TEXT PRIMARY KEY NOT NULL,
    run_id TEXT NOT NULL UNIQUE REFERENCES m2_runs(run_id),
    digest TEXT NOT NULL,
    proposal_json TEXT NOT NULL CHECK(json_valid(proposal_json)),
    state TEXT NOT NULL CHECK(state IN ('pending','approved','consuming','consumed','rejected','expired','interrupted','failed')),
    expires_at INTEGER NOT NULL,
    decided_at INTEGER
  ) STRICT;
  CREATE INDEX m3_approvals_due ON m3_approvals(state, expires_at);
  CREATE TABLE m3_schedules (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    template_json TEXT NOT NULL CHECK(json_valid(template_json)),
    rule_json TEXT NOT NULL CHECK(json_valid(rule_json)),
    request_key TEXT NOT NULL UNIQUE,
    request_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active','paused','completed')),
    next_at INTEGER,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX m3_schedules_due ON m3_schedules(state, next_at);
  CREATE TABLE m3_schedule_firings (
    schedule_id TEXT NOT NULL REFERENCES m3_schedules(id),
    trigger_key TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL,
    task_id TEXT REFERENCES m2_tasks(task_id),
    reason TEXT,
    PRIMARY KEY(schedule_id, trigger_key),
    CHECK ((task_id IS NOT NULL AND reason IS NULL) OR (task_id IS NULL AND reason IS NOT NULL))
  ) STRICT;
  CREATE TABLE m3_outbox (
    event_seq INTEGER PRIMARY KEY NOT NULL REFERENCES events(seq),
    delivered_at INTEGER
  ) STRICT;
  CREATE INDEX m3_outbox_pending ON m3_outbox(event_seq) WHERE delivered_at IS NULL;
  CREATE TABLE m3_notifications (
    event_seq INTEGER PRIMARY KEY NOT NULL REFERENCES m3_outbox(event_seq),
    delivered_at INTEGER NOT NULL
  ) STRICT;
  `,
  `
  CREATE TABLE m4_topics (
    channel TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES m2_tasks(task_id),
    anchor_message_id TEXT,
    notify INTEGER NOT NULL CHECK (notify IN (0,1)),
    legacy_record_id TEXT REFERENCES legacy_records(id),
    legacy_session_json TEXT CHECK (legacy_session_json IS NULL OR json_valid(legacy_session_json)),
    updated_at INTEGER NOT NULL,
    next_fresh INTEGER NOT NULL DEFAULT 0 CHECK (next_fresh IN (0,1)),
    binding_id TEXT NOT NULL,
    PRIMARY KEY (channel, chat_id, thread_id)
  ) STRICT;
  CREATE TABLE m4_topic_tasks (
    channel TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES m2_tasks(task_id),
    after_seq INTEGER NOT NULL,
    PRIMARY KEY (channel, chat_id, thread_id, task_id),
    FOREIGN KEY (channel, chat_id, thread_id) REFERENCES m4_topics(channel, chat_id, thread_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX m4_topic_tasks_by_task ON m4_topic_tasks(task_id);
  CREATE TABLE m4_inbox (
    channel TEXT NOT NULL,
    message_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    closed_topic INTEGER NOT NULL CHECK (closed_topic IN (0,1)),
    task_id TEXT REFERENCES m2_tasks(task_id),
    response TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    PRIMARY KEY (channel, message_id)
  ) STRICT;
  CREATE TABLE m4_delivery_cursor (
    id INTEGER PRIMARY KEY CHECK(id=1),
    seq INTEGER NOT NULL
  ) STRICT;
  INSERT INTO m4_delivery_cursor SELECT 1, COALESCE(MAX(seq),0) FROM events;
  CREATE TABLE m4_deliveries (
    event_seq INTEGER NOT NULL REFERENCES events(seq),
    channel TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    anchor_message_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES m2_tasks(task_id),
    text TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','sending','sent','failed','expired')),
    PRIMARY KEY(event_seq, channel, chat_id, thread_id)
  ) STRICT;
  CREATE INDEX m4_deliveries_due ON m4_deliveries(state, next_at);
  ALTER TABLE m3_schedules ADD COLUMN archived_at INTEGER;
  CREATE TABLE m4_legacy_schedules (
    id TEXT PRIMARY KEY REFERENCES m3_schedules(id),
    channel TEXT NOT NULL,
    creator_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE m4_legacy_creates (
    request_key TEXT PRIMARY KEY,
    request_digest TEXT NOT NULL,
    response_json TEXT NOT NULL CHECK (json_valid(response_json))
  ) STRICT;
  `,
  `
  CREATE TABLE security_audit (
    seq INTEGER PRIMARY KEY,
    occurred_at INTEGER NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('http','websocket','feishu','runtime')),
    operation TEXT NOT NULL,
    reason TEXT NOT NULL,
    request_id TEXT,
    run_id TEXT
  ) STRICT;
  `,
  `
  CREATE TABLE m5_agents (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    version INTEGER NOT NULL CHECK (version>=1),
    enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX m5_agents_project ON m5_agents(project_id, created_at);
  CREATE TABLE m5_agent_revisions (
    agent_id TEXT NOT NULL REFERENCES m5_agents(id),
    version INTEGER NOT NULL,
    name TEXT NOT NULL,
    runtime_id TEXT NOT NULL,
    instructions TEXT NOT NULL,
    require_approval INTEGER NOT NULL CHECK (require_approval IN (0,1)),
    PRIMARY KEY (agent_id, version)
  ) STRICT;
  CREATE TABLE m5_session_agents (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id),
    agent_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    FOREIGN KEY (agent_id, version) REFERENCES m5_agent_revisions(agent_id, version)
  ) STRICT;
  `,
  `
  ALTER TABLE m5_agents ADD COLUMN role TEXT NOT NULL DEFAULT 'developer'
    CHECK (role IN ('developer', 'product', 'reviewer'));
  `,
  `
  CREATE TABLE m5_agent_skills (
    agent_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0 AND ordinal < 6),
    name TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('agents', 'claude')),
    blob TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY (agent_id, version, ordinal),
    UNIQUE (agent_id, version, name),
    FOREIGN KEY (agent_id, version) REFERENCES m5_agent_revisions(agent_id, version)
  ) STRICT;
  `,
  `
  CREATE TABLE m5_feishu_channels (
    id TEXT PRIMARY KEY NOT NULL,
    app_id_env TEXT NOT NULL,
    app_secret_env TEXT NOT NULL,
    bot_open_id TEXT,
    enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
    version INTEGER NOT NULL CHECK (version > 0),
    app_key TEXT UNIQUE
  ) STRICT;
  `,
  `
  CREATE TABLE m5_legacy_bot_agents (
    legacy_record_id TEXT NOT NULL REFERENCES legacy_records(id),
    project_id TEXT NOT NULL REFERENCES projects(id),
    agent_id TEXT NOT NULL UNIQUE REFERENCES m5_agents(id),
    request_fingerprint TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (legacy_record_id, project_id)
  ) STRICT;
  `,
  `
  CREATE INDEX tasks_by_session_created ON tasks(session_id, created_at);
  CREATE INDEX events_by_task ON events(task_id, seq);
  `,
  `
  CREATE TABLE m6_teams (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    max_review_rounds INTEGER NOT NULL CHECK (max_review_rounds BETWEEN 1 AND 10),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX m6_teams_project ON m6_teams(project_id, created_at);

  CREATE TABLE m6_team_members (
    team_id TEXT NOT NULL REFERENCES m6_teams(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('product', 'developer', 'reviewer')),
    agent_id TEXT NOT NULL REFERENCES m5_agents(id),
    PRIMARY KEY (team_id, role)
  ) STRICT;

  CREATE TABLE m6_team_runs (
    id TEXT PRIMARY KEY NOT NULL,
    team_id TEXT NOT NULL REFERENCES m6_teams(id),
    project_id TEXT NOT NULL REFERENCES projects(id),
    root_task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
    stage TEXT NOT NULL CHECK (stage IN (
      'planning','plan_confirm','developing','reviewing','acceptance','blocked','completed','cancelled'
    )),
    review_rounds INTEGER NOT NULL DEFAULT 0 CHECK (review_rounds >= 0),
    max_review_rounds INTEGER NOT NULL CHECK (max_review_rounds BETWEEN 1 AND 10),
    request_key TEXT NOT NULL UNIQUE,
    request_fingerprint TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX m6_team_runs_team ON m6_team_runs(team_id, created_at);

  CREATE TABLE m6_team_run_members (
    team_run_id TEXT NOT NULL REFERENCES m6_team_runs(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('product', 'developer', 'reviewer')),
    agent_id TEXT NOT NULL REFERENCES m5_agents(id),
    version INTEGER NOT NULL CHECK (version > 0),
    PRIMARY KEY (team_run_id, role),
    FOREIGN KEY (agent_id, version) REFERENCES m5_agent_revisions(agent_id, version)
  ) STRICT;

  CREATE TABLE m6_team_tasks (
    team_run_id TEXT NOT NULL REFERENCES m6_team_runs(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
    role TEXT NOT NULL CHECK (role IN ('product', 'developer', 'reviewer')),
    round INTEGER NOT NULL DEFAULT 0 CHECK (round >= 0),
    verdict TEXT CHECK (verdict IS NULL OR verdict IN ('approved', 'changes_requested')),
    feedback TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (team_run_id, task_id)
  ) STRICT;
  `,
  `
  ALTER TABLE m6_teams ADD COLUMN auto_rework INTEGER NOT NULL DEFAULT 1 CHECK (auto_rework IN (0, 1));
  ALTER TABLE m6_teams ADD COLUMN require_plan_confirmation INTEGER NOT NULL DEFAULT 1 CHECK (require_plan_confirmation IN (0, 1));
  ALTER TABLE m6_teams ADD COLUMN leader_agent_id TEXT REFERENCES m5_agents(id);

  CREATE TABLE m6_team_members_next (
    team_id TEXT NOT NULL REFERENCES m6_teams(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('product', 'developer', 'reviewer')),
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    agent_id TEXT NOT NULL REFERENCES m5_agents(id),
    PRIMARY KEY (team_id, role, ordinal)
  ) STRICT;
  INSERT INTO m6_team_members_next SELECT team_id, role, 0, agent_id FROM m6_team_members;
  DROP TABLE m6_team_members;
  ALTER TABLE m6_team_members_next RENAME TO m6_team_members;

  ALTER TABLE m6_team_runs ADD COLUMN control TEXT NOT NULL DEFAULT 'running'
    CHECK (control IN ('running', 'paused', 'stopped'));
  ALTER TABLE m6_team_runs ADD COLUMN blocked_reason TEXT;
  ALTER TABLE m6_team_runs ADD COLUMN auto_rework INTEGER NOT NULL DEFAULT 1 CHECK (auto_rework IN (0, 1));
  ALTER TABLE m6_team_runs ADD COLUMN require_plan_confirmation INTEGER NOT NULL DEFAULT 1
    CHECK (require_plan_confirmation IN (0, 1));
  ALTER TABLE m6_team_runs ADD COLUMN leader_agent_id TEXT;
  ALTER TABLE m6_team_runs ADD COLUMN leader_version INTEGER;
  `,
  `
  CREATE TABLE m2_task_dependencies (
    task_id TEXT NOT NULL,
    depends_on_task_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, depends_on_task_id),
    CHECK (task_id <> depends_on_task_id),
    FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id),
    FOREIGN KEY (depends_on_task_id, project_id) REFERENCES tasks(id, project_id)
  ) STRICT;
  CREATE INDEX m2_task_dependencies_by_dependency
    ON m2_task_dependencies(depends_on_task_id, task_id);
  `,
  `
  CREATE TABLE m7_memories (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    source_task_id TEXT REFERENCES tasks(id),
    source_run_id TEXT REFERENCES task_runs(id),
    version INTEGER NOT NULL CHECK (version > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX m7_memories_by_project ON m7_memories(project_id, updated_at DESC, created_at DESC);
  CREATE UNIQUE INDEX m7_memories_source_task ON m7_memories(source_task_id)
    WHERE source_task_id IS NOT NULL;
  `,
  `
  CREATE TABLE m8_outcome_archives (
    task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
    archived_at INTEGER NOT NULL
  ) STRICT;
  `,
  `
  CREATE TABLE m9_workflows (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    active_version_no INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX m9_workflows_by_project ON m9_workflows(project_id, updated_at DESC);

  CREATE TABLE m9_workflow_versions (
    id TEXT PRIMARY KEY NOT NULL,
    workflow_id TEXT NOT NULL REFERENCES m9_workflows(id),
    version_no INTEGER NOT NULL CHECK (version_no > 0),
    graph_json TEXT NOT NULL CHECK (json_valid(graph_json)),
    created_at INTEGER NOT NULL,
    published_at INTEGER,
    UNIQUE (workflow_id, version_no)
  ) STRICT;

  CREATE TABLE m9_workflow_runs (
    id TEXT PRIMARY KEY NOT NULL,
    workflow_id TEXT NOT NULL REFERENCES m9_workflows(id),
    workflow_version_id TEXT NOT NULL REFERENCES m9_workflow_versions(id),
    project_id TEXT NOT NULL REFERENCES projects(id),
    state TEXT NOT NULL CHECK (state IN ('running','completed','failed')),
    trigger_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    UNIQUE (workflow_version_id, trigger_key)
  ) STRICT;
  CREATE INDEX m9_workflow_runs_by_project ON m9_workflow_runs(project_id, created_at DESC);
  CREATE INDEX m9_workflow_runs_by_state ON m9_workflow_runs(state, created_at);

  CREATE TABLE m9_workflow_node_runs (
    id TEXT PRIMARY KEY NOT NULL,
    workflow_run_id TEXT NOT NULL REFERENCES m9_workflow_runs(id),
    node_key TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','waiting_approval','running','succeeded','failed','skipped','cancelled')),
    task_id TEXT REFERENCES tasks(id),
    error TEXT,
    started_at INTEGER,
    ended_at INTEGER,
    UNIQUE (workflow_run_id, node_key)
  ) STRICT;
  `,
  `
  CREATE TABLE m10_creative_inbox (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT REFERENCES projects(id),
    body TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('web')),
    state TEXT NOT NULL CHECK (state IN ('draft', 'converted')),
    converted_task_id TEXT REFERENCES tasks(id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK ((state = 'converted' AND converted_task_id IS NOT NULL)
      OR (state = 'draft' AND converted_task_id IS NULL))
  ) STRICT;
  CREATE INDEX m10_creative_inbox_by_state ON m10_creative_inbox(state, created_at DESC);
  `,
  `
  CREATE TABLE m11_device_pairing_codes (
    code_hash TEXT PRIMARY KEY NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  ) STRICT;

  CREATE TABLE m11_devices (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('stackchan','remote','simulator')),
    firmware TEXT NOT NULL,
    capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
    state TEXT NOT NULL CHECK (state IN ('pending','confirmed','active','revoked')),
    claim_hash TEXT,
    token_hash TEXT,
    created_at INTEGER NOT NULL,
    confirmed_at INTEGER,
    claimed_at INTEGER,
    last_seen_at INTEGER,
    revoked_at INTEGER
  ) STRICT;
  CREATE INDEX m11_devices_by_state ON m11_devices(state, created_at DESC);
  CREATE UNIQUE INDEX m11_devices_by_token ON m11_devices(token_hash) WHERE token_hash IS NOT NULL;
  `,
  `
  CREATE TABLE m12_briefing_schedule (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    time_of_day TEXT NOT NULL CHECK (time_of_day GLOB '[0-2][0-9]:[0-5][0-9]'),
    last_generated_date TEXT,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE m12_briefings (
    date TEXT PRIMARY KEY NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
    generated_at INTEGER NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
    content_json TEXT NOT NULL CHECK (json_valid(content_json))
  ) STRICT;
  CREATE INDEX m12_briefings_by_generated ON m12_briefings(generated_at DESC);
  `,
];

export const SCHEMA_VERSION = migrations.length;

export function readSchemaVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version);
}

export function assertStorageIdentity(db: DatabaseSync): void {
  if (db.prepare('PRAGMA application_id').get()?.application_id !== APPLICATION_ID) {
    throw new Error('这不是 Agent OS 2.0 数据库');
  }
}

const schemaByVersion = new Map<number, string[]>();
const schemaObjects = "SELECT name, type, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY name";

export function assertStorageSchema(db: DatabaseSync): number {
  assertStorageIdentity(db);
  const version = readSchemaVersion(db);
  if (!Number.isInteger(version) || version < 1 || version > SCHEMA_VERSION) {
    throw new Error(`不支持的 SQLite schema 版本：${version}`);
  }
  let expected = schemaByVersion.get(version);
  if (!expected) {
    const reference = new DatabaseSync(':memory:');
    try {
      for (const migration of migrations.slice(0, version)) reference.exec(migration);
      expected = reference.prepare(schemaObjects).all().map((row) => JSON.stringify(row));
      schemaByVersion.set(version, expected);
    } finally {
      reference.close();
    }
  }
  const actual = new Set(db.prepare(schemaObjects).all().map((row) => JSON.stringify(row)));
  if (expected.some((definition) => !actual.has(definition))) {
    throw new Error(`SQLite schema 版本 ${version} 缺少或改动了必需的表或索引`);
  }
  return version;
}

export function migrateSchema(db: DatabaseSync): void {
  const current = readSchemaVersion(db);
  if (!Number.isInteger(current) || current < 0 || current > SCHEMA_VERSION) {
    throw new Error(`不支持的 SQLite schema 版本：${current}`);
  }
  if (current === 0) {
    const existing = db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    const identity = db.prepare('PRAGMA application_id').get()?.application_id;
    if (existing || identity !== 0) throw new Error('拒绝初始化其他应用的 SQLite 数据库');
  } else {
    assertStorageSchema(db);
  }
  if (current === SCHEMA_VERSION) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (let version = current; version < SCHEMA_VERSION; version += 1) {
      db.exec(migrations[version]);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    }
    db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
