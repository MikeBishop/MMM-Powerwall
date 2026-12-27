const Https = require("node:https");
const unauthenticated_agent = new Https.Agent({
    rejectUnauthorized: false,
    keepAlive: true,
});
var toughcookie = require('tough-cookie');
var events = require('events');

const REQUEST_TIMEOUT = 5000;

// Resolves with { status, headers, data }. Rejects on timeouts, connection
// failures and non-2xx statuses; the last of these set e.response.
function request(method, url, headers, body) {
    return new Promise((resolve, reject) => {
        const req = Https.request(url, { method, headers, agent: unauthenticated_agent });
        // Covers the whole exchange, from connecting to the end of the body
        const timer = setTimeout(() => {
            reject(new Error("timeout of " + REQUEST_TIMEOUT + "ms exceeded"));
            req.destroy();
        }, REQUEST_TIMEOUT);
        const fail = e => {
            clearTimeout(timer);
            reject(e);
        };

        req.on("error", fail);
        req.on("response", res => {
            const chunks = [];
            res.on("error", fail);
            res.on("data", chunk => chunks.push(chunk));
            res.on("end", () => {
                clearTimeout(timer);
                let data = Buffer.concat(chunks).toString();
                try {
                    data = JSON.parse(data);
                }
                catch {
                    // Not JSON; leave it as text
                }

                const response = { status: res.statusCode, headers: res.headers, data };
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(response);
                }
                else {
                    const e = new Error("Request failed with status code " + res.statusCode);
                    e.response = response;
                    reject(e);
                }
            });
        });
        req.end(body);
    });
}

module.exports = {
    Powerwall: class extends events.EventEmitter {
        constructor(host) {
            super();
            this.urlBase = "https://" + host;
            this.jar = new toughcookie.CookieJar();
            this.authenticated = false;
            this.lastUpdate = 0;
            this.history = {};
            this.password = null;
            this.cookieTimeout = 0;
            this.loginTask = null;
            this.delayTask = Promise.resolve();
            this.updateTask = null;
        }

        request(method, url, headers = {}, body) {
            this.jar.getCookies(url, {}, (err, cookies) => {
                if (!err && cookies.length)
                    headers.cookie = cookies.join('; ');
            });
            return request(method, url, headers, body);
        }

        login(password) {
            let self = this;
            if (!this.loginTask || this.password != password) {
                this.loginTask = this.loginInner(password).then(
                    () => {
                        self.loginTask = null;
                        self.delayTask = new Promise(resolve => setTimeout(resolve, 30000));
                    }
                );
            }
            else {
                this.emit("debug", "Login already in progress; deferring to that attempt");
            }
            return this.loginTask;
        }

        async loginInner(password) {
            const url = this.urlBase + '/api/login/Basic';
            let res;
            await this.delayTask;
            try {
                this.emit("debug", "Beginning login attempt");
                res = await this.request("POST", url,
                    { 'Content-Type': 'application/json' },
                    JSON.stringify({
                        username: "customer",
                        password: password,
                        "force_sm_off": false
                    })
                );
            }
            catch (e) {
                this.authenticated = false;
                this.password = null;
                if (e.response && e.response.status === 429) {
                    this.delayTask = new Promise(resolve => setTimeout(resolve, 30000));
                    return await this.loginInner(password);
                }
                return this.emit('error', 'login failed: ' + e.toString());
            }
            if (res.status === 200) {
                let foundCookie = false;
                if (res.headers['set-cookie'] instanceof Array) {
                    res.headers['set-cookie'].forEach(c => {
                        this.jar.setCookie(toughcookie.Cookie.parse(c), url, () => { });
                        foundCookie = true;
                    });
                }
                else {
                    this.emit("debug", "Login response Set-Cookie header is a " + typeof res.headers["set-cookie"]);
                }
                if (foundCookie) {
                    this.authenticated = true;
                    this.password = password;
                    this.cookieTimeout = Date.now() + (60 * 60 * 1000);
                    return this.emit('login');
                }
            }

            this.password = null;
            return this.emit("error", "login failed; " + JSON.stringify(res.headers));
        }

        update(interval) {
            if (!this.updateTask) {
                this.updateTask = this.updateInner(interval).then(
                    () => {
                        this.updateTask = null;
                    }
                );
            }
            else {
                this.emit("debug", "Update already in progress; deferring to that attempt");
            }
            return this.updateTask;
        }

        async updateInner(interval) {
            if (!this.authenticated && this.password) {
                await this.login(this.password);
            }
            if (!this.authenticated) {
                return this.emit('error', 'not authenticated');
            }

            let now = Date.now();
            if (now > this.cookieTimeout && this.password) {
                this.login(this.password)
            }

            const requestTypes = [
                ["aggregates", this.urlBase + '/api/meters/aggregates', result => result.data],
                ["soe", this.urlBase + "/api/system_status/soe", result => (result.data.percentage - 5) / .95],
                ["grid", this.urlBase + "/api/system_status/grid_status", result => result.data.grid_status],
                ["operation", this.urlBase + "/api/operation", result => result.data]
            ];

            if (now - this.lastUpdate < interval) {
                this.emit("debug", "Using cached data");
                for (const [name] of requestTypes) {
                    this.emit(name, this.history[name]);
                }
                return;
            }

            let requests = {};
            for (const [name, url] of requestTypes) {
                this.emit("debug", "Requesting " + name);
                requests[name] = this.request("GET", url);
                // Failures are handled below, but one may arrive before its turn
                requests[name].catch(() => { });
            }

            let needAuth = false;
            let complete = true;
            for (const [name, , mapping] of requestTypes) {
                try {
                    let result = await requests[name];
                    let data = mapping(result);
                    this.emit(name, data);
                    this.history[name] = data;
                }
                catch (e) {
                    complete = false;
                    if (e.response && [401, 403].includes(e.response.status) && this.password) {
                        needAuth = true;
                        this.authenticated = false;
                    }
                    else {
                        this.emit("error", name + " failed: " + e.toString());
                    }
                }
            }

            if (complete) {
                // The cached path emits all four values, so after a partial
                // failure the next update requests everything again.
                this.lastUpdate = now;
            }

            if (needAuth) {
                this.emit("debug", "Tokens rejected; need to log in again");
                await this.login(this.password);
                await this.updateInner(interval);
            }
        }
    }
}
