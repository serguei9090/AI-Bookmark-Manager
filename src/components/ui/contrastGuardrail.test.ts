import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "../../..");
const SRC_DIR = path.join(REPO_ROOT, "src");
const COMPONENTS_DIR = path.join(SRC_DIR, "components");

const LOW_CONTRAST_BORDER_REGEX =
	/\b(?:dark:)?border-(?:gray-(?:50|100|200|300|700|800)|slate-(?:100|200|300|700|800)|transparent)\b/gu;

const LOW_CONTRAST_TRACK_REGEX =
	/\b(?:dark:)?bg-(?:gray-(?:50|100|200|300|700|800)|slate-(?:100|200|300|700|800)|transparent)\b/gu;

const FORM_CONTROL_TAG_REGEX =
	/<(input|select|textarea|TextInput|Select|TextArea|RangeSlider)\b/gu;

type ContrastViolation = Readonly<{
	file: string;
	line: number;
	tag: string;
	match: string;
	reason: string;
}>;

function getLineNumber(source: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index; i++) {
		if (source.charCodeAt(i) === 10) {
			line++;
		}
	}
	return line;
}

function extractOpeningTag(source: string, startIndex: number): string {
	let braceDepth = 0;
	let quote: '"' | "'" | "`" | null = null;
	for (let i = startIndex; i < source.length; i++) {
		const ch = source[i];
		const prev = i > 0 ? source[i - 1] : "";
		if (quote) {
			if (ch === quote && prev !== "\\") {
				quote = null;
			}
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === "{") {
			braceDepth++;
			continue;
		}
		if (ch === "}") {
			braceDepth = Math.max(0, braceDepth - 1);
			continue;
		}
		if (ch === ">" && braceDepth === 0) {
			return source.slice(startIndex, i + 1);
		}
	}
	return source.slice(startIndex);
}

function isUnmodifiedNativeCheckboxOrRadio(
	tagName: string,
	openingTag: string,
): boolean {
	if (tagName !== "input") {
		return false;
	}
	const isCheckboxOrRadio = /\btype=["'](?:checkbox|radio)["']/u.test(
		openingTag,
	);
	const hasAppearanceNone = /\bappearance-none\b/u.test(openingTag);
	return isCheckboxOrRadio && !hasAppearanceNone;
}

