/* Magic Mirror
 * Module: MMM-Powerwall
 *
 * By Mike Bishop
 * MIT Licensed.
 */

const SOLAR = { key: "solar", color: "#ffba00" };
const POWERWALL = { key: "battery", color: "#0BC60B" };
const GRID = { key: "grid", color: "#8B979B" };
const HOUSE = { key: "house", color: "#09A9E6" };
const CAR = { key: "car", color: "#B91413" };

const getDateKey = (ts) => ts.split('T')[0];

const MI_KM_FACTOR = 1.609344;
// A cached place name is never reused over a smaller distance than this.
const MIN_NAME_RADIUS_METERS = 300;

const REQUIRED_CALLS = {
	CarCharging: ["local", "vehicle"],
	PowerwallSelfPowered: ["local", "energy", "selfConsumption"],
	SolarProduction: ["local", "energy", "vehicleIfNoTWC"],
	HouseConsumption: ["local", "energy", "vehicleIfNoTWC"],
	EnergyBar: ["local", "energy"],
	PowerLine: ["power"],
	Grid: ["local", "energy", "storm"]
}

const DISPLAY_SOURCES = [
	SOLAR,
	POWERWALL,
	GRID
];
const DISPLAY_SINKS = [
	POWERWALL,
	CAR,
	HOUSE,
	GRID
];
var DISPLAY_ALL = [
	GRID,
	POWERWALL,
	HOUSE,
	CAR,
	SOLAR
];

