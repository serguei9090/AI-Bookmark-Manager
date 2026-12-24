type ToggleSwitchAccessibleName =
	| Readonly<{
			ariaLabel: string;
			ariaLabelledBy?: string;
	  }>
	| Readonly<{
			ariaLabel?: string;
			ariaLabelledBy: string;
	  }>;

export type ToggleSwitchProps = ToggleSwitchAccessibleName &
	Readonly<{
		checked: boolean;
		onChange: (nextChecked: boolean) => void;
		size?: "sm" | "md";
		id?: string;
		disabled?: boolean;
		className?: string;
	}>;

const TRACK_SIZE_CLASSES: Readonly<Record<"sm" | "md", string>> = {
	sm: "w-10 h-6 px-0.5",
	md: "w-12 h-6 px-1",
};

const KNOB_TRANSLATE_CLASSES: Readonly<Record<"sm" | "md", string>> = {
	sm: "translate-x-5",
	md: "translate-x-6",
};

export function ToggleSwitch({
	checked,
	onChange,
	ariaLabel,
	ariaLabelledBy,
	size = "md",
	id,
	disabled = false,
	className = "",
}: ToggleSwitchProps) {
	const trackSize = TRACK_SIZE_CLASSES[size];
	const knobTranslate = checked
		? KNOB_TRANSLATE_CLASSES[size]
		: "translate-x-0";
	const trackColor = checked ? "bg-blue-600" : "bg-gray-300";

	return (
		<button
			type="button"
			id={id}
			role="switch"
			aria-checked={checked}
			aria-label={ariaLabel}
			aria-labelledby={ariaLabelledBy}
			disabled={disabled}
			onClick={() => onChange(!checked)}
			className={`${trackSize} rounded-full transition-colors flex items-center cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 ${trackColor} ${className}`.trim()}
		>
			<div
				aria-hidden="true"
				className={`w-4 h-4 rounded-full bg-white transition-transform ${knobTranslate}`}
			/>
		</button>
	);
}
