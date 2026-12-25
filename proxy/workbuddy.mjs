// WorkBuddy 账号：授权文件识别、模型清单、ck_ API Key 铸造缓存与 OAuth 令牌刷新。
//
// 授权文件（放进代理的授权目录，任意文件名，推荐 *.workbuddy.json）：
//   { "accessToken": "...", "refreshToken": "..." }                      // 会话令牌原文
//   { "provider": "workbuddy", "tokens": { "access_token": "...", "refresh_token": "..." }, "model": "hy4flash-free" }
// accessToken 约 28 天、refreshToken 约 30 天；用 accessToken 调 /v2/api-keys 铸造 ck_ Key（免费账号 24h），
// ck_ Key 过期前自动重铸；accessToken 临近过期时用 Keycloak refresh_token 刷新。
import { promises as fs } from 'node:fs';
import { createDecipheriv } from 'node:crypto';
import path from 'node:path';
import { ProxyError, readJSON, writeJSON } from './storage.mjs';
import { workbuddyModels } from './workbuddy-models.mjs';

export const workBuddyBase = 'https://www.workbuddy.cn';
export const workBuddyMintPath = '/v2/api-keys';
export const workBuddyChatPath = '/v2/chat/completions';
export const workBuddyCreditsPath = '/billing/meter/get-user-resource-summary';
export const workBuddyRefreshPath = '/auth-v2/realms/copilot/protocol/openid-connect/token';
export const workBuddyAppVersion = '5.13.2';
export const workBuddyKeyName = 'codex-auth-switcher';
export const workBuddyKeyTtlSeconds = 86400;
export const workBuddyRefreshWindowSeconds = 86400;
// ck_ Key 有效期最长 24 小时（更长有效期需付费订阅，上游 403/12602 拒绝）。
// 定时刷新 6 小时一轮，剩余不足 18 小时即重铸：每轮刷新都会换新，Key 始终保留 18~24 小时。
export const workBuddyKeyRefreshWindowSeconds = 18 * 3600;
export const workbuddySuffix = '.workbuddy.json';
export const workBuddyDefaultModel = 'hy4flash-free';

// 产品配置里存在、但未收录进模型模板的 API 模型 ID（来自桌面端产品配置的模型清单）。
const extraModelIds = ['hy4', 'deepseek-v4-flash', 'deepseek-v4-flash-ioa', 'gemini-2.5-flash',
    'gemini-3.0-flash', 'gemini-3.1-flash-lite', 'gemini-3.5-flash', 'glm-5.3-flash-ioa', 'glm-5.3-flashx',
    'hy4-flash-free-trial-202611', 'hy4-preview-ctrl', 'hy4-preview-exp', 'hy4-preview-ioa',
    'hy4preview-exp1', 'hy4preview-exp2'];

let catalogCache;
export function workBuddyModelList() {
    if (!catalogCache) {
        const seen = new Set();
        const models = [];
        for (const model of workbuddyModels) {
            seen.add(model.slug);
            models.push({ id: model.slug, name: model.display_name, description: model.description,
                context_window: model.context_window, max_context_window: model.max_context_window,
                supports_images: Boolean(model.supports_images), supports_tools: Boolean(model.supports_tools) });
        }
        for (const id of extraModelIds) {
            if (seen.has(id)) continue;
            seen.add(id);
            models.push({ id, name: id, description: '' });
        }
        catalogCache = models;
    }
    return catalogCache;
}

export function workBuddyModelIds() { return workBuddyModelList().map(model => model.id); }

export function normalizeWorkBuddyModel(value) {
    const model = typeof value === 'string' ? value.trim() : '';
    if (!model) return workBuddyDefaultModel;
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.:/-]{0,199}$/.test(model)) {
        throw new ProxyError('WorkBuddy 模型名称无效。', 'invalid_workbuddy_model', 400);
    }
    if (!workBuddyModelIds().includes(model)) {
        throw new ProxyError('该模型不在 WorkBuddy 支持的模型清单中。', 'unsupported_workbuddy_model', 400);
    }
    return model;
}

