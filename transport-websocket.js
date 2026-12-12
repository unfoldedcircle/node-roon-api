"use strict";

const log = require('./loggers.js');

// force polyfill websockets in Node to support Node 22+
if (typeof(window) == "undefined" || typeof(WebSocket) == "undefined") global.WebSocket = require('ws');

function Transport(ip, port) {
    this.host = ip;
    this.port = port;

    this.interval = null;
    this.is_alive = null;

    this.ws = new WebSocket("ws://" + ip + ":" + port + "/api");
    if (typeof (window) != "undefined") {
        this.ws.binaryType = 'arraybuffer';
    }

    this.ws.on('pong', () => this.is_alive = true);
    this.ws.onopen = () => {
        this.is_alive = true;
        this.interval = setInterval(() => {
            if (!this.ws) {
                this.close();
                return;
            }
            if (this.is_alive === false) {
                log.warn(`Roon API Connection to ${this.host}:${this.port} closed due to missed heartbeat`);
                return this.ws.terminate();
            }
            this.is_alive = false;
            this.ws.ping();
        }, 10000)

        this.onopen();
    };

    this.ws.onclose = () => {
        this.is_alive = false;
        clearInterval(this.interval);
        this.interval = null;
        this.close();
    };

    this.ws.onerror = (err) => {
        this.onerror(err);
    }

    this.ws.onmessage = (event) => {
        if (!this.moo) {
            return;
        }
        const msg = this.moo.parse(event.data);
        if (!msg) {
            this.close();
            return;
        }
        this.onmessage(msg);
    };
}

Transport.prototype.send = function (buf) {
    if (!this.ws) {
        this.close();
        return false;
    }
    this.ws.send(buf, {binary: true, mask: true});
    return true;
};

Transport.prototype.close = function () {
    if (this.ws) {
        clearInterval(this.interval);
        this.ws.close();
        this.ws = undefined;
    }

    // Also notify for connections that failed before opening, so discovery can
    // remove the cached connection and retry when the network is available.
    if (!this._onclosecalled) {
        this._onclosecalled = true;
        this.onclose();
    }

    if (this.moo) {
        this.moo.clean_up();
        this.moo = undefined;
    }
};

Transport.prototype.onopen = function() { };
Transport.prototype.onclose = function() { };
Transport.prototype.onerror = function(err) { };
Transport.prototype.onmessage = function() { };

exports = module.exports = Transport;
