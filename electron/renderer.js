const api = window.authSwitcher;
const tr = text => typeof window !== 'undefined' && window.i18n?.t ? window.i18n.t(text) : text;
const accounts = document.querySelector('#accounts');
const usage = new Map();
const accountRefreshes = new Map();
let items = [];
let health;
let busy = false;
let curlMode;
let networkDirty = false;
let networkBusy = false;
let addressSignature;
let statisticsData;
let statisticsVisible = false;
let statisticsLoading = false;
let statisticsPeriod = 'natural-day';
let statisticsCustomRange = null;
const statisticsPeriodConfig = {
    hour: '近 1 小时', 'natural-day': '近 1 自然日', 'ten-minutes': '近 10 分钟',
    week: '近一周', month: '近一个月', year: '过去一年', custom: '自定义'
};
let statisticsRequest = 0;
let notificationTimer;
let lastHealthError;
let codexMode;
let observedCodexMode;
let editingDeepSeek = false;
let savingDeepSeek = false;
let requestLogs = [], requestLogsPage = 1, requestLogsTotalPages = 1, requestLogsTotal = 0, requestLogsFilter = 'all', requestLogsLoading = false;
let priorityData = { priority: { enabled: true }, entries: [] };
// 授权目录中检测到的 WorkBuddy 桌面端加密授权文件（令牌不可直接代理，仅作提示）。
let workBuddyDesktopFiles = [];

function renderCapacityRetrySettings(settings = health?.capacity_retry || { enabled: true, min_seconds: 1, max_seconds: 5, max_retries: 5 }) {
    document.querySelector('#capacity-retry-enabled').checked = settings.enabled !== false;
    document.querySelector('#capacity-retry-min').value = settings.min_seconds;
    document.querySelector('#capacity-retry-max').value = settings.max_seconds;
    document.querySelector('#capacity-retry-max-retries').value = settings.max_retries;
}
function renderSchedulingSettings(settings = {}, entries = priorityData.entries || []) {
    document.querySelector('#scheduling-enabled').checked = settings.enabled !== false;
    document.querySelector('#scheduling-keep-alive').checked = settings.keep_alive === true;
    const configured = settings.accounts || {};
    const target = document.querySelector('#scheduling-accounts'); target.replaceChildren();
    for (const entry of entries.filter(item => item.name !== '__custom__')) {
        const values = configured[entry.name] || {};
        const row = element('div', 'scheduling-account-row');
        row.dataset.name = entry.name;
        row.append(element('strong', '', entry.name));
        for (const [field, label] of [['rpm', 'RPM'], ['tpm', 'TPM'], ['concurrency', '并发']]) {
            const input = document.createElement('input'); input.type = 'number'; input.min = '0'; input.step = '1'; input.value = values[field] || 0; input.dataset.field = field; input.setAttribute('aria-label', `${entry.name} ${label}`); row.append(input);
        }
        target.append(row);
    }
}
function collectSchedulingSettings() {
    const accounts = {};
    for (const row of document.querySelectorAll('.scheduling-account-row')) {
        accounts[row.dataset.name] = Object.fromEntries([...row.querySelectorAll('input[data-field]')].map(input => [input.dataset.field, Number(input.value) || 0]));
    }
    return { enabled: document.querySelector('#scheduling-enabled').checked,
        keep_alive: document.querySelector('#scheduling-keep-alive').checked, threshold_percent: 80, queue_wait_ms: 15000, accounts };
}
async function savePriorityBoard(enabledZone, disabledZone, status) {
    const order = [...enabledZone.querySelectorAll('.account-card'), ...disabledZone.querySelectorAll('.account-card')].map(row => row.dataset.name);
    const disabled = [...disabledZone.querySelectorAll('.account-card')].map(row => row.dataset.name);
    try { status.textContent = tr('保存中…'); const result = await call('priority', { priority: { enabled: order.length > disabled.length, order, disabled } }); priorityData.priority = result.priority; priorityData.entries = order.map(name => ({ name, enabled: !disabled.includes(name) })); status.textContent = tr('已保存'); setTimeout(() => { if (status.textContent === tr('已保存')) status.textContent = ''; }, 1800); }
    catch (error) { status.textContent = tr(`保存失败：${error.message}`); }
}
function renderRequestLogs() {
    const target = document.querySelector('#request-logs-list'); target.replaceChildren();
    document.querySelector('#request-logs-page-label').textContent = tr(`第 ${requestLogsPage} / ${requestLogsTotalPages} 页 · 共 ${requestLogsTotal} 条`);
    document.querySelector('#request-logs-prev').disabled = requestLogsPage <= 1; document.querySelector('#request-logs-next').disabled = requestLogsPage >= requestLogsTotalPages;
    document.querySelector('#request-logs-go').disabled = requestLogsLoading;
    for (const item of requestLogs) { const button = element('button', `request-log-row ${item.success ? 'success' : 'failure'}`); button.type = 'button'; button.append(element('strong', '', `${item.method} ${item.path} · ${item.model || '模型未知'}`), element('span', '', `${requestLogTime(item.startedAt)} · HTTP ${item.status || '—'} · ${requestDuration(item.durationMs)} · 尝试 ${item.attemptCount || 1}${item.errorCode ? ` · ${item.errorCode}` : ''}`)); button.onclick = () => showRequestLog(item.id); target.append(button); }
    if (!requestLogs.length) target.append(element('p', 'muted', '暂无请求记录。'));
}
async function refreshRequestLogs(page = requestLogsPage) {
    if (requestLogsLoading) return;
    const target = document.querySelector('#request-logs-list');
    requestLogsLoading = true;
    target.replaceChildren(...Array.from({ length: 8 }, () => element('div', 'request-log-skeleton')));
    document.querySelector('#request-logs-prev').disabled = true;
    document.querySelector('#request-logs-next').disabled = true;
    document.querySelector('#request-logs-go').disabled = true;
    try {
        const result = await call('requestLogs', { page, filter: requestLogsFilter });
        requestLogs = result.logs || []; requestLogsPage = result.page || 1;
        requestLogsTotalPages = result.totalPages || 1; requestLogsTotal = result.total || 0;
        renderRequestLogs();
    } catch (error) { target.replaceChildren(element('p', 'card-status error', error.message)); }
    finally { requestLogsLoading = false; renderRequestLogs(); }
}
async function showRequestLog(id) { const detail = document.querySelector('#request-log-detail'); detail.setAttribute('aria-busy', 'true'); document.querySelector('#request-log-detail-title').textContent = tr('读取记录…'); document.querySelector('#request-log-request-body').textContent = tr('读取中…'); document.querySelector('#request-log-response-body').textContent = tr('读取中…'); try { const item = await call('requestLog', { id }); let events = item.errorEvents; try { events = JSON.parse(item.errorEvents || '[]'); } catch {} document.querySelector('#request-log-detail-title').textContent = tr(`记录 #${item.id} · ${item.method} ${item.path}`); document.querySelector('#request-log-detail-meta').textContent = tr(`${requestLogTime(item.startedAt)} · 模型 ${item.model || '未知'} · HTTP ${item.status || '—'} · ${requestDuration(item.durationMs)} · 尝试 ${item.attemptCount || 1} · ${item.success ? '成功' : '失败'}${item.errorCode ? ` · ${item.errorCode}` : ''}${item.errorMessage ? ` · ${item.errorMessage}` : ''} · 错误事件 ${events.length}`); document.querySelector('#request-log-request-body').textContent = item.requestBody || '(空)'; document.querySelector('#request-log-response-body').textContent = (events.length ? `尝试错误：\n${JSON.stringify(events, null, 2)}\n\n` : '') + (item.responseBody || '(空)'); } catch (error) { document.querySelector('#request-log-detail-meta').textContent = tr(error.message); } finally { detail.removeAttribute('aria-busy'); } }

function requestLogTime(value) {
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime())) return '时间不可用';
    return new Intl.DateTimeFormat(window.i18n?.language === 'zh' ? 'zh-CN' : 'en-US', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).format(parsed);
}
function requestDuration(value) {
    const seconds = Math.max(0, Number(value) || 0) / 1000;
    return `${seconds.toFixed(seconds < 10 ? 3 : 2).replace(/\.?(0+)$/, '')} s`;
}

function openDeepSeek(item) {
    const form = document.querySelector('#deepseek-form');
    form.reset();
    editingDeepSeek = Boolean(item);
    document.querySelector('#deepseek-title').textContent = item ? '编辑自定义 API 账号' : '添加自定义 API 账号';
    document.querySelector('#deepseek-name').value = item?.name || '';
    document.querySelector('#deepseek-name').disabled = Boolean(item);
    document.querySelector('#deepseek-url').value = item?.base_url || 'https://api.deepseek.com';
    document.querySelector('#deepseek-model').value = item?.fixed_model || '';
    document.querySelector('#deepseek-key').required = !item;
    document.querySelector('#deepseek-key').placeholder = item ? '留空保留已有 Key' : '输入 API Key';
    document.querySelector('#deepseek-status').textContent = '';
    document.querySelector('#deepseek-dialog').showModal();
}
async function applyApiAccountToCodex(item) {
    if (!confirm(`将 ${item.name} 的 Base URL 和 Key 应用为 Codex 直连地址？`)) return;
    try { await call('codexApi', { name: item.name }); await updateHealth(); message('已将该 API 账号应用为 Codex 直连地址，请重启 Codex。'); }
    catch (error) { message(error.message, true); }
}

const codeBuddyDialog = document.querySelector('#codebuddy-dialog');
if (codeBuddyDialog) {
    const form = codeBuddyDialog.querySelector('form');
    const name = form.querySelector('#codebuddy-name');
    const model = form.querySelector('#codebuddy-model');
    const cliPath = form.querySelector('#codebuddy-path');
    const file = form.querySelector('#codebuddy-import');
    const status = form.querySelector('#codebuddy-status');
    const buttons = [...form.querySelectorAll('button')];
    let saving = false;

    function open(item) {
        form.reset();
        name.value = item?.name || '';
        name.disabled = Boolean(item);
        file.disabled = Boolean(item);
        model.value = item?.model || 'hy4flash';
        cliPath.value = item?.cli_path || '';
        status.textContent = '';
        codeBuddyDialog.querySelector('h2').textContent = tr(item ? '编辑 CodeBuddy CLI' : '添加 CodeBuddy CLI');
        codeBuddyDialog.showModal();
    }

    async function submit(test) {
        if (saving || (!test && !form.reportValidity())) return;
        const account = name.value.trim().replace(/(?:\.codebuddy)?\.json$/, '').trim();
        if (!test && !account) {
            status.textContent = tr('CodeBuddy 配置无效。');
            return;
        }
        saving = true;
        buttons.forEach(button => { button.disabled = true; });
        status.textContent = tr('正在测试 CodeBuddy CLI…');
        try {
            const result = await call('codebuddy', { name: (account || 'codebuddy') + '.codebuddy.json',
                model: model.value, cli_path: cliPath.value, test, edit: name.disabled });
            if (test) status.textContent = tr('CodeBuddy CLI 连接成功。');
            else {
                codeBuddyDialog.close();
                await refresh();
                const syncText = codexSyncMessage(result?.codex_model);
                message(tr('CodeBuddy CLI 配置已保存。') + (syncText ? ' ' + syncText : ''), Boolean(result?.codex_model?.error));
            }
        } catch (error) {
            status.textContent = tr(error.message.replace(/ \([a-z0-9_]+\)$/i, ''));
        } finally {
            saving = false;
            buttons.forEach(button => { button.disabled = false; });
        }
    }

    document.querySelector('#add-codebuddy').addEventListener('click', () => open());
    codeBuddyDialog.addEventListener('codebuddy-edit', event => open(event.detail));
    codeBuddyDialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
    form.querySelector('#cancel-codebuddy').addEventListener('click', () => codeBuddyDialog.close());
    form.querySelector('#detect-codebuddy').addEventListener('click', async () => {
        if (saving) return;
        saving = true;
        buttons.forEach(button => { button.disabled = true; });
        status.textContent = tr('正在检测 CodeBuddy CLI…');
        try {
            const result = await call('codebuddy', { detect: true });
            cliPath.value = result.cli_path;
            status.textContent = tr('已找到 CodeBuddy CLI，可以测试连接。');
        } catch (error) {
            status.textContent = tr(error.message);
        } finally {
            saving = false;
            buttons.forEach(button => { button.disabled = false; });
        }
    });
    form.querySelector('#test-codebuddy').addEventListener('click', () => submit(true));
    form.addEventListener('submit', event => { event.preventDefault(); void submit(false); });
    file.addEventListener('change', async () => {
        const selected = file.files[0];
        if (!selected) return;
        try {
            if (selected.size > 16384) throw new Error();
            const config = JSON.parse(await selected.text());
            if (!config || Array.isArray(config) || typeof config !== 'object' ||
                Object.keys(config).some(key => !['provider', 'name', 'model', 'cli_path'].includes(key)) ||
                (config.provider !== undefined && config.provider !== 'codebuddy-cli') ||
                typeof config.name !== 'string' || !config.name.trim() || config.name.length > 100 ||
                (config.model !== undefined && typeof config.model !== 'string') ||
                (config.cli_path !== undefined && typeof config.cli_path !== 'string')) throw new Error();
            name.value = config.name;
            model.value = config.model || 'hy4flash';
            cliPath.value = config.cli_path || '';
            status.textContent = '';
        } catch { status.textContent = tr('请选择有效的 CodeBuddy 连接 JSON。'); }
    });
}

