let activeContactMutation: Promise<void> | null = null;

/**
 * Serialize contact-list read-modify-write operations so overlapping calls never read
 * uncommitted optimistic store state or corrupt each other's rollback baselines.
 */
export async function serializeContactMutation<T>(task: () => Promise<T>): Promise<T> {
  while (activeContactMutation) {
    await activeContactMutation;
  }
  let release!: () => void;
  const done = new Promise<void>(resolve => {
    release = resolve;
  });
  activeContactMutation = done;
  try {
    return await task();
  } finally {
    activeContactMutation = null;
    release();
  }
}
