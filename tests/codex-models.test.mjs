import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
    codexModelsState, getCodexModelEntry, setCodexModel, setModelCatalogMode,
    createCodexModel, updateCodexModel, deleteCodexModel,
} from '../proxy/codex-models.mjs';
import { ProxyError } from '../proxy/storage.mjs';
import { webFixture } from './helpers/web-fixture.mjs';

// 所有凭据、配置与目录内容均为临时夹具，不触碰用户真实目录。
function sampleEntry(slug = 'deepseek-flash') {
    return {
        slug,
        display_name: 'DeepSeek Flash',
        description: 'Test model',
        base_instructions: 'You are a test model.',
        supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }],
        service_tiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
        truncation_policy: { mode: 'tokens', limit: 10000 },
        model_messages: {
            instructions_template: 'Template {{ value }}',
            approvals: { on_request: null, never: null },
        },
        availability_nux: null,
        upgrade: null,
        tool_mode: 'code_mode_only',
        default_service_tier: null,
        auto_review_model_override: null,
        context_window: 1048576,
        max_context_window: 1048576,
        auto_compact_token_limit: null,
        input_modalities: ['text', 'image'],
        experimental_supported_tools: [],
        additional_speed_tiers: [],
        shell_type: 'unified_exec',
        visibility: 'list',
        supported_in_api: true,
        priority: 1,
    };
}

async function setup(t, { config = 'model = "gpt-6.2-sol"\n', catalog } = {}) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'switcher-models-dir-'));
    const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), 'switcher-models-codex-'));
    t.after(() => Promise.all([
        fs.rm(directory, { recursive: true, force: true }),
        fs.rm(codexHome, { recursive: true, force: true }),
    ]));
    if (config !== null) await fs.writeFile(path.join(codexHome, 'config.toml'), config);
    if (catalog !== undefined) {
        await fs.writeFile(path.join(codexHome, 'models.json'),
            typeof catalog === 'string' ? catalog : JSON.stringify(catalog, null, 2) + '\n');
    }
    return { directory, codexHome, options: { directory, codexHome } };
}

async function assertProxyError(promise, code, status) {
    await assert.rejects(promise, error => {
        assert.ok(error instanceof ProxyError, `expected ProxyError, got ${error}`);
        assert.equal(error.code, code);
        if (status !== undefined) assert.equal(error.status, status);
        return true;
    });
}

test('model state distinguishes auto and custom catalog modes', async t => {
    const auto = await setup(t);
    let state = await codexModelsState(auto.options);
    assert.equal(state.configExists, true);
    assert.equal(state.model, 'gpt-6.2-sol');
    assert.equal(state.mode, 'auto');
    assert.equal(state.catalogSpec, null);
    assert.equal(state.catalog.enabled, false);
    assert.equal(state.catalog.error, 'catalog_missing');
    assert.equal(state.catalog.path, path.join(auto.codexHome, 'models.json'));
    assert.equal(state.catalog.valid, false);

    const custom = await setup(t, {
        config: 'model = "deepseek-flash"\nmodel_catalog_json = "models.json"\n',
        catalog: { models: [sampleEntry()] },
    });
    state = await codexModelsState(custom.options);
    assert.equal(state.mode, 'custom');
    assert.equal(state.catalogSpec, 'models.json');
    assert.equal(state.catalog.enabled, true);
    assert.equal(state.catalog.valid, true);
    assert.equal(state.catalog.count, 1);
    assert.equal(state.catalog.models[0].slug, 'deepseek-flash');
    assert.equal(state.catalog.models[0].display_name, 'DeepSeek Flash');
    assert.equal(state.catalog.models[0].context_window, 1048576);
    assert.equal(state.catalog.models[0].tool_mode, 'code_mode_only');
    assert.equal(state.catalog.models[0].supported_in_api, true);
});

test('model state and mutations reject missing, invalid or malformed files', async t => {
    const missing = await setup(t, { config: null });
    let state = await codexModelsState(missing.options);
    assert.equal(state.configExists, false);
    assert.equal(state.model, '');
    await assertProxyError(setCodexModel(missing.options, 'gpt-6.2-sol'), 'config_missing', 409);
    await assertProxyError(setModelCatalogMode(missing.options, 'auto'), 'config_missing', 409);

    const brokenCatalog = await setup(t, { config: 'model = "x"\n', catalog: '{not json' });
    state = await codexModelsState(brokenCatalog.options);
    assert.equal(state.catalog.exists, true);
    assert.equal(state.catalog.error, 'invalid_json');
    await assertProxyError(createCodexModel(brokenCatalog.options, sampleEntry()), 'invalid_catalog', 409);
    assert.equal(await fs.readFile(path.join(brokenCatalog.codexHome, 'models.json'), 'utf8'), '{not json');

    const wrongShape = await setup(t, { config: 'model = "x"\n', catalog: { entries: [] } });
    state = await codexModelsState(wrongShape.options);
    assert.equal(state.catalog.error, 'invalid_catalog');
    await assertProxyError(createCodexModel(wrongShape.options, sampleEntry()), 'invalid_catalog', 409);

    const badEntries = await setup(t, { config: 'model = "x"\n', catalog: { models: [{ name: 'no slug' }] } });
    state = await codexModelsState(badEntries.options);
    assert.equal(state.catalog.error, 'invalid_catalog');

    const badConfig = await setup(t, { config: 'model = [\n' });
    await assertProxyError(codexModelsState(badConfig.options), 'invalid_config', 409);
});

