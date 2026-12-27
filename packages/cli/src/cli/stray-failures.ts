import type { OrchestratorEvent } from "../orchestrator/types";

/**
 * Reports failures that nothing waited for, such as in a plugin's timer or connection, and
 * carries on. Node would otherwise end lo1 on the spot, with services left running.
 */
export function reportStrayFailures(
  onEvent: (event: OrchestratorEvent) => void,
  events: Pick<NodeJS.Process, "on"> = process,
  outputs: Pick<NodeJS.WriteStream, "on">[] = [process.stdout, process.stderr],
): void {
  const report = (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    onEvent({ kind: "error", message: `Something failed in the background: ${message}` });
  };
  events.on("unhandledRejection", report);
  events.on("uncaughtException", report);
  // Output that has gone, such as a closed pipe, can't be reported there: that would fail again.
  for (const output of outputs) output.on("error", () => {});
}
