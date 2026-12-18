import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ProxyError } from './storage.mjs';

const execute = promisify(execFile);
const isWindows = process.platform === 'win32';
const nodeMissingMessage = '找不到 CodeBuddy CLI 所需的 Node.js 运行时。';
const nodeMissingPattern = /env: node: No such file or directory|node: command not found|node is not recognized/i;
export const isCodeBuddy = record => record?.provider === 'codebuddy-cli';

async function executableFile(file) {
    try {
        await fs.access(file, fs.constants.X_OK);
        return (await fs.stat(file)).isFile();
    } catch { return false; }
}

function nodeMissing() {
    return new ProxyError(nodeMissingMessage, 'codebuddy_node_missing', 503);
}

// 打包应用由 Finder/open 启动时 PATH 只有系统最小目录，需要补齐本机 Node.js 所在目录。
async function nodeDirectories() {
    const directories = [];
    const override = process.env.AUTH_SWITCHER_NODE_BIN;
    if (override) {
        if (!path.isAbsolute(override) || !(await executableFile(override))) throw nodeMissing();
        directories.push(path.dirname(override));
    }
    const home = os.homedir();
    directories.push(path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin',
        path.join(home, '.volta', 'bin'), path.join(home, '.fnm', 'current', 'bin'));
    const nvm = path.join(home, '.nvm', 'versions', 'node');
    const versions = await fs.readdir(nvm, { withFileTypes: true }).catch(() => []);
    for (const entry of versions.filter(item => item.isDirectory()).map(item => item.name).sort().reverse())
        directories.push(path.join(nvm, entry, 'bin'));
    return [...new Set(directories)];
}

async function findNode(env) {
    for (const directory of (env.PATH || '').split(path.delimiter)) {
        if (path.isAbsolute(directory) && await executableFile(path.join(directory, 'node'))) return true;
    }
    return false;
}

// 返回可找到 node 的子进程环境，供 CodeBuddy CLI 的 `#!/usr/bin/env node` 入口使用。
export async function codeBuddyEnvironment() {
    const env = { ...process.env };
    if (isWindows) return env;
    const directories = await nodeDirectories();
    const current = (env.PATH || '').split(path.delimiter).filter(Boolean);
    env.PATH = [...new Set([...directories, ...current])].join(path.delimiter);
    if (!await findNode(env)) throw nodeMissing();
    return env;
}

export function codeBuddySettings(input) {
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    const cliPath = typeof input.cli_path === 'string' ? input.cli_path.trim() : '';
    if ((input.model != null && typeof input.model !== 'string') ||
        (input.cli_path != null && typeof input.cli_path !== 'string') ||
        (model && !/^[a-zA-Z0-9_][a-zA-Z0-9_.:/-]{0,199}$/.test(model)) ||
        (cliPath && (!path.isAbsolute(cliPath) || cliPath.length > 4096 || cliPath.includes('\0'))))
        throw new ProxyError('CodeBuddy 配置无效。', 'invalid_codebuddy_config', 400);
    return { provider: 'codebuddy-cli', model: model || 'hy4flash', cli_path: cliPath };
}

