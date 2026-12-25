/**
 * Bun ends the process on an unhandled promise rejection. In an interactive
 * session that means any `void someTask()` that fails, however minor, closes
 * the UI mid-turn and takes the conversation with it: the `@` file list did
 * exactly that when it met a folder macOS would not let it read.
 *
 * While the session runs, report the failure and carry on.
 */
export function surviveStrayRejections(
  report: (message: string, reason: unknown) => void
): () => void {
  const onRejection = (reason: unknown): void => {
    report(reason instanceof Error ? reason.message : String(reason), reason);
  };

  process.on("unhandledRejection", onRejection);

  return () => {
    process.off("unhandledRejection", onRejection);
  };
}
