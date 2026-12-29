import type { InputHTMLAttributes, Ref } from "react";

export type TextInputVariant =
	| "default"
	| "subtle"
	| "field"
	| "field-subtle"
	| "underline";

export type TextInputSize = "xs" | "sm" | "md" | "lg" | "none";

export type TextInputProps = Readonly<
	Omit<InputHTMLAttributes<HTMLInputElement>, "size"> & {
		ref?: Ref<HTMLInputElement>;
		variant?: TextInputVariant;
		controlSize?: TextInputSize;
	}
>;

const BASE_TEXT_INPUT_CLASSES =
	"text-gray-900 dark:text-white placeholder:text-gray-400 dark:placeholder:text-gray-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed";

const VARIANT_CLASSES: Readonly<Record<TextInputVariant, string>> = {
	default: "border border-border-control bg-white dark:bg-gray-800 rounded-lg",
	subtle: "border border-border-control bg-gray-50 dark:bg-gray-800 rounded-xl",
	field: "border border-border-control bg-white dark:bg-gray-900 rounded-xl",
	"field-subtle":
		"border border-border-control bg-gray-50 dark:bg-gray-900 rounded-xl",
	underline: "border-b border-border-control bg-transparent pb-1",
};

const SIZE_CLASSES: Readonly<Record<TextInputSize, string>> = {
	xs: "px-2 py-0.5 text-[10px]",
	sm: "px-2.5 py-1.5 text-xs",
	md: "px-3 py-2 text-xs",
	lg: "px-4 py-2.5 text-sm",
	none: "",
};

export function TextInput({
	ref,
	type = "text",
	variant = "default",
	controlSize = "md",
	className,
	...rest
}: TextInputProps) {
	const mergedClassName =
		`${BASE_TEXT_INPUT_CLASSES} ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[controlSize]} ${className ?? ""}`.trim();

	return <input ref={ref} type={type} {...rest} className={mergedClassName} />;
}
