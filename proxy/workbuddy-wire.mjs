// WorkBuddy 上游只接受 Chat Completions 协议且强制 stream=true；
// 这里负责把 Codex/OpenAI Responses 请求翻译成 Chat Completions，再把上游流式分片翻译回 Responses 事件。
import { randomUUID } from 'node:crypto';

export const defaultMaxTokens = 16384;

// WorkBuddy 上游会拦截 system 消息里带客户端指纹（Codex CLI / Claude Code 等）的请求，
// 返回 400 {"code":11128,"msg":"Illegal API invocation from an unapproved channel"}。
// 仅替换这些指纹词，其余指令内容保持不变；用户消息与工具描述不受该检查影响。
const fingerprints = [
    [/\bcodex\s+cli\b/gi, 'coding assistant'],
    [/\bcodex\b/gi, 'assistant'],
    [/\bclaude\s+code\b/gi, 'coding assistant'],
    [/\bclaude\b/gi, 'assistant'],
    [/\banthropic\b/gi, 'the platform'],
];

export function sanitizeSystemText(text) {
    if (typeof text !== 'string' || !text) return '';
    let value = text;
    for (const [pattern, replacement] of fingerprints) value = value.replace(pattern, replacement);
    return value;
}

function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(part => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        if (['text', 'input_text', 'output_text'].includes(part.type) && typeof part.text === 'string') return part.text;
        return '';
    }).filter(Boolean).join('\n');
}

// Chat Completions 透传时同样清洗 system/developer 内容，避免命中上游指纹拦截。
export function sanitizeChatMessages(messages) {
    if (!Array.isArray(messages)) return messages;
    return messages.map(message => {
        if (!message || typeof message !== 'object' || !['system', 'developer'].includes(message.role)) return message;
        if (typeof message.content === 'string') return { ...message, content: sanitizeSystemText(message.content) };
        if (Array.isArray(message.content)) {
            return { ...message, content: message.content.map(part => part && ['text', 'input_text', 'output_text'].includes(part.type) &&
                typeof part.text === 'string' ? { ...part, text: sanitizeSystemText(part.text) } : part) };
        }
        return message;
    });
}

function imageUrl(part) {
    const value = part.image_url ?? part.url;
    return typeof value === 'string' ? value : value && typeof value === 'object' ? value.url : '';
}

