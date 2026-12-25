import { constants as fsConstants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import TOML from '@iarna/toml';
import { atomicWrite, locked, ProxyError } from './storage.mjs';
import { workbuddyModels } from './workbuddy-models.mjs';
import { isWorkBuddy, workBuddyModelList, workBuddyDefaultModel } from './workbuddy.mjs';

const execFileAsync = promisify(execFile);

// Codex 的模型目录（models.json）条目字段很多：这里声明哪些是字符串、数字、
// 布尔和数组，用于服务端入口校验，避免结构化表单写坏目录文件。
const STRING_FIELDS = [
    'description', 'base_instructions', 'comp_hash', 'default_reasoning_level', 'default_reasoning_summary',
    'default_verbosity', 'reasoning_summary_format', 'multi_agent_version', 'multi_agent_reasoning_effort',
    'model_specialty', 'minimal_client_version', 'shell_type', 'apply_patch_tool_type', 'web_search_tool_type',
    'visibility',
];
const NULLABLE_STRING_FIELDS = ['tool_mode', 'default_service_tier', 'auto_review_model_override'];
const BOOLEAN_FIELDS = [
    'prefer_websockets', 'support_verbosity', 'supports_image_detail_original', 'supports_parallel_tool_calls',
    'use_responses_lite', 'include_skills_usage_instructions', 'include_plugin_usage_instructions',
    'include_apps_usage_instructions', 'node_repl_disabled', 'node_repl_auto_review_required', 'supported_in_api',
    'supports_search_tool', 'supports_reasoning_summaries', 'supports_experimental_context',
    'supports_reasoning_effort_updates',
];
const NUMBER_FIELDS = ['context_window', 'max_context_window', 'effective_context_window_percent', 'priority'];
const NULLABLE_NUMBER_FIELDS = ['auto_compact_token_limit'];
const STRING_ARRAY_FIELDS = ['input_modalities', 'experimental_supported_tools', 'additional_speed_tiers'];
const OBJECT_FIELDS = ['truncation_policy', 'model_messages'];
const NULLABLE_OBJECT_FIELDS = ['availability_nux', 'upgrade'];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEFAULT_CATALOG_SPEC = '~/.codex/models.json';
const BUILTIN_CACHE_TTL = 60_000;
const builtinCache = new Map();

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJSON(value) {
    return JSON.parse(JSON.stringify(value));
}

function summarizeModel(entry) {
    return {
        slug: entry.slug,
        display_name: typeof entry.display_name === 'string' ? entry.display_name : entry.slug,
        description: typeof entry.description === 'string' ? entry.description : '',
        context_window: Number.isFinite(entry.context_window) ? entry.context_window : null,
        max_context_window: Number.isFinite(entry.max_context_window) ? entry.max_context_window : null,
        tool_mode: typeof entry.tool_mode === 'string' ? entry.tool_mode : null,
        default_reasoning_level: typeof entry.default_reasoning_level === 'string' ? entry.default_reasoning_level : null,
        priority: Number.isFinite(entry.priority) ? entry.priority : null,
        visibility: typeof entry.visibility === 'string' ? entry.visibility : null,
        supported_in_api: typeof entry.supported_in_api === 'boolean' ? entry.supported_in_api : null,
    };
}

export function validateModelSlug(slug) {
    if (typeof slug !== 'string' || !slug || slug.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._:@/+-]*$/.test(slug)) {
        throw new ProxyError('模型 slug 无效：只能包含字母、数字及 . _ - : @ / +，且不能有空格。', 'invalid_model_slug', 400);
    }
    return slug;
}

function invalidModel(message) {
    return new ProxyError(message, 'invalid_model', 400);
}

function assertJsonSafe(value, label, depth = 0) {
    if (depth > 30) throw invalidModel(`字段 ${label} 嵌套过深。`);
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw invalidModel(`字段 ${label} 必须是有限数字。`);
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) assertJsonSafe(item, `${label}[]`, depth + 1);
        return;
    }
    if (isPlainObject(value)) {
        for (const [key, item] of Object.entries(value)) {
            if (FORBIDDEN_KEYS.has(key)) throw invalidModel(`字段 ${label} 包含不允许的键名。`);
            assertJsonSafe(item, `${label}.${key}`, depth + 1);
        }
        return;
    }
    throw invalidModel(`字段 ${label} 含有不支持的值。`);
}

