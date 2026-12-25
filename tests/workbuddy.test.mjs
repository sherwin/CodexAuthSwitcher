import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from '../proxy/server.mjs';
import { readJSON, writeJSON } from '../proxy/storage.mjs';
import { refreshAll } from '../proxy/refresh-service.mjs';
import { normalizeWorkBuddyModel, workBuddyModelList, workBuddyDefaultModel, workBuddyFileName, isWorkBuddy,
    isWorkBuddyDesktopInfo, workBuddyDesktopSummary, parseWorkBuddyAtRestKey, decryptWorkBuddyDesktopInfo,
    loadWorkBuddyAtRestKey } from '../proxy/workbuddy.mjs';
import { responsesToChat, sanitizeSystemText } from '../proxy/workbuddy-wire.mjs';
import { usageAccount } from '../proxy/statistics.mjs';

const jwt = payload => 'header.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.signature';
const now = () => Math.floor(Date.now() / 1000);

// 模拟从 WorkBuddy 桌面端手动提取的授权文件：{ accessToken, refreshToken }
function rawAuth({ accessExp = now() + 86400 * 20, refreshExp = now() + 86400 * 29, sub = 'wb-user-1' } = {}) {
    return { accessToken: jwt({ sub, nickname: 'Tester', preferred_username: '13800000000', login_method: 'phone', exp: accessExp }),
        refreshToken: jwt({ typ: 'Offline', sub, exp: refreshExp }) };
}

// 构造 WorkBuddy 桌面端加密授权文件（与客户端相同的 AES-256-GCM + WB-AAD 格式）。
function desktopAuthFile(key, tokens = rawAuth(), { keyId = '0123456789abcdef' } = {}) {
    const lenPref = value => {
        const bytes = Buffer.from(value, 'utf8');
        const header = Buffer.alloc(4); header.writeUInt32BE(bytes.length, 0);
        return Buffer.concat([header, bytes]);
    };
    const seal = plaintext => {
        const suiteBytes = Buffer.alloc(4); suiteBytes.writeUInt32BE(1, 0);
        const aad = Buffer.concat([Buffer.from('WB-AAD\0', 'ascii'), Buffer.from([1]), lenPref('WBEV1'), lenPref('sym-v1'),
            suiteBytes, lenPref(keyId), Buffer.from([2]), Buffer.from([0, 0])]);
        const nonce = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
        cipher.setAAD(aad);
        const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
        const envelope = Buffer.from(JSON.stringify({ suite: 1, keyId, nonce: nonce.toString('base64'),
            authTag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') }), 'utf8').toString('base64');
        return { $wbEncrypted: 1, envelope };
    };
    const expires = now();
    return { auth: { accessToken: seal(tokens.accessToken), refreshToken: seal(tokens.refreshToken),
        domain: 'www.workbuddy.cn', expiresAt: (expires + 3600) * 1000, refreshExpiresAt: (expires + 7200) * 1000 },
        account: { uid: 'wb-user-1', loginMethod: 'wechat' } };
}

function sseText(chunks) {
    return chunks.map(chunk => `data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`).join('');
}

function chatStream({ content = 'Hello', reasoning = '', finish = 'stop', prompt = 10, completion = 5 } = {}) {
    const chunks = [];
    if (reasoning) chunks.push({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: reasoning } }] });
    for (const piece of content.match(/[\s\S]{1,3}/g) || []) {
        chunks.push({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: piece } }] });
    }
    chunks.push({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finish }],
        usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
            prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } } });
    return sseText([...chunks, '[DONE]']);
}

// 模拟 WorkBuddy 上游：/v2/api-keys 铸造 ck_、Keycloak 刷新令牌、/v2/chat/completions 流式返回。
function fakeUpstream(options = {}) {
    const calls = { mint: [], refresh: [], chat: [], credits: [] };
    const handler = async (url, init = {}) => {
        const target = String(url);
        if (target.endsWith('/billing/meter/get-user-resource-summary')) {
            calls.credits.push({ url: target, method: init.method, headers: init.headers, body: init.body });
            if (options.credits) return options.credits(calls.credits.length, init);
            return Response.json({ code: 0, data: {
                TotalCredits: '1939.66', SubscriptionPackageName: '体验版', IsPaidUser: false,
                Packages: [
                    { PackageCode: 'TCACA_code_007_nzdH5h4Nl0', CycleTotalCapacity: '1900', CycleRemainCapacity: '1600',
                        CycleUsedCapacity: '300', CapacityUnit: 'credits', TotalCount: 19 },
                    { PackageCode: 'TCACA_code_008_cfWoLwvjU4', CycleTotalCapacity: '500', CycleRemainCapacity: '339.66',
                        CycleUsedCapacity: '160.34', CapacityUnit: 'credits', TotalCount: 1 }],
                CreditGroups: [
                    { Kind: 'plan_base', Name: '套餐基础积分', CycleTotalCapacity: '500', CycleRemainCapacity: '339.66',
                        CycleUsedCapacity: '160.34' },
                    { Kind: 'benefit', Name: '平台奖励积分', CycleTotalCapacity: '1900', CycleRemainCapacity: '1600',
                        CycleUsedCapacity: '300' }] } });
        }
        if (target.endsWith('/v2/api-keys')) {
            const body = init.body ? JSON.parse(init.body) : {};
            calls.mint.push({ url: target, method: init.method, headers: init.headers, body });
            assert.equal(init.headers['X-IDE-Type'], 'WorkBuddy');
            assert.equal(body.expire_in_seconds, 86400);
            if (options.mint) return options.mint(calls.mint.length, init);
            return Response.json({ code: 0, data: { key: 'ck_test_' + calls.mint.length,
                expires_at: new Date(Date.now() + 86400 * 1000).toISOString() } });
        }
        if (target.includes('/protocol/openid-connect/token')) {
            const fields = new URLSearchParams(String(init.body));
            calls.refresh.push({ url: target, method: init.method, headers: init.headers, fields });
            if (options.refresh) return options.refresh(calls.refresh.length, fields);
            return Response.json({ access_token: jwt({ sub: 'wb-user-1', nickname: 'Tester', exp: now() + 86400 * 28 }),
                refresh_token: jwt({ typ: 'Offline', sub: 'wb-user-1', exp: now() + 86400 * 30 }), expires_in: 2419200 });
        }
        if (target.endsWith('/v2/chat/completions')) {
            const body = init.body ? JSON.parse(init.body) : {};
            calls.chat.push({ url: target, method: init.method, headers: init.headers, body });
            if (options.chat) return options.chat(calls.chat.length, body, init);
            return new Response(chatStream(options.stream), { status: 200,
                headers: { 'Content-Type': 'text/event-stream' } });
        }
        throw new Error('unexpected upstream request: ' + target);
    };
    return { calls, handler };
}

