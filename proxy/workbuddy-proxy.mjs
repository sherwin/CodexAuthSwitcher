// WorkBuddy 账号的网关转发：/v1/responses 与 /v1/chat/completions 协议翻译、上游流式转发与用量提取。
import { Readable } from 'node:stream';
import { ProxyError } from './storage.mjs';
import { workBuddyBase, workBuddyChatPath, workBuddyModelIds, workBuddySettings } from './workbuddy.mjs';
import { responsesToChat, sanitizeChatMessages, ResponsesStreamTranslator,
    aggregateChatChunks, upstreamMessage, defaultMaxTokens } from './workbuddy-wire.mjs';

const upstreamTimeoutMs = 600000;

function sendJSON(response, status, value) {
    if (response.headersSent) return;
    const body = JSON.stringify(value);
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
    response.end(body);
}

function writeSSEHeaders(response) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    response.flushHeaders?.();
}

// 客户端请求的模型若不在 WorkBuddy 模型清单中（例如 Codex 仍带着默认内置模型名），回退到账号配置的模型。
export function resolveWorkBuddyModel(requested, accountModel) {
    const name = typeof requested === 'string' ? requested.trim() : '';
    if (!name || ['auto', 'default'].includes(name.toLowerCase())) return accountModel;
    return workBuddyModelIds().includes(name) ? name : accountModel;
}

function buildChatRequest(route, input, accountModel) {
    const model = resolveWorkBuddyModel(input?.model, accountModel);
    if (route === 'chat/completions') {
        if (!Array.isArray(input.messages) || !input.messages.length) {
            throw new ProxyError('messages 必须为非空数组。', 'invalid_body', 400);
        }
        const chat = { ...input, model, stream: true };
        chat.messages = sanitizeChatMessages(input.messages);
        if (!chat.max_tokens && !chat.max_completion_tokens) chat.max_tokens = defaultMaxTokens;
        return { chat, model, wantStream: input.stream === true };
    }
    const chat = responsesToChat(input, { model, maxTokens: defaultMaxTokens });
    return { chat, model, wantStream: input?.stream === true };
}

async function openUpstream(chat, record, fetchUpstream, signal) {
    const key = record?.workbuddy_key?.key;
    if (!key || typeof key !== 'string') {
        throw new ProxyError('WorkBuddy API Key 尚未就绪，请重新选择账号或刷新状态。', 'workbuddy_key_missing', 503);
    }
    let upstream;
    try {
        upstream = await fetchUpstream(`${workBuddyBase}${workBuddyChatPath}`, {
            method: 'POST', redirect: 'manual',
            signal: AbortSignal.any([signal, AbortSignal.timeout(upstreamTimeoutMs)]),
            headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${key}` },
            body: JSON.stringify(chat),
        });
    } catch (error) {
        if (signal.aborted) throw error;
        const detail = error?.cause?.message || error?.message || 'network error';
        throw new ProxyError(`WorkBuddy 上游连接失败：${detail}`, 'workbuddy_upstream_unavailable', 503);
    }
    if (upstream.ok) return upstream;
    const text = await upstream.text().catch(() => '');
    let payload = {};
    try { payload = JSON.parse(text); } catch { /* Non-JSON upstream error body. */ }
    const message = upstreamMessage(payload, text.slice(0, 300));
    if (upstream.status === 401) {
        throw new ProxyError('WorkBuddy API Key 无效或已过期。', 'workbuddy_unauthorized', 401);
    }
    if (upstream.status === 429) {
        throw new ProxyError(message || 'WorkBuddy 上游限流或额度不足，请稍后重试。', 'workbuddy_rate_limited', 429);
    }
    throw new ProxyError(message || `WorkBuddy 上游请求失败（HTTP ${upstream.status}）。`, 'workbuddy_upstream_rejected',
        upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502);
}

function parseSSELine(line) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return undefined;
    const payload = trimmed.slice(5).trim();
    if (payload === '[DONE]') return null;
    try { return JSON.parse(payload); } catch { return undefined; }
}

async function* sseChunks(body) {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of Readable.fromWeb(body)) {
        buffer += decoder.decode(chunk, { stream: true });
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index).replace(/\r$/, '');
            buffer = buffer.slice(index + 1);
            const parsed = parseSSELine(line);
            if (parsed === null) return;
            if (parsed !== undefined) yield parsed;
        }
    }
    const tail = (buffer + decoder.decode()).replace(/\r$/, '');
    if (!tail.trim()) return;
    const parsed = parseSSELine(tail);
    if (parsed !== null && parsed !== undefined) yield parsed;
}

async function streamResponses(upstream, response, model) {
    writeSSEHeaders(response);
    const translator = new ResponsesStreamTranslator(model, (event, payload) => {
        response.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    });
    translator.start();
    let usage = null;
    try {
        for await (const chunk of sseChunks(upstream.body)) {
            if (chunk?.usage && typeof chunk.usage === 'object') usage = chunk.usage;
            translator.onChunk(chunk);
        }
        const final = translator.finish();
        usage = usage || final.usage;
    } catch (error) {
        try { translator.fail(error?.message || 'WorkBuddy 流式响应中断。'); } catch { /* Response already closed. */ }
        response.end();
        throw error;
    }
    response.end();
    return { usage };
}

async function streamChat(upstream, response) {
    writeSSEHeaders(response);
    let usage = null;
    for await (const chunk of sseChunks(upstream.body)) {
        if (chunk?.usage && typeof chunk.usage === 'object') usage = chunk.usage;
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    response.write('data: [DONE]\n\n');
    response.end();
    return { usage };
}

async function collectResponses(upstream, response, model) {
    const translator = new ResponsesStreamTranslator(model, () => {});
    let usage = null;
    for await (const chunk of sseChunks(upstream.body)) {
        if (chunk?.usage && typeof chunk.usage === 'object') usage = chunk.usage;
        translator.onChunk(chunk);
    }
    const final = translator.finish();
    sendJSON(response, 200, final);
    return { usage: usage || final.usage };
}

async function collectChat(upstream, response, model) {
    const chunks = [];
    for await (const chunk of sseChunks(upstream.body)) chunks.push(chunk);
    const result = aggregateChatChunks(chunks, model);
    sendJSON(response, 200, result);
    return { usage: result.usage };
}

// 处理选中的 WorkBuddy 账号请求；成功返回 { model, usage }，失败抛出 ProxyError（已写响应时由调用方统一收尾）。
export async function proxyWorkBuddy({ record, route, input, response, fetchUpstream }) {
    const settings = workBuddySettings(record);
    const { chat, model, wantStream } = buildChatRequest(route, input, settings.model);
    const controller = new AbortController();
    response.once('close', () => { if (!response.writableEnded) controller.abort(); });
    const upstream = await openUpstream(chat, record, fetchUpstream, controller.signal);
    try {
        let result;
        if (route === 'chat/completions') {
            result = wantStream ? await streamChat(upstream, response) : await collectChat(upstream, response, model);
        } else {
            result = wantStream ? await streamResponses(upstream, response, model) : await collectResponses(upstream, response, model);
        }
        return { model, usage: result.usage || null };
    } finally {
        try { await upstream.body?.cancel?.(); } catch { /* Body already consumed. */ }
    }
}
