import type { SelectHTMLAttributes } from "react";

export type SelectVariant = "default" | "subtle" | "field" | "field-subtle";
export type SelectSize = "sm" | "md" | "lg";

export type SelectProps = Readonly<
	SelectHTMLAttributes<HTMLSelectElement> & {
		variant?: SelectVariant;
		controlSize?: SelectSize;
	}
>;

const BASE_SELECT_CLASSES =
	"border border-border-control text-gray-700 dark:text-white cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed";

const VARIANT_CLASSES: Readonly<Record<SelectVariant, string>> = {
	default:
		"bg-white dark:bg-gray-800 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700",
	subtle:
		"bg-gray-50 dark:bg-gray-800 rounded-xl hover:bg-gray-100 dark:hover:bg-gray-700",
	field: "bg-white dark:bg-gray-900 rounded-xl",
	"field-subtle": "bg-gray-50 dark:bg-gray-900 rounded-xl",
};

const SIZE_CLASSES: Readonly<Record<SelectSize, string>> = {
	sm: "px-2.5 py-1.5 text-xs",
	md: "px-3 py-2 text-xs",
	lg: "px-4 py-2.5 text-sm",
};

export function Select({
	variant = "default",
	controlSize = "sm",
	className,
	children,
	...rest
}: SelectProps) {
	const mergedClassName =
		`${BASE_SELECT_CLASSES} ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[controlSize]} ${className ?? ""}`.trim();

	return (
		<select {...rest} className={mergedClassName}>
			{children}
		</select>
	);
}
