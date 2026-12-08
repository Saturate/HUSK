import { Button } from "@husk/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@husk/ui/components/ui/card";
import { Input } from "@husk/ui/components/ui/input";
import { Label } from "@husk/ui/components/ui/label";
import { listen } from "@tauri-apps/api/event";
import { type FormEvent, useEffect, useState } from "react";
import { type Settings, backend } from "./backend";

function errorText(err: unknown): string {
	return typeof err === "string" ? err : err instanceof Error ? err.message : "Could not connect.";
}

/** First run: run HUSK on this Mac, or connect to a HUSK server with an API key that may read and send data. */
export function SetupScreen({ onConnected }: { onConnected: (s: Settings) => void }) {
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [step, setStep] = useState<string | null>(null);

	useEffect(() => {
		const unlisten = listen<string>("setup-progress", (e) => setStep(e.payload));
		return () => {
			unlisten.then((stop) => stop());
		};
	}, []);

	async function handleLocal() {
		setBusy(true);
		setError(null);
		try {
			onConnected(await backend.setupLocal());
		} catch (err) {
			setError(errorText(err));
		} finally {
			setBusy(false);
			setStep(null);
		}
	}

	async function handleSubmit(e: FormEvent<HTMLFormElement>) {
		e.preventDefault();
		const form = new FormData(e.currentTarget);
		const url = form.get("url");
		const key = form.get("key");
		if (typeof url !== "string" || typeof key !== "string") return;
		setBusy(true);
		setError(null);
		try {
			onConnected(await backend.connect(url.trim(), key.trim()));
		} catch (err) {
			setError(errorText(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<main className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
			<div className="w-full max-w-md space-y-4">
				<Card>
					<CardHeader>
						<CardTitle>Run HUSK on this Mac</CardTitle>
					</CardHeader>
					<CardContent className="space-y-3 text-sm">
						<p className="text-muted-foreground">
							Installs the HUSK server here, starts it at login and keeps your sessions on this Mac.
							Needs a few hundred MB for its dependencies.
						</p>
						<Button onClick={handleLocal} disabled={busy} className="w-full">
							{step ?? "Set up on this Mac"}
						</Button>
					</CardContent>
				</Card>
				<Card>
					<CardHeader>
						<CardTitle>Connect to a server</CardTitle>
					</CardHeader>
					<CardContent>
						<form onSubmit={handleSubmit} className="space-y-4">
							<div className="space-y-2">
								<Label htmlFor="url">Server URL</Label>
								<Input id="url" name="url" required placeholder="https://husk.example.com" />
							</div>
							<div className="space-y-2">
								<Label htmlFor="key">API key</Label>
								<Input id="key" name="key" required placeholder="husk_..." autoComplete="off" />
								<p className="text-xs text-muted-foreground">
									Create one under API Keys on the server with "Send telemetry" and "Read your
									data".
								</p>
							</div>
							{error && <p className="text-sm text-destructive-foreground">{error}</p>}
							<Button type="submit" disabled={busy} className="w-full">
								{busy && !step ? "Connecting..." : "Connect"}
							</Button>
						</form>
					</CardContent>
				</Card>
			</div>
		</main>
	);
}
