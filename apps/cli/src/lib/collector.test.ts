import { describe, expect, test } from "bun:test";
import { collectorLaunchdPlist, collectorSystemdUnit } from "./collector.js";
import { paths } from "./paths.js";

describe("collector service files", () => {
	test("launchd runs the collector daemon with HUSK_HOME pinned and restarts it", () => {
		const plist = collectorLaunchdPlist();
		expect(plist).toContain("<string>io.husk.collector</string>");
		expect(plist).toContain(`<string>${paths.collector}</string>\n\t\t<string>run</string>`);
		expect(plist).toContain(`<key>HUSK_HOME</key>\n\t\t<string>${paths.home}</string>`);
		expect(plist).toContain("<key>KeepAlive</key>\n\t<true/>");
		expect(plist).toContain(`<string>${paths.collectorLog}</string>`);
	});

	test("both keep the shell's agent folders, which login services don't inherit", () => {
		const env = { CODEX_HOME: "/data/my codex", UNRELATED: "x" };
		expect(collectorLaunchdPlist(env)).toContain(
			"<key>CODEX_HOME</key>\n\t\t<string>/data/my codex</string>",
		);
		expect(collectorSystemdUnit(env)).toContain('Environment="CODEX_HOME=/data/my codex"');
		expect(collectorLaunchdPlist(env)).not.toContain("UNRELATED");
	});

	test("systemd runs the same command and restarts on failure", () => {
		const unit = collectorSystemdUnit();
		expect(unit).toContain(`ExecStart=${paths.collector} run`);
		expect(unit).toContain(`Environment="HUSK_HOME=${paths.home}"`);
		expect(unit).toContain("Restart=on-failure");
	});
});
