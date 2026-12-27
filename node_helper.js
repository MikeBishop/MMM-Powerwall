/* MagicMirror²
 * Node Helper: MMM-Powerwall
 *
 * By Mike Bishop
 * MIT Licensed.
 */

const NodeHelper = require("node_helper");
const fs = require("fs").promises;
const powerwall = require("./powerwall");
const TeslaCompositor = require("./compositor");
const path = require("path");
const nunjucks = require("./../../node_modules/nunjucks");
const { check, validationResult } = require('express-validator');
const bodyParser = require('./../../node_modules/body-parser');
const mqtt = require("async-mqtt");
const http2 = require("http2");
const mutex = require("async-mutex").Mutex;

const OWNER_URL = "https://owner-api.teslamotors.com"
const FLEET_URLS = {
	NA: "https://fleet-api.prd.na.vn.cloud.tesla.com",
	EU: "https://fleet-api.prd.eu.vn.cloud.tesla.com",
	CN: "https://fleet-api.prd.cn.vn.cloud.tesla.cn"
}
// Owner API refresh tokens are JWTs from this issuer; Fleet ones are opaque
const OWNER_TOKEN_ISSUER = "https://auth.tesla.com/oauth2/v3"
const OWNER_AUTH_ORIGIN = "https://auth.tesla.com"
const OWNER_CLIENT_ID = "ownerapi"
const FLEET_AUTH_ORIGIN = "https://fleet-auth.prd.vn.cloud.tesla.com"

const MI_KM_FACTOR = 1.609344;
const BACKUP_REFRESH_MS = 6 * 60 * 60 * 1000;
// Tariffs change rarely; seasons are resolved by the frontend
const TARIFF_REFRESH_MS = 6 * 60 * 60 * 1000;
// How long after a day ends before its history is treated as final
const DAY_FINALIZE_GRACE_MS = 60 * 60 * 1000;
// Tesla's API tends to fail by hanging; give up rather than hold the
// notification's mutex forever.
const TESLA_TIMEOUT_MS = 30 * 1000;