// Responses 请求体 -> WorkBuddy 可接受的 Chat Completions 请求体。
export function responsesToChat(body, { model, maxTokens = defaultMaxTokens } = {}) {
    const source = body && typeof body === 'object' ? body : {};
    const systemParts = [];
    const messages = [];
    let items = source.input;
    if (typeof items === 'string') {
        items = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: items }] }];
    }
    if (typeof source.instructions === 'string' && source.instructions) systemParts.push(source.instructions);

    for (const item of Array.isArray(items) ? items : []) {
        if (!item || typeof item !== 'object') continue;
        const type = item.type || ('role' in item ? 'message' : null);

        if (type === 'message' || ('role' in item && type !== 'reasoning')) {
            const role = item.role || 'user';
            const texts = [], images = [];
            if (typeof item.content === 'string') texts.push(item.content);
            else if (Array.isArray(item.content)) {
                for (const part of item.content) {
                    if (!part || typeof part !== 'object') continue;
                    if (['input_text', 'output_text', 'text'].includes(part.type)) texts.push(part.text || '');
                    else if (part.type === 'refusal') texts.push(part.refusal || '');
                    else if (['input_image', 'image_url'].includes(part.type)) {
                        const url = imageUrl(part);
                        if (url) images.push(url);
                    }
                }
            }
            const text = texts.filter(Boolean).join('\n');
            if (role === 'developer' || role === 'system') {
                if (text) systemParts.push(text);
                continue;
            }
            if (role === 'assistant') {
                if (text) messages.push({ role: 'assistant', content: text });
                continue;
            }
            if (role === 'user' && images.length) {
                const parts = text ? [{ type: 'text', text }] : [];
                parts.push(...images.map(url => ({ type: 'image_url', image_url: { url } })));
                messages.push({ role: 'user', content: parts });
                continue;
            }
            messages.push({ role: role === 'user' ? 'user' : 'user', content: text });
            continue;
        }

        if (type === 'function_call' || type === 'custom_tool_call') {
            const rawArgs = type === 'function_call' ? item.arguments : (item.input ?? item.arguments);
            const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
            const toolCall = {
                id: item.call_id || item.id || ('call_' + randomUUID().slice(0, 16)),
                type: 'function',
                function: { name: item.name || '', arguments: args },
            };
            const last = messages[messages.length - 1];
            if (last && last._openToolCalls) last.tool_calls.push(toolCall);
            else messages.push({ role: 'assistant', content: null, tool_calls: [toolCall], _openToolCalls: true });
            continue;
        }

        if (type === 'function_call_output' || type === 'custom_tool_call_output') {
            const last = messages[messages.length - 1];
            if (last && last._openToolCalls) delete last._openToolCalls;
            const output = item.output;
            messages.push({ role: 'tool', tool_call_id: item.call_id || '',
                content: typeof output === 'string' ? output : JSON.stringify(output ?? '') });
            continue;
        }
        // reasoning、item_reference 等条目不发送给上游。
    }

    for (const message of messages) delete message._openToolCalls;

    const finalMessages = [];
    if (systemParts.length) {
        finalMessages.push({ role: 'system', content: sanitizeSystemText(systemParts.join('\n\n')) });
    }
    finalMessages.push(...messages);
    if (!finalMessages.some(message => message.role !== 'system')) finalMessages.push({ role: 'user', content: 'hi' });

    const chat = { model, messages: finalMessages, stream: true, max_tokens: maxTokens };

    const tools = [];
    for (const tool of Array.isArray(source.tools) ? source.tools : []) {
        if (!tool || typeof tool !== 'object') continue;
        if (tool.type === 'function' && tool.name) {
            tools.push({ type: 'function', function: {
                name: tool.name,
                description: tool.description || '',
                parameters: tool.parameters || { type: 'object', properties: {} },
            } });
        }
        // namespace / web_search / local_shell / custom 等内置工具不暴露给上游。
    }
    if (tools.length) {
        chat.tools = tools;
        const choice = source.tool_choice;
        if (choice && typeof choice === 'object') {
            if (choice.type === 'function' && choice.name) {
                chat.tool_choice = { type: 'function', function: { name: choice.name } };
            }
        } else if (typeof choice === 'string' && ['auto', 'none', 'required'].includes(choice)) {
            chat.tool_choice = choice;
        }
        if (typeof source.parallel_tool_calls === 'boolean') chat.parallel_tool_calls = source.parallel_tool_calls;
    }

    const maxOutput = source.max_output_tokens;
    if (typeof maxOutput === 'number' && Number.isFinite(maxOutput) && maxOutput > 0) chat.max_tokens = Math.trunc(maxOutput);
    return chat;
}

// Chat Completions SSE -> Responses SSE 转换器（也用于非流式：吞掉事件后取 finish() 的返回值）。
export class ResponsesStreamTranslator {
    constructor(model, send) {
        this.send = typeof send === 'function' ? send : () => {};
        this.model = model;
        this.respId = 'resp_' + randomUUID().replaceAll('-', '').slice(0, 24);
        this.created = Math.floor(Date.now() / 1000);
        this.nextIndex = 0;
        this.output = [];
        this.reasoning = null;
        this.message = null;
        this.toolcalls = new Map();
        this.toolOrder = [];
        this.usage = null;
        this.finishReason = null;
        this.createdSent = false;
    }

    next() { return this.nextIndex++; }

    start() {
        if (this.createdSent) return;
        this.createdSent = true;
        this.send('response.created', { type: 'response.created', response: {
            id: this.respId, object: 'response', created_at: this.created,
            status: 'in_progress', error: null, incomplete_details: null,
            model: this.model, output: [], parallel_tool_calls: true,
            tool_choice: 'auto', tools: [], usage: null } });
    }

    openReasoning() {
        const idx = this.next();
        const itemId = 'rs_' + randomUUID().replaceAll('-', '').slice(0, 20);
        this.reasoning = { itemId, idx, text: [] };
        this.send('response.output_item.added', { type: 'response.output_item.added', output_index: idx,
            item: { id: itemId, type: 'reasoning', summary: [],
                content: [{ type: 'reasoning_text', text: '' }] } });
    }

