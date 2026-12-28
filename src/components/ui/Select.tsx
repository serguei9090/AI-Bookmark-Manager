import type { SelectHTMLAttributes } from "react";

export type SelectVariant = "default" | "subtle";

export type SelectProps = Readonly<
	SelectHTMLAttributes<HTMLSelectElement> & {
		variant?: SelectVariant;
	}
>;

const BASE_SELECT_CLASSES =
	"border border-gray-200 dark:border-gray-700 text-gray-700 dark:text-white px-2.5 py-1.5 text-xs cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed";

const VARIANT_CLASSES: Readonly<Record<SelectVariant, string>> = {
	default:
		"bg-white dark:bg-gray-800 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700",
	subtle:
		"bg-gray-50 dark:bg-gray-800 rounded-xl hover:bg-gray-100 dark:hover:bg-gray-700",
};

export function Select({
	variant = "default",
	className,
	children,
	...rest
}: SelectProps) {
	const mergedClassName =
		`${BASE_SELECT_CLASSES} ${VARIANT_CLASSES[variant]} ${className ?? ""}`.trim();

	return (
		<select {...rest} className={mergedClassName}>
			{children}
		</select>
	);
}
