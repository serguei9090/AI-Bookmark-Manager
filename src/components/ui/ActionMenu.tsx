import { MoreVertical } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

export type ActionMenuItem = Readonly<{
	id: string;
	label: string;
	icon?: ReactNode;
	onSelect: () => void;
	variant?: "default" | "danger";
	disabled?: boolean;
}>;

export type ActionMenuPosition = Readonly<{
	x: number;
	y: number;
}>;

export type ActionMenuProps = Readonly<{
	items: readonly ActionMenuItem[];
	triggerLabel: string;
	menuLabel?: string;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	/** Optional fixed viewport coordinates (for example from onContextMenu). */
	position?: ActionMenuPosition | null;
	triggerIcon?: ReactNode;
	triggerClassName?: string;
	menuClassName?: string;
	align?: "left" | "right";
}>;

function getEnabledIndices(items: readonly ActionMenuItem[]): number[] {
	const indices: number[] = [];
	for (let i = 0; i < items.length; i++) {
		if (!items[i].disabled) {
			indices.push(i);
		}
	}
	return indices;
}

function getNextEnabledIndex(
	enabledIndices: readonly number[],
	currentIndex: number,
	delta: 1 | -1,
): number {
	if (enabledIndices.length === 0) return -1;
	const pos = enabledIndices.indexOf(currentIndex);
	if (pos === -1) {
		return delta === 1
			? enabledIndices[0]
			: enabledIndices[enabledIndices.length - 1];
	}
	const nextPos = (pos + delta + enabledIndices.length) % enabledIndices.length;
	return enabledIndices[nextPos];
}

function getItemVariantClasses(variant: "default" | "danger" | undefined) {
	if (variant === "danger") {
		return "text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 focus-visible:bg-red-50 dark:focus-visible:bg-red-900/20";
	}
	return "text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700/60 focus-visible:bg-gray-100 dark:focus-visible:bg-gray-700/60";
}

function getAnchoredPositionClasses(
	align: "left" | "right",
	openUpward: boolean,
): string {
	const horizontal = align === "left" ? "left-0" : "right-0";
	const vertical = openUpward ? "bottom-full mb-1" : "top-full mt-1";
	return `absolute ${horizontal} ${vertical}`;
}

