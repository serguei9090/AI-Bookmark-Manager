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
				className={className}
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
			className={className}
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
