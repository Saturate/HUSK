import { useAuth } from "@/auth-context";
import { TracingPage } from "@husk/ui/pages/tracing";

export function WebTracingPage() {
	const { isAdmin } = useAuth();
	return <TracingPage canSeeAll={isAdmin} />;
}