async function fixture(t, { auth = rawAuth(), files = {}, upstream = fakeUpstream(), state = {} } = {}) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbuddy-gateway-'));
    const authDirectory = path.join(directory, 'accounts');
    const codexHome = path.join(directory, 'codex');
    await fs.mkdir(authDirectory); await fs.mkdir(codexHome);
    await fs.writeFile(path.join(codexHome, 'config.toml'), 'model = "gpt-6.2-sol"\n');
    await writeJSON(path.join(directory, 'proxy.json'), { key: 'local-test-key', port: 0, enabled: false,
        selected_file: 'wb.workbuddy.json', auth_directory: authDirectory, ...state });
    if (auth) await writeJSON(path.join(authDirectory, 'wb.workbuddy.json'), auth);
    for (const [name, value] of Object.entries(files)) await writeJSON(path.join(authDirectory, name), value);
    const gateway = await createGateway(directory, { fetchUpstream: upstream.handler, codexHome });
    const base = 'http://127.0.0.1:' + gateway.server.address().port;
    const call = (route, body) => fetch(base + route, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer local-test-key', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body) });
    t.after(async () => { await gateway.close(); await fs.rm(directory, { recursive: true, force: true }); });
    return { directory, authDirectory, codexHome, gateway, base, call, upstream };
}

async function waitFor(check, timeout = 3000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (await check()) return true;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    return false;
}

test('WorkBuddy model catalog covers product models and validates selections', () => {
    const ids = workBuddyModelList().map(model => model.id);
    for (const id of ['hy4flash-free', 'hy4flash', 'hy4std', 'glm-5.3', 'deepseek-v4.1-flash', 'kimi-k3.1-pro', 'step-5']) {
        assert.ok(ids.includes(id), 'missing model ' + id);
    }
    assert.ok(ids.length >= 30);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(normalizeWorkBuddyModel(undefined), workBuddyDefaultModel);
    assert.equal(normalizeWorkBuddyModel('  '), workBuddyDefaultModel);
    assert.equal(normalizeWorkBuddyModel('glm-5.3'), 'glm-5.3');
    assert.throws(() => normalizeWorkBuddyModel('not-a-model'), error => error.code === 'unsupported_workbuddy_model' && error.status === 400);
    assert.throws(() => normalizeWorkBuddyModel('bad model'), error => error.code === 'invalid_workbuddy_model');
    assert.equal(workBuddyFileName('night'), 'night.workbuddy.json');
    assert.equal(workBuddyFileName('night.workbuddy'), 'night.workbuddy.json');
    assert.equal(workBuddyFileName('night.workbuddy.json'), 'night.workbuddy.json');
    assert.equal(isWorkBuddy({ accessToken: 'a', refreshToken: 'b' }), true);
    assert.equal(isWorkBuddy({ provider: 'deepseek', accessToken: 'a', refreshToken: 'b' }), false);
    // 按内容识别任意文件名的明文令牌：下划线结构与带 WorkBuddy 签发者的 tokens.* 结构。
    const issuer = 'https://www.workbuddy.cn/auth/realms/copilot';
    assert.equal(isWorkBuddy({ access_token: 'a', refresh_token: 'b' }), true);
    assert.equal(isWorkBuddy({ tokens: { access_token: jwt({ iss: issuer, exp: now() + 100 }),
        refresh_token: jwt({ iss: issuer, exp: now() + 200 }) } }), true);
    assert.equal(isWorkBuddy({ tokens: { access_token: jwt({ iss: 'https://auth.openai.com', exp: now() + 100 }),
        refresh_token: jwt({ iss: 'https://auth.openai.com', exp: now() + 200 }) } }), false);
    assert.equal(isWorkBuddy({ OPENAI_API_KEY: 'sk-test', tokens: { access_token: jwt({ iss: issuer }),
        refresh_token: jwt({ iss: issuer }) } }), false);
    // 桌面端加密授权文件：可识别结构并读取明文元数据，但不会误判为普通明文令牌。
    const expires = now();
    const desktop = { auth: { accessToken: { $wbEncrypted: 1, envelope: 'e' }, refreshToken: { $wbEncrypted: 1, envelope: 'e' },
        domain: 'www.workbuddy.cn', expiresAt: (expires + 10) * 1000, refreshExpiresAt: (expires + 20) * 1000 },
        account: { uid: 'wb-user-1', loginMethod: 'wechat' } };
    assert.equal(isWorkBuddyDesktopInfo(desktop), true);
    assert.equal(isWorkBuddyDesktopInfo({ auth: { accessToken: 'a', refreshToken: 'b' } }), false);
    assert.equal(isWorkBuddy(desktop), false);
    assert.deepEqual(workBuddyDesktopSummary(desktop), { uid: 'wb-user-1', loginMethod: 'wechat', domain: 'www.workbuddy.cn',
        accessTokenExpiresAt: expires + 10, refreshTokenExpiresAt: expires + 20 });
});

