/**
 * Minimal decoder for OTLP/HTTP protobuf requests (logs and metrics).
 *
 * Claude Code, Codex and the collector's relay send `http/protobuf` by default.
 * The output matches the OTLP/JSON encoding (int64 as decimal strings, IDs as
 * hex), so the JSON and protobuf paths share one converter.
 *
 * Field numbers follow opentelemetry-proto v1 (common, resource, logs, metrics).
 */

export type OtlpAnyValue = {
	stringValue?: string;
	boolValue?: boolean;
	intValue?: string;
	doubleValue?: number;
	bytesValue?: string;
	arrayValue?: { values: OtlpAnyValue[] };
	kvlistValue?: { values: OtlpKeyValue[] };
};

export interface OtlpKeyValue {
	key: string;
	value: OtlpAnyValue;
}

export interface OtlpResource {
	attributes: OtlpKeyValue[];
}

export interface OtlpScope {
	name?: string;
	version?: string;
}

export interface OtlpLogRecord {
	timeUnixNano?: string;
	observedTimeUnixNano?: string;
	severityNumber?: number;
	severityText?: string;
	body?: OtlpAnyValue;
	attributes: OtlpKeyValue[];
	traceId?: string;
	spanId?: string;
	eventName?: string;
}

export interface OtlpLogsRequest {
	resourceLogs: Array<{
		resource?: OtlpResource;
		scopeLogs: Array<{ scope?: OtlpScope; logRecords: OtlpLogRecord[] }>;
	}>;
}

export interface OtlpNumberDataPoint {
	attributes: OtlpKeyValue[];
	startTimeUnixNano?: string;
	timeUnixNano?: string;
	asDouble?: number;
	asInt?: string;
}

export interface OtlpHistogramDataPoint {
	attributes: OtlpKeyValue[];
	startTimeUnixNano?: string;
	timeUnixNano?: string;
	count?: string;
	sum?: number;
}

export interface OtlpMetric {
	name: string;
	description?: string;
	unit?: string;
	gauge?: { dataPoints: OtlpNumberDataPoint[] };
	sum?: {
		dataPoints: OtlpNumberDataPoint[];
		aggregationTemporality?: number;
		isMonotonic?: boolean;
	};
	histogram?: { dataPoints: OtlpHistogramDataPoint[]; aggregationTemporality?: number };
}

export interface OtlpMetricsRequest {
	resourceMetrics: Array<{
		resource?: OtlpResource;
		scopeMetrics: Array<{ scope?: OtlpScope; metrics: OtlpMetric[] }>;
	}>;
}

// --- Element budget ---

/**
 * Upper bound on decoded objects (records, attributes, values, data points)
 * per request. A real export batch holds a few hundred records with tens of
 * attributes each; without a bound, a body of empty 2-byte entries turns a
 * few MB into hundreds of MB of objects.
 */
export const MAX_DECODED_ELEMENTS = 100_000;
let budget = 0;

function spend(): void {
	budget--;
	if (budget < 0) throw new Error(`OTLP payload has more than ${MAX_DECODED_ELEMENTS} elements`);
}

// --- Wire reader ---

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_LEN = 2;
const WIRE_FIXED32 = 5;

class Reader {
	private pos = 0;
	private readonly view: DataView;

	constructor(private readonly buf: Uint8Array) {
		this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	}

	get done(): boolean {
		return this.pos >= this.buf.length;
	}

	varint(): bigint {
		let result = 0n;
		let shift = 0n;
		for (;;) {
			if (this.pos >= this.buf.length) throw new Error("Truncated varint");
			const byte = this.buf[this.pos++] ?? 0;
			result |= BigInt(byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) return result;
			shift += 7n;
			if (shift > 63n) throw new Error("Varint too long");
		}
	}

	tag(): { field: number; wire: number } {
		const t = Number(this.varint());
		return { field: t >>> 3, wire: t & 7 };
	}

	fixed64(): bigint {
		this.need(8);
		const v = this.view.getBigUint64(this.pos, true);
		this.pos += 8;
		return v;
	}

