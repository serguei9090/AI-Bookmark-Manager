import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function checkFfmpeg(): void {
	try {
		execSync("ffmpeg -version", { stdio: "ignore" });
	} catch {
		console.error("[ERROR] ffmpeg was not found on system PATH.");
		process.exit(1);
	}
}

async function convertRecording(): Promise<void> {
	checkFfmpeg();

	const rawVideoDir = path.resolve("demo", ".raw_video");
	const assetsDir = path.resolve("docs", "assets");
	const tempPalettePath = path.resolve("demo", ".temp_palette.png");

	fs.mkdirSync(assetsDir, { recursive: true });

	const rawFiles = fs
		.readdirSync(rawVideoDir)
		.filter((f) => f.endsWith(".webm") || f.endsWith(".mp4"));

	if (rawFiles.length === 0) {
		console.error(`No raw video found in ${rawVideoDir}`);
		process.exit(1);
	}

	const latestRaw = rawFiles
		.map((f) => ({
			path: path.join(rawVideoDir, f),
			time: fs.statSync(path.join(rawVideoDir, f)).mtimeMs,
		}))
		.sort((a, b) => b.time - a.time)[0].path;

	const outputMp4 = path.join(assetsDir, "demo.mp4");
	const outputGif = path.join(assetsDir, "demo.gif");
	const trimStart = "0.8";

	console.log("Encoding high-definition demo.mp4...");
	const mp4Cmd = `ffmpeg -ss ${trimStart} -i "${latestRaw}" -c:v libx264 -preset slow -crf 22 -pix_fmt yuv420p -movflags +faststart -an -y "${outputMp4}"`;
	execSync(mp4Cmd, { stdio: "inherit" });

	console.log("Pass 1: Generating 256-color palette for demo.gif...");
	const paletteCmd = `ffmpeg -ss ${trimStart} -i "${latestRaw}" -vf "fps=12,scale=800:-1:flags=lanczos,palettegen=stats_mode=diff" -y "${tempPalettePath}"`;
	execSync(paletteCmd, { stdio: "inherit" });

	console.log("Pass 2: Generating palette-optimized demo.gif...");
	const gifCmd = `ffmpeg -ss ${trimStart} -i "${latestRaw}" -i "${tempPalettePath}" -lavfi "fps=12,scale=800:-1:flags=lanczos [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle" -loop 0 -y "${outputGif}"`;
	execSync(gifCmd, { stdio: "inherit" });

	// Cleanup palette
	try {
		fs.unlinkSync(tempPalettePath);
	} catch {}

	console.log(
		"🎉 Conversion complete! Saved docs/assets/demo.mp4 and docs/assets/demo.gif",
	);
}

convertRecording();
