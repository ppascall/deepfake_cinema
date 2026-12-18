import { expect, test } from "@playwright/test";
import { stubFaceDetection } from "./helpers";

test("consent gates the camera, capture can be cancelled and the Runcrate option is available", async ({ page }) => {
  await stubFaceDetection(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Prepare your next visitor." })).toBeVisible();

  const capture = page.getByRole("button", { name: "Capture photo" });
  const start = page.getByRole("button", { name: "Start cinema experience" });
  await expect(capture).toBeDisabled();
  await expect(start).toBeDisabled();

  const consent = page.getByRole("checkbox", { name: /Participant has given consent/ });
  await expect(page.locator(".consent")).toContainText("Runcrate");
  await consent.check();
  await expect(capture).toBeEnabled();
  await expect(start).toBeDisabled();

  await capture.click();
  await expect(page.getByRole("button", { name: "Cancel capture" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel capture" }).click();
  await expect(page.locator("#camera-status")).toContainText("Capture cancelled");
  await expect(start).toBeDisabled();

  await capture.click();
  await expect(page.locator("#camera-status")).toContainText("Photo captured successfully", { timeout: 20_000 });
  await expect(page.locator("#captured-photo")).toBeVisible();
  await expect(start).toBeEnabled();

  const shutdown = page.locator("#shutdown-after-job");
  await expect(shutdown).not.toBeChecked();
  await shutdown.check();
  await expect(shutdown).toBeChecked();
  await shutdown.uncheck();

  await page.getByText("Technical information & processing logs").click();
  await expect(page.locator("#logs")).toBeVisible();

  await consent.uncheck();
  await expect(start).toBeDisabled();
});
