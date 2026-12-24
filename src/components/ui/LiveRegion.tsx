import type { ReactNode } from "react";

export type LiveRegionPoliteness = "polite" | "assertive";
export type LiveRegionRole = "status" | "alert";

export type LiveRegionProps = Readonly<{
	children?: ReactNode;
	/**
	 * ARIA live region politeness level.
	 * Defaults to `"polite"` (paired with `role="status"`).
	 * `"assertive"` defaults to `role="alert"`.
	 */
	politeness?: LiveRegionPoliteness;
	/**
	 * Explicit ARIA role override.
	 * Defaults to `"alert"` when `politeness="assertive"` and `"status"` when `politeness="polite"`.
	 */
	role?: LiveRegionRole;
	/**
	 * Whether assistive technology announces the entire region on updates.
	 * Defaults to `true`. Set to `false` for stacked lists (e.g. toast queues)
	 * so only newly inserted items are announced.
	 */
	atomic?: boolean;
	/**
	 * Visually hide the region using Tailwind's `sr-only` utility while keeping
	 * it mounted in the DOM and accessibility tree. Defaults to `false`.
	 */
	srOnly?: boolean;
	/** Element tag to render. Defaults to `"div"`. */
	as?: "div" | "span";
	className?: string;
	id?: string;
	title?: string;
}>;

export function resolveLiveRegionRole(
	politeness: LiveRegionPoliteness,
	explicitRole?: LiveRegionRole,
): LiveRegionRole {
	if (explicitRole !== undefined) {
		return explicitRole;
	}
	return politeness === "assertive" ? "alert" : "status";
}

function buildClassName(
	srOnly: boolean,
	className?: string,
): string | undefined {
	if (srOnly) {
		return className ? `sr-only ${className}` : "sr-only";
	}
	return className;
}

/**
 * Persistent ARIA live region primitive for WCAG 2.2 SC 4.1.3 (Status Messages).
 * Always stays mounted in the DOM even when `children` is empty so screen readers
 * (NVDA, JAWS, VoiceOver) reliably announce subsequent dynamic updates.
 */
export function LiveRegion({
	children,
	politeness = "polite",
	role,
	atomic = true,
	srOnly = false,
	as = "div",
	className,
	id,
	title,
}: LiveRegionProps) {
	const resolvedRole = resolveLiveRegionRole(politeness, role);
	const resolvedClassName = buildClassName(srOnly, className);

	if (as === "span") {
		return (
			<span
				id={id}
				role={resolvedRole}
				aria-live={politeness}
				aria-atomic={atomic}
				title={title}
				className={resolvedClassName}
			>
				{children}
			</span>
		);
	}

	return (
		<div
			id={id}
			role={resolvedRole}
			aria-live={politeness}
			aria-atomic={atomic}
			title={title}
			className={resolvedClassName}
		>
			{children}
		</div>
	);
}
