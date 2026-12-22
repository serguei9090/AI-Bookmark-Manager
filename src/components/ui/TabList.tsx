import type { KeyboardEvent, ReactNode } from "react";
import { useId, useRef } from "react";

export type TabListItem<T extends string = string> = Readonly<{
	id: T;
	label: ReactNode;
	disabled?: boolean;
	className?: string;
	activeClassName?: string;
	inactiveClassName?: string;
}>;

export type TabListProps<T extends string = string> = Readonly<{
	ariaLabel: string;
	tabs: readonly TabListItem<T>[];
	activeTab: T;
	onChange: (nextTab: T) => void;
	className?: string;
	tabClassName?: string;
	activeTabClassName?: string;
	inactiveTabClassName?: string;
	panelClassName?: string;
	children?: ReactNode;
}>;

function getEnabledTabIndices<T extends string>(
	tabs: readonly TabListItem<T>[],
): number[] {
	const indices: number[] = [];
	for (let i = 0; i < tabs.length; i++) {
		if (!tabs[i].disabled) {
			indices.push(i);
		}
	}
	return indices;
}

export function getNextTabIndex<T extends string>(
	tabs: readonly TabListItem<T>[],
	currentIndex: number,
	key: string,
): number {
	const enabled = getEnabledTabIndices(tabs);
	if (enabled.length === 0) {
		return -1;
	}

	if (key === "Home") {
		return enabled[0];
	}

	if (key === "End") {
		return enabled[enabled.length - 1];
	}

	const pos = enabled.indexOf(currentIndex);
	if (key === "ArrowRight") {
		if (pos === -1) {
			return enabled[0];
		}
		return enabled[(pos + 1) % enabled.length];
	}

	if (key === "ArrowLeft") {
		if (pos === -1) {
			return enabled[enabled.length - 1];
		}
		return enabled[(pos - 1 + enabled.length) % enabled.length];
	}

	return -1;
}

function resolveTabClassName<T extends string>(
	tab: TabListItem<T>,
	isSelected: boolean,
	tabClassName: string,
	activeTabClassName: string,
	inactiveTabClassName: string,
): string {
	const base = tab.className ?? tabClassName;
	const stateClass = isSelected
		? (tab.activeClassName ?? activeTabClassName)
		: (tab.inactiveClassName ?? inactiveTabClassName);
	return `${base} ${stateClass}`.trim();
}

export function TabList<T extends string>({
	ariaLabel,
	tabs,
	activeTab,
	onChange,
	className = "",
	tabClassName = "",
	activeTabClassName = "",
	inactiveTabClassName = "",
	panelClassName = "",
	children,
}: TabListProps<T>) {
	const baseId = useId();
	const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

	const handleTabKeyDown = (
		event: KeyboardEvent<HTMLButtonElement>,
		index: number,
	) => {
		const nextIndex = getNextTabIndex(tabs, index, event.key);
		if (nextIndex === -1) {
			return;
		}
		event.preventDefault();
		const nextTab = tabs[nextIndex];
		if (!nextTab) {
			return;
		}
		onChange(nextTab.id);
		tabRefs.current[nextIndex]?.focus();
	};

	const activeTabId = `${baseId}-tab-${activeTab}`;
	const activePanelId = `${baseId}-panel-${activeTab}`;

	return (
		<>
			<div role="tablist" aria-label={ariaLabel} className={className}>
				{tabs.map((tab, index) => {
					const isSelected = tab.id === activeTab;
					const tabId = `${baseId}-tab-${tab.id}`;
					const panelId = `${baseId}-panel-${tab.id}`;

					return (
						<button
							key={tab.id}
							ref={(el) => {
								tabRefs.current[index] = el;
							}}
							id={tabId}
							type="button"
							role="tab"
							aria-selected={isSelected}
							aria-controls={panelId}
							disabled={tab.disabled}
							tabIndex={isSelected ? 0 : -1}
							onClick={() => onChange(tab.id)}
							onKeyDown={(event) => handleTabKeyDown(event, index)}
							className={resolveTabClassName(
								tab,
								isSelected,
								tabClassName,
								activeTabClassName,
								inactiveTabClassName,
							)}
						>
							{tab.label}
						</button>
					);
				})}
			</div>

			{children !== undefined && (
				<div
					id={activePanelId}
					role="tabpanel"
					aria-labelledby={activeTabId}
					className={panelClassName}
				>
					{children}
				</div>
			)}
		</>
	);
}