const workBuddyDialog = document.querySelector('#workbuddy-dialog');
let openWorkBuddy = () => {};
if (workBuddyDialog) {
    const form = workBuddyDialog.querySelector('form');
    const name = form.querySelector('#workbuddy-name');
    const model = form.querySelector('#workbuddy-model');
    const file = form.querySelector('#workbuddy-import');
    const status = form.querySelector('#workbuddy-status');
    const buttons = [...form.querySelectorAll('button')];
    let saving = false;
    let editing = null;
    let modelsLoaded = false;
    let importedAuth = null;

    async function loadModels(selected) {
        if (!modelsLoaded) {
            const result = await call('workbuddy', { models: true });
            model.replaceChildren();
            for (const item of result.models || []) {
                const option = element('option', '', item.name && item.name !== item.id ? `${item.name} · ${item.id}` : item.id);
                option.value = item.id;
                model.append(option);
            }
            modelsLoaded = true;
        }
        if (selected && ![...model.options].some(option => option.value === selected)) {
            const option = element('option', '', selected);
            option.value = selected;
            model.append(option);
        }
        model.value = selected || 'hy4flash-free';
    }

    openWorkBuddy = async item => {
        editing = item || null;
        importedAuth = null;
        form.reset();
        name.value = item ? item.name.replace(/\.workbuddy\.json$/, '') : '';
        name.disabled = Boolean(item);
        form.querySelector('h2').textContent = tr(item ? '编辑 WorkBuddy 账号' : '添加 WorkBuddy 账号');
        status.textContent = '';
        file.required = !item;
        workBuddyDialog.showModal();
        try { await loadModels(item?.model || 'hy4flash-free'); }
        catch (error) { status.textContent = tr(error.message.replace(/ \([a-z0-9_]+\)$/i, '')); }
    };

    document.querySelector('#add-workbuddy').addEventListener('click', () => void openWorkBuddy());
    workBuddyDialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
    form.querySelector('#cancel-workbuddy').addEventListener('click', () => workBuddyDialog.close());
    file.addEventListener('change', async () => {
        const selected = file.files[0];
        importedAuth = null;
        if (!selected) return;
        try {
            if (selected.size > 65536) throw new Error();
            const parsed = JSON.parse(await selected.text());
            const tokens = parsed && typeof parsed.tokens === 'object' && parsed.tokens ? parsed.tokens : {};
            const access = parsed?.accessToken ?? parsed?.access_token ?? tokens.access_token;
            const refresh = parsed?.refreshToken ?? parsed?.refresh_token ?? tokens.refresh_token;
            if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object' ||
                (parsed.provider !== undefined && parsed.provider !== 'workbuddy') ||
                typeof access !== 'string' || !access || typeof refresh !== 'string' || !refresh) throw new Error();
            importedAuth = parsed;
            if (typeof parsed.model === 'string' && parsed.model.trim()) {
                if (![...model.options].some(option => option.value === parsed.model.trim())) {
                    const option = element('option', '', parsed.model.trim());
                    option.value = parsed.model.trim();
                    model.append(option);
                }
                model.value = parsed.model.trim();
            }
            status.textContent = tr('已读取 WorkBuddy 授权文件，可以保存并验证。');
        } catch { status.textContent = tr('请选择有效的 WorkBuddy 授权 JSON。'); }
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (saving || !form.reportValidity()) return;
        if (!editing && !importedAuth) {
            status.textContent = tr('请选择有效的 WorkBuddy 授权 JSON。');
            return;
        }
        saving = true;
        buttons.forEach(button => { button.disabled = true; });
        status.textContent = tr('正在验证 WorkBuddy 授权并创建 API Key…');
        try {
            const input = { name: name.value.trim(), model: model.value, edit: Boolean(editing) };
            if (importedAuth) input.auth = importedAuth;
            const result = await call('workbuddy', input);
            workBuddyDialog.close();
            await refresh();
            const syncText = codexSyncMessage(result?.codex_model);
            message(tr('WorkBuddy 账号已保存。') + (syncText ? ' ' + syncText : ''), Boolean(result?.codex_model?.error));
        } catch (error) {
            status.textContent = tr(error.message.replace(/ \([a-z0-9_]+\)$/i, ''));
        } finally {
            saving = false;
            buttons.forEach(button => { button.disabled = false; });
        }
    });
}

document.querySelector('#add-deepseek').addEventListener('click', () => openDeepSeek());
document.querySelector('#cancel-deepseek').addEventListener('click', () => document.querySelector('#deepseek-dialog').close());
document.querySelector('#deepseek-dialog').addEventListener('cancel', event => { if (savingDeepSeek) event.preventDefault(); });
document.querySelector('#deepseek-dialog').addEventListener('close', () => { document.querySelector('#deepseek-key').value = ''; });
document.querySelector('#deepseek-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (savingDeepSeek) return;
    savingDeepSeek = true;
    document.querySelector('#save-deepseek').disabled = true;
    document.querySelector('#cancel-deepseek').disabled = true;
    const name = document.querySelector('#deepseek-name').value.trim();
    try {
        const result = await call('deepseek', { name: name.endsWith('.json') ? name : name + '.json',
            base_url: document.querySelector('#deepseek-url').value.trim(),
            fixed_model: document.querySelector('#deepseek-model').value.trim(),
            api_key: document.querySelector('#deepseek-key').value, edit: editingDeepSeek });
        document.querySelector('#deepseek-dialog').close();
        await refresh();
        const syncText = codexSyncMessage(result?.codex_model);
        message(tr('自定义 API 账号已保存，可作为代理出口或 Codex 直连地址。') + (syncText ? ' ' + syncText : ''),
            Boolean(result?.codex_model?.error));
    } catch (error) { document.querySelector('#deepseek-status').textContent = error.message; }
    finally {
        savingDeepSeek = false;
        document.querySelector('#save-deepseek').disabled = false;
        document.querySelector('#cancel-deepseek').disabled = false;
    }
});

