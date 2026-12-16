import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountScheduler, normalizeSchedulingSettings, retryAfterMs } from '../proxy/scheduler.mjs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGateway } from '../proxy/server.mjs';

test('scheduler keeps each account under configured 80 percent limits and reserves concurrency atomically', async () => {
    const scheduler = new AccountScheduler();
    const settings = normalizeSchedulingSettings({ threshold_percent: 80, queue_wait_ms: 0, accounts: {
        a: { rpm: 3, tpm: 100, concurrency: 1 }, b: { rpm: 3, tpm: 100, concurrency: 1 }
    } });
    const first = await scheduler.acquire(['a', 'b'], 50, settings);
    assert.equal(first.name, 'a');
    const second = await scheduler.acquire(['a', 'b'], 50, settings);
    assert.equal(second.name, 'b');
    const third = await scheduler.acquire(['a', 'b'], 50, settings);
    assert.equal(third, null);
    first.release(40);
    second.release(50);
    const fourth = await scheduler.acquire(['a', 'b'], 1, settings);
    assert.ok(fourth);
    fourth.release(1);
});

test('scheduler cools down rate limited accounts and parses Retry-After', async () => {
    const scheduler = new AccountScheduler();
    const settings = { queue_wait_ms: 0, accounts: { a: { rpm: 10 }, b: { rpm: 10 } } };
    const lease = await scheduler.acquire(['a', 'b'], 1, settings);
    scheduler.rateLimited(lease.name, 60_000);
    lease.release(1);
    const next = await scheduler.acquire(['a', 'b'], 1, settings);
    assert.equal(next.name, lease.name === 'a' ? 'b' : 'a');
    next.release(1);
    assert.equal(retryAfterMs({ headers: { get: () => '2' } }), 2000);
    assert.equal(normalizeSchedulingSettings({ accounts: { a: { rpm: -1, tpm: 12.5 } } }).accounts.a.rpm, 0);
    assert.equal(normalizeSchedulingSettings({ keep_alive: true }).keep_alive, true);
});

test('gateway routes a new request to another account after the first account reaches 80 percent RPM', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'scheduler-gateway-'));
    const auth = path.join(root, 'accounts');
    await mkdir(auth);
    await writeFile(path.join(auth, 'a.json'), JSON.stringify({ OPENAI_API_KEY: 'a' }));
    await writeFile(path.join(auth, 'b.json'), JSON.stringify({ OPENAI_API_KEY: 'b' }));
    await writeFile(path.join(root, 'proxy.json'), JSON.stringify({ key: 'local', port: 0, enabled: true,
        auth_directory: auth, selected_file: 'a.json', capacity_retry: { enabled: false },
        priority: { enabled: true, order: ['a.json', 'b.json'], disabled: [] },
        scheduling: { enabled: true, threshold_percent: 80, queue_wait_ms: 0,
            accounts: { 'a.json': { rpm: 1 }, 'b.json': { rpm: 1 } } } }));
    const attempts = [];
    const gateway = await createGateway(root, { fetchUpstream: async (_url, input) => {
        attempts.push(input.headers.Authorization.slice(7));
        return new Response(JSON.stringify({ id: 'ok', output: [] }), { headers: { 'content-type': 'application/json' } });
    } });
    try {
        const url = `http://127.0.0.1:${gateway.server.address().port}/v1/responses`;
        for (let index = 0; index < 2; index++) {
            const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' },
                body: JSON.stringify({ model: 'test', input: 'hi' }) });
            assert.equal(response.status, 200);
        }
        assert.deepEqual(attempts, ['a', 'b']);
    } finally {
        await gateway.close();
        await rm(root, { recursive: true, force: true });
    }
});
