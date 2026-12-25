import type { InstalledSkill, SkillFinding } from "@husk/contracts";

const MAX_LINES = 500;
const MAX_DESCRIPTION_CHARS = 1024;
const OVERLAP_THRESHOLD = 0.4;
const MIN_WORD_CHARS = 4;
const MAX_COMPARED_SKILLS = 300;
const MAX_COMPARED_CHARS = 2 * MAX_DESCRIPTION_CHARS;
const TRIGGER_WORDS = /\b(use|when|whenever|trigger|triggers|before|after|asked|asks)\b/i;
const FILLER = new Set([
	"when",
	"whenever",
	"with",
	"this",
	"that",
	"skill",
	"used",
	"from",
	"user",
	"asks",
	"asked",
	"into",
	"even",
	"your",
	"their",
	"them",
	"also",
	"about",
	"using",
	"triggers",
]);

function words(description: string): Set<string> {
	const found = description.toLowerCase().match(/[a-z][a-z-]+/g) ?? [];
	return new Set(found.filter((w) => w.length >= MIN_WORD_CHARS && !FILLER.has(w)));
}

function similarity(a: Set<string>, b: Set<string>): number {
	const shared = [...a].filter((w) => b.has(w)).length;
	const total = a.size + b.size - shared;
	return total === 0 ? 0 : shared / total;
}

export function lintSkills(skills: InstalledSkill[]): Map<string, SkillFinding[]> {
	const vocabularies = skills
		.slice(0, MAX_COMPARED_SKILLS)
		.map((s) => ({ name: s.name, words: words(s.description.slice(0, MAX_COMPARED_CHARS)) }));
	return new Map(
		skills.map((skill, i) => {
			const findings: SkillFinding[] = [];
			const description = skill.description.trim();
			if (!description) {
				findings.push({
					rule: "no-description",
					message: "No description, so agents can't tell when to use it",
				});
			} else if (!TRIGGER_WORDS.test(description)) {
				findings.push({
					rule: "no-trigger",
					message: "The description doesn't say when to use it",
				});
			}
			if (description.length > MAX_DESCRIPTION_CHARS) {
				findings.push({
					rule: "long-description",
					message: `Description is ${description.length} characters, over the ${MAX_DESCRIPTION_CHARS} limit`,
				});
			}
			if (skill.lines > MAX_LINES) {
				findings.push({
					rule: "too-long",
					message: `${skill.lines} lines, over the recommended ${MAX_LINES}`,
				});
			}
			if (skill.broken_links.length > 0) {
				findings.push({
					rule: "broken-link",
					message: `Links to missing files: ${skill.broken_links.join(", ")}`,
				});
			}
			const own = vocabularies[i]?.words ?? new Set<string>();
			const similar = vocabularies.filter(
				(v, j) => j !== i && similarity(own, v.words) >= OVERLAP_THRESHOLD,
			);
			if (similar.length > 0) {
				findings.push({
					rule: "overlap",
					message: `Description is close to ${similar.map((s) => s.name).join(", ")}`,
				});
			}
			return [skill.name, findings];
		}),
	);
}