function decodeClaims(token) {
    try { return JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8')) || {}; }
    catch { return {}; }
}

export function workBuddyTokens(record) {
    const tokens = record && typeof record.tokens === 'object' && record.tokens ? record.tokens : {};
    const access = record?.accessToken ?? record?.access_token ?? tokens.access_token;
    const refresh = record?.refreshToken ?? record?.refresh_token ?? tokens.refresh_token;
    return { access_token: typeof access === 'string' ? access : '', refresh_token: typeof refresh === 'string' ? refresh : '' };
}

// 通过 JWT 签发者识别 WorkBuddy 会话令牌（iss 为 WorkBuddy Keycloak realm），
// 用于区分 files 中形如 ChatGPT auth.json 的 tokens.* 结构。
function isWorkBuddyIssuer(token) {
    const issuer = decodeClaims(token).iss;
    return typeof issuer === 'string' && /^https?:\/\/(www\.)?workbuddy\.cn\/auth\/realms\//i.test(issuer);
}

// 按内容智能识别 WorkBuddy 授权文件，不依赖文件名与 provider 标记：
//   - 显式 provider: "workbuddy"；
//   - 原始提取文件 {accessToken, refreshToken}（驼峰/下划线均可，任意文件名）；
//   - tokens.access_token / tokens.refresh_token 且 JWT 由 WorkBuddy 签发（未被钉死为其他 provider）。
export function isWorkBuddy(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
    if (record.provider === 'workbuddy') return true;
    if (record.provider) return false;
    if (typeof record.accessToken === 'string' && typeof record.refreshToken === 'string') return true;
    if (typeof record.access_token === 'string' && typeof record.refresh_token === 'string') return true;
    const tokens = workBuddyTokens(record);
    if (!tokens.access_token || !tokens.refresh_token) return false;
    if (record.OPENAI_API_KEY || record.DEEPSEEK_API_KEY || record.api_key) return false;
    return isWorkBuddyIssuer(tokens.access_token) || isWorkBuddyIssuer(tokens.refresh_token);
}

// WorkBuddy 桌面端加密授权文件（~/workbuddy/auth/workbuddy-desktop.info）：
// 令牌字段带 $wbEncrypted envelope，无法脱离 WorkBuddy 运行时解密；这里只识别并读取明文元数据。
export function isWorkBuddyDesktopInfo(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const auth = raw.auth;
    if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return false;
    const encrypted = value => Boolean(value) && typeof value === 'object' &&
        (value.$wbEncrypted === 1 || typeof value.envelope === 'string');
    return encrypted(auth.accessToken) && encrypted(auth.refreshToken);
}

export function workBuddyDesktopSummary(raw) {
    const auth = raw?.auth && typeof raw.auth === 'object' ? raw.auth : {};
    const account = raw?.account && typeof raw.account === 'object' ? raw.account : {};
    const toSeconds = value => {
        const ms = Number(value);
        return Number.isFinite(ms) && ms > 0 ? Math.floor((ms > 1e12 ? ms : ms * 1000) / 1000) : null;
    };
    return { uid: typeof account.uid === 'string' ? account.uid : '',
        loginMethod: typeof account.loginMethod === 'string' ? account.loginMethod : '',
        domain: typeof auth.domain === 'string' ? auth.domain : '',
        accessTokenExpiresAt: toSeconds(auth.expiresAt),
        refreshTokenExpiresAt: toSeconds(auth.refreshExpiresAt) };
}

// WorkBuddy 桌面端字段加密：AES-256-GCM，AAD 绑定 "WB-AAD\0" + framing("WBEV1") + suite + keyId。
function desktopAad(keyId, suite) {
    const lenPref = value => {
        const bytes = Buffer.from(value, 'utf8');
        const header = Buffer.alloc(4);
        header.writeUInt32BE(bytes.length, 0);
        return Buffer.concat([header, bytes]);
    };
    const suiteBytes = Buffer.alloc(4);
    suiteBytes.writeUInt32BE(suite, 0);
    return Buffer.concat([Buffer.from('WB-AAD\0', 'ascii'), Buffer.from([1]), lenPref('WBEV1'), lenPref('sym-v1'),
        suiteBytes, lenPref(keyId), Buffer.from([2]), Buffer.from([0, 0])]);
}

function decryptDesktopEnvelope(value, key) {
    const encoded = typeof value === 'string' ? value : value?.envelope;
    if (typeof encoded !== 'string' || !encoded) return null;
    try {
        const envelope = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
        if (!envelope || envelope.suite !== 1 || typeof envelope.keyId !== 'string') return null;
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64'), { authTagLength: 16 });
        decipher.setAAD(desktopAad(envelope.keyId, envelope.suite));
        decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8');
    } catch { return null; }
}

// 解析 at-rest 密钥（32 字节）：支持 64 位十六进制、44 位 Base64 或原始 32 字节二进制。
export function parseWorkBuddyAtRestKey(value) {
    if (Buffer.isBuffer(value)) return value.length === 32 ? value : null;
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, 'hex');
    const decoded = Buffer.from(text, 'base64');
    return decoded.length === 32 ? decoded : null;
}

