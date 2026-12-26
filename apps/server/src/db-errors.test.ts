import { describe, expect, test } from "bun:test";
import { isTransientDbError } from "./db-errors.js";

describe("isTransientDbError", () => {
	test("retries lock contention and dropped connections", () => {
		expect(isTransientDbError(new Error("database is locked"))).toBe(true);
		expect(isTransientDbError(Object.assign(new Error("x"), { code: "SQLITE_BUSY" }))).toBe(true);
		expect(isTransientDbError(Object.assign(new Error("x"), { code: "08006" }))).toBe(true);
		expect(isTransientDbError(Object.assign(new Error("x"), { code: "40P01" }))).toBe(true);
		expect(isTransientDbError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
		// postgres.js 3.x: write CONNECTION_CLOSED host:port
		for (const code of [
			"CONNECTION_CLOSED",
			"CONNECTION_ENDED",
			"CONNECTION_DESTROYED",
			"CONNECT_TIMEOUT",
		]) {
			const err = Object.assign(new Error(`write ${code} localhost:5432`), { code });
			expect(isTransientDbError(err)).toBe(true);
		}
	});

	test("does not retry errors caused by the record itself", () => {
		expect(isTransientDbError(Object.assign(new Error("bad"), { code: "22P02" }))).toBe(false);
		expect(isTransientDbError(Object.assign(new Error("x"), { code: "22003" }))).toBe(false);
		expect(isTransientDbError(new RangeError("Invalid time value"))).toBe(false);
		expect(isTransientDbError("weird")).toBe(false);
	});
});