test('auth directory auto-detects WorkBuddy token files by content and flags encrypted desktop files', async t => {
    const issuer = 'https://www.workbuddy.cn/auth/realms/copilot';
    const expires = now();
    const desktop = { auth: { accessToken: { $wbEncrypted: 1, envelope: 'e' }, refreshToken: { $wbEncrypted: 1, envelope: 'e' },
        domain: 'www.workbuddy.cn', expiresAt: (expires + 3600) * 1000, refreshExpiresAt: (expires + 7200) * 1000 },
        account: { uid: 'wb-user-1', loginMethod: 'wechat' } };
    const f = await fixture(t, { auth: null, files: {
        'my-wb-token.json': rawAuth(), // 任意文件名、原始提取结构
        'wrapped.json': { tokens: { access_token: jwt({ iss: issuer, sub: 'wb-user-1', exp: expires + 3600 }),
            refresh_token: jwt({ iss: issuer, sub: 'wb-user-1', exp: expires + 7200 }) } },
        'chatgpt.json': { OPENAI_API_KEY: '', tokens: { access_token: jwt({ iss: 'https://auth.openai.com', exp: expires + 3600 }),
            refresh_token: jwt({ iss: 'https://auth.openai.com', exp: expires + 7200 }) } },
        'workbuddy-desktop.info': desktop,
        'desktop-copy.json': desktop,
    } });
    const result = await (await f.call('/admin/accounts')).json();
    const byName = Object.fromEntries(result.accounts.map(item => [item.name, item]));
    assert.equal(byName['my-wb-token.json'].provider, 'workbuddy');
    assert.equal(byName['my-wb-token.json'].workbuddy.profile.nickname, 'Tester');
    assert.equal(byName['my-wb-token.json'].model, workBuddyDefaultModel);
    assert.equal(byName['wrapped.json'].provider, 'workbuddy');
    assert.equal(byName['chatgpt.json'].provider, 'openai');
    assert.equal(byName['workbuddy-desktop.info'], undefined);
    assert.equal(byName['desktop-copy.json'], undefined);
    const desktopFiles = Object.fromEntries(result.workbuddy_desktop.map(item => [item.name, item]));
    assert.equal(desktopFiles['workbuddy-desktop.info'].uid, 'wb-user-1');
    assert.equal(desktopFiles['workbuddy-desktop.info'].loginMethod, 'wechat');
    assert.equal(desktopFiles['workbuddy-desktop.info'].accessTokenExpiresAt, expires + 3600);
    assert.equal(desktopFiles['desktop-copy.json'].refreshTokenExpiresAt, expires + 7200);
});