export function validateModelEntry(entry) {
    if (!isPlainObject(entry)) throw invalidModel('模型条目必须是 JSON 对象。');
    for (const key of Object.keys(entry)) {
        if (FORBIDDEN_KEYS.has(key)) throw invalidModel('模型条目包含不允许的键名。');
    }
    validateModelSlug(entry.slug);
    if (typeof entry.display_name !== 'string' || !entry.display_name.trim())
        throw invalidModel('模型必须填写 display_name。');
    if (entry.display_name.length > 200) throw invalidModel('display_name 过长（最多 200 字符）。');
    for (const field of STRING_FIELDS) {
        if (field in entry && typeof entry[field] !== 'string') throw invalidModel(`字段 ${field} 必须是字符串。`);
    }
    for (const field of NULLABLE_STRING_FIELDS) {
        if (field in entry && entry[field] !== null && typeof entry[field] !== 'string')
            throw invalidModel(`字段 ${field} 必须是字符串或 null。`);
    }
    for (const field of BOOLEAN_FIELDS) {
        if (field in entry && typeof entry[field] !== 'boolean') throw invalidModel(`字段 ${field} 必须是布尔值。`);
    }
    for (const field of NUMBER_FIELDS) {
        if (field in entry && (typeof entry[field] !== 'number' || !Number.isFinite(entry[field])))
            throw invalidModel(`字段 ${field} 必须是有限数字。`);
    }
    for (const field of NULLABLE_NUMBER_FIELDS) {
        if (field in entry && entry[field] !== null &&
            (typeof entry[field] !== 'number' || !Number.isFinite(entry[field])))
            throw invalidModel(`字段 ${field} 必须是有限数字或 null。`);
    }
    for (const field of STRING_ARRAY_FIELDS) {
        if (!(field in entry)) continue;
        if (!Array.isArray(entry[field]) || entry[field].some(item => typeof item !== 'string'))
            throw invalidModel(`字段 ${field} 必须是字符串数组。`);
    }
    if ('supported_reasoning_levels' in entry) {
        if (!Array.isArray(entry.supported_reasoning_levels)) throw invalidModel('字段 supported_reasoning_levels 必须是数组。');
        for (const item of entry.supported_reasoning_levels) {
            if (!isPlainObject(item)) throw invalidModel('supported_reasoning_levels 的每一项必须是对象。');
            for (const key of ['effort', 'description']) {
                if (key in item && typeof item[key] !== 'string')
                    throw invalidModel(`supported_reasoning_levels[].${key} 必须是字符串。`);
            }
        }
    }
    if ('service_tiers' in entry) {
        if (!Array.isArray(entry.service_tiers)) throw invalidModel('字段 service_tiers 必须是数组。');
        for (const item of entry.service_tiers) {
            if (!isPlainObject(item)) throw invalidModel('service_tiers 的每一项必须是对象。');
            for (const key of ['id', 'name', 'description']) {
                if (key in item && typeof item[key] !== 'string')
                    throw invalidModel(`service_tiers[].${key} 必须是字符串。`);
            }
        }
    }
    for (const field of OBJECT_FIELDS) {
        if (field in entry && !isPlainObject(entry[field])) throw invalidModel(`字段 ${field} 必须是对象。`);
    }
    if ('truncation_policy' in entry) {
        const policy = entry.truncation_policy;
        if ('mode' in policy && typeof policy.mode !== 'string') throw invalidModel('字段 truncation_policy.mode 必须是字符串。');
        if ('limit' in policy && (typeof policy.limit !== 'number' || !Number.isFinite(policy.limit)))
            throw invalidModel('字段 truncation_policy.limit 必须是有限数字。');
    }
    for (const field of NULLABLE_OBJECT_FIELDS) {
        if (field in entry && entry[field] !== null && !isPlainObject(entry[field]))
            throw invalidModel(`字段 ${field} 必须是对象或 null。`);
    }
    // 兜底：所有字段（含嵌套与未知字段）都必须是可安全序列化的 JSON 值。
    for (const [key, value] of Object.entries(entry)) assertJsonSafe(value, key);
    return entry;
}

function defaultCatalogSpec(codexHome) {
    const defaultHome = path.join(os.homedir(), '.codex');
    return path.resolve(codexHome) === path.resolve(defaultHome) ? DEFAULT_CATALOG_SPEC : path.join(codexHome, 'models.json');
}

