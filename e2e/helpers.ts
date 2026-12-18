import { expect, type Page } from "@playwright/test";

// The fake camera shows no real face, so MediaPipe is replaced by a stub that reports a centred face.
export async function stubFaceDetection(page: Page) {
  await page.route("**/@mediapipe/face_detection@0.4/face_detection.js", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
        window.FaceDetection = class {
          setOptions() {}
          onResults(callback) { this.callback = callback; }
          async initialize() {}
          async send() {
            this.callback({ detections: [{ boundingBox: { xCenter: 0.5, yCenter: 0.5, width: 0.4, height: 0.5 } }] });
          }
        };`,
    }),
  );
}

export async function giveConsentAndCapture(page: Page) {
  await page.getByRole("checkbox", { name: /Participant has given consent/ }).check();
  await page.getByRole("button", { name: "Capture photo" }).click();
  await expect(page.locator("#camera-status")).toContainText("Photo captured successfully", { timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Start cinema experience" })).toBeEnabled();
}
