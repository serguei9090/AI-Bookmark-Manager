import { AlertCircle, CheckCircle, Info, X } from "lucide-react";
import { useAppContext } from "../store";
import { IconButton } from "./ui/IconButton";

const TOAST_VARIANT_CLASSES: Record<string, string> = {
	success:
		"bg-toast-success-bg/95 text-toast-success-fg border-toast-success-border",
	error: "bg-toast-error-bg/95 text-toast-error-fg border-toast-error-border",
	warning:
		"bg-toast-warning-bg/95 text-toast-warning-fg border-toast-warning-border",
	info: "bg-toast-info-bg/95 text-toast-info-fg border-toast-info-border",
};

export function ToastContainer() {
	const { toasts, removeToast } = useAppContext();

	if (toasts.length === 0) return null;

	return (
		<div className="fixed bottom-5 right-5 z-[9999] flex flex-col gap-2 max-w-sm w-full pointer-events-none px-4 md:px-0">
			{toasts.map((toast) => {
				const isSuccess = toast.type === "success";
				const isError = toast.type === "error";
				const isWarning = toast.type === "warning";
				const variantClass =
					TOAST_VARIANT_CLASSES[toast.type] ?? TOAST_VARIANT_CLASSES.info;

				return (
					<div
						key={toast.id}
						className={`pointer-events-auto flex items-start gap-3 p-4 rounded-xl border shadow-lg backdrop-blur-md transition-all duration-300 animate-slide-in ${variantClass}`}
					>
						<span className="mt-0.5 shrink-0">
							{isSuccess && (
								<CheckCircle size={16} className="text-toast-success-fg" />
							)}
							{isError && (
								<AlertCircle size={16} className="text-toast-error-fg" />
							)}
							{isWarning && (
								<AlertCircle size={16} className="text-toast-warning-fg" />
							)}
							{!isSuccess && !isError && !isWarning && (
								<Info size={16} className="text-toast-info-fg" />
							)}
						</span>
						<div className="flex-1 text-xs font-semibold leading-relaxed break-words">
							{toast.message}
						</div>
						<IconButton
							ariaLabel="Dismiss notification"
							onClick={() => removeToast(toast.id)}
							className="text-current opacity-80 hover:opacity-100 transition-opacity cursor-pointer shrink-0 mt-0.5"
						>
							<X size={14} />
						</IconButton>
					</div>
				);
			})}
		</div>
	);
}
