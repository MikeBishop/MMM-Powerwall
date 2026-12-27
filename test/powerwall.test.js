const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { Powerwall } = require("../powerwall");

const PASSWORD = "mock-password";
const DATA = {
	"/api/meters/aggregates": { solar: { instant_power: 1234 } },
	"/api/system_status/soe": { percentage: 52.5 },
	"/api/system_status/grid_status": { grid_status: "SystemGridConnected" },
	"/api/operation": { real_mode: "self_consumption", backup_reserve_percent: 24 }
};

// Generated for each run, so that no private key is kept in the repository
const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "powerwall-test-"));
execFileSync("openssl", [
	"req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=mock-powerwall",
	"-keyout", path.join(certDir, "key.pem"), "-out", path.join(certDir, "cert.pem")
], { stdio: "ignore" });
const tls = {
	key: fs.readFileSync(path.join(certDir, "key.pem")),
	cert: fs.readFileSync(path.join(certDir, "cert.pem"))
};
fs.rmSync(certDir, { recursive: true });

let server, powerwall, session, requests, events, override;

function reply(res, status, body, headers = {}) {
	res.writeHead(status, { "Content-Type": "application/json", ...headers });
	res.end(JSON.stringify(body));
}

function defaultHandler(req, res) {
	if (req.url === "/api/login/Basic") {
		if (JSON.parse(req.body).password !== PASSWORD) {
			return reply(res, 401, { code: 401, error: "bad credentials" });
		}
		session++;
		return reply(res, 200, {}, {
			"Set-Cookie": [`AuthCookie=auth${session}; Path=/`, `UserRecord=user${session}; Path=/`]
		});
	}
	const cookies = (req.headers.cookie || "").split("; ");
	if (!cookies.includes(`AuthCookie=auth${session}`) || !cookies.includes(`UserRecord=user${session}`)) {
		return reply(res, 401, { code: 401, error: "not logged in" });
	}
	reply(res, 200, DATA[req.url]);
}

