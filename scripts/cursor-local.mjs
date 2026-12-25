import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const authBackupMarker = '.codex-auth-switcher-cursor-auth-backup';
const localAccountEmail = 'cursor@ai.com';
// Keep the same synthetic session shape as cursor-byok's local account
// service. Its HTTPS proxy uses the subject to decide whether auth/profile
// requests can be answered locally instead of going to Cursor's servers.
const localAuthToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJlbWFpbCI6ImN1cnNvckBhaS5jb20iLCJleHAiOjQwNzA5MDg4MDAsImlzcyI6ImN1cnNvci1jbGllbnQiLCJzY29wZSI6Im9wZW5pZCBwcm9maWxlIGVtYWlsIiwic3ViIjoiY3Vyc29yLWxvY2FsLXVzZXIiLCJ0eXBlIjoic2Vzc2lvbiJ9.cursor-local-user';
const sqliteHeader = Buffer.from('SQLite format 3\0', 'latin1');

export function cursorStateDatabase(platform = process.platform, env = process.env, home = os.homedir()) {
    if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

export function localCursorAuthValues() {
    return {
        'cursorAuth/accessToken': localAuthToken,
        'cursorAuth/cachedEmail': localAccountEmail,
        'cursorAuth/cachedSignUpType': 'Google',
        'cursorAuth/refreshToken': localAuthToken,
        'cursorAuth/stripeMembershipAuthId': 'cursor-local-user',
        'cursorAuth/stripeMembershipType': 'ultra',
        'cursorAuth/stripeSubscriptionStatus': 'active'
    };
}

// 直接使用 Node 内置 SQLite 原地读写 Cursor 状态库，避免 sql.js 把数 GB 的
// state.vscdb 整库读入内存（fs.readFile 上限 2 GiB）。
function openStateDatabase(file, { readOnly = false } = {}) {
    let sqlite;
    try {
        sqlite = require('node:sqlite');
    } catch {
        throw new Error('当前运行环境不支持内置 SQLite（需要 Node.js 22.5+ / Electron 39+），无法安全读写 Cursor 状态库。');
    }
    const db = new sqlite.DatabaseSync(file, { readOnly });
    db.exec('PRAGMA busy_timeout = 5000');
    return db;
}

async function readPrefix(file, length) {
    const handle = await fs.open(file, 'r');
    try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, 0);
        return buffer.subarray(0, bytesRead);
    } finally { await handle.close(); }
}

async function isLegacyBackup(file, stat) {
    if (!stat || stat.size === 0) return true;
    if (stat.size < sqliteHeader.length) return false;
    return (await readPrefix(file, sqliteHeader.length)).equals(sqliteHeader);
}

// 旧版本整库备份可能还留在磁盘上；仅当库内已写入接管令牌时才视为有效备份。
async function stateContainsInjectedAuth(file) {
    if (!(await fs.stat(file).catch(() => null))) return false;
    const db = openStateDatabase(file, { readOnly: true });
    try {
        const row = db.prepare("SELECT value FROM ItemTable WHERE key = 'cursorAuth/accessToken'").get();
        return Boolean(row) && String(row.value) === localAuthToken;
    } catch {
        return false;
    } finally { db.close(); }
}

function encodeSnapshotValue(row) {
    if (row.type === 'blob') return { exists: true, type: 'blob', value: Buffer.from(row.value).toString('base64') };
    if (row.type === 'text') return { exists: true, type: 'text', value: String(row.value) };
    if (row.type === 'integer' || row.type === 'real') return { exists: true, type: row.type, value: Number(row.value) };
    return { exists: true, type: 'null', value: null };
}

function decodeSnapshotValue(saved) {
    if (saved.type === 'blob') return Buffer.from(String(saved.value || ''), 'base64');
    if (saved.type === 'null') return null;
    return saved.value;
}