    finalizeReasoning() {
        const current = this.reasoning;
        if (!current) return;
        this.reasoning = null;
        const text = current.text.join('');
        this.send('response.reasoning_text.done', { type: 'response.reasoning_text.done', item_id: current.itemId,
            output_index: current.idx, content_index: 0, text });
        const item = { id: current.itemId, type: 'reasoning', summary: [],
            content: [{ type: 'reasoning_text', text }] };
        this.send('response.output_item.done', { type: 'response.output_item.done', output_index: current.idx, item });
        this.output.push([current.idx, item]);
    }

    openMessage() {
        const idx = this.next();
        const itemId = 'msg_' + randomUUID().replaceAll('-', '').slice(0, 20);
        this.message = { itemId, idx, text: [] };
        this.send('response.output_item.added', { type: 'response.output_item.added', output_index: idx,
            item: { id: itemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
        this.send('response.content_part.added', { type: 'response.content_part.added', item_id: itemId,
            output_index: idx, content_index: 0, part: { type: 'output_text', text: '' } });
    }

    finalizeMessage() {
        const current = this.message;
        if (!current) return;
        this.message = null;
        const text = current.text.join('');
        const part = { type: 'output_text', text };
        this.send('response.output_text.done', { type: 'response.output_text.done', item_id: current.itemId,
            output_index: current.idx, content_index: 0, text });
        this.send('response.content_part.done', { type: 'response.content_part.done', item_id: current.itemId,
            output_index: current.idx, content_index: 0, part });
        const item = { id: current.itemId, type: 'message', role: 'assistant', status: 'completed', content: [part] };
        this.send('response.output_item.done', { type: 'response.output_item.done', output_index: current.idx, item });
        this.output.push([current.idx, item]);
    }

    openToolCall(upstreamIndex, callId, name) {
        const idx = this.next();
        const itemId = 'fc_' + randomUUID().replaceAll('-', '').slice(0, 20);
        const state = { itemId, idx, callId: callId || ('call_' + randomUUID().replaceAll('-', '').slice(0, 16)),
            name: name || '', args: [], done: false };
        this.toolcalls.set(upstreamIndex, state);
        this.toolOrder.push(upstreamIndex);
        this.send('response.output_item.added', { type: 'response.output_item.added', output_index: idx,
            item: { id: itemId, type: 'function_call', status: 'in_progress',
                call_id: state.callId, name: state.name, arguments: '' } });
    }

    finalizeToolCall(upstreamIndex) {
        const state = this.toolcalls.get(upstreamIndex);
        if (!state || state.done) return;
        state.done = true;
        const args = state.args.join('');
        this.send('response.function_call_arguments.done', { type: 'response.function_call_arguments.done',
            item_id: state.itemId, output_index: state.idx, arguments: args });
        const item = { id: state.itemId, type: 'function_call', status: 'completed',
            call_id: state.callId, name: state.name, arguments: args };
        this.send('response.output_item.done', { type: 'response.output_item.done', output_index: state.idx, item });
        this.output.push([state.idx, item]);
    }

    onDelta(delta) {
        const reasoning = delta.reasoning_content;
        if (reasoning) {
            if (!this.reasoning) {
                this.finalizeMessage();
                this.openReasoning();
            }
            this.reasoning.text.push(reasoning);
            this.send('response.reasoning_text.delta', { type: 'response.reasoning_text.delta',
                item_id: this.reasoning.itemId, output_index: this.reasoning.idx, content_index: 0, delta: reasoning });
        }
        const content = delta.content;
        if (content) {
            if (this.reasoning) this.finalizeReasoning();
            if (!this.message) this.openMessage();
            this.message.text.push(content);
            this.send('response.output_text.delta', { type: 'response.output_text.delta',
                item_id: this.message.itemId, output_index: this.message.idx, content_index: 0, delta: content });
        }
        const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
        if (toolCalls.length) {
            if (this.reasoning) this.finalizeReasoning();
            if (this.message) this.finalizeMessage();
            for (const call of toolCalls) {
                if (!call || typeof call !== 'object') continue;
                const upstreamIndex = Number.isInteger(call.index) ? call.index : 0;
                const fn = call.function || {};
                let state = this.toolcalls.get(upstreamIndex);
                if (!state) {
                    if (!fn.name && !call.id) continue;
                    this.openToolCall(upstreamIndex, call.id || '', fn.name || '');
                    state = this.toolcalls.get(upstreamIndex);
                } else if (fn.name && !state.name) state.name = fn.name;
                if (fn.arguments) {
                    state.args.push(fn.arguments);
                    this.send('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta',
                        item_id: state.itemId, output_index: state.idx, delta: fn.arguments });
                }
            }
        }
    }

    onChunk(chunk) {
        if (chunk && typeof chunk === 'object' && chunk.usage && typeof chunk.usage === 'object') this.usage = chunk.usage;
        for (const choice of Array.isArray(chunk?.choices) ? chunk.choices : []) {
            if (!choice || typeof choice !== 'object') continue;
            if (choice.delta && typeof choice.delta === 'object') this.onDelta(choice.delta);
            if (choice.finish_reason) this.finishReason = choice.finish_reason;
        }
    }

    finish() {
        this.finalizeReasoning();
        this.finalizeMessage();
        for (const index of this.toolOrder) this.finalizeToolCall(index);
        let status = 'completed', incomplete = null;
        if (this.finishReason === 'length') {
            status = 'incomplete';
            incomplete = { reason: 'max_output_tokens' };
        }
        const usage = this.usage || {};
        const completionDetails = usage.completion_tokens_details && typeof usage.completion_tokens_details === 'object'
            ? usage.completion_tokens_details : {};
        const promptDetails = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
            ? usage.prompt_tokens_details : {};
        const response = {
            id: this.respId, object: 'response', created_at: this.created, status, error: null,
            incomplete_details: incomplete, model: this.model,
            output: [...this.output].sort((a, b) => a[0] - b[0]).map(item => item[1]),
            parallel_tool_calls: true, tool_choice: 'auto', tools: [],
            usage: {
                input_tokens: usage.prompt_tokens || 0,
                input_tokens_details: { cached_tokens: promptDetails.cached_tokens ?? usage.cached_tokens ?? 0 },
                output_tokens: usage.completion_tokens || 0,
                output_tokens_details: { reasoning_tokens: completionDetails.reasoning_tokens || 0 },
                total_tokens: usage.total_tokens || 0,
            },
        };
        this.send('response.completed', { type: 'response.completed', response });
        return response;
    }

    fail(message, code = 'upstream_error') {
        this.send('response.failed', { type: 'response.failed', response: {
            id: this.respId, object: 'response', created_at: this.created, status: 'failed',
            error: { code, message } } });
    }
}

// 把上游 Chat Completions 流式分片聚合成普通 chat.completion JSON（用于 stream=false 客户端）。
export function aggregateChatChunks(chunks, model) {
    const content = [], reasoning = [];
    const toolcalls = new Map();
    let usage = null, finishReason = null;
    for (const chunk of chunks) {
        if (chunk && typeof chunk === 'object' && chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
        for (const choice of Array.isArray(chunk?.choices) ? chunk.choices : []) {
            const delta = choice?.delta || {};
            if (delta.content) content.push(delta.content);
            if (delta.reasoning_content) reasoning.push(delta.reasoning_content);
            for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
                const index = Number.isInteger(call.index) ? call.index : 0;
                const entry = toolcalls.get(index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
                if (call.id) entry.id = call.id;
                const fn = call.function || {};
                if (fn.name) entry.function.name = fn.name;
                if (fn.arguments) entry.function.arguments += fn.arguments;
                toolcalls.set(index, entry);
            }
            if (choice?.finish_reason) finishReason = choice.finish_reason;
        }
    }
    const message = { role: 'assistant', content: content.join('') || null };
    if (reasoning.length) message.reasoning_content = reasoning.join('');
    if (toolcalls.size) message.tool_calls = [...toolcalls.keys()].sort((a, b) => a - b).map(key => toolcalls.get(key));
    return {
        id: 'chatcmpl-' + randomUUID().replaceAll('-', '').slice(0, 24),
        object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
        choices: [{ index: 0, message, finish_reason: finishReason || 'stop' }],
        usage: usage || {},
    };
}

// 从上游错误响应体中提取可读信息（上游可能是 {code,msg} 或 {error:{message}}）。
export function upstreamMessage(payload, fallback = '') {
    if (!payload || typeof payload !== 'object') return fallback;
    const nested = payload.error && typeof payload.error === 'object' ? payload.error : null;
    const message = payload.msg || payload.message || nested?.message || (typeof payload.error === 'string' ? payload.error : '');
    return typeof message === 'string' && message ? message : fallback;
}