Module.register("MMM-Powerwall", {
	defaults: {
		graphs: [
			"CarCharging",
			"Grid",
			"PowerwallSelfPowered",
			"SolarProduction",
			"HouseConsumption",
			"EnergyBar",
			"PowerLine"
		],
		localUpdateInterval: 10000,
		cloudUpdateInterval: 300000,
		powerwallIP: null,
		siteID: null,
		twcManagerIP: null,
		twcManagerPort: 8080,
		teslaAPIUsername: null,
		teslaAPIPassword: null,
		home: null,
		homeRadius: 150,
		powerlineClip: null,
		debug: false
	},
	requiresVersion: "2.32.0", // Required version of MagicMirror
	twcEnabled: null,
	twcConsumption: 0,
	teslaAPIEnabled: false,
	teslaAggregates: null,
	timezone: null,
	flows: null,
	historySeries: null,
	callsToEnable: {},
	numCharging: 0,
	yesterdaySolar: null,
	yesterdayUsage: null,
	yesterdayImport: null,
	yesterdayExport: null,
	gridStatus: "SystemGridConnected",
	gridOutageStart: null,
	tariff: null,
	stormWatch: false,
	dayStart: null,
	dayMode: "day",
	energyData: [],
	charts: {},
	powerHistoryChanged: false,
	selfConsumptionToday: [0, 0, 100],
	selfConsumptionYesterday: null,
	suspended: false,
	soe: 0,
	vehicles: null,
	displayVehicles: [],
	accountsNeedAuth: [],
	vehicleInFocus: null,
	cloudInterval: null,
	timeouts: {},
	lastSpeedUpdate: 0,

	Log: function (string) {
		if (this.config.debug) {
			Log.log(string);
		}
	},

	start: async function () {
		var self = this;

		//Flag for check if module is loaded
		this.loaded = false;

		if (self.config.twcManagerIP) {
			self.twcEnabled = true;
		}
		else {
			self.twcEnabled = false;
		}

		let carIndex = DISPLAY_ALL.indexOf(CAR)
		if (!self.twcEnabled && carIndex >= 0) {
			DISPLAY_ALL.splice(carIndex, 1);
		}

		// Handle singleton graph names
		if (!Array.isArray(this.config.graphs)) {
			this.config.graphs = [this.config.graphs];
		}

		// Reverse graphs to accomodate wrap-reverse
		this.config.graphs.reverse();

		let callsToEnable = new Set();
		this.config.graphs.forEach(
			graph => REQUIRED_CALLS[graph].forEach(
				call => callsToEnable.add(call)
			)
		);
		callsToEnable.forEach(call => {
			self.callsToEnable[call] = true;
		});
		if (this.callsToEnable.vehicleIfNoTWC && !this.twcEnabled) {
			this.callsToEnable.vehicle = true;
		}

		//Send settings to helper
		if (self.config.teslaAPIUsername) {
			this.configureTeslaApi();
		}

		setInterval(function () {
			self.checkTimeouts();
			self.advanceToNextVehicle();
		}, 20000);
		this.updateLocal();
		await this.advanceDayMode();
	},

	updateLocal: function () {
		if (this.callsToEnable.local) {
			this.Log("Requesting local data");
			let self = this;
			let config = this.config;
			this.sendSocketNotification("UpdateLocal", {
				powerwallIP: config.powerwallIP,
				twcManagerIP: config.twcManagerIP,
				twcManagerPort: config.twcManagerPort,
				updateInterval: config.localUpdateInterval - 500
			});
			this.doTimeout("local", () => self.updateLocal(), this.config.localUpdateInterval);
		}
	},

	configureTeslaApi: function () {
		if (this.config.teslaAPIUsername) {
			this.Log("Configuring Tesla API");
			this.sendSocketNotification("Configure-TeslaAPI",
				{
					siteID: this.config.siteID,
					teslaAPIUsername: this.config.teslaAPIUsername,
				});
			this.Log("Enabled Tesla API");
		}
	},

	getTemplate: function () {
		return "MMM-Powerwall.njk";
	},

	getTemplateData: function () {
		let result = {
			id: this.identifier,
			graphs: this.config.graphs,
			accountsNeedAuth: this.accountsNeedAuth,
		};

		this.Log("Returning " + JSON.stringify(result));
		return result;
	},

	getTranslations: function () {
		return {
			en: "translations/en.json",
			ps: "translations/ps.json",
			de: "translations/de.json",
			it: "translations/it.json",
		};
	},

	getScripts: function () {
		return [
			this.file("node_modules/chart.js/dist/chart.js"),
			this.file("node_modules/chartjs-plugin-datalabels/dist/chartjs-plugin-datalabels.min.js"),
			this.file("node_modules/chartjs-plugin-annotation/dist/chartjs-plugin-annotation.min.js"),
			this.file("node_modules/luxon/build/global/luxon.min.js"),
			this.file("node_modules/chartjs-adapter-luxon/dist/chartjs-adapter-luxon.umd.min.js"),
			this.file("compositor.js"),
		];
	},

	getStyles: function () {
		return [
			"MMM-Powerwall.css",
			"font-awesome.css",
		];
	},

	updateEnergy: function () {
		if (this.callsToEnable.energy &&
			this.teslaAPIEnabled && this.config.siteID) {
			this.doTimeout(
				"energy",
				() => {
					this.Log("Requesting energy data");
					this.sendDataRequestNotification("UpdateEnergy");
				},
				0,
				true
			)
		}
	},

	sendDataRequestNotification: function (notification) {
		if (this.teslaAPIEnabled) {
			const today = new Date();
			const yesterday = new Date(today);
			yesterday.setDate(yesterday.getDate() - 1);

			this.sendSocketNotification(notification, {
				username: this.config.teslaAPIUsername,
				siteID: this.config.siteID,
				updateInterval: this.config.cloudUpdateInterval - 500,
				dates: [today.toISOString(), yesterday.toISOString()],
				outagePending: !!this.gridOutageStart
			});
		}
	},

	updatePowerHistory: function () {
		if (this.callsToEnable.power) {
			this.Log("Requesting power history data");
			this.sendDataRequestNotification("UpdatePowerHistory");
			if (this.twcEnabled) {
				this.sendSocketNotification("UpdateChargeHistory", {
					twcManagerIP: this.config.twcManagerIP,
					twcManagerPort: this.config.twcManagerPort,
					updateInterval: this.config.localUpdateInterval - 500
				});
			}
		}
	},

	updateSelfConsumption: function () {
		if (this.callsToEnable.selfConsumption) {
			this.Log("Requesting self-consumption data");
			this.sendDataRequestNotification("UpdateSelfConsumption");
		}
	},

	updateStormWatch: function () {
		if (this.callsToEnable.storm) {
			this.Log("Requesting Storm Watch state");
			this.sendDataRequestNotification("UpdateStormWatch");
		}
	},

	updateVehicleData: function (timeout = null) {
		if (this.callsToEnable.vehicle) {
			let now = Date.now();
			let willingToDefer = false;
			if (!timeout) {
				timeout = this.config.cloudUpdateInterval;
				willingToDefer = true;
			}
			if (Array.isArray(this.vehicles)) {
				for (let vehicle of this.vehicles) {
					if (willingToDefer && vehicle.deferUntil && now < vehicle.deferUntil) {
						let self = this;
						this.doTimeout("vehicle", () => self.updateVehicleData(), vehicle.deferUntil - now + 1000, true);
						continue;
					}

					this.Log("Requesting vehicle data");
					this.sendSocketNotification("UpdateVehicleData", {
						username: this.config.teslaAPIUsername,
						vehicleID: vehicle.id,
						updateInterval: timeout - 500
					});
					// Don't cut short a longer deferral that lets the car sleep
					vehicle.deferUntil = Math.max(vehicle.deferUntil || 0,
						now + (timeout * .9));
				}
			}
		}
	},

	showAccountAuth: function (account) {
		if (this.accountsNeedAuth.indexOf(account) == -1) {
			this.accountsNeedAuth.push(account);
			this.updateDom();
		}
		if (this.config.graphs.indexOf("AuthNeeded") == -1) {
			this.config.graphs.push("AuthNeeded");
			this.updateDom();
		}
	},

	clearAccountAuth: function (account) {
		let toRemove = this.accountsNeedAuth.indexOf(account);
		if (toRemove >= 0) {
			this.accountsNeedAuth.splice(toRemove, 1);
			this.updateDom();
		}

		if (this.accountsNeedAuth.length == 0) {
			toRemove = this.config.graphs.indexOf("AuthNeeded");
			if (toRemove >= 0) {
				this.config.graphs.splice(toRemove, 1);
				this.updateDom();
			}
		}
	},

	// socketNotificationReceived from helper
	socketNotificationReceived: async function (notification, payload) {
		var self = this;
		this.Log("Received " + notification + ": " + JSON.stringify(payload));
		switch (notification) {
			case "ReconfigureTeslaAPI":
				if (payload.teslaAPIUsername == self.config.teslaAPIUsername) {
					this.showAccountAuth(payload.teslaAPIUsername);
				}
				break;
			case "ReconfigurePowerwall":
				if (payload.ip == self.config.powerwallIP) {
					this.showAccountAuth(payload.ip);
				}
				break;
			case "TeslaAPIConfigured":
				if (payload.username === self.config.teslaAPIUsername) {
					this.clearAccountAuth(payload.username);
					this.teslaAPIEnabled = true;
					if (!self.config.siteID) {
						self.config.siteID = payload.siteID;
					}
					if (self.config.siteID === payload.siteID) {
						this.timezone = payload.timezone;
						this.updateEnergy();
						this.updateAllCloudData();
						this.scheduleCloudUpdate();
					}
					this.updateLocal();
					this.vehicles = payload.vehicles;
					this.updateVehicleData();
					await this.focusOnVehicles(this.vehicles, 0);
				}
				break;
			case "PowerwallConfigured":
				if (payload.ip == self.config.powerwallIP) {
					this.clearAccountAuth(payload.ip);
				}
				break;
			case "Aggregates":
				if (payload.ip === this.config.powerwallIP && payload.aggregates) {
					this.doTimeout("local", () => self.updateLocal(), self.config.localUpdateInterval)

					let needUpdate = false;
					if (!this.flows) {
						needUpdate = true;
					}
					if (!this.twcEnabled && this.teslaAggregates &&
						(
							Math.abs(payload.aggregates.load.instant_power - this.teslaAggregates.load.instant_power) > 1250 ||
							payload.aggregates.load.instant_power < this.twcConsumption
						)
					) {
						// If no TWC, probe for charging changes when we see large
						// swings in consumption.  1.25kW catches 12A @ 110+V or 6A @ 208+V.
						this.updateVehicleData(this.config.localUpdateInterval);
					}

					this.teslaAggregates = payload.aggregates;
					if (this.twcConsumption <= this.teslaAggregates.load.instant_power) {
						this.flows = this.attributeFlows(payload.aggregates, self.twcConsumption);
					}

					if (this.energyData) {
						this.energyData.forEach(day => this.generateDaystart(day));
						this.energyData = [];
					}

					if (needUpdate) {
						// If we didn't have data before, we need to redraw
						this.buildGraphs();
					}

					// We're updating the data in-place.
					await this.updateData();
				}
				break;
			case "SOE":
				if (payload.ip === this.config.powerwallIP) {
					this.soe = payload.soe;
					this.updateNode(
						this.identifier + "-PowerwallSOE",
						payload.soe,
						"%",
						"",
						false);
					let meterNode = document.getElementById(this.identifier + "-battery-meter");
					if (meterNode) {
						meterNode.style = "height: " + payload.soe + "%;";
					}
				}
				break;
			case "ChargeStatus":
				if (payload.ip === this.config.twcManagerIP) {
					let oldConsumption = this.twcConsumption;
					this.twcConsumption = Math.round(parseFloat(payload.status.chargerLoadWatts));
					if (this.twcConsumption !== oldConsumption &&
						this.teslaAggregates && this.flows &&
						this.twcConsumption <= this.teslaAggregates.load.instant_power) {
						this.flows = this.attributeFlows(this.teslaAggregates, self.twcConsumption);
						await this.updateData();
					}

					// flows is null until the first Powerwall aggregates arrive
					let charging = this.flows ? this.flows.sinks.car.total : 0;
					if (payload.status.carsCharging > 0 && this.vehicles && charging > 0) {
						// Charging at least one car
						this.updateNode(this.identifier + "-CarConsumption", charging, "W");

						let vinsWeKnow = (payload.vins || []).filter(
							chargingVIN => this.vehicles.some(
								knownVehicle => knownVehicle.vin == chargingVIN
							)
						) || [];
						let vehicles;

						if (vinsWeKnow.length > 0) {
							// We recognize some charging VINs!
							vehicles = vinsWeKnow.map(vin => this.vehicles.find(
								vehicle => vehicle.vin == vin
							));
							vehicles.sort((a, b) => (
								a.charge && b.charge &&
									a.charge.soc && b.charge.soc ?
									(a.charge.soc - b.charge.soc) :
									a.charge ? -1 : 1));
						}
						else {
							// Charging cars are unknown; TWCs can't report VINs?
							// Show any cars the API indicates are currently
							// charging. This will have some false positives if
							// charging off-site, and will be slow to detect
							// vehicles.
							vehicles = this.vehicles.filter(
								knownVehicle =>
									knownVehicle.charge &&
									knownVehicle.charge.state === "Charging"
							);
						}

						if (vehicles.map(
							vehicle => vehicle.charge ?
								(vehicle.charge.power != 0 ?
									this.flows.sinks.car.total / (vehicle.charge.power * payload.status.carsCharging) :
									2) :
								1
						).some(ratio => ratio > 1.25 || ratio < 0.75)) {
							this.updateVehicleData(30000);
						}
						await this.focusOnVehicles(vehicles, payload.status.carsCharging)
					}
					else {
						// No cars are charging.
						await this.focusOnVehicles(this.vehicles, 0);
					}
				}
				break;

			case "EnergyData":
				if (payload.username === this.config.teslaAPIUsername &&
					this.config.siteID == payload.siteID) {

					this.clearTimeout("energy");

					if (this.teslaAggregates) {
						this.generateDaystart(payload);
						this.energyData = [];
					}
					else {
						this.energyData.push(payload);
					}
					this.updateData();
				}
				break;
			case "PowerHistory":
				if (payload.username === this.config.teslaAPIUsername &&
					this.config.siteID == payload.siteID) {
					this.scheduleCloudUpdate();
					this.powerHistory = payload.powerHistory;
					this.updatePowerLine();
				}
				break;
			case "Tariff":
				if (payload.username === this.config.teslaAPIUsername &&
					this.config.siteID == payload.siteID) {
					this.tariff = payload.tariff;
					if (this.powerHistory) {
						this.updatePowerLine();
					}
				}
				break;
			case "ChargeHistory":
				if (payload.twcManagerIP === this.config.twcManagerIP) {
					this.chargeHistory = payload.chargeHistory;
					this.cachedCarTotal = null;
					this.updatePowerLine();
				}
				break;
			case "SelfConsumption":
				if (payload.username === this.config.teslaAPIUsername &&
					this.config.siteID == payload.siteID) {

					this.scheduleCloudUpdate();

					if (!payload.selfConsumption || payload.selfConsumption.length === 0) {
						console.warn("MMM-Powerwall: Received empty selfConsumption payload.");
						return;
					}

					const singleDayData = payload.selfConsumption[0]; // Get the single element
					const dataDateStr = getDateKey(singleDayData.timestamp);

					// Get today's and yesterday's date strings for comparison (based on current system time)
					const todayYesterday = this.getTodayYesterday();

					// --- Determine Data Type and Process ---

					if (dataDateStr === todayYesterday.yesterday) {
						// --- YESTERDAY PATH ---

						const yesterday = singleDayData;

						this.selfConsumptionYesterday = [
							yesterday.solar,
							yesterday.battery,
							100 - yesterday.solar - yesterday.battery // Calculated Grid/Other
						];

						// Update the DOM for yesterday's value
						let totalYesterday = Math.round(this.selfConsumptionYesterday[0]) + Math.round(this.selfConsumptionYesterday[1]);
						this.updateNode(
							this.identifier + "-SelfPoweredYesterday",
							totalYesterday,
							"% " + this.translate("yesterday")
						);

						console.log("MMM-Powerwall: Processed YESTERDAY selfConsumption data.");

					} else if (dataDateStr === todayYesterday.today) {
						// --- TODAY PATH ---

						const today = singleDayData;

						this.selfConsumptionToday = [
							today.solar,
							today.battery,
							100 - today.solar - today.battery // Calculated Grid/Other
						];

						// Update the DOM for today's total value
						let totalToday = Math.round(this.selfConsumptionToday[0]) + Math.round(this.selfConsumptionToday[1]);
						this.updateNode(
							this.identifier + "-SelfPoweredTotal",
							totalToday,
							"%"
						);

						// Update the Chart (relies only on TODAY's data)
						let scChart = this.charts.selfConsumption;
						if (scChart) {
							scChart.data.datasets[0].data = this.selfConsumptionToday;
							scChart.update();
						}

						console.log("MMM-Powerwall: Processed TODAY selfConsumption data and updated chart.");

					} else {
						console.warn(`MMM-Powerwall: Received selfConsumption data date (${dataDateStr}) that is neither today nor yesterday. Ignoring.`);
					}
				}
				break;
			case "VehicleData":
				// username: username,
				// ID: vehicleID,
				// state: state,
				// sentry: data.vehicle_state.sentry_mode,
				// drive: {
				// 	speed: data.drive_state.speed,
				// 	units: data.gui_settings.gui_distance_units,
				// 	gear: data.drive_state.shift_state,
				// 	location: [data.drive_state.latitude, data.drive_state.longitude]
				// },
				// charge: {
				// 	state: data.charge_state.charging_state,
				// 	soc: data.charge_state.battery_level,
				// 	limit: data.charge_state.charge_limit_soc,
				// 	power: data.charge_state.charger_power,
				// 	time: data.charge_state.time_to_full_charge
				// }

				if (payload.username === this.config.teslaAPIUsername) {
					let intervalToUpdate = this.config.cloudUpdateInterval;
					if (payload.state === "online" && payload.drive.gear === "D") {
						intervalToUpdate = 2 * this.config.localUpdateInterval + this.config.cloudUpdateInterval;
						intervalToUpdate /= 3;
					}
					this.doTimeout("vehicle", () => self.updateVehicleData(), intervalToUpdate, true);

					let statusFor = (this.vehicles || []).find(vehicle => vehicle.id == payload.ID);
					if (!statusFor) {
						break;
					}

					if (payload.state === "online" && !payload.drive.gear && !payload.sentry && payload.charge.power == 0) {
						// If car is idle and not in Sentry mode, don't request data for half an hour;
						// let it try to sleep.
						statusFor.deferUntil = Date.now() + 30 * 60 * 1000;
					}
					else if
						(
						["D", "R"].includes(payload.drive.gear) ||
						payload.sentry ||
						payload.charge.power > 0
					) {
						delete statusFor.deferUntil;
					}

					let compositorUrl = !statusFor.img && payload.config.car_type &&
						this.createCompositorUrl(payload.config);
					if (compositorUrl) {
						let image = new Image();
						image.src = compositorUrl;
						image.onload = async function () {
							statusFor.img = image
							if (statusFor === self.vehicleInFocus) {
								await self.drawStatusForVehicle(statusFor, self.numCharging, false);
							}
						}
					}
					statusFor.drive = payload.drive;
					statusFor.charge = payload.charge;
					statusFor.geofence = payload.geofence
					await this.inferTwcFromVehicles();

					if (!this.vehicleInFocus) {
						this.advanceToNextVehicle();
					}
					else if (statusFor === this.vehicleInFocus) {
						await this.drawStatusForVehicle(statusFor, this.numCharging, false);
					}
				}
				break;
			case "GridStatus":
				if (payload.ip === this.config.powerwallIP) {
					this.gridStatus = payload.gridStatus;
					// Update will run soon enough
					//this.updateData();
				}
				break;
			case "StormWatch":
				if (payload.username === this.config.teslaAPIUsername &&
					this.config.siteID == payload.siteID) {
					this.scheduleCloudUpdate();
					this.stormWatch = payload.storm;
					this.updateData();
				}
				break;
			case "Backup":
				if (payload.username === this.config.teslaAPIUsername &&
					this.config.siteID == payload.siteID) {
					let lastMidnight = luxon.DateTime.local().setZone(this.timezone).startOf('day');
					this.backup = payload.backup.filter(
						outage => luxon.DateTime.fromISO(outage.timestamp).plus({ milliseconds: outage.duration }) > lastMidnight
					);
					if (this.gridStatus === "SystemGridConnected") {
						// If the grid is up, this should include the most recent outage
						this.gridOutageStart = null;
					}
					if (this.powerHistory) {
						this.updatePowerLine();
					}
				}
				break;
			case "Operation":
				if (payload.ip === this.config.powerwallIP) {
					let identifier = this.identifier + "-reserve";
					if (payload.mode === "backup") {
						this.makeNodeInvisible(identifier);
					}
					else {
						let targetNode = document.getElementById(identifier);
						this.makeNodeVisible(identifier);
						if (targetNode) {
							targetNode.style.bottom = payload.reserve + "%";
						}
					}
				}
				break;
			default:
				break;
		}
	},

	inferTwcFromVehicles: async function () {
		if (this.teslaAggregates && !this.twcEnabled) {
			let oldConsumption = this.twcConsumption;
			let chargingAtHome = this.vehicles.filter(v => this.isHome(v.drive.location) && v.charge.state === "Charging");
			this.numCharging = chargingAtHome.length;
			this.twcConsumption = chargingAtHome.reduce(
				(acc, v) => acc + v.charge.power,
				0
			);

			if (this.numCharging > 0) {
				// Charging at least one car
				this.updateNode(this.identifier + "-CarConsumption", this.twcConsumption, "W");
			}

			if (this.twcConsumption !== oldConsumption &&
				this.teslaAggregates &&
				this.twcConsumption <= this.teslaAggregates.load.instant_power) {
				this.flows = this.attributeFlows(this.teslaAggregates, this.twcConsumption);
				await this.updateData();
			}
			else if (this.twcConsumption > this.teslaAggregates.load.instant_power) {
				this.updateVehicleData(5000);
			}
		}
	},

	updateAllCloudData: function () {
		this.updateSelfConsumption();
		this.updatePowerHistory();
		this.updateStormWatch();
	},

	scheduleCloudUpdate: function () {
		var self = this;
		this.doTimeout("cloud",
			() => self.updateAllCloudData(),
			this.config.cloudUpdateInterval
		);
	},

	doTimeout: function (name, func, timeout, exempt = false) {
		this.clearTimeout(name);
		let delay = timeout + (Math.random() * 3000) - 500;
		if (delay < 500) {
			delay = 500;
		}
		this.timeouts[name] = {
			func: func,
			target: Date.now() + delay,
			exempt: exempt
		};
		if (!this.suspended || exempt) {
			this.timeouts[name].handle = setTimeout(() => func(), delay);
		}
	},

	clearTimeout: function (name) {
		if (this.timeouts[name]) {
			clearTimeout(this.timeouts[name].handle);
		}
		delete this.timeouts[name]
	},

	checkTimeouts: function () {
		for (let name in this.timeouts) {
			if ((!this.suspended || this.timeouts.exempt) && Date.now() - this.timeouts[name].target > 5000) {
				this.timeouts[name].func();
				this.timeouts[name].target = Date.now();
			}
		}
	},

	suspend: function () {
		this.suspended = true;
		for (let name in this.timeouts) {
			if (!this.timeouts[name].exempt) {
				clearTimeout(this.timeouts[name].handle);
			}
		}
	},

	resume: function () {
		this.suspended = false;
		this.checkTimeouts();
	},

	getTodayYesterday: function () {
		// 1. Establish the reference date strings based on the current system time
		//    (This is necessary because we need an absolute "today" to define "yesterday")
		const now = new Date();

		// Get the date string for the server's current *local* date
		// Note: We create a date object representing 00:00:00 local time for precision
		const localToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
		const localYesterday = new Date(localToday);
		localYesterday.setDate(localYesterday.getDate() - 1);

		// Convert these local Date objects back to their ISO YYYY-MM-DD string format
		// This is the date string we expect from the API payload (e.g., '2025-12-13')
		const todayStr = localToday.toISOString().split('T')[0];
		const yesterdayStr = localYesterday.toISOString().split('T')[0];

		return {
			today: todayStr,
			yesterday: yesterdayStr
		}
	},

	generateDaystart: function (payload) {
		let dayPayload = payload?.energy;
		if (!dayPayload || dayPayload.length === 0) return;

		// Helper to extract "YYYY-MM-DD" from the API timestamp string
		// Example input: "2025-12-13T20:50:00-05:00" -> returns "2025-12-13"

		const aggregateIntervals = (dayPayload) => {
			// Define all fields we need to aggregate
			const FIELDS_TO_SUM = [
				'solar_energy_exported', 'grid_energy_imported', 'grid_energy_exported_from_solar',
				'grid_energy_exported_from_battery', 'grid_energy_exported_from_generator',
				'battery_energy_exported', 'battery_energy_imported_from_grid',
				'battery_energy_imported_from_solar', 'battery_energy_imported_from_generator',
				'consumer_energy_imported_from_grid', 'consumer_energy_imported_from_solar',
				'consumer_energy_imported_from_battery'
			];

			let results = {};
			FIELDS_TO_SUM.forEach(field => { results[field] = 0; });

			if (!dayPayload || dayPayload.length === 0) {
				return results;
			}

			dayPayload.forEach(entry => {
				FIELDS_TO_SUM.forEach(k => {
					results[k] += (Number(entry[k]) || 0);
				});
			});

			return results;
		};

		// 1. DETERMINE DATA TYPE (TODAY or YESTERDAY)
		const firstTimestamp = dayPayload[0].timestamp;
		const dataDateStr = getDateKey(firstTimestamp);

		// Get today's and yesterday's date strings for comparison (based on current system time)
		const todayYesterday = this.getTodayYesterday();

		const aggregatedTotals = aggregateIntervals(dayPayload);

		// 2. ROUTE AND PERFORM CALCULATIONS
		if (dataDateStr === todayYesterday.yesterday) {
			// --- YESTERDAY CALCULATIONS ---

			this.yesterdaySolar = aggregatedTotals.solar_energy_exported;
			this.yesterdayUsage = (
				aggregatedTotals.consumer_energy_imported_from_grid +
				aggregatedTotals.consumer_energy_imported_from_solar +
				aggregatedTotals.consumer_energy_imported_from_battery
			);
			this.yesterdayImport = aggregatedTotals.grid_energy_imported;
			this.yesterdayExport = (
				aggregatedTotals.grid_energy_exported_from_solar +
				aggregatedTotals.grid_energy_exported_from_battery +
				aggregatedTotals.grid_energy_exported_from_generator
			);

			console.log("MMM-Powerwall: Processed YESTERDAY's aggregated data.");

		} else if (dataDateStr === todayYesterday.today) {
			// --- TODAY'S LOGIC / FINAL CALCULATION ---

			let todaySolar = aggregatedTotals.solar_energy_exported;
			let todayGridIn = aggregatedTotals.grid_energy_imported;
			let todayGridOut = (
				aggregatedTotals.grid_energy_exported_from_solar +
				aggregatedTotals.grid_energy_exported_from_battery +
				aggregatedTotals.grid_energy_exported_from_generator
			);
			let todayBatteryIn = aggregatedTotals.battery_energy_exported;
			let todayBatteryOut = (
				aggregatedTotals.battery_energy_imported_from_grid +
				aggregatedTotals.battery_energy_imported_from_solar +
				aggregatedTotals.battery_energy_imported_from_generator
			);
			let todayUsage = (
				aggregatedTotals.consumer_energy_imported_from_grid +
				aggregatedTotals.consumer_energy_imported_from_solar +
				aggregatedTotals.consumer_energy_imported_from_battery
			);

			// Also set dayStart
			this.dayStart = {
				solar: {
					export: (this.teslaAggregates.solar.energy_exported - todaySolar)
				},
				grid: {
					export: (this.teslaAggregates.site.energy_exported - todayGridOut),
					import: (this.teslaAggregates.site.energy_imported - todayGridIn)
				},
				house: {
					import: (this.teslaAggregates.load.energy_imported - todayUsage)
				},
				battery: {
					export: (this.teslaAggregates.battery.energy_exported - todayBatteryIn),
					import: (this.teslaAggregates.battery.energy_imported - todayBatteryOut)
				}
			};

			console.log("MMM-Powerwall: Processed TODAY's aggregated data and calculated dayStart.");

		} else {
			console.warn(`MMM-Powerwall: Received data date (${dataDateStr}) that is neither today nor yesterday. Ignoring.`);
		}
	},

	updatePowerLine: function () {
		let powerLine = this.charts.powerLine;
		if (powerLine) {
			let lastMidnight = luxon.DateTime.local().setZone(this.timezone).startOf('day');
			let newData = this.processPowerHistory();

			if (powerLine.options.scales.xAxis.min == lastMidnight.toString()
				&& powerLine.data && powerLine.data.datasets.length == newData.datasets.length) {
				powerLine.data.labels = newData.labels;
				for (let i = 0; i < newData.datasets.length; i++) {
					powerLine.data.datasets[i].data = newData.datasets[i].data;
				}
			}
			else {
				powerLine.options.scales.xAxis.min = lastMidnight.toString();
				powerLine.options.scales.xAxis.max = luxon.DateTime.local().setZone(this.timezone).endOf('day').toString();
				powerLine.data = newData;
			}

			powerLine.options.scales.yAxis.max = newData.clip;
			powerLine.options.scales.yAxis.min = -1 * newData.clip;

			let outages = Array.isArray(this.backup) ? [...this.backup] : [];
			if (this.gridOutageStart) {
				outages.push({
					timestamp: new Date(this.gridOutageStart).toISOString(),
					duration: Date.now() - this.gridOutageStart
				});
			}
			powerLine.options.plugins.annotation.annotations = [
				...outages.map(
					outage => {
						return {
							type: 'box',
							xScaleID: 'xAxis',
							xMin: outage.timestamp,
							xMax: luxon.DateTime.fromISO(outage.timestamp).plus({ milliseconds: outage.duration }).toISO(),
							backgroundColor: "rgba(255, 0, 0, 0.1)",
							borderColor: "rgba(255,0,0,0.1)"
						};
					}
				),
				this.zeroLineAnnotation(),
				...this.touAnnotations(lastMidnight)
			];

			powerLine.update();
		}
	},

	zeroLineAnnotation: function () {
		return {
			type: 'line',
			scaleID: 'yAxis',
			value: 0,
			borderColor: 'black',
			borderWidth: 0.5,
			label: {
				enabled: false
			}
		};
	},

	// Resolves a TOU period's color from the stylesheet (.tou-<period>, e.g.
	// .tou-on-peak), so it can be overridden in custom.css like any other
	// color. Returns null when the color is transparent or unresolvable.
	touColor: function (label) {
		let root = document.getElementById(this.identifier) || document.body;
		let probe = document.createElement("span");
		probe.className = "tou-" + String(label).toLowerCase().replace(/[^a-z0-9]+/g, "-");
		probe.style.display = "none";
		root.appendChild(probe);
		let color = getComputedStyle(probe).color;
		root.removeChild(probe);
		return !color || /^rgba\(.*,\s*0\)$/.test(color) || color === "transparent" ? null : color;
	},

	// Colored segments along the zero line for each TOU period today. Each
	// gets a thin dark edge so it stays visible over a fill of the same color.
	touAnnotations: function (midnight) {
		if (!this.tariff) {
			return [];
		}
		let result = [];
		for (let segment of this.touSegments(midnight)) {
			let color = this.touColor(segment.label);
			if (!color) {
				continue;
			}
			let base = {
				type: 'line',
				xScaleID: 'xAxis',
				yScaleID: 'yAxis',
				xMin: segment.start.toISO(),
				xMax: segment.end.toISO(),
				yMin: 0,
				yMax: 0,
				label: {
					enabled: false
				}
			};
			result.push(
				{ ...base, borderColor: 'black', borderWidth: 4 },
				{ ...base, borderColor: color, borderWidth: 3 }
			);
		}
		return result;
	},

	// Splits the day starting at midnight into [{start, end, label}] runs of
	// the same TOU period. Follows TWCManager's reading of Tesla tariffs
	// (ngardiner/TWCManager#744).
	touSegments: function (midnight) {
		let seasons = this.tariff && this.tariff.seasons;
		if (!seasons || typeof seasons !== "object") {
			return [];
		}

		// The narrowest season covering today wins, so a one-day season
		// (e.g. a critical-peak day) beats its parent
		let today = [midnight.month, midnight.day];
		let before = (a, b) => a[0] < b[0] || (a[0] == b[0] && a[1] <= b[1]);
		let best = null;
		for (let season of Object.values(seasons)) {
			if (!season || typeof season !== "object") {
				continue;
			}
			let start = [season.fromMonth || 0, season.fromDay || 0];
			let end = [season.toMonth || 0, season.toDay || 0];
			let covers = before(start, end) ?
				before(start, today) && before(today, end) :
				before(start, today) || before(today, end);
			if (covers) {
				let span = ((end[0] * 31 + end[1] - start[0] * 31 - start[1]) % 372 + 372) % 372;
				if (!best || span < best.span) {
					best = { span: span, season: season };
				}
			}
		}
		if (!best) {
			return [];
		}

		// Tesla numbers days from Monday = 0
		let weekday = midnight.weekday - 1;
		let windows = [];
		let periods = best.season.tou_periods || {};
		for (let label in periods) {
			let list = periods[label];
			if (list && !Array.isArray(list)) {
				list = list.periods; // tariff_content_v2 wraps each list
			}
			for (let w of Array.isArray(list) ? list : []) {
				let first = w.fromDayOfWeek || 0, last = w.toDayOfWeek || 0;
				if (first <= last ? (weekday < first || weekday > last) : (weekday < first && weekday > last)) {
					continue;
				}
				windows.push({
					label: label,
					start: (w.fromHour || 0) * 60 + (w.fromMinute || 0),
					end: ((w.toHour || 0) * 60 + (w.toMinute || 0)) || 24 * 60 // 00:00 ends the day
				});
			}
		}

		let labelAt = minute => {
			let match = windows.find(w => w.start < w.end ?
				w.start <= minute && minute < w.end :
				minute >= w.start || minute < w.end);
			// Hours no window names carry the base rate
			return match ? match.label : "OFF_PEAK";
		};

		let boundaries = [...new Set([0, 24 * 60, ...windows.flatMap(w => [w.start, w.end % (24 * 60)])])].
			sort((a, b) => a - b);
		let toTime = minute => minute >= 24 * 60 ?
			midnight.endOf('day') :
			midnight.set({ hour: Math.floor(minute / 60), minute: minute % 60 });
		let segments = [];
		for (let i = 0; i < boundaries.length - 1; i++) {
			let label = labelAt(boundaries[i]);
			let last = segments[segments.length - 1];
			if (last && last.label === label) {
				last.end = toTime(boundaries[i + 1]);
			}
			else {
				segments.push({
					label: label,
					start: toTime(boundaries[i]),
					end: toTime(boundaries[i + 1])
				});
			}
		}
		return segments;
	},

	drawStatusForVehicle: async function (statusFor, numCharging, hidden) {
		if (!statusFor || !statusFor.drive) {
			return false;
		}

		let animate = !hidden;
		let number;
		let unit;
		let statusText;
		let consumptionVisible;
		let consumptionId = this.identifier + "-CarConsumption";
		let completionParaId = this.identifier + "-CarCompletion";

		let vars = {
			NAME: statusFor.display_name,
			NUM: numCharging - 1,
		};


		let picture = document.getElementById(this.identifier + "-Picture");
		if (picture && statusFor.img) {
			let ctx = picture.getContext('2d');
			ctx.clearRect(0, 0, picture.width, picture.height);
			ctx.drawImage(statusFor.img, 0, 0, 300, 300 / statusFor.img.width * statusFor.img.height);
		}

		// Determine location up-front, for later insertion
		if (statusFor.drive.location && statusFor.drive.location[0] && statusFor.drive.location[1]) {
			if (this.isHome(statusFor.drive.location)) {
				vars["LOCATION"] = this.translate("at_home");
			}
			else if (statusFor.geofence) {
				vars["LOCATION"] = this.translate("at_geofence", { GEOFENCE: statusFor.geofence });
			}
			else if (statusFor.namedLocation && statusFor.locationText &&
				this.isSameLocation(statusFor.namedLocation, statusFor.drive.location,
					statusFor.namedRadius)) {
				vars["LOCATION"] = this.translate("elsewhere", { TOWN: statusFor.locationText });
			}
			else {
				let url =
					"https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/reverseGeocode?" +
					"f=json&preferredLabelValues=localCity&featureTypes=Locality&location=" +
					statusFor.drive.location[1] + "%2C" + statusFor.drive.location[0];
				// The containing name and the nearby places are independent
				// lookups; run them concurrently.
				let nearbyPlaces = this.fetchNearbyPlaces(statusFor.drive.location);
				try {
					let result = await fetch(url);
					if (result.ok) {
						let revGeo = await result.json();
						if (revGeo.address.Match_addr) {
							let name = revGeo.address.Match_addr;
							let radius = this.cacheRadiusMeters(
								name, revGeo.address.Type,
								statusFor.drive.location, await nearbyPlaces);

							// ArcGIS names only a county between towns.  In the
							// US, the Census knows the township, and its real
							// boundary bounds how long the name can be reused.
							if (revGeo.address.CountryCode === "USA" &&
								this.isCoarseFeatureType(revGeo.address.Type)) {
								let subdivision = await this.fetchCountySubdivision(
									statusFor.drive.location, revGeo.address.Region);
								if (subdivision) {
									name = subdivision.name;
									radius = Math.min(radius,
										Math.max(MIN_NAME_RADIUS_METERS, subdivision.edgeMeters));
								}
							}

							vars["LOCATION"] = this.translate("elsewhere", { TOWN: name });
							statusFor.locationText = name;
							statusFor.namedRadius = radius;
							statusFor.namedLocation = statusFor.drive.location;
						}
					}
				}
				catch {
					statusFor.locationText = null;
				}
			}
		}
		else {
			vars["LOCATION"] = ""
		}

		let isCharging = statusFor.charge.state === "Charging";
		if (numCharging > 0) {
			// Cars are drawing power, including this one
			let verb = "consuming";
			if (isCharging) {
				verb = "charging_at";
			}

			statusText = this.translate(
				verb + (numCharging > 1 ? "_plural" : ""),
				vars
			);

			consumptionVisible = true;
		}
		else if (!statusFor.charge.state) {
			// No data
			statusText = this.translate("unavailable", vars)
			consumptionVisible = false;
			let self = this;
			setTimeout(() => {
				self.updateVehicleData(30000);
			}, 30000);
		}
		else {
			// Cars not charging on TWCManager; show current instead
			switch (statusFor.drive.gear) {
				case "D":
				case "R":
					statusText = this.translate("driving", vars);
					consumptionVisible = true;

					if (Date.now() - this.lastSpeedUpdate >= 5000) {
						unit = statusFor.drive.units;
						if (unit === "mi/hr") {
							number = statusFor.drive.speed;
							unit = "mph"
						}
						else {
							// Convert to kph, since API reports mph
							number = statusFor.drive.speed * MI_KM_FACTOR;
							unit = "kph"
						}
						this.lastSpeedUpdate = Date.now()

						this.updateNode(consumptionId, number, unit, "", animate);
					}
					break;

				default:
					switch (statusFor.charge.state) {
						case "Disconnected":
							statusText = this.translate("parked", vars);
							break;
						case "Charging":
							// Car charging away from home, or no TWCManager
							statusText = this.translate("charging", vars);
							break;
						default:
							statusText = this.translate("not_charging", vars);
							break;
					}

					consumptionVisible = false;
					break;
			}

			this.makeNodeInvisible(completionParaId);
		}

		// Regardless of which path, set the car status text
		this.updateText(this.identifier + "-CarStatus", statusText, animate);

		// If charging, display time to completion
		if (statusFor.charge.time > 0 && isCharging) {
			let days = Math.trunc(statusFor.charge.time / 24);
			let hours = Math.trunc(statusFor.charge.time);
			let minutes = Math.round(
				(statusFor.charge.time - hours)
				* 12) * 5;
			if (days > 0) {
				hours = Math.round(statusFor.charge.time - days * 24);
				minutes = 0
			}

			this.updateText(completionParaId,
				this.translate("completion_time",
					{
						DAYS:
							days > 0 ?
								days > 1 ?
									this.translate("multiday", { NUM: "" + days }) :
									this.translate("1day") :
								" ",
						HOURS:
							hours > 0 ?
								hours >= 2 ?
									this.translate("multihours", { NUM: "" + hours }) :
									this.translate("1hour") :
								" ",
						MINUTES:
							minutes > 0 ?
								this.translate("minutes", { NUM: "" + minutes }) :
								" ",
						LISTSEP1: (hours > 0 && days > 0) ? this.translate("listsep") : " ",
						LISTSEP2: (hours > 0 && minutes > 0) ? this.translate("listsep") : " "
					}
				),
				animate
			);
			this.makeNodeVisible(completionParaId);
		}
		else {
			this.makeNodeInvisible(completionParaId)
		}

		// Update battery meter
		let soc = statusFor.charge.soc;
		let usableSoc = statusFor.charge.usable_soc;
		if (!usableSoc) {
			usableSoc = soc;
		}
		let lockedSoc = soc - usableSoc;
		let meterNode = document.getElementById(this.identifier + "-car-meter");
		let lockedMeterNode = document.getElementById(this.identifier + "-car-meter-unavailable");
		if (meterNode && lockedMeterNode) {
			meterNode.style.width = usableSoc + "%";
			lockedMeterNode.style.width = lockedSoc + "%";
			meterNode.classList.remove("battery", "battery-warn", "battery-critical")
			if (soc > 99.5 || soc < 7.5) {
				meterNode.classList.add("battery-critical");
			}
			else if (soc > 90.5 || soc < 19.5) {
				meterNode.classList.add("battery-warn");
			}
			else {
				meterNode.classList.add("battery");
			}
		}
		this.updateNode(
			this.identifier + "-car-meter-text",
			usableSoc || "??",
			"%",
			(lockedSoc >= 2) ? "❄ " : "",
			animate
		);
		if (consumptionVisible) {
			this.makeNodeVisible(consumptionId);
		}
		else {
			this.makeNodeInvisible(consumptionId);
		}
		return true;
	},

	// Great-circle distance in meters between two [lat, lon] pairs, or null
	// if either is missing or not numeric.
	distanceMeters: function (l1, l2) {
		if (!Array.isArray(l1) || !Array.isArray(l2)) {
			return null;
		}
		let [lat1, lon1, lat2, lon2] = [l1[0], l1[1], l2[0], l2[1]].map(Number);
		if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) {
			return null;
		}
		const toRad = Math.PI / 180;
		const dLat = (lat2 - lat1) * toRad;
		const dLon = (lon2 - lon1) * toRad;
		const a = Math.sin(dLat / 2) ** 2 +
			Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
		return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)));
	},

	isHome: function (location) {
		let distance = this.distanceMeters(this.config.home, location);
		return distance !== null && distance < this.config.homeRadius;
	},

	// True if the two points are within radiusMeters of each other, *and*
	// both are on the same side of the home boundary: a point inside the home
	// radius is by definition not the same location as one outside it.
	isSameLocation: function (l1, l2, radiusMeters) {
		let distance = this.distanceMeters(l1, l2);
		if (distance === null || !Number.isFinite(radiusMeters) || distance >= radiusMeters) {
			return false;
		}
		return this.isHome(l1) === this.isHome(l2);
	},

	// Rough radius of a place of the given ArcGIS feature type.  The geocoder
	// reports only a type and a center point, never a boundary, so these are
	// assumptions.  For a coarse type (county and up) this is just an upper
	// bound on how long its name may be reused.
	placeRadiusMeters: function (featureType) {
		switch (featureType) {
			case "Neighborhood":
			case "District":
				return 500;
			case "Hamlet":
			case "Village":
				return 1000;
			case "Town":
				return 1500;
			case "City":
			case "Locality":
				return 2500;
			case "County":
			case "Subregion":
				return 5000;
			default:
				return 1000;
		}
	},

	// Types too coarse to count as a "more specific" place worth watching for.
	isCoarseFeatureType: function (featureType) {
		return ["County", "Subregion", "State or Province", "Region",
			"Territory", "Country", "Island"].includes(featureType);
	},

	// Shortest distance in meters from `location` to any edge of a polygon
	// given as ArcGIS-style rings of [lon, lat] vertices (holes included, as
	// crossing into one also leaves the area).  Uses a local flat projection,
	// which is accurate at the scale of a township.
	distanceToRingsMeters: function (location, rings) {
		const toRad = Math.PI / 180;
		const R = 6371000;
		const [lat0, lon0] = location.map(Number);
		const kx = R * toRad * Math.cos(lat0 * toRad);
		const ky = R * toRad;
		let best = null;
		for (let ring of rings) {
			let pts = ring.map(p => [(p[0] - lon0) * kx, (p[1] - lat0) * ky]);
			for (let i = 1; i < pts.length; i++) {
				let [ax, ay] = pts[i - 1];
				let [bx, by] = pts[i];
				let dx = bx - ax;
				let dy = by - ay;
				let len2 = dx * dx + dy * dy;
				// Projection of the origin onto the segment, clamped to it
				let t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
				let d = Math.hypot(ax + t * dx, ay + t * dy);
				if (best === null || d < best) {
					best = d;
				}
			}
		}
		return best;
	},

	// US only: the Census county subdivision (township, borough, etc.)
	// containing `location`, as { name, edgeMeters }, or null if none, on
	// failure, or for statistical areas that are not real governments.
	// `region` is the state name, appended the way ArcGIS names places.  The
	// caller is responsible for only calling this within the US.
	fetchCountySubdivision: async function (location, region) {
		try {
			let url = "https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/" +
				"Places_CouSub_ConCity_SubMCD/MapServer/1/query?f=json" +
				"&geometryType=esriGeometryPoint&inSR=4326&outSR=4326" +
				"&spatialRel=esriSpatialRelIntersects" +
				"&outFields=NAME,BASENAME,FUNCSTAT&returnGeometry=true" +
				"&maxAllowableOffset=0.0003&geometryPrecision=5" +
				"&geometry=" + location[1] + "%2C" + location[0];
			let result = await fetch(url, { signal: AbortSignal.timeout(8000) });
			if (!result.ok) {
				return null;
			}
			let feature = ((await result.json()).features || [])[0];
			// FUNCSTAT "A" is an active government; others are statistical or
			// fictitious divisions that would not mean anything to a person.
			if (!feature || feature.attributes.FUNCSTAT !== "A" || !feature.geometry ||
				!feature.geometry.rings) {
				return null;
			}
			let base = feature.attributes.BASENAME;
			let kind = feature.attributes.NAME.slice(base.length).trim();
			// Cities, towns and villages are known by their bare names; a
			// township needs its label to be understood.
			let label = ["city", "town", "village", "borough", "municipality"].includes(kind.toLowerCase()) ?
				base : base + " " + kind.replace(/\b\w/g, c => c.toUpperCase());
			let edge = this.distanceToRingsMeters(location, feature.geometry.rings);
			if (edge === null) {
				return null;
			}
			return { name: region ? label + ", " + region : label, edgeMeters: edge };
		}
		catch {
			return null;
		}
	},

	// Nearest named places to `location`, closest first, as ArcGIS candidates
	// (each with an address, a Type attribute and a center point), or null on
	// any failure.  Reverse geocoding answers only by containment, so this is
	// the one way to learn what named places are close by.  Populated Place
	// covers towns, villages, hamlets and neighborhoods (plus counties, which
	// callers ignore).
	fetchNearbyPlaces: async function (location) {
		try {
			let url = "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/" +
				"findAddressCandidates?f=json&category=Populated%20Place&maxLocations=10&outFields=Type&singleLine=" +
				"&location=" + location[1] + "%2C" + location[0];
			let result = await fetch(url);
			if (!result.ok) {
				return null;
			}
			return (await result.json()).candidates || [];
		}
		catch {
			return null;
		}
	},

	// How far from `location` the name just reverse-geocoded there (of
	// `matchedType`) can be reused.  A coarse name such as a county must not
	// linger while the car passes through a named town, so stop reusing the
	// name before reaching the likely edge of the nearest other named place
	// (from fetchNearbyPlaces).  The reply gives a place's center, so its edge
	// is estimated by subtracting a typical radius for its type.  Never
	// exceeds the matched type's own radius, and falls back to a conservative
	// value when no nearby-places data is available.
	cacheRadiusMeters: function (matchedName, matchedType, location, candidates) {
		const MIN_RADIUS = MIN_NAME_RADIUS_METERS;
		const cap = this.placeRadiusMeters(matchedType);
		const fallback = this.isCoarseFeatureType(matchedType) ? 500 : cap;
		let nearest = null;
		for (let c of candidates || []) {
			let type = c.attributes && c.attributes.Type;
			// Civil townships come back typed as cities but are never what
			// reverse geocoding names, and their centers say little about
			// where a place name would start to apply.
			if (!c.location || this.isCoarseFeatureType(type) || c.address === matchedName ||
				/\bTownship of\b/i.test(c.address)) {
				continue;
			}
			let distance = this.distanceMeters(location, [c.location.y, c.location.x]);
			if (distance === null) {
				continue;
			}
			let toEdge = distance - this.placeRadiusMeters(type);
			if (nearest === null || toEdge < nearest) {
				nearest = toEdge;
			}
		}
		if (nearest === null) {
			return fallback;
		}
		return Math.min(cap, Math.max(MIN_RADIUS, nearest));
	},

	formatAsK: function (number, unit) {
		let separator = (unit[0] === "%") ? "" : " "
		if (isNaN(number)) {
			return number + separator + unit;
		}
		else if (number > 950) {
			return Math.round(number / 100) / 10.0 + separator + "k" + unit;
		}
		else {
			return Math.round(number) + separator + unit;
		}
	},

	updateNode: function (id, value, unit, prefix = "", animate = true) {
		this.updateText(id, prefix + this.formatAsK(value, unit), animate);
	},

	updateText: function (id, text, animate = true, classAdd = null, classRemove = null) {
		let targetNode = document.getElementById(id);
		let self = this;

		// Normalize the text before update/comparison
		text = text.replace(/\s+/g, " ").trim();

		if (targetNode && (
			targetNode.innerText !== text ||
			(classAdd && !this.classPresent(targetNode, classAdd)) ||
			(classRemove && this.classPresent(targetNode, classRemove)))) {
			if (animate) {
				targetNode.style.opacity = 0
				setTimeout(function () {
					self.updateClass(targetNode, classAdd, classRemove);
					targetNode.innerText = text;
					targetNode.style.opacity = 1;
				}, 250);
			}
			else {
				self.updateClass(targetNode, classAdd, classRemove);
				targetNode.innerText = text;
			}
		}
	},

	updateClass: function (node, classAdd = null, classRemove = null) {
		if (node) {
			if (classAdd) {
				if (Array.isArray(classAdd)) {
					node.classList.add(...classAdd);
				}
				else {
					node.classList.add(classAdd);
				}
			}
			if (classRemove) {
				if (Array.isArray(classRemove)) {
					node.classList.remove(...classRemove);
				}
				else {
					node.classList.remove(classRemove);
				}
			}
		}
	},

	classPresent: function (node, classList) {
		if (classList && node) {
			if (Array.isArray(classList)) {
				return classList.some(toCheck => node.classList.contains(toCheck));
			}
			else {
				return node.classList.contains(classList);
			}
		}
		else {
			return false;
		}
	},

	updateChart: function (chart, display_array, distribution) {
		if (chart) {
			chart.data.datasets[0].data = display_array.map((entry) => distribution[entry.key]);
			chart.update();
		}
	},

	makeNodeVisible: function (identifier) {
		this.setNodeVisibility(identifier, "block");
	},

	setNodeVisibility: function (identifier, value) {
		let node = document.getElementById(identifier);
		if (node) {
			node.style.display = value;
		}
	},

	makeNodeInvisible: function (identifier) {
		this.setNodeVisibility(identifier, "none");
	},

	updateData: async function () {
		// Check if we need to advance dayMode
		let now = new Date();
		if (this.dayNumber != now.getDay() ||
			!this.sunrise || !this.sunset ||
			(this.dayMode === "morning" && now.getTime() > this.sunrise) ||
			(this.dayMode === "day" && now.getTime() > this.sunset)) {
			await this.advanceDayMode();
		}

		// Check for any overdue timeouts
		this.checkTimeouts();
		let anyProductionToday = this.teslaAggregates && this.dayStart ?
			this.teslaAggregates.solar.energy_exported > this.dayStart.solar.export :
			null;
		let isDay = this.dayMode === "day" && anyProductionToday !== false;
		let showCurrent = isDay && this.flows && this.flows.sources.solar.total > 5;

		/*******************
		 * SolarProduction *
		 *******************/
		if (this.flows) {
			this.updateNode(
				this.identifier + "-SolarProduction",
				this.flows.sources.solar.total,
				"W",
				"",
				this.dayMode === "day"
			);
			this.updateChart(this.charts.solarProduction, DISPLAY_SINKS, this.flows.sources.solar.distribution);
			let dayContent = this.identifier + "-SolarDay";
			let nightContent = this.identifier + "-SolarNight";
			if (showCurrent) {
				this.makeNodeVisible(dayContent);
				this.makeNodeInvisible(nightContent);
			}
			else {
				this.makeNodeInvisible(dayContent);
				this.makeNodeVisible(nightContent);
				this.updateText(
					this.identifier + "-SolarHeader",
					this.translate(isDay ? "solar_sameday" : "solar_prevday")
				)
				this.updateText(
					this.identifier + "-SolarTodayYesterday",
					this.translate(
						(this.dayMode === "morning" || !anyProductionToday) ?
							"yesterday" :
							(this.dayMode === "day" ? "today_during" : "today")
					)
				);
			}
		}

		if (this.teslaAggregates && this.dayStart) {
			this.updateNode(
				this.identifier + "-SolarTotalTextA",
				this.teslaAggregates.solar.energy_exported - this.dayStart.solar.export,
				"Wh " + this.translate("today"), "", showCurrent
			);
			this.updateNode(
				this.identifier + "-SolarYesterdayTotal",
				this.yesterdaySolar,
				"Wh " + this.translate("yesterday"), "", showCurrent
			);
			this.updateNode(
				this.identifier + "-SolarTotalB",
				(this.dayMode === "morning" || !anyProductionToday) ?
					this.yesterdaySolar :
					(this.teslaAggregates.solar.energy_exported - this.dayStart.solar.export),
				"Wh", "", !showCurrent
			);
			this.makeNodeVisible(this.identifier + "-SolarTotalTextA");
			this.makeNodeVisible(this.identifier + "-SolarYesterdayTotal");

			let scChart = this.charts.selfConsumption
			if (scChart) {
				let offset = [
					this.teslaAggregates.solar.energy_exported - this.dayStart.solar.export,
					this.teslaAggregates.load.energy_imported - this.dayStart.house.import
				];
				offset[1] -= Math.min(offset[0], offset[1]);

				scChart.data.datasets[1].data = offset;
				scChart.update();
			}

		}


		/********************
		 * HouseConsumption *
		 ********************/
		if (this.flows) {
			this.updateNode(this.identifier + "-HouseConsumption", this.flows.sinks.house.total, "W");
			this.updateChart(this.charts.houseConsumption, DISPLAY_SOURCES, this.flows.sinks.house.sources);
			if (this.dayStart) {
				this.updateNode(
					this.identifier + "-UsageTotal",
					this.teslaAggregates.load.energy_imported - this.dayStart.house.import - this.carTotalToday(),
					"Wh " + this.translate("today")
				);
				this.updateNode(
					this.identifier + "-UsageTotalYesterday",
					this.yesterdayUsage - this.carTotalYesterday(),
					"Wh " + this.translate("yesterday")
				)
				this.makeNodeVisible(this.identifier + "-UsageTotal");
				this.makeNodeVisible(this.identifier + "-UsageTotalYesterday");
			}
		}

		/********
		 * Grid *
		 ********/
		if (this.flows) {
			// Display/hide Storm Watch
			let swNode = this.identifier + "-StormWatch";
			if (this.stormWatch) {
				this.makeNodeVisible(swNode);
			}
			else {
				this.makeNodeInvisible(swNode);
			}

			// Various grid states
			let directionNodeId = this.identifier + "-GridDirection";
			let inOutNodeId = this.identifier + "-GridInOut";
			let icon = document.getElementById(this.identifier + "-GridIcon");
			this.updateClass(icon, null, [
				"fa-long-arrow-alt-right",
				"fa-long-arrow-alt-left",
				"fa-times",
				"bright",
				"grid-error",
			]);
			if (this.gridStatus != "SystemGridConnected") {
				// Grid outage
				this.updateText(directionNodeId,
					this.translate(
						this.gridStatus == "SystemTransitionToGrid" ?
							"grid_transition" :
							"grid_disconnected"
					),
					true, "grid-error"
				);
				this.updateClass(icon, ["fa-times", "grid-error"]);
				this.makeNodeInvisible(inOutNodeId);
				if (!this.gridOutageStart) {
					this.gridOutageStart = Date.now();
				}
			}
			else if (this.flows.sources.grid.total >= 0.5) {
				// Importing energy
				this.updateText(directionNodeId, this.translate("grid_supply"), true, null, "grid-error")
				this.updateNode(inOutNodeId,
					this.flows.sources.grid.total, "W");
				this.updateClass(icon, ["fa-long-arrow-alt-right", "bright"]);
				this.makeNodeVisible(inOutNodeId);
			}
			else if (this.flows.sinks.grid.total >= 0.5) {
				this.updateText(directionNodeId, this.translate("grid_receive"), true, null, "grid-error")
				this.updateNode(inOutNodeId,
					this.flows.sinks.grid.total, "W");
				this.updateClass(icon, ["fa-long-arrow-alt-left", "bright"]);
				this.makeNodeVisible(inOutNodeId);
			}
			else {
				this.updateText(directionNodeId, this.translate("grid_idle"), true, null, "grid-error");
				this.makeNodeInvisible(inOutNodeId);
			}

			if (this.dayStart) {
				this.updateNode(
					this.identifier + "-GridInToday",
					this.teslaAggregates.site.energy_imported - this.dayStart.grid.import,
					"Wh " + this.translate("import_today")
				);
				this.updateNode(
					this.identifier + "-GridInYesterday",
					this.yesterdayImport,
					"Wh " + this.translate("yesterday")
				);
				this.updateNode(
					this.identifier + "-GridOutToday",
					this.teslaAggregates.site.energy_exported - this.dayStart.grid.export,
					"Wh " + this.translate("export_today")
				);
				this.updateNode(
					this.identifier + "-GridOutYesterday",
					this.yesterdayExport,
					"Wh " + this.translate("yesterday")
				);
			}
		}

		/*******************
		 * Powerwall Meter *
		 *******************/
		if (this.teslaAggregates) {
			let battery = this.teslaAggregates.battery.instant_power;
			let targetId = this.identifier + "-PowerwallStatus";
			if (Math.abs(battery) > 20) {
				this.updateNode(
					targetId,
					Math.abs(battery),
					"W",
					this.translate(battery > 0 ? "battery_supply" : "battery_charging") + " ",
					false
				);
			}
			else {
				this.updateText(targetId, this.translate("battery_standby"));
			}
		}

		/****************
		 * Energy Flows *
		 ****************/
		let energyBar = this.charts.energyBar;
		if (energyBar) {
			energyBar.data.datasets[0].data = this.dataTotals();
			energyBar.update();
		}
	},

	dataTotals: function () {
		let carTotal = this.carTotalToday();
		if (this.dayStart) {
			let result = [
				// Grid out/in
				[
					this.dayStart.grid.export -
					this.teslaAggregates.site.energy_exported,
					this.teslaAggregates.site.energy_imported - this.dayStart.grid.import
				],
				// Battery out/in
				[
					this.dayStart.battery.import - this.teslaAggregates.battery.energy_imported,
					this.teslaAggregates.battery.energy_exported -
					this.dayStart.battery.export
				],
				// House out
				[
					carTotal + this.dayStart.house.import - this.teslaAggregates.load.energy_imported,
					0
				],
				// Car out - TODO
				[
					-1 * carTotal,
					0
				],
				// Solar in
				[
					0,
					this.teslaAggregates.solar.energy_exported -
					this.dayStart.solar.export
				]
			];
			if (!this.twcEnabled) {
				result.splice(3, 1);
			}
			return result;
		}
		else {
			return Array(5).fill(Array(2).fill(0));
		}
	},

	cachedCarTotal: null,
	carTotalToday: function () {
		if (Array.isArray(this.chargeHistory) && !this.cachedCarTotal) {
			let midnight = luxon.DateTime.local().setZone(this.timezone).startOf('day');
			this.cachedCarTotal = this.chargeHistory.filter(
				entry => luxon.DateTime.fromISO(entry.timestamp) >= midnight
			).reduce((total, next) => total + next.charger_power / 12, 0)
		}
		return this.cachedCarTotal || 0;
	},
	cachedCarYesterday: null,
	carTotalYesterday: function () {
		if (Array.isArray(this.chargeHistory) && !this.cachedCarYesterday) {
			let midnight = luxon.DateTime.local().setZone(this.timezone).startOf('day');
			let prevMidnight = midnight.minus({ "days": 1 });
			this.cachedCarYesterday = this.chargeHistory.filter(
				entry => {
					let date = luxon.DateTime.fromISO(entry.timestamp);
					return date >= prevMidnight && date < midnight;
				}).reduce((total, next) => total + next.charger_power / 12, 0);
		}
		return this.cachedCarYesterday || 0;
	},

	notificationReceived: function (notification, payload, sender) {
		var self = this;
		if (!sender) {
			// Received from core system
			if (notification === "MODULE_DOM_CREATED") {
				// DOM has been created, so hook up the graph objects
				self.buildGraphs()
			}
		}
		if (notification === "USER_PRESENCE") {
			if (payload) {
				this.resume();
			}
			else {
				this.suspend();
			}
		}
	},

	dayNumber: -1,
	advanceDayMode: async function () {
		let now = new Date();
		let self = this;
		if (now.getDay() != this.dayNumber) {
			this.dayNumber = now.getDay();
			this.sunrise = null;
			this.sunset = null;
			this.cachedCarYesterday = null;
			this.cachedCarTotal = null;

			if (now.getHours() == 0 && now.getMinutes() == 0) {
				// It's midnight
				this.updateSelfConsumption();
				if (this.dayStart) {
					this.yesterdaySolar = (
						this.teslaAggregates.solar.energy_exported -
						this.dayStart.solar.export
					);
					this.yesterdayUsage = (
						this.teslaAggregates.load.energy_imported -
						this.dayStart.house.import
					);
					this.yesterdayImport = (
						this.teslaAggregates.site.energy_imported -
						this.dayStart.grid.import
					);
					this.yesterdayExport = (
						this.teslaAggregates.site.energy_exported -
						this.dayStart.grid.export
					);
				}
				this.dayStart = {
					solar: {
						export: this.teslaAggregates.solar.energy_exported
					},
					grid: {
						export: this.teslaAggregates.site.energy_exported,
						import: this.teslaAggregates.site.energy_imported
					},
					battery: {
						export: this.teslaAggregates.battery.energy_exported,
						import: this.teslaAggregates.battery.energy_imported
					},
					house: {
						import: this.teslaAggregates.load.energy_imported
					}
				};
			}
			else {
				this.dayStart = null;
			}
		}

		if (!this.dayStart) {
			this.updateEnergy();
		}

		let riseset = {};
		if ((!this.sunrise || !this.sunset) && this.config.home) {
			try {
				let url = "https://api.sunrise-sunset.org/json?lat=" +
					this.config.home[0] + "&lng=" + this.config.home[1] +
					"&formatted=0&date=" +
					[now.getFullYear(), now.getMonth() + 1, now.getDate()].join("-");
				let result = await fetch(url);
				if (result.ok) {
					let response = await result.json();
					for (const tag of ["sunrise", "sunset"]) {
						if (response.results[tag]) {
							riseset[tag] = Date.parse(response.results[tag]);
						}
					}
				}
			}
			catch (e) {
				this.Log("Sunrise/sunset lookup failed; using default times: " + e);
			}
		}
		this.sunrise = this.sunrise || riseset.sunrise || new Date().setHours(6, 0, 0, 0);
		this.sunset = this.sunset || riseset.sunset || new Date().setHours(20, 30, 0, 0);

		now = now.getTime();
		if (now < this.sunrise) {
			this.dayMode = "morning";
		}
		else if (now > this.sunset) {
			this.dayMode = "night";
		}
		else {
			this.dayMode = "day";
		}

		this.doTimeout("midnight", () => self.advanceDayMode(), new Date().setHours(24, 0, 0, 0) - now, true);
	},

	buildGraphs: function () {
		this.Log("Rebuilding graphs");
		var self = this;

		Chart.register(ChartDataLabels);
		Chart.helpers.merge(Chart.defaults, {
			elements: {
				arc: {
					borderWidth: 0
				}
			},
			plugins: {
				legend: {
					display: false
				},
				tooltip: {
					enabled: false
				},
				datalabels: {
					color: "white",
					textAlign: "center",
					clip: false,
					display: function (context) {
						return context.dataset.data[context.dataIndex] >= 0.5 ? "auto" : false;
					},
					labels: {
						title: {
							font: {
								size: 16,
								weight: "bold"
							}
						}
					},
					formatter: function (value, context) {
						return [
							context.dataset.labels[context.dataIndex],
							self.formatAsK(value, "W")
						];
					}
				}
			}
		});
		for (const i of [Chart.overrides.doughnut, Chart.overrides.pie]) {
			Chart.helpers.merge(i, {
				responsive: true,
				maintainAspectRatio: true,
				aspectRatio: 1.12
			});
		}

		for (const oldChart in this.charts) {
			this.charts[oldChart].destroy();
		}
		this.charts = {};

		var myCanvas = document.getElementById(this.identifier + "-SolarDestinations");
		if (myCanvas) {
			let distribution = this.flows ? this.flows.sources.solar.distribution : {};

			// Build the chart on the canvas
			var solarProductionPie = new Chart(myCanvas, {
				type: "pie",
				data: {
					datasets: [
						{
							data: DISPLAY_SINKS.map((entry) => distribution[entry.key]),
							backgroundColor: DISPLAY_SINKS.map((entry) => entry.color),
							weight: 2,
							labels: DISPLAY_SINKS.map((entry) => this.translate(entry.key))
						},
						{
							data: [1],
							backgroundColor: SOLAR.color,
							weight: 1,
							showLine: false,
							datalabels: {
								labels: {
									title: null,
									value: null
								}
							}
						}
					]
				}
			});
			this.charts.solarProduction = solarProductionPie;
		}

		myCanvas = document.getElementById(this.identifier + "-HouseSources");
		if (myCanvas) {
			let distribution = this.flows ? this.flows.sinks.house.sources : {};

			// Build the chart on the canvas
			var houseConsumptionPie = new Chart(myCanvas, {
				type: "pie",
				data: {
					datasets: [
						{
							data: DISPLAY_SOURCES.map((entry) => distribution[entry.key]),
							backgroundColor: DISPLAY_SOURCES.map((entry) => entry.color),
							weight: 2,
							labels: DISPLAY_SOURCES.map((entry) => this.translate(entry.key))
						},
						{
							data: [1],
							backgroundColor: HOUSE.color,
							weight: 1,
							showLine: false,
							datalabels: {
								labels: {
									title: null,
									value: null
								}
							}
						}
					]
				}
			});
			this.charts.houseConsumption = houseConsumptionPie;
		}

		myCanvas = document.getElementById(this.identifier + "-SelfPoweredDetails");
		if (myCanvas) {
			let offset = [0, 1];
			if (this.teslaAggregates && this.dayStart) {
				offset = [
					this.teslaAggregates.solar.energy_exported - this.dayStart.solar.export,
					this.teslaAggregates.load.energy_imported - this.dayStart.house.import
				];
				offset[1] -= Math.max(offset[0], 0);
			}
			let scSources = [SOLAR, POWERWALL, GRID];
			var selfConsumptionDoughnut = new Chart(myCanvas, {
				type: "doughnut",
				data: {
					datasets: [
						{
							data: this.selfConsumptionToday,
							backgroundColor: scSources.map(entry => entry.color),
							labels: scSources.map(entry => this.translate(entry.key)),
							datalabels: {
								formatter: function (value, context) {
									return [
										context.dataset.labels[context.dataIndex],
										Math.round(value) + "%"
									];
								}
							},
							weight: 7
						},
						{
							data: offset,
							backgroundColor: [SOLAR.color, "rgba(0,0,0,0)"],
							datalabels: {
								labels: {
									title: null,
									value: null
								}
							},
							weight: 1
						},
					]
				},
				options: {
					cutout: "60%"
				}
			});
			this.charts.selfConsumption = selfConsumptionDoughnut;
		}

		myCanvas = document.getElementById(this.identifier + "-EnergyBar");
		if (myCanvas && this.teslaAggregates) {
			let data = this.dataTotals();
			// Horizontal bar chart here
			let energyBar = new Chart(myCanvas, {
				type: 'bar',
				data: {
					labels: DISPLAY_ALL.map(entry => this.translate(entry.key)),
					datasets: [{
						backgroundColor: DISPLAY_ALL.map(entry => entry.color),
						borderColor: DISPLAY_ALL.map(entry => entry.color),
						borderWidth: 1,
						data: data
					}]
				},
				options: {
					indexAxis: 'y',
					// Elements options apply to all of the options unless overridden in a dataset
					// In this case, we are setting the border of each horizontal bar to be 2px wide
					elements: {
						rectangle: {
							borderWidth: 2,
						}
					},
					maintainAspectRatio: true,
					aspectRatio: 1.7,
					title: {
						display: false
					},
					plugins: {
						datalabels: false,
						annotation: {
							drawTime: 'afterDatasetsDraw',
							annotations: [{
								type: 'line',
								mode: 'vertical',
								scaleID: 'xAxis',
								value: 0,
								borderColor: 'black',
								borderWidth: 0.5,
								label: {
									enabled: false
								}
							}]
						}
					},
					scales: {
						xAxis: {
							beginAtZero: true,
							ticks: {
								callback: function (value) {
									if (value % 1000 == 0) {
										return Math.abs(value) / 1000;
									}
								},
								color: "white",
								precision: -3,
							},
							suggestedMax: 1000,
							suggestedMin: -1000,
							title: {
								display: true,
								text: this.translate("energybar_label"),
								color: "white"
							}
						},
						yAxis: {
							ticks: {
								color: "white"
							}
						}
					}
				}
			});
			this.charts.energyBar = energyBar;
		}

		myCanvas = document.getElementById(this.identifier + "-PowerLine");
		if (myCanvas) {
			let data = this.processPowerHistory();
			let powerLine = new Chart(myCanvas, {
				type: 'line',
				data: data,
				options: {
					elements: {
						point: {
							radius: 0
						}
					},
					maintainAspectRatio: true,
					aspectRatio: 1.7,
					spanGaps: false,
					title: {
						display: false
					},
					plugins: {
						datalabels: false,
						annotation: {
							drawTime: 'afterDatasetsDraw',
							annotations: [
								this.zeroLineAnnotation(),
								...this.touAnnotations(
									luxon.DateTime.local().setZone(this.timezone).startOf('day'))
							]
						}
					},
					scales: {
						xAxis: {
							id: "xAxis",
							type: "time",
							min: luxon.DateTime.local().setZone(this.timezone).startOf('day').toString(),
							max: luxon.DateTime.local().setZone(this.timezone).endOf('day').toString(),
							ticks: {
								color: "white",
								autoSkipPadding: 10
							}
						},
						yAxis: {
							id: "yAxis",
							type: "linear",
							ticks: {
								callback: function (value) {
									let clip = this._userMax;
									value = Math.abs(value);
									if (value % 1000 == 0 || value == clip) {
										let result = value / 1000;
										if (clip && value >= clip) {
											result = ">" + result;
										}
										return result;
									}
								},
								color: "white",
								precision: -3
							},
							title: {
								display: true,
								text: this.translate("powerline_label"),
								color: "white"
							},
							stacked: true,
							max: data.clip,
							min: -1 * data.clip
						}
					}
				}
			});
			this.charts.powerLine = powerLine;
		}
	},

	processPowerHistory: function () {
		// {
		// 	labels: DISPLAY_ALL.map(entry => entry.displayAs),
		// 	datasets: [{
		// 		backgroundColor: DISPLAY_ALL.map(entry => entry.color),
		// 		borderColor: DISPLAY_ALL.map(entry => entry.color),
		// 		borderWidth: 1,
		// 		data: data
		// 	}]
		// }
		if (this.powerHistory) {
			let self = this;
			let lastMidnight = luxon.DateTime.local().setZone(this.timezone).startOf('day');
			let chargepoints = (this.chargeHistory || []).filter(
				entry => luxon.DateTime.fromISO(entry.timestamp) >= lastMidnight
			)
			let datapoints = this.powerHistory.filter(
				entry => luxon.DateTime.fromISO(entry.timestamp) >= lastMidnight
			).map(function (entry, index) {
				entry.charger_power = 0;
				if (chargepoints[index]) {
					if (chargepoints[index].timestamp !== entry.timestamp) {
						self.Log("Date mismatch, " + chargepoints[index].timestamp + " vs. " + entry.timestamp);
					}
					entry.car_power = -1 * chargepoints[index].charger_power
				}
				else {
					entry.car_power = 0;
				}
				return entry
			});
			let entryVal = function (sample, entry, filter) {
				if (sample) {
					switch (entry.key) {
						case "solar":
						case "battery":
						case "grid":
							return filter(sample[entry.key + "_power"]);
						case "car":
						case "house": {
							// Positive
							let housePlusCar =
								sample.solar_power +
								sample.battery_power +
								sample.grid_power;
							if (Math.abs(sample.car_power) > housePlusCar) {
								// TWC claims to have delivered more power than 
								// Powerwall says house+car used in this period.
								//
								// Allocate everything to car charging, but this is still a bug.
								return filter(entry.key == "car" ? -1 * housePlusCar : 0);
							}
							else {
								return filter(entry.key == "car" ? sample.car_power : -1 * (housePlusCar + sample.car_power));
							}
						}
						default:
							return 0;
					}
				}
				else {
					return 0;
				}
			}

			let process_dataset = (entry, filter) => {
				return {
					borderColor: entry.color,
					borderWidth: 1,
					order: {
						house: 1,
						car: 2,
						solar: 3,
						battery: 4,
						grid: 5
					}[entry.key],
					fill: {
						target: "origin",
						above: entry.color,
						below: entry.color
					},
					data: datapoints.
						map(sample => {
							let val = entryVal(sample, entry, filter);
							return val
						}).
						map((val, i, vals) =>
							(vals[i] || vals[i - 1] || vals[i + 1]) ?
								Math.abs(val) >= 1 ? val : (filter(.0001) + filter(-.0001))
								: null)
				};
			};
			let sources = DISPLAY_SOURCES.map(entry => process_dataset(entry, x => x > 0 ? x : 0));
			let sinks = DISPLAY_SINKS.map(entry => process_dataset(entry, x => x < 0 ? x : 0));
			let result = {
				labels: datapoints.map(entry => entry.timestamp),
				datasets: [
					...sources,
					...sinks
				]
			};
			let posTotal = sources.reduce(
				(series, set) => series.map(
					(element, index) => element + set.data[index]
				),
				new Array(sources[0].data.length).fill(0)
			);
			let max = Math.max(...posTotal);
			if (max >= 5000 && this.config.powerlineClip !== false) {
				let mean = this.average(posTotal);
				let stddev = this.stddev(posTotal);
				let exceptLastShown = series => {
					let copySeries = [...series].sort((a, b) => a.order - b.order);
					return posTotal.map(
						(value, index) => {
							let exceptLast = copySeries.
								map(source => Math.abs(source.data[index])).
								filter(e => e && e > 1).
								slice(0, -1).
								reduce((s, v) => s + v, 0)
							return exceptLast < .9 * value ? exceptLast : 0;
						}
					);
				};
				if (max > (mean + 3 * stddev)) {
					let clipLimit = Math.max(
						...posTotal.filter(value => value <= (mean + 2 * stddev)),
						...posTotal.slice(Math.max(posTotal.length - 5, 0))
					);
					if (this.config.powerlineClip === null) {
						clipLimit = Math.max(clipLimit,
							...exceptLastShown(sources),
							...exceptLastShown(sinks),
						);
					}
					let scaleFactor;
					if (clipLimit > 10000) {
						scaleFactor = 5000;
					}
					else if (clipLimit > 5000) {
						scaleFactor = 2000;
					}
					else {
						scaleFactor = 1000;
					}
					clipLimit = Math.ceil(clipLimit / scaleFactor) * scaleFactor;
					if (max > clipLimit) {
						result.clip = clipLimit;
					}
				}
			}
			return result;
		}
		else {
			return {
				labels: [],
				datasets: [],
				clip: null
			}
		}
	},

	average: function (array) {
		if (Array.isArray(array) && array.length > 0) {
			let total = array.reduce((sum, value) => sum + value, 0);
			return total / array.length;
		}
		else {
			return NaN;
		}
	},

	stddev: function (array) {
		if (Array.isArray(array) && array.length > 0) {
			let mean = this.average(array);
			let diffsq = array.map(value => Math.pow(value - mean, 2));
			return Math.sqrt(this.average(diffsq));
		}
		else {
			return NaN;
		}
	},

	attributeFlows: function (teslaAggregates, twcConsumption) {
		if (teslaAggregates) {
			let solar = Math.trunc(teslaAggregates.solar.instant_power);
			if (solar < 5) {
				solar = 0;
			}
			let battery = Math.trunc(teslaAggregates.battery.instant_power);
			if (Math.abs(battery) <= 20) {
				battery = 0;
			}
			let house = Math.trunc(teslaAggregates.load.instant_power);
			let car = 0;
			if (twcConsumption && twcConsumption <= house) {
				car = twcConsumption;
				house -= car;
			}
			let grid = teslaAggregates.site.instant_power;

			let flows = {
				solar: {
					unassigned: ((solar > 0) ? solar : 0),
					battery: 0,
					house: 0,
					car: 0,
					grid: 0
				},
				battery: {
					unassigned: ((battery > 0) ? battery : 0),
					house: 0,
					car: 0,
					grid: 0,
					battery: 0
				},
				grid: {
					unassigned: ((grid > 0) ? grid : 0),
					battery: 0,
					house: 0,
					car: 0,
					grid: 0
				},
				unassigned: {
					battery: ((battery < 0) ? Math.abs(battery) : 0),
					house: house,
					car: car,
					grid: ((grid < 0) ? Math.abs(grid) : 0)
				}
			}

			for (const source of DISPLAY_SOURCES.map((value) => value.key)) {
				for (const sink of DISPLAY_SINKS.map((value) => value.key)) {
					let amount_to_claim = Math.min(flows[source].unassigned, flows.unassigned[sink]);
					flows[source].unassigned -= amount_to_claim;
					flows.unassigned[sink] -= amount_to_claim;
					flows[source][sink] = amount_to_claim;
				}
				delete flows[source].unassigned;
			}

			let result = {
				sources: {},
				sinks: {}
			}

			for (const source of DISPLAY_SOURCES) {
				let target = {};
				let total = 0;
				target.distribution = flows[source.key]
				for (const sink of DISPLAY_SINKS) {
					total += flows[source.key][sink.key];
				}
				target.total = total;
				result.sources[source.key] = target;
			}
			for (const sink of DISPLAY_SINKS) {
				let target = {};
				let total = 0;
				target.sources = {};
				for (const source of DISPLAY_SOURCES) {
					total += flows[source.key][sink.key];
					target.sources[source.key] = flows[source.key][sink.key];
				}
				target.total = total;
				result.sinks[sink.key] = target;
			}
			return result;
		}
		else {
			return null;
		}
	},

	focusOnVehicles: async function (vehicles, numCharging) {
		// Makes the "car status" tile focus on particular vehicles
		// "vehicles" is a set
		// "numCharging" indicates how many cars are charging

		if (!vehicles) {
			return;
		}

		// For the purposes of this function, it's sufficient to check length and equality of values
		let areVehiclesDifferent =
			vehicles.length !== this.displayVehicles.length ||
			vehicles.some((newVehicle, index) => newVehicle !== this.displayVehicles[index]) ||
			this.numCharging !== numCharging;

		if (this.numCharging !== numCharging ||
			this.vehicles.filter(
				vehicle => vehicle.charge &&
					vehicle.charge.state === "Charging" &&
					this.isHome(vehicle.drive.location)
			).length !== numCharging) {
			// If numCharging has changed, or if it disagrees with the Tesla API, refresh
			this.numCharging = numCharging;
			this.updateVehicleData(30000);
		}

		if (areVehiclesDifferent) {
			this.displayVehicles = vehicles;
			await this.advanceToNextVehicle();
		}
	},

	advanceToNextVehicle: async function () {
		let indexToFocus = (this.displayVehicles.indexOf(this.vehicleInFocus) + 1) % this.displayVehicles.length;
		let focusSameVehicle = false;
		if (this.displayVehicles.length === 0) {
			indexToFocus = -1;
		}
		else {
			focusSameVehicle = this.displayVehicles[indexToFocus] === this.vehicleInFocus;
		}

		if (indexToFocus >= 0) {
			let carTile = document.getElementById(this.identifier + "-CarTile");
			if (carTile) {
				if (!focusSameVehicle) {
					carTile.style.opacity = 0;
					await this.delay(500);
				}
				this.vehicleInFocus = this.displayVehicles[indexToFocus];
				await this.drawStatusForVehicle(this.vehicleInFocus, this.numCharging, !focusSameVehicle);
				if (!focusSameVehicle) {
					carTile.style.opacity = 1;
				}
			}
		}
		else {
			// Should only happen if TWCManager reports cars charging, but no cars are identified as charging
			// Hopefully can resolve by polling for vehicle data more often, so we find the charging car.
			// If it's a friend's car, this won't work.
			this.updateVehicleData(30000);
		}
	},

	delay: function (ms) {
		return new Promise(resolve => setTimeout(resolve, ms));
	},

	createCompositorUrl: function (config) {
		let { url, warnings } = TeslaCompositor.build(config);
		for (const warning of warnings) {
			this.Log(warning);
		}
		return url;
	}
});
