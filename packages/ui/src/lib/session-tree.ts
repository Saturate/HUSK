import type { SessionEvent } from "@husk/contracts";

export interface TreeNode {
	event: SessionEvent;
	children: TreeNode[];
}

/**
 * Spans nested by parent. Main-thread turns carry no parent, so each goes
 * under the latest prompt before it; that makes a prompt the root of the work
 * it started.
 */
export function buildSessionTree(events: SessionEvent[]): TreeNode[] {
	const nodes = new Map(events.map((e) => [e.span_id, { event: e, children: [] as TreeNode[] }]));
	const roots: TreeNode[] = [];
	let prompt: TreeNode | null = null;
	for (const e of events) {
		const node = nodes.get(e.span_id);
		if (!node) continue;
		const parent = e.parent_span_id ? nodes.get(e.parent_span_id) : undefined;
		if (parent) parent.children.push(node);
		else if (e.kind === "prompt") {
			roots.push(node);
			prompt = node;
		} else if (prompt) prompt.children.push(node);
		else roots.push(node);
	}
	return roots;
}

/** Cost of a node and everything under it. */
export function subtreeCost(node: TreeNode): number {
	return node.children.reduce((sum, c) => sum + subtreeCost(c), node.event.cost_usd ?? 0);
}
