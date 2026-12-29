import type { KeyboardEventHandler, MouseEventHandler, ReactNode } from "react";

export type IconButtonProps = Readonly<{
	ariaLabel: string;
	children: ReactNode;
	onClick?: MouseEventHandler<HTMLButtonElement>;
	onKeyDown?: KeyboardEventHandler<HTMLButtonElement>;
	ariaPressed?: boolean;
	ariaExpanded?: boolean;
	role?: "checkbox";
	ariaChecked?: boolean | "mixed";
	disabled?: boolean;
	title?: string;
	className?: string;
	id?: string;
}>;

const BASE_ICON_BUTTON_CLASSES =
	"inline-flex items-center justify-center min-w-6 min-h-6 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring";

export function IconButton({
	ariaLabel,
	children,
	onClick,
	onKeyDown,
	ariaPressed,
	ariaExpanded,
	role,
	ariaChecked,
	disabled = false,
	title,
	className,
	id,
}: IconButtonProps) {
	const mergedClassName =
		`${BASE_ICON_BUTTON_CLASSES} ${className ?? ""}`.trim();

	if (role === "checkbox") {
		return (
			// biome-ignore lint/a11y/useSemanticElements: custom icon-only checkbox control uses native button with role="checkbox"
			<button
				type="button"
				id={id}
				role="checkbox"
				aria-label={ariaLabel}
				aria-checked={ariaChecked ?? false}
				disabled={disabled}
				title={title}
				onClick={onClick}
				onKeyDown={onKeyDown}
				className={mergedClassName}
			>
				<span
					aria-hidden="true"
					className="inline-flex items-center justify-center"
				>
					{children}
				</span>
			</button>
		);
	}

	return (
		<button
			type="button"
			id={id}
			aria-label={ariaLabel}
			aria-pressed={ariaPressed}
			aria-expanded={ariaExpanded}
			disabled={disabled}
			title={title}
			onClick={onClick}
			onKeyDown={onKeyDown}
			className={mergedClassName}
		>
			<span
				aria-hidden="true"
				className="inline-flex items-center justify-center"
			>
				{children}
			</span>
		</button>
	);
}
