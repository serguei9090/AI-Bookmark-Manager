import type { ReactNode, RefObject } from "react";
import { useEffect, useId, useRef } from "react";

export type ModalDialogProps = Readonly<{
	open: boolean;
	onClose: () => void;
	title: ReactNode;
	children: ReactNode;
	footer?: ReactNode;
	dismissible?: boolean;
	initialFocusRef?: RefObject<HTMLElement | null>;
	fallbackFocusRef?: RefObject<HTMLElement | null>;
	dialogClassName?: string;
	panelClassName?: string;
	titleClassName?: string;
}>;

const FOCUSABLE_SELECTOR = [
	"a[href]",
	"button:not([disabled])",
	'input:not([disabled]):not([type="hidden"])',
	"select:not([disabled])",
	"textarea:not([disabled])",
	'[tabindex]:not([tabindex="-1"])',
].join(", ");

function isFocusableElement(element: HTMLElement): boolean {
	if (!element.isConnected) return false;
	if ("disabled" in element && (element as HTMLButtonElement).disabled) {
		return false;
	}
	return true;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
	const candidates =
		container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
	const result: HTMLElement[] = [];
	for (const candidate of candidates) {
		if (isFocusableElement(candidate)) {
			result.push(candidate);
		}
	}
	return result;
}

function findFirstFocusable(container: HTMLElement): HTMLElement | null {
	return getFocusableElements(container)[0] ?? null;
}

function restoreFocusTarget(
	opener: HTMLElement | null,
	fallback: HTMLElement | null,
): void {
	if (opener && isFocusableElement(opener)) {
		opener.focus();
		return;
	}
	if (fallback && isFocusableElement(fallback)) {
		fallback.focus();
	}
}

export function ModalDialog({
	open,
	onClose,
	title,
	children,
	footer,
	dismissible = true,
	initialFocusRef,
	fallbackFocusRef,
	dialogClassName,
	panelClassName,
	titleClassName,
}: ModalDialogProps) {
	const titleId = useId();
	const dialogRef = useRef<HTMLDialogElement | null>(null);
	const previousActiveElementRef = useRef<HTMLElement | null>(null);
	const wasOpenRef = useRef(false);
	const backdropMouseDownRef = useRef(false);

	// Sync React `open` state with native `<dialog>` top-layer API and manage focus
	useEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog) return;

		if (open && !wasOpenRef.current) {
			wasOpenRef.current = true;
			previousActiveElementRef.current =
				document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;

			if (!dialog.open) {
				dialog.showModal();
			}

			const initialTarget = initialFocusRef?.current ?? null;
			if (initialTarget && isFocusableElement(initialTarget)) {
				initialTarget.focus();
			} else {
				const firstFocusable = findFirstFocusable(dialog);
				if (firstFocusable) {
					firstFocusable.focus();
				} else {
					dialog.focus();
				}
			}
			return;
		}

		if (!open && wasOpenRef.current) {
			wasOpenRef.current = false;
			if (dialog.open) {
				dialog.close();
			}
			const opener = previousActiveElementRef.current;
			previousActiveElementRef.current = null;
			restoreFocusTarget(opener, fallbackFocusRef?.current ?? null);
		}
	}, [open, initialFocusRef, fallbackFocusRef]);

	// Keep focus inside the dialog container when controls become disabled (e.g. while sorting)
	useEffect(() => {
		const dialog = dialogRef.current;
		if (!open || !dialog || dismissible) return;

		const active = document.activeElement;
		const hasValidFocus =
			active instanceof HTMLElement &&
			dialog.contains(active) &&
			isFocusableElement(active);
		if (!hasValidFocus) {
			const firstFocusable = findFirstFocusable(dialog);
			if (firstFocusable) {
				firstFocusable.focus();
			} else {
				dialog.focus();
			}
		}
	}, [open, dismissible]);

	// Handle native `<dialog>` cancel (Escape key), backdrop clicks, and unexpected native close events
	useEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog) return;

		const handleCancel = (event: Event) => {
			event.preventDefault();
			if (dismissible) {
				onClose();
			}
		};

		const handleClose = () => {
			if (!open || dialog.open) return;
			if (dismissible) {
				onClose();
			} else {
				dialog.showModal();
				dialog.focus();
			}
		};

		const handleMouseDown = (event: globalThis.MouseEvent) => {
			backdropMouseDownRef.current = event.target === dialog;
		};

		const handleClick = (event: globalThis.MouseEvent) => {
			const clickedBackdrop =
				backdropMouseDownRef.current && event.target === dialog;
			backdropMouseDownRef.current = false;
			if (clickedBackdrop && dismissible) {
				onClose();
			}
		};

		const handleKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Tab") return;
			const focusables = getFocusableElements(dialog);
			if (focusables.length === 0) {
				event.preventDefault();
				dialog.focus();
				return;
			}
			const first = focusables[0];
			const last = focusables[focusables.length - 1];
			const active = document.activeElement;
			if (event.shiftKey) {
				if (active === first || active === dialog || !dialog.contains(active)) {
					event.preventDefault();
					last.focus();
				}
			} else if (active === last || !dialog.contains(active)) {
				event.preventDefault();
				first.focus();
			}
		};

		dialog.addEventListener("cancel", handleCancel);
		dialog.addEventListener("close", handleClose);
		dialog.addEventListener("mousedown", handleMouseDown);
		dialog.addEventListener("click", handleClick);
		dialog.addEventListener("keydown", handleKeyDown);
		return () => {
			dialog.removeEventListener("cancel", handleCancel);
			dialog.removeEventListener("close", handleClose);
			dialog.removeEventListener("mousedown", handleMouseDown);
			dialog.removeEventListener("click", handleClick);
			dialog.removeEventListener("keydown", handleKeyDown);
		};
	}, [open, dismissible, onClose]);

	return (
		<dialog
			ref={dialogRef}
			aria-labelledby={titleId}
			tabIndex={-1}
			className={
				dialogClassName ??
				"m-auto bg-transparent text-inherit p-0 border-0 max-w-md w-[calc(100%-2rem)] overflow-visible backdrop:bg-black/60 backdrop:backdrop-blur-sm open:animate-fade-in focus:outline-none"
			}
		>
			{open && (
				<div
					className={
						panelClassName ??
						"bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-800 p-6 w-full shadow-2xl space-y-4 animate-scale-up"
					}
				>
					<h3
						id={titleId}
						className={
							titleClassName ??
							"font-bold text-lg dark:text-white flex items-center gap-2"
						}
					>
						{title}
					</h3>
					{children}
					{footer && (
						<div className="flex justify-end gap-3 pt-2">{footer}</div>
					)}
				</div>
			)}
		</dialog>
	);
}
