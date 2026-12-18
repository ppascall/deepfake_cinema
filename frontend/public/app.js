
"use strict";

// Interface elements
const startButton = document.querySelector("#start");
const captureFaceButton = document.querySelector("#capture-face");
const cancelButton = document.querySelector("#cancel");

const statusElement = document.querySelector("#status");
const logsElement = document.querySelector("#logs");
const cameraStatus = document.querySelector("#camera-status");

const preview = document.querySelector("#preview");
const participantConsent = document.querySelector("#participant-consent");
const shutdownAfterJobInput = document.querySelector("#shutdown-after-job");

const photoContainer = document.querySelector("#photo-container");
const capturedPhoto = document.querySelector("#captured-photo");

// Camera settings
const COUNTDOWN_SECONDS = 3;
const DETECTION_INTERVAL = 100;

const MIN_FACE_WIDTH = 0.18;
const MIN_FACE_HEIGHT = 0.22;

const CENTER_TOLERANCE_X = 0.15;
const CENTER_TOLERANCE_Y = 0.18;

// Application state
let captureInProgress = false;
let cancelRequested = false;
let startInProgress = false;

let processingState = "idle";
let liveSourceFace = "";
let activeStream = null;
let checkingStatus = false;
let backendAvailable = false;

let photoPreviewUrl = null;

// Face detection state
let faceDetector = null;
let latestDetections = [];
let stableSince = null;
let previousFace = null;

// Create the camera container.
const cameraContainer = document.createElement("div");

Object.assign(cameraContainer.style, {
  position: "relative",
  width: "100%",
  maxWidth: "640px",
  margin: "16px auto",
  overflow: "hidden",
  borderRadius: "12px",
});

preview.parentNode.insertBefore(
  cameraContainer,
  preview
);

cameraContainer.appendChild(preview);

Object.assign(preview.style, {
  width: "100%",
  height: "auto",
  display: "block",
  transform: "scaleX(-1)",
});

// Create the central face guide.
const faceGuide = document.createElement("div");

Object.assign(faceGuide.style, {
  position: "absolute",
  left: "50%",
  top: "50%",
  width: "40%",
  height: "65%",
  transform: "translate(-50%, -50%)",
  border: "3px solid #ef4444",
  borderRadius: "35%",
  boxSizing: "border-box",
  pointerEvents: "none",
  boxShadow: "0 0 0 1000px rgba(0,0,0,0.30)",
  transition: "border-color 0.2s",
});

cameraContainer.appendChild(faceGuide);

// Create the countdown display.
const countdownDisplay = document.createElement("div");

Object.assign(countdownDisplay.style, {
  position: "absolute",
  left: "50%",
  top: "50%",
  transform: "translate(-50%, -50%)",
  color: "#ffffff",
  fontSize: "80px",
  fontWeight: "bold",
  textShadow: "0 2px 12px rgba(0,0,0,0.8)",
  pointerEvents: "none",
});

cameraContainer.appendChild(countdownDisplay);

cameraContainer.hidden = true;

// Update the main status message.
function setStatus(message, type = "") {
  statusElement.textContent = message;

  statusElement.className = type
    ? `status ${type}`
    : "status";
}

// Update the camera status message.
function setCameraStatus(message, type = "") {
  cameraStatus.textContent = message;

  cameraStatus.className = type
    ? `camera-status status ${type}`
    : "camera-status";
}

// Remove the previous photo preview.
function clearPhotoPreview() {
  if (photoPreviewUrl) {
    URL.revokeObjectURL(photoPreviewUrl);
    photoPreviewUrl = null;
  }

  capturedPhoto.removeAttribute("src");
  photoContainer.hidden = true;
}

// Display the captured photo.
function showPhotoPreview(image) {
  clearPhotoPreview();

  photoPreviewUrl = URL.createObjectURL(image);

  capturedPhoto.src = photoPreviewUrl;
  photoContainer.hidden = false;
}

// Reset the selected photo.
function resetPhoto() {
  liveSourceFace = "";

  clearPhotoPreview();

  captureFaceButton.textContent = "Capture photo";
}

// Update interface buttons.
function updateButtons() {
  const busy =
    captureInProgress ||
    startInProgress ||
    processingState === "running";

  captureFaceButton.disabled =
    busy ||
    !participantConsent.checked ||
    !backendAvailable;

  startButton.disabled =
    busy ||
    !liveSourceFace ||
    !participantConsent.checked ||
    !backendAvailable;

  participantConsent.disabled =
    startInProgress ||
    processingState === "running";

  if (captureInProgress) {
    captureFaceButton.textContent =
      "Capturing photo...";

  } else if (liveSourceFace) {
    captureFaceButton.textContent =
      "Retake photo";

  } else {
    captureFaceButton.textContent =
      "Capture photo";
  }

  if (startInProgress) {
    startButton.textContent =
      "Starting experience...";

  } else if (processingState === "running") {
    startButton.textContent =
      "Generating movie...";

  } else {
    startButton.textContent =
      "Start cinema experience";
  }
}