// 只记录 7 个 cursorAuth 键的旧值/是否存在，替代整库复制（4.2 GiB 库也不会再翻倍）。
async function captureAuthSnapshot(file) {
    const existed = Boolean(await fs.stat(file).catch(() => null));
    const snapshot = { version: 1, existed, tableExisted: false, values: {} };
    if (!existed) return snapshot;
    const db = openStateDatabase(file, { readOnly: true });
    try {
        const table = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'ItemTable'").get();
        if (!table) return snapshot;
        snapshot.tableExisted = true;
        const select = db.prepare('SELECT key, value, typeof(value) AS type FROM ItemTable WHERE key = ?');
        for (const key of Object.keys(localCursorAuthValues())) {
            const row = select.get(key);
            snapshot.values[key] = row ? encodeSnapshotValue(row) : { exists: false };
        }
    } finally { db.close(); }
    return snapshot;
}

async function removeSqliteSidecars(file) {
    await Promise.all(['-wal', '-shm'].map(suffix => fs.rm(`${file}${suffix}`, { force: true })));
}

export async function injectCursorAuthState(file = cursorStateDatabase()) {
    const backup = `${file}${authBackupMarker}`;
    await fs.mkdir(path.dirname(file), { recursive: true });
    const existing = await fs.stat(backup).catch(() => null);
    // 已是新版本键值快照则保留；旧版整库备份仅在确实记录了接管前状态时保留，
    // 否则（例如上次失败残留）替换成轻量快照。
    const keepExisting = existing && !(await isLegacyBackup(backup, existing) && !(await stateContainsInjectedAuth(file)));
    if (!keepExisting) {
        if (existing) await fs.rm(backup, { force: true });
        await fs.writeFile(backup, JSON.stringify(await captureAuthSnapshot(file)), 'utf8');
    }
    const db = openStateDatabase(file);
    try {
        db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
        db.exec('BEGIN IMMEDIATE');
        try {
            const statement = db.prepare('INSERT OR REPLACE INTO ItemTable(key, value) VALUES (?, ?)');
            for (const [key, value] of Object.entries(localCursorAuthValues())) statement.run(key, value);
            db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
    } finally { db.close(); }
    return { ok: true, file, backup, email: localAccountEmail };
}

export async function restoreCursorAuthState(file = cursorStateDatabase()) {
    const backup = `${file}${authBackupMarker}`;
    const stat = await fs.stat(backup).catch(() => null);
    if (!stat) return { ok: true, restored: false, file };
    // 只有当前库确实带有本工具的注入令牌才恢复：应用退出时也会调用本函数，
    // 若失败残留的旧备份在用户正常登录态下被恢复，会覆盖真实凭据甚至破坏运行中的库。
    if (!(await stateContainsInjectedAuth(file))) {
        return { ok: true, restored: false, skipped: true, file };
    }
    const legacy = await isLegacyBackup(backup, stat);
    // 旧版整库备份（含 0 字节的“库原本不存在”标记）只读取其中的 7 个键快照，
    // 不再整文件覆盖主库，避免 Cursor 运行时复制 WAL 模式数据库造成损坏。
    const snapshot = legacy
        ? (stat.size === 0 ? { existed: false, tableExisted: false, values: {} } : await captureAuthSnapshot(backup))
        : JSON.parse(await fs.readFile(backup, 'utf8'));
    if (!snapshot.existed) {
        await fs.rm(file, { force: true });
        await removeSqliteSidecars(file);
        await fs.rm(backup, { force: true });
        return { ok: true, restored: true, file };
    }
    const db = openStateDatabase(file);
    try {
        db.exec('BEGIN IMMEDIATE');
        try {
            if (!snapshot.tableExisted) db.exec('DROP TABLE IF EXISTS ItemTable');
            else {
                db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
                for (const [key, saved] of Object.entries(snapshot.values || {})) {
                    if (!saved || !saved.exists) db.prepare('DELETE FROM ItemTable WHERE key = ?').run(key);
                    else db.prepare('INSERT OR REPLACE INTO ItemTable(key, value) VALUES (?, ?)').run(key, decodeSnapshotValue(saved));
                }
            }
            db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
    } finally { db.close(); }
    await fs.rm(backup, { force: true });
    return { ok: true, restored: true, file };
}
