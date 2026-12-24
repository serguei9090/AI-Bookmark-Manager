import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getNextTabIndex, type TabListItem } from "./TabList";

const TABS: readonly TabListItem[] = [
	{ id: "first", label: "First" },
	{ id: "second", label: "Second" },
	{ id: "third", label: "Third" },
];

describe("getNextTabIndex", () => {
	it("moves forward with ArrowRight and wraps to start", () => {
		assert.equal(getNextTabIndex(TABS, 0, "ArrowRight"), 1);
		assert.equal(getNextTabIndex(TABS, 1, "ArrowRight"), 2);
		assert.equal(getNextTabIndex(TABS, 2, "ArrowRight"), 0);
	});

	it("moves backward with ArrowLeft and wraps to end", () => {
		assert.equal(getNextTabIndex(TABS, 2, "ArrowLeft"), 1);
		assert.equal(getNextTabIndex(TABS, 1, "ArrowLeft"), 0);
		assert.equal(getNextTabIndex(TABS, 0, "ArrowLeft"), 2);
	});

	it("jumps to first and last tabs with Home and End", () => {
		assert.equal(getNextTabIndex(TABS, 2, "Home"), 0);
		assert.equal(getNextTabIndex(TABS, 0, "End"), 2);
	});

	it("skips disabled tabs", () => {
		const withDisabled: readonly TabListItem[] = [
			{ id: "a", label: "A" },
			{ id: "b", label: "B", disabled: true },
			{ id: "c", label: "C" },
		];
		assert.equal(getNextTabIndex(withDisabled, 0, "ArrowRight"), 2);
		assert.equal(getNextTabIndex(withDisabled, 2, "ArrowLeft"), 0);
	});

	it("returns -1 for unhandled keys or when all tabs are disabled", () => {
		assert.equal(getNextTabIndex(TABS, 0, "Enter"), -1);
		assert.equal(getNextTabIndex(TABS, 0, "Tab"), -1);
		assert.equal(
			getNextTabIndex([{ id: "a", label: "A", disabled: true }], 0, "Home"),
			-1,
		);
	});
});
