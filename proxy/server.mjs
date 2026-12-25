import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fetch as undiciFetch, ProxyAgent, Agent } from 'undici';
import { defaultDirectory, initialize, readJSON, writeJSON, locked, accountPath, provider,
    codexDirectory, ProxyError, normalizeCapacityRetrySettings, normalizePrioritySettings } from './storage.mjs';
import { Credentials, upstream, isDeepSeek, deepSeekSettings, claims, responseError, syncActive } from './credentials.mjs';
import { configure, configureCustom, configureAuthFile, unconfigure, restore, inspectConfiguration } from './config.mjs';
import { codexModelsState, getCodexModelEntry, setCodexModel, setModelCatalogMode,
    createCodexModel, updateCodexModel, deleteCodexModel, ensureAndSwitchModel, importWorkBuddyModels } from './codex-models.mjs';
import { isLoopback, isPrivateAddress, lanAddresses } from './network.mjs';
import { collectResponse } from './responses.mjs';
import { eventObserver } from './sse.mjs';
import { TokenStatistics, usageAccount, normalizedUsage } from './statistics.mjs';
import { querySubscription } from './subscription.mjs';
import { createRequestLog } from './request-log.mjs';
import { AccountScheduler, normalizeSchedulingSettings, retryAfterMs } from './scheduler.mjs';
import { decodeConnectEnvelopes, decodeStreamCppRequest, encodeStreamCppResponse,
    encodeAvailableModelsResponse, connectEnvelope, cursorPrompt, extractCursorChatPrompt, extractCursorChatModel,
    encodeStreamChatResponse, encodeCursorGetEmailResponse, encodeCursorSessionTokenResponse,
    encodeCursorBoolResponse, decodeCursorBidiAppend, decodeCursorRunSseRequest,
    encodeCursorAgentText, encodeCursorAgentTurnEnded } from './cursor-connect.mjs';

import { codeBuddyPrompt, codeBuddySettings, detectCodeBuddy, isCodeBuddy, runCodeBuddy, testCodeBuddy } from './codebuddy.mjs';
import { isWorkBuddy, ensureWorkBuddyRecord, workBuddySettings, workBuddyUsage, workBuddyModelList,
    workBuddyProfile, workBuddyExpiry, normalizeWorkBuddyModel, workBuddyTokens, fetchWorkBuddyCredits,
    normalizeWorkBuddyRecord, workBuddyFileName, isWorkBuddyDesktopInfo, workBuddyDesktopSummary,
    loadWorkBuddyAtRestKey, decryptWorkBuddyDesktopInfo, syncWorkBuddyDesktopAccount } from './workbuddy.mjs';
import { proxyWorkBuddy, resolveWorkBuddyModel } from './workbuddy-proxy.mjs';

const codeBuddySuffix = '.codebuddy.json';
const maxBody = 32 * 1024 * 1024;
const retryableAuthCodes = new Set(['token_expired', 'invalid_token', 'token_invalidated',
    'invalid_grant', 'refresh_token_reused', 'refresh_token_expired', 'refresh_token_invalidated']);
function retryableStreamError(error) { return /network|disconnect|socket|body|fetch|transport|econn|enotfound|etimedout|reset/i.test(String(error?.message || error)); }
async function transientResponse(response) {
    if (!response || response.ok || ![429, 500, 502, 503, 504].includes(response.status)) return false;
    try { const body = await response.clone().text(); return /selected\s+model\s+is\s+at\s+capacity/i.test(body) || (response.status === 502 && /bad\s+gateway|unknown\s+error/i.test(body)); }
    catch { return false; }
}
async function quotaExhausted(response) {
    if (!response || response.ok || response.status !== 429) return false;
    try {
        const body = await response.clone().text();
        return /usage_limit_reached|insufficient_quota|usage limit has been reached|exceeded retry limit|too many requests/i.test(body);
    } catch { return false; }
}
async function waitRetry(settings) { await new Promise(resolve => setTimeout(resolve, Math.round((settings.min_seconds + Math.random() * (settings.max_seconds - settings.min_seconds)) * 1000))); }
async function waitWithSignal(milliseconds, signal) {
    if (signal?.aborted) throw signal.reason || new Error('Request aborted.');
    await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => { settled = true; signal?.removeEventListener('abort', abort); resolve(); }, milliseconds);
        const abort = () => { if (settled) return; settled = true; clearTimeout(timer); reject(signal.reason || new Error('Request aborted.')); };
        signal?.addEventListener('abort', abort, { once: true });
    });
}
async function bufferStream(body) {
    const chunks = []; let size = 0;
    for await (const chunk of Readable.fromWeb(body)) { size += chunk.length; if (size > maxBody) throw new ProxyError('Response body too large.', 'response_too_large', 502); chunks.push(chunk); }
    return Buffer.concat(chunks);
}
function streamCompleted(buffer) { const text = buffer.toString('utf8'); return /response\.completed/.test(text) && /"status"\s*:\s*"completed"/.test(text); }
function upstreamErrorDetail(error) { return error?.cause?.message || error?.message || String(error) || 'The upstream connection failed.'; }

function windowsSystemProxy() {
    if (process.platform !== 'win32') return '';
    try {
        const output = execFileSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', timeout: 2000 });
        if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(output)) return '';
        const match = output.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
        const value = match?.[1]?.trim() || '';
        if (!value) return '';
        const httpProxy = value.split(';').find(item => /^https?=\s*/i.test(item))?.replace(/^https?=\s*/i, '') || value;
        return /^https?:\/\//i.test(httpProxy) ? httpProxy : `http://${httpProxy}`;
    } catch { return ''; }
}

export function upstreamFetch() {
    let proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY;
    if (!proxy) proxy = windowsSystemProxy();
    if (!proxy && process.platform === 'darwin') {
        try {
            const settings = execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000 });
            if (/HTTPSEnable\s*:\s*1/.test(settings)) {
                const host = settings.match(/HTTPSProxy\s*:\s*(\S+)/)?.[1];
                const port = settings.match(/HTTPSPort\s*:\s*(\d+)/)?.[1];
                if (host && port) proxy = `http://${host}:${port}`;
            }
        } catch { /* Direct connections on platforms without system HTTP proxy settings. */ }
    }
    const dispatcher = proxy ? new ProxyAgent(proxy) : new Agent({ headersTimeout: 300000, bodyTimeout: 300000 });
    return (url, options = {}) => undiciFetch(url, { ...options, dispatcher });
}

async function bodyJSON(request) {
    if (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity') {
        throw new ProxyError('Request compression is unsupported.', 'unsupported_encoding', 415);
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of request) {
        size += chunk.length;
        if (size > maxBody) { const error = new ProxyError('Request body too large.', 'body_too_large', 413); error.requestBody = Buffer.concat(chunks).toString('utf8'); throw error; }
        chunks.push(chunk);
    }
    try {
        const value = JSON.parse(Buffer.concat(chunks));
        if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
        return value;
    } catch { const error = new ProxyError('Expected a JSON object.', 'invalid_body', 400); error.requestBody = Buffer.concat(chunks).toString('utf8'); throw error; }
}

async function rawBody(request) {
    let size = 0;
    const chunks = [];
    for await (const chunk of request) {
        size += chunk.length;
        if (size > maxBody) throw new ProxyError('Request body too large.', 'body_too_large', 413);
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function responseText(value) {
    const output = Array.isArray(value?.output) ? value.output : [];
    return output.flatMap(item => Array.isArray(item?.content) ? item.content : [])
        .filter(item => item?.type === 'output_text' && typeof item.text === 'string')
        .map(item => item.text).join('');
}

function sendJSON(response, status, value, extraHeaders = {}) {
    const body = JSON.stringify(value);
    response.writeHead(status, { ...extraHeaders, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Requested-With' });
    response.end(body);
}

function cursorProtoHeaders(request, { stream = false } = {}) {
    // Cursor's Connect transport validates the response against the RPC kind,
    // rather than echoing the request content type. Unary methods such as
    // AvailableModels and DashboardService require application/proto;
    // StreamCpp uses the length-prefixed application/connect+proto format.
    const requested = String(request.headers['content-type'] || '').toLowerCase();
    const contentType = stream ? (requested.includes('grpc-web') ? 'application/grpc-web+proto' :
        requested.includes('grpc') ? 'application/grpc+proto' : 'application/connect+proto') : 'application/proto';
    return { 'Content-Type': contentType, 'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Requested-With',
        ...(contentType.includes('grpc') ? { 'grpc-encoding': 'identity' } :
            contentType.includes('connect') ? { 'Connect-Protocol-Version': '1' } : {}) };
}

function authenticated(request, key) {
    const expected = Buffer.from(`Bearer ${key}`);
    const actual = Buffer.from(request.headers.authorization || '');
    return actual.length === expected.length && timingSafeEqual(actual, expected) && !request.headers.origin;
}

// 解析前端/Web 导入的 WorkBuddy 授权内容（原始 {accessToken, refreshToken} 或已规范化账号文件）。
function workBuddyImportRecord(rawInput, modelValue) {
    let raw = rawInput;
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); }
        catch { throw new ProxyError('请导入有效的 WorkBuddy 授权文件。', 'invalid_workbuddy_auth', 400); }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw.provider !== undefined && raw.provider !== 'workbuddy')) {
        throw new ProxyError('请导入有效的 WorkBuddy 授权文件。', 'invalid_workbuddy_auth', 400);
    }
    // 仅保留 WorkBuddy 相关字段，避免把任意文件中无关的密钥字段写入账号文件。
    const candidate = {};
    for (const key of ['provider', 'tokens', 'model', 'workbuddy_key', 'updated_at', 'last_refresh']) {
        if (raw[key] !== undefined) candidate[key] = raw[key];
    }
    for (const key of ['accessToken', 'access_token', 'refreshToken', 'refresh_token']) {
        if (raw[key] !== undefined) candidate[key] = raw[key];
    }
    return normalizeWorkBuddyRecord(candidate, { model: normalizeWorkBuddyModel(modelValue ?? raw.model) });
}