// 依次从环境变量与候选文件加载 at-rest 密钥；文件不存在或格式不对时返回 null。
export async function loadWorkBuddyAtRestKey(candidates = [], envValue = process.env.WORKBUDDY_ATREST_KEY) {
    const fromEnv = parseWorkBuddyAtRestKey(envValue);
    if (fromEnv) return fromEnv;
    for (const candidate of candidates) {
        if (!candidate) continue;
        try {
            const content = await fs.readFile(candidate);
            const key = content.length === 32 ? content : parseWorkBuddyAtRestKey(content.toString('utf8'));
            if (key) return key;
        } catch { /* 候选密钥文件不存在或不可读时继续尝试下一个。 */ }
    }
    return null;
}

// 解密 WorkBuddy 桌面端授权文件中的 accessToken / refreshToken；密钥不匹配或数据损坏时返回 null。
export function decryptWorkBuddyDesktopInfo(raw, key) {
    if (!key || !isWorkBuddyDesktopInfo(raw)) return null;
    const accessToken = decryptDesktopEnvelope(raw.auth.accessToken, key);
    const refreshToken = decryptDesktopEnvelope(raw.auth.refreshToken, key);
    if (!accessToken || !refreshToken) return null;
    return { access_token: accessToken, refresh_token: refreshToken };
}

// 桌面端加密文件同步出的账号文件名：xxx.info -> xxx.workbuddy.json；已是 .json 的副本原地规范化。
export function workBuddyDesktopAccountName(sourceName) {
    const base = String(sourceName || '').replace(/\.(info|json)$/i, '').trim() || 'workbuddy';
    return sourceName.endsWith('.json') ? sourceName : `${base}${workbuddySuffix}`;
}

// 把桌面端解密得到的令牌同步为可代理账号文件：令牌未变化时不写盘；令牌轮换时保留模型并丢弃旧 ck_ Key。
export async function syncWorkBuddyDesktopAccount(authDirectory, sourceName, tokens) {
    const targetName = workBuddyDesktopAccountName(sourceName);
    const targetPath = path.join(authDirectory, targetName);
    const existing = await readJSON(targetPath).catch(() => null);
    const same = existing && isWorkBuddy(existing) &&
        existing.tokens?.access_token === tokens.access_token && existing.tokens?.refresh_token === tokens.refresh_token;
    if (same) return targetName;
    const base = existing && isWorkBuddy(existing) ? { ...existing } : {};
    const sameAccess = existing && isWorkBuddy(existing) && existing.tokens?.access_token === tokens.access_token;
    if (!sameAccess) delete base.workbuddy_key;
    const next = normalizeWorkBuddyRecord({ ...base, provider: 'workbuddy', tokens, model: normalizeWorkBuddyModel(base.model) });
    next.updated_at = new Date().toISOString();
    await writeJSON(targetPath, next);
    return targetName;
}