// Retrieve processing status.
async function updateStatus() {
  if (checkingStatus) {
    return;
  }

  checkingStatus = true;

  try {
    const response = await fetch("/api/status", {
      cache: "no-store",
    });

    if (!response.ok) {
      throw new Error(
        `Status request failed (${response.status}).`
      );
    }

    const status = await response.json();

    const previousState = processingState;
    const wasAvailable = backendAvailable;

    backendAvailable = true;
    processingState = status.state;

    if (!captureInProgress && !startInProgress) {
      if (processingState === "running") {
        setStatus(
          "A movie is currently being generated. " +
          "Please wait until processing is complete."
        );

      } else if (
        previousState !== processingState ||
        !wasAvailable
      ) {
        if (liveSourceFace && participantConsent.checked) {
          setStatus(
            "Photo ready. You can start the experience.",
            "success"
          );

        } else if (participantConsent.checked) {
          setStatus(
            "Consent confirmed. Capture a photo to continue."
          );

        } else {
          setStatus(
            "Give participant consent to begin."
          );
        }
      }
    }

    logsElement.textContent = status.logs?.length
      ? status.logs.join("\n")
      : "No processing started yet.";

    logsElement.scrollTop =
      logsElement.scrollHeight;

  } catch (error) {
    backendAvailable = false;

    if (!captureInProgress && !startInProgress) {
      setStatus(
        "Connection to the cinema server was lost. " +
        "Trying to reconnect...",
        "error"
      );
    }

  } finally {
    checkingStatus = false;
    updateButtons();
  }
}

// Wait for a specified duration.
function wait(milliseconds) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, milliseconds);
  });
}

// Stop the camera.
function stopCamera() {
  if (activeStream) {
    for (const track of activeStream.getTracks()) {
      track.stop();
    }

    activeStream = null;
  }

  preview.srcObject = null;
  preview.hidden = true;
  cameraContainer.hidden = true;

  countdownDisplay.textContent = "";

  latestDetections = [];
  stableSince = null;
  previousFace = null;
}

// Initialize MediaPipe.
async function initializeFaceDetector() {
  if (faceDetector) {
    return;
  }

  if (typeof FaceDetection === "undefined") {
    throw new Error(
      "Face detection could not be loaded. " +
      "Check the internet connection and refresh the page."
    );
  }

  const detector = new FaceDetection({
    locateFile: (file) => {
      return (
        "https://cdn.jsdelivr.net/npm/" +
        "@mediapipe/face_detection@0.4/" +
        file
      );
    },
  });

  detector.setOptions({
    model: "short",
    minDetectionConfidence: 0.7,
  });

  detector.onResults((results) => {
    latestDetections = results.detections || [];
  });

  await detector.initialize();

  faceDetector = detector;
}

// Select a sufficiently large, central face.
function selectCentralFace(detections) {
  const candidates = detections
    .map((detection) => detection.boundingBox)
    .filter(Boolean)
    .filter((box) => {
      const centeredX =
        Math.abs(box.xCenter - 0.5) <=
        CENTER_TOLERANCE_X;

      const centeredY =
        Math.abs(box.yCenter - 0.5) <=
        CENTER_TOLERANCE_Y;

      const largeEnough =
        box.width >= MIN_FACE_WIDTH &&
        box.height >= MIN_FACE_HEIGHT;

      return centeredX && centeredY && largeEnough;
    });

  if (candidates.length > 1) {
    return {
      face: null,
      message:
        "Only one participant should be inside the frame.",
    };
  }

  if (candidates.length === 0) {
    return {
      face: null,
      message:
        "Position the participant's face inside the frame.",
    };
  }

  return {
    face: candidates[0],
    message: "Face correctly positioned.",
  };
}

// Check whether the face has moved significantly.
function faceMoved(previous, current) {
  if (!previous) {
    return false;
  }

  return (
    Math.abs(previous.xCenter - current.xCenter) > 0.06 ||
    Math.abs(previous.yCenter - current.yCenter) > 0.06 ||
    Math.abs(previous.width - current.width) > 0.08 ||
    Math.abs(previous.height - current.height) > 0.08
  );
}

// Reset the countdown.
function resetCountdown(message) {
  stableSince = null;
  previousFace = null;

  countdownDisplay.textContent = "";

  faceGuide.style.borderColor = "#ef4444";

  setCameraStatus(message);
  setStatus(message);
}

