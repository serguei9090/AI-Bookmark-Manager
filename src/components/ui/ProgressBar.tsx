import { useEffect, useRef, useState } from "react";
import { LiveRegion } from "./LiveRegion";

type ProgressBarNameProps =
	| Readonly<{
			/** Accessible name exposed via `aria-label` (WCAG ARIA14). */
			ariaLabel: string;
			/** Optional ID of an element labelling the progress bar (WCAG ARIA16). */
			ariaLabelledBy?: string;
	  }>
	| Readonly<{
			/** Optional accessible name exposed via `aria-label` (WCAG ARIA14). */
			ariaLabel?: string;
			/** ID of an element labelling the progress bar (WCAG ARIA16). */
			ariaLabelledBy: string;
	  }>;

export type ProgressAnnouncementInfo = Readonly<{
	value: number;
	min: number;
	max: number;
	percent: number;
}>;

export type ProgressBarProps = ProgressBarNameProps &
	Readonly<{
		/** Current progress value. Clamped between `min` and `max`. */
		value: number;
		/** Maximum progress value (`aria-valuemax`). */
		max: number;
		/** Minimum progress value (`aria-valuemin`). Defaults to `0`. */
		min?: number;
		/** Optional human-readable progress text (`aria-valuetext`). */
		valueText?: string;
		/**
		 * Minimum percentage step between polite screen-reader announcements
		 * to prevent flooding the speech queue. Defaults to `10` (every 10% + completion).
		 */
		announcementStepPercent?: number;
		/** Optional custom formatter for polite live-region progress announcements. */
		formatAnnouncement?: (info: ProgressAnnouncementInfo) => string;
		/** Wrapper container classes. */
		className?: string;
		/** Track element classes (`role="progressbar"`). */
		trackClassName?: string;
		/** Inner fill bar classes. */
		fillClassName?: string;
	}>;

export type NormalizedProgress = Readonly<{
	min: number;
	max: number;
	value: number;
	percent: number;
	widthPercent: number;
}>;

export function normalizeProgress(
	value: number,
	max: number,
	min = 0,
): NormalizedProgress {
	const safeMin = Number.isFinite(min) ? min : 0;
	const safeMax = Number.isFinite(max) ? Math.max(safeMin, max) : safeMin;
	const rawValue = Number.isFinite(value) ? value : safeMin;
	const safeValue = Math.min(safeMax, Math.max(safeMin, rawValue));
	const span = safeMax - safeMin;
	const widthPercent = span > 0 ? ((safeValue - safeMin) / span) * 100 : 0;
	const percent = Math.round(widthPercent);
	return {
		min: safeMin,
		max: safeMax,
		value: safeValue,
		percent,
		widthPercent,
	};
}

export type ProgressMilestoneUpdate = Readonly<{
	shouldAnnounce: boolean;
	nextLastMilestone: number;
}>;

/**
 * Pure throttling helper for progress live-region announcements.
 * Announces on initial start (0%), every `stepPercent` bucket (e.g. 10%, 20%, ...),
 * and on completion (100%). Resets automatically when a new progress run restarts.
 */
export function evaluateProgressMilestone(
	percent: number,
	lastAnnouncedMilestone: number,
	stepPercent = 10,
): ProgressMilestoneUpdate {
	const safeStep = Math.max(1, Math.floor(stepPercent));
	const clampedPercent = Math.min(100, Math.max(0, Math.round(percent)));

	// New run restarted at a lower percentage than previously announced
	if (clampedPercent < lastAnnouncedMilestone) {
		const restartBucket = Math.floor(clampedPercent / safeStep) * safeStep;
		return {
			shouldAnnounce: true,
			nextLastMilestone: clampedPercent === 100 ? 100 : restartBucket,
		};
	}

	if (clampedPercent === 100) {
		if (lastAnnouncedMilestone < 100) {
			return { shouldAnnounce: true, nextLastMilestone: 100 };
		}
		return { shouldAnnounce: false, nextLastMilestone: 100 };
	}

	const bucket = Math.floor(clampedPercent / safeStep) * safeStep;
	if (lastAnnouncedMilestone < 0 || bucket > lastAnnouncedMilestone) {
		return { shouldAnnounce: true, nextLastMilestone: bucket };
	}

	return {
		shouldAnnounce: false,
		nextLastMilestone: lastAnnouncedMilestone,
	};
}

function defaultFormatAnnouncement(
	label: string | undefined,
	info: ProgressAnnouncementInfo,
): string {
	const prefix = label ? `${label}: ` : "Progress: ";
	if (info.max > info.min) {
		return `${prefix}${info.percent}% (${info.value} of ${info.max})`;
	}
	return `${prefix}${info.percent}%`;
}

/**
 * Accessible progress bar primitive complying with WCAG 2.2 SC 4.1.2 (G108, ARIA14/ARIA16)
 * and SC 4.1.3 (ARIA22) via a paired throttled polite live region.
 */
export function ProgressBar({
	value,
	max,
	min = 0,
	ariaLabel,
	ariaLabelledBy,
	valueText,
	announcementStepPercent = 10,
	formatAnnouncement,
	className,
	trackClassName = "w-full bg-gray-100 dark:bg-gray-800 h-2 rounded-full overflow-hidden",
	fillClassName = "bg-blue-600 h-full transition-all duration-300",
}: ProgressBarProps) {
	const normalized = normalizeProgress(value, max, min);
	const lastMilestoneRef = useRef<number>(-1);
	const [announcement, setAnnouncement] = useState<string>("");

	useEffect(() => {
		const decision = evaluateProgressMilestone(
			normalized.percent,
			lastMilestoneRef.current,
			announcementStepPercent,
		);
		if (!decision.shouldAnnounce) {
			return;
		}
		lastMilestoneRef.current = decision.nextLastMilestone;
		const info: ProgressAnnouncementInfo = {
			value: normalized.value,
			min: normalized.min,
			max: normalized.max,
			percent: normalized.percent,
		};
		const message = formatAnnouncement
			? formatAnnouncement(info)
			: defaultFormatAnnouncement(ariaLabel, info);
		setAnnouncement(message);
	}, [
		normalized.value,
		normalized.min,
		normalized.max,
		normalized.percent,
		announcementStepPercent,
		ariaLabel,
		formatAnnouncement,
	]);

	return (
		<div className={className}>
			<div
				role="progressbar"
				aria-label={ariaLabel}
				aria-labelledby={ariaLabelledBy}
				aria-valuemin={normalized.min}
				aria-valuemax={normalized.max}
				aria-valuenow={normalized.value}
				aria-valuetext={valueText}
				className={trackClassName}
			>
				<div
					className={fillClassName}
					style={{ width: `${normalized.widthPercent}%` }}
				/>
			</div>
			<LiveRegion politeness="polite" role="status" srOnly>
				{announcement}
			</LiveRegion>
		</div>
	);
}