function renderCodexMode() {
    const mode = codexMode === 'custom' ? 'key' : (codexMode || 'unconfigured');
    for (const button of document.querySelectorAll('#codex-modes button')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    document.querySelector('#mode-empty').hidden = mode !== 'unconfigured';
    document.querySelector('#mode-key').hidden = mode !== 'key';
    document.querySelector('#mode-auth-file').hidden = mode !== 'auth_file';
    document.querySelector('#unconfigure').disabled = busy || health?.codex_mode === 'unconfigured';
}

function selectWorkspace(tab) {
    for (const button of document.querySelectorAll('#workspace-tabs button')) {
        const active = button.id === 'tab-' + tab;
        button.setAttribute('aria-selected', String(active));
        button.tabIndex = active ? 0 : -1;
    }
    document.querySelector('#proxy-page').hidden = tab !== 'proxy';
    document.querySelector('#codex-page').hidden = tab !== 'codex';
    document.querySelector('#cursor-page').hidden = tab !== 'cursor';
    document.querySelector('#open-statistics').hidden = tab !== 'proxy';
}

// ===== Codex 模型管理 =====
// 模型条目是自由结构的 JSON：表单按字段类型递归渲染，所有修改先落在草稿对象上，
// 提交时整条发给后端校验，避免前端与后端校验规则不一致。
const CODEX_MODEL_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CODEX_MODEL_NULLABLE = {
    tool_mode: 'string', default_service_tier: 'string', auto_review_model_override: 'string',
    auto_compact_token_limit: 'number', availability_nux: 'object', upgrade: 'object',
};
const CODEX_MODEL_STRING_ARRAYS = new Set(['input_modalities', 'experimental_supported_tools', 'additional_speed_tiers']);
const CODEX_MODEL_OBJECT_ARRAYS = {
    supported_reasoning_levels: () => ({ effort: '', description: '' }),
    service_tiers: () => ({ id: '', name: '', description: '' }),
};
const CODEX_MODEL_SUGGESTIONS = {
    shell_type: ['default', 'local', 'shell_command', 'unified_exec', 'disabled'],
    visibility: ['list', 'hide'],
    apply_patch_tool_type: ['freeform'],
    web_search_tool_type: ['text', 'text_and_image'],
    default_reasoning_level: ['low', 'medium', 'high', 'xhigh', 'max'],
    default_reasoning_summary: ['none', 'auto', 'concise', 'detailed'],
    default_verbosity: ['low', 'medium', 'high'],
    reasoning_summary_format: ['experimental'],
    multi_agent_version: ['v1', 'v2'],
    multi_agent_reasoning_effort: ['low', 'medium', 'high', 'xhigh'],
    model_specialty: ['cyber'],
    tool_mode: ['code_mode_only'],
    default_service_tier: ['priority'],
    comp_hash: ['3000'],
    minimal_client_version: ['0.164.0'],
};
let codexModelState = null;
let codexModelsBusy = false;
let codexModelsRequest = 0;
let codexModelDraft = null;
let codexModelEditing = null;
let codexModelTemplateRequest = 0;
let codexModelDialogBusy = false;
let codexModelFieldsHost = null;
let codexModelDatalists = new Map();

function codexModelTypeDefault(type) {
    if (type === 'string') return '';
    if (type === 'number') return 0;
    if (type === 'boolean') return false;
    if (type === 'object') return {};
    if (type === 'array') return [];
    return null;
}
function isCodexModelObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function cloneCodexModelValue(value) {
    return JSON.parse(JSON.stringify(value));
}
function codexModelLastKey(path) {
    const segment = String(path).split('.').pop() || '';
    return segment.replace(/\[\d+\]$/, '');
}
function codexModelTypeLabel(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return `${tr('数组')} · ${value.length}`;
    if (typeof value === 'object') return `${tr('对象')} · ${Object.keys(value).length}`;
    return tr({ string: '字符串', number: '数字', boolean: '布尔值' }[typeof value] || '值');
}
function ensureCodexModelDatalist(key) {
    const id = 'codex-model-suggest-' + key;
    if (codexModelDatalists.has(key)) return id;
    const list = document.createElement('datalist');
    list.id = id;
    for (const value of CODEX_MODEL_SUGGESTIONS[key] || []) {
        const option = document.createElement('option');
        option.value = value;
        list.append(option);
    }
    codexModelFieldsHost?.append(list);
    codexModelDatalists.set(key, list);
    return id;
}
function buildCodexModelHead(key, value) {
    const head = element('div', 'model-field-head');
    head.append(element('span', 'model-field-name', key), element('span', 'model-type', codexModelTypeLabel(value)));
    return head;
}
function buildCodexModelString(value, path, assign) {
    // instructions 等长文本用多行输入，其余使用单行文本框；已知枚举值提供候选但允许自由填写。
    const long = /instructions|template|prompt/.test(path) || value.length > 160 || value.includes('\n');
    const control = document.createElement(long ? 'textarea' : 'input');
    if (long) {
        control.className = 'model-textarea';
        control.rows = Math.min(12, Math.max(4, Math.ceil(value.length / 120)));
        control.spellcheck = false;
    } else {
        control.type = 'text';
        control.autocomplete = 'off';
        control.spellcheck = false;
    }
    control.value = value;
    control.setAttribute('aria-label', path);
    if (path === 'slug') {
        control.maxLength = 200;
        control.required = true;
        control.placeholder = tr('例如：deepseek-flash');
        if (codexModelEditing) {
            control.readOnly = true;
            control.setAttribute('aria-readonly', 'true');
        }
    } else if (path === 'display_name') {
        control.maxLength = 200;
        control.required = true;
    }
    if (!long && !path.includes('.') && !path.includes('[') && Object.hasOwn(CODEX_MODEL_SUGGESTIONS, path))
        control.setAttribute('list', ensureCodexModelDatalist(path));
    control.addEventListener('input', () => assign(control.value));
    return control;
}
function buildCodexModelNumber(value, path, assign) {
    const control = document.createElement('input');
    control.type = 'number';
    control.step = 'any';
    control.required = true;
    control.value = String(value);
    control.setAttribute('aria-label', path);
    control.addEventListener('input', () => {
        const raw = control.value.trim();
        const valid = raw !== '' && Number.isFinite(Number(raw));
        control.classList.toggle('invalid', !valid);
        control.setCustomValidity(valid ? '' : tr('请输入有效数字。'));
        if (valid) assign(Number(raw));
    });
    return control;
}
function buildCodexModelBoolean(value, path, assign) {
    const control = document.createElement('input');
    control.type = 'checkbox';
    control.checked = value;
    control.setAttribute('aria-label', path);
    control.addEventListener('change', () => assign(control.checked));
    return control;
}
function buildCodexModelNullControl(path, assign) {
    const select = document.createElement('select');
    select.className = 'model-null-type';
    select.setAttribute('aria-label', tr('字段类型：') + path);
    for (const [type, label] of [['null', 'null'], ['string', '字符串'], ['number', '数字'], ['boolean', '布尔值'], ['object', '对象'], ['array', '数组']]) {
        const option = document.createElement('option');
        option.value = type;
        option.textContent = tr(label);
        select.append(option);
    }
    select.value = 'null';
    select.addEventListener('change', () => {
        if (select.value === 'null') return;
        assign(codexModelTypeDefault(select.value), true);
    });
    return select;
}
function buildCodexModelArrayItem(value, path, assign, depth) {
    if (isCodexModelObject(value)) return buildCodexModelObjectBody(value, path, depth);
    if (Array.isArray(value)) return buildCodexModelArrayList(value, path, codexModelLastKey(path), assign, depth);
    return buildCodexModelValueControl(value, path, assign, depth);
}
function buildCodexModelArrayList(value, path, key, assign, depth) {
    const wrapper = element('div', 'model-array');
    value.forEach((item, index) => {
        const row = element('div', 'model-array-item');
        const head = element('div', 'model-array-item-head');
        head.append(element('span', '', `#${index + 1}`));
        const remove = element('button', 'text-button model-array-remove', '移除');
        remove.type = 'button';
        remove.setAttribute('aria-label', `${tr('移除')} ${path}[${index}]`);
        remove.addEventListener('click', () => assign(value.filter((_, itemIndex) => itemIndex !== index), true));
        head.append(remove);
        row.append(head, buildCodexModelArrayItem(item, `${path}[${index}]`, (next, structural) => {
            value[index] = next;
            commitCodexModelDialog(structural);
        }, depth + 1));
        wrapper.append(row);
    });
    if (!value.length) wrapper.append(element('p', 'muted', '空数组'));
    const add = element('button', 'text-button model-array-add', '添加一项');
    add.type = 'button';
    add.addEventListener('click', () => {
        const template = CODEX_MODEL_OBJECT_ARRAYS[key];
        const last = value[value.length - 1];
        const next = value.slice();
        next.push(template ? template() : isCodexModelObject(last) ? cloneCodexModelValue(last) : '');
        assign(next, true);
    });
    wrapper.append(add);
    return wrapper;
}
function buildCodexModelArray(value, path, assign, depth) {
    const key = codexModelLastKey(path);
    const allStrings = value.every(item => typeof item === 'string');
    const useObjectBlocks = Object.hasOwn(CODEX_MODEL_OBJECT_ARRAYS, key);
    // 字符串数组用“每行一项”的文本域，增删对象项使用块级列表。
    if (CODEX_MODEL_STRING_ARRAYS.has(key) || (allStrings && value.length > 0) || (!value.length && !useObjectBlocks)) {
        const area = document.createElement('textarea');
        area.className = 'model-textarea model-string-array';
        area.rows = Math.min(6, Math.max(2, value.length + 1));
        area.spellcheck = false;
        area.value = value.join('\n');
        area.placeholder = tr('每行一项');
        area.setAttribute('aria-label', path);
        area.addEventListener('input', () => assign(area.value.split(/\r?\n/).map(item => item.trim()).filter(Boolean)));
        return area;
    }
    return buildCodexModelArrayList(value, path, key, assign, depth);
}
function buildCodexModelValueControl(value, path, assign, depth) {
    if (value === null) return buildCodexModelNullControl(path, assign);
    if (typeof value === 'boolean') return buildCodexModelBoolean(value, path, assign);
    if (typeof value === 'number') return buildCodexModelNumber(value, path, assign);
    if (typeof value === 'string') return buildCodexModelString(value, path, assign);
    if (Array.isArray(value)) return buildCodexModelArray(value, path, assign, depth);
    if (isCodexModelObject(value)) return buildCodexModelObjectBody(value, path, depth + 1);
    return element('span', 'muted', String(value));
}
function buildCodexModelObjectBody(object, basePath, depth) {
    const body = element('div', basePath ? 'model-group-body' : 'model-fields-body');
    const keys = Object.keys(object);
    if (!keys.length) body.append(element('p', 'muted', '空对象'));
    for (const key of keys) {
        if (CODEX_MODEL_FORBIDDEN_KEYS.has(key)) continue;
        const path = basePath ? `${basePath}.${key}` : key;
        body.append(buildCodexModelField(key, object[key], path, (next, structural) => {
            object[key] = next;
            commitCodexModelDialog(structural);
        }, depth));
    }
    return body;
}
function buildCodexModelNullableToggle(path, value, assign) {
    const toggle = document.createElement('label');
    toggle.className = 'model-null';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = value === null;
    checkbox.setAttribute('aria-label', `${path} null`);
    // 嵌套在摘要里的复选框不应触发展开/折叠。
    checkbox.addEventListener('click', event => event.stopPropagation?.());
    checkbox.addEventListener('change', () => assign(checkbox.checked ? null : codexModelTypeDefault(CODEX_MODEL_NULLABLE[path]), true));
    toggle.append(checkbox, element('span', '', 'null'));
    return toggle;
}
function buildCodexModelGroup(key, value, path, assign, depth) {
    const details = document.createElement('details');
    details.className = 'model-group';
    const size = JSON.stringify(value).length;
    // 常用的小对象默认展开，model_messages 等大块默认折叠。
    details.open = key === 'truncation_policy' || (key !== 'model_messages' && depth <= 2 && size < 600);
    const summary = element('summary');
    summary.append(element('span', 'model-field-name', key), element('span', 'model-type', codexModelTypeLabel(value)));
    if (isCodexModelNullableField(path)) summary.append(buildCodexModelNullableToggle(path, value, assign));
    details.append(summary, buildCodexModelObjectBody(value, path, depth + 1));
    return details;
}
function isCodexModelNullableField(path) {
    return !path.includes('.') && !path.includes('[') && Object.hasOwn(CODEX_MODEL_NULLABLE, path);
}
function buildCodexModelField(key, value, path, assign, depth) {
    if (isCodexModelObject(value)) return buildCodexModelGroup(key, value, path, assign, depth);
    const field = element('div', 'model-field');
    field.dataset.path = path;
    const head = buildCodexModelHead(key, value);
    const body = element('div', 'model-field-body');
    if (isCodexModelNullableField(path)) {
        head.append(buildCodexModelNullableToggle(path, value, assign));
        if (value === null) body.append(element('span', 'model-null-value', 'null'));
        else body.append(buildCodexModelValueControl(value, path, assign, depth));
    } else {
        body.append(buildCodexModelValueControl(value, path, assign, depth));
    }
    field.append(head, body);
    return field;
}
function updateCodexModelJsonPreview() {
    const preview = document.querySelector('#codex-model-json-preview');
    if (!preview) return;
    try { preview.textContent = codexModelDraft ? JSON.stringify(codexModelDraft, null, 2) : ''; }
    catch { preview.textContent = ''; }
}
function renderCodexModelFields() {
    const host = document.querySelector('#codex-model-fields');
    if (!host) return;
    host.replaceChildren();
    if (!codexModelDraft) return;
    codexModelFieldsHost = host;
    codexModelDatalists = new Map();
    host.append(buildCodexModelObjectBody(codexModelDraft, '', 0));
    updateCodexModelJsonPreview();
}
function commitCodexModelDialog(structural) {
    if (structural) renderCodexModelFields();
    else updateCodexModelJsonPreview();
}
function codexModelTemplateGroups(state) {
    const groups = [];
    if (state?.builtin?.available && state.builtin.models?.length) {
        groups.push({ label: 'Codex 内置模型（自动获取）', options: state.builtin.models.map(model => ({ source: 'builtin', slug: model.slug,
            label: `${model.display_name || model.slug} (${model.slug})` })) });
    }
    if (state?.catalog?.valid && state.catalog.models?.length) {
        groups.push({ label: '当前模型目录', options: state.catalog.models.map(model => ({ source: 'catalog', slug: model.slug,
            label: `${model.display_name || model.slug} (${model.slug})` })) });
    }
    if (state?.workbuddy?.models?.length) {
        groups.push({ label: 'WorkBuddy 模型', options: state.workbuddy.models.map(model => ({ source: 'workbuddy', slug: model.slug,
            label: `${model.display_name || model.slug} (${model.slug})` })) });
    }
    return groups;
}
function fillCodexModelTemplateSelect(groups) {
    const select = document.querySelector('#codex-model-template');
    select.replaceChildren();
    for (const group of groups) {
        const optgroup = document.createElement('optgroup');
        optgroup.label = tr(group.label);
        for (const option of group.options) {
            const node = document.createElement('option');
            node.value = `${option.source}:${option.slug}`;
            node.textContent = option.label;
            optgroup.append(node);
        }
        select.append(optgroup);
    }
}
async function loadCodexModelTemplate(encoded) {
    const separator = String(encoded).indexOf(':');
    const source = encoded.slice(0, separator), slug = encoded.slice(separator + 1);
    const request = ++codexModelTemplateRequest;
    const status = document.querySelector('#codex-model-dialog-status');
    status.textContent = tr('读取模型模板…');
    try {
        const result = await call('codexModels', { action: 'entry', source, slug });
        if (request !== codexModelTemplateRequest) return;
        codexModelDraft = cloneCodexModelValue(result.entry);
        // 新增时必须填写新的 slug，避免直接复用模板 slug 触发重复错误。
        if (!codexModelEditing) codexModelDraft.slug = '';
        status.textContent = '';
        renderCodexModelFields();
        document.querySelector('#codex-model-fields [data-path="slug"] input')?.focus();
    } catch (error) {
        if (request !== codexModelTemplateRequest) return;
        codexModelDraft = null;
        document.querySelector('#codex-model-fields').replaceChildren();
        updateCodexModelJsonPreview();
        status.textContent = tr(error.message);
    }
}
async function openAddCodexModel() {
    if (codexModelsBusy) return;
    if (!codexModelState?.configExists) { message('未找到 Codex config.toml，请先应用 Codex 连接模式。', true); return; }
    if (codexModelState.mode !== 'custom') { message('请先切换为自定义模型目录，再新增或编辑模型。', true); return; }
    const groups = codexModelTemplateGroups(codexModelState);
    if (!groups.length) { message('没有可用的模型模板：需要可用的 Codex CLI 或有效的模型目录。', true); return; }
    codexModelEditing = null;
    codexModelDraft = null;
    codexModelTemplateRequest += 1;
    fillCodexModelTemplateSelect(groups);
    document.querySelector('#codex-model-dialog-title').textContent = tr('新增模型');
    document.querySelector('#codex-model-template-row').hidden = false;
    document.querySelector('#codex-model-template-note').hidden = false;
    document.querySelector('#codex-model-dialog-status').textContent = '';
    document.querySelector('#codex-model-fields').replaceChildren();
    document.querySelector('#codex-model-json-preview').textContent = '';
    document.querySelector('#codex-model-dialog').showModal();
    await loadCodexModelTemplate(document.querySelector('#codex-model-template').value);
}
async function openEditCodexModel(slug) {
    if (codexModelsBusy || !codexModelState?.configExists) return;
    codexModelEditing = slug;
    codexModelDraft = null;
    codexModelTemplateRequest += 1;
    const status = document.querySelector('#codex-model-dialog-status');
    document.querySelector('#codex-model-dialog-title').textContent = tr('编辑模型');
    document.querySelector('#codex-model-template-row').hidden = true;
    document.querySelector('#codex-model-template-note').hidden = true;
    document.querySelector('#codex-model-fields').replaceChildren();
    document.querySelector('#codex-model-json-preview').textContent = '';
    status.textContent = tr('读取模型条目…');
    document.querySelector('#codex-model-dialog').showModal();
    try {
        const result = await call('codexModels', { action: 'entry', source: 'catalog', slug });
        if (codexModelEditing !== slug) return;
        codexModelDraft = cloneCodexModelValue(result.entry);
        status.textContent = '';
        renderCodexModelFields();
    } catch (error) {
        if (codexModelEditing !== slug) return;
        status.textContent = tr(error.message);
    }
}
async function submitCodexModelDialog(event) {
    event?.preventDefault?.();
    if (codexModelDialogBusy || !codexModelDraft) return;
    const form = document.querySelector('#codex-model-form');
    if (form && typeof form.reportValidity === 'function' && !form.reportValidity()) return;
    const status = document.querySelector('#codex-model-dialog-status');
    const save = document.querySelector('#codex-model-save');
    const cancel = document.querySelector('#codex-model-cancel');
    const editing = codexModelEditing;
    const slug = codexModelDraft.slug;
    const input = editing
        ? { action: 'update-model', slug: editing, entry: codexModelDraft }
        : { action: 'create-model', entry: codexModelDraft };
    codexModelDialogBusy = true;
    if (save) save.disabled = true;
    if (cancel) cancel.disabled = true;
    status.textContent = tr('保存中…');
    try {
        codexModelState = await call('codexModels', input);
        document.querySelector('#codex-model-dialog').close();
        renderCodexModels();
        message(editing ? `已保存模型 ${editing}。` : `已新增模型 ${slug}。`);
    } catch (error) {
        status.textContent = tr(error.message);
    } finally {
        codexModelDialogBusy = false;
        if (save) save.disabled = false;
        if (cancel) cancel.disabled = false;
    }
}
function codexBuiltinErrorText(builtin) {
    if (builtin?.error === 'codex_cli_unavailable') return tr('未找到 Codex CLI，无法自动读取内置模型清单；可手动输入模型名称。');
    if (builtin?.error === 'codex_models_empty') return tr('Codex CLI 返回的内置模型清单为空；可手动输入模型名称。');
    return tr('读取 Codex 内置模型清单失败：') + tr(builtin?.error || '未知错误');
}
function renderCodexModelCard(model, mode, state) {
    const card = element('section', `codex-model-card${model.slug === state.model ? ' active' : ''}`);
    card.dataset.slug = model.slug;
    const info = element('div', 'codex-model-info');
    const title = element('div', 'codex-model-title');
    title.append(element('strong', '', model.display_name || model.slug), element('code', 'codex-model-slug', model.slug));
    if (model.slug === state.model) title.append(element('span', 'badge', '当前模型'));
    const meta = [];
    if (model.context_window != null) {
        const context = Number(model.context_window);
        meta.push(`${tr('上下文')} ${Number.isFinite(context) ? context.toLocaleString('en-US') : model.context_window}`);
    }
    if (model.tool_mode) meta.push(`tool_mode ${model.tool_mode}`);
    if (model.default_reasoning_level) meta.push(`${tr('默认推理')} ${model.default_reasoning_level}`);
    if (model.priority != null) meta.push(`${tr('优先级')} ${model.priority}`);
    if (model.supported_in_api === true) meta.push(tr('支持 API'));
    if (model.visibility === 'hide') meta.push(tr('隐藏'));
    info.append(title);
    if (meta.length) info.append(element('p', 'muted codex-model-meta', meta.join(' · ')));
    if (model.description) info.append(element('p', 'muted codex-model-description', model.description));
    const actions = element('div', 'actions codex-model-actions');
    const disabled = codexModelsBusy || !state.configExists;
    if (mode === 'custom' && state.catalog.valid) {
        const edit = element('button', '', '编辑');
        edit.type = 'button';
        edit.disabled = disabled;
        edit.addEventListener('click', () => { void openEditCodexModel(model.slug); });
        const remove = element('button', 'danger-button', '删除');
        remove.type = 'button';
        remove.disabled = disabled || model.slug === state.model;
        remove.title = model.slug === state.model ? tr('当前使用的模型不能删除，请先切换其他模型。') : '';
        remove.addEventListener('click', () => { void deleteCodexModel(model.slug); });
        actions.append(edit, remove);
    }
    const use = element('button', model.slug === state.model ? '' : 'primary', model.slug === state.model ? '当前模型' : '设为当前模型');
    use.type = 'button';
    use.disabled = disabled || model.slug === state.model;
    use.addEventListener('click', () => { void switchCodexModel(model.slug); });
    actions.append(use);
    card.append(info, actions);
    return card;
}
function renderProviderModelCard(model, state) {
    const card = element('section', 'codex-model-card codex-model-offer');
    card.dataset.slug = model.slug;
    const info = element('div', 'codex-model-info');
    const title = element('div', 'codex-model-title');
    title.append(element('strong', '', model.display_name || model.slug), element('code', 'codex-model-slug', model.slug));
    if (state.account?.model === model.slug) title.append(element('span', 'badge', tr('代理实际模型')));
    else if (model.slug === state.model) title.append(element('span', 'badge', tr('当前模型')));
    if (model.source) title.append(element('span', 'codex-model-source',
        model.source === 'workbuddy' ? 'WorkBuddy' : model.source === 'deepseek' ? 'DeepSeek'
            : model.source === 'codebuddy-cli' ? 'CodeBuddy CLI' : model.source));
    info.append(title);
    const meta = [];
    if (model.context_window != null) meta.push(`${tr('上下文')} ${Number(model.context_window).toLocaleString('en-US')}`);
    if (model.default_reasoning_level) meta.push(`${tr('默认推理')} ${model.default_reasoning_level}`);
    if (meta.length) info.append(element('p', 'muted codex-model-meta', meta.join(' · ')));
    if (model.description) info.append(element('p', 'muted codex-model-description', model.description));
    const actions = element('div', 'actions codex-model-actions');
    const current = model.slug === state.model && !state.modelIssue;
    const use = element('button', current ? '' : 'primary', current ? tr('当前模型') : tr('设为当前模型'));
    use.type = 'button';
    use.disabled = codexModelsBusy || !state.configExists || current;
    use.addEventListener('click', () => { void ensureCodexModel(model.slug); });
    actions.append(use);
    card.append(info, actions);
    return card;
}
function renderCodexModels() {
    const status = document.querySelector('#codex-models-status');
    const hint = document.querySelector('#codex-models-hint');
    const list = document.querySelector('#codex-model-list');
    const manual = document.querySelector('#codex-model-manual');
    const add = document.querySelector('#add-codex-model');
    const importButton = document.querySelector('#import-workbuddy-models');
    if (!status || !list) return;
    const state = codexModelState;
    const modeButtons = [...document.querySelectorAll('#codex-model-mode button')];
    if (!state) {
        status.textContent = tr('读取模型配置…');
        if (add) add.disabled = true;
        if (importButton) importButton.disabled = true;
        for (const button of modeButtons) button.disabled = true;
        return;
    }
    const mode = state.mode === 'custom' ? 'custom' : 'auto';
    for (const button of modeButtons) {
        button.setAttribute('aria-pressed', String(button.dataset.modelMode === mode));
        button.disabled = !state.configExists || codexModelsBusy;
    }
    const catalogEditable = state.configExists && mode === 'custom' && (state.catalog.valid || state.catalog.error === 'catalog_missing');
    if (add) add.disabled = !catalogEditable || codexModelsBusy;
    if (importButton) importButton.disabled = !state.configExists || codexModelsBusy ||
        !(state.catalog.valid || state.catalog.error === 'catalog_missing');
    const summary = [tr('当前模型：') + (state.model || tr('未设置'))];
    if (state.account?.model) summary.push(`${tr('代理实际模型：')}${state.account.model}`);
    if (mode === 'custom') {
        summary.push(tr('自定义模型目录'));
        if (state.catalog.path || state.catalogSpec) summary.push(state.catalog.path || state.catalogSpec);
        if (state.catalog.valid) summary.push(`${state.catalog.count} ${tr('个模型')}`);
    } else {
        summary.push(tr('自动模式（Codex 内置清单）'));
        if (state.builtin?.available) summary.push(`${state.builtin.count} ${tr('个模型')}`);
    }
    status.textContent = summary.filter(Boolean).join(' · ');
    const hints = [];
    if (!state.configExists) hints.push(tr('未找到 Codex config.toml，请先在「Codex 连接配置」应用 Key 或授权文件模式。'));
    if (state.configExists && mode === 'auto') {
        hints.push(tr('自动模式让 Codex 使用自身内置模型清单，不写入 model_catalog_json；DeepSeek 等需要声明 tool_mode 的账号请切换为自定义模型目录。'));
        if (!state.builtin?.available) hints.push(codexBuiltinErrorText(state.builtin));
    }
    if (state.configExists && mode === 'custom') {
        if (state.catalog.error === 'catalog_missing') hints.push(tr('自定义模型目录文件不存在，新增模型时会创建：') + (state.catalog.path || state.catalogSpec || ''));
        else if (state.catalog.error === 'invalid_json') hints.push(tr('模型目录 JSON 语法无效，无法读取或修改，请手动修复：') + (state.catalog.path || ''));
        else if (state.catalog.error === 'invalid_catalog') hints.push(tr('模型目录结构无效（需要包含 models 数组），请手动修复：') + (state.catalog.path || ''));
        else if (state.catalog.valid && !state.catalog.count) hints.push(tr('模型目录为空：Codex 至少需要 1 个模型，请新增模型或切换为自动模式。'));
    }
    if (hint) {
        hint.hidden = !hints.length;
        hint.textContent = hints.join(' ');
    }
    const issuePanel = document.querySelector('#codex-model-issue');
    const issueText = document.querySelector('#codex-model-issue-text');
    const issueEnsure = document.querySelector('#codex-model-issue-ensure');
    const issueFallback = document.querySelector('#codex-model-issue-fallback');
    const issue = state.modelIssue;
    if (issuePanel) {
        issuePanel.hidden = !issue;
        if (issue) {
            if (issueText) issueText.textContent = tr(issue.code === 'model_not_in_builtin'
                ? `当前模型 ${issue.model} 不在 Codex 内置模型清单中，无法在当前模式下使用。`
                : `当前模型 ${issue.model} 不在自定义模型目录中，Codex 可能无法使用该模型。`);
            if (issueEnsure) {
                issueEnsure.hidden = !issue.canEnsure;
                issueEnsure.disabled = codexModelsBusy || !issue.canEnsure;
            }
            if (issueFallback) {
                issueFallback.hidden = !issue.canSwitch;
                issueFallback.disabled = codexModelsBusy || !issue.canSwitch;
                issueFallback.title = issue.fallbackModel ? `${tr('切换到可用模型')} (${issue.fallbackModel})` : '';
            }
        }
    }
    const manualVisible = Boolean(state.configExists && mode === 'auto' && !state.builtin?.available);
    if (manual) manual.hidden = !manualVisible;
    const manualInput = document.querySelector('#codex-model-manual-input');
    const manualApply = document.querySelector('#codex-model-manual-apply');
    if (manualInput) manualInput.disabled = !manualVisible || codexModelsBusy;
    if (manualApply) manualApply.disabled = !manualVisible || codexModelsBusy;
    list.replaceChildren();
    const models = mode === 'custom'
        ? (state.catalog.valid ? state.catalog.models : [])
        : (state.builtin?.available ? state.builtin.models : []);
    if (mode === 'auto' && !state.builtin?.available) {
        list.append(element('p', 'muted', state.configExists ? '无法自动获取 Codex 内置模型清单；可在下方手动输入模型名称。' : '读取 Codex 模型配置…'));
    } else if (!models.length) {
        list.append(element('p', 'muted', mode === 'custom'
            ? (state.catalog.valid ? '模型目录为空，请点击「新增模型」。' : '暂无可显示的模型。')
            : '没有可用的内置模型。'));
    } else {
        for (const model of models) list.append(renderCodexModelCard(model, mode, state));
    }
    const activeSlugs = new Set(models.map(model => model.slug));
    const providerModels = (state.providerModels || []).filter(model => !activeSlugs.has(model.slug));
    if (providerModels.length) {
        list.append(element('h3', 'codex-model-section-title', tr('可提供的模型')));
        for (const model of providerModels) list.append(renderProviderModelCard(model, state));
    }
}
async function loadCodexModels() {
    const request = ++codexModelsRequest;
    try {
        const state = await call('codexModels');
        if (request !== codexModelsRequest) return;
        codexModelState = state;
        renderCodexModels();
    } catch (error) {
        if (request !== codexModelsRequest) return;
        codexModelState = null;
        renderCodexModels();
        const status = document.querySelector('#codex-models-status');
        if (status) status.textContent = tr(`读取模型配置失败：${error.message}`);
        document.querySelector('#codex-model-list')?.replaceChildren();
    }
}
function codexSyncMessage(sync) {
    if (sync?.synced && sync.changed && sync.model) return tr(`已同步 Codex 当前模型为 ${sync.model}。`);
    if (sync && sync.synced === false && sync.error) return tr('Codex 模型未同步：') + tr(sync.error);
    return '';
}
async function ensureCodexModel(model) {
    if (codexModelsBusy || !codexModelState?.configExists || !model) return;
    if (model === codexModelState.model && !codexModelState.modelIssue) return;
    codexModelsBusy = true;
    renderCodexModels();
    try {
        const next = await call('codexModels', { action: 'ensure-model', model });
        codexModelState = next;
        if (next?.model_result?.added)
            message(`已补齐模型 ${model} 到自定义模型目录并设为当前，请重启 Codex 或新建会话生效。`);
        else message(`已切换 Codex 模型为 ${model}，请重启 Codex 或新建会话生效。`);
    } catch (error) {
        message(error.message, true);
    } finally {
        codexModelsBusy = false;
        renderCodexModels();
    }
}
async function switchCodexModel(model) { await ensureCodexModel(model); }
async function importWorkBuddyModels() {
    if (codexModelsBusy || !codexModelState?.configExists) return;
    if (!confirm(tr('将全部 WorkBuddy 模型导入当前自定义模型目录（已存在的会跳过）。继续？'))) return;
    codexModelsBusy = true;
    renderCodexModels();
    try {
        const next = await call('codexModels', { action: 'import-workbuddy' });
        codexModelState = next;
        const added = next?.model_result?.added || 0;
        if (added) message(next.mode === 'auto'
            ? `已导入 ${added} 个 WorkBuddy 模型到模型目录；当前为自动模式，请切换为自定义模型目录后使用。`
            : `已导入 ${added} 个 WorkBuddy 模型到自定义模型目录，请重启 Codex 或新建会话生效。`);
        else message('WorkBuddy 模型已全部存在，无需重复导入。');
    } catch (error) {
        message(error.message, true);
    } finally {
        codexModelsBusy = false;
        renderCodexModels();
    }
}
async function changeCodexModelMode(mode) {
    if (codexModelsBusy || !codexModelState?.configExists) return;
    if (!['auto', 'custom'].includes(mode) || mode === codexModelState.mode) return;
    const spec = codexModelState.catalog.path || codexModelState.catalogSpec || '';
    const text = mode === 'auto'
        ? '切换为自动模式会从 config.toml 移除 model_catalog_json，Codex 将使用内置模型清单；自定义模型目录文件会保留但不再生效。继续？'
        : `切换为自定义模型目录会把 model_catalog_json 写回 config.toml，并让 Codex 读取：${spec}。继续？`;
    if (!confirm(tr(text))) return;
    codexModelsBusy = true;
    renderCodexModels();
    try {
        codexModelState = await call('codexModels', { action: 'set-mode', mode });
        message(mode === 'auto' ? '已将模型列表切换为自动模式，请重启 Codex 或新建会话生效。'
            : '已将模型列表切换为自定义模型目录，请重启 Codex 或新建会话生效。');
    } catch (error) {
        message(error.message, true);
    } finally {
        codexModelsBusy = false;
        renderCodexModels();
    }
}
async function deleteCodexModel(slug) {
    if (codexModelsBusy || !codexModelState?.configExists) return;
    if (slug === codexModelState.model) {
        message('该模型是 Codex 当前使用的模型，请先切换其他模型再删除。', true);
        return;
    }
    const lines = [tr(`删除模型 ${slug}？`)];
    if (!confirm(lines.join('\n'))) return;
    codexModelsBusy = true;
    renderCodexModels();
    try {
        codexModelState = await call('codexModels', { action: 'delete-model', slug });
        message(`已删除模型 ${slug}。`);
    } catch (error) {
        message(error.message, true);
    } finally {
        codexModelsBusy = false;
        renderCodexModels();
    }
}
async function applyManualCodexModel() {
    if (codexModelsBusy || !codexModelState?.configExists) return;
    const input = document.querySelector('#codex-model-manual-input');
    const model = String(input?.value || '').trim();
    if (!model) { message('请输入模型名称。', true); return; }
    codexModelsBusy = true;
    renderCodexModels();
    try {
        codexModelState = await call('codexModels', { action: 'switch-model', model });
        if (input) input.value = '';
        message(`已切换 Codex 模型为 ${model}，请重启 Codex 或新建会话生效。`);
    } catch (error) {
        message(error.message, true);
    } finally {
        codexModelsBusy = false;
        renderCodexModels();
    }
}
function bindCodexModels() {
    document.querySelector('#codex-model-mode').addEventListener('click', event => {
        const button = event.target.closest('button[data-model-mode]');
        if (button) void changeCodexModelMode(button.dataset.modelMode);
    });
    document.querySelector('#add-codex-model').addEventListener('click', () => { void openAddCodexModel(); });
    document.querySelector('#import-workbuddy-models')?.addEventListener('click', () => { void importWorkBuddyModels(); });
    document.querySelector('#codex-model-issue-ensure')?.addEventListener('click', () => {
        const issue = codexModelState?.modelIssue;
        if (issue?.canEnsure) void ensureCodexModel(issue.model);
    });
    document.querySelector('#codex-model-issue-fallback')?.addEventListener('click', () => {
        const issue = codexModelState?.modelIssue;
        if (issue?.canSwitch && issue.fallbackModel) void ensureCodexModel(issue.fallbackModel);
    });
    document.querySelector('#codex-model-manual-apply').addEventListener('click', () => { void applyManualCodexModel(); });
    document.querySelector('#codex-model-manual-input').addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); void applyManualCodexModel(); }
    });
    document.querySelector('#codex-model-template').addEventListener('change', event => {
        if (!codexModelEditing) void loadCodexModelTemplate(event.target.value);
    });
    const dialog = document.querySelector('#codex-model-dialog');
    dialog.addEventListener('cancel', event => { if (codexModelDialogBusy) event.preventDefault(); });
    dialog.addEventListener('close', () => {
        codexModelDraft = null;
        codexModelEditing = null;
        codexModelTemplateRequest += 1;
        document.querySelector('#codex-model-fields').replaceChildren();
        document.querySelector('#codex-model-dialog-status').textContent = '';
    });
    document.querySelector('#codex-model-cancel').addEventListener('click', () => dialog.close());
    document.querySelector('#codex-model-form').addEventListener('submit', event => { void submitCodexModelDialog(event); });
}
bindCodexModels();
// ===== Codex 模型管理结束 =====

