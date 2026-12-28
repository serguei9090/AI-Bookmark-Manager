import type { MouseEventHandler, ReactNode } from "react";

export type ChipActionVariant =
	| "neutral"
	| "primary"
	| "danger"
	| "emerald"
	| "blue"
	| "purple"
	| "ghost";

export type ChipActionSize = "xs" | "sm";

export type ChipActionProps = Readonly<{
	children: ReactNode;
	onClick?: MouseEventHandler<HTMLButtonElement>;
	variant?: ChipActionVariant;
	size?: ChipActionSize;
	disabled?: boolean;
	title?: string;
	ariaLabel?: string;
	className?: string;
	id?: string;
}>;

const BASE_CHIP_ACTION_CLASSES =
	"inline-flex items-center justify-center min-w-6 min-h-6 shrink-0 rounded font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring";

const SIZE_CLASSES: Readonly<Record<ChipActionSize, string>> = {
	xs: "px-2 py-0.5 text-[10px] gap-1",
	sm: "px-2.5 py-1 text-xs gap-1.5",
};

const VARIANT_CLASSES: Readonly<Record<ChipActionVariant, string>> = {
	neutral:
		"bg-gray-200 hover:bg-gray-300 dark:bg-gray-800 dark:hover:bg-gray-700 text-text-secondary",
	primary: "bg-blue-600 hover:bg-blue-700 text-white",
	danger:
		"bg-red-50 hover:bg-red-100 text-red-700 dark:bg-red-950/30 dark:text-red-400 dark:hover:bg-red-900/30",
	emerald:
		"bg-action-emerald-bg hover:bg-emerald-100 dark:hover:bg-emerald-900/60 text-action-emerald-fg border border-action-emerald-border shadow-sm",
	blue: "bg-blue-50 hover:bg-blue-100 text-blue-700 dark:bg-blue-950/30 dark:text-blue-400 dark:hover:bg-blue-900/30",
	purple:
		"text-purple-700 dark:text-purple-300 hover:bg-purple-50 dark:hover:bg-purple-900/30 hover:underline",
	ghost:
		"bg-transparent text-text-muted hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800",
};

export function ChipAction({
	children,
	onClick,
	variant = "neutral",
	size = "sm",
	disabled = false,
	title,
	ariaLabel,
	className = "",
	id,
}: ChipActionProps) {
	const mergedClassName =
		`${BASE_CHIP_ACTION_CLASSES} ${SIZE_CLASSES[size]} ${VARIANT_CLASSES[variant]} ${className}`.trim();

	return (
		<button
			type="button"
			id={id}
			aria-label={ariaLabel}
			disabled={disabled}
			title={title}
			onClick={onClick}
			className={mergedClassName}
		>
			{children}
		</button>
	);
}
