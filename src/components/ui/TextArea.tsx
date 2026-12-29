import type { Ref, TextareaHTMLAttributes } from "react";

export type TextAreaVariant = "default" | "subtle";
export type TextAreaSize = "sm" | "md";

export type TextAreaProps = Readonly<
	TextareaHTMLAttributes<HTMLTextAreaElement> & {
		ref?: Ref<HTMLTextAreaElement>;
		variant?: TextAreaVariant;
		controlSize?: TextAreaSize;
	}
>;

const BASE_TEXTAREA_CLASSES =
	"border border-border-control text-gray-900 dark:text-white placeholder:text-gray-400 dark:placeholder:text-gray-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed";

const VARIANT_CLASSES: Readonly<Record<TextAreaVariant, string>> = {
	default: "bg-white dark:bg-gray-800 rounded-lg",
	subtle: "bg-gray-50 dark:bg-gray-800 rounded-lg",
};

const SIZE_CLASSES: Readonly<Record<TextAreaSize, string>> = {
	sm: "px-2.5 py-1.5 text-xs",
	md: "px-3 py-2 text-sm",
};

export function TextArea({
	ref,
	variant = "default",
	controlSize = "sm",
	className,
	...rest
}: TextAreaProps) {
	const mergedClassName =
		`${BASE_TEXTAREA_CLASSES} ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[controlSize]} ${className ?? ""}`.trim();

	return <textarea ref={ref} {...rest} className={mergedClassName} />;
}