const number = value => Number(value || 0).toLocaleString(typeof window !== 'undefined' && window.i18n?.language === 'zh' ? 'zh-CN' : 'en-US');
function tokenNumber(value) {
    const count = Number(value || 0);
    if (!Number.isFinite(count) || count < 0) return '0';
    const units = [{ divisor: 1e9, suffix: 'B' }, { divisor: 1e6, suffix: 'M' }, { divisor: 1e3, suffix: 'K' }];
    const unit = units.find(item => count >= item.divisor ||
        (count >= item.divisor / 1000 && Number((count / item.divisor * 1000).toFixed(2)) >= 1000));
    return unit ? Number((count / unit.divisor).toFixed(2)).toLocaleString('en-US') + unit.suffix : number(count);
}
function statisticsColumn(label, count, max, caption) {
    const description = `${label} · ${tokenNumber(count)} Token（${number(count)}）`;
    const column = element('div', 'hour-column');
    column.tabIndex = 0;
    column.setAttribute('aria-label', description);
    const meter = element('meter', 'hour-meter');
    meter.min = 0; meter.max = max; meter.value = count;
    meter.setAttribute('aria-label', description);
    const tooltip = element('span', 'hour-tooltip', `${label}\n${tokenNumber(count)} Token\n${tr('精确用量')} ${number(count)}`);
    tooltip.setAttribute('aria-hidden', 'true');
    column.append(meter, element('span', 'hour-label', caption), tooltip);
    return column;
}
function renderStatistics() {
    if (!statisticsData) return;
    const data = statisticsData;
    const period = data.period;
    for (const button of document.querySelectorAll('#statistics-period button')) button.setAttribute('aria-pressed', String(button.dataset.period === statisticsPeriod));
    if (!data || !Array.isArray(data.accounts) || !data.totals) {
        document.querySelector('#statistics-status').textContent = tr('统计数据格式不完整，请刷新代理后重试。');
        return;
    }
    const files = statisticsData.files || [];
    const historical = new Map(data.accounts.map(item => [item.id, item]));
    const available = new Map(files.map(file => ['file:' + file.name, file]));
    for (const account of historical.values()) {
        if (!files.some(file => file.id === account.id)) available.set('history:' + account.id, { ...account, name: account.name + '（历史）' });
    }
    const select = document.querySelector('#statistics-account');
    const previous = select.value;
    select.replaceChildren();
    const all = element('option', '', '全部账号'); all.value = 'all'; select.append(all);
    for (const [value, account] of available) { const option = element('option', '', account.name); option.value = value; select.append(option); }
    select.value = available.has(previous) ? previous : 'all';
    const selected = document.querySelector('#statistics-account').value;
    const current = new Map(data.accounts.map(account => [account.id, account]));
    for (const file of files) {
        if (!current.has(file.id)) current.set(file.id, { ...file, buckets: data.buckets.map(() => 0) });
    }
    const filter = available.get(selected);
    const rows = selected === 'all' ? [...current.values()] : [{ ...(current.get(filter.id) || filter), name: filter.name }];
    const totals = selected === 'all' ? data.totals : rows[0];
    document.querySelector('#statistics-title').textContent = `${tr(statisticsPeriodConfig[period])} · ${tr('Token 用量')}`;
    document.querySelector('#statistics-day').textContent = `${statisticsTime(data.start)} – ${statisticsTime(data.end)} · ${tr('北京时间 · 数据保存在本机')}`;
    const summary = document.querySelector('#statistics-summary');
    summary.replaceChildren(metric('总 Token', tokenNumber(totals?.total_tokens), '已收到上游用量', 'good'),
        metric('输入 Token', tokenNumber(totals?.input_tokens), `其中缓存 ${tokenNumber(totals?.cached_tokens)}`),
        metric('输出 Token', tokenNumber(totals?.output_tokens), `其中推理 ${tokenNumber(totals?.reasoning_tokens)}`),
        metric('请求次数', number(totals?.requests), `已知用量 ${number(totals?.measured_requests)} 次`));
    [totals?.total_tokens, totals?.input_tokens, totals?.output_tokens].forEach((count, index) => {
        summary.children[index].title = `${number(count)} Token`;
    });
    document.querySelector('#statistics-coverage').textContent = totals?.unknown_requests
        ? tr(`${number(totals.unknown_requests)} 次请求未收到完整用量（中断、失败或上游未提供），总 Token 可能低于实际消耗。`)
        : tr('无未知用量请求。未经过本地代理的调用不在统计范围内。');
    if (data.incomplete_history) document.querySelector('#statistics-coverage').textContent += ' ' + tr('部分旧记录只有整日汇总，无法计入局部时间范围；此范围的历史统计可能不完整。');
    hideStatisticsTooltip();
    const chart = document.querySelector('#statistics-hours');
    const heatmap = document.querySelector('#statistics-heatmap');
    chart.replaceChildren(); heatmap.replaceChildren();
    const values = totals?.buckets || data.buckets.map(() => 0);
    const annual = period === 'year' || (data.granularity === 'day' && values.length > 90);
    chart.hidden = annual; heatmap.hidden = !annual;
    document.querySelector('#statistics-chart-title').textContent = tr({ minute: '每分钟 Token', hour: '每小时 Token', day: '每日 Token' }[data.granularity]);
    const max = Math.max(1, ...values);
    const captions = data.buckets.map(bucket => statisticsTime(bucket, data.granularity === 'day' ? 'day' : 'time'));
    chart.setAttribute('aria-label', values.map((count, index) => `${statisticsTime(data.buckets[index])} · ${tokenNumber(count)} Token`).join(', '));
    values.forEach((count, index) => {
        const label = statisticsTime(data.buckets[index], data.granularity === 'day' ? 'day' : 'full');
        if (annual) {
            const cell = element('span', 'statistics-heatmap-cell');
            cell.dataset.level = count ? Math.min(4, Math.ceil(count / max * 4)) : 0;
            cell.tabIndex = 0;
            cell.setAttribute('aria-label', `${label} · ${tokenNumber(count)} Token（${number(count)}）`);
            cell.append(element('span', 'statistics-heatmap-tooltip', `${label}\n${tokenNumber(count)} Token\n${tr('精确用量')} ${number(count)}`));
            heatmap.append(cell);
        } else {
            // 标签稀疏展示，完整日期时间仍可通过即时提示和键盘聚焦读取。
            const caption = index % Math.max(1, Math.ceil(values.length / 12)) === 0 || index === values.length - 1 ? captions[index] : '';
            chart.append(statisticsColumn(label, count, max, caption));
        }
    });
    const table = document.querySelector('#statistics-rows');
    table.replaceChildren();
    for (const account of rows) {
        const row = element('tr');
        for (const text of [account.name, tokenNumber(account.input_tokens), tokenNumber(account.output_tokens),
            tokenNumber(account.total_tokens), number(account.requests), number(account.unknown_requests)]) row.append(element('td', '', text));
        [account.input_tokens, account.output_tokens, account.total_tokens].forEach((count, index) => {
            row.children[index + 1].title = `${number(count)} Token`;
        });
        row.title = account.aliases?.join(' · ') || account.name;
        table.append(row);
    }
    if (!rows.length) { const row = element('tr'); const cell = element('td', 'muted', '所选周期和账号没有经过代理的请求。'); cell.colSpan = 6; row.append(cell); table.append(row); }
}

