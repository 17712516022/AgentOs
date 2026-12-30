import { createHash } from 'node:crypto';
import { constants, createReadStream, mkdirSync, renameSync, rmdirSync } from 'node:fs';
import {
  chmod, copyFile, lstat, mkdtemp, readFile, rm, writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { DATABASE_FILE, RESTORE_MARKER, verifyDatabase, type StorageDatabase } from './database.js';
import { assertStorageIdentity, readSchemaVersion, SCHEMA_VERSION } from './migrations.js';

const MANIFEST_FILE = 'manifest.json';
const Manifest = z.object({
  format: z.literal(1),
  schemaVersion: z.number().int().positive().max(SCHEMA_VERSION),
  createdAt: z.iso.datetime(),
  database: z.object({
    file: z.literal(DATABASE_FILE),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  excluded: z.array(z.string()),
  fileAssets: z.array(z.object({ id: z.string(), kind: z.string(), ref: z.string() })).optional(),
});

type Manifest = z.infer<typeof Manifest>;

export async function checksum(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function verifySnapshot(path: string, version: number): NonNullable<Manifest['fileAssets']> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assertStorageIdentity(db);
    if (readSchemaVersion(db) !== version) throw new Error('快照 schema 版本与清单不符');
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'wal') {
      throw new Error('快照必须能脱离 WAL 独立使用');
    }
    verifyDatabase(db);
    const artifacts = db.prepare('SELECT id, kind, ref FROM artifacts ORDER BY id').all();
    const attachments = version >= 2 ? db.prepare(`
      SELECT id, kind, json_extract(payload_json, '$.relativePath') AS ref
      FROM legacy_records WHERE kind = 'attachment' ORDER BY id
    `).all() : [];
    return z.array(z.object({ id: z.string(), kind: z.string(), ref: z.string() }))
      .parse([...artifacts, ...attachments]);
  } finally {
    db.close();
  }
}

export async function publishVerifiedDirectory<T>(destination: string, prepare: (staging: string) => Promise<T>): Promise<T> {
  const staging = await mkdtemp(join(dirname(destination), '.agentos-snapshot-'));
  let published = false;
  try {
    const result = await prepare(staging);
    // Reserve the name without replacing an existing directory. A concurrent writer
    // that populates the reserved directory makes rename fail rather than overwrite data.
    mkdirSync(destination, { mode: 0o700 });
    // Windows cannot rename a directory over an existing reservation directory, even if
    // it is empty. Remove the empty reservation first; rename itself still refuses to
    // replace anything another writer created in the meantime.
    if (process.platform === 'win32') rmdirSync(destination);
    try {
      renameSync(staging, destination);
      published = true;
    } catch (error) {
      try { rmdirSync(destination); } catch { /* Keep anything added by another process. */ }
      throw error;
    }
    return result;
  } finally {
    if (!published) await rm(staging, { recursive: true, force: true });
  }
}

export async function createBackup(storage: Pick<StorageDatabase, 'db'>, destination: string): Promise<Manifest> {
  assertStorageIdentity(storage.db);
  return publishVerifiedDirectory(destination, async (staging) => {
    const snapshot = join(staging, DATABASE_FILE);
    await writeFile(snapshot, '', { flag: 'wx', mode: 0o600 });
    await backup(storage.db, snapshot);
    await chmod(snapshot, 0o600);
    const copy = new DatabaseSync(snapshot);
    try {
      if (copy.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
        throw new Error('无法生成不依赖 WAL 的独立快照');
      }
    } finally {
      copy.close();
    }
    const schemaVersion = readSchemaVersion(storage.db);
    const fileAssets = verifySnapshot(snapshot, schemaVersion);
    const manifest: Manifest = {
      format: 1,
      schemaVersion,
      createdAt: new Date().toISOString(),
      database: { file: DATABASE_FILE, sha256: await checksum(snapshot) },
      excluded: ['项目源码', '原生 CLI 会话', '附件原件', '日志原件', '凭证'],
      fileAssets,
    };
    await writeFile(join(staging, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    return manifest;
  });
}

async function requireRegularFile(path: string): Promise<void> {
  if (!(await lstat(path)).isFile()) throw new Error('备份文件必须是普通文件');
}

export async function readBackupManifest(source: string): Promise<Manifest> {
  const manifestFile = join(source, MANIFEST_FILE);
  await requireRegularFile(manifestFile);
  return Manifest.parse(JSON.parse(await readFile(manifestFile, 'utf8')));
}

export async function restoreBackup(source: string, destination: string): Promise<Manifest> {
  const input = join(source, DATABASE_FILE);
  await requireRegularFile(input);
  const manifest = await readBackupManifest(source);

  return publishVerifiedDirectory(destination, async (staging) => {
    const output = join(staging, DATABASE_FILE);
    await copyFile(input, output, constants.COPYFILE_EXCL);
    await chmod(output, 0o600);
    if (await checksum(output) !== manifest.database.sha256) {
      throw new Error('备份数据库校验和不匹配');
    }
    const fileAssets = verifySnapshot(output, manifest.schemaVersion);
    if (manifest.fileAssets && JSON.stringify(manifest.fileAssets) !== JSON.stringify(fileAssets)) {
      throw new Error('备份文件资产清单与数据库不一致');
    }
    await writeFile(join(staging, RESTORE_MARKER),
      JSON.stringify({ restoredAt: new Date().toISOString() }) + '\n', { flag: 'wx', mode: 0o600 });
    return manifest;
  });
}
