/** Runs work with at most a fixed number of pieces in flight. */
export type ConcurrencyLimit = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * Starts work in submission order once fewer than `concurrency` pieces run.
 * A finishing piece hands its slot straight to the next waiter, so work
 * submitted in between cannot take the slot and exceed the limit.
 */
export function concurrencyLimit(concurrency: number): ConcurrencyLimit {
  const waiters: Array<() => void> = [];
  let active = 0;
  return async (work) => {
    if (active < concurrency) active += 1;
    else await new Promise<void>((resolve) => waiters.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiters.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

/** A FIFO queue per subject. A failure reaches its caller and releases the
 * next job. Separate instances let independent kinds of work make progress. */
export function createSubjectLane(): SubjectLane {
  const tails = new Map<string, Promise<void>>();
  return (subject, work) => {
    const result = (tails.get(subject) ?? Promise.resolve()).then(work);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    tails.set(subject, tail);
    void tail.then(() => {
      if (tails.get(subject) === tail) tails.delete(subject);
    });
    return result;
  };
}

export type SubjectLane = <T>(
  subject: string,
  work: () => Promise<T>,
) => Promise<T>;
