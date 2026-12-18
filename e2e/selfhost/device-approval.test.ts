import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { scenario } from "../src/scenario";
import { Browser, Target } from "../src/services";

scenario(
  "Device approval asks users to verify their own login code",
  {},
  Effect.gen(function* () {
    const target = yield* Target;
    const browser = yield* Browser;
    const identity = yield* target.newIdentity();
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/auth/device/code", target.baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "executor-cli" }),
      }),
    );
    expect(response.ok).toBe(true);
    const grant = (yield* Effect.promise(() => response.json())) as { user_code: string };
    const url = new URL("/device", target.baseUrl);
    url.searchParams.set("user_code", grant.user_code);

    yield* browser.session(identity, async ({ page, step }) => {
      await step("Compare the displayed code with the one from the login you started", async () => {
        await page.goto(url.href);
        await page.getByRole("button", { name: "Authorize device" }).waitFor();
        await expect.poll(() => page.getByText(grant.user_code, { exact: true }).count()).toBe(1);
        expect(await page.getByText("Client: Executor CLI", { exact: false }).count()).toBe(0);
        expect(
          await page
            .getByText("Only approve a login you started yourself", { exact: false })
            .count(),
        ).toBe(1);
      });
      await step("Deny the test request", async () => {
        await page.getByRole("button", { name: "Deny", exact: true }).click();
        await page.getByText("Request denied.", { exact: false }).waitFor();
      });
    });
  }),
);
