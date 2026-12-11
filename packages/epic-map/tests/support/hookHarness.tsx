import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/** A promise the test settles by hand, to look at a hook mid-request. */
export const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** Let any request a call starts go out, so a test can say none did. */
export const flush = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

/** A request that never answers, so a refetch cannot overwrite what a test checks. */
export const pending = () => new Promise<never>(() => {});

/** Render a hook over a fresh client whose cache already holds `seed`. */
export const renderWithClient = <T,>(
  hook: () => T,
  seed: [readonly unknown[], unknown][] = [],
) => {
  const queryClient = new QueryClient();
  for (const [key, data] of seed) queryClient.setQueryData(key, data);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result, unmount } = renderHook(hook, { wrapper });
  return { result, queryClient, unmount };
};
