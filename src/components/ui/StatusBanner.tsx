import type { ReactNode } from "react";
import {
	LiveRegion,
	type LiveRegionPoliteness,
	type LiveRegionRole,
} from "./LiveRegion";

export type StatusBannerTone = "info" | "success" | "warning" | "error";

export type StatusBannerProps = Readonly<{
	/**
	 * Semantic tone controlling default ARIA announcement behavior:
	 * - `"info"` and `"success"` -> `role="status"`, `aria-live="polite"` (WCAG ARIA22)
	 * - `"warning"` and `"error"` -> `role="alert"`, `aria-live="assertive"` (WCAG ARIA19)
	 */
	tone: StatusBannerTone;
	children?: ReactNode;
	/** Optional decorative leading icon; automatically wrapped with `aria-hidden="true"`. */
	icon?: ReactNode;
	/** Optional trailing action controls rendered alongside the banner message. */
	actions?: ReactNode;
	/**
	 * Controls whether the banner is visually shown. When `false`, the underlying
	 * live region remains mounted as an empty `sr-only` node so screen readers
	 * reliably announce content when `visible` flips to `true`. Defaults to `true`.
	 */
	visible?: boolean;
	/** Optional explicit politeness override. */
	politeness?: LiveRegionPoliteness;
	/** Optional explicit ARIA role override. */
	role?: LiveRegionRole;
	/** Whether the entire banner is re-read on updates. Defaults to `true`. */
	atomic?: boolean;
	className?: string;
	id?: string;
}>;

const DEFAULT_TONE_CLASSES: Readonly<Record<StatusBannerTone, string>> = {
	info: "bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900/40 text-blue-800 dark:text-blue-300 rounded-xl p-3 text-xs flex items-center gap-2",
	success:
		"bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 rounded-lg px-3 py-2 text-xs flex items-start gap-2",
	warning:
		"bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/40 text-amber-800 dark:text-amber-300 rounded-xl p-3 text-xs flex items-start gap-2",
	error:
		"bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-800 text-red-800 dark:text-red-300 rounded-lg px-3 py-2 text-xs flex items-start gap-2",
};

export function resolveStatusBannerAria(
	tone: StatusBannerTone,
	politeness?: LiveRegionPoliteness,
	role?: LiveRegionRole,
): Readonly<{ politeness: LiveRegionPoliteness; role: LiveRegionRole }> {
	const isAssertive = tone === "error" || tone === "warning";
	const resolvedPoliteness: LiveRegionPoliteness =
		politeness ?? (isAssertive ? "assertive" : "polite");
	const resolvedRole: LiveRegionRole =
		role ?? (isAssertive ? "alert" : "status");
	return { politeness: resolvedPoliteness, role: resolvedRole };
}

/**
 * Accessible inline status, warning, and error banner primitive.
 * Wraps `LiveRegion` so informational/success states announce politely (`role="status"`)
 * and error/warning states announce immediately (`role="alert"`) without moving focus.
 */
export function StatusBanner({
	tone,
	children,
	icon,
	actions,
	visible = true,
	politeness,
	role,
	atomic = true,
	className,
	id,
}: StatusBannerProps) {
	const aria = resolveStatusBannerAria(tone, politeness, role);
	const isShown = visible && children !== null && children !== undefined;

	if (!isShown) {
		return (
			<LiveRegion
				id={id}
				politeness={aria.politeness}
				role={aria.role}
				atomic={atomic}
				srOnly
			/>
		);
	}

	return (
		<LiveRegion
			id={id}
			politeness={aria.politeness}
			role={aria.role}
			atomic={atomic}
			className={className ?? DEFAULT_TONE_CLASSES[tone]}
		>
			{icon !== undefined && icon !== null && (
				<span aria-hidden="true" className="shrink-0 inline-flex items-center">
					{icon}
				</span>
			)}
			{children}
			{actions}
		</LiveRegion>
	);
}
