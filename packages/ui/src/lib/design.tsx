import { type ReactNode, createContext, useContext, useState } from "react";

/**
 * Two UI directions built side by side so they can be compared on real data
 * (spec: ui-redesign). "new": Chat/Timeline/Tree session view and SVG charts.
 * "july": Grouped/Timeline/Flamechart session view and canvas charts.
 */
export type Design = "new" | "july";

const STORAGE_KEY = "husk-design";

function readStored(): Design {
	try {
		return localStorage.getItem(STORAGE_KEY) === "july" ? "july" : "new";
	} catch {
		return "new";
	}
}

const DesignContext = createContext<{ design: Design; setDesign: (d: Design) => void }>({
	design: "new",
	setDesign: () => {},
});

export function DesignProvider({ children }: { children: ReactNode }) {
	const [design, setDesignState] = useState<Design>(readStored);
	const setDesign = (d: Design) => {
		setDesignState(d);
		try {
			localStorage.setItem(STORAGE_KEY, d);
		} catch {
			// Private windows: the choice lasts for this page only.
		}
	};
	return <DesignContext.Provider value={{ design, setDesign }}>{children}</DesignContext.Provider>;
}

export function useDesign() {
	return useContext(DesignContext);
}