function statisticsTime(value, format = 'full') {
    const locale = window.i18n?.language === 'zh' ? 'zh-CN' : 'en-US';
    return new Intl.DateTimeFormat(locale, { timeZone: 'Asia/Shanghai', hourCycle: 'h23',
        ...(format !== 'time' ? { year: 'numeric', month: '2-digit', day: '2-digit' } : {}),
        ...(format !== 'day' ? { hour: '2-digit', minute: '2-digit' } : {}) }).format(new Date(value));
}
async function refreshStatistics() {
    const request = ++statisticsRequest;
    const period = statisticsPeriod;
    statisticsLoading = true;
    hideStatisticsTooltip();
    const button = document.querySelector('#refresh-statistics');
    button.disabled = true;
    document.querySelector('#statistics-page').setAttribute('aria-busy', 'true');
    for (const tab of document.querySelectorAll('#statistics-period button')) tab.setAttribute('aria-pressed', String(tab.dataset.period === period));
    document.querySelector('#statistics-status').textContent = tr('正在加载统计…');
    try {
        const input = { period, ...(period === 'custom' ? statisticsCustomRange : {}) };
        const data = await call('statistics', input);
        // 快速切换时，仅最后一次请求可以更新界面。
        if (request !== statisticsRequest) return;
        if (data.period !== period || !data.granularity || !Array.isArray(data.buckets)) throw Error(tr('统计接口版本过旧，请重启代理服务。'));
        statisticsData = data;
        renderStatistics();
        document.querySelector('#statistics-status').textContent = tr('统计已更新，每 10 秒自动刷新。');
    } catch (error) {
        if (request === statisticsRequest) {
            if (statisticsData) statisticsPeriod = statisticsData.period;
            else statisticsPeriod = 'natural-day';
            for (const tab of document.querySelectorAll('#statistics-period button')) tab.setAttribute('aria-pressed', String(tab.dataset.period === statisticsPeriod));
            document.querySelector('#statistics-status').textContent = tr(`统计读取失败：${error.message}。显示数据可能不是最新。`);
        }
    } finally {
        if (request === statisticsRequest) {
            statisticsLoading = false; button.disabled = false;
            document.querySelector('#statistics-page').setAttribute('aria-busy', 'false');
        }
    }
}

// 提示挂在 body 上并使用固定定位，避免网格滚动容器裁切及滚动尺寸变化。
let statisticsTooltip;
let statisticsTooltipTarget;
function hideStatisticsTooltip() {
    if (statisticsTooltip) statisticsTooltip.hidden = true;
    statisticsTooltipTarget = null;
}
function showStatisticsTooltip(target) {
    const content = target.querySelector('.hour-tooltip,.statistics-heatmap-tooltip');
    if (!content) return;
    statisticsTooltipTarget = target;
    statisticsTooltip ||= document.body.appendChild(element('div', 'statistics-floating-tooltip'));
    statisticsTooltip.textContent = content.textContent;
    statisticsTooltip.hidden = false;
    const rect = target.getBoundingClientRect();
    const tip = statisticsTooltip.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - tip.width / 2, window.innerWidth - tip.width - 8));
    const top = rect.top >= tip.height + 16 ? rect.top - tip.height - 8 : Math.min(rect.bottom + 8, window.innerHeight - tip.height - 8);
    statisticsTooltip.style.left = `${left}px`;
    statisticsTooltip.style.top = `${Math.max(8, top)}px`;
}

