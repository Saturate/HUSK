import { Component, type ReactNode } from "react";
import { useLocation } from "react-router";
import { Button } from "./ui/button";

interface BoundaryProps {
	page: string;
	children: ReactNode;
}

class Boundary extends Component<BoundaryProps, { error: Error | null }> {
	state: { error: Error | null } = { error: null };

	static getDerivedStateFromError(error: Error) {
		return { error };
	}

	componentDidUpdate(previous: BoundaryProps) {
		if (previous.page !== this.props.page && this.state.error) this.setState({ error: null });
	}

	render() {
		const { error } = this.state;
		if (!error) return this.props.children;
		return (
			<div role="alert" className="space-y-3 p-6 text-sm">
				<p className="font-medium">This page could not be shown.</p>
				<p className="font-mono text-xs text-muted-foreground">{error.message}</p>
				<Button variant="outline" size="sm" onClick={() => this.setState({ error: null })}>
					Try again
				</Button>
			</div>
		);
	}
}

/** Keeps the navigation usable when a page fails to render; opening another page clears it. */
export function RouteErrorBoundary({ children }: { children: ReactNode }) {
	return <Boundary page={useLocation().pathname}>{children}</Boundary>;
}
