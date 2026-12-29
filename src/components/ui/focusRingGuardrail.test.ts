import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "../../..");
const SRC_DIR = path.join(REPO_ROOT, "src");

const OUTLINE_NONE_REGEX = /\b(?:(?:focus|focus-visible):)?outline-none\b/gu;
const COMPLIANT_FOCUS_INDICATOR_PATTERNS: readonly RegExp[] = [
	/\bfocus-ring-inset\b/u,
	/\b(?:focus|focus-visible):ring-(?:[1-9]\d*|focus-ring)\b/u,
	/\b(?:focus|focus-visible):border-(?!transparent\b)[^\s"'`]+/u,
	/\b(?:focus|focus-visible):outline-(?!none\b)[^\s"'`]+/u,
];

const SHARED_PRIMITIVES_DISALLOWING_OUTLINE_NONE = new Set([
	"src/components/ui/ActionMenu.tsx",
	"src/components/ui/ChipAction.tsx",
	"src/components/ui/IconButton.tsx",
	"src/components/ui/RangeSlider.tsx",
	"src/components/ui/Select.tsx",
	"src/components/ui/TextArea.tsx",
	"src/components/ui/TextInput.tsx",
	"src/components/ui/ToggleSwitch.tsx",
]);

type FocusRingViolation = Readonly<{
	file: string;
	line: number;
	snippet: string;
	reason: string;
}>;

function collectTsxFiles(directory: string): string[] {
	const results: string[] = [];
	const entries = readdirSync(directory, { withFileTypes: true });
	for (const entry of entries) {
		const fullPath = path.join(directory, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectTsxFiles(fullPath));
		} else if (entry.isFile() && entry.name.endsWith(".tsx")) {
			results.push(fullPath);
		}
	}
	return results.sort();
}

function getLineNumber(source: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index; i++) {
		if (source.charCodeAt(i) === 10) {
			line++;
		}
	}
	return line;
}

function getLineSnippet(source: string, index: number): string {
	const lineStart = source.lastIndexOf("\n", index - 1) + 1;
	const nextNewline = source.indexOf("\n", index);
	const lineEnd = nextNewline === -1 ? source.length : nextNewline;
	return source.slice(lineStart, lineEnd).trim();
}

function extractEnclosingContext(source: string, matchIndex: number): string {
	const searchStart = Math.max(0, matchIndex - 400);
	const searchEnd = Math.min(source.length, matchIndex + 400);
	const before = source.slice(searchStart, matchIndex);
	const after = source.slice(matchIndex, searchEnd);

	const classAttrStart = before.lastIndexOf("className=");
	if (classAttrStart !== -1) {
		const tagEnd = after.indexOf(">");
		const endOffset = tagEnd === -1 ? after.length : tagEnd + 1;
		return `${before.slice(classAttrStart)}${after.slice(0, endOffset)}`;
	}

	return getLineSnippet(source, matchIndex);
}

function isAllowlistedNonInteractiveContainer(
	relativePath: string,
	source: string,
	matchIndex: number,
): boolean {
	if (relativePath !== "src/components/ui/ModalDialog.tsx") {
		return false;
	}
	const searchStart = Math.max(0, matchIndex - 500);
	const tagStart = source.lastIndexOf("<dialog", matchIndex);
	if (tagStart === -1 || tagStart < searchStart) {
		return false;
	}
	const tagSlice = source.slice(tagStart, matchIndex);
	return /\btabIndex=\{-1\}/u.test(tagSlice);
}

function hasCompliantFocusIndicator(context: string): boolean {
	return COMPLIANT_FOCUS_INDICATOR_PATTERNS.some((pattern) =>
		pattern.test(context),
	);
}

function findOutlineNoneViolations(
	relativePath: string,
	source: string,
): FocusRingViolation[] {
	const normalizedPath = relativePath.replaceAll("\\", "/");
	const violations: FocusRingViolation[] = [];

	for (const match of source.matchAll(OUTLINE_NONE_REGEX)) {
		const matchIndex = match.index ?? 0;
		const line = getLineNumber(source, matchIndex);
		const snippet = getLineSnippet(source, matchIndex);

		if (SHARED_PRIMITIVES_DISALLOWING_OUTLINE_NONE.has(normalizedPath)) {
			violations.push({
				file: normalizedPath,
				line,
				snippet,
				reason:
					"Shared interactive UI primitives must not apply outline-none; preserve native outlines for forced-colors: active.",
			});
			continue;
		}

		if (
			isAllowlistedNonInteractiveContainer(normalizedPath, source, matchIndex)
		) {
			continue;
		}

		const context = extractEnclosingContext(source, matchIndex);
		if (!hasCompliantFocusIndicator(context)) {
			violations.push({
				file: normalizedPath,
				line,
				snippet,
				reason:
					"Interactive element applies outline-none without a compliant focus indicator.",
			});
		}
	}

	return violations;
}