module.exports = NodeHelper.create({

	start: async function () {
		this.messageMutex = {};
		this.twcStatus = {};
		this.twcVINs = {};
		this.chargeHistory = {};
		this.teslaApiAccounts = {};
		this.powerwallAccounts = {};
		this.energy = {};
		this.backup = {};
		this.tariff = {};
		this.selfConsumption = {};
		this.storm = {};
		this.vehicles = {};
		this.vehicleData = {};
		this.mqttClients = {};
		this.powerHistory = {};
		this.filenames = [];
		this.lastUpdate = 0;
		this.debug = false;
		this.clientID = null;
		this.thisConfigs = [];
		this.tokensUnsaved = false;
		this.tokenFile = path.resolve(__dirname + "/tokens.json");
		this.localPwFile = path.resolve(__dirname + "/localpw.json");
		this.template = null;

		await this.loadTranslation("en");
		await this.combineConfig();
		await this.configureAccounts();
		await this.createAuthPage();

	},

	// A JWT's claims, read without verifying the signature, or null if the
	// token is not a JWT.
	decodeToken: function (token) {
		try {
			let claims = JSON.parse(
				Buffer.from(token.split(".")[1], "base64url").toString());
			return (claims && typeof claims === "object") ? claims : null;
		}
		catch {
			return null;
		}
	},

	// Base URL for requests made with this access token. An Owner API token
	// can also carry ou_code, so aud is checked for owner-api first.
	apiBaseForToken: function (accessToken) {
		let claims = this.decodeToken(accessToken) || {};
		let aud = claims.aud || [];
		if (!Array.isArray(aud)) {
			aud = [aud];
		}
		aud = aud.map(String);
		if (aud.some(entry => entry.includes("owner-api"))) {
			return OWNER_URL;
		}
		if (FLEET_URLS[claims.ou_code]) {
			return FLEET_URLS[claims.ou_code];
		}
		return Object.values(FLEET_URLS).find(base =>
			aud.some(entry => entry.includes(new URL(base).host))) ||
			FLEET_URLS.NA;
	},

	apiBase: function (username) {
		let tokens = this.teslaApiAccounts[username];
		return this.apiBaseForToken(tokens && tokens.access_token);
	},

	isOwnerRefreshToken: function (token) {
		let claims = this.decodeToken(token);
		return !!claims && claims.iss === OWNER_TOKEN_ISSUER;
	},

	createAuthPage: async function () {
		this.expressApp.get("/MMM-Powerwall/auth", (req, res) => {
			res.send(
				nunjucks.render(__dirname + "/auth.njk", {
					translations: this.translation,
					errors: {},
					data: {},
					configUsers: Object.keys(this.teslaApiAccounts),
					configIPs: Object.keys(this.powerwallAccounts),
				})
			);
		});

		this.expressApp.use(bodyParser.urlencoded({ extended: false }));
		this.expressApp.post("/MMM-Powerwall/auth", [
			check("username")
				.isEmail()
				.withMessage(this.translation.needusername)
				.trim(),
			check("token")
				.notEmpty()
				.withMessage(this.translation.needtoken)
				.trim(),
			check("refresh_token")
				.optional({
					checkFalsy: true
				})
				.trim()
		], async (req, res) => {
			var errors = validationResult(req).mapped();

			if (Object.keys(errors).length == 0) {
				let username = req.body["username"];
				if (req.body["refresh_token"]) {
					try {
						// If we have a refresh token, refresh immediately
						// so we know the validity period.
						this.teslaApiAccounts[username] = await this.doTeslaApiTokenRefresh(req.body["refresh_token"]);
					}
					catch (error) {
						this.log(error)
						errors["refresh_token"] = {
							value: "",
							msg: this.translation.invalidtoken + error,
							param: "refresh_token",
							location: "refresh_token"
						};
					}
				}
				else {
					// Current token only
					this.teslaApiAccounts[username] = {
						access_token: req.body["token"],
						token_type: "bearer",
						expires_in: 3888000,
						created_at: Date.now() / 1000
					};
					let url = this.apiBase(username) + "/api/1/products";

					this.log("Checking token validity");
					let response = await this.doTeslaApi(url, username);
					if (!Array.isArray(response)) {
						errors["token"] = {
							value: "",
							msg: this.translation.invalidtoken,
							param: "token",
							location: "token"
						};

					}
				}
			}
			if (Object.keys(errors).length == 0) {
				// Successfully got token(s)
				await this.saveTokens();
				return res.redirect("../..");
			}
			else {
				return res.send(
					nunjucks.render(__dirname + "/auth.njk", {
						translations: this.translation,
						errors: errors,
						data: req.body,
						configUsers: Object.keys(this.teslaApiAccounts),
						configIPs: Object.keys(this.powerwallAccounts),
					}));
			}
		});

		this.expressApp.post("/MMM-Powerwall/authLocal", [
			check("password")
				.notEmpty()
				.withMessage(this.translation.needpassword)
				.trim()
		], async (req, res) => {
			var errors = validationResult(req).mapped();

			if (Object.keys(errors).length == 0) {
				let thisPowerwall = this.powerwallAccounts[req.body["ip"]];
				thisPowerwall.
					once("error", message => {
						errors.password = {
							value: "",
							msg: message,
							param: "password",
							location: "body"
						};
					}).
					once("login", async () => {
						let fileContents = {};
						try {
							fileContents = JSON.parse(
								await fs.readFile(this.localPwFile)
							);
						}
						catch {
							// No saved passwords yet. Parse errors can quote the
							// file's contents, so don't log them.
						}
						fileContents[req.body["ip"]] = req.body["password"];
						try {
							await fs.writeFile(this.localPwFile, JSON.stringify(fileContents));
						}
						catch (e) {
							this.log("Failed to save local Powerwall password: " + e);
						}
					});
				await thisPowerwall.login(req.body["password"]);
			}
			if (Object.keys(errors).length == 0) {
				return res.redirect("../..");
			}
			return res.send(
				nunjucks.render(__dirname + "/auth.njk", {
					translations: this.translation,
					errors: errors,
					data: req.body,
					configUsers: Object.keys(this.teslaApiAccounts),
					configIPs: Object.keys(this.powerwallAccounts),
				})
			);
		});

	},

	combineConfig: async function () {
		// function copied from MichMich (MIT)
		var defaults = require(__dirname + "/../../js/defaults.js");
		var configFilename = path.resolve(__dirname + "/../../config/config.js");
		if (typeof (global.configuration_file) !== "undefined") {
			configFilename = global.configuration_file;
		}

		try {
			var c = require(configFilename);
			var config = Object.assign({}, defaults, c);
			this.configOnHd = config;
			// Get the configuration for this module.
			if ("modules" in this.configOnHd) {
				this.thisConfigs = this.configOnHd.modules.
					filter(m => "config" in m && "module" in m && m.module === 'MMM-Powerwall').
					map(m => m.config);
			}
		} catch (e) {
			console.error("MMM-Powerwall WARNING! Could not load config file. Starting with default configuration. Error found: " + e);
			this.configOnHd = defaults;
		}

		this.debug = this.thisConfigs.some(config => config.debug);
		this.clientID = (this.thisConfigs.find(c => c.clientID) || {}).clientID;
		this.loadTranslation(this.configOnHd.language);
	},

	loadTranslation: async function (language) {
		var self = this;

		try {
			self.translation = Object.assign({}, self.translation, JSON.parse(
				await fs.readFile(
					path.resolve(__dirname + "/translations/" + language + ".json")
				)
			));
		}
		catch {
			// No translation for this language; keep what's already loaded
		}
	},

	configureAccounts: async function () {
		let fileContents = {};
		if (this.tokensUnsaved) {
			await this.saveTokens();
		}
		try {
			// If the save failed, the file holds superseded tokens
			if (!this.tokensUnsaved) {
				fileContents = JSON.parse(
					await fs.readFile(this.tokenFile)
				);
			}
		}
		catch {
			// No saved tokens yet; reported below. Parse errors can quote
			// the file's contents, so don't log them.
		}

		if (Object.keys(fileContents).length >= 1) {
			this.log("Read Tesla API tokens from file");

			this.teslaApiAccounts = {
				...this.teslaApiAccounts,
				...fileContents
			};
		}
		else if (!this.tokensUnsaved) {
			this.log("Token file is empty");
		}

		let self = this;
		this.thisConfigs.forEach(async config => {
			let username = config.teslaAPIUsername;

			if (!this.teslaApiAccounts[username]) {
				this.teslaApiAccounts[username] = null;
				this.log("Missing access tokens for " + username);
			}

			// Set up Teslamate MQTT connection associated with account
			if (username && !this.mqttClients[username] && config.teslamate) {
				let tm = config.teslamate;
				let namespace = "teslamate/" +
					(tm.namespace ? tm.namespace + "/" : "") +
					"cars/";
				this.mqttClients[username] = tm;
				try {
					var client = await mqtt.connectAsync(tm.url, tm.options);
					this.mqttClients[username].client = client;

					tm.vehicles = {};
					tm.detective = {};

					client.on("message", async (topic, message) => {
						if (topic.startsWith(namespace)) {
							message = message.toString();
							let [id, value] = topic.slice(namespace.length).split('/');
							this.log("Teslamate MQTT: " + [id, value, message].join(", "));

							if (id in tm.vehicles) {
								let vehicle = tm.vehicles[id];
								this.updateVehicleData(username, vehicle, value, message);
								if (value === "state") {
									await this.fillVehicleDataGaps(username, vehicle, message);
								}
							}
							else {
								if (!tm.detective[id]) {
									tm.detective[id] = {};
								}
								tm.detective[id][value] = message;
								this.matchTeslamateVehicles(username);
							}
						}
					});

					await client.subscribe(
						[
							"display_name",
							"state",
							"geofence",
							"latitude",
							"longitude",
							"shift_state",
							"speed",
							"odometer",
							"battery_level",
							"usable_battery_level",
							"plugged_in",
							"charge_limit_soc",
							"charger_voltage",
							"charger_actual_current",
							"time_to_full_charge",
							"sentry_mode",
							"model",
							"exterior_color",
							"wheel_type",
							"trim_badging",
						].map(topic => namespace + "+/" + topic),
						{
							rh: 1
						}
					);
				}
				catch (e) {
					this.log("Failed to subscribe to Teslamate events;" + e.toString());
				}
			}
		});

		await self.doTeslaApiTokenUpdate();

		for (const username in this.teslaApiAccounts) {
			if (this.checkTeslaCredentials(username)) {
				if (!this.vehicles[username]) {
					// See if there are any cars on the account.
					this.vehicles[username] = await this.doTeslaApiGetVehicleList(username);
				}
				// Retained Teslamate messages may have arrived before the list
				this.matchTeslamateVehicles(username);
			}
		}

		// Now do Powerwalls
		try {
			fileContents = JSON.parse(
				await fs.readFile(this.localPwFile)
			);
		}
		catch {
			fileContents = {};
		}

		let changed = false;
		for (const config of this.thisConfigs) {
			let powerwallIP = config.powerwallIP;
			let powerwallPassword = config.powerwallPassword || fileContents[powerwallIP];

			let thisPowerwall = this.powerwallAccounts[powerwallIP];
			if (!thisPowerwall) {
				thisPowerwall = new powerwall.Powerwall(powerwallIP);
				thisPowerwall.
					on("error", error => {
						self.log(powerwallIP + " error: " + error);
						if (!thisPowerwall.authenticated) {
							self.sendSocketNotification("ReconfigurePowerwall", {
								ip: powerwallIP,
							});
						}
					}).
					on("debug", msg => {
						self.log(powerwallIP + ": " + msg);
					}).
					on("login", () => {
						this.log("Successfully logged into " + powerwallIP);
						self.sendSocketNotification("PowerwallConfigured", {
							ip: powerwallIP,
						});
					}).
					on("aggregates", aggregates => {
						self.sendSocketNotification("Aggregates", {
							ip: powerwallIP,
							aggregates: aggregates
						});
					}).
					on("soe", soe => {
						self.sendSocketNotification("SOE", {
							ip: powerwallIP,
							soe: soe
						});
					}).
					on("grid", grid => {
						self.sendSocketNotification("GridStatus", {
							ip: powerwallIP,
							gridStatus: grid
						});
					}).
					on("operation", operation => {
						self.sendSocketNotification("Operation", {
							ip: powerwallIP,
							mode: operation.real_mode,
							reserve: Math.max(
								Math.round((operation.backup_reserve_percent - 5) / .95),
								0
							)
						});
					});
				this.powerwallAccounts[powerwallIP] = thisPowerwall;
			}

			if (!thisPowerwall.authenticated && powerwallPassword) {
				await thisPowerwall.login(powerwallPassword);
				if (thisPowerwall.authenticated && fileContents[powerwallIP] != powerwallPassword) {
					fileContents[powerwallIP] = powerwallPassword;
					changed = true;
				}
			}

			if (!thisPowerwall.authenticated) {
				self.sendSocketNotification("ReconfigurePowerwall", {
					ip: powerwallIP,
				});
			}
		}

		if (changed) {
			try {
				await fs.writeFile(this.localPwFile, JSON.stringify(fileContents));
			}
			catch (e) {
				this.log("Failed to save local Powerwall passwords: " + e);
			}
		}
	},

	matchTeslamateVehicles: function (username) {
		let tm = this.mqttClients[username];
		let vehicles = this.vehicles[username];
		if (!tm || !tm.detective || !Array.isArray(vehicles)) {
			return;
		}

		for (const id in tm.detective) {
			let seen = tm.detective[id];
			if (!seen.display_name) {
				continue;
			}
			// Odometer (km) confirms the match when both sides have one;
			// otherwise a unique name is enough.
			let named = vehicles.filter(v => v.display_name == seen.display_name);
			let vehicle = named.length == 1 &&
				(named[0].odometer == null || seen.odometer == null) ?
				named[0] :
				named.find(v => v.odometer != null && seen.odometer != null &&
					Math.abs(v.odometer - seen.odometer) < Math.min(100, .01 * v.odometer));
			if (!vehicle) {
				continue;
			}

			this.log("Teslamate car " + id + " is " + vehicle.display_name);
			this.seedVehicleCache(username, vehicle);
			tm.vehicles[id] = vehicle;
			delete tm.detective[id];
			for (const topic in seen) {
				this.updateVehicleData(username, vehicle, topic, seen[topic]);
			}
			this.fillVehicleDataGaps(username, vehicle, seen.state);
		}
	},

	seedVehicleCache: function (username, vehicle) {
		this.initializeCache(this.vehicleData, username, vehicle.id);
		let entry = this.vehicleData[username][vehicle.id];
		if (!entry.lastResult) {
			// Skeleton for Teslamate to fill in; avoids waking the car
			entry.lastResult = {
				vin: vehicle.vin,
				drive_state: {},
				charge_state: {},
				vehicle_state: {},
				vehicle_config: {},
				gui_settings: {
					gui_distance_units: this.configOnHd.units === "imperial" ? "mi/hr" : "km/hr"
				}
			};
			vehicle.needsApiData = true;
		}
	},

	// Teslamate doesn't publish display units or option codes. Fetch them
	// once while the car is awake anyway, rather than waking it.
	fillVehicleDataGaps: async function (username, vehicle, state) {
		const AWAKE_STATES = ["online", "charging", "driving"];
		const RETRY_MS = 30 * 60 * 1000;
		if (!vehicle.needsApiData || vehicle.fetchingApiData ||
			!AWAKE_STATES.includes(state) ||
			(vehicle.lastApiAttempt && vehicle.lastApiAttempt + RETRY_MS > Date.now())) {
			return;
		}

		vehicle.fetchingApiData = true;
		vehicle.lastApiAttempt = Date.now();
		try {
			let url = this.apiBase(username) + "/api/1/vehicles/" + vehicle.id +
				"/vehicle_data?endpoints=gui_settings%3Bvehicle_config";
			let data = await this.doTeslaApi(url, username);
			if (data && data.gui_settings && data.vehicle_config) {
				let cached = this.vehicleData[username][vehicle.id].lastResult;
				cached.gui_settings = data.gui_settings;
				Object.assign(cached.vehicle_config, data.vehicle_config);
				cached.option_codes = data.option_codes;
				vehicle.needsApiData = false;
				this.sendVehicleData(username, vehicle.id, "mqtt", cached);
			}
		}
		finally {
			vehicle.fetchingApiData = false;
		}
	},

	updateVehicleData: function (username, vehicle, mqttTopic, mqttMessage) {

		let cached = this.vehicleData[username][vehicle.id].lastResult
		this.vehicleData[username][vehicle.id].lastUpdate = Date.now();
		const transform = {
			"plugged_in": (plugged_in) => [
				["charging_state", plugged_in === "true" ?
					(cached.charge_state.time_to_full_charge &&
						(cached.charge_state.time_to_full_charge > 0)
					) ?
						"Charging" : "Not Charging" :
					"Disconnected"
				],
				["plugged_in", plugged_in === "true"]
			],
			"speed": (speed_in_kph) => [
				["speed", speed_in_kph / MI_KM_FACTOR],
				[speed_in_kph > 0 ? "charging_state" : "skip_me", "Disconnected"]
			],
			"state": (state) => [
				["state", state],
				state === "charging" ?
					["charging_state", "Charging"] :
					("plugged_in" in cached.charge_state ?
						cached.charge_state.plugged_in :
						cached.charge_state.charging_state != "Disconnected") ?
						["charging_state", "Not Charging"] :
						["charging_state", "Disconnected"]
			],
			"time_to_full_charge": (time) => [
				["time_to_full_charge", time],
				["charging_state",
					(time && (time > 0)) ? "Charging" :
						cached.charge_state.charging_state]
			],
			"sentry_mode": (sentry) => [
				["sentry_mode", sentry === "true"]
			],
			"model": (model) => [
				["car_type", model.toLowerCase() === "cybertruck" ?
					"cybertruck" : "model" + model.toLowerCase()]
			],
		};
		const map = {
			"geofence": [],
			"state": [],
			"latitude": ["drive_state"],
			"longitude": ["drive_state"],
			"shift_state": ["drive_state"],
			"speed": ["drive_state"],
			"battery_level": ["charge_state"],
			"usable_battery_level": ["charge_state"],
			"charge_limit_soc": ["charge_state"],
			"charger_voltage": ["charge_state"],
			"charger_actual_current": ["charge_state"],
			"time_to_full_charge": ["charge_state"],
			"charging_state": ["charge_state"],
			"plugged_in": ["charge_state"],
			"sentry_mode": ["vehicle_state"],
			"car_type": ["vehicle_config"],
			"exterior_color": ["vehicle_config"],
			"wheel_type": ["vehicle_config"],
			"trim_badging": ["vehicle_config"]
		};

		var updates;
		if (mqttTopic in transform) {
			updates = transform[mqttTopic](mqttMessage);
		}
		else {
			updates = [[mqttTopic, mqttMessage]];
		}

		for (const [topic, message] of updates) {
			if (topic in map) {
				let path = map[topic];
				let node = cached;
				while (path.length > 0 && node) {
					node = node[path.shift()];
				}
				if (node[topic] != message) {
					node[topic] = message;
					let self = this;
					if (!vehicle.timeout) {
						vehicle.timeout = setTimeout(() => {
							vehicle.timeout = null;
							self.sendVehicleData(
								username, vehicle.id, "mqtt",
								self.vehicleData[username][vehicle.id].lastResult
							);
						}, 1000);
					}
				}
			}
		}
	},

	// Override socketNotificationReceived method.

	/* socketNotificationReceived(notification, payload)
	 * This method is called when a socket notification arrives.
	 *
	 * argument notification string - The identifier of the noitication.
	 * argument payload mixed - The payload of the notification.
	 */
	socketNotificationReceived: async function (notification, payload) {
		let self = this;
		if (!this.messageMutex[notification]) {
			this.messageMutex[notification] = new mutex();
		}
		await this.messageMutex[notification].runExclusive(
			async () => await self.socketNotificationReceivedInner(notification, payload)
		);
	},

	socketNotificationReceivedInner: async function (notification, payload) {
		const self = this;

		this.log(notification + JSON.stringify(payload));
		if (notification === "Configure-TeslaAPI") {
			let username = payload.teslaAPIUsername;
			let siteID = payload.siteID;
			await this.configureAccounts();

			if (username && this.checkTeslaCredentials(username)) {
				if (!siteID) {
					this.log("Attempting to infer siteID");
					siteID = await this.inferSiteID(username);
					this.log("Found siteID " + siteID);
				}

				let timezone = null;
				let siteInfo = await this.doTeslaApiGetSiteInfo(username, siteID);
				if (siteInfo) {
					timezone = siteInfo.installation_time_zone
				}

				this.sendSocketNotification("TeslaAPIConfigured", {
					username: username,
					siteID: siteID,
					timezone: timezone,
					vehicles: this.vehicles[username]
				});

			}
		}
		else if (notification === "UpdateLocal") {
			let ip = payload.powerwallIP;
			if (ip in this.powerwallAccounts) {
				let pwPromise = this.powerwallAccounts[ip].update(payload.updateInterval);

				ip = payload.twcManagerIP;
				let port = payload.twcManagerPort;
				if (ip) {
					this.initializeCache(this.twcStatus, ip);
					this.initializeCache(this.twcVINs, ip);
					if (this.twcStatus[ip].lastUpdate + (payload.updateInterval || 0) < Date.now()) {
						await self.updateTWCManager(ip, port);
					}
					else {
						this.sendSocketNotification("ChargeStatus", {
							ip: ip,
							status: this.twcStatus[ip].lastResult,
							vins: this.twcVINs[ip].lastResult
						});
					}
				}
				await pwPromise;
			}
		}
		else if (notification === "UpdateStormWatch") {
			let username = payload.username;
			let siteID = payload.siteID;

			if (username && !this.checkTeslaCredentials(username)) {
				return;
			}

			if (siteID) {
				this.initializeCache(this.storm, username, siteID);
			}
			else {
				return;
			}

			if (this.storm[username][siteID].lastUpdate + payload.updateInterval < Date.now()) {
				await self.doTeslaApiGetStormWatch(username, siteID);
			}
			else {
				this.sendSocketNotification("StormWatch", {
					username: username,
					siteID: siteID,
					storm: this.storm[username][siteID].lastResult.storm_mode_active
				});
			}
		}
		else if (notification === "UpdateEnergy") {
			let username = payload.username;
			let siteID = payload.siteID;

			if (username && !this.checkTeslaCredentials(username)) {
				return;
			}

			if (!siteID) {
				return;
			}

			for (const date of payload.dates) {
				let dateKey = this.localDateKey(date);
				this.initializeCache(this.energy, username, siteID, dateKey);
				let cached = this.energy[username][siteID][dateKey];

				if (this.needsRefresh(cached, payload.updateInterval, date)) {
					await self.doTeslaApiGetEnergy(username, siteID, date);
				}
				else {
					this.sendSocketNotification("EnergyData", {
						username: username,
						siteID: siteID,
						energy: cached.lastResult
					});
				}
			}
		}
		else if (notification === "UpdateSelfConsumption") {
			let username = payload.username;
			let siteID = payload.siteID;

			if (username && !this.checkTeslaCredentials(username)) {
				return;
			}

			if (!siteID) {
				return;
			}

			for (const date of payload.dates) {
				let dateKey = this.localDateKey(date);
				this.initializeCache(this.selfConsumption, username, siteID, dateKey);
				let cached = this.selfConsumption[username][siteID][dateKey];

				if (this.needsRefresh(cached, payload.updateInterval, date)) {
					await self.doTeslaApiGetSelfConsumption(username, siteID, date);
				}
				else {
					this.sendSocketNotification("SelfConsumption", {
						username: username,
						siteID: siteID,
						selfConsumption: cached.lastResult
					});
				}
			}
		}
		else if (notification === "UpdatePowerHistory") {
			let username = payload.username;
			let siteID = payload.siteID;

			if (username && !this.checkTeslaCredentials(username)) {
				return;
			}

			if (siteID) {
				this.initializeCache(this.powerHistory, username, siteID);
				this.initializeCache(this.backup, username, siteID);
				this.initializeCache(this.tariff, username, siteID);
			}
			else {
				return;
			}

			if (this.powerHistory[username][siteID].lastUpdate + payload.updateInterval < Date.now()) {
				await self.doTeslaApiGetPowerHistory(username, siteID);
			}
			else {
				this.sendSocketNotification("PowerHistory", {
					username: username,
					siteID: siteID,
					powerHistory: this.powerHistory[username][siteID].lastResult
				});
			}
			// Outages are rare; only poll often while the frontend has
			// seen one locally that the cloud hasn't reported yet.
			let backupInterval = payload.outagePending ?
				payload.updateInterval : BACKUP_REFRESH_MS;
			if (this.backup[username][siteID].lastUpdate + backupInterval < Date.now()) {
				await self.doTeslaApiGetBackupHistory(username, siteID);
			}
			else {
				this.sendSocketNotification("Backup", {
					username: username,
					siteID: siteID,
					backup: this.backup[username][siteID].lastResult
				});
			}

			if (this.tariff[username][siteID].lastUpdate + TARIFF_REFRESH_MS < Date.now()) {
				await self.doTeslaApiGetTariff(username, siteID);
			}
			else {
				this.sendTariff(username, siteID);
			}

		}
		else if (notification === "UpdateChargeHistory") {
			let twcManagerIP = payload.twcManagerIP;
			let twcManagerPort = payload.twcManagerPort;

			this.initializeCache(this.chargeHistory, twcManagerIP);

			if (this.chargeHistory[twcManagerIP].lastUpdate + payload.updateInterval < Date.now()) {
				await self.updateTWCHistory(twcManagerIP, twcManagerPort);
			}
			else {
				this.sendSocketNotification("ChargeHistory", {
					twcManagerIP: twcManagerIP,
					chargeHistory: this.chargeHistory[twcManagerIP].lastResult
				});
			}
		}
		else if (notification === "UpdateVehicleData") {
			let username = payload.username;
			let vehicleID = payload.vehicleID;

			if (username && !this.checkTeslaCredentials(username)) {
				return;
			}

			if (vehicleID) {
				this.initializeCache(this.vehicleData, username, vehicleID);
			}
			else {
				return;
			}

			// Teslamate pushes changes over MQTT; silence means nothing changed,
			// not that the cache is stale.
			let useCache = this.isTrackedByTeslamate(username, vehicleID) ||
				!(this.vehicleData[username][vehicleID].lastUpdate + payload.updateInterval
					<= Date.now());
			await this.doTeslaApiGetVehicleData(username, vehicleID, useCache);
		}
	},

	isTrackedByTeslamate: function (username, vehicleID) {
		let tm = this.mqttClients[username];
		if (!tm || !tm.client || !tm.client.connected || !tm.vehicles) {
			return false;
		}
		return Object.values(tm.vehicles).some(vehicle => vehicle.id == vehicleID);
	},

	checkTeslaCredentials: function (username) {
		if (!this.teslaApiAccounts[username] || this.teslaApiAccounts[username].refresh_failures > 3) {
			this.sendSocketNotification("ReconfigureTeslaAPI", {
				teslaAPIUsername: username
			});
			return false;
		}
		else {
			return true;
		}
	},

	initializeCache: function (node, ...rest) {
		let lastKey = rest.pop();
		for (let key of rest) {
			if (!node[key]) {
				node[key] = {};
			}
			node = node[key];
		}
		if (!node[lastKey]) {
			node[lastKey] = {
				lastUpdate: 0,
				lastResult: null
			};
		}
	},

	updateCache: function (data, node, keys, time = null, target = "lastResult") {
		if (!time) {
			time = Date.now();
		}
		if (keys && !Array.isArray(keys)) {
			keys = [keys];
		}
		let lastKey = keys.pop();
		for (let key of keys) {
			node = node[key];
		}
		node[lastKey].lastUpdate = time;
		node[lastKey][target] = data;
	},

	doTeslaApiGetStormWatch: async function (username, siteID) {
		if (username && siteID) {
			let url = this.apiBase(username) + "/api/1/energy_sites/" + siteID + "/live_status";
			let cloudStatus = await this.doTeslaApi(url, username, null, siteID, this.storm);

			if (cloudStatus) {
				this.sendSocketNotification("StormWatch", {
					username: username,
					siteID: siteID,
					storm: cloudStatus.storm_mode_active
				});
			}
		}
	},

	doTeslaApiGetSiteInfo: function (username, siteID) {
		if (username && siteID) {
			let url = this.apiBase(username) + "/api/1/energy_sites/" + siteID + "/site_info";
			return this.doTeslaApi(url, username);
		}
	},

	updateTWCManager: async function (twcManagerIP, twcManagerPort) {
		let url = "http://" + twcManagerIP + ":" + twcManagerPort + "/api/getStatus";
		let success = true;
		let now = Date.now();

		try {
			var result = await fetch(url);
		}
		catch (e) {
			this.logFetchError(url, e);
			success = false;
		}

		if (success && result.ok) {
			var status = await result.json();
			var vins = [];
			if (status.carsCharging > 0) {
				url = "http://" + twcManagerIP + ":" + twcManagerPort + "/api/getSlaveTWCs";

				try {
					let vinResult = await fetch(url);
					if (vinResult.ok) {
						let slaves = await vinResult.json();
						for (let slaveID in slaves) {
							let slave = slaves[slaveID];
							if (slave.currentVIN) {
								vins.push(slave.currentVIN);
							}
						}
					}
				}
				catch (e) {
					// The status is still useful without the VINs
					this.logFetchError(url, e);
				}
			}

			// Cache results
			this.updateCache(status, this.twcStatus, twcManagerIP, now);
			this.updateCache(vins, this.twcVINs, twcManagerIP, now);

			// Send notification
			this.sendSocketNotification("ChargeStatus", {
				ip: twcManagerIP,
				status: status,
				vins: vins
			});
		}
		else {
			this.log("TWCManager fetch failed")
		}
	},

	updateTWCHistory: async function (twcManagerIP, twcManagerPort) {
		let url = "http://" + twcManagerIP + ":" + twcManagerPort + "/api/getHistory";
		let success = true;
		let now = Date.now();

		try {
			var result = await fetch(url);
		}
		catch (e) {
			this.logFetchError(url, e);
			success = false;
		}

		if (success && result.ok) {
			var history = await result.json();
			this.updateCache(history, this.chargeHistory, twcManagerIP, now);
			this.sendSocketNotification("ChargeHistory", {
				twcManagerIP: twcManagerIP,
				chargeHistory: history
			});
		}
	},

	inferSiteID: async function (username) {
		let url = this.apiBase(username) + "/api/1/products";

		this.log("Fetching products list");
		let response = await this.doTeslaApi(url, username);
		if (!Array.isArray(response)) {
			return null;
		}

		let siteIDs = response.filter(
			product => (product.battery_type === "ac_powerwall")
		).map(product => product.energy_site_id);

		if (siteIDs.length === 1) {
			this.log("Inferred site ID " + siteIDs[0]);
			return siteIDs[0];
		}
		else if (siteIDs.length === 0) {
			console.log("Could not find a Powerwall in your Tesla account");
		}
		else {
			console.log("Found multiple Powerwalls on your Tesla account:" + siteIDs);
			console.log("Add 'siteID' to your config.js to specify which to target");
		}
	},

	log: function (message) {
		if (this.debug) {
			console.log("MMM-Powerwall: " + message);
		}
	},

	// Never throws.  A refresh invalidates the previous token, so tokens that
	// can't be saved stay in use and the save is retried later.
	saveTokens: async function () {
		this.tokensUnsaved = true;
		try {
			await fs.writeFile(this.tokenFile, JSON.stringify(this.teslaApiAccounts));
			this.tokensUnsaved = false;
		}
		catch (e) {
			console.error("MMM-Powerwall: Failed to save Tesla API tokens; " +
				"you may need to log in again after a restart. " + e);
		}
	},

	// fetch() rejects with a bare "fetch failed" and puts the reason in cause;
	// when every address of a host fails, that cause has a code but no message.
	logFetchError: function (url, error) {
		let cause = error.cause;
		this.log(url + " failed: " + error +
			(cause ? " (" + (cause.message || cause.code || cause) + ")" : ""));
	},

	doTeslaApiTokenUpdate: async function (username = null) {
		let accountsToCheck = [username];
		if (!username) {
			if (Date.now() < this.lastUpdate + 3600000) {
				// Only check for expired tokens hourly
				return;
			}
			else {
				this.lastUpdate = Date.now();
			}
			accountsToCheck = Object.keys(this.teslaApiAccounts);
		}

		if (this.tokensUnsaved) {
			await this.saveTokens();
		}

		for (const username of accountsToCheck) {
			let tokens = this.teslaApiAccounts[username];
			if (tokens && (Date.now() / 1000) > tokens.created_at + (tokens.expires_in / 3)) {
				try {
					this.teslaApiAccounts[username] = await this.doTeslaApiTokenRefresh(tokens.refresh_token);
					await this.saveTokens();
					continue;
				}
				catch (e) {
					this.log("Failed to refresh tokens for " + username + ": " + e);
				}

				// Refresh failed here
				if ((Date.now() / 1000) > (tokens.created_at + tokens.expires_in)) {
					// Token is expired; abandon it and try password authentication
					delete this.teslaApiAccounts[username]
					this.checkTeslaCredentials(username);
				}
				else {
					this.teslaApiAccounts[username].refresh_failures =
						1 + (this.teslaApiAccounts[username].refresh_failures || 0);
				}
				await this.saveTokens();
			}
		}
	},

	doTeslaApiTokenRefresh: async function (token) {
		let request;
		if (this.isOwnerRefreshToken(token)) {
			request = [OWNER_AUTH_ORIGIN, {
				grant_type: "refresh_token",
				client_id: OWNER_CLIENT_ID,
				refresh_token: token,
				scope: "openid email offline_access"
			}];
		}
		else {
			if (!this.clientID) {
				throw "Missing Fleet API Client ID! Set in config as 'clientID'";
			}
			request = [FLEET_AUTH_ORIGIN, {
				grant_type: "refresh_token",
				client_id: this.clientID,
				refresh_token: token
			}];
		}
		token = await this.postTokenRequest(...request);
		this.log("Refreshed Tesla API tokens")
		token.created_at = Date.now() / 1000;
		return token;
	},

	// HTTP/2 and TLS 1.3: refreshed over HTTP/1.1, auth.tesla.com issues
	// Owner API tokens that owner-api refuses with 403.
	postTokenRequest: function (origin, payload) {
		return new Promise((resolve, reject) => {
			let session = http2.connect(origin, { minVersion: "TLSv1.3" });
			let fail = error => {
				clearTimeout(timer);
				session.destroy();
				reject(error);
			};
			let timer = setTimeout(() => fail("Token refresh timed out"),
				TESLA_TIMEOUT_MS);
			session.on("error", fail);
			let request = session.request({
				":method": "POST",
				":path": "/oauth2/v3/token",
				"content-type": "application/json"
			});
			let status;
			let body = "";
			request.setEncoding("utf8");
			request.on("response", headers => status = headers[":status"]);
			request.on("data", chunk => body += chunk);
			request.on("error", fail);
			request.on("end", () => {
				clearTimeout(timer);
				session.close();
				try {
					let tokens = JSON.parse(body);
					if (status == 200 && tokens.access_token) {
						resolve(tokens);
						return;
					}
				}
				catch {
					// Not JSON; rejected below
				}
				// This message gets logged, and a success body may hold tokens
				reject("Token refresh failed: " + status + " " +
					(status == 200 ? "(unusable response)" : body));
			});
			request.end(JSON.stringify(payload));
		});
	},

	doTeslaApi: async function (url, username, id_key = null,
		deviceID = null, cache_node = null, event_name = null,
		response_key = null, event_key = null, cache_key = null) {
		if (cache_key == null && username && deviceID) {
			cache_key = [username, deviceID];
		}

		let result;
		let now = Date.now();

		if (!this.teslaApiAccounts[username]) {
			this.log("Called doTeslaApi() without credentials!")
			return {};
		}
		else {
			await this.doTeslaApiTokenUpdate();
		}

		try {
			result = await fetch(url, {
				signal: AbortSignal.timeout(TESLA_TIMEOUT_MS),
				headers: {
					"Authorization": "Bearer " + this.teslaApiAccounts[username].access_token
				}
			});
		}
		catch (e) {
			this.logFetchError(url, e);
			return null;
		}

		if (result.ok) {
			try {
				var json = await result.json();
				this.log(url + " returned " + JSON.stringify(json).substring(0, 150));
			}
			catch (e) {
				this.logFetchError(url, e);
				return null;
			}

			let response = json.response;
			if (response_key) {
				response = response[response_key];
			}

			if (event_name && id_key && event_key) {
				let event = {
					username: username,
					[id_key]: deviceID,
					[event_key]: response
				};
				this.sendSocketNotification(event_name, event);
			}

			if (response && cache_node && cache_key) {
				this.updateCache(response, cache_node, cache_key, now);
			}

			return response;
		}
		else {
			this.log(url + " returned " + result.status);
			this.log(await result.text());
			return null;
		}
	},

	getLocalDayBoundaries: function (isoString) {

		// 1. Parse the ISO string into a Date object.
		const referenceDate = new Date(isoString);

		// --- Calculate Local Midnight (Start of Day: 00:00:00) ---

		// Create a new Date object representing the local date of the reference time,
		// explicitly setting the time components to 0 (local midnight).
		const localMidnight = new Date(
			referenceDate.getFullYear(),
			referenceDate.getMonth(),
			referenceDate.getDate(),
			0, // Hour
			0, // Minute
			0, // Second
			0  // Millisecond
		);

		// Convert local midnight to a UTC ISO string (e.g., "2025-12-13T05:00:00.000Z" for EST)
		const startISO = localMidnight.toISOString();


		// --- Calculate Local End of Day (End of Day: 23:59:59.999) ---

		// Get the next local midnight, and subtract 1 millisecond.
		const nextLocalMidnight = new Date(localMidnight);
		nextLocalMidnight.setDate(nextLocalMidnight.getDate() + 1);

		// This gives us 23:59:59.999 on the target local day.
		const localEndOfDay = new Date(nextLocalMidnight.getTime() - 1);

		// Convert local end-of-day to a UTC ISO string
		const endISO = localEndOfDay.toISOString();

		return {
			startISO: startISO,
			endISO: endISO
		};
	},

	// Key by local day, not UTC date, so evening requests don't collide
	// with the next day's cache entry.
	localDateKey: function (isoString) {
		return this.getLocalDayBoundaries(isoString).startISO;
	},

	needsRefresh: function (cached, updateInterval, date) {
		let dayEnd = Date.parse(this.getLocalDayBoundaries(date).endISO);
		if (cached.lastResult && cached.lastUpdate > dayEnd + DAY_FINALIZE_GRACE_MS) {
			// Fetched after the day was over; it won't change
			return false;
		}
		return cached.lastUpdate + updateInterval < Date.now();
	},

	doTeslaApiGetEnergy: async function (username, siteID, date) {
		let boundaries = this.getLocalDayBoundaries(date);
		let dateKey = this.localDateKey(date);
		let url = this.apiBase(username) + "/api/1/energy_sites/" + siteID +
			"/calendar_history?period=day&kind=energy&start_date=" +
			boundaries.startISO + "&end_date=" + boundaries.endISO;
		await this.doTeslaApi(url, username, "siteID", siteID, this.energy, "EnergyData", "time_series", "energy", [username, siteID, dateKey]);
	},

	doTeslaApiGetPowerHistory: async function (username, siteID) {
		let boundaries = this.getLocalDayBoundaries(new Date().toISOString());
		let url = this.apiBase(username) + "/api/1/energy_sites/" + siteID +
			"/calendar_history?period=day&kind=power&start_date=" +
			boundaries.startISO + "&end_date=" + boundaries.endISO;
		await this.doTeslaApi(url, username, "siteID", siteID, this.powerHistory, "PowerHistory", "time_series", "powerHistory");
	},

	doTeslaApiGetBackupHistory: async function (username, siteID) {
		let url = this.apiBase(username) + "/api/1/energy_sites/" + siteID + "/calendar_history?kind=backup&period=year";
		await this.doTeslaApi(url, username, "siteID", siteID, this.backup, "Backup", "events", "backup");
	},

	// The Fleet API's site_info carries the tariff (tariff_content_v2); the
	// Owner API's site_info doesn't, but its tariff_rate does. tariff_rate is
	// billed differently on the Fleet API, so it's only used with Owner tokens.
	doTeslaApiGetTariff: async function (username, siteID) {
		let base = this.apiBase(username);
		let tariff = null;
		if (base === OWNER_URL) {
			tariff = await this.doTeslaApi(base + "/api/1/energy_sites/" + siteID + "/tariff_rate", username);
		}
		else {
			let info = await this.doTeslaApi(base + "/api/1/energy_sites/" + siteID + "/site_info", username);
			if (info) {
				// A site without TOU rates has no tariff; don't retry until the next refresh
				tariff = info.tariff_content_v2 || {};
			}
		}

		if (tariff && typeof tariff === "object") {
			this.updateCache(tariff, this.tariff, [username, siteID]);
		}
		// On failure, keep (and resend) the last good tariff
		this.sendTariff(username, siteID);
	},

	sendTariff: function (username, siteID) {
		let tariff = this.tariff[username][siteID].lastResult;
		if (tariff) {
			this.sendSocketNotification("Tariff", {
				username: username,
				siteID: siteID,
				tariff: tariff
			});
		}
	},

	doTeslaApiGetSelfConsumption: async function (username, siteID, date) {
		let boundaries = this.getLocalDayBoundaries(date);
		let dateKey = this.localDateKey(date);

		let url = this.apiBase(username) + "/api/1/energy_sites/" + siteID +
			"/calendar_history?kind=self_consumption&period=day&start_date=" +
			boundaries.startISO + "&end_date=" + boundaries.endISO;
		await this.doTeslaApi(url, username, "siteID", siteID, this.selfConsumption, "SelfConsumption", "time_series", "selfConsumption", [username, siteID, dateKey]);
	},

	doTeslaApiGetVehicleList: async function (username) {
		let url = this.apiBase(username) + "/api/1/products";
		let response = await this.doTeslaApi(url, username);

		// response is an array of vehicle objects.  Don't need all the
		// properties.
		if (Array.isArray(response)) {
			return response.filter(x => x.vehicle_id != null).map(
				function (vehicle) {
					return {
						id: vehicle.id_s,
						vin: vehicle.vin,
						display_name: vehicle.display_name
					}
				});
		}
		else {
			return [];
		}
	},

	doTeslaApiCommand: async function (url, username, body) {
		if (!this.teslaApiAccounts[username]) {
			this.log("Called doTeslaApiCommand() without credentials!")
			return {};
		}

		let result;
		try {
			result = await fetch(url, {
				method: "POST",
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(TESLA_TIMEOUT_MS),
				headers: {
					"Authorization": "Bearer " + this.teslaApiAccounts[username].access_token
				}
			});
		}
		catch (e) {
			this.logFetchError(url, e);
			return {};
		}

		try {
			if (result.ok) {
				let json = await result.json();
				this.log(JSON.stringify(json));
				return json.response;
			}
			this.log(url + " returned " + result.status);
			this.log(await result.text());
		}
		catch (e) {
			this.logFetchError(url, e);
		}
		return {};
	},

	delay: function wait(ms) {
		return new Promise(resolve => {
			setTimeout(resolve, ms);
		});
	},

	doTeslaApiWakeVehicle: async function (username, vehicleID) {
		let timeout = 5000;
		let url = this.apiBase(username) + "/api/1/vehicles/" + vehicleID + "/wake_up";
		let state;

		do {
			let response = await this.doTeslaApiCommand(url, username);
			state = response.state;
			if (response.state !== "online") {
				if (timeout > 20000) {
					break;
				}
				await this.delay(timeout);
				timeout *= 2;
			}
		} while (state != "online");

		return state === "online";
	},

	doTeslaApiGetVehicleData: async function (username, vehicleID, useCached) {
		// Slightly more complicated; involves calling multiple APIs
		let state = "cached";
		// With Teslamate, its MQTT feed fills the cache; never wake the car
		const forceWake = !(this.vehicleData[username][vehicleID].lastResult) &&
			!this.mqttClients[username];
		if (!useCached || forceWake) {
			let url = this.apiBase(username) + "/api/1/vehicles/" + vehicleID;
			let response = await this.doTeslaApi(url, username);
			if (response) {
				state = response.state;
				if (state !== "online" && forceWake &&
					await this.doTeslaApiWakeVehicle(username, vehicleID)) {
					state = "online";
				}
			}
			else {
				state = "error"
			}
		}

		const REQ_FIELDS = ["vehicle_state", "drive_state", "gui_settings", "charge_state", "vehicle_config"];
		let dataValid = data => data &&
			REQ_FIELDS.
				every(
					key => key in data
				);

		var data = null;
		if (state === "online") {
			// Get vehicle state
			let url = this.apiBase(username) + "/api/1/vehicles/" + vehicleID + "/vehicle_data";
			url += "?endpoints=" + [...REQ_FIELDS, "location_data"].join("%3B");
			data = await this.doTeslaApi(url, username, "ID", vehicleID, this.vehicleData);
		}

		if (!dataValid(data)) {
			// Car is asleep and either can't wake or we aren't asking
			data = this.vehicleData[username][vehicleID].lastResult;
			state = "cached";
		}

		if (dataValid(data)) {
			let odometer = data.vehicle_state.odometer;
			// Teslamate-seeded cache has no odometer
			if (odometer != null) {
				if (data.gui_settings.gui_distance_units === "mi/hr") {
					odometer *= 1.609344;
				}
				(this.vehicles[username].find(vehicle => vehicle.id == vehicleID) ||
					{}).odometer = odometer;
			}
			if (!data.drive_state.longitude && data.drive_state.active_route_longitude) {
				data.drive_state.longitude = data.drive_state.active_route_longitude;
				data.drive_state.latitude = data.drive_state.active_route_latitude;
			}
			this.sendVehicleData(username, vehicleID, state, data);
		}
		else {
			// Car fails to wake and we have no cached data.  Send a sparse response.
			this.sendSocketNotification("VehicleData", {
				username: username,
				ID: vehicleID,
				state: state,
				sentry: undefined,
				drive: {
					speed: undefined,
					units: undefined,
					gear: undefined,
					location: undefined
				},
				charge: {
					state: undefined,
					soc: undefined,
					usable_soc: undefined,
					limit: undefined,
					power: undefined,
					time: undefined
				},
				config: {
					car_type: undefined,
					option_codes: undefined,
					exterior_color: undefined,
					wheel_type: undefined,
					trim_badging: undefined,
					model_year: undefined
				}
			});

		}
	},

	sendVehicleData: function (username, vehicleID, state, data) {
		this.sendSocketNotification("VehicleData", {
			username: username,
			ID: vehicleID,
			state: state,
			geofence: data.geofence,
			sentry: data.vehicle_state.sentry_mode,
			drive: {
				speed: data.drive_state.speed,
				units: data.gui_settings.gui_distance_units,
				gear: data.drive_state.shift_state,
				location: [data.drive_state.latitude, data.drive_state.longitude]
			},
			charge: {
				state: data.charge_state.charging_state,
				soc: data.charge_state.battery_level,
				usable_soc: data.charge_state.usable_battery_level,
				limit: data.charge_state.charge_limit_soc,
				power: data.charge_state.charger_actual_current * data.charge_state.charger_voltage,
				time: data.charge_state.time_to_full_charge
			},
			config: {
				car_type: data.vehicle_config.car_type,
				option_codes: data.option_codes,
				exterior_color: data.vehicle_config.exterior_color,
				wheel_type: data.vehicle_config.wheel_type,
				trim_badging: data.vehicle_config.trim_badging,
				model_year: TeslaCompositor.modelYearFromVin(data.vin)
			}
		});

	}
});