async function updateCurl() {
    if (health?.lan_enabled && !health.lan_addresses?.length) {
        document.querySelector('#curl-preview').textContent = tr('未发现局域网 IPv4 地址，请检查网络连接。');
        document.querySelector('#copy-curl').disabled = true;
        return;
    }
    document.querySelector('#copy-curl').disabled = false;
    document.querySelector('#curl-preview').textContent = await api.curlCommand('preview', document.querySelector('#curl-target').value,
        document.querySelector('#curl-stream').value === 'true');
}

function message(text, error = false) {
    const element = document.querySelector('#message');
    element.textContent = text;
    element.classList.toggle('error', error);
    const notification = document.querySelector('#notification');
    notification.classList.toggle('error', error);
    notification.hidden = false;
    clearTimeout(notificationTimer);
    notificationTimer = setTimeout(() => { notification.hidden = true; }, error ? 10000 : 5000);
    window.i18n?.apply();
}

async function call(action, input) {
    const result = await api.call(action, input);
    if (!result.ok && (action === 'codebuddy' || action === 'workbuddy')) throw new Error(tr(result.error));
    if (!result.ok) throw new Error(`${result.error}${result.code ? ` (${result.code})` : ''}`);
    return result.result;
}

function date(value, time = true) {
    if (!value) return '时间不可用';
    const parsed = new Date(typeof value === 'number' ? value * 1000 : value);
    return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString(typeof window !== 'undefined' && window.i18n?.language === 'zh' ? 'zh-CN' : 'en-US', time ?
        { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false } :
        { year: 'numeric', month: '2-digit', day: '2-digit' }) : '时间不可用';
}

function expiryColor(value) {
    if (!value) return '';
    const days = (new Date(typeof value === 'number' ? value * 1000 : value) - Date.now()) / 86400000;
    return days < 7 ? 'danger' : days < 30 ? 'warning' : 'good';
}

function resetColor(value) {
    if (!value) return '';
    const hours = (value * 1000 - Date.now()) / 3600000;
    return hours <= 0 ? '' : hours <= 24 ? 'good' : hours <= 168 ? 'warning' : 'danger';
}

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = window.i18n?.t(text) || text;
    return node;
}

function metric(title, value, detail, valueColor = '', detailColor = '') {
    const node = element('div', 'metric');
    node.append(element('div', 'metric-label', title), element('div', `metric-value ${valueColor}`, value),
        element('div', `metric-detail ${detailColor}`, detail));
    return node;
}

function windowMetric(title, window) {
    const raw = window?.used_percent ?? window?.usedPercent;
    const remaining = Number.isFinite(raw) ? Math.round(Math.max(0, Math.min(100, 100 - raw))) : null;
    const reset = window?.reset_at ?? window?.resetsAt;
    return metric(title, remaining === null ? '—' : `${remaining}% 剩余`,
        reset ? `刷新 ${date(reset)}` : '刷新时间不可用', remaining === null ? '' : remaining <= 20 ? 'danger' : remaining <= 50 ? 'warning' : 'good', resetColor(reset));
}

// 展示授权目录中识别到的 WorkBuddy 桌面端加密授权文件，提示用户改用明文令牌 JSON。
function renderWorkBuddyDesktop() {
    const target = document.querySelector('#workbuddy-desktop-detected');
    if (!target) return;
    if (!workBuddyDesktopFiles.length) { target.replaceChildren(); return; }
    target.replaceChildren(...workBuddyDesktopFiles.map(file => {
        const card = element('section', 'card account-card workbuddy-desktop-notice');
        const header = element('div', 'card-header');
        const label = element('div');
        label.append(element('span', 'account-name', file.name), element('span', 'plan', 'WorkBuddy 桌面授权 · 已加密'));
        header.append(label);
        const expiry = [
            file.accessTokenExpiresAt ? `${tr('会话令牌')} ${date(file.accessTokenExpiresAt, false)}` : null,
            file.refreshTokenExpiresAt ? `${tr('刷新令牌')} ${date(file.refreshTokenExpiresAt, false)}` : null,
        ].filter(Boolean).join(' · ');
        card.append(header,
            element('p', 'muted', tr('账号：') + (file.uid || '—') + (file.loginMethod ? ` · ${file.loginMethod}` : '')),
            expiry ? element('p', 'muted', expiry) : element('span'),
            element('p', 'card-status error', tr('此文件中的令牌已加密，不能直接作为代理账号。请导入明文的 WorkBuddy 授权 JSON（包含 accessToken 与 refreshToken），或将明文文件放入授权目录。')));
        return card;
    }));
}

function render() {
    const { scrollX, scrollY } = window;
    // 单测会单独注入 render 片段，这里做存在性保护。
    if (typeof renderWorkBuddyDesktop === 'function') renderWorkBuddyDesktop();
    renderAccounts(accounts, false);
    renderAccounts(document.querySelector('#codex-accounts'), true);
    window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
    window.i18n?.apply();
}

function renderAccounts(target, direct) {
    const cards = [], manualCards = [];
    if (!items.length) { target.replaceChildren(element('p', 'muted', '此目录没有 JSON 授权文件，请选择授权目录。')); return; }
    for (const item of items) {
        if (direct && ['deepseek', 'codebuddy-cli', 'workbuddy'].includes(item.provider)) continue;
        const cached = usage.get(item.name);
        const data = cached?.data;
        const limits = data?.rate_limit || data?.rateLimitsByLimitId?.codex || data?.rateLimits;
        const active = direct ? health?.codex_mode === 'auth_file' && health.codex_auth_file === item.name : health?.selected_file === item.name;
        const card = element('section', `card account-card ${active ? 'active' : ''}`);
        card.dataset.name = item.name;
        card.draggable = !direct;
        const header = element('div', 'card-header');
        const label = element('div');
        label.append(element('span', 'account-name', item.provider === 'codebuddy-cli' ? item.name.replace(/\.codebuddy\.json$/, '') : item.name));
        if (active) label.append(element('span', 'badge', direct ? 'Codex 直连' : '代理出口'));
        if (data?.plan_type) label.append(element('span', 'plan', data.plan_type));
        const select = element('button', active ? '' : 'primary', active ? '当前账号' : '切换到此账号');
        select.disabled = active || busy;
        select.addEventListener('click', () => direct ? switchCodexAccount(item.name) : switchAccount(item.name));
        const refreshButton = element('button', '', accountRefreshes.has(item.name) ? '刷新中…' : '刷新');
        refreshButton.disabled = accountRefreshes.has(item.name) || networkBusy;
        refreshButton.title = `刷新 ${item.name} 的额度和状态`;
        refreshButton.addEventListener('click', () => refreshAccount(item.name));
        const actions = element('div', 'actions');
        actions.append(refreshButton, select);
        const identity = element('div', 'account-header-identity');
        identity.append(label);
        header.append(identity, actions);
        if (item.provider === 'codebuddy-cli') {
            card.draggable = false;
            label.append(element('span', 'plan', 'CodeBuddy CLI'));
            const edit = element('button', '', '编辑配置');
            edit.disabled = busy;
            edit.addEventListener('click', () => codeBuddyDialog.dispatchEvent(new CustomEvent('codebuddy-edit', { detail: item })));
            const check = element('button', '', '检测连接');
            check.disabled = busy;
            check.addEventListener('click', async () => {
                check.disabled = true;
                message('正在测试 CodeBuddy CLI…');
                try {
                    await call('codebuddy', { check: true, name: item.name });
                    message('CodeBuddy CLI 连接成功。');
                } catch (error) {
                    message(error.message, true);
                } finally { check.disabled = busy; }
            });
            actions.replaceChildren(edit, check, select);
            card.append(header, element('p', 'muted', tr('代理实际模型：') + item.model));
            manualCards.push(card);
            continue;
        }
        if (item.provider === 'deepseek') {
            label.append(element('span', 'plan', '自定义 API · Key'));
            const edit = element('button', '', '编辑配置');
            edit.disabled = busy;
            edit.addEventListener('click', () => openDeepSeek(item));
            const codex = element('button', '', '设为 Codex 地址');
            codex.disabled = busy;
            codex.addEventListener('click', () => applyApiAccountToCodex(item));
            actions.replaceChildren(edit, codex, select);
            card.append(header, element('p', 'muted path', item.base_url || 'Base URL 配置无效'));
            if (item.fixed_model) card.append(element('p', 'muted', tr('代理实际模型：') + item.fixed_model));
            card.append(element('p', 'card-status', 'Responses / Chat Completions · API Key 已保存'),
                element('p', 'card-status', '可作为代理出口，也可设为 Codex 直连地址'));
            cards.push(card);
            continue;
        }
        if (item.provider === 'workbuddy') {
            label.append(element('span', 'plan', 'WorkBuddy'));
            const edit = element('button', '', '编辑配置');
            edit.disabled = busy;
            edit.addEventListener('click', () => openWorkBuddy(item));
            const check = element('button', '', '检测授权');
            check.disabled = busy;
            check.addEventListener('click', async () => {
                check.disabled = true;
                message('正在验证 WorkBuddy 授权…');
                try {
                    await call('workbuddy', { check: true, name: item.name });
                    message('WorkBuddy 授权有效。');
                } catch (error) { message(error.message, true); }
                finally { check.disabled = busy; }
            });
            const renewButton = element('button', '', '更新授权');
            renewButton.disabled = busy;
            renewButton.title = '刷新 WorkBuddy 会话令牌并重新创建 API Key';
            renewButton.addEventListener('click', async () => {
                renewButton.disabled = true;
                message('正在更新 WorkBuddy 授权…');
                try {
                    await call('renew', { name: item.name, force: true });
                    await refreshAccount(item.name);
                    message('WorkBuddy 授权已更新。');
                } catch (error) { message(error.message, true); }
                finally { renewButton.disabled = busy; }
            });
            const creditsButton = element('button', '', '查询积分');
            creditsButton.disabled = busy;
            creditsButton.title = '直接查询 WorkBuddy 当前剩余积分';
            creditsButton.addEventListener('click', async () => {
                creditsButton.disabled = true;
                message('正在查询 WorkBuddy 积分…');
                try {
                    const result = await call('workbuddy', { credits: true, name: item.name });
                    const credits = result.credits || null;
                    const current = usage.get(item.name) || {};
                    const existing = current.workbuddy || item.workbuddy || {};
                    usage.set(item.name, { ...current, fetchedAt: new Date().toISOString(),
                        workbuddy: { ...existing, credits, creditsError: undefined } });
                    render();
                    const fmt = value => Number(value || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
                    message(credits ? `剩余 ${fmt(credits.remaining)} 积分（共 ${fmt(credits.total)} · 已用 ${fmt(credits.used)}）。`
                        : 'WorkBuddy 积分查询失败。');
                } catch (error) { message(error.message, true); }
                finally { creditsButton.disabled = busy; }
            });
            actions.replaceChildren(refreshButton, renewButton, creditsButton, edit, check, select);
            const info = cached?.workbuddy || item.workbuddy || {};
            const profile = info.profile || {};
            const creditInfo = info.credits || null;
            const creditText = value => Number(value || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
            const creditRatio = creditInfo && creditInfo.total > 0 ? creditInfo.remaining / creditInfo.total : null;
            const workBuddyMetrics = element('div', 'metrics');
            workBuddyMetrics.append(
                metric('剩余积分', creditInfo ? creditText(creditInfo.remaining) : '—',
                    creditInfo ? `共 ${creditText(creditInfo.total)} · 已用 ${creditText(creditInfo.used)}`
                        : (info.creditsError || '查询中…'),
                    creditRatio === null ? '' : creditRatio <= 0.1 ? 'danger' : creditRatio <= 0.2 ? 'warning' : 'good'),
                metric('会话令牌', info.accessTokenExpiresAt ? date(info.accessTokenExpiresAt, false) : '—',
                    info.accessTokenExpiresAt ? date(info.accessTokenExpiresAt) : '到期时间未知', expiryColor(info.accessTokenExpiresAt)),
                metric('刷新令牌', info.refreshTokenExpiresAt ? date(info.refreshTokenExpiresAt, false) : '—',
                    info.refreshTokenExpiresAt ? date(info.refreshTokenExpiresAt) : '到期时间未知', expiryColor(info.refreshTokenExpiresAt)),
                metric('API Key 到期', info.keyExpiresAt ? date(info.keyExpiresAt, false) : '—',
                    info.keyExpiresAt ? date(info.keyExpiresAt) + ' · ' + tr('自动重铸') : '使用时自动创建', expiryColor(info.keyExpiresAt)));
            card.append(header, workBuddyMetrics);
            const creditGroups = creditInfo && Array.isArray(creditInfo.groups) ? creditInfo.groups : [];
            if (creditGroups.length) {
                const breakdown = creditGroups.map(group =>
                    `${tr(group.name || group.kind)} ${creditText(group.remaining)} / ${creditText(group.total)}`);
                card.append(element('p', 'muted', tr('积分构成：') + breakdown.join(' · ')));
            }
            card.append(
                element('p', 'muted', tr('代理实际模型：') + (info.model || item.model || '—')),
                element('p', 'muted', tr('账号：') + (profile.nickname || profile.phone || profile.uid || '—')),
                element('p', `card-status ${cached?.error ? 'error' : ''}`, cached?.error ||
                    (cached ? `已更新 ${date(cached.fetchedAt)} · ${date(item.modifiedAt)} 保存` : '查询授权状态中…')));
            cards.push(card);
            continue;
        }
        const metrics = element('div', 'metrics');
        const credits = data?.rate_limit_reset_credits || data?.rateLimitResetCredits;
        const available = Array.isArray(credits?.credits) ? credits.credits.filter(item => item?.status === 'available') : [];
        const expiration = nearestResetCreditExpiry(available);
        const creditCount = credits?.available_count ?? credits?.availableCount ?? available.length;
        const membership = subscriptionPresentation(cached);
        metrics.append(windowMetric('5 小时额度', limits?.primary_window || limits?.primary),
            windowMetric('周额度', limits?.secondary_window || limits?.secondary),
            metric('重置卡', data ? String(creditCount) : '—',
                expiration ? `最近过期时间 ${date(expiration)}` : !data ? '最近过期时间：查询中…'
                    : creditCount === 0 ? '暂无可用重置卡' : '最近过期时间：未提供', '', expiryColor(expiration)),
            metric('会员到期', membership.value, membership.detail, membership.tone));
        const updateStatus = element('p', `card-status ${cached?.error ? 'error' : ''}`,
            cached?.error || (cached ? `已更新 ${date(cached.fetchedAt)} · ${date(item.modifiedAt)} 保存` : '查询额度中…')); 
        const tokenStatus = element('p', 'card-status');
        tokenStatus.append(element('span', expiryColor(cached?.tokenExpiresAt || item.tokenExpiresAt),
            '授权令牌到期 ' + date(cached?.tokenExpiresAt || item.tokenExpiresAt)),
            element('span', '', ' · 与会员到期无关'));
        card.append(header, metrics, updateStatus, tokenStatus);
        cards.push(card);
    }
    if (!cards.length && manualCards.length) { target.replaceChildren(...manualCards); return; }
    if (!cards.length) { target.replaceChildren(element('p', 'muted', direct ? '没有可用于 Codex 直连的 ChatGPT 授权文件。' : '此目录没有 JSON 授权文件，请选择授权目录。')); return; }
    if (direct) { target.replaceChildren(...cards); return; }
    const priorityEntries = Array.isArray(priorityData.entries) ? priorityData.entries : [];
    const disabledNames = new Set(priorityData.priority?.disabled || priorityEntries.filter(item => item.enabled === false).map(item => item.name));
    const enabledNames = new Set(cards.filter(card => !disabledNames.has(card.dataset.name)).map(card => card.dataset.name));
    const order = new Map(priorityEntries.map((item, index) => [item.name, index]));
    cards.sort((a, b) => (order.get(a.dataset.name) ?? 9999) - (order.get(b.dataset.name) ?? 9999));
    const status = element('span', 'muted');
    const heading = element('div', 'list-heading priority-inline-heading');
    heading.append(element('p', 'muted', '拖动账号头部的小方块调整优先级；松手时会放到预览线位置。上方参与自动切换，下方不参与。'), status);
    const enabledZone = element('div', 'priority-inline-zone');
    const disabledZone = element('div', 'priority-inline-zone');
    enabledZone.append(element('h3', '', '参与自动切换')); disabledZone.append(element('h3', '', '不参与自动切换'));
    const enabledDrop = element('div', 'priority-dropzone'); const disabledDrop = element('div', 'priority-dropzone');
    enabledDrop.dataset.emptyHint = '暂无账号，拖动账号到这里以参与自动切换。';
    disabledDrop.dataset.emptyHint = '暂无账号，拖动账号到这里以退出自动切换。';
    enabledZone.append(enabledDrop); disabledZone.append(disabledDrop);
    for (const card of cards) (enabledNames.has(card.dataset.name) ? enabledDrop : disabledDrop).append(card);
    const dragState = { card: null, preview: null };
    const clearDragPreview = () => {
        dragState.preview?.remove();
        dragState.preview = null;
        target.querySelectorAll('.priority-dropzone').forEach(zone => zone.classList.remove('drag-over'));
    };
    const cardsIn = (zone) => [...zone.querySelectorAll('.account-card')].filter(card => card !== dragState.card);
    const updateDragPreview = (zone, event) => {
        if (!dragState.card) return;
        const preview = dragState.preview || element('div', 'priority-drop-preview');
        preview.setAttribute('aria-hidden', 'true');
        dragState.preview = preview;
        const before = cardsIn(zone).find(card => event.clientY < card.getBoundingClientRect().top + card.offsetHeight / 2);
        zone.insertBefore(preview, before || null);
        zone.classList.add('drag-over');
    };
    const wire = (zone) => {
        zone.addEventListener('dragover', event => {
            if (!dragState.card) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            updateDragPreview(zone, event);
        });
        zone.addEventListener('dragleave', event => {
            if (event.relatedTarget && zone.contains(event.relatedTarget)) return;
            zone.classList.remove('drag-over');
        });
        zone.addEventListener('drop', event => {
            event.preventDefault();
            if (!dragState.card) return;
            updateDragPreview(zone, event);
            const card = dragState.card;
            if (dragState.preview?.parentElement === zone) zone.insertBefore(card, dragState.preview);
            else zone.append(card);
            clearDragPreview();
            savePriorityBoard(enabledDrop, disabledDrop, status);
        });
    };
    for (const card of cards) {
        card.draggable = false;
        const identity = card.querySelector('.account-header-identity');
        const dragHandle = element('button', 'priority-drag-handle', '⋮⋮');
        dragHandle.type = 'button';
        dragHandle.draggable = true;
        dragHandle.title = tr('拖动以调整账号优先级');
        dragHandle.setAttribute('aria-label', dragHandle.title);
        dragHandle.addEventListener('click', event => event.preventDefault());
        dragHandle.addEventListener('dragstart', event => {
            dragState.card = card;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', card.dataset.name);
            card.classList.add('dragging');
        });
        dragHandle.addEventListener('dragend', () => {
            card.classList.remove('dragging');
            dragState.card = null;
            clearDragPreview();
        });
        identity?.prepend(dragHandle);
    }
    wire(enabledDrop, disabledDrop); wire(disabledDrop, enabledDrop);
    target.replaceChildren(...manualCards, heading, enabledZone, disabledZone);
}

function nearestResetCreditExpiry(available) {
    let nearest = Infinity;
    for (const credit of available) {
        let value = credit.expires_at ?? credit.expiresAt;
        if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)) value = Number(value);
        if (typeof value !== 'number' && typeof value !== 'string') continue;
        const time = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
        if (time > 0 && Number.isFinite(new Date(time).getTime())) nearest = Math.min(nearest, time);
    }
    return nearest < Infinity ? new Date(nearest).toISOString() : null;
}