	double(): number {
		this.need(8);
		const v = this.view.getFloat64(this.pos, true);
		this.pos += 8;
		return v;
	}

	bytes(): Uint8Array {
		const len = Number(this.varint());
		this.need(len);
		const out = this.buf.subarray(this.pos, this.pos + len);
		this.pos += len;
		return out;
	}

	string(): string {
		return new TextDecoder().decode(this.bytes());
	}

	skip(wire: number): void {
		switch (wire) {
			case WIRE_VARINT:
				this.varint();
				return;
			case WIRE_FIXED64:
				this.need(8);
				this.pos += 8;
				return;
			case WIRE_LEN:
				this.bytes();
				return;
			case WIRE_FIXED32:
				this.need(4);
				this.pos += 4;
				return;
			default:
				throw new Error(`Unsupported wire type ${wire}`);
		}
	}

	private need(n: number): void {
		if (this.pos + n > this.buf.length) throw new Error("Truncated message");
	}
}

function toHex(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("hex");
}

/** int64 fields arrive as two's complement varints. */
function int64String(v: bigint): string {
	return BigInt.asIntN(64, v).toString();
}

function readMessage(
	buf: Uint8Array,
	onField: (field: number, wire: number, r: Reader) => boolean,
) {
	const r = new Reader(buf);
	while (!r.done) {
		const { field, wire } = r.tag();
		if (!onField(field, wire, r)) r.skip(wire);
	}
}

// --- Common ---

function decodeAnyValue(buf: Uint8Array): OtlpAnyValue {
	spend();
	const out: OtlpAnyValue = {};
	readMessage(buf, (field, wire, r) => {
		if (field === 1 && wire === WIRE_LEN) out.stringValue = r.string();
		else if (field === 2 && wire === WIRE_VARINT) out.boolValue = r.varint() !== 0n;
		else if (field === 3 && wire === WIRE_VARINT) out.intValue = int64String(r.varint());
		else if (field === 4 && wire === WIRE_FIXED64) out.doubleValue = r.double();
		else if (field === 5 && wire === WIRE_LEN) {
			const values: OtlpAnyValue[] = [];
			readMessage(r.bytes(), (f, w, rr) => {
				if (f === 1 && w === WIRE_LEN) {
					values.push(decodeAnyValue(rr.bytes()));
					return true;
				}
				return false;
			});
			out.arrayValue = { values };
		} else if (field === 6 && wire === WIRE_LEN) {
			const values: OtlpKeyValue[] = [];
			readMessage(r.bytes(), (f, w, rr) => {
				if (f === 1 && w === WIRE_LEN) {
					values.push(decodeKeyValue(rr.bytes()));
					return true;
				}
				return false;
			});
			out.kvlistValue = { values };
		} else if (field === 7 && wire === WIRE_LEN) out.bytesValue = toHex(r.bytes());
		else return false;
		return true;
	});
	return out;
}

function decodeKeyValue(buf: Uint8Array): OtlpKeyValue {
	spend();
	const kv: OtlpKeyValue = { key: "", value: {} };
	readMessage(buf, (field, wire, r) => {
		if (field === 1 && wire === WIRE_LEN) kv.key = r.string();
		else if (field === 2 && wire === WIRE_LEN) kv.value = decodeAnyValue(r.bytes());
		else return false;
		return true;
	});
	return kv;
}

function decodeResource(buf: Uint8Array): OtlpResource {
	const res: OtlpResource = { attributes: [] };
	readMessage(buf, (field, wire, r) => {
		if (field === 1 && wire === WIRE_LEN) {
			res.attributes.push(decodeKeyValue(r.bytes()));
			return true;
		}
		return false;
	});
	return res;
}

function decodeScope(buf: Uint8Array): OtlpScope {
	const scope: OtlpScope = {};
	readMessage(buf, (field, wire, r) => {
		if (field === 1 && wire === WIRE_LEN) scope.name = r.string();
		else if (field === 2 && wire === WIRE_LEN) scope.version = r.string();
		else return false;
		return true;
	});
	return scope;
}

