import { cn } from "../../lib/utils";

export interface SegmentedOption<T extends string> {
	value: T;
	label: string;
}

/** A row of exclusive choices, for ranges and groupings that change what a page shows. */
export function Segmented<T extends string>({
	label,
	value,
	onChange,
	options,
	className,
}: {
	label: string;
	value: T;
	onChange: (value: T) => void;
	options: readonly SegmentedOption<T>[];
	className?: string;
}) {
	return (
		<fieldset
			className={cn(
				"inline-flex h-8 shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5 text-xs",
				className,
			)}
		>
			<legend className="sr-only">{label}</legend>
			{options.map((o) => (
				<button
					key={o.value}
					type="button"
					aria-pressed={value === o.value}
					onClick={() => onChange(o.value)}
					className={cn(
						"h-full rounded-[5px] px-2.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
						value === o.value
							? "bg-card text-foreground shadow-xs ring-1 ring-foreground/10"
							: "text-muted-foreground hover:text-foreground",
					)}
				>
					{o.label}
				</button>
			))}
		</fieldset>
	);
}
