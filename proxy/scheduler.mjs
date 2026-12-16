const WINDOW_MS = 60_000;

export const defaultSchedulingSettings = Object.freeze({
    enabled: true,
    threshold_percent: 80,
    queue_wait_ms: 15_000,
    keep_alive: false,
    keep_alive_wait_ms: 10_000,
    accounts: {}
});

export function normalizeSchedulingSettings(value) {
    const source = value && typeof value === 'object' ? value : {};
    const threshold = Number(source.threshold_percent);
    const wait = Number(source.queue_wait_ms);
    const accounts = {};
    for (const [name, raw] of Object.entries(source.accounts && typeof source.accounts === 'object' ? source.accounts : {})) {
        if (typeof name !== 'string' || !name || !raw || typeof raw !== 'object') continue;
        accounts[name] = {
            rpm: Number.isSafeInteger(Number(raw.rpm)) ? Math.max(0, Number(raw.rpm)) : 0,
            tpm: Number.isSafeInteger(Number(raw.tpm)) ? Math.max(0, Number(raw.tpm)) : 0,
            concurrency: Number.isSafeInteger(Number(raw.concurrency)) ? Math.max(0, Number(raw.concurrency)) : 0,
            enabled: raw.enabled !== false
        };
    }
    return {
        enabled: source.enabled !== false,
        threshold_percent: Number.isFinite(threshold) ? Math.min(100, Math.max(1, threshold)) : 80,
        queue_wait_ms: Number.isFinite(wait) ? Math.min(60_000, Math.max(0, wait)) : 15_000,
        keep_alive: source.keep_alive === true,
        keep_alive_wait_ms: 10_000,
        accounts
    };
}

function estimateTokens(input) {
    if (!input) return 1_000;
    try { return Math.max(1_000, Math.ceil(JSON.stringify(input).length / 4)); }
    catch { return 1_000; }
}

export class AccountScheduler {
    constructor() { this.accounts = new Map(); }
    state(name) {
        let value = this.accounts.get(name);
        if (!value) { value = { identity: name, events: [], inFlight: 0, reservedTokens: 0, cooldownUntil: 0 }; this.accounts.set(name, value); }
        return value;
    }
    register(name, identity = name) { this.state(name).identity = identity; }
    prune(now = Date.now()) {
        for (const value of this.accounts.values()) value.events = value.events.filter(event => event.at > now - WINDOW_MS);
    }
    usage(name, now = Date.now()) {
        this.prune(now);
        const value = this.state(name);
        return { requests: value.events.reduce((sum, event) => sum + event.requests, 0),
            tokens: value.events.reduce((sum, event) => sum + event.tokens, 0),
            concurrency: value.inFlight, reservedTokens: value.reservedTokens,
            cooldownUntil: value.cooldownUntil };
    }
    eligible(name, config, estimate, now = Date.now()) {
        const limit = config.accounts[name] || {};
        if (limit.enabled === false) return false;
        const usage = this.usage(name, now);
        if (usage.cooldownUntil > now) return false;
        const threshold = config.threshold_percent / 100;
        // 小额度限制仍需至少放行一个请求，否则 RPM=1 会在首次请求前被拒绝。
        if (limit.rpm > 0 && usage.requests + 1 > Math.max(1, Math.ceil(limit.rpm * threshold))) return false;
        if (limit.tpm > 0 && usage.tokens + usage.reservedTokens + estimate > Math.max(estimate, limit.tpm * threshold)) return false;
        if (limit.concurrency > 0 && usage.concurrency >= limit.concurrency) return false;
        return true;
    }
    utilization(name, config, estimate, now = Date.now()) {
        const limit = config.accounts[name] || {};
        const usage = this.usage(name, now);
        return Math.max(limit.rpm ? usage.requests / limit.rpm : 0,
            limit.tpm ? (usage.tokens + usage.reservedTokens + estimate) / limit.tpm : 0,
            limit.concurrency ? usage.concurrency / limit.concurrency : 0);
    }
    async acquire(names, input, configValue, excluded = new Set(), signal, { ordered = false } = {}) {
        const config = normalizeSchedulingSettings(configValue);
        const estimate = typeof input === 'number' ? Math.max(1, input) : estimateTokens(input);
        if (!names.some(name => !excluded.has(name))) return null;
        const started = Date.now();
        while (true) {
            if (signal?.aborted) throw signal.reason || new Error('Request aborted.');
            const candidates = names.filter(name => !excluded.has(name) && (!config.enabled || this.eligible(name, config, estimate)));
            if (candidates.length) {
                const name = !ordered && candidates.some(candidate => {
                    const limit = config.accounts[candidate] || {};
                    return limit.rpm > 0 || limit.tpm > 0 || limit.concurrency > 0;
                }) ? candidates.sort((a, b) => this.utilization(a, config, estimate) - this.utilization(b, config, estimate))[0] : candidates[0];
                const value = this.state(name);
                value.inFlight++;
                value.reservedTokens += estimate;
                let released = false;
                return { name, estimate, release: (actual, count = true) => {
                    if (released) return;
                    released = true;
                    value.inFlight = Math.max(0, value.inFlight - 1);
                    value.reservedTokens = Math.max(0, value.reservedTokens - estimate);
                    if (count) {
                        const tokens = Number.isFinite(Number(actual)) ? Math.max(0, Number(actual)) : estimate;
                        value.events.push({ at: Date.now(), requests: 1, tokens });
                    }
                } };
            }
            if (Date.now() - started >= config.queue_wait_ms) return null;
            await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(25, config.queue_wait_ms - (Date.now() - started)))));
        }
    }
    rateLimited(name, retryAfterMs = 30_000) { this.state(name).cooldownUntil = Math.max(this.state(name).cooldownUntil, Date.now() + Math.min(300_000, Math.max(1_000, retryAfterMs))); }
}

export function retryAfterMs(response) {
    const value = response?.headers?.get?.('retry-after');
    if (!value) return 30_000;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return seconds * 1000;
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(1_000, date - Date.now()) : 30_000;
}
