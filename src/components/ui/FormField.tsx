import { type ReactNode, useId } from "react";

export type FormFieldProps = Readonly<{
	label: string;
	children: (fieldId: string) => ReactNode;
	id?: string;
	srOnly?: boolean;
	actions?: ReactNode;
	className?: string;
	labelClassName?: string;
	headerClassName?: string;
}>;

export function FormField({
	label,
	children,
	id,
	srOnly = false,
	actions,
	className,
	labelClassName,
	headerClassName,
}: FormFieldProps) {
	const generatedId = useId();
	const fieldId = id ?? generatedId;

	if (srOnly) {
		return (
			<div className={className}>
				<label htmlFor={fieldId} className="sr-only">
					{label}
				</label>
				{children(fieldId)}
			</div>
		);
	}

	const resolvedLabelClass =
		labelClassName ??
		"block text-sm font-medium text-gray-700 dark:text-gray-300";

	return (
		<div className={className}>
			{actions ? (
				<div
					className={
						headerClassName ??
						"mb-2 flex items-center justify-between gap-2 flex-wrap"
					}
				>
					<label htmlFor={fieldId} className={resolvedLabelClass}>
						{label}
					</label>
					{actions}
				</div>
			) : (
				<label
					htmlFor={fieldId}
					className={labelClassName ?? `${resolvedLabelClass} mb-2`}
				>
					{label}
				</label>
			)}
			{children(fieldId)}
		</div>
	);
}