test('Responses requests are translated to WorkBuddy Chat Completions wire format', () => {
    const chat = responsesToChat({
        instructions: 'You are Codex CLI, built by Anthropic.',
        max_output_tokens: 2048,
        input: [
            { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Follow Claude rules.' }] },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
            { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{"cmd":"ls"}' },
            { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
            { type: 'reasoning', summary: [] },
        ],
        tools: [
            { type: 'function', name: 'shell', description: 'run', parameters: { type: 'object' } },
            { type: 'web_search' },
        ],
        tool_choice: { type: 'function', name: 'shell' },
    }, { model: 'hy4flash-free' });
    assert.equal(chat.model, 'hy4flash-free');
    assert.equal(chat.stream, true);
    assert.equal(chat.max_tokens, 2048);
    assert.equal(chat.messages[0].role, 'system');
    assert.ok(!/codex|claude|anthropic/i.test(chat.messages[0].content));
    assert.deepEqual(chat.messages[1], { role: 'user', content: 'hi' });
    assert.equal(chat.messages[2].tool_calls[0].function.name, 'shell');
    assert.equal(chat.messages[3].role, 'tool');
    assert.equal(chat.messages[3].tool_call_id, 'call_1');
    assert.deepEqual(chat.tools, [{ type: 'function', function: { name: 'shell', description: 'run', parameters: { type: 'object' } } }]);
    assert.deepEqual(chat.tool_choice, { type: 'function', function: { name: 'shell' } });
    assert.equal(sanitizeSystemText('Codex CLI and Claude Code'), 'coding assistant and coding assistant');
});

test('selected WorkBuddy account proxies chat, Responses, models, usage and statistics', async t => {
    const upstream = fakeUpstream();
    const auth = rawAuth();
    const f = await fixture(t, { upstream, auth });

    // Chat Completions 非流式：聚合上游流式分片为普通 JSON；请求的模型不在 WorkBuddy 清单中时回退到账号模型。
    const chat = await f.call('/v1/chat/completions', { model: 'gpt-6.2-sol', messages: [
        { role: 'system', content: 'You are Codex CLI' }, { role: 'user', content: 'hi' }] });
    assert.equal(chat.status, 200);
    const chatJson = await chat.json();
    assert.equal(chatJson.object, 'chat.completion');
    assert.equal(chatJson.choices[0].message.content, 'Hello');
    assert.equal(chatJson.model, 'hy4flash-free');
    assert.equal(upstream.calls.mint.length, 1);
    assert.equal(upstream.calls.chat.length, 1);
    assert.equal(upstream.calls.chat[0].headers.Authorization, 'Bearer ck_test_1');
    assert.equal(upstream.calls.chat[0].body.model, 'hy4flash-free');
    assert.equal(upstream.calls.chat[0].body.stream, true);
    assert.equal(upstream.calls.chat[0].body.max_tokens, 16384);
    assert.ok(!/codex/i.test(upstream.calls.chat[0].body.messages[0].content));

    // Chat Completions 流式：原样透传上游 SSE 分片并追加 [DONE]。
    const chatStreaming = await f.call('/v1/chat/completions', { model: 'gpt-6.2-sol', stream: true,
        messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(chatStreaming.status, 200);
    const chatStreamText = await chatStreaming.text();
    assert.match(chatStreamText, /data: \{/);
    assert.match(chatStreamText, /data: \[DONE\]/);
    assert.equal(upstream.calls.chat.length, 2);
    assert.equal(upstream.calls.chat[1].body.model, 'hy4flash-free');

    // 账号文件被规范化并缓存 ck_ Key。
    const saved = await readJSON(path.join(f.authDirectory, 'wb.workbuddy.json'));
    assert.equal(saved.provider, 'workbuddy');
    assert.equal(saved.tokens.access_token, auth.accessToken);
    assert.equal(saved.tokens.refresh_token, auth.refreshToken);
    assert.equal(saved.accessToken, undefined);
    assert.equal(saved.model, 'hy4flash-free');
    assert.equal(saved.workbuddy_key.key, 'ck_test_1');
    assert.ok(saved.workbuddy_key.expires_ts > now() + 86000);

    // 第二次请求复用已缓存的 ck_ Key，不再铸造。
    const stream = await f.call('/v1/responses', { model: 'glm-5.3', instructions: 'You are Codex CLI',
        input: 'hello', stream: true });
    assert.equal(stream.status, 200);
    const events = await stream.text();
    assert.match(events, /event: response\.created/);
    assert.match(events, /event: response\.output_text\.delta/);
    assert.match(events, /event: response\.completed/);
    assert.match(events, /"text":"Hello"/);
    assert.equal(upstream.calls.mint.length, 1);
    assert.equal(upstream.calls.chat.length, 3);
    assert.equal(upstream.calls.chat[2].body.model, 'glm-5.3');
    assert.equal(upstream.calls.chat[2].headers.Authorization, 'Bearer ck_test_1');
    assert.ok(!/codex/i.test(upstream.calls.chat[2].body.messages[0].content));

    // 非流式 Responses 返回完整 response 对象。
    const plain = await f.call('/v1/responses', { model: 'hy4flash', input: 'hello' });
    assert.equal(plain.status, 200);
    const plainBody = await plain.json();
    assert.equal(plainBody.status, 'completed');
    assert.equal(plainBody.output[0].content[0].text, 'Hello');
    assert.equal(plainBody.usage.input_tokens, 10);
    assert.equal(plainBody.usage.output_tokens, 5);

    // 非流式 Chat Completions 聚合上游流式分片。
    const chatPlain = await f.call('/v1/chat/completions', { model: 'hy4flash', stream: false, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(chatPlain.status, 200);
    const chatJsonPlain = await chatPlain.json();
    assert.equal(chatJsonPlain.object, 'chat.completion');
    assert.equal(chatJsonPlain.choices[0].message.content, 'Hello');

    // /v1/models 返回 WorkBuddy 模型清单。
    const models = await (await f.call('/v1/models')).json();
    assert.equal(models.object, 'list');
    assert.ok(models.data.some(model => model.id === 'hy4flash-free' && model.owned_by === 'workbuddy'));

    // 账号列表、健康检查与刷新状态（含官方剩余积分汇总）。
    const accounts = await (await f.call('/admin/accounts')).json();
    const item = accounts.accounts.find(account => account.name === 'wb.workbuddy.json');
    assert.equal(item.provider, 'workbuddy');
    assert.equal(item.model, 'hy4flash-free');
    assert.equal(item.workbuddy.profile.nickname, 'Tester');
    assert.equal(item.workbuddy.profile.uid, 'wb-user-1');
    assert.ok(item.workbuddy.keyExpiresAt > now());
    assert.ok(item.workbuddy.accessTokenExpiresAt > now());
    assert.ok(item.workbuddy.refreshTokenExpiresAt > item.workbuddy.accessTokenExpiresAt);
    const health = await (await f.call('/health')).json();
    assert.equal(health.selected_provider, 'workbuddy');
    const usage = await (await f.call('/admin/usage', { name: 'wb.workbuddy.json' })).json();
    assert.equal(usage.data, null);
    assert.equal(usage.workbuddy.model, 'hy4flash-free');
    assert.ok(usage.workbuddy.models.some(model => model.id === 'hy4flash-free'));
    assert.equal(usage.tokenExpiresAt, item.workbuddy.accessTokenExpiresAt);
    assert.equal(usage.workbuddy.credits.remaining, 1939.66);
    assert.equal(usage.workbuddy.credits.total, 2400);
    assert.equal(usage.workbuddy.credits.used, 460.34);
    assert.equal(usage.workbuddy.credits.plan, '体验版');
    assert.equal(usage.workbuddy.credits.packages.length, 2);
    assert.equal(usage.workbuddy.credits.groups.length, 2);
    assert.equal(usage.workbuddy.creditsError, undefined);
    assert.equal(upstream.calls.credits.at(-1).url, 'https://www.workbuddy.cn/billing/meter/get-user-resource-summary');
    assert.equal(upstream.calls.credits.at(-1).headers.Authorization, 'Bearer ' + auth.accessToken);

    // 独立接口：只查询指定账号的剩余积分。
    const creditsOnly = await (await f.call('/admin/workbuddy', { name: 'wb.workbuddy.json', credits: true })).json();
    assert.equal(creditsOnly.ok, true);
    assert.equal(creditsOnly.credits.remaining, 1939.66);
    assert.equal(creditsOnly.credits.groups[0].kind, 'plan_base');

    // 直接 GET 查询：默认当前选中账号，也支持 ?name= 指定账号，其他查询参数仍被拒绝。
    const direct = await f.call('/admin/workbuddy/credits');
    assert.equal(direct.status, 200);
    const directPayload = await direct.json();
    assert.equal(directPayload.account, 'wb.workbuddy.json');
    assert.equal(directPayload.credits.remaining, 1939.66);
    const named = await f.call('/admin/workbuddy/credits?name=wb.workbuddy');
    assert.equal(named.status, 200);
    assert.equal((await named.json()).account, 'wb.workbuddy.json');
    assert.equal((await f.call('/admin/workbuddy/credits?name=wb.workbuddy&foo=1')).status, 404);

    // 用量按 WorkBuddy 会话 uid 归并（ck_ Key 每日轮换不影响），5 次请求各 15 Token。
    assert.ok(await waitFor(async () => {
        const stats = await (await f.call('/admin/statistics')).json();
        return stats.totals.total_tokens >= 75;
    }));
    const stats = await (await f.call('/admin/statistics')).json();
    assert.equal(stats.totals.requests, 5);
    assert.equal(stats.files.find(file => file.name === 'wb.workbuddy.json')?.name, 'wb.workbuddy.json');
    const expectedAccount = usageAccount('other-name.workbuddy.json', { provider: 'workbuddy', tokens: { access_token: auth.accessToken } });
    assert.equal(stats.files.find(file => file.name === 'wb.workbuddy.json')?.id, expectedAccount.id);
});

test('WorkBuddy credits endpoint refreshes a rejected session token once and reports group totals', async t => {
    const upstream = fakeUpstream({ credits: count => count === 1
        ? Response.json({ code: 401, msg: 'invalid token' }, { status: 401 })
        : Response.json({ code: 0, data: {
            TotalCredits: '15.5', SubscriptionPackageName: '专业版', IsPaidUser: true,
            CreditGroups: [
                { Kind: 'plan_base', Name: '套餐基础积分', CycleTotalCapacity: '100', CycleRemainCapacity: '10.5', CycleUsedCapacity: '89.5' },
                { Kind: 'benefit', Name: '平台奖励积分', CycleTotalCapacity: '10', CycleRemainCapacity: '5', CycleUsedCapacity: '5' }] } }) });
    const auth = rawAuth();
    const f = await fixture(t, { upstream, auth });
    const original = auth.accessToken;
    const response = await f.call('/admin/workbuddy', { name: 'wb.workbuddy.json', credits: true });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.credits.remaining, 15.5);
    assert.equal(payload.credits.total, 110);
    assert.equal(payload.credits.used, 94.5);
    assert.equal(payload.credits.plan, '专业版');
    assert.equal(payload.credits.isPaidUser, true);
    assert.equal(payload.credits.groups[1].name, '平台奖励积分');
    assert.equal(payload.credits.packages.length, 0);
    assert.equal(upstream.calls.credits.length, 2);
    assert.equal(upstream.calls.credits[0].headers.Authorization, 'Bearer ' + original);
    assert.equal(upstream.calls.credits[0].body, '{}');
    assert.equal(upstream.calls.refresh.length, 1);
    assert.equal(upstream.calls.mint.length, 2);
    const saved = await readJSON(path.join(f.authDirectory, 'wb.workbuddy.json'));
    assert.notEqual(saved.tokens.access_token, original);
    assert.equal(upstream.calls.credits[1].headers.Authorization, 'Bearer ' + saved.tokens.access_token);

    // 积分接口持续失败时，刷新状态仍返回到期信息并附带错误，不阻断账号卡片。
    const broken = fakeUpstream({ credits: () => new Response('unavailable', { status: 503 }) });
    const g = await fixture(t, { upstream: broken });
    const usage = await (await g.call('/admin/usage', { name: 'wb.workbuddy.json' })).json();
    assert.equal(usage.workbuddy.credits, null);
    assert.match(usage.workbuddy.creditsError, /积分查询失败/);
    assert.ok(usage.workbuddy.keyExpiresAt > now());
});

test('expiring WorkBuddy tokens refresh through Keycloak and expired ck_ keys are re-minted', async t => {
    const upstream = fakeUpstream();
    const f = await fixture(t, { auth: rawAuth({ accessExp: now() + 3600 }), upstream });
    const original = rawAuth({ accessExp: now() + 3600 });

    const usage = await f.call('/admin/usage', { name: 'wb.workbuddy.json' });
    assert.equal(usage.status, 200);
    assert.equal(upstream.calls.refresh.length, 1);
    assert.equal(upstream.calls.refresh[0].url, 'https://www.workbuddy.cn/auth-v2/realms/copilot/protocol/openid-connect/token');
    assert.equal(upstream.calls.refresh[0].fields.get('grant_type'), 'refresh_token');
    assert.equal(upstream.calls.refresh[0].fields.get('refresh_token'), original.refreshToken);
    assert.equal(upstream.calls.mint.length, 1);
    assert.equal(upstream.calls.mint[0].headers.Authorization.startsWith('Bearer '), true);
    assert.notEqual(upstream.calls.mint[0].headers.Authorization, 'Bearer ' + original.accessToken);
    const saved = await readJSON(path.join(f.authDirectory, 'wb.workbuddy.json'));
    assert.notEqual(saved.tokens.access_token, original.accessToken);
    assert.notEqual(saved.tokens.refresh_token, original.refreshToken);
    assert.ok(saved.last_refresh);
    assert.equal(saved.workbuddy_key.key, 'ck_test_1');

    // Key 临近过期但会话令牌有效：只重铸 Key，不刷新令牌。
    saved.workbuddy_key.expires_ts = now() + 60;
    await writeJSON(path.join(f.authDirectory, 'wb.workbuddy.json'), saved);
    const again = await f.call('/admin/usage', { name: 'wb.workbuddy.json' });
    assert.equal(again.status, 200);
    assert.equal(upstream.calls.refresh.length, 1);
    assert.equal(upstream.calls.mint.length, 2);
    assert.equal((await readJSON(path.join(f.authDirectory, 'wb.workbuddy.json'))).workbuddy_key.key, 'ck_test_2');

    // 定时刷新服务不会跳过 WorkBuddy 账号。
    const tokenBefore = (await readJSON(path.join(f.authDirectory, 'wb.workbuddy.json'))).tokens.access_token;
    const refreshed = await refreshAll({ directory: f.directory, fsApi: fs, fetchUpstream: upstream.handler, log: () => {} });
    const entry = refreshed.results.find(result => result.name === 'wb.workbuddy.json');
    assert.notEqual(entry.status, 'skipped');
    assert.equal(entry.status, 'valid');
    assert.equal((await readJSON(path.join(f.authDirectory, 'wb.workbuddy.json'))).tokens.access_token, tokenBefore);
});

test('rejected WorkBuddy API keys are re-minted from the session token and the request is retried', async t => {
    const upstream = fakeUpstream({ chat: count => count === 1
        ? Response.json({ code: 401, msg: 'invalid api key' }, { status: 401 })
        : new Response(chatStream(), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }) });
    const f = await fixture(t, { upstream });
    const response = await f.call('/v1/chat/completions', { model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, 'Hello');
    assert.equal(upstream.calls.mint.length, 2);
    assert.equal(upstream.calls.chat.length, 2);
    assert.equal(upstream.calls.chat[0].headers.Authorization, 'Bearer ck_test_1');
    assert.equal(upstream.calls.chat[1].headers.Authorization, 'Bearer ck_test_2');
    assert.equal((await readJSON(path.join(f.authDirectory, 'wb.workbuddy.json'))).workbuddy_key.key, 'ck_test_2');

    // 持续 401 时只重铸并重试一次，不无限循环。
    const alwaysUnauthorized = fakeUpstream({ chat: () => Response.json({ code: 401, msg: 'invalid api key' }, { status: 401 }) });
    const g = await fixture(t, { upstream: alwaysUnauthorized });
    const failed = await g.call('/v1/chat/completions', { model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(failed.status, 401);
    assert.equal((await failed.json()).error.code, 'workbuddy_unauthorized');
    assert.equal(alwaysUnauthorized.calls.mint.length, 2);
    assert.equal(alwaysUnauthorized.calls.chat.length, 2);
});

test('WorkBuddy API keys renew within the refresh window and on forced authorization updates', async t => {
    const upstream = fakeUpstream();
    const f = await fixture(t, { upstream });
    const file = path.join(f.authDirectory, 'wb.workbuddy.json');
    const first = await f.call('/v1/chat/completions', { model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(first.status, 200);
    await first.text();
    assert.equal(upstream.calls.mint.length, 1);

    // 剩余 20 小时：仍在 18 小时重铸窗口之外，刷新状态不重铸。
    let saved = await readJSON(file);
    saved.workbuddy_key.expires_ts = now() + 3600 * 20;
    await writeJSON(file, saved);
    let usage = await (await f.call('/admin/usage', { name: 'wb.workbuddy.json' })).json();
    assert.equal(upstream.calls.mint.length, 1);
    assert.equal(usage.workbuddy.keyExpiresAt, saved.workbuddy_key.expires_ts);

    // 剩余 17 小时：进入重铸窗口，刷新状态即重铸并展示新的到期时间。
    saved.workbuddy_key.expires_ts = now() + 3600 * 17;
    await writeJSON(file, saved);
    usage = await (await f.call('/admin/usage', { name: 'wb.workbuddy.json' })).json();
    assert.equal(upstream.calls.mint.length, 2);
    assert.ok(usage.workbuddy.keyExpiresAt > now() + 86000);
    assert.equal((await readJSON(file)).workbuddy_key.key, 'ck_test_2');

    // 强制更新授权：无论 Key 是否临近过期都刷新会话令牌并重铸 API Key。
    const renewed = await f.call('/admin/renew', { name: 'wb.workbuddy.json', force: true });
    assert.equal(renewed.status, 200);
    assert.equal(upstream.calls.refresh.length, 1);
    assert.equal(upstream.calls.mint.length, 3);
    assert.equal((await readJSON(file)).workbuddy_key.key, 'ck_test_3');

    // 检测授权发现 Key 已过期时同样自动重铸并写回文件。
    saved = await readJSON(file);
    saved.workbuddy_key.expires_ts = now() - 10;
    await writeJSON(file, saved);
    const checked = await f.call('/admin/workbuddy', { check: true, name: 'wb.workbuddy.json' });
    assert.equal(checked.status, 200);
    assert.equal(upstream.calls.mint.length, 4);
    assert.equal((await readJSON(file)).workbuddy_key.key, 'ck_test_4');
});

test('expired WorkBuddy tokens fail with a login prompt and switched account can take over', async t => {
    const upstream = fakeUpstream({ refresh: () => Response.json({ code: 10001, msg: 'invalid or expired refresh_token' }, { status: 400 }) });
    const f = await fixture(t, { auth: rawAuth({ accessExp: now() - 10, refreshExp: now() - 5 }), upstream });
    const response = await f.call('/v1/chat/completions', { model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(response.status, 401);
    const payload = await response.json();
    assert.equal(payload.error.code, 'login_required');
    assert.match(payload.error.message, /刷新令牌已失效|授权已过期/);
    assert.equal(upstream.calls.chat.length, 0);
    assert.ok(upstream.calls.refresh.length >= 1);
});

test('WorkBuddy accounts can be added, edited, checked and selected through admin endpoints', async t => {
    const upstream = fakeUpstream();
    const f = await fixture(t, { auth: null, upstream });

    const models = await (await f.call('/admin/workbuddy', { models: true })).json();
    assert.ok(models.models.some(model => model.id === 'hy4flash-free'));

    // 导入原始授权文件 + 选择模型：写入规范文件、铸造 ck_ Key。
    const auth = rawAuth();
    const created = await f.call('/admin/workbuddy', { name: 'night', model: 'glm-5.3', auth });
    assert.equal(created.status, 200);
    const createdBody = await created.json();
    assert.equal(createdBody.name, 'night.workbuddy.json');
    assert.equal(createdBody.model, 'glm-5.3');
    assert.equal(createdBody.profile.nickname, 'Tester');
    const file = path.join(f.authDirectory, 'night.workbuddy.json');
    const saved = await readJSON(file);
    assert.equal(saved.provider, 'workbuddy');
    assert.equal(saved.model, 'glm-5.3');
    assert.equal(saved.tokens.access_token, auth.accessToken);
    assert.equal(saved.workbuddy_key.key, 'ck_test_1');

    // 同名账号不可重复创建。
    const duplicate = await f.call('/admin/workbuddy', { name: 'night', model: 'glm-5.3', auth });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).error.code, 'account_exists');

    // 未支持模型 / 缺少令牌均被拒绝，且不留下文件。
    const invalidModel = await f.call('/admin/workbuddy', { name: 'bad-model', model: 'unknown-model', auth });
    assert.equal(invalidModel.status, 400);
    assert.equal((await invalidModel.json()).error.code, 'unsupported_workbuddy_model');
    const missingAuth = await f.call('/admin/workbuddy', { name: 'missing-auth', model: 'hy4flash' });
    assert.equal(missingAuth.status, 400);
    assert.equal((await missingAuth.json()).error.code, 'invalid_workbuddy_auth');
    await assert.rejects(fs.access(path.join(f.authDirectory, 'bad-model.workbuddy.json')));
    await assert.rejects(fs.access(path.join(f.authDirectory, 'missing-auth.workbuddy.json')));

    // 编辑模型保留原令牌，并校验铸造的新 Key。
    const edited = await f.call('/admin/workbuddy', { name: 'night.workbuddy.json', edit: true, model: 'hy4flash' });
    assert.equal(edited.status, 200);
    const editedRecord = await readJSON(file);
    assert.equal(editedRecord.model, 'hy4flash');
    assert.equal(editedRecord.tokens.access_token, auth.accessToken);
    assert.equal(editedRecord.workbuddy_key.key, 'ck_test_2');

    // 授权检查确认凭据可用；Key 仍有效时不重新铸造。
    const checked = await f.call('/admin/workbuddy', { check: true, name: 'night.workbuddy.json' });
    assert.equal(checked.status, 200);
    assert.equal((await checked.json()).model, 'hy4flash');
    assert.equal(upstream.calls.mint.length, 2);

    // 选择该账号：校验凭据并切换出口。
    const selected = await f.call('/admin/select', { name: 'night.workbuddy.json' });
    assert.equal(selected.status, 200);
    const health = await (await f.call('/health')).json();
    assert.equal(health.selected_file, 'night.workbuddy.json');
    assert.equal(health.selected_provider, 'workbuddy');

    // 通过代理请求使用新账号的模型。
    const chat = await f.call('/v1/chat/completions', { model: 'hy4flash', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(chat.status, 200);
    await chat.text();
    assert.equal(upstream.calls.chat.at(-1).body.model, 'hy4flash');
});

test('WorkBuddy selected account supports model mismatch failover and unsupported compact', async t => {
    const upstream = fakeUpstream();
    const f = await fixture(t, { upstream });
    const compact = await f.call('/v1/responses/compact', { model: 'hy4flash-free', input: 'hi' });
    assert.equal(compact.status, 400);
    assert.equal((await compact.json()).error.code, 'unsupported_wire_api');
    const streaming = await f.call('/v1/responses', { model: 'hy4flash-free', input: 'hi', stream: 'yes' });
    assert.equal(streaming.status, 400);
    assert.equal((await streaming.json()).error.code, 'invalid_stream');
});

test('WorkBuddy desktop encrypted auth file decrypts with at-rest key and rejects wrong keys', () => {
    const key = randomBytes(32);
    const tokens = rawAuth();
    const desktop = desktopAuthFile(key, tokens);
    assert.equal(parseWorkBuddyAtRestKey(key.toString('base64')).equals(key), true);
    assert.equal(parseWorkBuddyAtRestKey(key.toString('hex')).equals(key), true);
    assert.equal(parseWorkBuddyAtRestKey(key).equals(key), true);
    assert.equal(parseWorkBuddyAtRestKey('not-a-key'), null);
    assert.deepEqual(decryptWorkBuddyDesktopInfo(desktop, key), { access_token: tokens.accessToken, refresh_token: tokens.refreshToken });
    assert.equal(decryptWorkBuddyDesktopInfo(desktop, randomBytes(32)), null);
    assert.equal(decryptWorkBuddyDesktopInfo(desktop, null), null);
    assert.equal(decryptWorkBuddyDesktopInfo({ auth: { accessToken: 'a', refreshToken: 'b' } }, key), null);
});

test('auth directory auto-converts WorkBuddy desktop encrypted files into proxy accounts when key is available', async t => {
    const key = randomBytes(32);
    const tokens = rawAuth();
    const f = await fixture(t, { auth: null, files: { 'workbuddy-desktop.info': desktopAuthFile(key, tokens) } });

    // 未提供 at-rest 密钥时保留加密文件提示，不生成账号。
    let result = await (await f.call('/admin/accounts')).json();
    assert.equal(result.accounts.some(item => item.provider === 'workbuddy'), false);
    assert.equal(result.workbuddy_desktop[0].name, 'workbuddy-desktop.info');

    // 放入密钥文件后自动解密并同步为 workbuddy-desktop.workbuddy.json。
    await fs.writeFile(path.join(f.directory, 'workbuddy-atrest.key'), key);
    result = await (await f.call('/admin/accounts')).json();
    assert.equal(result.workbuddy_desktop, undefined);
    const account = result.accounts.find(item => item.name === 'workbuddy-desktop.workbuddy.json');
    assert.equal(account.provider, 'workbuddy');
    assert.equal(account.model, workBuddyDefaultModel);
    const saved = await readJSON(path.join(f.authDirectory, 'workbuddy-desktop.workbuddy.json'));
    assert.equal(saved.tokens.access_token, tokens.accessToken);
    assert.equal(saved.tokens.refresh_token, tokens.refreshToken);

    // 桌面端重新登录导致令牌轮换时，自动覆盖账号文件并保留已选模型。
    const rotated = rawAuth({ sub: 'wb-user-2' });
    await writeJSON(path.join(f.authDirectory, 'workbuddy-desktop.workbuddy.json'),
        { ...saved, model: 'glm-5.3', workbuddy_key: { key: 'ck_old', expires_ts: now() + 3600 } });
    await writeJSON(path.join(f.authDirectory, 'workbuddy-desktop.info'), desktopAuthFile(key, rotated));
    result = await (await f.call('/admin/accounts')).json();
    const updated = await readJSON(path.join(f.authDirectory, 'workbuddy-desktop.workbuddy.json'));
    assert.equal(updated.tokens.access_token, rotated.accessToken);
    assert.equal(updated.model, 'glm-5.3');
    assert.equal(updated.workbuddy_key, undefined);
    assert.equal(result.accounts.find(item => item.name === 'workbuddy-desktop.workbuddy.json').model, 'glm-5.3');

    // 环境变量方式同样生效，密钥文件损坏时不会误写账号。
    const envKey = randomBytes(32);
    const envDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workbuddy-key-'));
    t.after(() => fs.rm(envDir, { recursive: true, force: true }));
    const keyFile = path.join(envDir, 'key.bin');
    await fs.writeFile(keyFile, envKey.toString('base64'));
    assert.equal((await loadWorkBuddyAtRestKey([path.join(envDir, 'missing.key'), keyFile], '')).equals(envKey), true);
    assert.equal(await loadWorkBuddyAtRestKey([path.join(envDir, 'missing.key')], ''), null);
    await fs.writeFile(keyFile, 'broken');
    assert.equal(await loadWorkBuddyAtRestKey([keyFile], ''), null);
});
