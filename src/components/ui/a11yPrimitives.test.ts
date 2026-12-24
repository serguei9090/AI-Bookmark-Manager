import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveLiveRegionRole } from "./LiveRegion";
import { evaluateProgressMilestone, normalizeProgress } from "./ProgressBar";
import { resolveStatusBannerAria } from "./StatusBanner";

describe("resolveLiveRegionRole", () => {
	it("maps polite to status and assertive to alert by default", () => {
		assert.equal(resolveLiveRegionRole("polite"), "status");
		assert.equal(resolveLiveRegionRole("assertive"), "alert");
	});

	it("respects explicit role override", () => {
		assert.equal(resolveLiveRegionRole("polite", "alert"), "alert");
		assert.equal(resolveLiveRegionRole("assertive", "status"), "status");
	});
});

describe("resolveStatusBannerAria", () => {
	it("maps info and success tones to polite status (ARIA22)", () => {
		assert.deepEqual(resolveStatusBannerAria("info"), {
			politeness: "polite",
			role: "status",
		});
		assert.deepEqual(resolveStatusBannerAria("success"), {
			politeness: "polite",
			role: "status",
		});
	});

	it("maps warning and error tones to assertive alert (ARIA19)", () => {
		assert.deepEqual(resolveStatusBannerAria("warning"), {
			politeness: "assertive",
			role: "alert",
		});
		assert.deepEqual(resolveStatusBannerAria("error"), {
			politeness: "assertive",
			role: "alert",
		});
	});

	it("allows explicit politeness and role overrides", () => {
		assert.deepEqual(resolveStatusBannerAria("warning", "polite", "status"), {
			politeness: "polite",
			role: "status",
		});
	});
});

describe("normalizeProgress", () => {
	it("computes clamped value, percent, and widthPercent", () => {
		assert.deepEqual(normalizeProgress(3, 6), {
			min: 0,
			max: 6,
			value: 3,
			percent: 50,
			widthPercent: 50,
		});
	});

	it("handles zero max safely without NaN", () => {
		assert.deepEqual(normalizeProgress(0, 0), {
			min: 0,
			max: 0,
			value: 0,
			percent: 0,
			widthPercent: 0,
		});
	});

	it("clamps out-of-range values to [min, max]", () => {
		assert.deepEqual(normalizeProgress(-5, 10, 0), {
			min: 0,
			max: 10,
			value: 0,
			percent: 0,
			widthPercent: 0,
		});
		assert.deepEqual(normalizeProgress(25, 10, 0), {
			min: 0,
			max: 10,
			value: 10,
			percent: 100,
			widthPercent: 100,
		});
	});
});

describe("evaluateProgressMilestone", () => {
	it("announces initial start, 10% milestones, and 100% completion while throttling intermediate values", () => {
		const start = evaluateProgressMilestone(0, -1, 10);
		assert.deepEqual(start, { shouldAnnounce: true, nextLastMilestone: 0 });

		const mid1 = evaluateProgressMilestone(4, start.nextLastMilestone, 10);
		assert.deepEqual(mid1, { shouldAnnounce: false, nextLastMilestone: 0 });

		const mid2 = evaluateProgressMilestone(9, mid1.nextLastMilestone, 10);
		assert.deepEqual(mid2, { shouldAnnounce: false, nextLastMilestone: 0 });

		const step10 = evaluateProgressMilestone(12, mid2.nextLastMilestone, 10);
		assert.deepEqual(step10, { shouldAnnounce: true, nextLastMilestone: 10 });

		const step15 = evaluateProgressMilestone(15, step10.nextLastMilestone, 10);
		assert.deepEqual(step15, { shouldAnnounce: false, nextLastMilestone: 10 });

		const done = evaluateProgressMilestone(100, step15.nextLastMilestone, 10);
		assert.deepEqual(done, { shouldAnnounce: true, nextLastMilestone: 100 });

		const repeatDone = evaluateProgressMilestone(
			100,
			done.nextLastMilestone,
			10,
		);
		assert.deepEqual(repeatDone, {
			shouldAnnounce: false,
			nextLastMilestone: 100,
		});
	});

	it("resets throttling when a new progress run restarts at a lower percentage", () => {
		const restarted = evaluateProgressMilestone(0, 100, 10);
		assert.deepEqual(restarted, {
			shouldAnnounce: true,
			nextLastMilestone: 0,
		});
	});
});