// --- Logs ---

function decodeLogRecord(buf: Uint8Array): OtlpLogRecord {
	spend();
	const rec: OtlpLogRecord = { attributes: [] };
	readMessage(buf, (field, wire, r) => {
		if (field === 1 && wire === WIRE_FIXED64) rec.timeUnixNano = r.fixed64().toString();
		else if (field === 11 && wire === WIRE_FIXED64)
			rec.observedTimeUnixNano = r.fixed64().toString();
		else if (field === 2 && wire === WIRE_VARINT) rec.severityNumber = Number(r.varint());
		else if (field === 3 && wire === WIRE_LEN) rec.severityText = r.string();
		else if (field === 5 && wire === WIRE_LEN) rec.body = decodeAnyValue(r.bytes());
		else if (field === 6 && wire === WIRE_LEN) rec.attributes.push(decodeKeyValue(r.bytes()));
		else if (field === 9 && wire === WIRE_LEN) rec.traceId = toHex(r.bytes());
		else if (field === 10 && wire === WIRE_LEN) rec.spanId = toHex(r.bytes());
		else if (field === 12 && wire === WIRE_LEN) rec.eventName = r.string();
		else return false;
		return true;
	});
	return rec;
}

export function decodeLogsRequest(buf: Uint8Array): OtlpLogsRequest {
	budget = MAX_DECODED_ELEMENTS;
	const out: OtlpLogsRequest = { resourceLogs: [] };
	readMessage(buf, (field, wire, r) => {
		if (field !== 1 || wire !== WIRE_LEN) return false;
		spend();
		const rl: OtlpLogsRequest["resourceLogs"][number] = { scopeLogs: [] };
		readMessage(r.bytes(), (f, w, rr) => {
			if (f === 1 && w === WIRE_LEN) rl.resource = decodeResource(rr.bytes());
			else if (f === 2 && w === WIRE_LEN) {
				spend();
				const sl: { scope?: OtlpScope; logRecords: OtlpLogRecord[] } = { logRecords: [] };
				readMessage(rr.bytes(), (f2, w2, r2) => {
					if (f2 === 1 && w2 === WIRE_LEN) sl.scope = decodeScope(r2.bytes());
					else if (f2 === 2 && w2 === WIRE_LEN) sl.logRecords.push(decodeLogRecord(r2.bytes()));
					else return false;
					return true;
				});
				rl.scopeLogs.push(sl);
			} else return false;
			return true;
		});
		out.resourceLogs.push(rl);
		return true;
	});
	return out;
}

// --- Metrics ---

function decodeNumberDataPoint(buf: Uint8Array): OtlpNumberDataPoint {
	spend();
	const dp: OtlpNumberDataPoint = { attributes: [] };
	readMessage(buf, (field, wire, r) => {
		if (field === 7 && wire === WIRE_LEN) dp.attributes.push(decodeKeyValue(r.bytes()));
		else if (field === 2 && wire === WIRE_FIXED64) dp.startTimeUnixNano = r.fixed64().toString();
		else if (field === 3 && wire === WIRE_FIXED64) dp.timeUnixNano = r.fixed64().toString();
		else if (field === 4 && wire === WIRE_FIXED64) dp.asDouble = r.double();
		else if (field === 6 && wire === WIRE_FIXED64) dp.asInt = int64String(r.fixed64());
		else return false;
		return true;
	});
	return dp;
}

function decodeHistogramDataPoint(buf: Uint8Array): OtlpHistogramDataPoint {
	spend();
	const dp: OtlpHistogramDataPoint = { attributes: [] };
	readMessage(buf, (field, wire, r) => {
		if (field === 9 && wire === WIRE_LEN) dp.attributes.push(decodeKeyValue(r.bytes()));
		else if (field === 2 && wire === WIRE_FIXED64) dp.startTimeUnixNano = r.fixed64().toString();
		else if (field === 3 && wire === WIRE_FIXED64) dp.timeUnixNano = r.fixed64().toString();
		else if (field === 4 && wire === WIRE_FIXED64) dp.count = r.fixed64().toString();
		else if (field === 5 && wire === WIRE_FIXED64) dp.sum = r.double();
		else return false;
		return true;
	});
	return dp;
}

