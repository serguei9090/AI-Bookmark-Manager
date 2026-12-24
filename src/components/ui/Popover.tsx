import type { ReactNode, RefObject } from "react";
import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

export type PopoverProps = Readonly<{
	open: boolean;
	onOpenChange: (open: boolean) => void;
	trigger: ReactNode;
	triggerClassName?: string;
	triggerAriaLabel?: string;
	panelLabel: string;
	panelClassName?: string;
	initialFocusRef?: RefObject<HTMLElement | null>;
	align?: "left" | "right";
	children: ReactNode;
}>;

const FOCUSABLE_SELECTOR = [
	"a[href]",
	"button:not([disabled])",
	'input:not([disabled]):not([type="hidden"])',
	"select:not([disabled])",
	"textarea:not([disabled])",
	'[tabindex]:not([tabindex="-1"])',
].join(", ");

function findFirstFocusable(container: HTMLElement): HTMLElement | null {
	return container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
}

function getHorizontalBounds(element: HTMLElement): {
	left: number;
	right: number;
} {
	let current = element.parentElement;
	while (current) {
		const overflowX = globalThis.getComputedStyle(current).overflowX;
		if (
			overflowX === "hidden" ||
			overflowX === "clip" ||
			overflowX === "auto" ||
			overflowX === "scroll"
		) {
			const rect = current.getBoundingClientRect();
			return { left: rect.left, right: rect.right };
		}
		current = current.parentElement;
	}
	return { left: 0, right: globalThis.innerWidth ?? 1280 };
}

export function Popover({
	open,
	onOpenChange,
	trigger,
	triggerClassName,
	triggerAriaLabel,
	panelLabel,
	panelClassName,
	initialFocusRef,
	align = "right",
	children,
}: PopoverProps) {
	const panelId = useId();
	const containerRef = useRef<HTMLDivElement | null>(null);
	const triggerRef = useRef<HTMLButtonElement | null>(null);
	const panelRef = useRef<HTMLDivElement | null>(null);
	const [resolvedAlign, setResolvedAlign] = useState<"left" | "right">(align);

	useLayoutEffect(() => {
		if (!open) {
			setResolvedAlign(align);
			return;
		}
		const triggerEl = triggerRef.current;
		const panelEl = panelRef.current;
		if (!triggerEl || !panelEl) {
			setResolvedAlign(align);
			return;
		}
		const bounds = getHorizontalBounds(triggerEl);
		const triggerRect = triggerEl.getBoundingClientRect();
		const panelWidth = panelEl.offsetWidth || 320;

		if (
			align === "right" &&
			triggerRect.right - panelWidth < bounds.left &&
			triggerRect.left + panelWidth <= bounds.right
		) {
			setResolvedAlign("left");
			return;
		}
		if (
			align === "left" &&
			triggerRect.left + panelWidth > bounds.right &&
			triggerRect.right - panelWidth >= bounds.left
		) {
			setResolvedAlign("right");
			return;
		}
		setResolvedAlign(align);
	}, [open, align]);

	const dismissAndRestoreFocus = useCallback(
		(deferFocus: boolean) => {
			onOpenChange(false);
			if (deferFocus) {
				globalThis.requestAnimationFrame(() => {
					if (triggerRef.current?.isConnected) {
						triggerRef.current.focus();
					}
				});
			} else if (triggerRef.current?.isConnected) {
				triggerRef.current.focus();
			}
		},
		[onOpenChange],
	);

	// Move focus into the popover panel when opened
	useEffect(() => {
		if (!open) return;

		const target = initialFocusRef?.current ?? null;
		if (target?.isConnected) {
			target.focus();
			return;
		}
		const panel = panelRef.current;
		if (!panel) return;
		const firstFocusable = findFirstFocusable(panel);
		if (firstFocusable) {
			firstFocusable.focus();
		} else {
			panel.focus();
		}
	}, [open, initialFocusRef]);

	// Dismiss on Escape or outside pointerdown without a backdrop element
	useEffect(() => {
		if (!open) return;

		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				dismissAndRestoreFocus(false);
			}
		};

		const handlePointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (
				target instanceof Node &&
				containerRef.current &&
				!containerRef.current.contains(target)
			) {
				dismissAndRestoreFocus(true);
			}
		};

		document.addEventListener("keydown", handleKeyDown);
		document.addEventListener("pointerdown", handlePointerDown);
		return () => {
			document.removeEventListener("keydown", handleKeyDown);
			document.removeEventListener("pointerdown", handlePointerDown);
		};
	}, [open, dismissAndRestoreFocus]);

	const alignmentClass = resolvedAlign === "left" ? "left-0" : "right-0";

	return (
		<div ref={containerRef} className="relative">
			<button
				ref={triggerRef}
				type="button"
				aria-expanded={open}
				aria-haspopup="dialog"
				aria-controls={panelId}
				aria-label={triggerAriaLabel}
				onClick={() => onOpenChange(!open)}
				className={triggerClassName}
			>
				{trigger}
			</button>

			{open && (
				<div
					ref={panelRef}
					id={panelId}
					role="dialog"
					aria-label={panelLabel}
					tabIndex={-1}
					className={`absolute ${alignmentClass} top-full mt-2 z-50 animate-scale-up ${panelClassName ?? ""}`}
				>
					{children}
				</div>
			)}
		</div>
	);
}
