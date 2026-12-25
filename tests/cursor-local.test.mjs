import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cursorStateDatabase, injectCursorAuthState, localCursorAuthValues, restoreCursorAuthState } from '../scripts/cursor-local.mjs';

const marker = '.codex-auth-switcher-cursor-auth-backup';

async function createState(file, seed) {
    const db = new DatabaseSync(file);
    try {
        db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
        const statement = db.prepare('INSERT INTO ItemTable(key, value) VALUES (?, ?)');
        for (const [key, value] of seed) statement.run(key, value);
    } finally { db.close(); }
}

function dump(file) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return Object.fromEntries(db.prepare('SELECT key, value, typeof(value) AS type FROM ItemTable').all().map(row => [row.key, { type: row.type, value: row.value }]));
    } finally { db.close(); }
}

function text(file, key) {
    const row = dump(file)[key];
    return row ? String(row.value) : undefined;
}

test('Cursor auth injection keeps a small key snapshot and restores previous values and types', async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-local-snapshot-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'state.vscdb');
    const blob = Buffer.from('blob-original');
    await createState(file, [
        ['unrelated/key', 'preserved'],
        ['cursorAuth/accessToken', 'old-access-token'],
        ['cursorAuth/cachedEmail', 'old@example.com'],
        ['cursorAuth/stripeMembershipType', blob]
    ]);
    const result = await injectCursorAuthState(file);
    assert.equal(result.email, 'cursor@ai.com');
    assert.equal(text(file, 'unrelated/key'), 'preserved');
    for (const [key, value] of Object.entries(localCursorAuthValues())) assert.equal(text(file, key), value);

    const backupFile = `${file}${marker}`;
    const backup = JSON.parse(await readFile(backupFile, 'utf8'));
    assert.equal(backup.version, 1);
    assert.equal(backup.existed, true);
    assert.equal(backup.tableExisted, true);
    assert.equal(backup.values['cursorAuth/accessToken'].value, 'old-access-token');
    assert.equal(backup.values['cursorAuth/refreshToken'].exists, false);
    assert.equal(backup.values['cursorAuth/stripeMembershipType'].type, 'blob');
    assert.ok((await stat(backupFile)).size < 4096);

    assert.equal((await restoreCursorAuthState(file)).restored, true);
    const restored = dump(file);
    assert.equal(String(restored['unrelated/key'].value), 'preserved');
    assert.equal(String(restored['cursorAuth/accessToken'].value), 'old-access-token');
    assert.equal(String(restored['cursorAuth/cachedEmail'].value), 'old@example.com');
    assert.equal(restored['cursorAuth/stripeMembershipType'].type, 'blob');
    assert.ok(Buffer.from(restored['cursorAuth/stripeMembershipType'].value).equals(blob));
    assert.equal(restored['cursorAuth/refreshToken'], undefined);
    await assert.rejects(stat(backupFile), { code: 'ENOENT' });
});

test('Cursor auth restore reads legacy full-file backups as key snapshots without replacing the live database', async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-local-legacy-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'state.vscdb');
    await createState(file, [['cursorAuth/accessToken', 'legacy-original'], ['unrelated/key', 'keep']]);
    const backupFile = `${file}${marker}`;
    await writeFile(backupFile, await readFile(file));
    // 模拟旧版本注入后：主库带有本工具的本地令牌。
    const db = new DatabaseSync(file);
    try {
        db.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run(localCursorAuthValues()['cursorAuth/accessToken'], 'cursorAuth/accessToken');
    } finally { db.close(); }
    const statsBefore = await stat(file);
    const result = await restoreCursorAuthState(file);
    assert.equal(result.restored, true);
    assert.equal(text(file, 'cursorAuth/accessToken'), 'legacy-original');
    assert.equal(text(file, 'unrelated/key'), 'keep');
    assert.equal((await stat(file)).ino, statsBefore.ino, '主库文件不应被整文件替换');
    await assert.rejects(stat(backupFile), { code: 'ENOENT' });
});

test('Cursor auth restore skips when the database has no injected token and keeps the backup untouched', async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-local-skip-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'state.vscdb');
    await createState(file, [['cursorAuth/accessToken', 'real-user-token'], ['unrelated/key', 'keep']]);
    const backupFile = `${file}${marker}`;
    await writeFile(backupFile, await readFile(file));
    const result = await restoreCursorAuthState(file);
    assert.equal(result.restored, false);
    assert.equal(result.skipped, true);
    assert.equal(text(file, 'cursorAuth/accessToken'), 'real-user-token');
    assert.ok((await stat(backupFile)).size > 0);
});

test('Stale legacy backup is replaced by a lightweight snapshot before injection', async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-local-stale-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'state.vscdb');
    await createState(file, [['cursorAuth/accessToken', 'never-injected'], ['cursorAuth/cachedEmail', 'user@example.com']]);
    const backupFile = `${file}${marker}`;
    await writeFile(backupFile, await readFile(file));
    await injectCursorAuthState(file);
    const backupText = await readFile(backupFile, 'utf8');
    assert.ok(backupText.startsWith('{'));
    assert.equal(JSON.parse(backupText).values['cursorAuth/accessToken'].value, 'never-injected');
    await restoreCursorAuthState(file);
    assert.equal(text(file, 'cursorAuth/accessToken'), 'never-injected');
    assert.equal(text(file, 'cursorAuth/cachedEmail'), 'user@example.com');
    assert.equal(dump(file)['cursorAuth/stripeMembershipType'], undefined);
});

test('Cursor auth injection creates a missing state database and restore removes it', async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-local-missing-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'nested', 'state.vscdb');
    await injectCursorAuthState(file);
    assert.equal(text(file, 'cursorAuth/cachedEmail'), 'cursor@ai.com');
    const backup = JSON.parse(await readFile(`${file}${marker}`, 'utf8'));
    assert.equal(backup.existed, false);
    assert.equal(backup.tableExisted, false);
    assert.equal((await restoreCursorAuthState(file)).restored, true);
    await assert.rejects(stat(file), { code: 'ENOENT' });
    await assert.rejects(stat(`${file}${marker}`), { code: 'ENOENT' });
});

test('Cursor state database path matches platform conventions', () => {
    assert.equal(cursorStateDatabase('darwin', {}, '/Users/demo'), '/Users/demo/Library/Application Support/Cursor/User/globalStorage/state.vscdb');
    assert.equal(cursorStateDatabase('win32', { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }, 'C:\\Users\\demo'), path.join('C:\\Users\\demo\\AppData\\Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
});