export function workBuddySettings(record) {
    const tokens = workBuddyTokens(record);
    if (!tokens.access_token || !tokens.refresh_token) {
        throw new ProxyError('WorkBuddy 授权文件缺少 accessToken 或 refreshToken。', 'invalid_workbuddy_auth', 400);
    }
    return { provider: 'workbuddy', model: normalizeWorkBuddyModel(record?.model) };
}

export function workBuddyProfile(record) {
    const claims = decodeClaims(workBuddyTokens(record).access_token);
    return { uid: typeof claims.sub === 'string' ? claims.sub : '', nickname: typeof claims.nickname === 'string' ? claims.nickname : '',
        phone: typeof claims.preferred_username === 'string' ? claims.preferred_username : '',
        loginMethod: typeof claims.login_method === 'string' ? claims.login_method : '' };
}

export function workBuddyExpiry(record) {
    const tokens = workBuddyTokens(record);
    const cached = record?.workbuddy_key && typeof record.workbuddy_key === 'object' ? record.workbuddy_key : null;
    const keyExpires = cached && Number.isFinite(Number(cached.expires_ts)) ? Number(cached.expires_ts) : 0;
    return { accessTokenExpiresAt: decodeClaims(tokens.access_token).exp || null,
        refreshTokenExpiresAt: decodeClaims(tokens.refresh_token).exp || null,
        keyExpiresAt: keyExpires || null };
}

// 规范化写回账号文件：保留原始附加字段，统一令牌结构，去掉旧的驼峰副本，避免后续读到过期令牌。
export function normalizeWorkBuddyRecord(record, { model } = {}) {
    const tokens = workBuddyTokens(record);
    if (!tokens.access_token || !tokens.refresh_token) {
        throw new ProxyError('WorkBuddy 授权文件缺少 accessToken 或 refreshToken。', 'invalid_workbuddy_auth', 400);
    }
    const next = { ...record, provider: 'workbuddy',
        tokens: { access_token: tokens.access_token, refresh_token: tokens.refresh_token },
        model: normalizeWorkBuddyModel(model ?? record?.model) };
    delete next.accessToken; delete next.access_token; delete next.refreshToken; delete next.refresh_token;
    return next;
}

function productHeaders(token, extra = {}) {
    return { 'X-IDE-Type': 'WorkBuddy', 'X-IDE-Name': 'WorkBuddy', 'X-IDE-Version': workBuddyAppVersion,
        'X-Product': 'SaaS', 'X-Product-Version': workBuddyAppVersion,
        'User-Agent': `WorkBuddy/${workBuddyAppVersion}`, Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra };
}

function expirySeconds(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
    if (typeof value === 'string' && value) {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
    }
    return 0;
}

async function readResponseJSON(response) {
    try { return await response.json(); } catch { return {}; }
}

