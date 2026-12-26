/** Shown above data that is still on screen after its last refresh failed. */
export function RefreshNotice() {
	return (
		<output className="block text-xs text-muted-foreground">
			Could not refresh. Showing the last data received.
		</output>
	);
}