export function ActionMenu({
	items,
	triggerLabel,
	menuLabel,
	open,
	onOpenChange,
	position = null,
	triggerIcon,
	triggerClassName,
	menuClassName,
	align = "right",
}: ActionMenuProps) {
	const menuId = useId();
	const [internalOpen, setInternalOpen] = useState(false);
	const isControlled = open !== undefined;
	const isOpen = isControlled ? open : internalOpen;

	const [activeIndex, setActiveIndex] = useState(-1);
	const [openUpward, setOpenUpward] = useState(false);

	const containerRef = useRef<HTMLDivElement | null>(null);
	const triggerRef = useRef<HTMLButtonElement | null>(null);
	const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
	const pendingFocusTargetRef = useRef<"first" | "last">("first");

	const setOpenState = useCallback(
		(nextOpen: boolean) => {
			if (!isControlled) {
				setInternalOpen(nextOpen);
			}
			onOpenChange?.(nextOpen);
		},
		[isControlled, onOpenChange],
	);

	const closeMenu = useCallback(
		(restoreFocus: boolean) => {
			setOpenState(false);
			setActiveIndex(-1);
			if (restoreFocus) {
				triggerRef.current?.focus();
			}
		},
		[setOpenState],
	);

	const focusItemAt = useCallback((index: number) => {
		if (index < 0) return;
		setActiveIndex(index);
		itemRefs.current[index]?.focus();
	}, []);

	// Focus the initial enabled item and compute vertical flip when opening
	useEffect(() => {
		if (!isOpen) return;

		if (!position && triggerRef.current) {
			const rect = triggerRef.current.getBoundingClientRect();
			const estimatedMenuHeight = Math.max(44, items.length * 36 + 12);
			const viewportHeight = globalThis.innerHeight ?? 600;
			setOpenUpward(viewportHeight - rect.bottom < estimatedMenuHeight);
		} else {
			setOpenUpward(false);
		}

		const enabled = getEnabledIndices(items);
		if (enabled.length === 0) return;
		const initialIndex =
			pendingFocusTargetRef.current === "last"
				? enabled[enabled.length - 1]
				: enabled[0];
		pendingFocusTargetRef.current = "first";
		focusItemAt(initialIndex);
	}, [isOpen, items, position, focusItemAt]);

	// Close on outside click or scroll
	useEffect(() => {
		if (!isOpen) return;

		const handlePointerDown = (event: MouseEvent) => {
			const target = event.target;
			if (
				target instanceof Node &&
				containerRef.current &&
				!containerRef.current.contains(target)
			) {
				closeMenu(false);
			}
		};

		const handleScroll = () => {
			closeMenu(false);
		};

		document.addEventListener("mousedown", handlePointerDown);
		globalThis.addEventListener("scroll", handleScroll, true);
		return () => {
			document.removeEventListener("mousedown", handlePointerDown);
			globalThis.removeEventListener("scroll", handleScroll, true);
		};
	}, [isOpen, closeMenu]);

	const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		if (event.key === "ArrowDown") {
			event.preventDefault();
			pendingFocusTargetRef.current = "first";
			setOpenState(true);
			return;
		}
		if (event.key === "ArrowUp") {
			event.preventDefault();
			pendingFocusTargetRef.current = "last";
			setOpenState(true);
		}
	};

	const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const enabled = getEnabledIndices(items);

		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			closeMenu(true);
			return;
		}
		if (event.key === "Tab") {
			closeMenu(false);
			return;
		}
		if (event.key === "ArrowDown") {
			event.preventDefault();
			focusItemAt(getNextEnabledIndex(enabled, activeIndex, 1));
			return;
		}
		if (event.key === "ArrowUp") {
			event.preventDefault();
			focusItemAt(getNextEnabledIndex(enabled, activeIndex, -1));
			return;
		}
		if (event.key === "Home") {
			event.preventDefault();
			if (enabled.length > 0) focusItemAt(enabled[0]);
			return;
		}
		if (event.key === "End") {
			event.preventDefault();
			if (enabled.length > 0) focusItemAt(enabled[enabled.length - 1]);
		}
	};

	const positionClasses = position
		? "fixed"
		: getAnchoredPositionClasses(align, openUpward);

	return (
		<div ref={containerRef} className="relative inline-flex shrink-0">
			<button
				ref={triggerRef}
				type="button"
				aria-haspopup="menu"
				aria-expanded={isOpen}
				aria-controls={isOpen ? menuId : undefined}
				aria-label={triggerLabel}
				title={triggerLabel}
				onClick={(event) => {
					event.stopPropagation();
					pendingFocusTargetRef.current = "first";
					setOpenState(!isOpen);
				}}
				onKeyDown={handleTriggerKeyDown}
				className={`min-w-6 min-h-6 inline-flex items-center justify-center ${
					triggerClassName ??
					"p-1 rounded-lg text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring transition-colors cursor-pointer"
				}`}
			>
				{triggerIcon ?? <MoreVertical size={14} aria-hidden="true" />}
			</button>

			{isOpen && (
				<div
					id={menuId}
					role="menu"
					aria-label={menuLabel ?? triggerLabel}
					tabIndex={-1}
					style={position ? { left: position.x, top: position.y } : undefined}
					onKeyDown={handleMenuKeyDown}
					onContextMenu={(event) => event.preventDefault()}
					className={`${positionClasses} z-50 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg py-1 min-w-[130px] animate-fade-in ${menuClassName ?? ""}`}
				>
					{items.map((item, index) => (
						<button
							key={item.id}
							ref={(el) => {
								itemRefs.current[index] = el;
							}}
							type="button"
							role="menuitem"
							disabled={item.disabled}
							tabIndex={activeIndex === index ? 0 : -1}
							onFocus={() => setActiveIndex(index)}
							onClick={(event) => {
								event.stopPropagation();
								closeMenu(false);
								item.onSelect();
							}}
							className={`w-full text-left px-3 py-1.5 text-xs font-semibold flex items-center gap-2 cursor-pointer focus-ring-inset disabled:opacity-50 disabled:cursor-not-allowed ${getItemVariantClasses(item.variant)}`}
						>
							{item.icon}
							<span>{item.label}</span>
						</button>
					))}
				</div>
			)}
		</div>
	);
}