// 用会话 accessToken 铸造 ck_ Key（与官网「个人 API Key」同格式，免费账号最长 86400 秒）。
export async function mintWorkBuddyKey(accessToken, fetchUpstream, { signal } = {}) {
    const response = await fetchUpstream(`${workBuddyBase}${workBuddyMintPath}`, {
        method: 'POST', redirect: 'manual', signal: signal || AbortSignal.timeout(20000),
        headers: productHeaders(accessToken, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: workBuddyKeyName, expire_in_seconds: workBuddyKeyTtlSeconds, temporary: false }),
    });
    const payload = await readResponseJSON(response);
    if (!response.ok) {
        if (response.status === 401) {
            throw new ProxyError('WorkBuddy 授权已失效，请重新导入授权文件。', 'workbuddy_login_required', 401);
        }
        if (response.status === 403 && Number(payload.code) === 12602) {
            throw new ProxyError('当前 WorkBuddy 账号不支持创建该有效期的 API Key（需要付费订阅）。', 'workbuddy_paid_required', 403);
        }
        throw new ProxyError(`WorkBuddy API Key 创建失败（HTTP ${response.status}）。`, 'workbuddy_key_failed',
            response.status >= 400 && response.status < 600 ? response.status : 502);
    }
    const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
    const key = typeof data.key === 'string' ? data.key : '';
    if (Number(payload.code) !== 0 || !key.startsWith('ck_')) {
        throw new ProxyError('WorkBuddy API Key 响应无效。', 'workbuddy_key_invalid', 502);
    }
    const expiresTs = expirySeconds(data.expires_at) || Math.floor(Date.now() / 1000) + workBuddyKeyTtlSeconds;
    return { key, expires_at: data.expires_at || new Date(expiresTs * 1000).toISOString(), expires_ts: expiresTs };
}

// 积分接口的容量字段可能带浮点误差（如 339.66000052），统一保留两位小数。
function creditNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.round(number * 100) / 100 : 0;
}

function creditSum(list, field) {
    return (list || []).reduce((sum, item) => {
        const number = Number(item?.[field]);
        return Number.isFinite(number) && number > 0 ? sum + number : sum;
    }, 0);
}

function creditItems(list, map) {
    if (!Array.isArray(list)) return [];
    return list.map(map).filter(item => item.total > 0 || item.remaining > 0 || item.used > 0);
}

// 解析「剩余积分」响应（/billing/meter/get-user-resource-summary）。
// 返回值同时给出总量/已用/剩余与按积分组、按资源包的明细。
export function parseWorkBuddyCredits(payload) {
    if (!payload || typeof payload !== 'object' || Number(payload.code) !== 0 || !payload.data || typeof payload.data !== 'object') {
        throw new ProxyError('WorkBuddy 积分响应无效。', 'workbuddy_credits_invalid', 502);
    }
    const data = payload.data;
    const rawPackages = Array.isArray(data.Packages) ? data.Packages : [];
    const rawGroups = Array.isArray(data.CreditGroups) ? data.CreditGroups : [];
    const packages = creditItems(rawPackages, item => ({
        code: typeof item?.PackageCode === 'string' ? item.PackageCode : '',
        total: creditNumber(item?.CycleTotalCapacity),
        remaining: creditNumber(item?.CycleRemainCapacity),
        used: creditNumber(item?.CycleUsedCapacity),
        unit: typeof item?.CapacityUnit === 'string' ? item.CapacityUnit : 'credits',
    }));
    const groups = creditItems(rawGroups, item => ({
        kind: typeof item?.Kind === 'string' ? item.Kind : '',
        name: typeof item?.Name === 'string' ? item.Name : '',
        total: creditNumber(item?.CycleTotalCapacity),
        remaining: creditNumber(item?.CycleRemainCapacity),
        used: creditNumber(item?.CycleUsedCapacity),
    }));
    // 总量优先按积分组求和（覆盖套餐/赠送/购买/模型专属所有分组），没有分组时退回资源包。
    const rows = rawGroups.length ? rawGroups : rawPackages;
    const total = creditNumber(creditSum(rows, 'CycleTotalCapacity'));
    const remaining = rows.length ? creditNumber(creditSum(rows, 'CycleRemainCapacity'))
        : creditNumber(data.TotalCredits);
    const used = creditNumber(creditSum(rows, 'CycleUsedCapacity'));
    return { remaining, total, used, unit: packages[0]?.unit || 'credits',
        plan: typeof data.SubscriptionPackageName === 'string' ? data.SubscriptionPackageName : '',
        isPaidUser: Boolean(data.IsPaidUser), packages, groups };
}

