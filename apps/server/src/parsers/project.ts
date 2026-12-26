import type { RawEvent } from "../raw-archive.js";

/** The git remote, or the working folder's name for sessions outside a repo with one. */
export function projectName(project: RawEvent["project"]): string | null {
	if (project?.git_remote) return project.git_remote;
	const folder = project?.cwd?.split(/[\\/]/).filter(Boolean).pop();
	return folder || null;
}
