import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { preview } from "vite";

async function runDemoCapture() {
	const rawVideoDir = path.resolve("demo", ".raw_video");
	const assetsDir = path.resolve("docs", "assets");
	const ephemeralDir = path.resolve("demo", ".ephemeral");

	fs.mkdirSync(rawVideoDir, { recursive: true });
	fs.mkdirSync(assetsDir, { recursive: true });
	fs.mkdirSync(ephemeralDir, { recursive: true });

	// Clean old raw video files
	for (const f of fs.readdirSync(rawVideoDir)) {
		try {
			fs.unlinkSync(path.join(rawVideoDir, f));
		} catch {}
	}

	// Start instant preview server on localhost IPv4
	const server = await preview({
		preview: { host: "127.0.0.1", port: 5198 },
		logLevel: "error",
	});
	console.log("Preview server ready at http://127.0.0.1:5198");

	// Launch Chromium with video recording enabled
	const browser = await chromium.launch({ headless: true });
	const context = await browser.newContext({
		viewport: { width: 1280, height: 820 },
		deviceScaleFactor: 1.5,
		recordVideo: {
			dir: rawVideoDir,
			size: { width: 1280, height: 820 },
		},
		acceptDownloads: true,
	});

	const page = await context.newPage();
	await page.addInitScript(() => {
		try {
			const raw = localStorage.getItem("bm_settings");
			const parsed = raw ? JSON.parse(raw) : {};
			parsed.darkMode = false;
			localStorage.setItem("bm_settings", JSON.stringify(parsed));
			document.documentElement.classList.remove("dark");
		} catch {}
	});

	try {
		console.log("1. Navigating to Dashboard Bookmarks view...");
		await page.goto("http://127.0.0.1:5198/", { waitUntil: "networkidle" });
		await page.waitForTimeout(1000);
		await page.screenshot({
			path: path.join(assetsDir, "screenshot-01-dashboard.png"),
		});

		console.log("2. Testing Search & Filtering...");
		const searchInput = page.locator('input[placeholder*="Search"]').first();
		if (await searchInput.isVisible()) {
			await searchInput.fill("AI");
			await page.waitForTimeout(800);
			await page.screenshot({
				path: path.join(assetsDir, "screenshot-02-search.png"),
			});
			await searchInput.fill("");
			await page.waitForTimeout(500);
		}

		console.log("3. Navigating to Reorganize view...");
		await page.goto("http://127.0.0.1:5198/?tab=organize", {
			waitUntil: "networkidle",
		});
		await page.waitForTimeout(1000);
		await page.screenshot({
			path: path.join(assetsDir, "screenshot-03-organize.png"),
		});

		console.log("4. Navigating to AI Categories view...");
		await page.goto("http://127.0.0.1:5198/?tab=categories", {
			waitUntil: "networkidle",
		});
		await page.waitForTimeout(1000);
		await page.screenshot({
			path: path.join(assetsDir, "screenshot-04-categories.png"),
		});

		console.log("5. Navigating to Tools view...");
		await page.goto("http://127.0.0.1:5198/?tab=tools", {
			waitUntil: "networkidle",
		});
		await page.waitForTimeout(1000);
		await page.screenshot({
			path: path.join(assetsDir, "screenshot-05-tools.png"),
		});

		console.log("6. Navigating to Settings & MCP view...");
		await page.goto("http://127.0.0.1:5198/?tab=settings", {
			waitUntil: "networkidle",
		});
		await page.waitForTimeout(1000);
		await page.screenshot({
			path: path.join(assetsDir, "screenshot-06-settings-mcp.png"),
		});

		console.log("7. Capturing simulated Extension Popup View...");
		await page.goto("http://127.0.0.1:5198/?popup=true", {
			waitUntil: "networkidle",
		});
		await page.waitForTimeout(1000);
		await page.screenshot({
			path: path.join(assetsDir, "screenshot-07-popup.png"),
		});

		console.log("Recording successfully captured all views!");
	} catch (err) {
		console.error("Capture failed:", err);
	} finally {
		await page.close();
		await context.close();
		await browser.close();
		await server.close();
	}
}

runDemoCapture();