function decodeNumberPoints(buf: Uint8Array): {
	dataPoints: OtlpNumberDataPoint[];
	aggregationTemporality?: number;
	isMonotonic?: boolean;
} {
	const out: {
		dataPoints: OtlpNumberDataPoint[];
		aggregationTemporality?: number;
		isMonotonic?: boolean;
	} = { dataPoints: [] };
	readMessage(buf, (field, wire, r) => {
		if (field === 1 && wire === WIRE_LEN) out.dataPoints.push(decodeNumberDataPoint(r.bytes()));
		else if (field === 2 && wire === WIRE_VARINT) out.aggregationTemporality = Number(r.varint());
		else if (field === 3 && wire === WIRE_VARINT) out.isMonotonic = r.varint() !== 0n;
		else return false;
		return true;
	});
	return out;
}

function decodeMetric(buf: Uint8Array): OtlpMetric {
	spend();
	const m: OtlpMetric = { name: "" };
	readMessage(buf, (field, wire, r) => {
		if (field === 1 && wire === WIRE_LEN) m.name = r.string();
		else if (field === 2 && wire === WIRE_LEN) m.description = r.string();
		else if (field === 3 && wire === WIRE_LEN) m.unit = r.string();
		else if (field === 5 && wire === WIRE_LEN)
			m.gauge = { dataPoints: decodeNumberPoints(r.bytes()).dataPoints };
		else if (field === 7 && wire === WIRE_LEN) m.sum = decodeNumberPoints(r.bytes());
		else if (field === 9 && wire === WIRE_LEN) {
			const h: NonNullable<OtlpMetric["histogram"]> = { dataPoints: [] };
			readMessage(r.bytes(), (f, w, rr) => {
				if (f === 1 && w === WIRE_LEN) h.dataPoints.push(decodeHistogramDataPoint(rr.bytes()));
				else if (f === 2 && w === WIRE_VARINT) h.aggregationTemporality = Number(rr.varint());
				else return false;
				return true;
			});
			m.histogram = h;
		} else return false;
		return true;
	});
	return m;
}

export function decodeMetricsRequest(buf: Uint8Array): OtlpMetricsRequest {
	budget = MAX_DECODED_ELEMENTS;
	const out: OtlpMetricsRequest = { resourceMetrics: [] };
	readMessage(buf, (field, wire, r) => {
		if (field !== 1 || wire !== WIRE_LEN) return false;
		spend();
		const rm: OtlpMetricsRequest["resourceMetrics"][number] = { scopeMetrics: [] };
		readMessage(r.bytes(), (f, w, rr) => {
			if (f === 1 && w === WIRE_LEN) rm.resource = decodeResource(rr.bytes());
			else if (f === 2 && w === WIRE_LEN) {
				spend();
				const sm: { scope?: OtlpScope; metrics: OtlpMetric[] } = { metrics: [] };
				readMessage(rr.bytes(), (f2, w2, r2) => {
					if (f2 === 1 && w2 === WIRE_LEN) sm.scope = decodeScope(r2.bytes());
					else if (f2 === 2 && w2 === WIRE_LEN) sm.metrics.push(decodeMetric(r2.bytes()));
					else return false;
					return true;
				});
				rm.scopeMetrics.push(sm);
			} else return false;
			return true;
		});
		out.resourceMetrics.push(rm);
		return true;
	});
	return out;
}

// --- Traces ---

export interface OtlpSpan {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	kind: number;
	startTimeUnixNano: string;
	endTimeUnixNano?: string;
	status?: { code?: number; message?: string };
	attributes: OtlpKeyValue[];
}

