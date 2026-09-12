const { execSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const rootDir = path.resolve(__dirname, "..");
const distDir = path.resolve(rootDir, "dist");

console.log("🚀 Starting Chrome Extension compilation...");

try {
	// 1. Run standard Vite build
	console.log("📦 Bundling React assets with Vite...");
	execSync("bun run build", { cwd: rootDir, stdio: "inherit" });
	console.log("✓ Vite build completed successfully.");

	// The service worker is bundled by the vite build above (see the
	// bundle-service-worker plugin in vite.config.ts), so dist/background.js
	// already exists at this point.
	if (!fs.existsSync(path.join(distDir, "background.js"))) {
		throw new Error(
			"dist/background.js missing — the service worker plugin did not run.",
		);
	}

	// Vite statically discovers a `new URL(...)` reference to the onnxruntime
	// WASM binary inside transformers.js's own bundled code and copies it to
	// dist/assets, even though embeddingService.ts always overrides
	// env.backends.onnx.wasm.wasmPaths to the copy already shipped at
	// public/ort/ (Vite can't see that runtime branch at build time). Left
	// alone, this duplicates a ~23MB file that's never actually fetched.
	const assetsDir = path.join(distDir, "assets");
	if (fs.existsSync(assetsDir)) {
		const staleOrtAssets = fs
			.readdirSync(assetsDir)
			.filter((f) => f.startsWith("ort-wasm") && f.endsWith(".wasm"));
		for (const f of staleOrtAssets) {
			fs.unlinkSync(path.join(assetsDir, f));
			console.log(`🧹 Removed unused duplicate WASM asset: assets/${f}`);
		}
	}

	// 2. Generate Manifest V3 manifest.json
	console.log("📝 Creating manifest.json...");
	const manifest = {
		manifest_version: 3,
		name: "AI Bookmark Manager",
		version: "0.6.0",
		description:
			"An AI-powered bookmark manager with categorization, summary generation, dark mode, and duplicate detection.",
		action: {
			default_popup: "index.html?popup=true",
		},
		icons: {
			16: "icons/icon-16.png",
			48: "icons/icon-48.png",
			128: "icons/icon-128.png",
		},
		background: {
			service_worker: "background.js",
		},
		permissions: ["storage", "bookmarks", "notifications", "contextMenus"],
		host_permissions: [
			"https://generativelanguage.googleapis.com/*",
			"https://api.openai.com/*",
			"http://*/*",
			"https://*/*",
		],
	};

	fs.writeFileSync(
		path.join(distDir, "manifest.json"),
		JSON.stringify(manifest, null, 2),
		"utf-8",
	);
	console.log("✓ manifest.json created in dist/ folder.");

	// 3. Inform user about side-loading
	console.log("\n🎉 Extension successfully compiled!");
	console.log(
		"================================================================",
	);
	console.log("How to load this extension in Google Chrome:");
	console.log("1. Open Chrome and navigate to: chrome://extensions");
	console.log('2. Enable "Developer mode" toggle in the top-right corner.');
	console.log('3. Click "Load unpacked" button in the top-left corner.');
	console.log(`4. Select the build directory: \x1b[36m${distDir}\x1b[0m`);
	console.log(
		"================================================================",
	);
} catch (error) {
	console.error("❌ Compilation failed:", error.message);
	process.exit(1);
}
