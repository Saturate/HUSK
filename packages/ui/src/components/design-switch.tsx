import { type Design, useDesign } from "../lib/design";

const OPTIONS: { value: Design; label: string; hint: string }[] = [
	{ value: "new", label: "New", hint: "Chat, Timeline and Tree session views; SVG charts" },
	{
		value: "july",
		label: "July",
		hint: "Grouped, Timeline and Flamechart session views; canvas charts",
	},
];

/** Pick between the two UI directions being compared (stored per browser). */
export function DesignSwitch() {
	const { design, setDesign } = useDesign();
	return (
		<fieldset className="grid gap-3 sm:grid-cols-2">
			<legend className="sr-only">Interface design</legend>
			{OPTIONS.map((o) => (
				<label
					key={o.value}
					className={`cursor-pointer rounded-lg border p-4 text-sm ${design === o.value ? "border-primary" : "border-border"}`}
				>
					<input
						type="radio"
						name="design"
						value={o.value}
						checked={design === o.value}
						onChange={() => setDesign(o.value)}
						className="mr-2"
					/>
					<span className="font-medium">{o.label}</span>
					<span className="mt-1 block text-xs text-muted-foreground">{o.hint}</span>
				</label>
			))}
		</fieldset>
	);
}