export interface OtlpTracesRequest {
	resourceSpans: Array<{
		resource?: OtlpResource;
		scopeSpans: Array<{ scope?: OtlpScope; spans: OtlpSpan[] }>;
	}>;
}

function decodeSpan(buf: Uint8Array): OtlpSpan {
	spend();
	const span: OtlpSpan = {
		traceId: "",
		spanId: "",
		name: "",
		kind: 0,
		startTimeUnixNano: "0",
		attributes: [],
	};
	readMessage(buf, (field, wire, r) => {
		if (field === 1 && wire === WIRE_LEN) span.traceId = toHex(r.bytes());
		else if (field === 2 && wire === WIRE_LEN) span.spanId = toHex(r.bytes());
		else if (field === 4 && wire === WIRE_LEN) {
			const parent = r.bytes();
			if (parent.length > 0) span.parentSpanId = toHex(parent);
		} else if (field === 5 && wire === WIRE_LEN) span.name = r.string();
		else if (field === 6 && wire === WIRE_VARINT) span.kind = Number(r.varint());
		else if (field === 7 && wire === WIRE_FIXED64) span.startTimeUnixNano = r.fixed64().toString();
		else if (field === 8 && wire === WIRE_FIXED64) span.endTimeUnixNano = r.fixed64().toString();
		else if (field === 9 && wire === WIRE_LEN) span.attributes.push(decodeKeyValue(r.bytes()));
		else if (field === 15 && wire === WIRE_LEN) {
			const status: { code?: number; message?: string } = {};
			readMessage(r.bytes(), (f, w, rr) => {
				if (f === 2 && w === WIRE_LEN) status.message = rr.string();
				else if (f === 3 && w === WIRE_VARINT) status.code = Number(rr.varint());
				else return false;
				return true;
			});
			span.status = status;
		} else return false;
		return true;
	});
	return span;
}

export function decodeTracesRequest(buf: Uint8Array): OtlpTracesRequest {
	budget = MAX_DECODED_ELEMENTS;
	const out: OtlpTracesRequest = { resourceSpans: [] };
	readMessage(buf, (field, wire, r) => {
		if (field !== 1 || wire !== WIRE_LEN) return false;
		spend();
		const rs: OtlpTracesRequest["resourceSpans"][number] = { scopeSpans: [] };
		readMessage(r.bytes(), (f, w, rr) => {
			if (f === 1 && w === WIRE_LEN) rs.resource = decodeResource(rr.bytes());
			else if (f === 2 && w === WIRE_LEN) {
				spend();
				const ss: { scope?: OtlpScope; spans: OtlpSpan[] } = { spans: [] };
				readMessage(rr.bytes(), (f2, w2, r2) => {
					if (f2 === 1 && w2 === WIRE_LEN) ss.scope = decodeScope(r2.bytes());
					else if (f2 === 2 && w2 === WIRE_LEN) ss.spans.push(decodeSpan(r2.bytes()));
					else return false;
					return true;
				});
				rs.scopeSpans.push(ss);
			} else return false;
			return true;
		});
		out.resourceSpans.push(rs);
		return true;
	});
	return out;
}

/** Flatten OTLP attributes into plain values (int64 → number when it fits). */
export function flattenAttributes(attrs: OtlpKeyValue[] | undefined): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const { key, value } of attrs ?? []) out[key] = anyValueToJs(value);
	return out;
}

export function anyValueToJs(v: OtlpAnyValue | undefined): unknown {
	if (!v) return null;
	if (v.stringValue !== undefined) return v.stringValue;
	if (v.boolValue !== undefined) return v.boolValue;
	if (v.intValue !== undefined) {
		const n = Number(v.intValue);
		return Number.isSafeInteger(n) ? n : v.intValue;
	}
	if (v.doubleValue !== undefined) return v.doubleValue;
	if (v.bytesValue !== undefined) return v.bytesValue;
	if (v.arrayValue) return v.arrayValue.values.map(anyValueToJs);
	if (v.kvlistValue) return flattenAttributes(v.kvlistValue.values);
	return null;
}
