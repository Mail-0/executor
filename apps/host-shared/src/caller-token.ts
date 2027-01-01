import { AsyncLocalStorage } from "node:async_hooks";

const storage = new AsyncLocalStorage<string | undefined>();

export const withCallerToken = <A>(token: string | undefined, run: () => Promise<A>): Promise<A> =>
  storage.run(token, run);

export const currentCallerToken = (): string | undefined => storage.getStore();
