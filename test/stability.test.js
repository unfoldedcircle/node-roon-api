/*
 * Regression tests for pairing with multiple cores, requests on a closed
 * transport and discovery start/stop races.
 * Copyright (c) 2026 Unfolded Circle ApS. Licensed under Apache-2.0.
 */
"use strict";

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Load the real library code with fake network transports; no Roon server or
// network access is required. Timers use the node:test virtual clock.
function loadModule(filename, overrides) {
    const file = path.resolve(__dirname, '..', filename);
    const localRequire = createRequire(file);
    const module = { exports: {} };
    const context = {
        module,
        exports: module.exports,
        require: name => name in overrides ? overrides[name] : localRequire(name),
        Buffer,
        setInterval,
        clearInterval,
        setTimeout,
        clearTimeout
    };
    context.global = context;
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    return module.exports;
}

function createWebSockets() {
    const sockets = [];
    class WebSocket extends EventEmitter {
        constructor() {
            super();
            sockets.push(this);
        }
        close() {}
        send() {}
        ping() {}
    }
    return { sockets, WebSocket };
}

function createSood() {
    const sood = new EventEmitter();
    sood.starts = [];
    sood.queries = 0;
    sood.start = cb => sood.starts.push(cb);
    sood.stop = () => {};
    sood.query = () => sood.queries++;
    return sood;
}

function createRoonApi(sood, opts) {
    const { WebSocket } = createWebSockets();
    const Transport = loadModule('transport-websocket.js', { ws: WebSocket });
    const RoonApi = loadModule('lib.js', {
        './transport-websocket.js': Transport,
        './sood.js': () => sood
    });
    return new RoonApi(Object.assign({
        extension_id: 'test.stability',
        display_name: 'Stability test',
        display_version: '1',
        publisher: 'Unfolded Circle',
        email: 'support@unfoldedcircle.com'
    }, opts));
}

function createPairingApi(state) {
    const events = [];
    const roon = createRoonApi(createSood(), {
        get_persisted_state: () => Object.assign({}, state),
        set_persisted_state: s => { Object.assign(state, s); },
        core_paired: core => events.push(['paired', core.core_id]),
        core_unpaired: core => events.push(['unpaired', core.core_id])
    });
    roon.init_services({});
    return { roon, events };
}

test('paired core is restored from the persisted state', () => {
    const state = { paired_core_id: 'core-B' };
    const { roon, events } = createPairingApi(state);
    const pairing = roon.pairing_service_1;
    const coreA = { core_id: 'core-A' };
    const coreB = { core_id: 'core-B' };

    // core A registers first after a restart: it must not take over the pairing
    pairing.found_core(coreA);
    assert.equal(roon.paired_core_id, 'core-B');
    assert.equal(state.paired_core_id, 'core-B');
    assert.equal(roon.is_paired, false);
    pairing.found_core(coreB);
    assert.equal(roon.is_paired, true);
    assert.deepEqual(events, [['paired', 'core-B']]);
});

test('only losing the paired core calls core_unpaired', () => {
    const { roon, events } = createPairingApi({ paired_core_id: 'core-B' });
    const pairing = roon.pairing_service_1;
    const coreA = { core_id: 'core-A' };
    const coreB = { core_id: 'core-B' };
    pairing.found_core(coreA);
    pairing.found_core(coreB);

    pairing.lost_core(coreA);
    assert.equal(roon.is_paired, true);
    assert.deepEqual(events, [['paired', 'core-B']]);

    pairing.lost_core(coreB);
    assert.equal(roon.is_paired, false);
    assert.deepEqual(events, [['paired', 'core-B'], ['unpaired', 'core-B']]);
});

test('single core without persisted pairing is paired and unpaired as before', () => {
    const state = {};
    const { roon, events } = createPairingApi(state);
    const pairing = roon.pairing_service_1;
    const core = { core_id: 'core-A' };

    pairing.found_core(core);
    assert.equal(state.paired_core_id, 'core-A');
    pairing.lost_core(core);
    pairing.found_core(core);
    assert.deepEqual(events, [['paired', 'core-A'], ['unpaired', 'core-A'], ['paired', 'core-A']]);
});

