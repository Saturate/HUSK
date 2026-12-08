import { getDb } from "./db.js";
import type { OtlpKeyValue, OtlpMetricsRequest } from "./otlp-protobuf.js";
import { flattenAttributes } from "./otlp-protobuf.js";

function nanoToIso(nano: string | undefined): string | null {
	if (!nano || nano === "0") return null;
	try {
		return new Date(Number(BigInt(nano) / 1_000_000n)).toISOString();
	} catch {
		return null;
	}
}

interface Point {
	kind: "sum" | "gauge" | "histogram";
	attributes: OtlpKeyValue[];
	startTimeUnixNano?: string;
	timeUnixNano?: string;
	value: number | null;
	count: number | null;
}

/** Store every data point as-is; aggregation happens at query time. */
export function storeMetricsRequest(req: OtlpMetricsRequest, apiKeyId: string): number {
	const db = getDb();
	const insert = db.query(
		`INSERT INTO otel_metric_points (id, dedupe_key, api_key_id, session_id, name, unit, point_kind,
			value, count, start_time, time, attributes, resource)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(dedupe_key) DO NOTHING`,
	);

	let stored = 0;
	db.transaction(() => {
		for (const rm of req.resourceMetrics) {
			const resource = JSON.stringify(flattenAttributes(rm.resource?.attributes));
			for (const sm of rm.scopeMetrics) {
				for (const metric of sm.metrics) {
					const points: Point[] = [
						...(metric.sum?.dataPoints ?? []).map((dp) => ({
							kind: "sum" as const,
							...dp,
							value: dp.asDouble ?? (dp.asInt !== undefined ? Number(dp.asInt) : null),
							count: null,
						})),
						...(metric.gauge?.dataPoints ?? []).map((dp) => ({
							kind: "gauge" as const,
							...dp,
							value: dp.asDouble ?? (dp.asInt !== undefined ? Number(dp.asInt) : null),
							count: null,
						})),
						...(metric.histogram?.dataPoints ?? []).map((dp) => ({
							kind: "histogram" as const,
							...dp,
							value: dp.sum ?? null,
							count: dp.count !== undefined ? Number(dp.count) : null,
						})),
					];

					for (const point of points) {
						const time = nanoToIso(point.timeUnixNano) ?? new Date().toISOString();
						const start = nanoToIso(point.startTimeUnixNano);
						const attrs = flattenAttributes(point.attributes);
						const attrsJson = JSON.stringify(attrs);
						const sessionId = attrs["session.id"];
						// A point without a timestamp gets "now" as its time, but must not
						// get a fresh dedupe key on every replay.
						const keyTime = point.timeUnixNano ?? "none";
						const dedupeKey = new Bun.CryptoHasher("sha256")
							.update(`${apiKeyId}|${metric.name}|${point.kind}|${start}|${keyTime}|${attrsJson}`)
							.digest("hex");
						const result = insert.run(
							crypto.randomUUID(),
							dedupeKey,
							apiKeyId,
							typeof sessionId === "string" ? sessionId : null,
							metric.name,
							metric.unit ?? null,
							point.kind,
							point.value,
							point.count,
							start,
							time,
							attrsJson,
							resource,
						);
						stored += result.changes;
					}
				}
			}
		}
	})();
	return stored;
}