function expandCatalogSpec(spec, codexHome) {
    let value = String(spec || '').trim();
    if (!value) return null;
    if (value === '~') value = os.homedir();
    else if (value.startsWith('~/') || value.startsWith('~\\')) value = path.join(os.homedir(), value.slice(2));
    return path.isAbsolute(value) ? value : path.resolve(codexHome, value);
}

function splitTopLevel(text) {
    const index = text.search(/^[ \t]*\[/m);
    return index < 0 ? [text, ''] : [text.slice(0, index), text.slice(index)];
}

function keyPattern(key) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^[ \\t]*${escaped}[ \\t]*=.*(?:\\n|$)`, 'm');
}

function parseConfigText(text) {
    try { return TOML.parse(text); }
    catch { throw new ProxyError('config.toml 语法无效，无法读取或修改模型配置。', 'invalid_config', 409); }
}

function removeTopLevelKey(text, key) {
    const [top, rest] = splitTopLevel(text);
    const next = top.replace(keyPattern(key), '') + rest;
    parseConfigText(next);
    return next;
}

function setTopLevelKey(text, key, literal) {
    const [top, rest] = splitTopLevel(text);
    const line = `${key} = ${literal}\n`;
    const pattern = keyPattern(key);
    const nextTop = pattern.test(top)
        ? top.replace(pattern, () => line)
        : top + (top && !top.endsWith('\n') ? '\n' : '') + line;
    const next = nextTop + rest;
    const parsed = parseConfigText(next);
    if (parsed[key] !== JSON.parse(literal))
        throw new ProxyError(`写入 config.toml 的 ${key} 校验失败。`, 'invalid_config', 409);
    return next;
}

async function readConfigDocument(codexHome) {
    const configPath = path.join(codexHome, 'config.toml');
    const text = await fs.readFile(configPath, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    return { configPath, text, parsed: text === null ? null : parseConfigText(text) };
}

function catalogReference(parsed, codexHome) {
    const configured = typeof parsed?.model_catalog_json === 'string' && parsed.model_catalog_json.trim()
        ? parsed.model_catalog_json.trim() : '';
    const spec = configured || defaultCatalogSpec(codexHome);
    return { spec, resolved: expandCatalogSpec(spec, codexHome), configured: Boolean(configured) };
}

async function readCatalogFile(resolved) {
    let raw = null;
    try { raw = await fs.readFile(resolved, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (raw === null) return { data: { models: [] }, raw: null, exists: false };
    let data;
    try { data = JSON.parse(raw); }
    catch { throw new ProxyError('模型目录 JSON 语法无效，未做修改。', 'invalid_catalog', 409); }
    if (!isPlainObject(data) || !Array.isArray(data.models))
        throw new ProxyError('模型目录缺少 models 数组，未做修改。', 'invalid_catalog', 409);
    if (!data.models.every(item => isPlainObject(item) && typeof item.slug === 'string'))
        throw new ProxyError('模型目录包含无效条目，请先手动修复。', 'invalid_catalog', 409);
    return { data, raw, exists: true };
}

async function runCodexDebugModels(cli) {
    // 使用空的 CODEX_HOME，确保拿到 Codex 自带的原生模型清单，而不受用户
    // config.toml 或 models.json 的影响；目录只在探针期间存在。
    const probeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-models-probe-'));
    try {
        const options = { timeout: 4000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
            env: { ...process.env, CODEX_HOME: probeHome } };
        const { stdout } = await execFileAsync(cli, ['debug', 'models'], options);
        const text = String(stdout || '').trim();
        let parsed;
        try { parsed = JSON.parse(text); }
        catch {
            const start = text.search(/[[{]/);
            if (start < 0) throw new Error('Codex CLI 未返回模型清单。');
            parsed = JSON.parse(text.slice(start));
        }
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : null;
        if (!list) throw new Error('Codex CLI 返回的模型清单格式无法识别。');
        return list.filter(item => isPlainObject(item) && typeof item.slug === 'string');
    } finally {
        await fs.rm(probeHome, { recursive: true, force: true }).catch(() => {});
    }
}

async function executableFile(file) {
    try {
        const stat = await fs.stat(file);
        if (!stat.isFile()) return false;
        if (process.platform !== 'win32') await fs.access(file, fsConstants.X_OK);
        return true;
    } catch { return false; }
}

async function findCodexCandidates() {
    const fromEnv = process.env.AUTH_SWITCHER_CODEX_CLI;
    // 显式环境变量优先且独占，避免用户指定路径失效时误用其他同名命令。
    if (fromEnv) return await executableFile(fromEnv) ? [fromEnv] : [];
    const candidates = [];
    if (process.platform === 'darwin') {
        // macOS 优先使用 ChatGPT 应用自带的 Codex CLI，避免 PATH 中的同名脚本
        // （例如其他工具的包装命令）拖慢或干扰模型清单探测。
        candidates.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
            '/Applications/ChatGPT Classic.app/Contents/Resources/codex-cli/bin/codex',
            path.join(os.homedir(), 'Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'));
    }
    const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex'];
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
        if (!dir) continue;
        for (const name of names) candidates.push(path.join(dir, name));
    }
    const found = [];
    for (const candidate of new Set(candidates)) {
        if (await executableFile(candidate)) found.push(candidate);
    }
    return found;
}

export async function findCodexCli() {
    return (await findCodexCandidates())[0] || null;
}

async function probeBuiltinCatalog(cli) {
    const cached = builtinCache.get(cli);
    if (cached && Date.now() - cached.at < BUILTIN_CACHE_TTL) return cached.result;
    let result;
    try {
        const models = await runCodexDebugModels(cli);
        result = models.length ? { available: true, cli, models }
            : { available: false, cli, error: 'codex_models_empty', models: [] };
    } catch (error) {
        result = { available: false, cli, error: String(error?.message || 'codex_models_unavailable').slice(0, 200), models: [] };
    }
    // 失败结果同样缓存，避免同名错误命令每次读取状态都触发超时。
    builtinCache.set(cli, { at: Date.now(), result });
    return result;
}

async function loadBuiltinCatalog() {
    const candidates = await findCodexCandidates();
    if (!candidates.length) return { available: false, cli: null, error: 'codex_cli_unavailable', models: [] };
    let failure;
    for (const cli of candidates) {
        const result = await probeBuiltinCatalog(cli);
        if (result.available) return result;
        failure ||= result;
    }
    return failure;
}

async function mutateCatalog({ directory, codexHome }, mutate) {
    return locked(path.join(directory, 'state.mutex'), async () => {
        const config = await readConfigDocument(codexHome);
        const ref = catalogReference(config.parsed, codexHome);
        const file = await readCatalogFile(ref.resolved);
        const nextModels = await mutate(file.data.models);
        file.data.models = nextModels;
        if (file.raw !== null) await atomicWrite(path.join(directory, 'codex-models-backup.json'), file.raw).catch(() => {});
        await atomicWrite(ref.resolved, JSON.stringify(file.data, null, 2) + '\n');
        return { path: ref.resolved, spec: ref.spec, models: nextModels };
    });
}

async function modelBase(codexHome, catalogModels = null) {
    let models = catalogModels;
    if (!models) {
        const config = await readConfigDocument(codexHome);
        const ref = catalogReference(config.parsed, codexHome);
        models = (await readCatalogFile(ref.resolved)).data.models;
    }
    if (models.length) return models[0];
    const builtin = await loadBuiltinCatalog();
    if (builtin.available && builtin.models.length)
        return builtin.models.find(item => item.slug === 'gpt-6.2-sol') || builtin.models[0];
    throw new ProxyError('没有可用的 Codex 模型骨架，无法生成模型条目。', 'model_template_unavailable', 503);
}

async function loadWorkBuddyBase(codexHome) {
    const config = await readConfigDocument(codexHome);
    const ref = catalogReference(config.parsed, codexHome);
    const file = await readCatalogFile(ref.resolved);
    return modelBase(codexHome, file.data.models);
}

// 读取当前代理出口账号；固定模型账号返回其实际模型，OpenAI/透传账号返回 null。
async function selectedAccountInfo(directory) {
    if (!directory) return null;
    let state;
    try { state = JSON.parse(await fs.readFile(path.join(directory, 'proxy.json'), 'utf8')); }
    catch { return null; }
    const name = typeof state.selected_file === 'string' && state.selected_file ? state.selected_file : '';
    const authDirectory = typeof state.auth_directory === 'string' ? state.auth_directory : '';
    if (!name || !authDirectory) return null;
    let record;
    try { record = JSON.parse(await fs.readFile(path.join(authDirectory, name), 'utf8')); }
    catch { return null; }
    if (record.provider === 'codebuddy-cli') {
        return { name, provider: 'codebuddy-cli',
            model: typeof record.model === 'string' && record.model.trim() ? record.model.trim() : 'hy4flash' };
    }
    if (isWorkBuddy(record)) {
        return { name, provider: 'workbuddy',
            model: typeof record.model === 'string' && record.model.trim() ? record.model.trim() : workBuddyDefaultModel };
    }
    if (record.provider === 'deepseek' || typeof record.DEEPSEEK_API_KEY === 'string') {
        const fixed = record.fixed_model == null ? '' : String(record.fixed_model).trim();
        return { name, provider: 'deepseek', model: fixed || null };
    }
    return { name, provider: 'openai', model: null };
}

function providerModelSummaries(account, catalog, builtin) {
    const models = workbuddyModels.map(item => ({ ...summarizeModel(item), source: 'workbuddy' }));
    if (account?.model && !models.some(item => item.slug === account.model)) {
        const known = catalog.models.find(item => item.slug === account.model) ||
            (builtin.available ? builtin.models.find(item => item.slug === account.model) : null);
        const summary = known ? summarizeModel(known) : {
            slug: account.model, display_name: account.model,
            description: account.provider === 'deepseek' ? 'DeepSeek 固定模型' : '账号固定模型',
        };
        models.push({ ...summarizeModel(summary), source: account.provider });
    }
    return models;
}

const WORKBUDDY_REASONING_DESCRIPTIONS = {
    low: 'Fast responses with lighter reasoning',
    medium: 'Balances speed and reasoning depth for everyday tasks',
    high: 'Greater reasoning depth for complex problems',
    xhigh: 'Extra high reasoning depth for complex problems',
    max: 'Maximum reasoning depth for the hardest problems',
};

function buildWorkBuddyEntry(base, model, index) {
    return {
        ...cloneJSON(base),
        slug: model.slug,
        display_name: model.display_name,
        description: model.description,
        prefer_websockets: false,
        input_modalities: model.supports_images ? ['text', 'image'] : ['text'],
        supports_image_detail_original: Boolean(model.supports_images),
        supports_parallel_tool_calls: Boolean(model.supports_tools),
        context_window: model.context_window,
        max_context_window: model.max_context_window,
        default_reasoning_level: model.default_reasoning_level,
        supported_reasoning_levels: model.supported_reasoning_levels.map(effort => ({
            effort, description: WORKBUDDY_REASONING_DESCRIPTIONS[effort] || effort })),
        visibility: 'list',
        priority: index + 10,
    };
}

async function materializeModelEntry(codexHome, slug, { catalogModels, builtin, account }) {
    const index = workbuddyModels.findIndex(item => item.slug === slug);
    if (index >= 0) {
        const base = await modelBase(codexHome, catalogModels);
        return { entry: buildWorkBuddyEntry(base, workbuddyModels[index], index), source: 'workbuddy' };
    }
    // 产品配置中存在但未收录进模板的 WorkBuddy 模型 ID：按通用参数生成可切换的目录条目。
    const listedIndex = workBuddyModelList().findIndex(item => item.id === slug);
    if (listedIndex >= 0) {
        const listed = workBuddyModelList()[listedIndex];
        const base = await modelBase(codexHome, catalogModels);
        const template = { slug: listed.id, display_name: listed.name || listed.id, description: listed.description || '',
            context_window: listed.context_window || 300000, max_context_window: listed.max_context_window || 1000000,
            supports_images: true, supports_tools: true, default_reasoning_level: 'medium',
            supported_reasoning_levels: ['medium'] };
        return { entry: buildWorkBuddyEntry(base, template, listedIndex), source: 'workbuddy' };
    }
    if (builtin.available) {
        const match = builtin.models.find(item => item.slug === slug);
        if (match) return { entry: cloneJSON(match), source: 'builtin' };
    }
    if (account?.model === slug) {
        const base = await modelBase(codexHome, catalogModels);
        const entry = cloneJSON(base);
        entry.slug = slug;
        entry.display_name = slug;
        entry.description = account.provider === 'deepseek' ? 'DeepSeek 固定模型' : '账号固定模型';
        entry.visibility = 'list';
        if (!Number.isFinite(entry.priority)) entry.priority = 10;
        return { entry, source: account.provider };
    }
    return null;
}

export async function codexModelsState({ directory, codexHome }) {
    const config = await readConfigDocument(codexHome);
    const parsed = config.parsed || {};
    const model = typeof parsed.model === 'string' ? parsed.model : '';
    const ref = catalogReference(parsed, codexHome);
    const mode = ref.configured ? 'custom' : 'auto';
    const catalog = { enabled: mode === 'custom', spec: ref.spec, path: ref.resolved, exists: false, valid: false,
        count: 0, error: null, models: [] };
    try {
        const raw = await fs.readFile(ref.resolved, 'utf8');
        catalog.exists = true;
        try {
            const data = JSON.parse(raw);
            if (!isPlainObject(data) || !Array.isArray(data.models)) catalog.error = 'invalid_catalog';
            else if (!data.models.every(item => isPlainObject(item) && typeof item.slug === 'string')) catalog.error = 'invalid_catalog';
            else {
                catalog.valid = true;
                catalog.models = data.models.map(summarizeModel);
                catalog.count = data.models.length;
            }
        } catch { catalog.error = 'invalid_json'; }
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        catalog.error = 'catalog_missing';
    }
    const builtin = await loadBuiltinCatalog();
    const account = await selectedAccountInfo(directory);
    let modelIssue = null;
    if (config.text !== null && model) {
        const activeKnown = mode === 'custom' ? (catalog.valid || catalog.error === 'catalog_missing') : builtin.available;
        const activeModels = mode === 'custom'
            ? (catalog.valid ? catalog.models : [])
            : (builtin.available ? builtin.models : []);
        if (activeKnown && !activeModels.some(item => item.slug === model)) {
            const materializable = workbuddyModels.some(item => item.slug === model) ||
                (builtin.available && builtin.models.some(item => item.slug === model)) ||
                (account?.model === model) ||
                (catalog.valid && catalog.models.some(item => item.slug === model));
            const fallback = activeModels.find(item => item.slug !== model)?.slug || null;
            modelIssue = { code: mode === 'custom' ? 'model_not_in_catalog' : 'model_not_in_builtin',
                model, canEnsure: materializable, canSwitch: Boolean(fallback), fallbackModel: fallback };
        }
    }
    return {
        configExists: config.text !== null,
        model,
        mode,
        catalogSpec: ref.configured ? ref.spec : null,
        catalog,
        builtin: { available: builtin.available, cli: builtin.cli, error: builtin.error || null,
            count: builtin.models.length, models: builtin.available ? builtin.models.map(summarizeModel) : [] },
        workbuddy: { count: workbuddyModels.length, models: workbuddyModels.map(summarizeModel) },
        account,
        accountModel: account?.model || null,
        providerModels: providerModelSummaries(account, catalog, builtin),
        modelIssue,
    };
}

export async function getCodexModelEntry({ codexHome }, source, slug) {
    validateModelSlug(slug);
    if (source === 'builtin') {
        const builtin = await loadBuiltinCatalog();
        if (!builtin.available) throw new ProxyError('无法读取 Codex 内置模型清单，请手动输入模型。', 'codex_cli_unavailable', 503);
        const entry = builtin.models.find(item => item.slug === slug);
        if (!entry) throw new ProxyError('未找到该内置模型。', 'model_not_found', 404);
        return cloneJSON(entry);
    }
    if (source === 'catalog') {
        const config = await readConfigDocument(codexHome);
        const ref = catalogReference(config.parsed, codexHome);
        const file = await readCatalogFile(ref.resolved);
        const entry = file.data.models.find(item => item.slug === slug);
        if (!entry) throw new ProxyError('未找到该模型条目。', 'model_not_found', 404);
        return cloneJSON(entry);
    }
    if (source === 'workbuddy') {
        const index = workbuddyModels.findIndex(item => item.slug === slug);
        if (index < 0) throw new ProxyError('未找到该 WorkBuddy 模型模板。', 'model_not_found', 404);
        return buildWorkBuddyEntry(await loadWorkBuddyBase(codexHome), workbuddyModels[index], index);
    }
    throw new ProxyError('不支持的模型来源。', 'invalid_source', 400);
}

export async function setCodexModel({ directory, codexHome }, model) {
    validateModelSlug(model);
    return locked(path.join(directory, 'state.mutex'), async () => {
        const config = await readConfigDocument(codexHome);
        if (config.text === null) throw new ProxyError('未找到 Codex config.toml，请先应用 Codex 连接模式。', 'config_missing', 409);
        const parsed = config.parsed || {};
        const ref = catalogReference(parsed, codexHome);
        const mode = ref.configured ? 'custom' : 'auto';
        if (mode === 'custom') {
            const file = await readCatalogFile(ref.resolved);
            if (!file.data.models.some(item => item.slug === model))
                throw new ProxyError('目标模型不在当前自定义模型目录中，请先补充模型条目后再切换。', 'model_not_in_catalog', 409);
        } else {
            const builtin = await loadBuiltinCatalog();
            if (builtin.available && builtin.models.length && !builtin.models.some(item => item.slug === model))
                throw new ProxyError('目标模型不在 Codex 内置模型清单中，请切换为自定义模型目录并补充该模型。', 'model_not_in_catalog', 409);
        }
        const next = setTopLevelKey(config.text, 'model', JSON.stringify(model));
        if (next !== config.text) await atomicWrite(config.configPath, next);
        return { model };
    });
}

export async function ensureAndSwitchModel({ directory, codexHome }, model) {
    validateModelSlug(model);
    return locked(path.join(directory, 'state.mutex'), async () => {
        const config = await readConfigDocument(codexHome);
        if (config.text === null) throw new ProxyError('未找到 Codex config.toml，请先应用 Codex 连接模式。', 'config_missing', 409);
        const parsed = config.parsed || {};
        const ref = catalogReference(parsed, codexHome);
        const mode = ref.configured ? 'custom' : 'auto';
        const file = await readCatalogFile(ref.resolved);
        const catalogModels = file.data.models;
        const builtin = await loadBuiltinCatalog();
        const account = await selectedAccountInfo(directory);

        // 当前模式已经能识别目标模型：只切换当前 model。
        if (mode === 'custom' && catalogModels.some(item => item.slug === model)) {
            const next = setTopLevelKey(config.text, 'model', JSON.stringify(model));
            if (next !== config.text) await atomicWrite(config.configPath, next);
            return { model, mode, added: false, source: 'catalog', modeChanged: false };
        }
        if (mode === 'auto' && builtin.available && builtin.models.some(item => item.slug === model)) {
            const next = setTopLevelKey(config.text, 'model', JSON.stringify(model));
            if (next !== config.text) await atomicWrite(config.configPath, next);
            return { model, mode, added: false, source: 'builtin', modeChanged: false };
        }

        // 目标不在当前生效清单：按需生成条目并启用自定义模型目录。
        let entry = null;
        let source;
        if (catalogModels.some(item => item.slug === model)) {
            source = 'catalog';
        } else {
            const resolved = await materializeModelEntry(codexHome, model, { catalogModels, builtin, account });
            if (!resolved)
                throw new ProxyError('目标模型不在当前模型清单中，请先新增模型条目或使用模板创建。', 'model_not_in_catalog', 409);
            validateModelEntry(resolved.entry);
            entry = resolved.entry;
            source = resolved.source;
        }
        const targetMode = 'custom';
        const wroteCatalog = Boolean(entry);
        if (entry) {
            const nextData = { ...file.data, models: [...catalogModels, entry] };
            if (file.raw !== null) await atomicWrite(path.join(directory, 'codex-models-backup.json'), file.raw).catch(() => {});
            await atomicWrite(ref.resolved, JSON.stringify(nextData, null, 2) + '\n');
        }
        let nextConfig = config.text;
        if (mode !== targetMode)
            nextConfig = setTopLevelKey(nextConfig, 'model_catalog_json', JSON.stringify(ref.spec));
        nextConfig = setTopLevelKey(nextConfig, 'model', JSON.stringify(model));
        try {
            if (nextConfig !== config.text) await atomicWrite(config.configPath, nextConfig);
        } catch (error) {
            // config.toml 写入失败时回滚目录条目，避免模型与目录不一致。
            if (wroteCatalog) {
                if (file.raw === null) await fs.rm(ref.resolved, { force: true }).catch(() => {});
                else await atomicWrite(ref.resolved, file.raw).catch(() => {});
            }
            throw error;
        }
        return { model, mode: targetMode, added: Boolean(entry), source, modeChanged: mode !== targetMode };
    });
}

export async function importWorkBuddyModels({ directory, codexHome }) {
    return locked(path.join(directory, 'state.mutex'), async () => {
        const config = await readConfigDocument(codexHome);
        if (config.text === null) throw new ProxyError('未找到 Codex config.toml，请先应用 Codex 连接模式。', 'config_missing', 409);
        const ref = catalogReference(config.parsed || {}, codexHome);
        const file = await readCatalogFile(ref.resolved);
        const existing = new Set(file.data.models.map(item => item.slug));
        const missing = workbuddyModels.filter(item => !existing.has(item.slug));
        if (!missing.length) return { added: 0, skipped: workbuddyModels.length, count: file.data.models.length };
        const base = await modelBase(codexHome, file.data.models);
        const entries = missing.map(item => buildWorkBuddyEntry(base, item, workbuddyModels.indexOf(item)));
        for (const entry of entries) validateModelEntry(entry);
        const nextModels = [...file.data.models, ...entries];
        if (file.raw !== null) await atomicWrite(path.join(directory, 'codex-models-backup.json'), file.raw).catch(() => {});
        await atomicWrite(ref.resolved, JSON.stringify({ ...file.data, models: nextModels }, null, 2) + '\n');
        return { added: entries.length, skipped: workbuddyModels.length - entries.length, count: nextModels.length };
    });
}

export async function setModelCatalogMode({ directory, codexHome }, mode) {
    if (!['auto', 'custom'].includes(mode)) throw new ProxyError('不支持的模型列表模式。', 'invalid_mode', 400);
    return locked(path.join(directory, 'state.mutex'), async () => {
        const config = await readConfigDocument(codexHome);
        if (config.text === null) throw new ProxyError('未找到 Codex config.toml，请先应用 Codex 连接模式。', 'config_missing', 409);
        const parsed = config.parsed || {};
        const ref = catalogReference(parsed, codexHome);
        let next;
        if (mode === 'auto') {
            const currentModel = typeof parsed.model === 'string' ? parsed.model : '';
            if (currentModel) {
                const builtin = await loadBuiltinCatalog();
                if (builtin.available && builtin.models.length && !builtin.models.some(item => item.slug === currentModel))
                    throw new ProxyError(`当前模型 ${currentModel} 不在 Codex 内置模型清单中，请先切换到内置模型再切换为自动模式。`,
                        'model_not_in_builtin', 409);
            }
            next = removeTopLevelKey(config.text, 'model_catalog_json');
        } else {
            const file = await readCatalogFile(ref.resolved);
            if (!file.data.models.length)
                throw new ProxyError('自定义模型目录为空：请先新增至少 1 个模型，再启用自定义目录。', 'catalog_empty', 409);
            next = setTopLevelKey(config.text, 'model_catalog_json', JSON.stringify(ref.spec));
        }
        if (next !== config.text) await atomicWrite(config.configPath, next);
        return { mode };
    });
}

export async function createCodexModel({ directory, codexHome }, entry) {
    validateModelEntry(entry);
    await mutateCatalog({ directory, codexHome }, models => {
        if (models.some(item => item.slug === entry.slug))
            throw new ProxyError('同名模型 slug 已存在，请更换。', 'model_exists', 409);
        models.push(cloneJSON(entry));
        return models;
    });
}

export async function updateCodexModel({ directory, codexHome }, slug, entry) {
    validateModelSlug(slug);
    validateModelEntry(entry);
    if (entry.slug !== slug)
        throw invalidModel('编辑模型时不能修改 slug；请新增条目后再删除旧条目。');
    await mutateCatalog({ directory, codexHome }, models => {
        const index = models.findIndex(item => item.slug === slug);
        if (index < 0) throw new ProxyError('未找到该模型条目。', 'model_not_found', 404);
        models[index] = cloneJSON(entry);
        return models;
    });
}

export async function deleteCodexModel({ directory, codexHome }, slug) {
    validateModelSlug(slug);
    return locked(path.join(directory, 'state.mutex'), async () => {
        const config = await readConfigDocument(codexHome);
        const currentModel = typeof config.parsed?.model === 'string' ? config.parsed.model : '';
        const ref = catalogReference(config.parsed || {}, codexHome);
        const file = await readCatalogFile(ref.resolved);
        const index = file.data.models.findIndex(item => item.slug === slug);
        if (index < 0) throw new ProxyError('未找到该模型条目。', 'model_not_found', 404);
        if (slug === currentModel)
            throw new ProxyError('该模型是 Codex 当前使用的模型，请先切换其他模型再删除。', 'model_in_use', 409);
        const next = file.data.models.filter((_, i) => i !== index);
        // Codex 解析目录时要求至少包含一个模型，空目录会导致 Codex 报错。
        if (!next.length) throw new ProxyError('模型目录至少需要保留 1 个模型（Codex 不接受空目录）。', 'catalog_empty', 409);
        if (file.raw !== null) await atomicWrite(path.join(directory, 'codex-models-backup.json'), file.raw).catch(() => {});
        await atomicWrite(ref.resolved, JSON.stringify({ ...file.data, models: next }, null, 2) + '\n');
    });
}
