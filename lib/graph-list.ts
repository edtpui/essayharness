import { GRAPH_NODE_KINDS, type GraphNode, type GraphNodeKind } from "./types";

/** The graph's nodes as lists, one per kind, sorted by name. `matches` keeps only what Find found. */
export function groupNodes(nodes: GraphNode[], matches: Set<string> | null): { kind: GraphNodeKind; nodes: GraphNode[] }[] {
	return GRAPH_NODE_KINDS.map((kind) => ({
		kind,
		nodes: nodes.filter((n) => n.kind === kind && (!matches || matches.has(n.id))).sort((a, b) => a.label.localeCompare(b.label)),
	})).filter((group) => group.nodes.length > 0);
}
