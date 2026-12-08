import { execFileSync } from "node:child_process";
import { z } from "zod";
import { paths } from "./paths.js";

/** Output of `husk-collector claude-settings`; the rules live in the collector. */
const planSchema = z.object({
	changes: z.array(z.string()),
	other_endpoint: z.string().nullable(),
	short_retention: z.number().nullable(),
	path: z.string(),
	applied: z.boolean(),
	backup: z.string().nullable(),
});
export type ClaudeSettingsPlan = z.infer<typeof planSchema>;

export interface ClaudeSettingsChoices {
	replaceEndpoint: boolean;
	keepTranscripts: boolean;
}

export const LONG_RETENTION_DAYS = 3650;

export function claudeSettings(
	choices: ClaudeSettingsChoices,
	apply = false,
	collector = paths.collector,
): ClaudeSettingsPlan {
	const args = ["claude-settings"];
	if (apply) args.push("--apply");
	if (choices.replaceEndpoint) args.push("--replace-endpoint");
	if (choices.keepTranscripts) args.push("--keep-transcripts");
	const out = execFileSync(collector, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
	return planSchema.parse(JSON.parse(out));
}
