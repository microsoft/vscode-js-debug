/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

/**
 * Memoizes the results of async operations for a short time, so concurrent
 * or closely-following work can share them. For example, the sessions in a
 * compound launch configuration each scan the same files for sourcemaps.
 *
 * Entries are dropped `lifetime` to `2 * lifetime` milliseconds after they
 * were last used, and rejected operations are not memoized. Keys should
 * include anything that would invalidate a result, such as file mtimes.
 */
export class RecentMemo<T> {
  private current = new Map<string, Promise<T>>();
  private previous = new Map<string, Promise<T>>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly lifetime: number) {}

  /** Gets the memoized result for the key, or calls `fn` to create it. */
  public get(key: string, fn: () => Promise<T>): Promise<T> {
    let value = this.current.get(key);
    if (value) {
      return value;
    }

    value = this.previous.get(key);
    if (!value) {
      const created = fn();
      value = created;
      created.catch(() => {
        for (const map of [this.current, this.previous]) {
          if (map.get(key) === created) {
            map.delete(key);
          }
        }
      });
    }

    this.current.set(key, value);
    this.timer ??= setInterval(() => this.rotate(), this.lifetime).unref();
    return value;
  }

  private rotate() {
    this.previous = this.current;
    this.current = new Map();
    if (!this.previous.size && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
