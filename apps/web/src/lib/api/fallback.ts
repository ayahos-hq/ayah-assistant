export const hasMockFallbackSignal = (value: string | undefined): boolean =>
  typeof value === 'string' &&
  (value.includes('no-configured-providers') ||
    value.includes('provider-access-denied') ||
    value.includes('Backend unreachable'));

/** No confirmed real-runtime completion; callers must not silently replay the request. */
export class RuntimeStreamUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeStreamUnconfirmedError';
  }
}
