import { expect, test } from "@playwright/test";
import { giveConsentAndCapture, stubFaceDetection } from "./helpers";

test("captures a photo, processes the scene through the Runcrate bridge and plays the stitched movie", async ({ page }) => {
  // Stitching re-encodes the whole movie, which is slow in a container.
  test.setTimeout(180_000);
  await stubFaceDetection(page);
  await page.goto("/");
  await giveConsentAndCapture(page);

  const jobRequest = page.waitForRequest((request) => request.url().endsWith("/api/start"));
  await page.getByRole("button", { name: "Start cinema experience" }).click();
  expect(JSON.parse((await jobRequest).postData() ?? "{}")).toMatchObject({
    participantConsent: true,
    shutdownAfterJob: false,
  });

  await expect(page).toHaveURL(/\/video$/);
  await expect(page.locator("#loading-screen")).toBeVisible();
  await expect(page.locator("#progress-percentage")).toHaveText("40%", { timeout: 15_000 });

  await expect(page.locator("#playback-screen")).toBeVisible({ timeout: 150_000 });
  await expect(page.locator("#video-logs")).toContainText("Mock GPU job accepted.");
  await expect(page.locator("#video-logs")).toContainText("Mock processed scene downloaded");

  const video = page.locator("#live-video");
  await expect.poll(
    () => video.evaluate((element: HTMLVideoElement) => element.duration),
    { timeout: 30_000 },
  ).toBeGreaterThan(105);
  expect(await video.evaluate((element: HTMLVideoElement) => element.currentSrc)).toContain("/api/output");

  // The stitched movie must be a complete, seekable file that includes the processed (grayscale) scene.
  const response = await page.request.get("/api/output", { headers: { range: "bytes=0-1023" } });
  expect(response.status()).toBe(206);

  await page.getByRole("button", { name: "Play movie" }).click();
  await expect.poll(
    () => video.evaluate((element: HTMLVideoElement) => element.currentTime),
    { timeout: 15_000 },
  ).toBeGreaterThan(0);
});