function subscriptionPresentation(cached) {
    if (!cached) return { value: '查询中…', detail: '随额度一起刷新', tone: '' };
    const subscription = cached.subscription;
    const expiry = subscription?.expiresAt || subscription?.cancelsAt || cached.subscriptionExpiry;
    if (subscription?.status === 'failed') return { value: '查询失败',
        detail: `点击「刷新额度」重试（${subscription.error || 'subscription_query_failed'}）`, tone: 'warning' };
    if (!expiry && !subscription?.renewsAt) return { value: cached.error ? '查询失败' : '未提供',
        detail: cached.error ? '授权或额度查询失败，请刷新重试' : '上游未返回此账号的会员日期', tone: cached.error ? 'warning' : '' };
    const details = [];
    if (subscription?.gracePeriodEndsAt) details.push('宽限至 ' + date(subscription.gracePeriodEndsAt));
    else if (subscription?.active === false) details.push('订阅未激活');
    else if (expiry && new Date(expiry).getTime() < Date.now() && subscription?.active === true)
        details.push('账期已到，会员仍有效（以上游为准）');
    if (subscription?.renewsAt) details.push('续费 ' + date(subscription.renewsAt));
    if (!expiry) details.unshift('未提供到期时间');
    return { value: expiry ? date(expiry, false) : '未提供', detail: details.join(' · ') || '会员有效期 · 随额度刷新',
        tone: expiryColor(expiry) };
}

function keyConnectionPresentation(connection) {
    if (connection?.status === 'config_mismatch') return { tone: 'danger', label: '修复 Key 配置',
        text: 'Key 配置未匹配：Codex 配置被改动或无法读取。点击「修复 Key 配置」，保留其他设置并重新写入代理地址和 Key。' };
    if (connection?.status === 'verified') return { tone: 'good', label: 'Key 连接已验证',
        text: 'Key 已接入：本次代理启动后已收到本机 Codex 客户端请求。用量按代理出口账号统计；之后切换出口无需重启 Codex。' };
    return { tone: 'warning', label: '重新应用 Key 配置',
        text: 'Key 配置已覆盖新旧会话的连接标识 · 等待 Codex 请求验证。请完全退出并重开 Codex，然后在原会话发送消息验证；无需新建会话。之后切换代理出口无需重启。' };
}

async function updateHealth() {
    try {
        health = await call('status');
        document.querySelector('#dot').classList.add('running');
        document.querySelector('#gateway-status').textContent = tr('本地代理运行中');
        const displayHost = health.lan_enabled ? health.lan_addresses?.[0] : '127.0.0.1';
        document.querySelector('#gateway-detail').textContent = tr(`${displayHost ? `${displayHost}:${health.port}` : '未发现局域网 IP'} · 出口：${health.selected_file || '未选择'}`);
        const connection = keyConnectionPresentation(health.codex_connection);
        document.querySelector('#configure').disabled = busy;
        document.querySelector('#configure').textContent = tr('应用 Key 模式');
        document.querySelector('#setup-note').className = 'notice' + (health.codex_mode === 'key' ? ' ' + connection.tone : '');
        document.querySelector('#setup-note').textContent = health.codex_mode === 'key'
            ? tr(connection.text)
            : health.codex_mode === 'custom' ? tr(`Codex 当前配置：局域网 Base URL · ${health.custom_base_url || '未记录地址'}。更新地址或 Key 后需重启 Codex。`)
            : health.codex_mode === 'auth_file' ? tr(`Codex 当前配置：授权文件直连 · ${health.codex_auth_file || '未记录账号'}。更新授权后需重启 Codex；代理仍独立运行。`)
                : tr('尚未由工具配置 Codex。可选择 Key 接入代理，或授权文件直连；两者都不会关闭本地代理。配置后需重启 Codex。');
        if (observedCodexMode !== health.codex_mode) {
            observedCodexMode = health.codex_mode;
            codexMode = health.codex_mode;
        }
        renderCodexMode();
        if (!networkDirty && !networkBusy) {
            document.querySelector('#lan-enabled').checked = health.lan_enabled;
            document.querySelector('#proxy-port').value = health.port;
        }
        const addresses = health.lan_enabled ? health.lan_addresses : [];
        document.querySelector('#network-addresses').textContent = health.lan_enabled
            ? addresses.length ? tr('局域网 Base URL：') + addresses.map(ip => `http://${ip}:${health.port}/v1`).join(' · ')
                : tr('局域网已开启，但未发现私有 IPv4 地址，请检查网络连接。')
            : tr(`仅本机访问：http://127.0.0.1:${health.port}/v1`);
        const signature = JSON.stringify([health.port, health.lan_enabled, addresses, health.selected_provider]);
        if (addressSignature !== signature) {
            const target = document.querySelector('#curl-target');
            const previous = target.value;
            target.replaceChildren();
            if (health.lan_enabled) {
                for (const ip of addresses) { const option = element('option', '', `局域网 ${ip}`); option.value = ip; target.append(option); }
                target.disabled = !addresses.length;
                target.value = addresses.includes(previous) ? previous : addresses[0] || '';
            } else {
                const option = element('option', '', '本机'); option.value = '127.0.0.1'; target.append(option);
                target.value = '127.0.0.1';
                target.disabled = false;
            }
            addressSignature = signature;
        }
        if (curlMode !== signature) {
            await updateCurl();
            curlMode = signature;
        }
        document.querySelector('#gateway-status').title = tr(health.in_flight ? `${health.in_flight} 个请求进行中` : '代理空闲');
        const errorSignature = health.last_error ? JSON.stringify([health.last_error.code, health.last_error.account, health.last_error.at]) : null;
        if (errorSignature && errorSignature !== lastHealthError) message(`代理错误：${health.last_error.code} · ${health.last_error.account || ''}`, true);
        lastHealthError = errorSignature;
    } catch (error) {
        document.querySelector('#dot').classList.remove('running');
        document.querySelector('#gateway-status').textContent = tr('本地代理不可用');
        const errorSignature = `connection:${error.message}`;
        if (lastHealthError !== errorSignature) message(error.message, true);
        lastHealthError = errorSignature;
    }
}

function refreshAccount(name) {
    if (accountRefreshes.has(name)) return accountRefreshes.get(name);
    const directory = document.querySelector('#directory-path').textContent;
    const pending = Promise.resolve().then(async () => {
        try {
            const result = await call('usage', { name });
            if (document.querySelector('#directory-path').textContent === directory) usage.set(name, result);
        } catch (error) {
            if (document.querySelector('#directory-path').textContent === directory)
                usage.set(name, { ...usage.get(name), error: error.message });
        } finally {
            accountRefreshes.delete(name);
            render();
        }
    });
    accountRefreshes.set(name, pending);
    render();
    return pending;
}

async function refresh() {
    document.querySelector('#refresh').disabled = true;
    try {
        await updateHealth();
        const [result, priority] = await Promise.all([call('accounts'), call('priority')]);
        items = result.accounts;
        workBuddyDesktopFiles = Array.isArray(result.workbuddy_desktop) ? result.workbuddy_desktop : [];
        priorityData = priority;
        document.querySelector('#directory-path').textContent = result.authDirectory;
        document.querySelector('#codex-directory-path').textContent = result.authDirectory;
        render();
        void loadCodexModels();
        await Promise.all(items.filter(item => !['deepseek', 'codebuddy-cli'].includes(item.provider)).map(item => refreshAccount(item.name)));    } catch (error) { message(error.message, true); }
    finally { document.querySelector('#refresh').disabled = false; }
}