// Capture the selected face from the detected frame.
async function captureJpeg(face, frame) {
  const width = frame.width;
  const height = frame.height;

  if (!width || !height || !face) {
    throw new Error("No usable face was detected.");
  }

  const centerX = face.xCenter * width;
  const centerY = face.yCenter * height;

  const cropSize = Math.min(
    Math.max(
      face.width * width,
      face.height * height
    ) * 1.8,
    width,
    height
  );

  const cropX = Math.max(
    0,
    Math.min(
      centerX - cropSize / 2,
      width - cropSize
    )
  );

  const cropY = Math.max(
    0,
    Math.min(
      centerY - cropSize / 2,
      height - cropSize
    )
  );

  const canvas = document.createElement("canvas");

  canvas.width = 512;
  canvas.height = 512;

  const context = canvas.getContext("2d");

  if (!context) {
    throw new Error("Could not prepare the photo.");
  }

  context.drawImage(
    frame,
    cropX,
    cropY,
    cropSize,
    cropSize,
    0,
    0,
    512,
    512
  );

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);

        } else {
          reject(
            new Error("Could not capture the photo.")
          );
        }
      },
      "image/jpeg",
      0.95
    );
  });
}

// Detect faces until one is correctly positioned
// for three consecutive seconds.
async function waitForCorrectFace() {
  const frame = document.createElement("canvas");

  frame.width = preview.videoWidth;
  frame.height = preview.videoHeight;

  const context = frame.getContext("2d");

  if (!context || !frame.width || !frame.height) {
    throw new Error("Camera frame is unavailable.");
  }

  while (
    !cancelRequested &&
    participantConsent.checked &&
    activeStream
  ) {
    if (preview.readyState < 2) {
      await wait(DETECTION_INTERVAL);
      continue;
    }

    context.drawImage(
      preview,
      0,
      0,
      frame.width,
      frame.height
    );

    latestDetections = [];

    await faceDetector.send({
      image: frame,
    });

    if (
      cancelRequested ||
      !participantConsent.checked ||
      !activeStream
    ) {
      return null;
    }

    const selection =
      selectCentralFace(latestDetections);

    const face = selection.face;

    if (!face) {
      resetCountdown(selection.message);

      await wait(DETECTION_INTERVAL);
      continue;
    }

    if (faceMoved(previousFace, face)) {
      resetCountdown(
        "Ask the participant to keep their head still."
      );
    }

    if (stableSince === null) {
      stableSince = performance.now();
      previousFace = { ...face };
    }

    faceGuide.style.borderColor = "#c4f36a";

    const elapsed =
      (performance.now() - stableSince) / 1000;

    const remaining = Math.max(
      0,
      COUNTDOWN_SECONDS - elapsed
    );

    countdownDisplay.textContent =
      String(Math.max(1, Math.ceil(remaining)));

    setCameraStatus(
      "Face detected. Keep looking at the camera.",
      "success"
    );

    setStatus(
      `Capturing photo in ${Math.max(
        1,
        Math.ceil(remaining)
      )}...`
    );

    if (remaining <= 0) {
      countdownDisplay.textContent = "";

      return await captureJpeg(face, frame);
    }

    await wait(DETECTION_INTERVAL);
  }

  return null;
}

// Convert camera errors into understandable messages.
function getCameraError(error) {
  switch (error.name) {
    case "NotAllowedError":
      return (
        "Camera access was denied. " +
        "Allow camera access in your browser and try again."
      );

    case "NotFoundError":
      return (
        "No camera was found. " +
        "Connect a camera and try again."
      );

    case "NotReadableError":
      return (
        "The camera is unavailable. " +
        "Close other applications using the camera."
      );

    default:
      return error.message || "Camera capture failed.";
  }
}