// 查询账号剩余积分（使用会话 accessToken；ck_ Key 不用于计费查询）。
export async function fetchWorkBuddyCredits(accessToken, fetchUpstream, { signal } = {}) {
    if (!accessToken) {
        throw new ProxyError('WorkBuddy 授权已失效，请重新导入授权文件。', 'workbuddy_login_required', 401);
    }
    let response;
    try {
        response = await fetchUpstream(`${workBuddyBase}${workBuddyCreditsPath}`, {
            method: 'POST', redirect: 'manual', signal: signal || AbortSignal.timeout(20000),
            headers: productHeaders(accessToken, { 'Content-Type': 'application/json', 'Accept-Language': 'zh' }),
            body: '{}',
        });
    } catch (error) {
        throw new ProxyError(`WorkBuddy 积分查询失败：${error.message}`, 'workbuddy_credits_failed', 502);
    }
    const payload = await readResponseJSON(response);
    if (response.status === 401) {
        throw new ProxyError('WorkBuddy 授权已失效，请重新导入授权文件。', 'workbuddy_login_required', 401);
    }
    if (!response.ok) {
        throw new ProxyError(`WorkBuddy 积分查询失败（HTTP ${response.status}）。`, 'workbuddy_credits_failed',
            response.status >= 400 && response.status < 600 ? response.status : 502);
    }
    return { ...parseWorkBuddyCredits(payload), fetchedAt: new Date().toISOString() };
}

// 用 refreshToken 调 WorkBuddy 的 OAuth 令牌端点换取新令牌（可能同时轮换 refreshToken）。
export async function refreshWorkBuddyToken(refreshToken, fetchUpstream, { signal } = {}) {
    const fields = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken });
    const response = await fetchUpstream(`${workBuddyBase}${workBuddyRefreshPath}`, {
        method: 'POST', redirect: 'manual', signal: signal || AbortSignal.timeout(20000),
        headers: productHeaders('', { 'Content-Type': 'application/x-www-form-urlencoded' }),
        body: fields,
    });
    const payload = await readResponseJSON(response);
    const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
    const access = data.access_token || data.accessToken;
    if (!response.ok || !access) {
        if (response.status === 400 || response.status === 401) {
            throw new ProxyError('WorkBuddy 刷新令牌已失效，请重新导入授权文件。', 'login_required', 401);
        }
        throw new ProxyError(`WorkBuddy 令牌刷新失败（HTTP ${response.status}）。`, 'workbuddy_refresh_failed',
            response.status >= 400 && response.status < 600 ? response.status : 502);
    }
    return { access_token: access,
        refresh_token: data.refresh_token || data.refreshToken || refreshToken };
}

// 校验资源存在且可访问（不刷新令牌，不铸造 Key），供静默检查/切换前验证使用。
export async function workBuddyAccountStatus(record, fetchUpstream) {
    workBuddySettings(record);
    const expiry = workBuddyExpiry(record);
    const now = Date.now() / 1000;
    if (!expiry.accessTokenExpiresAt || expiry.accessTokenExpiresAt <= now) {
        throw new ProxyError('WorkBuddy 授权已过期，请重新导入授权文件。', 'workbuddy_login_required', 401);
    }
    return { profile: workBuddyProfile(record), expiry, model: workBuddySettings(record).model };
}

