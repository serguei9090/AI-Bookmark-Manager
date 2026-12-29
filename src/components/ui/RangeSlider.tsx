import type { InputHTMLAttributes, Ref } from "react";

export type RangeSliderProps = Readonly<
	Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
		ref?: Ref<HTMLInputElement>;
	}
>;

const BASE_RANGE_SLIDER_CLASSES =
	"w-full h-2 bg-slider-track rounded-lg appearance-none cursor-pointer accent-purple-600 dark:accent-purple-400 transition-colors disabled:opacity-50 disabled:cursor-not-allowed";

export function RangeSlider({ ref, className, ...rest }: RangeSliderProps) {
	const mergedClassName =
		`${BASE_RANGE_SLIDER_CLASSES} ${className ?? ""}`.trim();

	return <input ref={ref} type="range" {...rest} className={mergedClassName} />;
}