describe("focus-ring static guardrail", () => {
	it("passes across all src/**/*.tsx files with zero bare outline-none violations", () => {
		const tsxFiles = collectTsxFiles(SRC_DIR);
		assert.ok(tsxFiles.length > 0, "Expected at least one .tsx file in src/");

		const allViolations: FocusRingViolation[] = [];
		for (const filePath of tsxFiles) {
			const relativePath = path.relative(REPO_ROOT, filePath);
			const source = readFileSync(filePath, "utf8");
			allViolations.push(...findOutlineNoneViolations(relativePath, source));
		}

		assert.deepEqual(
			allViolations,
			[],
			`Found focus-ring violations:\n${allViolations
				.map((v) => `${v.file}:${v.line} — ${v.reason}\n  ${v.snippet}`)
				.join("\n")}`,
		);
	});

	it("defines .focus-ring-inset with --color-focus-ring and forced-colors Highlight in src/index.css", () => {
		const cssPath = path.join(SRC_DIR, "index.css");
		const css = readFileSync(cssPath, "utf8");

		assert.match(
			css,
			/\.focus-ring-inset:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--color-focus-ring\);[^}]*outline-offset:\s*-2px;/su,
		);
		assert.match(
			css,
			/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*\.focus-ring-inset:focus-visible\s*\{[^}]*outline:\s*2px solid Highlight;[^}]*outline-offset:\s*-2px;/u,
		);
	});

	it("fails when a fixture adds bare outline-none to a button", () => {
		const fixture = `
export function BadButton() {
	return (
		<button type="button" className="px-3 py-1 outline-none cursor-pointer">
			Open
		</button>
	);
}
`;
		const violations = findOutlineNoneViolations(
			"src/components/BadButton.tsx",
			fixture,
		);
		assert.equal(violations.length, 1);
		assert.equal(violations[0].file, "src/components/BadButton.tsx");
	});

	it("fails when a fixture adds bare outline-none to a select", () => {
		const fixture = `
export function BadSelect() {
	return (
		<select className="bg-white border rounded-lg px-2 py-1 outline-none">
			<option value="25">25 per page</option>
		</select>
	);
}
`;
		const violations = findOutlineNoneViolations(
			"src/components/BadSelect.tsx",
			fixture,
		);
		assert.equal(violations.length, 1);
		assert.equal(violations[0].file, "src/components/BadSelect.tsx");
	});

	it("fails when a fixture pairs outline-none only with focus-visible background tint", () => {
		const fixture = `
export function LowContrastMenuItem() {
	return (
		<button
			type="button"
			role="menuitem"
			className="w-full px-3 py-1.5 outline-none focus-visible:bg-gray-100"
		>
			Edit
		</button>
	);
}
`;
		const violations = findOutlineNoneViolations(
			"src/components/LowContrastMenuItem.tsx",
			fixture,
		);
		assert.equal(violations.length, 1);
	});

	it("fails when a shared UI primitive uses outline-none even with focus-visible:ring-2", () => {
		const fixture = `
const BASE = "inline-flex focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500";
`;
		const violations = findOutlineNoneViolations(
			"src/components/ui/IconButton.tsx",
			fixture,
		);
		assert.equal(violations.length, 1);
	});

	it("allows non-interactive <dialog tabIndex={-1}> in ModalDialog.tsx", () => {
		const fixture = `
export function DialogFixture() {
	return (
		<dialog
			tabIndex={-1}
			className="m-auto bg-transparent p-0 focus:outline-none"
		/>
	);
}
`;
		const violations = findOutlineNoneViolations(
			"src/components/ui/ModalDialog.tsx",
			fixture,
		);
		assert.deepEqual(violations, []);
	});

	it("allows inputs that pair outline-none with a compliant focus:ring indicator", () => {
		const fixture = `
export function SearchInput() {
	return (
		<input
			type="text"
			className="w-full rounded-xl outline-none focus:ring-2 focus:ring-blue-500"
		/>
	);
}
`;
		const violations = findOutlineNoneViolations(
			"src/components/SearchInput.tsx",
			fixture,
		);
		assert.deepEqual(violations, []);
	});
});
