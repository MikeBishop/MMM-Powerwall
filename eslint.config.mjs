import js from "@eslint/js";
import globals from "globals";

export default [
	js.configs.recommended,
	{
		// Loaded by the browser as plain scripts
		files: ["MMM-Powerwall.js", "compositor.js"],
		languageOptions: {
			sourceType: "script",
			globals: globals.browser
		}
	},
	{
		files: ["MMM-Powerwall.js"],
		languageOptions: {
			globals: {
				// Provided by MagicMirror
				Log: "readonly",
				Module: "readonly",
				// Provided by the files listed in getScripts()
				Chart: "readonly",
				ChartDataLabels: "readonly",
				luxon: "readonly",
				TeslaCompositor: "readonly"
			}
		}
	},
	{
		// Also require()d by node_helper.js, behind a typeof check
		files: ["compositor.js"],
		languageOptions: {
			globals: { module: "writable" }
		}
	},
	{
		files: ["node_helper.js", "powerwall.js", "test/**/*.js"],
		languageOptions: {
			sourceType: "commonjs",
			globals: globals.node
		}
	}
];
