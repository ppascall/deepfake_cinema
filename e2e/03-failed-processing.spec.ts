import { expect, test } from "@playwright/test";
import { giveConsentAndCapture, stubFaceDetection } from "./helpers";

test("reports a failed Runcrate job and offers a way back to setup", async ({ page }) => {
  await stubFaceDetection(page);
  await page.goto("/");
  await giveConsentAndCapture(page);
  await page.getByRole("button", { name: "Start cinema experience" }).click();

  await expect(page).toHaveURL(/\/video$/);
  await expect(page.locator("#error-screen")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("#video-logs")).toContainText("Mock processing failure");
  await expect(page.locator("#playback-screen")).toBeHidden();

  const output = await page.request.get("/api/output");
  expect(output.status()).toBe(404);

  await page.getByRole("link", { name: "Return to setup" }).click();
  await expect(page.getByRole("heading", { name: "Prepare your next visitor." })).toBeVisible();
});