// Capture a new photo.
captureFaceButton.addEventListener("click", async () => {
  if (!participantConsent.checked) {
    setStatus(
      "Confirm participant consent before capturing a photo.",
      "error"
    );

    return;
  }

  if (
    captureInProgress ||
    startInProgress ||
    processingState === "running" ||
    !backendAvailable
  ) {
    return;
  }

  captureInProgress = true;
  cancelRequested = false;

  resetPhoto();

  cancelButton.hidden = false;
  cancelButton.disabled = false;

  setCameraStatus("Loading face detection...");
  setStatus("Starting camera...");

  updateButtons();

  try {
    await initializeFaceDetector();

    if (cancelRequested) {
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        "Camera access requires localhost or HTTPS."
      );
    }

    activeStream =
      await navigator.mediaDevices.getUserMedia({
        audio: false,

        video: {
          facingMode: "user",
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      });

    if (
      cancelRequested ||
      !participantConsent.checked
    ) {
      return;
    }

    preview.srcObject = activeStream;

    preview.hidden = false;
    cameraContainer.hidden = false;

    await preview.play();

    resetCountdown(
      "Position the participant's face inside the frame."
    );

    const image = await waitForCorrectFace();

    if (
      !image ||
      cancelRequested ||
      !participantConsent.checked
    ) {
      return;
    }

    stopCamera();

    setCameraStatus("Saving captured photo...");
    setStatus("Preparing photo preview...");

    cancelButton.hidden = true;

    const response = await fetch("/api/capture", {
      method: "POST",

      headers: {
        "content-type": "image/jpeg",
        "x-participant-consent": "true",
      },

      body: image,
    });

    const result = await response.json();

    if (!response.ok) {
      throw new Error(
        result.error || "Could not save the photo."
      );
    }

    if (
      cancelRequested ||
      !participantConsent.checked
    ) {
      return;
    }

    if (!result.sourceFace) {
      throw new Error(
        "The server did not return a saved photo."
      );
    }

    liveSourceFace = result.sourceFace;

    // Display the exact image uploaded to the backend.
    showPhotoPreview(image);

    setCameraStatus(
      "Photo captured successfully.",
      "success"
    );

    setStatus(
      "Check the photo before starting the experience.",
      "success"
    );

  } catch (error) {
    resetPhoto();

    setCameraStatus(
      "Camera capture failed.",
      "error"
    );

    setStatus(
      getCameraError(error),
      "error"
    );

  } finally {
    stopCamera();

    captureInProgress = false;

    cancelButton.hidden = true;
    cancelButton.disabled = false;

    if (cancelRequested) {
      resetPhoto();

      setCameraStatus("Capture cancelled.");

      setStatus(
        participantConsent.checked
          ? "Capture a new photo to continue."
          : "Give participant consent to begin."
      );
    }

    updateButtons();
  }
});

// Cancel camera capture.
cancelButton.addEventListener("click", () => {
  cancelRequested = true;

  stopCamera();

  cancelButton.disabled = true;

  setCameraStatus("Cancelling capture...");
});

// Update controls when consent changes.
participantConsent.addEventListener("change", () => {
  if (!participantConsent.checked) {
    resetPhoto();

    if (captureInProgress) {
      cancelRequested = true;
      stopCamera();
    }

    setCameraStatus(
      "Waiting for participant consent."
    );

    setStatus(
      "Give participant consent to begin."
    );

  } else {
    setCameraStatus(
      "Camera is ready to start."
    );

    setStatus(
      "Consent confirmed. Capture a photo to continue.",
      "success"
    );
  }

  updateButtons();
});

// Start generating the personalized movie.
startButton.addEventListener("click", async () => {
  if (!participantConsent.checked) {
    setStatus(
      "Confirm participant consent first.",
      "error"
    );

    return;
  }

  if (!liveSourceFace) {
    setStatus(
      "Capture a photo before starting the experience.",
      "error"
    );

    return;
  }

  if (
    captureInProgress ||
    startInProgress ||
    processingState === "running" ||
    !backendAvailable
  ) {
    return;
  }

  startInProgress = true;

  setStatus(
    "Starting the personalized cinema experience..."
  );

  updateButtons();

  try {
    const response = await fetch("/api/start", {
      method: "POST",

      headers: {
        "content-type": "application/json",
      },

      body: JSON.stringify({
        sourceFace: liveSourceFace,
        participantConsent: true,
        shutdownAfterJob: shutdownAfterJobInput.checked,
      }),
    });

    const result = await response.json();

    if (!response.ok) {
      throw new Error(
        result.error || "Could not start processing."
      );
    }

    processingState = result.state || "running";

    setStatus(
      "Movie generation started successfully.",
      "success"
    );

    window.location.href = "/video";

  } catch (error) {
    setStatus(
      error.message,
      "error"
    );

  } finally {
    startInProgress = false;

    updateButtons();
  }
});

// Initialize the application.
preview.hidden = true;
cameraContainer.hidden = true;
cancelButton.hidden = true;
photoContainer.hidden = true;

participantConsent.checked = false;

resetPhoto();

setCameraStatus(
  "Waiting for participant consent."
);

setStatus(
  "Give participant consent to begin."
);

updateButtons();
updateStatus();

window.setInterval(updateStatus, 1000);

// Release camera and preview resources when leaving.
window.addEventListener("pagehide", () => {
  cancelRequested = true;

  stopCamera();
  resetPhoto();

  participantConsent.checked = false;
});

// Reset participant information when returning
// through the browser's back button.
window.addEventListener("pageshow", (event) => {
  if (event.persisted) {
    window.location.reload();
  }
});