test('pair request switches from a restored core that is not connected', () => {
    const state = { paired_core_id: 'core-B' };
    const { roon, events } = createPairingApi(state);
    const coreA = { core_id: 'core-A' };
    roon.pairing_service_1.found_core(coreA);

    roon._service_request_handlers['com.roonlabs.pairing:1']({ msg: { name: 'pair' }, moo: { core: coreA } });
    assert.equal(roon.paired_core_id, 'core-A');
    assert.equal(state.paired_core_id, 'core-A');
    assert.deepEqual(events, [['paired', 'core-A']]);

    // switching back to core B unpairs the connected core A
    const coreB = { core_id: 'core-B' };
    roon.pairing_service_1.found_core(coreB);
    roon._service_request_handlers['com.roonlabs.pairing:1']({ msg: { name: 'pair' }, moo: { core: coreB } });
    assert.equal(roon.paired_core_id, 'core-B');
    assert.deepEqual(events, [['paired', 'core-A'], ['unpaired', 'core-A'], ['paired', 'core-B']]);
});

test('send_request on a closed transport reports a network error', () => {
    const { sockets, WebSocket } = createWebSockets();
    const Transport = loadModule('transport-websocket.js', { ws: WebSocket });
    const Moo = loadModule('moo.js', {});
    const moo = new Moo(new Transport('192.0.2.1', 9330));
    sockets[0].onopen();

    const pending = [];
    moo.send_request('com.roonlabs.test:1/pending', (...args) => pending.push(args));
    sockets[0].onclose();
    assert.deepEqual(pending, [[]], 'pending requests are called back on close');

    const results = [];
    moo.send_request('com.roonlabs.test:1/after_close', { a: 1 }, (...args) => results.push(args));
    moo.send_request('com.roonlabs.test:1/after_close', (...args) => results.push(args));
    assert.deepEqual(results, [[], []]);
    assert.deepEqual(Object.keys(moo.requests), []);
    assert.deepEqual(pending, [[]], 'earlier callbacks are not called again');

    // subscriptions map the missing message to "NetworkError"
    let subscribeError;
    moo._subscribe_helper('com.roonlabs.test:1', 'zones', err => subscribeError = err);
    assert.equal(subscribeError, 'NetworkError');

    // a request without callback must not throw
    moo.send_request('com.roonlabs.test:1/no_callback');
});

test('start_discovery twice before sood started creates one scan interval', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const sood = createSood();
    const roon = createRoonApi(sood);

    roon.start_discovery();
    roon.start_discovery();
    assert.equal(sood.starts.length, 1);
    sood.starts.forEach(cb => cb());
    assert.equal(sood.queries, 1);
    t.mock.timers.tick(10000);
    assert.equal(sood.queries, 2, 'one periodic scan per interval');

    roon.stop_discovery();
    const queries = sood.queries;
    t.mock.timers.tick(60000);
    assert.equal(sood.queries, queries, 'no scan interval may survive stop_discovery');

    // discovery can be started again afterwards
    roon.start_discovery();
    assert.equal(sood.starts.length, 2);
    sood.starts[1]();
    t.mock.timers.tick(10000);
    assert.equal(sood.queries, queries + 2);
    roon.stop_discovery();
});

test('stop_discovery before the sood start callback does not leave a scan interval', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const sood = createSood();
    const roon = createRoonApi(sood);

    roon.start_discovery();
    roon.stop_discovery();
    roon.start_discovery();
    assert.equal(sood.starts.length, 2);
    sood.starts.forEach(cb => cb());
    assert.equal(sood.queries, 1, 'only the start that was not stopped scans');

    roon.stop_discovery();
    t.mock.timers.tick(60000);
    assert.equal(sood.queries, 1);
});

test('sood retries the multicast membership when addMembership throws', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    let membershipError = Object.assign(new Error('addMembership EADDRNOTAVAIL'), { code: 'EADDRNOTAVAIL' });
    let memberships = 0;
    class Socket extends EventEmitter {
        bind(options, callback) { callback(); }
        setBroadcast() {}
        setMulticastTTL() {}
        addMembership() {
            if (membershipError) throw membershipError;
            memberships++;
        }
        close() { this.emit('close'); }
        send() {}
    }
    const createSood = loadModule('sood.js', {
        os: { networkInterfaces: () => ({ wlan0: [{ family: 'IPv4', address: '192.0.2.2', netmask: '255.255.255.0' }] }) },
        dgram: { createSocket: () => new Socket() }
    });
    const sood = createSood();
    t.after(() => sood.stop());

    assert.doesNotThrow(() => sood.start());
    assert.equal(sood._multicast['192.0.2.2'].recv_sock, undefined, 'failed socket is dropped');
    assert.ok(sood._multicast['192.0.2.2'].send_sock);

    membershipError = null;
    t.mock.timers.tick(5000);
    assert.ok(sood._multicast['192.0.2.2'].recv_sock, 'next interface poll recreates the socket');
    assert.equal(memberships, 1);
});
