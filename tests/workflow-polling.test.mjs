import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createWorkflowPoller, readStatus } from "../lib/workflow-polling.ts";

const job = (promptId, status = "scheduled") => ({ promptId, status, completed: false });
const flush = () => new Promise(resolve => setImmediate(resolve));

function request(t, replies) {
    const delays = [];
    const calls = [];
    const controller = new AbortController();
    t.mock.method(globalThis, "fetch", async (url, options) => {
        calls.push([url, options.method ?? "GET"]);
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        return new Response("[]", typeof reply === "number" ? {status: reply} : reply);
    });
    const run = () => readStatus("https://api.test/workflow/infer/", async () => "token",
        controller.signal, async ms => { delays.push(ms); });
    return { run, calls, delays, controller };
}

test("permanent errors including the previous 409 stop immediately", async t => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
        const { run, calls, delays } = request(t, [status]);
        await assert.rejects(run(), { status });
        assert.equal(calls.length, 1);
        assert.deepEqual(delays, []);
        t.mock.restoreAll();
    }
});

test("transient errors share exactly three jittered retries and only use GET", async t => {
    const { run, calls, delays } = request(t, [new TypeError("offline"), 502, 503, 504, 200]);
    await assert.rejects(run(), {status: 504});
    assert.equal(calls.length, 4);
    assert.ok(calls.every(([,method]) => method === "GET"));
    assert.equal(delays.length, 3);
    delays.forEach((ms, i) => assert.ok(ms >= 500 * 2 ** i && ms <= 1000 * 2 ** i));
});

test("Retry-After in seconds and HTTP dates sets a minimum wait", async t => {
    const { run, delays } = request(t, [
        {status: 429, headers: {"Retry-After": "10"}},
        {status: 503, headers: {"Retry-After": new Date(Date.now() + 20000).toUTCString()}},
        200,
    ]);
    assert.deepEqual(await run(), []);
    assert.equal(delays[0], 10000);
    assert.ok(delays[1] >= 18000);
});

function fixture(t, read) {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const updates = [];
    const poller = createWorkflowPoller(read, update => updates.push(update));
    t.after(() => poller.dispose());
    return {poller, updates};
}

test("only confirmed, distinct, still-active jobs survive a partial batch", async t => {
    const requests = [];
    const { poller, updates } = fixture(t, async ids => {
        requests.push(ids);
        return [job("running"), job("done", "success"), job("failed", "failed_to_start"), job("cancel", "cancelled")];
    });
    poller.track([job("running"), job("running"), job(""), job("done"), job("failed"), job("cancel"), job("missing")]);
    await flush();
    assert.deepEqual(requests, [["running","done","failed","cancel","missing"]]);
    assert.deepEqual(updates.at(-1).running.map(w => w.promptId), ["running"]);
    assert.deepEqual(updates.at(-1).completed.map(w => w.promptId), ["done", "failed", "cancel"]);
    assert.equal(updates.at(-1).unavailable, 1);
    t.mock.timers.tick(15000);
    await flush();
    assert.deepEqual(requests[1], ["running"]);
});

test("new work, socket completion and cleanup cannot overlap or revive an old read", async t => {
    const calls = [];
    const { poller, updates } = fixture(t, (ids, signal) =>
        new Promise(resolve => calls.push({ ids, signal, resolve })));
    poller.track([job("first")]);
    poller.track([job("second")]);
    t.mock.timers.tick(60000);
    assert.equal(calls.length, 1);
    poller.remove("first");
    calls[0].resolve([job("first")]);
    await flush();
    t.mock.timers.tick(15000);
    assert.deepEqual(calls[1].ids, ["second"]);
    poller.dispose();
    assert.equal(calls[1].signal.aborted, true);
    const count = updates.length;
    calls[1].resolve([job("second", "success")]);
    await flush();
    assert.equal(updates.length, count);
});

test("a failed batch is retired and no background timer retries it", async t => {
    const calls = [];
    const {poller, updates} = fixture(t, async ids => {
        calls.push(ids);
        throw new Error("stopped");
    });
    poller.track([job("lost")]);
    await flush();
    t.mock.timers.tick(60000);
    assert.equal(calls.length, 1);
    assert.deepEqual(updates.at(-1).running, []);
    assert.ok(updates.at(-1).error);
});
test("a late running snapshot cannot restore a retired job", async t => {
    const calls = [];
    const { poller, updates } = fixture(t, async ids => {
        calls.push(ids);
        return [];
    });
    poller.track([job("unavailable")]);
    await flush();
    poller.track([job("unavailable")]);
    assert.deepEqual(updates.at(-1).running, []);
    assert.equal(calls.length, 1);
});

test("a job stuck active has a finite polling budget", async t => {
    let calls = 0;
    const { poller, updates } = fixture(t, async () => {
        calls++;
        return [job("stuck", "initializing")];
    });
    poller.track([job("stuck")]);
    for (let i = 0; i < 245; i++) {
        await flush();
        t.mock.timers.tick(15000);
    }
    assert.equal(calls, 240);
    assert.deepEqual(updates.at(-1).running, []);
    assert.deepEqual(updates.at(-1).completed, []);
});

test("aborting the last active prompt cancels its retry", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, {status: 503}));
    const poller = createWorkflowPoller(
        (_, signal) => readStatus("https://api.test/status", async () => "token", signal),
        () => {},
    );
    poller.track([job("cancelled")]);
    await flush();
    poller.remove("cancelled");
    t.mock.timers.tick(30000);
    await flush();
    assert.equal(fetch.mock.callCount(), 1);
    poller.dispose();
});
