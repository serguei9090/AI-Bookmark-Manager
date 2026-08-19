import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import * as esbuild from "esbuild";
import { defineConfig, type Plugin } from "vite";

/**
 * Bundles the MV3 service worker into dist/background.js.
 *
 * The worker lives in src/ so it can import the shared AI service rather than
 * duplicating it. It cannot go through Vite's own bundle (that emits ESM with
 * hashed chunk names; the manifest needs one classic script at a fixed path),
 * and it cannot sit in public/ (no imports there), so esbuild handles it as
 * part of every build — including a plain `vite build`, which empties dist/.
 */
function serviceWorkerPlugin(): Plugin {
	return {
		name: "bundle-service-worker",
		apply: "build",
		async closeBundle() {
			await esbuild.build({
				entryPoints: [path.resolve(__dirname, "src/background.ts")],
				outfile: path.resolve(__dirname, "dist/background.js"),
				bundle: true,
				format: "iife",
				target: "chrome110",
				minify: false,
			});
			this.info("service worker bundled to dist/background.js");
		},
	};
}

export default defineConfig({
	plugins: [react(), tailwindcss(), serviceWorkerPlugin()],
	resolve: {
		alias: {
			"@": path.resolve(__dirname, "."),
		},
	},
});