function isAppearanceNoneRangeSlider(
	tagName: string,
	openingTag: string,
): boolean {
	if (tagName === "RangeSlider") {
		return true;
	}
	if (tagName !== "input") {
		return false;
	}
	return (
		/\btype=["']range["']/u.test(openingTag) &&
		/\bappearance-none\b/u.test(openingTag)
	);
}

function findFormContrastViolations(
	relativePath: string,
	source: string,
): ContrastViolation[] {
	const normalizedPath = relativePath.replaceAll("\\", "/");
	const violations: ContrastViolation[] = [];

	for (const match of source.matchAll(FORM_CONTROL_TAG_REGEX)) {
		const startIndex = match.index ?? 0;
		const tagName = match[1];
		const openingTag = extractOpeningTag(source, startIndex);
		const line = getLineNumber(source, startIndex);

		if (isUnmodifiedNativeCheckboxOrRadio(tagName, openingTag)) {
			continue;
		}

		if (isAppearanceNoneRangeSlider(tagName, openingTag)) {
			for (const trackMatch of openingTag.matchAll(LOW_CONTRAST_TRACK_REGEX)) {
				violations.push({
					file: normalizedPath,
					line,
					tag: tagName,
					match: trackMatch[0],
					reason:
						"appearance-none range slider uses a low-contrast gray or transparent track utility; use RangeSlider / bg-slider-track instead.",
				});
			}
			continue;
		}

		for (const borderMatch of openingTag.matchAll(LOW_CONTRAST_BORDER_REGEX)) {
			violations.push({
				file: normalizedPath,
				line,
				tag: tagName,
				match: borderMatch[0],
				reason:
					"Author-styled form control uses a low-contrast gray or transparent border utility; use shared primitives with border-border-control.",
			});
		}
	}

	return violations;
}

function parseHexToRgb(hex: string): [number, number, number] {
	const clean = hex.trim().replace(/^#/u, "");
	assert.equal(clean.length, 6, `Expected 6-digit hex color, got: ${hex}`);
	return [
		Number.parseInt(clean.slice(0, 2), 16),
		Number.parseInt(clean.slice(2, 4), 16),
		Number.parseInt(clean.slice(4, 6), 16),
	];
}

function relativeLuminance(hex: string): number {
	const [r, g, b] = parseHexToRgb(hex).map((channel) => {
		const srgb = channel / 255;
		return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
	const lumA = relativeLuminance(hexA);
	const lumB = relativeLuminance(hexB);
	const lighter = Math.max(lumA, lumB);
	const darker = Math.min(lumA, lumB);
	return (lighter + 0.05) / (darker + 0.05);
}

function extractCssToken(block: string, tokenName: string): string {
	const match = block.match(new RegExp(`${tokenName}:\\s*(#[0-9a-fA-F]{6});`));
	assert.ok(
		match,
		`Expected token ${tokenName} to be defined with a hex value`,
	);
	return match[1];
}

describe("non-text form contrast static guardrail (WCAG 2.2 SC 1.4.11)", () => {
	it("passes across all src/components/*.tsx view files with zero low-contrast control borders or slider tracks", () => {
		const viewFiles = readdirSync(COMPONENTS_DIR, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".tsx"))
			.map((entry) => path.join(COMPONENTS_DIR, entry.name))
			.sort();

		assert.ok(
			viewFiles.length > 0,
			"Expected view .tsx files in src/components",
		);

		const allViolations: ContrastViolation[] = [];
		for (const filePath of viewFiles) {
			const relativePath = path.relative(REPO_ROOT, filePath);
			const source = readFileSync(filePath, "utf8");
			allViolations.push(...findFormContrastViolations(relativePath, source));
		}

		assert.deepEqual(
			allViolations,
			[],
			`Found non-text contrast violations:\n${allViolations
				.map(
					(v) =>
						`${v.file}:${v.line} <${v.tag}> matched "${v.match}" — ${v.reason}`,
				)
				.join("\n")}`,
		);
	});

	it("verifies semantic form, slider, and toggle tokens in src/index.css meet >= 3.0:1 WCAG 2.2 contrast", () => {
		const css = readFileSync(path.join(SRC_DIR, "index.css"), "utf8");
		const themeMatch = css.match(/@theme\s*\{([\s\S]*?)\n\}/u);
		const darkMatch = css.match(/\.dark\s*\{([\s\S]*?)\n\}/u);

		assert.ok(themeMatch, "Expected @theme block in src/index.css");
		assert.ok(darkMatch, "Expected .dark block in src/index.css");

		const lightBlock = themeMatch[1];
		const darkBlock = darkMatch[1];

		const lightTokens = {
			borderControl: extractCssToken(lightBlock, "--color-border-control"),
			toggleOff: extractCssToken(lightBlock, "--color-toggle-track-off"),
			toggleOn: extractCssToken(lightBlock, "--color-toggle-track-on"),
			sliderTrack: extractCssToken(lightBlock, "--color-slider-track"),
		};

		const darkTokens = {
			borderControl: extractCssToken(darkBlock, "--color-border-control"),
			toggleOff: extractCssToken(darkBlock, "--color-toggle-track-off"),
			toggleOn: extractCssToken(darkBlock, "--color-toggle-track-on"),
			sliderTrack: extractCssToken(darkBlock, "--color-slider-track"),
		};

		const lightSurfaces = ["#ffffff", "#f9fafb", "#f1f5f9"];
		const darkSurfaces = ["#1e2939", "#101828", "#1e293b"];
		const whiteKnob = "#ffffff";

		for (const surface of lightSurfaces) {
			assert.ok(
				contrastRatio(lightTokens.borderControl, surface) >= 3.0,
				`Light --color-border-control (${lightTokens.borderControl}) failed 3:1 vs ${surface}`,
			);
			assert.ok(
				contrastRatio(lightTokens.sliderTrack, surface) >= 4.19,
				`Light --color-slider-track (${lightTokens.sliderTrack}) failed 4.19:1 vs ${surface}`,
			);
			assert.ok(
				contrastRatio(lightTokens.toggleOff, surface) >= 3.5,
				`Light --color-toggle-track-off (${lightTokens.toggleOff}) failed 3.5:1 vs ${surface}`,
			);
			assert.ok(
				contrastRatio(lightTokens.toggleOn, surface) >= 3.5,
				`Light --color-toggle-track-on (${lightTokens.toggleOn}) failed 3.5:1 vs ${surface}`,
			);
		}
		assert.ok(
			contrastRatio(lightTokens.toggleOff, whiteKnob) >= 3.5,
			"Light unchecked toggle track must contrast >= 3.5:1 with white knob",
		);
		assert.ok(
			contrastRatio(lightTokens.toggleOn, whiteKnob) >= 3.5,
			"Light checked toggle track must contrast >= 3.5:1 with white knob",
		);

		for (const surface of darkSurfaces) {
			assert.ok(
				contrastRatio(darkTokens.borderControl, surface) >= 3.0,
				`Dark --color-border-control (${darkTokens.borderControl}) failed 3:1 vs ${surface}`,
			);
			assert.ok(
				contrastRatio(darkTokens.sliderTrack, surface) >= 4.19,
				`Dark --color-slider-track (${darkTokens.sliderTrack}) failed 4.19:1 vs ${surface}`,
			);
			assert.ok(
				contrastRatio(darkTokens.toggleOff, surface) >= 3.5,
				`Dark --color-toggle-track-off (${darkTokens.toggleOff}) failed 3.5:1 vs ${surface}`,
			);
			assert.ok(
				contrastRatio(darkTokens.toggleOn, surface) >= 3.5,
				`Dark --color-toggle-track-on (${darkTokens.toggleOn}) failed 3.5:1 vs ${surface}`,
			);
		}
		assert.ok(
			Math.round(contrastRatio(darkTokens.toggleOff, whiteKnob) * 100) / 100 >=
				3.5,
			"Dark unchecked toggle track must contrast >= 3.50:1 with white knob",
		);
		assert.ok(
			contrastRatio(darkTokens.toggleOn, whiteKnob) >= 3.5,
			"Dark checked toggle track must contrast >= 3.50:1 with white knob",
		);
	});

	it("verifies shared UI primitives apply semantic contrast tokens without raw low-contrast classes", () => {
		const uiDir = path.join(COMPONENTS_DIR, "ui");

		for (const primitive of ["Select.tsx", "TextInput.tsx", "TextArea.tsx"]) {
			const source = readFileSync(path.join(uiDir, primitive), "utf8");
			assert.match(
				source,
				/\bborder-border-control\b/u,
				`${primitive} must apply border-border-control`,
			);
			assert.equal(
				source.match(LOW_CONTRAST_BORDER_REGEX),
				null,
				`${primitive} must not hardcode low-contrast gray or transparent border classes`,
			);
		}

		const rangeSliderSource = readFileSync(
			path.join(uiDir, "RangeSlider.tsx"),
			"utf8",
		);
		assert.match(rangeSliderSource, /\bbg-slider-track\b/u);
		assert.equal(rangeSliderSource.match(LOW_CONTRAST_TRACK_REGEX), null);

		const toggleSwitchSource = readFileSync(
			path.join(uiDir, "ToggleSwitch.tsx"),
			"utf8",
		);
		assert.match(toggleSwitchSource, /\bbg-toggle-track-on\b/u);
		assert.match(toggleSwitchSource, /\bbg-toggle-track-off\b/u);
		assert.doesNotMatch(
			toggleSwitchSource,
			/\b(?:bg-gray-300|bg-gray-200|bg-blue-600)\b/u,
		);
	});

	it("fails when a fixture introduces border-gray-300 or dark:border-gray-700 on an input", () => {
		const fixture = `
export function BadInput() {
	return (
		<input
			type="text"
			className="w-full bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-700 rounded-xl"
		/>
	);
}
`;
		const violations = findFormContrastViolations(
			"src/components/BadInput.tsx",
			fixture,
		);
		assert.equal(violations.length, 2);
	});

	it("fails when a fixture introduces border-transparent on a textarea", () => {
		const fixture = `
export function BadTextArea() {
	return (
		<TextArea
			rows={2}
			className="w-full border border-transparent rounded-md"
		/>
	);
}
`;
		const violations = findFormContrastViolations(
			"src/components/BadTextArea.tsx",
			fixture,
		);
		assert.equal(violations.length, 1);
		assert.equal(violations[0].match, "border-transparent");
	});

	it("fails when a fixture introduces low-contrast track classes on an appearance-none range slider", () => {
		const fixture = `
export function BadSlider() {
	return (
		<input
			type="range"
			className="w-full h-2 bg-gray-200 dark:bg-gray-700 rounded-lg appearance-none cursor-pointer"
		/>
	);
}
`;
		const violations = findFormContrastViolations(
			"src/components/BadSlider.tsx",
			fixture,
		);
		assert.equal(violations.length, 2);
	});

	it("allows unmodified native checkboxes under the WCAG 2.2 SC 1.4.11 user-agent exception", () => {
		const fixture = `
export function NativeCheckbox() {
	return (
		<input
			type="checkbox"
			className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
		/>
	);
}
`;
		const violations = findFormContrastViolations(
			"src/components/NativeCheckbox.tsx",
			fixture,
		);
		assert.deepEqual(violations, []);
	});
});
