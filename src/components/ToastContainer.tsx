import { AlertCircle, CheckCircle, Info, X } from "lucide-react";
import { useAppContext } from "../store";
import type { Toast } from "../types";
import { IconButton } from "./ui/IconButton";
import { LiveRegion } from "./ui/LiveRegion";

const TOAST_VARIANT_CLASSES: Readonly<Record<string, string>> = {
	success:
		"bg-toast-success-bg/95 text-toast-success-fg border-toast-success-border",
	error: "bg-toast-error-bg/95 text-toast-error-fg border-toast-error-border",
	warning:
		"bg-toast-warning-bg/95 text-toast-warning-fg border-toast-warning-border",
	info: "bg-toast-info-bg/95 text-toast-info-fg border-toast-info-border",
};

function isAssertiveToast(toast: Toast): boolean {
	return toast.type === "error" || toast.type === "warning";
}

function renderToastIcon(type: Toast["type"]) {
	if (type === "success") {
		return (
			<CheckCircle
				size={16}
				aria-hidden="true"
				className="text-toast-success-fg"
			/>
		);
	}
	if (type === "error") {
		return (
			<AlertCircle
				size={16}
				aria-hidden="true"
				className="text-toast-error-fg"
			/>
		);
	}
	if (type === "warning") {
		return (
			<AlertCircle
				size={16}
				aria-hidden="true"
				className="text-toast-warning-fg"
			/>
		);
	}
	return <Info size={16} aria-hidden="true" className="text-toast-info-fg" />;
}

function renderToastItem(toast: Toast, onDismiss: (id: string) => void) {
	const variantClass =
		TOAST_VARIANT_CLASSES[toast.type] ?? TOAST_VARIANT_CLASSES.info;

	return (
		<div
			key={toast.id}
			className={`pointer-events-auto flex items-start gap-3 p-4 rounded-xl border shadow-lg backdrop-blur-md transition-all duration-300 animate-slide-in ${variantClass}`}
		>
			<span className="mt-0.5 shrink-0" aria-hidden="true">
				{renderToastIcon(toast.type)}
			</span>
			<div className="flex-1 text-xs font-semibold leading-relaxed break-words">
				{toast.message}
			</div>
			<IconButton
				ariaLabel="Dismiss notification"
				onClick={() => onDismiss(toast.id)}
				className="text-current opacity-80 hover:opacity-100 transition-opacity cursor-pointer shrink-0 mt-0.5"
			>
				<X size={14} />
			</IconButton>
		</div>
	);
}

export function ToastContainer() {
	const { toasts, removeToast } = useAppContext();

	const assertiveToasts = toasts.filter(isAssertiveToast);
	const politeToasts = toasts.filter((toast) => !isAssertiveToast(toast));

	return (
		<div className="fixed bottom-5 right-5 z-[9999] flex flex-col max-w-sm w-full pointer-events-none px-4 md:px-0">
			<LiveRegion
				politeness="assertive"
				role="alert"
				atomic={false}
				className="flex flex-col gap-2"
			>
				{assertiveToasts.map((toast) => renderToastItem(toast, removeToast))}
			</LiveRegion>
			<LiveRegion
				politeness="polite"
				role="status"
				atomic={false}
				className={`flex flex-col gap-2 ${assertiveToasts.length > 0 && politeToasts.length > 0 ? "mt-2" : ""}`}
			>
				{politeToasts.map((toast) => renderToastItem(toast, removeToast))}
			</LiveRegion>
		</div>
	);
}