export async function createGateway(directory, { fetchUpstream = upstreamFetch(), fetchSubscription = fetchUpstream, codexHome = codexDirectory } = {}) {
    const statePath = path.join(directory, 'proxy.json');
    const initial = await readJSON(statePath);
    const credentials = new Credentials(directory, initial.auth_directory, fetchUpstream);
    const statistics = new TokenStatistics(directory);
    const requestLog = await createRequestLog(directory);
    const metrics = { in_flight: 0, last_error: null, last_account: null, completed_requests: 0 };
    const controllers = new Set();
    const pendingRequests = new Set();
    const pendingHandlers = new Set();
    let paused = false;
    let closing;
    let codexConnection = null;
    let configurationGeneration = 0;
    const notified = new Map();
    const recentErrors = new Map();
    const scheduler = new AccountScheduler();
    // Modern Cursor keeps request metadata in BidiAppend and consumes the
    // generated answer through a later RunSSE call with the same request id.
    // The entry is deliberately short-lived and local to this gateway process.
    const cursorRuns = new Map();

    async function report(error, name) {
        metrics.last_error = { code: error.code || 'upstream_unavailable', account: name || null, at: new Date().toISOString() };
        const webhook = process.env.AUTH_SWITCHER_DINGTALK_WEBHOOK;
        if (!webhook) { metrics.last_error.notification = 'DingTalk webhook not configured'; return; }
        const id = `${name}:${metrics.last_error.code}`;
        if (Date.now() - (notified.get(id) || 0) < 300000) return;
        notified.set(id, Date.now());
        try {
            const result = await fetchUpstream(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ msgtype: 'text', text: { content: `Codex Auth Switcher: ${name || 'proxy'} / ${metrics.last_error.code}` } }),
                redirect: 'error', signal: AbortSignal.timeout(5000) });
            const data = await result.json();
            if (!result.ok || data.errcode !== 0) metrics.last_error.notification = 'DingTalk delivery failed';
        } catch { metrics.last_error.notification = 'DingTalk delivery failed'; }
    }

    // 固定模型账号切换/保存后，尽量把 Codex 当前模型同步为账号实际模型；失败不阻塞账号操作。
    async function syncCodexModelForAccount(record) {
        let model = null;
        if (isCodeBuddy(record)) model = codeBuddySettings(record).model;
        else if (isWorkBuddy(record)) model = workBuddySettings(record).model;
        else if (isDeepSeek(record)) model = deepSeekSettings(record).fixed_model || null;
        if (!model) return { synced: false, reason: 'no_fixed_model' };
        const before = await codexModelsState({ directory, codexHome });
        if (!before.configExists) return { synced: false, reason: 'config_missing', model };
        if (before.model === model && !before.modelIssue) return { synced: true, changed: false, model };
        try {
            const result = await ensureAndSwitchModel({ directory, codexHome }, model);
            return { synced: true, changed: true, model, mode: result.mode, added: result.added,
                mode_changed: result.modeChanged };
        } catch (error) {
            return { synced: false, model, code: error.code || 'codex_model_sync_failed',
                error: error.message || 'Codex 模型同步失败。' };
        }
    }

    async function selectedRecord(name) {
        const state = await readJSON(statePath);
        if (state.mode === 'auth_file') await syncActive(state.auth_directory, codexHome);
        return credentials.get(accountPath(state, name));
    }
    async function priorityEntries(state) {
        const files = (await fs.readdir(state.auth_directory, { withFileTypes: true }))
            .filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name);
        const priority = normalizePrioritySettings(state.priority);
        const order = [...priority.order.filter(name => files.includes(name)), ...files.filter(name => !priority.order.includes(name)).sort()];
        const entries = await Promise.all(order.map(async name => {
            const manual = name.endsWith(codeBuddySuffix) &&
                isCodeBuddy(await readJSON(accountPath(state, name)).catch(() => null));
            return { name, enabled: !manual && !priority.disabled.includes(name), active: name === state.selected_file,
                ...(manual ? { manual } : {}) };
        }));
        if (priority.include_custom && state.custom_base_url) entries.push({ name: '__custom__', label: `局域网 ${state.custom_base_url}`, enabled: !priority.disabled.includes('__custom__'), active: state.mode === 'custom' });
        return entries;
    }
    // CodeBuddy 账号只绑定单一模型；模型不匹配时从常规优先级账号中选择兼容出口（优先固定模型一致）。
    async function codeBuddyFallbackAccount(state, model, excludeName) {
        const entries = (await priorityEntries(state))
            .filter(item => item.enabled && item.name !== excludeName && item.name !== '__custom__');
        let fallback = null;
        for (const entry of entries) {
            const file = accountPath(state, entry.name);
            const record = await readJSON(file).catch(() => null);
            if (!record || isCodeBuddy(record)) continue;
            if (isDeepSeek(record) && String(record.fixed_model ?? '').trim() === model)
                return { name: entry.name, file };
            if (!fallback) fallback = { name: entry.name, file };
        }
        return fallback;
    }

    async function selectNext(state, current) {
        const entries = await priorityEntries(state);
        const enabled = entries.filter(item => item.enabled);
        const index = enabled.findIndex(item => item.name === current);
        return enabled[(index + 1 + enabled.length) % enabled.length]?.name || null;
    }

    // 查询 WorkBuddy 剩余积分；会话令牌被上游拒绝时强制刷新一次再重试（与对话请求的 401 处理一致）。
    async function workBuddyCreditsFor(file, record) {
        let current = record;
        try {
            const credits = await fetchWorkBuddyCredits(workBuddyTokens(current).access_token, fetchUpstream);
            return { record: current, credits };
        } catch (error) {
            if (error.code !== 'workbuddy_login_required') throw error;
            current = await credentials.get(file, { force: true, failedToken: workBuddyTokens(current).access_token });
            const credits = await fetchWorkBuddyCredits(workBuddyTokens(current).access_token, fetchUpstream);
            return { record: current, credits };
        }
    }

    async function usage(name) {
        const state = await readJSON(statePath);
        if (state.mode === 'auth_file') await syncActive(state.auth_directory, codexHome);
        const file = accountPath(state, name);
        let record = await credentials.get(file);
        if (isWorkBuddy(record)) {
            let credits = null;
            let creditsError = '';
            try {
                ({ record, credits } = await workBuddyCreditsFor(file, record));
            } catch (error) {
                // 积分查询失败不影响到期时间等基础状态展示，由卡片单独提示。
                creditsError = error.message || 'WorkBuddy 积分查询失败。';
            }
            return workBuddyUsage(record, { credits, creditsError });
        }
        if (isDeepSeek(record)) {
            return { data: null, subscription: null, fetchedAt: new Date().toISOString(), tokenExpiresAt: null };
        }
        if (record.OPENAI_API_KEY) throw new ProxyError('Subscription usage is unavailable for API keys.', 'usage_unavailable', 400);
        const fetchUsage = current => fetchUpstream('https://chatgpt.com/backend-api/wham/usage', {
            headers: { Authorization: `Bearer ${current.tokens.access_token}`, 'ChatGPT-Account-Id': current.tokens.account_id,
                originator: 'codex_cli_rs' }, redirect: 'manual', signal: AbortSignal.timeout(20000) });
        let response = await fetchUsage(record);
        if (response.status === 401) {
            const error = await responseError(response);
            if (!retryableAuthCodes.has(error.code)) throw error;
            record = await credentials.get(file, { force: true, failedToken: record.tokens.access_token });
            response = await fetchUsage(record);
        }
        if (!response.ok) throw await responseError(response);
        const data = await response.json();
        const subscription = await querySubscription(record, fetchSubscription);
        return { data, subscription, subscriptionExpiry: subscription.expiresAt || subscription.cancelsAt || null, fetchedAt: new Date().toISOString(),
            tokenExpiresAt: claims(record.tokens.access_token).exp || null };
    }

    const server = http.createServer(async (request, response) => {
        let finishHandler;
        const handlerDone = new Promise(resolve => { finishHandler = resolve; });
        pendingHandlers.add(handlerDone);
        let name;
        let active = false;
        let controller;
        let statisticsAccount;
        let tokenUsage;
        let finishRequest;
        let pendingRequest;
        let admittedConfiguration;
        let admittedGeneration;
        let terminalCompleted = false;
        let completionCounted = false;
        const requestStartedAt = new Date();
        let requestBody;
        let requestErrorCode;
        let requestErrorMessage;
        let schedulerLease;
        let scheduleInput;
        let requestModel;
        let attemptErrors = [];
        let attemptCount = 0;
        let shouldRecord = false;
        const responseChunks = [];
        const originalWrite = response.write.bind(response);
        const originalEnd = response.end.bind(response);
        response.write = (chunk, ...args) => { if (chunk && responseChunks.reduce((n, b) => n + b.length, 0) < maxBody) responseChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return originalWrite(chunk, ...args); };
        response.end = (chunk, ...args) => { if (chunk && responseChunks.reduce((n, b) => n + b.length, 0) < maxBody) responseChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return originalEnd(chunk, ...args); };
        try {
            const requestedPath = new URL(request.url, 'http://127.0.0.1').pathname;
            const cursorConnect = request.method === 'POST' &&
                /^\/aiserver\.v1\.AiService\/StreamCpp$/.test(requestedPath);
            const cursorChat = request.method === 'POST' &&
                /^\/aiserver\.v1\.AiService\/StreamChat(?:Web|TryReallyHard)?$/.test(requestedPath);
            const cursorBidi = request.method === 'POST' &&
                requestedPath === '/aiserver.v1.BidiService/BidiAppend';
            const cursorRunSse = request.method === 'POST' &&
                requestedPath === '/agent.v1.AgentService/RunSSE';
            const cursorCppConfig = request.method === 'POST' &&
                requestedPath === '/aiserver.v1.AiService/CppConfig';
            const cursorDashboard = request.method === 'POST' &&
                /^\/aiserver\.v1\.(DashboardService|NetworkService)\/.+/.test(requestedPath);
            const cursorAvailableModels = request.method === 'POST' &&
                /^\/aiserver\.v1\.(AiService|CppService)\/AvailableModels$/.test(requestedPath);
            const cursorAuthRpc = request.method === 'POST' &&
                /^\/aiserver\.v1\.AuthService\/(GetEmail|MarkPrivacy|GetSessionToken|CheckSessionToken|EmailValid|GetCustomerId)$/.test(requestedPath);
            const cursorAuth = requestedPath.startsWith('/auth/');
            const local = isLoopback(request.socket.remoteAddress);
            if (request.method === 'OPTIONS' && local) {
                response.writeHead(204, { 'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Requested-With' });
                response.end();
                return;
            }
            if (!authenticated(request, initial.key) && !(isLoopback(request.socket.remoteAddress) &&
                (cursorConnect || cursorChat || cursorBidi || cursorRunSse || cursorCppConfig || cursorDashboard || cursorAvailableModels || cursorAuthRpc || cursorAuth))) {
                sendJSON(response, 401, { error: { code: 'local_key_required', message: 'Local gateway authentication required.' } });
                return;
            }
            const url = new URL(request.url, 'http://127.0.0.1');
            if (!local && (!initial.lan_enabled || !isPrivateAddress(request.socket.remoteAddress))) {
                throw new ProxyError('Only local network clients are allowed.', 'lan_access_denied', 403);
            }
            if (!local && (url.pathname.startsWith('/admin/') || url.pathname === '/health')) {
                throw new ProxyError('Management is available only on this computer.', 'local_admin_required', 403);
            }
            const state = await readJSON(statePath);
            // 统计与积分查询允许携带查询参数；其余路由拒绝查询参数，避免绕过路由校验。
            const queryAllowed = request.method === 'GET' && (
                (url.pathname === '/admin/statistics' &&
                    [...url.searchParams.keys()].every(key => ['period', 'start', 'end'].includes(key))) ||
                (url.pathname === '/admin/workbuddy/credits' &&
                    [...url.searchParams.keys()].every(key => key === 'name')));
            if (url.search && !queryAllowed) {
                throw new ProxyError('Query parameters are unsupported.', 'unsupported_route', 404);
            }
            // Cursor performs these account and entitlement probes before it
            // opens the completion stream. They must terminate locally so a
            // fake local session is not rejected by api2/api3. Connect's
            // length-prefixed empty protobuf is valid for the unary replies;
            // Cursor treats omitted optional fields as the local free/ultra
            // defaults and proceeds to the configured completion endpoint.
            if (cursorDashboard) {
                const payload = Buffer.alloc(0);
                response.writeHead(200, cursorProtoHeaders(request));
                response.end(payload);
                return;
            }
            if (cursorAvailableModels) {
                let modelNames = [];
                const selected = state.selected_file ? await credentials.get(accountPath(state, state.selected_file)).catch(() => null) : null;
                if (selected) {
                    try {
                        const target = upstream(selected, 'models');
                        const modelResponse = await fetchUpstream(target.url, { headers: { Authorization: `Bearer ${target.token}` },
                            redirect: 'manual', signal: AbortSignal.timeout(20000) });
                        if (modelResponse.ok) {
                            const catalog = await modelResponse.json();
                            const entries = Array.isArray(catalog) ? catalog : catalog.data || catalog.models || [];
                            modelNames = entries.map(item => typeof item === 'string' ? item : item?.id || item?.slug)
                                .filter(name => typeof name === 'string');
                        }
                    } catch { /* Keep the local fallback when a provider has no model endpoint. */ }
                }
                const payload = encodeAvailableModelsResponse(modelNames);
                response.writeHead(200, cursorProtoHeaders(request));
                response.end(payload);
                return;
            }
            if (cursorCppConfig) {
                // CppConfig is a unary RPC. Unlike StreamCpp it carries a raw
                // protobuf message and must receive application/proto without
                // a Connect envelope.
                await rawBody(request);
                const config = Buffer.concat([Buffer.from([0x08, 0x01]), Buffer.from([0x10, 0x01]),
                    Buffer.from([0x28, 0x01]), Buffer.from([0x30, 0x01])]);
                response.writeHead(200, cursorProtoHeaders(request));
                response.end(config);
                return;
            }
            if (cursorAuth) {
                if (request.method === 'GET' && /\/auth\/(full_stripe_profile|stripe_profile)$/.test(requestedPath)) {
                    sendJSON(response, 200, { membershipType: 'ultra', subscriptionStatus: 'active',
                        hasValidPaymentMethod: true, email: 'cursor@ai.com' });
                    return;
                }
                if (requestedPath === '/auth/has_valid_payment_method') {
                    sendJSON(response, 200, { hasValidPaymentMethod: true });
                    return;
                }
                if (requestedPath === '/auth/poll') {
                    sendJSON(response, 200, { authenticated: true, status: 'active', email: 'cursor@ai.com' });
                    return;
                }
            }
            if (cursorAuthRpc) {
                // Connect unary responses are raw protobuf messages.  The
                // injected local session is deliberately synthetic and is
                // accepted only by this local gateway.
                const authMethod = requestedPath.split('/').pop();
                await rawBody(request);
                let payload = Buffer.alloc(0);
                if (authMethod === 'GetEmail') payload = encodeCursorGetEmailResponse();
                else if (authMethod === 'GetSessionToken') payload = encodeCursorSessionTokenResponse(initial.key);
                else if (authMethod === 'CheckSessionToken' || authMethod === 'EmailValid') payload = encodeCursorBoolResponse(true);
                else if (authMethod === 'GetCustomerId') payload = encodeCursorSessionTokenResponse('local-customer');
                response.writeHead(200, cursorProtoHeaders(request));
                response.end(payload);
                return;
            }
            if (cursorBidi) {
                const append = decodeCursorBidiAppend(await rawBody(request));
                if (!append.requestId || !append.payload.length)
                    throw new ProxyError('Cursor BidiAppend 请求缺少 request_id 或消息体。', 'invalid_cursor_request', 400);
                const prompt = extractCursorChatPrompt(append.payload) ||
                    'Please answer the latest user message from Cursor Chat.';
                const model = extractCursorChatModel(append.payload) || 'gpt-6.2-sol';
                cursorRuns.set(append.requestId, { prompt, model, at: Date.now() });
                for (const [id, value] of cursorRuns) if (Date.now() - value.at > 10 * 60 * 1000) cursorRuns.delete(id);
                response.writeHead(200, cursorProtoHeaders(request));
                response.end(Buffer.alloc(0));
                return;
            }
            if (cursorRunSse) {
                const run = decodeCursorRunSseRequest(await rawBody(request));
                const pending = run.requestId && cursorRuns.get(run.requestId);
                if (!pending) throw new ProxyError('找不到 Cursor BidiAppend 请求。', 'invalid_cursor_request', 400);
                cursorRuns.delete(run.requestId);
                const localPort = server.address()?.port;
                if (!localPort) throw new ProxyError('本地代理尚未监听端口。', 'proxy_not_ready', 503);
                const localResult = await undiciFetch(`http://127.0.0.1:${localPort}/v1/responses`, {
                    method: 'POST', headers: { Authorization: `Bearer ${initial.key}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ model: pending.model, input: [{ role: 'user', content: [{ type: 'input_text', text: pending.prompt }] }], stream: false }),
                    signal: AbortSignal.timeout(600000) });
                if (!localResult.ok) {
                    const message = await localResult.text().catch(() => 'Cursor tab completion failed.');
                    throw new ProxyError(message.slice(0, 500), `cursor_upstream_${localResult.status}`, localResult.status);
                }
                const completion = responseText(await localResult.json());
                const payload = Buffer.concat([
                    connectEnvelope(encodeCursorAgentText(completion)),
                    connectEnvelope(encodeCursorAgentTurnEnded()),
                    connectEnvelope(Buffer.from('{"error":null}', 'utf8'), 0x02)
                ]);
                response.writeHead(200, { ...cursorProtoHeaders(request, { stream: true }), 'Content-Type': 'text/event-stream' });
                response.end(payload);
                return;
            }
            if (cursorConnect) {
                const body = await rawBody(request);
                let envelopes = [];
                try { envelopes = decodeConnectEnvelopes(body); } catch { /* raw protobuf is also valid */ }
                // Cursor versions differ here: some send one Connect frame,
                // while newer builds send raw protobuf or include metadata
                // frames before the request. Always select the first data
                // frame and fall back to the raw body instead of returning a
                // connection-level 400 to the editor.
                const input = envelopes.find(item => item.flags === 0)?.message || body;
                let cursor;
                try { cursor = decodeStreamCppRequest(input); }
                catch { cursor = { model: '', path: '', contents: '', line: 0, column: 0 }; }
                const prompt = cursorPrompt(cursor);
                const localPort = server.address()?.port;
                if (!localPort) throw new ProxyError('本地代理尚未监听端口。', 'proxy_not_ready', 503);
                // Cursor sends internal names such as "main" and "turbo". They
                // are not OpenAI model IDs, so route them through a compatible
                // local model while preserving explicit OpenAI-compatible IDs.
                const model = /^(main|turbo|default)$/i.test(cursor.model || '')
                    ? 'gpt-4o-mini' : (cursor.model || 'gpt-4o-mini');
                const localResult = await undiciFetch(`http://127.0.0.1:${localPort}/v1/responses`, {
                    method: 'POST', headers: { Authorization: `Bearer ${initial.key}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ model, input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }], stream: false }),
                    signal: AbortSignal.timeout(600000) });
                if (!localResult.ok) {
                    const message = await localResult.text().catch(() => 'Cursor completion failed.');
                    throw new ProxyError(message.slice(0, 500), `cursor_upstream_${localResult.status}`, localResult.status);
                }
                const completion = responseText(await localResult.json());
                const line = Math.max(1, cursor.line + 1);
                const payload = Buffer.concat([
                    connectEnvelope(encodeStreamCppResponse({ text: completion, startLine: line, endLine: line })),
                    connectEnvelope(encodeStreamCppResponse({ doneStream: true, doneEdit: true, startLine: line, endLine: line }))
                ]);
                response.writeHead(200, cursorProtoHeaders(request, { stream: true }));
                response.end(payload);
                return;
            }
            if (cursorChat) {
                const body = await rawBody(request);
                let envelopes;
                try {
                    envelopes = decodeConnectEnvelopes(body);
                } catch {
                    envelopes = [];
                }
                // Cursor 0.44.x may send a raw protobuf body for StreamChat
                // even though the response uses the Connect stream envelope.
                // Accept both forms so a protocol framing change does not
                // surface as an opaque 400 to the chat UI.
                const input = envelopes.length === 1 && envelopes[0].flags === 0
                    ? envelopes[0].message : body;
                const extractedPrompt = extractCursorChatPrompt(input);
                const plainInput = input.toString('utf8').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
                const plainChars = [...plainInput];
                const plainPrintable = plainChars.filter(char => {
                    const code = char.codePointAt(0);
                    return code >= 0x20 && code !== 0x7f;
                }).length / Math.max(1, plainChars.length);
                // Newer Cursor builds encrypt/compress the chat protobuf. Do
                // not forward decoded binary as a fake prompt; it produces
                // confusing answers and can make the client report a failed
                // connection. The local provider still returns a valid chat
                // response while the opaque payload is unsupported.
                const prompt = extractedPrompt || (plainPrintable >= 0.8 && !plainInput.includes('\ufffd')
                    ? plainInput : 'Please answer the latest user message from Cursor Chat.');
                if (!prompt) throw new ProxyError('无法从 Cursor Chat 请求中提取用户消息。', 'invalid_cursor_request', 400);
                const model = extractCursorChatModel(input) || 'gpt-6.2-sol';
                const localPort = server.address()?.port;
                if (!localPort) throw new ProxyError('本地代理尚未监听端口。', 'proxy_not_ready', 503);
                const localResult = await undiciFetch(`http://127.0.0.1:${localPort}/v1/responses`, {
                    method: 'POST', headers: { Authorization: `Bearer ${initial.key}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ model, input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }], stream: false }),
                    signal: AbortSignal.timeout(600000) });
                if (!localResult.ok) {
                    const message = await localResult.text().catch(() => 'Cursor chat completion failed.');
                    throw new ProxyError(message.slice(0, 500), `cursor_upstream_${localResult.status}`, localResult.status);
                }
                const completion = responseText(await localResult.json());
                const payloadParts = [connectEnvelope(encodeStreamChatResponse(completion))];
                const requestType = String(request.headers['content-type'] || '').toLowerCase();
                if (requestType.includes('grpc-web')) {
                    payloadParts.push(connectEnvelope(Buffer.from('grpc-status: 0\r\n', 'ascii'), 0x80));
                } else if (!requestType.includes('grpc')) {
                    // Connect streaming RPCs finish with an end-stream
                    // envelope carrying JSON metadata.
                    payloadParts.push(connectEnvelope(Buffer.from('{"error":null}', 'utf8'), 0x02));
                }
                const payload = Buffer.concat(payloadParts);
                response.writeHead(200, cursorProtoHeaders(request, { stream: true }));
                response.end(payload);
                return;
            }
            // 直接查询剩余积分：默认当前选中的账号，也可用 ?name=账号名 指定；需本地网关 Key。
            if (url.pathname === '/admin/workbuddy/credits' && request.method === 'GET') {
                const requestedName = (url.searchParams.get('name') || state.selected_file || '').trim();
                if (!requestedName) {
                    throw new ProxyError('请先选择 WorkBuddy 账号或传入 name 参数。', 'no_account_selected', 400);
                }
                const fileName = requestedName.endsWith('.json') ? requestedName : workBuddyFileName(requestedName);
                const file = accountPath(state, fileName);
                const stored = await readJSON(file).catch(error => {
                    if (error.code !== 'ENOENT') throw error;
                    return null;
                });
                if (!isWorkBuddy(stored)) throw new ProxyError('WorkBuddy 授权文件无效。', 'invalid_workbuddy_account', 404);
                const record = await credentials.get(file);
                const { credits } = await workBuddyCreditsFor(file, record);
                sendJSON(response, 200, { ok: true, account: fileName, credits });
                return;
            }
            if (url.pathname === '/health' && request.method === 'GET') {
                const selected = state.selected_file
                    ? await readJSON(accountPath(state, state.selected_file)).catch(() => null) : null;
                const configuration = await inspectConfiguration(state, path.join(codexHome, 'config.toml'));
                const verified = state.mode === 'key' && configuration.matches &&
                    codexConnection?.fingerprint === configuration.fingerprint;
                sendJSON(response, 200, { service: provider, selected_file: state.selected_file || null,
                    selected_provider: isCodeBuddy(selected) ? 'codebuddy-cli' : isWorkBuddy(selected) ? 'workbuddy'
                        : isDeepSeek(selected) ? 'deepseek' : 'openai',
                    enabled: state.enabled, mode: state.mode || (state.enabled ? 'key' : 'unconfigured'),
                    proxy_running: true, codex_mode: state.mode || (state.enabled ? 'key' : 'unconfigured'),
                    restore_available: Boolean(state.config_backup && state.config_path && state.installed_config_hash),
                    codex_auth_file: state.codex_auth_file || (state.mode === 'auth_file' ? state.selected_file : null),
                    custom_base_url: state.mode === 'custom' ? state.custom_base_url : null,
                    capacity_retry: normalizeCapacityRetrySettings(state.capacity_retry),
                    priority: normalizePrioritySettings(state.priority),
                    scheduling: normalizeSchedulingSettings(state.scheduling),
                    codex_connection: { status: state.mode !== 'key' ? 'not_managed' :
                        !configuration.matches ? 'config_mismatch' : verified ? 'verified' : 'pending',
                        config_matches: configuration.matches, provider: configuration.provider || null,
                        verified_at: verified ? codexConnection.at : null },
                    port: server.address().port, lan_enabled: Boolean(initial.lan_enabled),
                    lan_addresses: lanAddresses(), ...metrics });
                return;
            }
            if (url.pathname === '/admin/accounts' && request.method === 'GET') {
                const accounts = [];
                const workBuddyDesktop = [];
                // 自动把 WorkBuddy 桌面端加密授权文件（如 workbuddy-desktop.info）解密同步为普通账号文件；
                // 密钥来自环境变量 WORKBUDDY_ATREST_KEY，或数据目录 / 授权目录下的 workbuddy-atrest.key。
                const atRestKey = await loadWorkBuddyAtRestKey([
                    path.join(directory, 'workbuddy-atrest.key'),
                    path.join(state.auth_directory, 'workbuddy-atrest.key'),
                ]);
                const entries = await fs.readdir(state.auth_directory, { withFileTypes: true });
                for (const entry of entries) {
                    if (!entry.isFile() || entry.name.endsWith('.json') || !entry.name.endsWith('.info')) continue;
                    const raw = await readJSON(path.join(state.auth_directory, entry.name)).catch(() => null);
                    if (!isWorkBuddyDesktopInfo(raw)) continue;
                    const tokens = decryptWorkBuddyDesktopInfo(raw, atRestKey);
                    if (tokens) {
                        await syncWorkBuddyDesktopAccount(state.auth_directory, entry.name, tokens).catch(() => null);
                        continue;
                    }
                    workBuddyDesktop.push({ name: entry.name, ...workBuddyDesktopSummary(raw) });
                }
                const listed = await fs.readdir(state.auth_directory, { withFileTypes: true }).catch(() => entries);
                for (const entry of listed) {
                    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
                    let record = await readJSON(accountPath(state, entry.name)).catch(() => ({}));
                    if (isWorkBuddyDesktopInfo(record)) {
                        const tokens = decryptWorkBuddyDesktopInfo(record, atRestKey);
                        if (!tokens) {
                            workBuddyDesktop.push({ name: entry.name, ...workBuddyDesktopSummary(record) });
                            continue;
                        }
                        try {
                            await syncWorkBuddyDesktopAccount(state.auth_directory, entry.name, tokens);
                            record = await readJSON(accountPath(state, entry.name)).catch(() => ({}));
                        } catch {
                            workBuddyDesktop.push({ name: entry.name, ...workBuddyDesktopSummary(record) });
                            continue;
                        }
                    }
                    const stat = await fs.stat(accountPath(state, entry.name));
                    let base;
                    if (isDeepSeek(record)) {
                        try { base = deepSeekSettings(record).base_url; } catch { base = null; }
                    }
                    let workBuddy = null;
                    if (isWorkBuddy(record)) {
                        try {
                            workBuddy = { model: workBuddySettings(record).model, profile: workBuddyProfile(record),
                                ...workBuddyExpiry(record) };
                        } catch { workBuddy = null; }
                    }
                    accounts.push({ name: entry.name, modifiedAt: stat.mtime.toISOString(),
                        provider: isCodeBuddy(record) ? 'codebuddy-cli' : isWorkBuddy(record) ? 'workbuddy'
                            : isDeepSeek(record) ? 'deepseek' : 'openai',
                        ...(isDeepSeek(record) ? { base_url: base, fixed_model: deepSeekSettings(record).fixed_model || null } : {}),
                        ...(isCodeBuddy(record) ? { cli_path: record.cli_path, model: record.model } : {}),
                        ...(isWorkBuddy(record) ? { model: workBuddy?.model || null, workbuddy: workBuddy } : {}),
                        tokenExpiresAt: claims(record.tokens?.access_token || '').exp || null,
                        active: entry.name === state.selected_file });
                }
                const order = (await priorityEntries(state)).map(item => item.name);
                accounts.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
                sendJSON(response, 200, { accounts,
                    ...(workBuddyDesktop.length ? { workbuddy_desktop: workBuddyDesktop } : {}),
                    authDirectory: state.auth_directory });
                return;
            }
            if (url.pathname === '/admin/statistics' && request.method === 'GET') {
                const files = [];
                for (const entry of await fs.readdir(state.auth_directory, { withFileTypes: true })) {
                    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
                    const record = await readJSON(accountPath(state, entry.name)).catch(error => {
                        if (error.code === 'ENOENT' || error instanceof SyntaxError) return {};
                        throw error;
                    });
                    files.push(usageAccount(entry.name, record));
                }
                sendJSON(response, 200, { ...await (url.searchParams.has('period') ? statistics.range(Object.fromEntries(url.searchParams)) : statistics.periods()),
                    files: files.sort((a, b) => a.name.localeCompare(b.name)), authDirectory: state.auth_directory });
                return;
            }
            if (url.pathname === '/admin/request-logs' && request.method === 'GET') {
                const filter = new URL(request.url, 'http://127.0.0.1').searchParams.get('filter') || 'all';
                const pageSize = 15, total = requestLog.count(filter), totalPages = Math.max(1, Math.ceil(total / pageSize));
                sendJSON(response, 200, { logs: requestLog.list(pageSize, 0, filter), page: 1, pageSize, total, totalPages, filter }); return;
            }
            if (url.pathname.startsWith('/admin/request-logs/') && request.method === 'GET') {
                const item = requestLog.get(Number(url.pathname.slice('/admin/request-logs/'.length)));
                if (!item) throw new ProxyError('Request record not found.', 'request_log_not_found', 404);
                sendJSON(response, 200, item); return;
            }
            if (url.pathname === '/admin/settings' && request.method === 'GET') {
                sendJSON(response, 200, { capacity_retry: normalizeCapacityRetrySettings(state.capacity_retry), scheduling: normalizeSchedulingSettings(state.scheduling) }); return;
            }
            if (url.pathname === '/admin/config-test' && request.method === 'GET') {
                const result = await inspectConfiguration(state, path.join(codexHome, 'config.toml'));
                sendJSON(response, 200, { ok: result.matches, config: result }); return;
            }
            if (url.pathname === '/admin/codex-models' && request.method === 'GET') {
                sendJSON(response, 200, await codexModelsState({ directory, codexHome })); return;
            }
            if (url.pathname === '/admin/priority' && request.method === 'GET') {
                const entries = await priorityEntries(state);
                sendJSON(response, 200, { priority: normalizePrioritySettings(state.priority), entries }); return;
            }
            if (url.pathname.startsWith('/admin/') && request.method === 'POST') {
                const input = await bodyJSON(request);
                name = input.name;
                requestBody = input;
                if (url.pathname === '/admin/request-logs') {
                    const filter = ['all', 'errors', 'capacity', 'network'].includes(input.filter) ? input.filter : 'all';
                    const pageSize = 15, total = requestLog.count(filter), totalPages = Math.max(1, Math.ceil(total / pageSize));
                    const page = Math.min(totalPages, Math.max(1, Number(input.page) || 1));
                    sendJSON(response, 200, { logs: requestLog.list(pageSize, (page - 1) * pageSize, filter), page, pageSize, total, totalPages, filter }); return;
                }
                if (url.pathname === '/admin/settings') {
                    const capacityRetry = normalizeCapacityRetrySettings(input.capacity_retry);
                    const scheduling = normalizeSchedulingSettings(input.scheduling === undefined ? state.scheduling : input.scheduling);
                    await locked(path.join(directory, 'state.mutex'), async () => {
                        const latest = await readJSON(statePath);
                        latest.capacity_retry = capacityRetry;
                        latest.scheduling = scheduling;
                        await writeJSON(statePath, latest);
                        initial.capacity_retry = capacityRetry;
                        initial.scheduling = scheduling;
                    });
                    sendJSON(response, 200, { ok: true, capacity_retry: capacityRetry, scheduling }); return;
                }
                if (url.pathname === '/admin/priority') {
                    const priority = normalizePrioritySettings(input.priority);
                    await locked(path.join(directory, 'state.mutex'), async () => { const latest = await readJSON(statePath); latest.priority = priority; await writeJSON(statePath, latest); });
                    sendJSON(response, 200, { ok: true, priority }); return;
                }
                if (url.pathname === '/admin/codebuddy') {
                    if (input.detect === true) {
                        const cli_path = await detectCodeBuddy();
                        sendJSON(response, 200, { ok: true, cli_path });
                        return;
                    }
                    if (typeof name !== 'string' || !name.endsWith(codeBuddySuffix) || name === codeBuddySuffix)
                        throw new ProxyError('CodeBuddy 配置无效。', 'invalid_codebuddy_config', 400);
                    const file = accountPath(state, name);
                    if (input.check === true) {
                        const record = await readJSON(file).catch(error => {
                            if (error.code !== 'ENOENT') throw error;
                            return null;
                        });
                        if (!isCodeBuddy(record))
                            throw new ProxyError('CodeBuddy 配置无效。', 'invalid_codebuddy_config', 404);
                        await testCodeBuddy(codeBuddySettings(record));
                        sendJSON(response, 200, { ok: true });
                        return;
                    }
                    const settings = codeBuddySettings(input);
                    await testCodeBuddy(settings);
                    if (input.test !== true) {
                        await locked(path.join(directory, 'state.mutex'), async () => {
                            const latest = await readJSON(statePath);
                            if (latest.auth_directory !== state.auth_directory)
                                throw new ProxyError('账号配置已变化，请重新切换。', 'account_changed', 409);
                            const previous = await fs.lstat(file).catch(error => {
                                if (error.code !== 'ENOENT') throw error;
                                return null;
                            });
                            if (input.edit === true) {
                                if (!previous?.isFile() || !isCodeBuddy(await readJSON(file)))
                                    throw new ProxyError('CodeBuddy 配置无效。', 'invalid_codebuddy_config', 409);
                            } else if (previous)
                                throw new ProxyError('同名账号已存在，请换一个名称。', 'account_exists', 409);
                            await writeJSON(file, settings);
                        });
                    }
                    let codeBuddyCodexModel = null;
                    if (input.test !== true && state.selected_file === name)
                        codeBuddyCodexModel = await syncCodexModelForAccount(settings);
                    sendJSON(response, 200, { ok: true, name,
                        ...(codeBuddyCodexModel ? { codex_model: codeBuddyCodexModel } : {}) });
                    return;
                }
                if (url.pathname === '/admin/deepseek') {
                    let saved;
                    await locked(path.join(directory, 'state.mutex'), async () => {
                        const latest = await readJSON(statePath);
                        const file = accountPath(latest, name);
                        let previous;
                        try { previous = await readJSON(file); }
                        catch (error) { if (error.code !== 'ENOENT') throw error; }
                        if (input.edit === true) {
                            if (!previous || !isDeepSeek(previous))
                                throw new ProxyError('只能修改已有的 DeepSeek 账号。', 'invalid_account', 409);
                        } else if (previous) throw new ProxyError('同名账号已存在，请换一个名称。', 'account_exists', 409);
                        const settings = deepSeekSettings({ base_url: input.base_url, fixed_model: input.fixed_model,
                            api_key: input.edit === true && input.api_key === ''
                                ? previous.DEEPSEEK_API_KEY ?? previous.api_key : input.api_key });
                        saved = { provider: 'deepseek', base_url: settings.base_url,
                            DEEPSEEK_API_KEY: settings.api_key, fixed_model: String(input.fixed_model || '').trim() };
                        await writeJSON(file, saved);
                    });
                    const deepSeekCodexModel = state.selected_file === name ? await syncCodexModelForAccount(saved) : null;
                    sendJSON(response, 200, { ok: true, name, ...(deepSeekCodexModel ? { codex_model: deepSeekCodexModel } : {}) });
                    return;
                }
                if (url.pathname === '/admin/workbuddy') {
                    if (input.models === true) {
                        sendJSON(response, 200, { ok: true, models: workBuddyModelList() });
                        return;
                    }
                    if (typeof name !== 'string' || !name.trim()) {
                        throw new ProxyError('请填写 WorkBuddy 账号名称。', 'invalid_workbuddy_account', 400);
                    }
                    const fileName = workBuddyFileName(name);
                    const file = accountPath(state, fileName);
                    if (input.credits === true) {
                        const stored = await readJSON(file).catch(error => {
                            if (error.code !== 'ENOENT') throw error;
                            return null;
                        });
                        if (!isWorkBuddy(stored)) throw new ProxyError('WorkBuddy 授权文件无效。', 'invalid_workbuddy_account', 404);
                        const record = await credentials.get(file);
                        const { credits } = await workBuddyCreditsFor(file, record);
                        sendJSON(response, 200, { ok: true, account: fileName, credits });
                        return;
                    }
                    if (input.check === true) {
                        const record = await readJSON(file).catch(error => {
                            if (error.code !== 'ENOENT') throw error;
                            return null;
                        });
                        if (!isWorkBuddy(record)) throw new ProxyError('WorkBuddy 授权文件无效。', 'invalid_workbuddy_account', 404);
                        // 检测授权时同步维护凭据：会话令牌临期则刷新，ck_ Key 临期或过期则重铸并写回文件。
                        const ensured = await ensureWorkBuddyRecord(file, record, fetchUpstream);
                        sendJSON(response, 200, { ok: true, profile: workBuddyProfile(ensured),
                            expiry: workBuddyExpiry(ensured), model: workBuddySettings(ensured).model });
                        return;
                    }
                    let previous = null;
                    let next;
                    if (input.edit === true) {
                        previous = await readJSON(file).catch(error => {
                            if (error.code !== 'ENOENT') throw error;
                            return null;
                        });
                        if (!isWorkBuddy(previous)) throw new ProxyError('只能修改已有的 WorkBuddy 账号。', 'invalid_account', 409);
                        next = input.auth !== undefined
                            ? workBuddyImportRecord(input.auth, input.model ?? previous.model)
                            : normalizeWorkBuddyRecord(previous, { model: normalizeWorkBuddyModel(input.model ?? previous.model) });
                    } else {
                        next = workBuddyImportRecord(input.auth, input.model);
                    }
                    await locked(path.join(directory, 'state.mutex'), async () => {
                        const latest = await readJSON(statePath);
                        if (latest.auth_directory !== state.auth_directory)
                            throw new ProxyError('账号配置已变化，请重新切换。', 'account_changed', 409);
                        const existing = await fs.lstat(file).catch(error => {
                            if (error.code !== 'ENOENT') throw error;
                            return null;
                        });
                        if (input.edit === true && !existing?.isFile())
                            throw new ProxyError('只能修改已有的 WorkBuddy 账号。', 'invalid_account', 409);
                        if (input.edit !== true && existing)
                            throw new ProxyError('同名账号已存在，请换一个名称。', 'account_exists', 409);
                        await writeJSON(file, next);
                    });
                    let ensured;
                    try {
                        // 写入后立即用真实上游验证：必要时刷新会话令牌并铸造 ck_ API Key。
                        ensured = await ensureWorkBuddyRecord(file, next, fetchUpstream, { forceMint: true });
                    } catch (error) {
                        // 验证失败回滚，避免留下无法使用的账号文件。
                        if (previous) await writeJSON(file, previous).catch(() => {});
                        else await fs.rm(file, { force: true }).catch(() => {});
                        throw error;
                    }
                    let workBuddyCodexModel = null;
                    if (state.selected_file === fileName) workBuddyCodexModel = await syncCodexModelForAccount(ensured);
                    sendJSON(response, 200, { ok: true, name: fileName, model: ensured.model,
                        profile: workBuddyProfile(ensured),
                        ...(workBuddyCodexModel ? { codex_model: workBuddyCodexModel } : {}) });
                    return;
                }
                if (url.pathname === '/admin/custom') {
                    await configureCustom(directory, input.base_url, input.api_key, path.join(codexDirectory, 'config.toml'), path.join(codexDirectory, 'auth.json'));
                    configurationGeneration++;
                    codexConnection = null;
                    sendJSON(response, 200, { ok: true, base_url: String(input.base_url).replace(/\/$/, '') });
                    return;
                }
                if (url.pathname === '/admin/codex-api') {
                    const account = await readJSON(accountPath(state, input.name));
                    const settings = deepSeekSettings(account);
                    await configureCustom(directory, settings.base_url, settings.api_key, path.join(codexHome, 'config.toml'), path.join(codexHome, 'auth.json'));
                    configurationGeneration++; codexConnection = null;
                    sendJSON(response, 200, { ok: true, base_url: settings.base_url }); return;
                }
                if (url.pathname === '/admin/select') {
                    const stored = typeof name === 'string' && name.endsWith(codeBuddySuffix)
                        ? await readJSON(accountPath(state, name)).catch(() => null) : null;
                    const selected = isCodeBuddy(stored) ? stored : await selectedRecord(name);
                    // Validate account access before committing the global route.
                    if (isDeepSeek(selected)) {
                        const target = upstream(selected, 'models');
                        const check = await fetchUpstream(target.url, { headers: { Authorization: `Bearer ${target.token}` },
                            redirect: 'manual', signal: AbortSignal.timeout(20000) });
                        if (!check.ok) throw await responseError(check);
                        await check.body?.cancel();
                    } else if (isCodeBuddy(selected)) await testCodeBuddy(codeBuddySettings(selected));
                    else if (isWorkBuddy(selected)) { /* selectedRecord 已校验并确保 WorkBuddy 会话令牌与 ck_ Key 可用。 */ }
                    else await usage(name);
                    await locked(path.join(directory, 'state.mutex'), async () => {
                        const latest = await readJSON(statePath);
                        if (isDeepSeek(selected) || isCodeBuddy(selected) || isWorkBuddy(selected)) {
                            const current = await readJSON(accountPath(latest, name));
                            if (latest.auth_directory !== state.auth_directory || JSON.stringify(current) !== JSON.stringify(selected))
                                throw new ProxyError('账号配置已变化，请重新切换。', 'account_changed', 409);
                        }
                        if (latest.mode === 'auth_file' && !latest.codex_auth_file) latest.codex_auth_file = latest.selected_file;
                        latest.selected_file = name;
                        await writeJSON(statePath, latest);
                    });
                    metrics.last_error = null;
                    const selectedCodexModel = await syncCodexModelForAccount(selected);
                    sendJSON(response, 200, { ok: true, selected_file: name, codex_model: selectedCodexModel });
                    return;
                }
                if (url.pathname === '/admin/usage') { sendJSON(response, 200, await usage(name)); return; }
                if (url.pathname === '/admin/renew') {
                    await credentials.get(accountPath(state, name), { force: Boolean(input.force) });
                    sendJSON(response, 200, { ok: true });
                    return;
                }
                if (url.pathname === '/admin/configure') {
                    await configure(directory, path.join(codexHome, 'config.toml'));
                    configurationGeneration++;
                    codexConnection = null;
                    sendJSON(response, 200, { ok: true });
                    return;
                }
                if (url.pathname === '/admin/auth-file') {
                    name = input.name || state.codex_auth_file || state.selected_file;
                    if (!name) throw new ProxyError('请先选择 Codex 直连账号。', 'no_account_selected', 400);
                    // Switching a local authorization file is an explicit file operation,
                    // not a renewal or entitlement check. Even expired credentials may be copied.
                    const record = await readJSON(accountPath(state, name));
                    await configureAuthFile(directory, record, path.join(codexHome, 'config.toml'), path.join(codexHome, 'auth.json'), name);
                    metrics.last_error = null;
                    sendJSON(response, 200, { ok: true });
                    return;
                }
                if (url.pathname === '/admin/unconfigure') {
                    await unconfigure(directory);
                    sendJSON(response, 200, { ok: true });
                    return;
                }
                if (url.pathname === '/admin/restore') {
                    await restore(directory);
                    sendJSON(response, 200, { ok: true });
                    return;
                }
                if (url.pathname === '/admin/codex-models') {
                    const options = { directory, codexHome };
                    let modelResult = null;
                    if (input.action === 'switch-model') await setCodexModel(options, input.model);
                    else if (input.action === 'ensure-model') modelResult = await ensureAndSwitchModel(options, input.model);
                    else if (input.action === 'import-workbuddy') modelResult = await importWorkBuddyModels(options);
                    else if (input.action === 'set-mode') await setModelCatalogMode(options, input.mode);
                    else if (input.action === 'create-model') await createCodexModel(options, input.entry);
                    else if (input.action === 'update-model') await updateCodexModel(options, input.slug, input.entry);
                    else if (input.action === 'delete-model') await deleteCodexModel(options, input.slug);
                    else if (input.action === 'entry') {
                        const entry = await getCodexModelEntry(options, input.source, input.slug);
                        sendJSON(response, 200, { ok: true, entry });
                        return;
                    } else throw new ProxyError('不支持的模型操作。', 'invalid_action', 400);
                    sendJSON(response, 200, { ok: true, ...(modelResult ? { model_result: modelResult } : {}),
                        ...(await codexModelsState({ directory, codexHome })) });
                    return;
                }
            }
            const routes = { '/v1/responses': ['POST', 'responses'],
                '/v1/chat/completions': ['POST', 'chat/completions'],
                '/v1/responses/compact': ['POST', 'responses/compact'], '/v1/models': ['GET', 'models'] };
            const route = routes[url.pathname];
            if (paused) throw new ProxyError('代理正在更新网络设置，请稍后重试。', 'proxy_restarting', 503);
            if (!route || route[0] !== request.method) throw new ProxyError('Unsupported gateway route.', 'unsupported_route', 404);
            shouldRecord = route[1] !== 'models';
            name = state.selected_file;
            let file = accountPath(state, name);
            let prefetchedRequest = null;
            let preserveSelection = false;
            const stored = name.endsWith(codeBuddySuffix) ? await readJSON(file).catch(() => null) : null;
            if (isCodeBuddy(stored)) {
                const settings = codeBuddySettings(stored);
                requestModel = settings.model;
                if (route[1] === 'models') {
                    sendJSON(response, 200, { object: 'list', data: [{ id: settings.model, object: 'model', owned_by: 'codebuddy' }] });
                    return;
                }
                if (route[1] === 'responses/compact')
                    throw new ProxyError('CodeBuddy CLI 仅支持无工具的文本请求。', 'codebuddy_text_only', 400);
                requestBody = await bodyJSON(request);
                const chat = route[1] === 'chat/completions';
                if (requestBody.stream != null && typeof requestBody.stream !== 'boolean')
                    throw new ProxyError('stream 必须为 true 或 false。', 'invalid_stream', 400);
                const requestedModel = typeof requestBody.model === 'string' ? requestBody.model.trim() : '';
                if (requestedModel && requestedModel !== settings.model) {
                    // 客户端请求的是其他模型时不能由 WorkBuddy/CodeBuddy 账号代答，改走常规出口账号。
                    const fallback = await codeBuddyFallbackAccount(state, requestedModel, name);
                    if (!fallback)
                        throw new ProxyError(`CodeBuddy 账号仅支持模型 ${settings.model}，且没有支持模型 ${requestedModel} 的其他可用出口账号。`,
                            'codebuddy_model_mismatch', 400);
                    name = fallback.name;
                    file = fallback.file;
                    prefetchedRequest = requestBody;
                    preserveSelection = true;
                } else {
                    const prompt = codeBuddyPrompt(requestBody, chat);
                    controller = new AbortController();
                    controllers.add(controller);
                    response.once('close', () => { if (!response.writableEnded) controller.abort(); });
                    if (response.destroyed) controller.abort();
                    metrics.in_flight++;
                    active = true;
                    pendingRequest = new Promise(resolve => { finishRequest = resolve; });
                    pendingRequests.add(pendingRequest);
                    const reply = await runCodeBuddy(settings, prompt, controller.signal);
                    const id = (chat ? 'chatcmpl_' : 'resp_') + randomUUID();
                    const created = Math.floor(Date.now() / 1000);
                    const message = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', status: 'completed',
                        content: [{ type: 'output_text', text: reply, annotations: [] }] };
                    const completed = chat
                        ? { id, object: 'chat.completion', created, model: settings.model,
                            choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }
                        : { id, object: 'response', created_at: created, model: settings.model, status: 'completed', output: [message] };
                    if (!requestBody.stream) sendJSON(response, 200, completed);
                    else {
                        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
                        if (chat) {
                            const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({ id, object: 'chat.completion.chunk',
                                created, model: settings.model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
                            response.write(chunk({ role: 'assistant', content: reply }, null));
                            response.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
                        } else {
                            let sequence_number = 0;
                            const event = (type, data) => response.write('event: ' + type + '\ndata: ' +
                                JSON.stringify({ type, sequence_number: sequence_number++, ...data }) + '\n\n');
                            event('response.created', { response: { ...completed, status: 'in_progress', output: [] } });
                            event('response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] } });
                            event('response.content_part.added', { output_index: 0, item_id: message.id, content_index: 0,
                                part: { type: 'output_text', text: '', annotations: [] } });
                            event('response.output_text.delta', { output_index: 0, item_id: message.id, content_index: 0, delta: reply });
                            event('response.output_text.done', { output_index: 0, item_id: message.id, content_index: 0, text: reply });
                            event('response.content_part.done', { output_index: 0, item_id: message.id, content_index: 0, part: message.content[0] });
                            event('response.output_item.done', { output_index: 0, item: message });
                            event('response.completed', { response: completed });
                            response.end();
                        }
                    }
                    metrics.last_account = name;
                    metrics.completed_requests++;
                    return;
                }
            }
            const queue = (await priorityEntries(state)).filter(item => item.enabled).map(item => item.name);
            // 每轮重试都从第一个启用的优先级账号开始；手动选中的排除账号保留为最后兜底。
            const accountOrder = preserveSelection ? [name, ...queue.filter(item => item !== name)]
                : normalizePrioritySettings(state.priority).enabled
                    ? (queue.includes(name) ? queue : [name, ...queue]) : [name];
            const triedAccounts = new Set();
            let record;
            async function switchQueuedAccount({ allowKeepAlive = false } = {}) {
                if (!accountOrder.length) return false;
                const scheduling = normalizeSchedulingSettings(state.scheduling);
                while (true) {
                    const candidates = accountOrder;
                    if (!scheduleInput) {
                        const next = candidates.find(candidate => !triedAccounts.has(candidate));
                        if (!next) return false;
                        triedAccounts.add(next);
                        try {
                            const nextFile = next === '__custom__' ? file : accountPath(state, next);
                            record = next === '__custom__'
                                ? { provider: 'custom', base_url: state.custom_base_url,
                                    api_key: (await readJSON(path.join(codexHome, 'auth.json'))).OPENAI_API_KEY }
                                : await credentials.get(nextFile);
                            name = next; file = nextFile;
                            return true;
                        } catch (error) {
                            attemptErrors.push({ attempt: attemptCount, account: next, status: error.status || 401,
                                code: error.code || 'account_unavailable', message: error.message || 'Account unavailable.' });
                        }
                        continue;
                    }
                    const lease = await scheduler.acquire(candidates, scheduleInput, scheduling, triedAccounts,
                        controller?.signal, { ordered: true });
                    if (!lease) {
                        if (!allowKeepAlive || !scheduling.keep_alive) return false;
                        triedAccounts.clear();
                        await waitWithSignal(scheduling.keep_alive_wait_ms, controller?.signal);
                        continue;
                    }
                    const next = lease.name;
                    try {
                        const nextFile = next === '__custom__' ? file : accountPath(state, next);
                        const nextRecord = next === '__custom__'
                            ? { provider: 'custom', base_url: state.custom_base_url,
                                api_key: (await readJSON(path.join(codexHome, 'auth.json'))).OPENAI_API_KEY }
                            : await credentials.get(nextFile);
                        triedAccounts.add(next);
                        schedulerLease?.release(tokenUsage?.total_tokens);
                        schedulerLease = lease;
                        name = next;
                        file = nextFile;
                        record = nextRecord;
                        scheduler.register(name, usageAccount(name, record).id);
                        if (name !== '__custom__' && !preserveSelection) await locked(path.join(directory, 'state.mutex'), async () => { const latest = await readJSON(statePath); latest.selected_file = name; await writeJSON(statePath, latest); });
                        return true;
                    } catch (error) {
                        lease.release(undefined, false);
                        triedAccounts.add(next);
                        attemptErrors.push({ attempt: attemptCount, account: next,
                            status: error.status || 401, code: error.code || 'account_unavailable',
                            message: error.message || 'Account unavailable.' });
                    }
                }
                /* c8 ignore next */
                return false;
            }
            try {
                record = await credentials.get(file);
            } catch (initialError) {
                attemptErrors.push({ attempt: 0, account: name,
                    status: initialError.status || 401,
                    code: initialError.code || 'token_refresh_failed',
                    message: initialError.message || 'Token refresh failed.' });
                if (!(await switchQueuedAccount())) throw initialError;
            }
            if (route[1] === 'models' && isWorkBuddy(record)) {
                sendJSON(response, 200, { object: 'list', data: workBuddyModelList().map(model => ({
                    id: model.id, object: 'model', owned_by: 'workbuddy' })) });
                return;
            }
            let body;
            let stream = false;
            let upstreamStream = false;
            let workBuddyInput = null;
            if (request.method === 'POST') {
                const input = prefetchedRequest ?? await bodyJSON(request);
                prefetchedRequest = null;
                requestBody = input;
                scheduleInput = input;
                requestModel = typeof input.model === 'string' ? input.model : null;
                if (isWorkBuddy(record)) {
                    if (route[1] === 'responses/compact')
                        throw new ProxyError('WorkBuddy 未提供 Responses compact 接口。', 'unsupported_wire_api', 400);
                    if (route[1] === 'responses') {
                        if (input.stream != null && typeof input.stream !== 'boolean')
                            throw new ProxyError('stream 必须为 true 或 false。', 'invalid_stream', 400);
                    } else if (typeof input.stream !== 'undefined' && typeof input.stream !== 'boolean') {
                        throw new ProxyError('stream 必须为 true 或 false。', 'invalid_stream', 400);
                    }
                    stream = input.stream === true;
                    requestModel = resolveWorkBuddyModel(input.model, workBuddySettings(record).model);
                    workBuddyInput = input;
                } else {
                    const selectedUpstream = upstream(record, route[1]);
                    if (selectedUpstream.fixed_model) {
                        input.model = selectedUpstream.fixed_model;
                        requestModel = input.model;
                    }
                    if (input.previous_response_id) throw new ProxyError('Send full conversation input when using account switching.', 'unsupported_continuation', 400);
                    if (route[1] === 'responses/compact' && isDeepSeek(record)) {
                        throw new ProxyError('DeepSeek 未提供 Responses compact 接口。', 'unsupported_wire_api', 400);
                    }
                    if (route[1] === 'responses') {
                        if (input.stream != null && typeof input.stream !== 'boolean') {
                            throw new ProxyError('stream 必须为 true 或 false。', 'invalid_stream', 400);
                        }
                        stream = input.stream === true;
                        const legacy = upstream(record, route[1]).url.startsWith('https://chatgpt.com/backend-api/codex/');
                        upstreamStream = legacy || stream;
                        input.store = false;
                        input.stream = upstreamStream;
                        if (legacy) {
                            input.instructions ??= '';
                            if (typeof input.input === 'string') input.input = [{ role: 'user',
                                content: [{ type: 'input_text', text: input.input }] }];
                        }
                    }
                    if (route[1] === 'chat/completions') {
                        if (typeof input.stream !== 'undefined' && typeof input.stream !== 'boolean')
                            throw new ProxyError('stream 必须为 true 或 false。', 'invalid_stream', 400);
                        stream = input.stream === true;
                        upstreamStream = stream;
                    }
                    body = JSON.stringify(input);
                }
            }
            if (request.method === 'POST') {
                if (!(await switchQueuedAccount())) throw new ProxyError('所有代理出口账号都达到调度阈值或处于冷却状态，请稍后重试。', 'all_accounts_rate_limited', 429);
                // 兜底切换后出口账号类型可能变化：确保正文与当前账号类型匹配。
                if (!isWorkBuddy(record) && body === undefined && requestBody) body = JSON.stringify(requestBody);
            }
            controller = new AbortController();
            controllers.add(controller);
            if (request.method === 'POST') statisticsAccount = usageAccount(name, record);
            admittedGeneration = configurationGeneration;
            if (state.mode === 'key') admittedConfiguration = await inspectConfiguration(state, path.join(codexHome, 'config.toml'));
            response.once('close', () => { if (!response.writableEnded) controller.abort(); });
            metrics.in_flight++;
            active = true;
            pendingRequest = new Promise(resolve => { finishRequest = resolve; });
            pendingRequests.add(pendingRequest);
            let result;
            let capacityRetries = 0;
            let workBuddyRenewed = false;
            const capacityRetry = normalizeCapacityRetrySettings(state.capacity_retry);
            for (let attempt = 0; normalizeSchedulingSettings(state.scheduling).keep_alive || attempt < 2 + capacityRetry.max_retries; attempt++) {
                if (isWorkBuddy(record)) {
                    if (route[1] === 'responses/compact')
                        throw new ProxyError('WorkBuddy 未提供 Responses compact 接口。', 'unsupported_wire_api', 400);
                    const input = workBuddyInput ?? requestBody;
                    try {
                        const completed = await proxyWorkBuddy({ record, route: route[1], input, response, fetchUpstream });
                        requestModel = completed.model;
                        tokenUsage = completed.usage;
                        metrics.last_account = name;
                        metrics.completed_requests++;
                        completionCounted = true;
                        return;
                    } catch (error) {
                        attemptCount++;
                        attemptErrors.push({ attempt: attemptCount, account: name, status: error.status || 502,
                            code: error.code || 'workbuddy_failed', message: error.message || 'WorkBuddy request failed.' });
                        // 流式响应已开始写出后无法改道，直接按错误收尾。
                        if (response.headersSent) throw error;
                        // 参考 Codex 的 401 刷新逻辑：API Key 失效或过期时立即用会话令牌重铸并重试一次当前账号。
                        if (error.code === 'workbuddy_unauthorized' && !workBuddyRenewed) {
                            workBuddyRenewed = true;
                            triedAccounts.add(name);
                            try {
                                record = await credentials.get(file, { forceMint: true, failedKey: record.workbuddy_key?.key });
                            } catch (renewError) {
                                attemptErrors.push({ attempt: attemptCount, account: name, status: renewError.status || 401,
                                    code: renewError.code || 'workbuddy_renew_failed',
                                    message: renewError.message || 'WorkBuddy authorization renewal failed.' });
                                if (await switchQueuedAccount({ allowKeepAlive: true })) {
                                    statisticsAccount = usageAccount(name, record);
                                    attempt = -1;
                                    continue;
                                }
                                throw renewError;
                            }
                            attempt = -1;
                            continue;
                        }
                        const retryable = ['workbuddy_unauthorized', 'workbuddy_rate_limited', 'workbuddy_upstream_unavailable']
                            .includes(error.code);
                        if (retryable && await switchQueuedAccount({ allowKeepAlive: true })) {
                            statisticsAccount = usageAccount(name, record);
                            attempt = -1;
                            continue;
                        }
                        throw error;
                    }
                }
                const target = upstream(record, route[1]);
                if (!target.token) throw new ProxyError('Account has no usable token.', 'login_required', 401);
                const headers = { Authorization: `Bearer ${target.token}`, 'Content-Type': 'application/json',
                    Accept: upstreamStream ? 'text/event-stream' : 'application/json',
                    originator: 'codex_cli_rs', 'User-Agent': 'codex_cli_rs/0.159.2' };
                if (record.tokens?.account_id && !record.OPENAI_API_KEY) headers['ChatGPT-Account-Id'] = record.tokens.account_id;
                for (const key of ['session_id', 'conversation_id', 'openai-beta', 'x-codex-turn-metadata']) {
                    if (request.headers[key]) headers[key] = request.headers[key];
                }
                try {
                    result = await fetchUpstream(target.url, { method: request.method, headers, body,
                        redirect: 'manual', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]) });
                } catch (error) {
                    // 连接失败没有 HTTP 响应，纳入与容量错误相同的内部重试策略，
                    // 避免把运行时的 502 Bad Gateway 直接暴露给 Codex。
                    attemptCount++;
                    attemptErrors.push({ attempt: attemptCount, account: name, code: 'upstream_unavailable',
                        message: upstreamErrorDetail(error).slice(0, 500) });
                    if (controller.signal.aborted) throw error;
                    if (capacityRetry.enabled && capacityRetries < capacityRetry.max_retries && retryableStreamError(error)) {
                        capacityRetries++;
                        await waitRetry(capacityRetry);
                        attempt--;
                        continue;
                    }
                    if (await switchQueuedAccount({ allowKeepAlive: true })) {
                        statisticsAccount = usageAccount(name, record);
                        capacityRetries = 0;
                        attempt = -1;
                        continue;
                    }
                    const unavailable = new ProxyError('上游连接暂时不可用，请稍后重试。', 'upstream_unavailable', 503);
                    unavailable.cause = error;
                    throw unavailable;
                }
                attemptCount++;
                if (!result.ok) { const errorText = await result.clone().text().catch(() => ''); attemptErrors.push({ attempt: attemptCount, account: name, status: result.status, code: `upstream_http_${result.status}`, message: errorText.slice(0, 500) }); }
                if (result.ok && upstreamStream && stream) {
                    try {
                        const buffered = await bufferStream(result.body);
                        if (!streamCompleted(buffered) && capacityRetry.enabled && capacityRetries < capacityRetry.max_retries) {
                            capacityRetries++; await waitRetry(capacityRetry); attempt--; continue;
                        }
                        result = new Response(buffered, { status: result.status, headers: result.headers });
                    } catch (error) {
                        attemptErrors.push({ attempt: attemptCount, account: name, code: error.code || 'stream_error', message: error.message });
                        if (capacityRetry.enabled && capacityRetries < capacityRetry.max_retries && retryableStreamError(error)) { capacityRetries++; await waitRetry(capacityRetry); attempt--; continue; }
                        throw error;
                    }
                }
                if (capacityRetry.enabled && capacityRetries < capacityRetry.max_retries && await transientResponse(result)) {
                    capacityRetries++; await waitRetry(capacityRetry); attempt--; continue;
                }
                const errorKey = `${name}`;
                if (!result.ok) { const previous = recentErrors.get(errorKey); const now = Date.now(); const count = previous && now - previous.at < 60000 ? previous.count + 1 : 1; recentErrors.set(errorKey, { count, at: now }); } else recentErrors.delete(errorKey);
                if (!result.ok && result.status === 429) scheduler.rateLimited(name, retryAfterMs(result));
                const exhausted = !result.ok && (await quotaExhausted(result) || recentErrors.get(errorKey)?.count >= normalizePrioritySettings(state.priority).max_errors || await transientResponse(result));
                if (exhausted && await switchQueuedAccount({ allowKeepAlive: true })) { statisticsAccount = usageAccount(name, record); capacityRetries = 0; attempt = -1; continue; }
                if (result.status !== 401 || attempt !== 0 || record.OPENAI_API_KEY || isDeepSeek(record)) break;
                const error = await responseError(result);
                if (!retryableAuthCodes.has(error.code)) throw error;
                try {
                    record = await credentials.get(file, { force: true, failedToken: record.tokens.access_token });
                } catch (refreshError) {
                    // A revoked or reused refresh token must not strand the
                    // request on one account when priority switching is on.
                    // Treat the failed renewal as an account failure and try
                    // the next eligible account before exposing 401.
                    attemptErrors.push({ attempt: attemptCount, account: name,
                        status: refreshError.status || 401,
                        code: refreshError.code || 'token_refresh_failed',
                        message: refreshError.message || 'Token refresh failed.' });
                    if (await switchQueuedAccount({ allowKeepAlive: true })) {
                        statisticsAccount = usageAccount(name, record);
                        capacityRetries = 0;
                        attempt = -1;
                        continue;
                    }
                    throw refreshError;
                }
            }
            if (route[1] === 'models' && result.ok) {
                let catalog = await result.json();
                if (Array.isArray(catalog.models)) catalog = { object: 'list', data: catalog.models
                    .filter(item => item.slug).map(item => ({ id: item.slug, object: 'model', owned_by: 'openai' })) };
                sendJSON(response, result.status, catalog);
                return;
            }
            if (result && !result.ok) {
                requestErrorCode = `upstream_http_${result.status}`;
                requestErrorMessage = attemptErrors.at(-1)?.message || `Upstream returned HTTP ${result.status}.`;
            }
            const headers = { 'Cache-Control': 'no-store', 'Content-Type': result.headers.get('content-type') ||
                (route[1] === 'responses' && result.ok ? 'text/event-stream' : 'application/json') };
            for (const [key, value] of result.headers) {
                if (['retry-after', 'x-request-id'].includes(key) || key.startsWith('x-ratelimit-')) headers[key] = value;
            }
            if (!result.ok) void report(new ProxyError('Upstream request failed.', `upstream_http_${result.status}`, result.status), name);
            if (result.ok && route[1] === 'responses' && !stream &&
                (headers['Content-Type'].includes('text/event-stream'))) {
                const completed = await collectResponse(result.body, maxBody, value => {
                    if (normalizedUsage(value?.usage)) tokenUsage ||= value.usage;
                });
                sendJSON(response, result.status, completed, headers);
                metrics.last_account = name;
                metrics.completed_requests++;
                return;
            }
            if (result.ok && !headers['Content-Type'].includes('text/event-stream') && request.method === 'POST') {
                const completed = await result.json();
                tokenUsage = completed.usage;
                sendJSON(response, result.status, completed, headers);
                metrics.last_account = name;
                metrics.completed_requests++;
                return;
            }
            response.writeHead(result.status, headers);
            response.flushHeaders();
            if (result.body && result.ok && headers['Content-Type'].includes('text/event-stream')) {
                let observer = eventObserver(event => {
                    if (event.type === 'response.completed' && event.response?.status === 'completed') terminalCompleted = true;
                    if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type) &&
                        normalizedUsage(event.response?.usage)) tokenUsage ||= event.response.usage;
                    if (normalizedUsage(event.usage)) tokenUsage ||= event.usage;
                });
                function observe(chunk, finish = false) {
                    try { if (observer) { if (finish) observer.finish(); else observer.push(chunk); } }
                    catch { observer = null; void report(new ProxyError('用量事件解析失败。', 'usage_parse_failed'), name); }
                }
                const tap = new Transform({ transform(chunk, _encoding, callback) { observe(chunk); callback(null, chunk); },
                    flush(callback) { observe(null, true); callback(); } });
                await pipeline(Readable.fromWeb(result.body), tap, response);
            } else if (result.body) await pipeline(Readable.fromWeb(result.body), response);
            else response.end();
            metrics.last_account = name;
            metrics.completed_requests++;
            completionCounted = true;
        } catch (error) {
            requestErrorCode = error.code || 'upstream_unavailable';
            requestErrorMessage = upstreamErrorDetail(error);
            requestBody ??= error.requestBody;
            if (!controller?.signal.aborted) void report(error, name);
            if (!response.headersSent && !response.destroyed) {
                sendJSON(response, error.status || 503, { error: { code: error.code || 'upstream_unavailable',
                    message: error instanceof ProxyError ? error.message : 'The upstream connection failed.' } });
            } else response.destroy();
        } finally {
            schedulerLease?.release(tokenUsage?.total_tokens);
            if (shouldRecord) {
                try { await requestLog.record({ startedAt: requestStartedAt.toISOString(), finishedAt: new Date().toISOString(), method: request.method,
                    path: request.url, account: name, status: response.statusCode || null, success: (response.statusCode || 500) < 400,
                    durationMs: Date.now() - requestStartedAt.getTime(), requestBody,
                    responseBody: Buffer.concat(responseChunks).toString('utf8') || JSON.stringify({ error: { code: requestErrorCode, message: requestErrorMessage } }), errorCode: requestErrorCode || (response.statusCode >= 400 ? 'http_error' : null),
                    errorMessage: requestErrorMessage, model: requestModel, attemptCount: attemptCount || 1, errorEvents: attemptErrors }); }
                catch { /* Logging must never break a completed request. */ }
            }
            // Codex can close immediately after response.completed, before upstream EOF.
            // Count that completed inference, but never a stream canceled before its terminal event.
            if (active && terminalCompleted && !completionCounted && response.statusCode < 400) {
                metrics.last_account = name;
                metrics.completed_requests++;
            }
            // Only completed, authenticated, local Codex-client inference requests are evidence.
            // curl, LAN clients and health/model-list checks must not mark local Codex as connected.
            if (active && statisticsAccount && (response.writableFinished || terminalCompleted) && response.statusCode < 400 &&
                isLoopback(request.socket.remoteAddress) &&
                /codex/i.test(String(request.headers.originator || '') + ' ' + String(request.headers['user-agent'] || ''))) {
                const current = await readJSON(statePath).catch(() => null);
                if (current?.mode === 'key' && admittedConfiguration?.matches && admittedGeneration === configurationGeneration) {
                    const configuration = await inspectConfiguration(current, path.join(codexHome, 'config.toml'));
                    if (configuration.matches && configuration.fingerprint === admittedConfiguration.fingerprint)
                        codexConnection = { fingerprint: configuration.fingerprint, at: new Date().toISOString() };
                }
            }
            if (statisticsAccount && active) {
                try { await statistics.record(statisticsAccount, tokenUsage); }
                catch { await report(new ProxyError('Token 统计保存失败。', 'statistics_write_failed'), name); }
            }
            if (controller) controllers.delete(controller);
            if (active) metrics.in_flight--;
            if (finishRequest) { finishRequest(); pendingRequests.delete(pendingRequest); }
            finishHandler();
            pendingHandlers.delete(handlerDone);
        }
    });
    server.requestTimeout = 30000;
    server.headersTimeout = 15000;
    server.maxHeadersCount = 100;
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(initial.port, initial.lan_enabled ? '0.0.0.0' : '127.0.0.1', resolve);
    });
    return { server, metrics, requestLog, notifyError: report, pause: () => {
        if (metrics.in_flight) throw new ProxyError('请等待正在进行的请求结束后再修改网络设置。', 'requests_in_flight', 409);
        paused = true;
    }, close: () => {
        // 并发或重复关闭共享同一个 Promise，避免后到调用提前返回导致清理竞态。
        if (!closing) closing = (async () => {
            for (const controller of controllers) controller.abort();
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
            await Promise.allSettled([...pendingRequests, ...pendingHandlers]);
        })();
        return closing;
    } };
}

export async function localCall(directory, route, body) {
    const state = await readJSON(path.join(directory, 'proxy.json'));
    const response = await fetch(`http://127.0.0.1:${state.port}${route}`, {
        method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${state.key}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000) });
    const result = await response.json();
    if (!response.ok) throw new ProxyError(result.error?.message || 'Local proxy operation failed.', result.error?.code, response.status);
    return result;
}

export async function start(directory = defaultDirectory, options) {
    await initialize(directory);
    const state = await readJSON(path.join(directory, 'proxy.json'));
    if (!state.enabled) await syncActive(state.auth_directory, codexDirectory);
    return createGateway(directory, options);
}

async function main() {
    const args = process.argv.slice(2);
    const command = args[0] || 'serve';
    const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
    const directory = option('--directory') || defaultDirectory;
    const name = option('--account') && path.basename(option('--account'));
    if (command === 'serve') {
        const gateway = await start(directory);
        console.log(JSON.stringify({ ready: true, port: gateway.server.address().port }));
        for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, async () => { await gateway.close(); process.exit(0); });
        return;
    }
    let result;
    if (command === 'initialize') { await initialize(directory, name); result = { ok: true }; }
    else if (command === 'status') result = await localCall(directory, '/health');
    else if (command === 'select') result = await localCall(directory, '/admin/select', { name });
    else if (command === 'renew') result = await localCall(directory, '/admin/renew', { name, force: args.includes('--force') });
    else if (command === 'configure') result = await localCall(directory, '/admin/configure', {});
    else if (command === 'restore') result = await localCall(directory, '/admin/restore', {});
    else throw new ProxyError('Unknown gateway command.', 'invalid_command', 400);
    console.log(JSON.stringify(result));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.log(JSON.stringify({ error: error instanceof ProxyError ? error.message : 'Local proxy operation failed.', code: error.code || 'proxy_error' }));
        process.exitCode = 1;
    });
}