beforeEach(async () => {
	session = 0;
	requests = [];
	events = [];
	override = null;
	server = https.createServer(tls, async (req, res) => {
		req.body = "";
		for await (const chunk of req) {
			req.body += chunk;
		}
		requests.push(req);
		if (!override?.(req, res)) {
			defaultHandler(req, res);
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	powerwall = new Powerwall("127.0.0.1:" + server.address().port);
	for (const name of ["login", "error", "aggregates", "soe", "grid", "operation"]) {
		powerwall.on(name, value => events.push([name, value]));
	}
});

afterEach(() => {
	server.closeAllConnections();
	server.close();
});

const named = name => events.filter(([n]) => n === name).map(([, value]) => value);
const logins = () => requests.filter(r => r.url === "/api/login/Basic");

// Let real network activity proceed while setTimeout is mocked
async function until(condition) {
	const deadline = Date.now() + 3000;
	while (!condition()) {
		assert.ok(Date.now() < deadline, "condition not met in time");
		await new Promise(resolve => setImmediate(resolve));
	}
}

const mockTimers = t => t.mock.timers.enable({ apis: ["setTimeout"] });

test("logs in with JSON and uses the cookies for all four requests", async t => {
	mockTimers(t);
	await powerwall.login(PASSWORD);
	await powerwall.update(0);

	assert.equal(logins()[0].method, "POST");
	assert.match(logins()[0].headers["content-type"], /^application\/json/);
	assert.deepEqual(JSON.parse(logins()[0].body), {
		username: "customer", password: PASSWORD, force_sm_off: false
	});
	assert.deepEqual(events, [
		["login", undefined],
		["aggregates", DATA["/api/meters/aggregates"]],
		["soe", 50],
		["grid", "SystemGridConnected"],
		["operation", DATA["/api/operation"]]
	]);
});

test("a wrong password reports an error and leaves the session unauthenticated", async t => {
	mockTimers(t);
	await powerwall.login("wrong");
	assert.equal(powerwall.authenticated, false);
	assert.equal(named("error").length, 1);
	assert.match(named("error")[0], /^login failed: .*401/);
	assert.equal(logins().length, 1);
});

for (const status of [401, 403]) {
	test(`a session rejected with ${status} logs in again and recovers`, async t => {
		mockTimers(t);
		await powerwall.login(PASSWORD);
		override = (req, res) => {
			if (session === 1 && req.url !== "/api/login/Basic") {
				reply(res, status, {});
				return true;
			}
		};
		const update = powerwall.update(0);
		await until(() => powerwall.loginTask);
		t.mock.timers.tick(30000);
		await update;
		assert.equal(logins().length, 2);
		assert.deepEqual(named("error"), []);
		assert.deepEqual(named("grid"), ["SystemGridConnected"]);
	});
}

test("a later request failing first is still reported normally", async t => {
	mockTimers(t);
	await powerwall.login(PASSWORD);
	let held;
	override = (req, res) => {
		if (req.url === "/api/meters/aggregates") {
			held = res;
			return true;
		}
		if (req.url === "/api/system_status/soe") {
			reply(res, 500, {});
			return true;
		}
	};
	const update = powerwall.update(0);
	await until(() => held && requests.length === 5);
	const start = Date.now();
	await until(() => Date.now() - start > 200);
	reply(held, 200, DATA["/api/meters/aggregates"]);
	await update;
	assert.equal(named("error").length, 1);
	assert.match(named("error")[0], /^soe failed: .*500/);
	assert.equal(named("aggregates").length, 1);
});

const dataRequests = () => requests.length - logins().length;

test("an update within the interval sends the cached values without new requests", async t => {
	mockTimers(t);
	await powerwall.login(PASSWORD);
	await powerwall.update(60000);
	assert.equal(dataRequests(), 4);
	const first = events.splice(0).filter(([name]) => name !== "login");

	await powerwall.update(60000);
	assert.equal(dataRequests(), 4);
	assert.deepEqual(events, first);

	await powerwall.update(0);
	assert.equal(dataRequests(), 8);
});

test("a partly failed update is not cached", async t => {
	mockTimers(t);
	await powerwall.login(PASSWORD);
	override = (req, res) => {
		if (req.url === "/api/system_status/soe") {
			reply(res, 500, {});
			return true;
		}
	};
	await powerwall.update(60000);
	assert.equal(named("aggregates").length, 1);
	assert.deepEqual(named("soe"), []);

	override = null;
	await powerwall.update(60000);
	assert.equal(dataRequests(), 8);
	assert.deepEqual(named("soe"), [50]);
});

test("a 429 on login waits 30 seconds before retrying", async t => {
	mockTimers(t);
	override = (req, res) => {
		if (logins().length === 1) {
			reply(res, 429, {});
			return true;
		}
	};
	const initialDelay = powerwall.delayTask;
	const login = powerwall.login(PASSWORD);
	await until(() => powerwall.delayTask !== initialDelay);
	t.mock.timers.tick(29999);
	const start = Date.now();
	await until(() => Date.now() - start > 200);
	assert.equal(logins().length, 1);
	t.mock.timers.tick(1);
	await login;
	assert.equal(logins().length, 2);
	assert.equal(powerwall.authenticated, true);
	assert.deepEqual(named("error"), []);
});

for (const [name, stall] of [
	["no response", () => { }],
	["a response that stalls partway", res => {
		res.writeHead(200, { "Content-Length": 100 });
		res.write("{");
	}]
]) {
	test(`${name} times out after 5 seconds and later recovers`, async () => {
		override = (req, res) => {
			stall(res);
			return true;
		};
		const start = Date.now();
		await powerwall.login(PASSWORD);
		const elapsed = Date.now() - start;
		assert.ok(elapsed > 4900 && elapsed < 6000, `took ${elapsed} ms`);
		assert.match(named("error")[0], /^login failed: .*timeout/);

		override = null;
		// The next attempt waits 30 seconds; that delay is covered above
		powerwall.delayTask = Promise.resolve();
		await powerwall.login(PASSWORD);
		assert.equal(powerwall.authenticated, true);
	});
}

test("a dropped connection is reported as an error", async t => {
	mockTimers(t);
	override = (req, res) => {
		res.writeHead(200, { "Content-Length": 100 });
		res.write("{", () => res.destroy());
		return true;
	};
	await powerwall.login(PASSWORD);
	assert.match(named("error")[0], /^login failed: /);
	assert.equal(powerwall.authenticated, false);
});
