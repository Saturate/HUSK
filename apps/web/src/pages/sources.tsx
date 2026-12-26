import { useAuth } from "@/auth-context";
import { SourcesPage } from "@husk/ui/pages/sources";

export function WebSourcesPage() {
	const { isAdmin } = useAuth();
	return <SourcesPage canSeeAll={isAdmin} />;
}