export async function findCodeBuddy(config) {
    // 导入和远程表单不能指定服务进程要执行的任意程序。
    const binaries = process.env.AUTH_SWITCHER_CODEBUDDY_CLI
        ? [process.env.AUTH_SWITCHER_CODEBUDDY_CLI]
        : [...(process.env.PATH || '').split(path.delimiter),
            ...(process.platform === 'win32' ? [] : [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'])]
            .filter(path.isAbsolute).map(directory => path.join(directory, process.platform === 'win32' ? 'codebuddy.exe' : 'codebuddy'));
    for (const candidate of binaries) {
        if (!path.isAbsolute(candidate)) continue;
        if (config.cli_path && path.resolve(config.cli_path) !== path.resolve(candidate)) continue;
        try {
            await fs.access(candidate, fs.constants.X_OK);
            if (!(await fs.stat(candidate)).isFile()) continue;
            return candidate;
        } catch { /* Try the next trusted PATH entry. */ }
    }
    throw new ProxyError('找不到已配置的 CodeBuddy CLI。', 'codebuddy_cli_missing', 503);
}

// 检测阶段实际执行一次 CLI，提前暴露缺 Node.js 运行时或入口不可执行的问题。
export async function detectCodeBuddy() {
    const command = await findCodeBuddy(codeBuddySettings({}));
    const env = await codeBuddyEnvironment();
    try {
        await execute(command, ['--version'], { env, timeout: 15000, maxBuffer: 64 * 1024, windowsHide: true });
    } catch (error) {
        const output = [error?.stdout, error?.stderr, error?.message].filter(Boolean).join('\n');
        if (nodeMissingPattern.test(output)) throw nodeMissing();
        throw new ProxyError('CodeBuddy CLI 无法执行，请检查安装。', 'codebuddy_cli_unusable', 503);
    }
    return command;
}

export async function runCodeBuddy(config, prompt, signal) {
    if (!prompt.trim() || Buffer.byteLength(prompt) > 1024 * 1024)
        throw new ProxyError('CodeBuddy 文本为空或超出大小限制。', 'invalid_codebuddy_prompt', 400);
    const command = await findCodeBuddy(config);
    const env = await codeBuddyEnvironment();
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'auth-switcher-codebuddy-'));
    let stdout, stderr, failed = false, failure;
    try {
        const request = execute(command, ['--model', config.model, '--tools', '',
            '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence', '--output-format', 'json', '--print'],
        { cwd, env, signal, timeout: 90000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
        request.child.stdin.on('error', () => {});
        request.child.stdin.end(prompt);
        ({ stdout, stderr } = await request);
    } catch (error) {
        signal?.throwIfAborted();
        failure = error;
        ({ stdout, stderr } = error);
        failed = true;
    } finally {
        await fs.rm(cwd, { recursive: true, force: true });
    }
    if (failed && nodeMissingPattern.test([stderr, stdout, failure?.message].join('\n'))) throw nodeMissing();
    let result;
    try {
        const events = JSON.parse(stdout);
        result = Array.isArray(events) ? events.findLast(event => event?.type === 'result') : events;
    } catch { /* Older CLI versions report authentication failures as text. */ }
    const reply = typeof result?.result === 'string' ? result.result.trim() : '';
    if ((result?.subtype !== 'success' || !reply || result?.is_error || failed) &&
        /authentication required|not logged in|please log in|please use \/login/i.test([reply, stdout, stderr].join('\n')))
        throw new ProxyError('请先在本机登录 CodeBuddy CLI。', 'codebuddy_login_required', 401);
    if (failed || result?.type !== 'result' || result.subtype !== 'success' || result.is_error || !reply)
        throw new ProxyError('CodeBuddy CLI 未返回有效的模型结果。', 'codebuddy_request_failed', 502);
    return reply;
}

export async function testCodeBuddy(config) {
    const reply = await runCodeBuddy(config, 'Reply with exactly OK', AbortSignal.timeout(30000)).catch(error => {
        if (error.name === 'TimeoutError') throw new ProxyError('CodeBuddy CLI 连通性测试超时。', 'codebuddy_test_timeout', 504);
        throw error;
    });
    if (reply !== 'OK')
        throw new ProxyError('CodeBuddy CLI 连通性测试未返回 OK。', 'codebuddy_test_failed', 502);
}

export function codeBuddyPrompt(input, chat) {
    const unsupported = () => new ProxyError('CodeBuddy CLI 仅支持无工具的文本请求。', 'codebuddy_text_only', 400);
    if (input.tools?.length || input.previous_response_id) throw unsupported();
    const source = chat ? input.messages : input.input;
    const messages = typeof source === 'string' ? [{ role: 'user', content: source }] : source;
    if (!Array.isArray(messages) || !messages.length) throw unsupported();
    const conversation = messages.map(message => {
        if (!['user', 'assistant', 'system', 'developer'].includes(message?.role)) throw unsupported();
        const content = typeof message.content === 'string' ? message.content
            : Array.isArray(message.content) && message.content.every(part =>
                ['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string')
                ? message.content.map(part => part.text).join('\n') : null;
        if (content === null) throw unsupported();
        return { role: message.role, content };
    });
    if (typeof input.instructions === 'string') conversation.unshift({ role: 'system', content: input.instructions });
    return conversation.length === 1 && conversation[0].role === 'user' ? conversation[0].content
        : JSON.stringify(conversation);
}
