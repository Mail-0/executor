import { AsyncLocalStorage } from "node:async_hooks";

// The verified dispatch token of the request being served. The credential
// provider forwards it to the credential store, so the worker never holds a
// standing credential of its own.
const storage = new AsyncLocalStorage<string>();

export const withCallerToken = <A>(token: string, run: () => Promise<A>): Promise<A> =>
  storage.run(token, run);

export const currentCallerToken = (): string | undefined => storage.getStore();