test('switching the current model updates only the top-level model key', async t => {
    const fixture = await setup(t, {
        config: '# keep this comment\nmodel_provider = "openai"\nmodel = "gpt-6.2-sol" # old\n\n[desktop]\nenabled-reasoning-efforts = ["low"]\n',
    });
    const configPath = path.join(fixture.codexHome, 'config.toml');
    await setCodexModel(fixture.options, 'deepseek-flash');
    const text = await fs.readFile(configPath, 'utf8');
    assert.match(text, /^# keep this comment$/m);
    assert.match(text, /^model = "deepseek-flash"$/m);
    assert.match(text, /^model_provider = "openai"$/m);
    assert.match(text, /\[desktop\]\nenabled-reasoning-efforts = \["low"\]/);
    assert.equal((await codexModelsState(fixture.options)).model, 'deepseek-flash');
    await assertProxyError(setCodexModel(fixture.options, 'bad slug'), 'invalid_model_slug', 400);
    await assertProxyError(setCodexModel(fixture.options, ''), 'invalid_model_slug', 400);
    await assertProxyError(setCodexModel(fixture.options, 'x'.repeat(201)), 'invalid_model_slug', 400);

    const noModel = await setup(t, { config: 'model_provider = "openai"\n\n[desktop]\nx = 1\n' });
    await setCodexModel(noModel.options, 'gpt-6.2-sol');
    const inserted = await fs.readFile(path.join(noModel.codexHome, 'config.toml'), 'utf8');
    assert.match(inserted, /^model = "gpt-6.2-sol"$/m);
    assert.ok(inserted.indexOf('model = "gpt-6.2-sol"') < inserted.indexOf('[desktop]'));
    assert.match(inserted, /^\[desktop\]\nx = 1$/m);
});

test('catalog mode toggling writes and removes model_catalog_json', async t => {
    const fixture = await setup(t, {
        config: 'model = "gpt-6.2-sol"\nmodel_catalog_json = "models.json"\n\n[desktop]\nx = 1\n',
    });
    const configPath = path.join(fixture.codexHome, 'config.toml');
    await setModelCatalogMode(fixture.options, 'auto');
    let text = await fs.readFile(configPath, 'utf8');
    assert.ok(!text.includes('model_catalog_json'));
    assert.match(text, /^model = "gpt-6.2-sol"$/m);
    assert.match(text, /\[desktop\]\nx = 1/);
    assert.equal((await codexModelsState(fixture.options)).mode, 'auto');

    await assertProxyError(setModelCatalogMode(fixture.options, 'custom'), 'catalog_empty', 409);
    assert.ok(!(await fs.readFile(configPath, 'utf8')).includes('model_catalog_json'));

    await createCodexModel(fixture.options, sampleEntry());
    await setModelCatalogMode(fixture.options, 'custom');
    text = await fs.readFile(configPath, 'utf8');
    assert.match(text, new RegExp(`^model_catalog_json = ${JSON.stringify(path.join(fixture.codexHome, 'models.json'))
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    assert.equal((await codexModelsState(fixture.options)).mode, 'custom');
    assert.match(text, /\[desktop\]\nx = 1/);
    await assertProxyError(setModelCatalogMode(fixture.options, 'manual'), 'invalid_mode', 400);
});

test('catalog CRUD validates entries, backs up previous content and preserves unknown fields', async t => {
    const fixture = await setup(t, {
        config: 'model = "deepseek-flash"\nmodel_catalog_json = "models.json"\n',
        catalog: { models: [sampleEntry()] },
    });
    await assertProxyError(createCodexModel(fixture.options, sampleEntry()), 'model_exists', 409);

    const invalidEntries = [
        [{ ...sampleEntry('valid-slug'), slug: 'bad slug' }, 'invalid_model_slug', 400],
        [{ ...sampleEntry('valid-slug'), display_name: '  ' }, 'invalid_model', 400],
        [{ ...sampleEntry('valid-slug'), display_name: 1 }, 'invalid_model', 400],
        [{ ...sampleEntry('valid-slug'), context_window: 'big' }, 'invalid_model', 400],
        [{ ...sampleEntry('valid-slug'), supported_in_api: 'yes' }, 'invalid_model', 400],
        [{ ...sampleEntry('valid-slug'), input_modalities: ['text', 1] }, 'invalid_model', 400],
        [{ ...sampleEntry('valid-slug'), truncation_policy: [] }, 'invalid_model', 400],
        [{ ...sampleEntry('valid-slug'), truncation_policy: { mode: 'tokens', limit: 'many' } }, 'invalid_model', 400],
        [{ ...sampleEntry('valid-slug'), availability_nux: 'nope' }, 'invalid_model', 400],
        [{ ...sampleEntry('valid-slug'), supported_reasoning_levels: [{ effort: 1 }] }, 'invalid_model', 400],
        [{ ...sampleEntry('valid-slug'), service_tiers: 'priority' }, 'invalid_model', 400],
        [{ ...sampleEntry('valid-slug'), auto_compact_token_limit: Number.POSITIVE_INFINITY }, 'invalid_model', 400],
        [[], 'invalid_model', 400],
        [JSON.parse('{"slug":"valid-slug","display_name":"X","__proto__":{"polluted":true}}'), 'invalid_model', 400],
    ];
    for (const [entry, code, status] of invalidEntries)
        await assertProxyError(createCodexModel(fixture.options, entry), code, status);

    const created = sampleEntry('custom-model');
    created.extra_field = { nested: [1, true, null] };
    await createCodexModel(fixture.options, created);
    const file = JSON.parse(await fs.readFile(path.join(fixture.codexHome, 'models.json'), 'utf8'));
    assert.deepEqual(file.models.map(model => model.slug), ['deepseek-flash', 'custom-model']);
    assert.deepEqual(file.models[1].extra_field, { nested: [1, true, null] });

    const backup = JSON.parse(await fs.readFile(path.join(fixture.directory, 'codex-models-backup.json'), 'utf8'));
    assert.equal(backup.models.length, 1);
    assert.equal(backup.models[0].slug, 'deepseek-flash');

    const entry = await getCodexModelEntry(fixture.options, 'catalog', 'custom-model');
    assert.equal(entry.extra_field.nested[1], true);
    entry.extra_field.nested[1] = false;
    const again = await getCodexModelEntry(fixture.options, 'catalog', 'custom-model');
    assert.equal(again.extra_field.nested[1], true);
    await assertProxyError(getCodexModelEntry(fixture.options, 'catalog', 'missing'), 'model_not_found', 404);
    await assertProxyError(getCodexModelEntry(fixture.options, 'other', 'custom-model'), 'invalid_source', 400);

    const updated = sampleEntry('custom-model');
    updated.display_name = 'Updated';
    updated.extra_field = created.extra_field;
    await updateCodexModel(fixture.options, 'custom-model', updated);
    assert.equal((await getCodexModelEntry(fixture.options, 'catalog', 'custom-model')).display_name, 'Updated');
    await assertProxyError(updateCodexModel(fixture.options, 'custom-model', sampleEntry('renamed')), 'invalid_model', 400);
    await assertProxyError(updateCodexModel(fixture.options, 'missing', sampleEntry('missing')), 'model_not_found', 404);

    await deleteCodexModel(fixture.options, 'custom-model');
    await assertProxyError(deleteCodexModel(fixture.options, 'custom-model'), 'model_not_found', 404);
    await assertProxyError(deleteCodexModel(fixture.options, 'deepseek-flash'), 'catalog_empty', 409);
    const remaining = JSON.parse(await fs.readFile(path.join(fixture.codexHome, 'models.json'), 'utf8'));
    assert.deepEqual(remaining.models.map(model => model.slug), ['deepseek-flash']);
});

test('builtin catalog is loaded from the configured Codex CLI with an empty probe home', async t => {
    if (process.platform === 'win32') return t.skip('fake CLI uses a POSIX shebang');
    const fixture = await setup(t, { config: 'model = "fake-one"\n' });
    const script = path.join(fixture.directory, 'fake-codex');
    await fs.writeFile(script, `#!/usr/bin/env node
const fs = require('fs');
if (process.env.CODEX_HOME && fs.existsSync(require('path').join(process.env.CODEX_HOME, 'config.toml'))) {
    console.error('probe CODEX_HOME is not empty');
    process.exit(1);
}
process.stdout.write(JSON.stringify([
    { slug: 'fake-one', display_name: 'Fake One', description: 'Fake builtin', context_window: 12345,
      nested: { values: ['a', 'b'] }, supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }] },
    { slug: 'fake-two', display_name: 'Fake Two' },
]));
`);
    await fs.chmod(script, 0o755);
    const previous = process.env.AUTH_SWITCHER_CODEX_CLI;
    process.env.AUTH_SWITCHER_CODEX_CLI = script;
    t.after(() => {
        if (previous === undefined) delete process.env.AUTH_SWITCHER_CODEX_CLI;
        else process.env.AUTH_SWITCHER_CODEX_CLI = previous;
    });
    const state = await codexModelsState(fixture.options);
    assert.equal(state.builtin.available, true, JSON.stringify(state.builtin));
    assert.equal(state.builtin.cli, script);
    assert.equal(state.builtin.count, 2);
    assert.deepEqual(state.builtin.models.map(model => model.slug), ['fake-one', 'fake-two']);
    assert.equal(state.builtin.models[0].context_window, 12345);
    assert.equal(state.builtin.models[0].display_name, 'Fake One');
    const entry = await getCodexModelEntry(fixture.options, 'builtin', 'fake-one');
    assert.deepEqual(entry.nested, { values: ['a', 'b'] });
    assert.deepEqual(entry.supported_reasoning_levels, [{ effort: 'low', description: 'Fast' }]);
    await assertProxyError(getCodexModelEntry(fixture.options, 'builtin', 'missing'), 'model_not_found', 404);
});

test('WorkBuddy model templates copy WorkBuddy metadata onto a Codex entry skeleton', async t => {
    const fixture = await setup(t, { config: 'model = "deepseek-flash"\nmodel_catalog_json = "models.json"\n', catalog: { models: [sampleEntry()] } });
    const state = await codexModelsState(fixture.options);
    assert.equal(state.workbuddy.count, 21);
    assert.deepEqual(state.workbuddy.models.slice(0, 3).map(model => model.slug), ['fast-model', 'balanced-model', 'deep-model']);
    assert.ok(state.workbuddy.models.some(model => model.slug === 'mimo-v2.6-pro'));
    const entry = await getCodexModelEntry(fixture.options, 'workbuddy', 'minimax-m4');
    assert.equal(entry.slug, 'minimax-m4');
    assert.equal(entry.display_name, 'MiniMax-M4');
    assert.equal(entry.context_window, 300000);
    assert.equal(entry.max_context_window, 1000000);
    assert.equal(entry.default_reasoning_level, 'high');
    assert.deepEqual(entry.supported_reasoning_levels.map(level => level.effort), ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(entry.input_modalities, ['text', 'image']);
    assert.equal(entry.supports_parallel_tool_calls, true);
    assert.equal(entry.base_instructions, 'You are a test model.');
    assert.match(entry.description, /MiniMax/);
    const hy4 = await getCodexModelEntry(fixture.options, 'workbuddy', 'hy4flash-free');
    assert.equal(hy4.max_context_window, 960000);
    assert.deepEqual(hy4.supported_reasoning_levels.map(level => level.effort), ['high']);
    await assertProxyError(getCodexModelEntry(fixture.options, 'workbuddy', 'missing-model'), 'model_not_found', 404);

    if (process.platform === 'win32') return;
    const auto = await setup(t, { config: 'model = "fake-one"\n' });
    const script = path.join(auto.directory, 'fake-codex');
    await fs.writeFile(script, `#!/usr/bin/env node
process.stdout.write(JSON.stringify([
    { slug: 'fake-one', display_name: 'Fake One', base_instructions: 'Builtin base instructions', model_messages: { instructions_template: 'Builtin template' } },
]));
`);
    await fs.chmod(script, 0o755);
    const previous = process.env.AUTH_SWITCHER_CODEX_CLI;
    process.env.AUTH_SWITCHER_CODEX_CLI = script;
    t.after(() => {
        if (previous === undefined) delete process.env.AUTH_SWITCHER_CODEX_CLI;
        else process.env.AUTH_SWITCHER_CODEX_CLI = previous;
    });
    const fallback = await getCodexModelEntry(auto.options, 'workbuddy', 'glm-5.4');
    assert.equal(fallback.base_instructions, 'Builtin base instructions');
    assert.equal(fallback.display_name, 'GLM-5.4');
});

test('LAN web exposes codex model routes with structured errors', async t => {
    const f = await webFixture();
    t.after(() => f.close());
    const json = async (route, body) => {
        const response = await f.request(route, body);
        return { response, data: await response.json() };
    };
    let { response, data } = await json('/api/codex-models');
    assert.equal(response.status, 200);
    assert.equal(data.mode, 'auto');
    assert.equal(data.model, 'gpt-6.2-sol');
    assert.equal(data.catalog.path, path.join(f.codexHome, 'models.json'));

    ({ response, data } = await json('/api/codex-models', { action: 'switch-model', model: 'gpt-6.3-astra' }));
    assert.equal(response.status, 200);
    assert.equal(data.model, 'gpt-6.3-astra');

    ({ response, data } = await json('/api/codex-models', { action: 'create-model', entry: sampleEntry('web-model') }));
    assert.equal(response.status, 200);
    assert.equal(data.catalog.count, 1);

    ({ response, data } = await json('/api/codex-models', { action: 'set-mode', mode: 'custom' }));
    assert.equal(response.status, 200);
    assert.equal(data.mode, 'custom');
    assert.equal(data.catalogSpec, path.join(f.codexHome, 'models.json'));

    ({ response, data } = await json('/api/codex-models', { action: 'entry', source: 'catalog', slug: 'web-model' }));
    assert.equal(response.status, 200);
    assert.equal(data.entry.display_name, 'DeepSeek Flash');

    ({ response, data } = await json('/api/codex-models', { action: 'delete-model', slug: 'web-model' }));
    assert.equal(response.status, 409);
    assert.equal(data.code, 'catalog_empty');

    ({ response, data } = await json('/api/codex-models', { action: 'unknown' }));
    assert.equal(response.status, 400);
    assert.equal(data.code, 'invalid_action');

    ({ response, data } = await json('/api/codex-models', { action: 'switch-model', model: 'bad slug' }));
    assert.equal(response.status, 400);
    assert.equal(data.code, 'invalid_model_slug');
});

// ---- 前端渲染与 Web 桥接 ----

function createFakeNode(tag) {
    const node = {
        tagName: String(tag || 'div').toUpperCase(), children: [], parentElement: null, dataset: {}, attributes: {},
        className: '', _text: '', hidden: false, disabled: false, readOnly: false, type: '', listeners: {},
        classList: {
            toggle(name, force) {
                const names = new Set(node.className.split(/\s+/).filter(Boolean));
                if (force === undefined ? names.has(name) : !force) names.delete(name); else names.add(name);
                node.className = [...names].join(' ');
            },
        },
        append(...children) {
            for (const child of children) {
                if (child.parentElement) child.parentElement.children = child.parentElement.children.filter(item => item !== child);
                child.parentElement = this;
                this.children.push(child);
            }
        },
        prepend(...children) { this.children.unshift(...children); for (const child of children) child.parentElement = this; },
        replaceChildren(...children) {
            for (const child of this.children) child.parentElement = null;
            this.children = [];
            this.append(...children);
        },
        setAttribute(name, value) { this.attributes[name] = String(value); if (name === 'id') this.id = String(value); },
        getAttribute(name) { return this.attributes[name] ?? null; },
        addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); },
        dispatch(type, event = {}) {
            const payload = { target: this, currentTarget: this, preventDefault() {}, ...event };
            for (const listener of this.listeners[type] || []) listener(payload);
        },
        click() { if (!this.disabled) this.dispatch('click'); },
        focus() {},
        setCustomValidity(message) { this.validationMessage = String(message); },
        showModal() { this.open = true; },
        close() { this.open = false; this.dispatch('close'); },
        get textContent() { return this.children.length ? this.children.map(child => child.textContent).join('') : this._text; },
        set textContent(value) { this.children = []; this._text = String(value); },
        get value() { return this._value ?? ''; },
        set value(next) { this._value = String(next); },
    };
    return node;
}
function walk(node) {
    return [node, ...node.children.flatMap(child => walk(child))];
}
function createFakeDom() {
    const byId = new Map();
    const element = (tag, className = '', text) => {
        const node = createFakeNode(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    };
    const ensure = id => {
        if (!byId.has(id)) { const node = element('div'); node.id = id; byId.set(id, node); }
        return byId.get(id);
    };
    const document = {
        createElement: tag => createFakeNode(tag),
        querySelector(selector) {
            if (selector.startsWith('#') && !selector.includes(' ')) return ensure(selector.slice(1));
            if (selector === '#codex-model-fields [data-path="slug"] input') {
                const field = walk(ensure('codex-model-fields')).find(node => node.dataset.path === 'slug');
                return field ? walk(field).find(node => node.tagName === 'INPUT') || null : null;
            }
            return null;
        },
        querySelectorAll() { return []; },
    };
    return { document, element, byId, ensure };
}

test('model dialog renders recursive structured fields and syncs the read-only JSON preview', async () => {
    const source = await fs.readFile(new URL('../electron/renderer.js', import.meta.url), 'utf8');
    const block = source.slice(source.indexOf('// ===== Codex 模型管理 ====='), source.indexOf('bindCodexModels();'));
    const dom = createFakeDom();
    const context = vm.createContext({
        document: dom.document, element: dom.element, tr: value => value,
        message: () => {}, call: async () => ({}), confirm: () => true,
    });
    vm.runInContext(block, context);
    const draft = {
        slug: 'demo-model', display_name: 'Demo', context_window: 1000, supports_parallel_tool_calls: true,
        tool_mode: 'code_mode_only', availability_nux: null, upgrade: { migration_markdown: 'moved' },
        input_modalities: ['text', 'image'],
        supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }],
        truncation_policy: { mode: 'tokens', limit: 1000 },
        model_messages: { instructions_template: 'Hello', approvals: { on_request: null } },
        unknown_list: [],
    };
    vm.runInContext(`codexModelDraft = ${JSON.stringify(draft)}; codexModelEditing = null; renderCodexModelFields();`, context);
    const host = dom.byId.get('codex-model-fields');
    const preview = () => dom.byId.get('codex-model-json-preview').textContent;
    const findField = path => walk(host).find(node => node.dataset.path === path);
    const findInput = (path, tag = 'INPUT') => walk(findField(path)).find(node => node.tagName === tag);

    assert.match(preview(), /"slug": "demo-model"/);
    const slugInput = findInput('slug');
    assert.equal(slugInput.readOnly, false);
    assert.equal(slugInput.required, true);
    const display = findInput('display_name');
    assert.equal(display.value, 'Demo');
    const bool = findInput('supports_parallel_tool_calls');
    assert.equal(bool.type, 'checkbox');
    assert.equal(bool.checked, true);
    const number = findInput('context_window');
    assert.equal(number.type, 'number');
    assert.equal(number.value, '1000');
    assert.equal(findInput('model_messages.instructions_template', 'TEXTAREA').value, 'Hello');
    assert.equal(findInput('input_modalities', 'TEXTAREA').value, 'text\nimage');
    assert.equal(findInput('supported_reasoning_levels[0].effort').value, 'low');
    assert.equal(findInput('availability_nux').checked, true);
    assert.equal(findInput('upgrade.migration_markdown').value, 'moved');
    assert.equal(findField('unknown_list') != null, true);

    // 单行文本编辑只更新草稿与只读 JSON 预览，不重绘表单。
    display.value = 'Renamed';
    display.dispatch('input');
    assert.match(preview(), /"display_name": "Renamed"/);
    assert.equal(findInput('display_name'), display);

    // 非空的 nullable 对象可通过摘要中的复选框置为 null，再切回空对象。
    let upgradeToggle = walk(host).find(node => node.tagName === 'INPUT' && node.attributes['aria-label'] === 'upgrade null');
    assert.equal(upgradeToggle.checked, false);
    upgradeToggle.checked = true;
    upgradeToggle.dispatch('change');
    assert.match(preview(), /"upgrade": null/);
    upgradeToggle = walk(host).find(node => node.tagName === 'INPUT' && node.attributes['aria-label'] === 'upgrade null');
    assert.equal(upgradeToggle.checked, true);
    upgradeToggle.checked = false;
    upgradeToggle.dispatch('change');
    assert.match(preview(), /"upgrade": \{\}/);

    // 可空字段切换为 null 后重绘，并保持与预览一致。
    const toolMode = findField('tool_mode');
    const toolModeToggle = walk(toolMode).find(node => node.tagName === 'INPUT' && node.type === 'checkbox');
    toolModeToggle.checked = true;
    toolModeToggle.dispatch('change');
    assert.match(preview(), /"tool_mode": null/);
    assert.ok(walk(findField('tool_mode')).some(node => node.className === 'model-null-value'));

    // 对象数组可添加、删除条目。
    const arrayField = findField('supported_reasoning_levels');
    walk(arrayField).find(node => node.className.includes('model-array-add')).click();
    assert.equal(JSON.parse(preview()).supported_reasoning_levels.length, 2);
    const secondEffort = findInput('supported_reasoning_levels[1].effort');
    secondEffort.value = 'high';
    secondEffort.dispatch('input');
    assert.equal(JSON.parse(preview()).supported_reasoning_levels[1].effort, 'high');
    walk(findField('supported_reasoning_levels')).find(node => node.className.includes('model-array-remove')).click();
    assert.equal(JSON.parse(preview()).supported_reasoning_levels.length, 1);
    assert.equal(JSON.parse(preview()).supported_reasoning_levels[0].effort, 'high');

    // 字符串数组使用每行一项的文本域。
    const modalities = findField('input_modalities');
    const modalitiesArea = walk(modalities).find(node => node.tagName === 'TEXTAREA');
    modalitiesArea.value = 'text\naudio\n';
    modalitiesArea.dispatch('input');
    assert.deepEqual(JSON.parse(preview()).input_modalities, ['text', 'audio']);

    // 数字输入无效时不写入草稿，并标记校验状态。
    number.value = 'abc';
    number.dispatch('input');
    assert.equal(JSON.parse(preview()).context_window, 1000);
    assert.match(number.className, /invalid/);
    number.value = '2048';
    number.dispatch('input');
    assert.equal(JSON.parse(preview()).context_window, 2048);
    assert.ok(!number.className.includes('invalid'));
});

test('model list renders actions for each mode and dispatches switch, mode, delete and manual actions', async () => {
    const source = await fs.readFile(new URL('../electron/renderer.js', import.meta.url), 'utf8');
    const block = source.slice(source.indexOf('// ===== Codex 模型管理 ====='), source.indexOf('bindCodexModels();'));
    const dom = createFakeDom();
    const modeButtons = [
        Object.assign(dom.element('button'), { dataset: { modelMode: 'custom' } }),
        Object.assign(dom.element('button'), { dataset: { modelMode: 'auto' } }),
    ];
    dom.document.querySelectorAll = selector => selector === '#codex-model-mode button' ? modeButtons : [];
    const calls = [], messages = [], confirms = [];
    let nextState;
    const context = vm.createContext({
        document: dom.document, element: dom.element, tr: value => value,
        call: async (action, input) => { calls.push([action, input]); return nextState; },
        message: (text, error) => messages.push([text, Boolean(error)]),
        confirm: text => { confirms.push(text); return true; },
    });
    vm.runInContext(block, context);
    const customState = {
        configExists: true, model: 'demo', mode: 'custom',
        catalog: { enabled: true, valid: true, path: '/tmp/models.json', error: null, count: 2, models: [
            { slug: 'demo', display_name: 'Demo', context_window: 1000, tool_mode: 'code_mode_only' },
            { slug: 'other', display_name: 'Other', context_window: 2000, default_reasoning_level: 'high' },
        ] },
        builtin: { available: true, count: 1, error: null, models: [{ slug: 'gpt', display_name: 'GPT' }] },
    };
    vm.runInContext(`codexModelState = ${JSON.stringify(customState)}; codexModelsBusy = false; renderCodexModels();`, context);
    const list = dom.byId.get('codex-model-list');
    assert.equal(modeButtons[0].attributes['aria-pressed'], 'true');
    assert.equal(modeButtons[1].attributes['aria-pressed'], 'false');
    assert.equal(dom.byId.get('add-codex-model').disabled, false);
    assert.match(dom.byId.get('codex-models-status').textContent, /\/tmp\/models\.json/);
    assert.match(dom.byId.get('codex-models-status').textContent, /2/);
    assert.equal(dom.byId.get('codex-model-manual').hidden, true);
    assert.equal(list.children.length, 2);
    const cards = [...list.children];
    assert.match(cards[0].className, /active/);
    const firstButtons = walk(cards[0]).filter(node => node.tagName === 'BUTTON');
    assert.deepEqual(firstButtons.map(node => node.textContent), ['编辑', '删除', '当前模型']);
    assert.equal(firstButtons[2].disabled, true);
    const secondButtons = walk(cards[1]).filter(node => node.tagName === 'BUTTON');
    assert.deepEqual(secondButtons.map(node => node.textContent), ['编辑', '删除', '设为当前模型']);

    nextState = { ...customState, model: 'other' };
    await context.switchCodexModel('other');
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), ['codexModels', { action: 'switch-model', model: 'other' }]);
    assert.match(messages.at(-1)[0], /已切换 Codex 模型为 other/);
    assert.equal(vm.runInContext('codexModelState.model', context), 'other');

    nextState = { ...customState, mode: 'auto' };
    await context.changeCodexModelMode('auto');
    assert.match(confirms.at(-1), /移除 model_catalog_json/);
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), ['codexModels', { action: 'set-mode', mode: 'auto' }]);
    assert.match(messages.at(-1)[0], /自动模式/);

    nextState = { ...customState, catalog: { ...customState.catalog, count: 1, models: [customState.catalog.models[1]] } };
    await context.deleteCodexModel('demo');
    assert.match(confirms.at(-1), /删除模型 demo？/);
    assert.match(confirms.at(-1), /当前使用的模型/);
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), ['codexModels', { action: 'delete-model', slug: 'demo' }]);
    assert.match(messages.at(-1)[0], /已删除模型 demo/);

    // 自动模式且 CLI 不可用时展示手动输入入口。
    const autoUnavailable = {
        configExists: true, model: 'gpt-6.2-sol', mode: 'auto',
        catalog: { enabled: false, valid: false, path: '/tmp/models.json', error: 'catalog_missing', count: 0, models: [] },
        builtin: { available: false, count: 0, error: 'codex_cli_unavailable', cli: null, models: [] },
    };
    vm.runInContext(`codexModelState = ${JSON.stringify(autoUnavailable)}; codexModelsBusy = false; renderCodexModels();`, context);
    assert.equal(modeButtons[1].attributes['aria-pressed'], 'true');
    assert.equal(dom.byId.get('add-codex-model').disabled, true);
    const manual = dom.byId.get('codex-model-manual');
    assert.equal(manual.hidden, false);
    assert.equal(dom.byId.get('codex-model-manual-input').disabled, false);
    assert.match(dom.byId.get('codex-model-list').textContent, /无法自动获取/);
    const manualInput = dom.byId.get('codex-model-manual-input');
    manualInput.value = '  my-model  ';
    nextState = { ...autoUnavailable, model: 'my-model' };
    await context.applyManualCodexModel();
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), ['codexModels', { action: 'switch-model', model: 'my-model' }]);
    assert.equal(manualInput.value, '');
    assert.match(messages.at(-1)[0], /已切换 Codex 模型为 my-model/);

    manualInput.value = '   ';
    const before = calls.length;
    await context.applyManualCodexModel();
    assert.equal(calls.length, before);
    assert.match(messages.at(-1)[0], /请输入模型名称/);
    assert.equal(messages.at(-1)[1], true);

    // 模式切换确认被取消时不发送请求。
    vm.runInContext(`codexModelState = ${JSON.stringify(customState)}; codexModelsBusy = false; renderCodexModels();`, context);
    context.confirm = text => { confirms.push(text); return false; };
    const beforeCancel = calls.length;
    await context.changeCodexModelMode('auto');
    assert.equal(calls.length, beforeCancel);
    assert.equal(confirms.length, 3);
});

test('web bridge sends codex model state as GET and actions as POST', async () => {
    const source = await fs.readFile(new URL('../proxy/web-bridge.js', import.meta.url), 'utf8');
    const requests = [];
    const context = vm.createContext({ window: {}, URLSearchParams, fetch: async (url, options) => {
        requests.push({ url, ...options });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
    } });
    vm.runInContext(source.slice(0, source.indexOf('    let directoryOpen')) + '\n})();', context);
    const api = context.window.authSwitcher;
    const state = await api.call('codexModels');
    assert.equal(requests[0].url, '/api/codex-models');
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].body, undefined);
    assert.equal(state.ok, true);
    await api.call('codexModels', { action: 'switch-model', model: 'gpt-6.2-sol' });
    assert.equal(requests[1].url, '/api/codex-models');
    assert.equal(requests[1].method, 'POST');
    assert.deepEqual(JSON.parse(requests[1].body), { action: 'switch-model', model: 'gpt-6.2-sol' });
    const failing = vm.createContext({ window: {}, URLSearchParams, fetch: async () => ({
        ok: false, status: 409, json: async () => ({ error: '模型目录至少需要保留 1 个模型（Codex 不接受空目录）。', code: 'catalog_empty' }),
    }) });
    vm.runInContext(source.slice(0, source.indexOf('    let directoryOpen')) + '\n})();', failing);
    const result = await failing.window.authSwitcher.call('codexModels', { action: 'delete-model', slug: 'x' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'catalog_empty');
    assert.match(result.error, /至少需要保留 1 个模型/);
});

test('i18n translates codex model UI, confirmations and server validation messages', async () => {
    const source = await fs.readFile(new URL('../electron/i18n.js', import.meta.url), 'utf8');
    const context = vm.createContext({
        window: {}, localStorage: { getItem: () => null, setItem() {} },
        document: { addEventListener() {}, documentElement: {}, querySelector: () => null, querySelectorAll: () => [], body: {} },
        CustomEvent: class {}, NodeFilter: { SHOW_TEXT: 4 },
    });
    vm.runInContext(source, context);
    const t = context.window.i18n.t;
    assert.equal(t('当前模型：'), 'Current model: ');
    assert.equal(t('新增模型'), 'Add model');
    assert.equal(t('只读 JSON 预览'), 'Read-only JSON preview');
    assert.equal(t('已切换 Codex 模型为 deepseek-flash，请重启 Codex 或新建会话生效。'),
        'Switched Codex model to deepseek-flash. Restart Codex or start a new session to apply.');
    assert.equal(t('已新增模型 demo。'), 'Added model demo.');
    assert.equal(t('已保存模型 demo。'), 'Saved model demo.');
    assert.equal(t('删除模型 demo？'), 'Delete model demo?');
    assert.equal(t('字段 context_window 必须是有限数字。'), 'Field context_window must be a finite number.');
    assert.equal(t('字段 tool_mode 必须是字符串或 null。'), 'Field tool_mode must be a string or null.');
    assert.equal(t('模型目录 JSON 语法无效，未做修改。'), 'The model catalog JSON is invalid; no changes were made.');
    assert.equal(t('同名模型 slug 已存在，请更换。'), 'A model with the same slug already exists. Choose another.');
    assert.equal(t('切换为自定义模型目录会把 model_catalog_json 写回 config.toml，并让 Codex 读取：/tmp/models.json。继续？'),
        'Switching to the custom model catalog writes model_catalog_json back to config.toml and makes Codex read: /tmp/models.json. Continue?');
});