async function switchAccount(name) {
    busy = true;
    render();
    message(`正在验证 ${name}…`);
    try {
        const result = await call('select', { name });
        await updateHealth();
        const syncText = codexSyncMessage(result?.codex_model);
        message(tr(`代理出口已切换到 ${name}，新请求立即生效；Codex 直连授权未改变。`) + (syncText ? ' ' + syncText : ''),
            Boolean(result?.codex_model?.error));
        void loadCodexModels();
    } catch (error) { message(error.message, true); }
    finally { busy = false; render(); }
}

document.querySelector('#refresh').addEventListener('click', refresh);
document.querySelector('#workspace-tabs').addEventListener('click', event => {
    const button = event.target.closest('button[role=tab]');
    if (button) {
        selectWorkspace(button.id === 'tab-proxy' ? 'proxy' : button.id === 'tab-cursor' ? 'cursor' : 'codex');
        if (button.id === 'tab-codex') void loadCodexModels();
    }
});
document.querySelector('#workspace-tabs').addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tab = event.key === 'Home' ? 'proxy' : event.key === 'End' ? 'cursor' : event.target.id === 'tab-proxy' ? 'codex' : event.target.id === 'tab-codex' ? 'cursor' : 'proxy';
    selectWorkspace(tab);
    document.querySelector('#tab-' + tab).focus();
});
document.querySelector('#codex-modes').addEventListener('click', event => {
    const button = event.target.closest('button[data-mode]');
    if (!button || busy) return;
    codexMode = button.dataset.mode;
    renderCodexMode();
});
async function configureCursor(action) {
    const status = document.querySelector('#cursor-status');
    const enable = document.querySelector('#cursor-enable');
    const disable = document.querySelector('#cursor-disable');
    enable.disabled = disable.disabled = true;
    status.textContent = action === 'enable' ? '正在备份并配置 Cursor…' : '正在恢复 Cursor 官方补全…';
    try {
        const result = await api.cursorConfigure(action);
        status.textContent = action === 'enable'
            ? `已启动内置 Cursor 接管：${result.baseUrl || '本地 MITM'}（CA：${result.ca?.state === 'ready' ? '已信任' : '待系统授权'}）。请重新打开 Cursor 读取代理。`
            : '已停止内置 Cursor 接管并恢复 Cursor 原有设置。';
    } catch (error) { status.textContent = `操作失败：${error.message}`; }
    finally { enable.disabled = disable.disabled = false; }
}
document.querySelector('#cursor-enable').addEventListener('click', () => configureCursor('enable'));
document.querySelector('#cursor-disable').addEventListener('click', () => configureCursor('disable'));
document.querySelector('#unconfigure').addEventListener('click', async () => {
    busy = true;
    renderCodexMode();
    try {
        await call('unconfigure');
        await updateHealth();
        void loadCodexModels();
        message('已设为空；Codex 现有配置和授权未改写，本地代理继续运行。');
    } catch (error) { message(error.message, true); }
    finally { busy = false; renderCodexMode(); render(); }
});
document.querySelector('#configure').addEventListener('click', async () => {
    busy = true;
    render();
    document.querySelector('#configure').disabled = true;
    try {
        await call('configure');
        await updateHealth();
        void loadCodexModels();
        message('Key 配置已覆盖新旧会话。请完全退出并重开 Codex，在原会话发送消息验证；聊天记录不变。');
    } catch (error) { message(error.message, true); }
    finally { busy = false; await updateHealth(); render(); }
});
document.querySelector('#test-config').addEventListener('click', async () => {
    const button = document.querySelector('#test-config');
    const status = document.querySelector('#config-test-status');
    button.disabled = true; status.textContent = tr('正在检查 config.toml 和 auth.json…');
    try {
        const result = await call('configTest');
        status.textContent = result.ok ? tr('配置文件测试通过。') : tr('配置文件不匹配，请重新应用配置。');
        status.className = result.ok ? 'muted good' : 'muted danger';
    } catch (error) { status.textContent = tr(`配置文件测试失败：${error.message}`); status.className = 'muted danger'; }
    finally { button.disabled = false; }
});
document.querySelector('#open-settings').addEventListener('click', async () => { const [result, priority] = await Promise.all([call('settings'), call('priority')]); priorityData = priority; renderCapacityRetrySettings(result.capacity_retry); renderSchedulingSettings(result.scheduling, priorityData.entries); document.querySelector('#settings-dialog').showModal(); });
document.querySelector('#save-settings').addEventListener('click', async event => { event.preventDefault(); const status = document.querySelector('#settings-status'); try { const min = Number(document.querySelector('#capacity-retry-min').value), max = Number(document.querySelector('#capacity-retry-max').value), maxRetries = Number(document.querySelector('#capacity-retry-max-retries').value); const result = await call('settings', { capacity_retry: { enabled: document.querySelector('#capacity-retry-enabled').checked, min_seconds: min, max_seconds: max, max_retries: maxRetries }, scheduling: collectSchedulingSettings() }); renderCapacityRetrySettings(result.capacity_retry); document.querySelector('#settings-dialog').close(); message('重试和智能调度设置已保存。'); } catch (error) { status.textContent = error.message; } });
document.querySelector('#open-request-logs').addEventListener('click', () => { document.querySelector('#home-page').hidden = true; document.querySelector('#request-logs-page').hidden = false; refreshRequestLogs(1); });
document.querySelector('#back-from-logs').addEventListener('click', () => { document.querySelector('#request-logs-page').hidden = true; document.querySelector('#home-page').hidden = false; });
document.querySelector('#refresh-request-logs').addEventListener('click', () => refreshRequestLogs());
document.querySelector('#request-log-filter').addEventListener('change', event => { requestLogsFilter = event.target.value; requestLogsPage = 1; refreshRequestLogs(1); });
document.querySelector('#request-logs-prev').addEventListener('click', () => refreshRequestLogs(requestLogsPage - 1)); document.querySelector('#request-logs-next').addEventListener('click', () => refreshRequestLogs(requestLogsPage + 1)); document.querySelector('#request-logs-go').addEventListener('click', () => refreshRequestLogs(Number(document.querySelector('#request-logs-page-input').value) || 1));
document.querySelector('#close-request-log-detail').addEventListener('click', () => { document.querySelector('#request-log-detail-meta').textContent = tr('从左侧选择一条记录。'); document.querySelector('#request-log-request-body').textContent = tr('(未选择记录)'); document.querySelector('#request-log-response-body').textContent = tr('(未选择记录)'); });
async function switchCodexAccount(name) {
    busy = true;
    render();
    message(`正在写入 ${name} 的 Codex 授权文件…`);
    try {
        await call('authFile', { name });
        await updateHealth();
        message(`Codex 已切换到 ${name}，请重启 Codex；代理出口未改变。`);
    } catch (error) { message(error.message, true); }
    finally { busy = false; await updateHealth(); render(); }
}
async function chooseDirectory() {
    try { if (await api.chooseDirectory()) { usage.clear(); await refresh(); } }
    catch (error) { message(error.message, true); }
}
document.querySelector('#directory').addEventListener('click', chooseDirectory);
document.querySelector('#codex-directory').addEventListener('click', chooseDirectory);
document.querySelector('#copy-curl').addEventListener('click', async () => {
    const button = document.querySelector('#copy-curl');
    const status = document.querySelector('#curl-copy-status');
    button.disabled = true;
    try { status.textContent = await api.curlCommand('copy', document.querySelector('#curl-target').value,
        document.querySelector('#curl-stream').value === 'true') ? '已复制，可粘贴到对应电脑终端。' : '已取消复制。'; }
    catch { status.textContent = tr('复制失败，请确认本地代理运行、所选地址可用。'); }
    finally { button.disabled = false; }
});
for (const id of ['curl-target', 'curl-stream']) document.querySelector('#' + id).addEventListener('change', () => updateCurl().catch(() => {
    document.querySelector('#curl-preview').textContent = tr('地址已变化，请刷新后重试。');
}));
for (const id of ['lan-enabled', 'proxy-port']) document.querySelector('#' + id).addEventListener('input', () => { networkDirty = true; });
document.querySelector('#apply-network').addEventListener('click', async () => {
    networkBusy = true;
    const button = document.querySelector('#apply-network');
    const status = document.querySelector('#network-status');
    button.disabled = true;
    try {
        const result = await api.networkSettings({ lan_enabled: document.querySelector('#lan-enabled').checked,
            port: Number(document.querySelector('#proxy-port').value) });
        networkDirty = false;
        status.textContent = tr(result.canceled ? '已取消。' : result.configChanged
            ? '已应用并更新 Codex Base URL，请重启 Codex。' : '网络设置已应用。');
    } catch (error) { status.textContent = error.message; }
    finally { networkBusy = false; button.disabled = false; await updateHealth(); }
});
document.querySelector('#test-local-service').addEventListener('click', async () => {
    const button = document.querySelector('#test-local-service');
    const status = document.querySelector('#network-status');
    button.disabled = true;
    status.textContent = '正在测试本地服务…';
    try {
        const health = await call('status');
        if (!health?.proxy_running) throw new Error('本地服务未运行。');
        status.textContent = `本地服务正常（${health.port || '未知端口'}）`;
    } catch (error) { status.textContent = `本地服务异常：${error.message}`; }
    finally { button.disabled = false; }
});

setInterval(updateHealth, 3000);
document.querySelector('#open-statistics').addEventListener('click', () => {
    statisticsVisible = true;
    document.querySelector('#home-page').hidden = true;
    document.querySelector('#statistics-page').hidden = false;
    refreshStatistics();
});
document.querySelector('#back-home').addEventListener('click', () => {
    statisticsVisible = false;
    hideStatisticsTooltip();
    document.querySelector('#home-page').hidden = false;
    document.querySelector('#statistics-page').hidden = true;
});
document.querySelector('#refresh-statistics').addEventListener('click', refreshStatistics);
document.querySelector('#statistics-account').addEventListener('change', renderStatistics);
document.querySelector('#statistics-period').addEventListener('click', event => {
    const button = event.target.closest('button[data-period]');
    if (!button) return;
    if (button.dataset.period === 'custom') {
        const end = Math.floor(Date.now() / 60000) * 60000;
        const start = end - 86400000;
        const inputValue = value => new Date(value + 8 * 3600000).toISOString().slice(0, 16);
        document.querySelector('#statistics-custom-start').value = inputValue(statisticsCustomRange?.start || start);
        document.querySelector('#statistics-custom-end').value = inputValue(statisticsCustomRange?.end || end);
        document.querySelector('#statistics-custom-status').textContent = tr('北京时间；最多选择 366 天，结束时间不可晚于当前时间。');
        document.querySelector('#statistics-custom-dialog').showModal();
        return;
    }
    statisticsPeriod = button.dataset.period;
    refreshStatistics();
});
document.querySelector('#statistics-custom-form').addEventListener('submit', event => {
    if (event.submitter?.value === 'cancel') return;
    event.preventDefault();
    const start = Date.parse(document.querySelector('#statistics-custom-start').value + ':00+08:00');
    const end = Date.parse(document.querySelector('#statistics-custom-end').value + ':00+08:00');
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end > Date.now() || end - start > 366 * 86400000) {
        document.querySelector('#statistics-custom-status').textContent = tr('请选择有效范围：结束时间晚于开始时间、不晚于当前时间，且跨度不超过 366 天。');
        return;
    }
    statisticsCustomRange = { start, end };
    statisticsPeriod = 'custom';
    document.querySelector('#statistics-custom-dialog').close();
    refreshStatistics();
});
for (const id of ['#statistics-hours', '#statistics-heatmap']) {
    const chart = document.querySelector(id);
    for (const type of ['pointerover', 'focusin']) chart.addEventListener(type, event => {
        const target = event.target.closest('.hour-column,.statistics-heatmap-cell');
        if (target) showStatisticsTooltip(target);
    });
    chart.addEventListener('pointerleave', hideStatisticsTooltip);
    chart.addEventListener('focusout', hideStatisticsTooltip);
}
window.addEventListener('resize', hideStatisticsTooltip);
window.addEventListener('scroll', () => {
    if (statisticsTooltipTarget && document.activeElement === statisticsTooltipTarget) showStatisticsTooltip(statisticsTooltipTarget);
    else hideStatisticsTooltip();
}, true);
document.addEventListener('keydown', event => { if (event.key === 'Escape') hideStatisticsTooltip(); });
document.querySelector('#statistics-period').addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...document.querySelectorAll('#statistics-period button')];
    const index = buttons.indexOf(event.target);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus();
    buttons[next].click();
});
document.querySelector('#dismiss-notification').addEventListener('click', () => {
    clearTimeout(notificationTimer);
    document.querySelector('#notification').hidden = true;
});
setInterval(() => { if (statisticsVisible && !statisticsLoading) refreshStatistics(); }, 10000);
window.addEventListener('languagechange', () => {
    // 语言切换后重新渲染动态卡片、状态和当前页面，避免必须重启应用。
    window.i18n?.apply();
    render();
    renderCodexModels();
    updateHealth();
    if (statisticsVisible) renderStatistics();
    if (!document.querySelector('#request-logs-page').hidden) renderRequestLogs();
});
refresh();


