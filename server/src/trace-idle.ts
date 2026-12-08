import { getLogger } from "@logtape/logtape";
import { getTelemetryProviderOrNull, idleCutoff } from "./telemetry.js";

const log = getLogger(["husk", "trace-idle"]);
const SWEEP_INTERVAL_MS = 60_000;

let sweepInterval: ReturnType<typeof setInterval> | null = null;

/**
 * Session logs never say a session ended, so traces end once they go quiet
 * (TRACE_IDLE_MS). Ingest re-applies the rule per trace; this sweep catches
 * the ones that simply stopped receiving data.
 */
export async function endIdleTraces(): Promise<number> {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return 0;
	const ended = await provider.endIdleTraces(idleCutoff());
	if (ended > 0) log.info("Ended {count} idle traces", { count: ended });
	return ended;
}

export function initTraceIdleSweeper(): void {
	const sweep = () =>
		endIdleTraces().catch((err: unknown) => {
			log.error("Idle trace sweep failed: {error}", {
				error: err instanceof Error ? err.message : String(err),
			});
		});
	sweep();
	sweepInterval = setInterval(sweep, SWEEP_INTERVAL_MS);
}

export function stopTraceIdleSweeper(): void {
	if (sweepInterval) {
		clearInterval(sweepInterval);
		sweepInterval = null;
	}
}