// 确保账号凭据可用：accessToken 临近过期/强制时刷新；ck_ Key 缺失/临近过期/强制时重铸；有变化时写回文件。
export async function ensureWorkBuddyRecord(file, record, fetchUpstream, { force = false, forceMint = false, failedToken, failedKey } = {}) {
    let next = normalizeWorkBuddyRecord(record);
    let tokens = workBuddyTokens(next);
    if (failedToken && tokens.access_token !== failedToken) return next;
    const now = Date.now() / 1000;
    let dirty = JSON.stringify(tokens) !== JSON.stringify(workBuddyTokens(record)) ||
        next.model !== record.model || record.provider !== 'workbuddy';
    const cached = next.workbuddy_key && typeof next.workbuddy_key === 'object' ? next.workbuddy_key : null;
    // 并发请求同时遇到 401 时，另一请求已重铸出新 Key，直接复用避免重复铸造。
    if (failedKey && cached?.key && cached.key !== failedKey) {
        if (dirty) { next.updated_at = new Date().toISOString(); await writeJSON(file, next); }
        return next;
    }

    const refreshAccess = async () => {
        if (!tokens.refresh_token) {
            throw new ProxyError('WorkBuddy 授权已过期，请重新导入授权文件。', 'login_required', 401);
        }
        const updated = await refreshWorkBuddyToken(tokens.refresh_token, fetchUpstream);
        next.tokens = { access_token: updated.access_token, refresh_token: updated.refresh_token };
        next.last_refresh = new Date().toISOString();
        tokens = next.tokens;
        dirty = true;
    };

    const accessExpiry = decodeClaims(tokens.access_token).exp || 0;
    if (force || (accessExpiry > 0 && accessExpiry <= now + workBuddyRefreshWindowSeconds) || accessExpiry <= now) {
        await refreshAccess();
    }

    const keyValid = cached && typeof cached.key === 'string' && cached.key.startsWith('ck_') &&
        Number(cached.expires_ts) > now + workBuddyKeyRefreshWindowSeconds;
    if (!keyValid || forceMint || force) {
        let minted;
        try {
            minted = await mintWorkBuddyKey(tokens.access_token, fetchUpstream);
        } catch (error) {
            if (error.code !== 'workbuddy_login_required') throw error;
            // 会话令牌被上游拒绝时刷新一次再重试铸造。
            await refreshAccess();
            minted = await mintWorkBuddyKey(tokens.access_token, fetchUpstream);
        }
        next.workbuddy_key = minted;
        dirty = true;
    }

    if (dirty) {
        next.updated_at = new Date().toISOString();
        await writeJSON(file, next);
    }
    return next;
}

// 账号卡片「刷新状态」返回的数据结构：到期信息 + 剩余积分（查询失败时保留到期信息并附错误）。
export function workBuddyUsage(record, { credits = null, creditsError = '' } = {}) {
    const settings = workBuddySettings(record);
    const expiry = workBuddyExpiry(record);
    return { data: null, subscription: null, fetchedAt: new Date().toISOString(),
        tokenExpiresAt: expiry.accessTokenExpiresAt,
        workbuddy: { model: settings.model, ...expiry, profile: workBuddyProfile(record), models: workBuddyModelList(),
            credits, ...(creditsError ? { creditsError } : {}) } };
}

// 读取 WorkBuddy 账号文件并确保凭据（供 select / usage / renew 等管理操作复用）。
export async function loadWorkBuddyRecord(file, fetchUpstream, { force = false, forceMint = false } = {}) {
    const record = await readJSON(file);
    if (!isWorkBuddy(record)) throw new ProxyError('WorkBuddy 授权文件无效。', 'invalid_workbuddy_account', 404);
    return ensureWorkBuddyRecord(file, record, fetchUpstream, { force, forceMint });
}

// 校验授权文件 JSON 是否可用于导入（Web/前端导入时调用）。
export function validateWorkBuddyImport(record) {
    if (!isWorkBuddy(record)) return null;
    workBuddySettings(record);
    return normalizeWorkBuddyRecord(record);
}

// 账号文件的默认命名辅助：保证以 .json 结尾。
export function workBuddyFileName(name) {
    const base = String(name || '').trim().replace(/\.json$/i, '') || 'workbuddy';
    return base.endsWith('.workbuddy') ? base + '.json' : base + workbuddySuffix;
}

export async function listWorkBuddyLocalAccounts(authDirectory) {
    const names = await fs.readdir(authDirectory).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const out = [];
    for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const record = await readJSON(path.join(authDirectory, name)).catch(() => null);
        if (record && isWorkBuddy(record)) out.push({ name, record });
    }
    return out;
}
