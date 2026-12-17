
"use strict";

// Screens
const loadingScreen = document.querySelector("#loading-screen");
const playbackScreen = document.querySelector("#playback-screen");
const finishScreen = document.querySelector("#finish-screen");
const errorScreen = document.querySelector("#error-screen");

// Video
const videoElement = document.querySelector("#live-video");

// Status and progress
const statusElement = document.querySelector("#video-status");
const progressLabel = document.querySelector("#progress-label");
const progressPercentage = document.querySelector("#progress-percentage");
const progressTrack = document.querySelector("#progress-track");
const progressFill = document.querySelector("#progress-fill");
const etaElement = document.querySelector("#eta");
const logsElement = document.querySelector("#video-logs");
const errorMessage = document.querySelector("#error-message");

// Buttons
const playButton = document.querySelector("#play-button");
const fullscreenButton = document.querySelector("#fullscreen-button");
const replayButton = document.querySelector("#replay-button");

// Application state
let movieLoaded = false;
let isChecking = false;
let pollTimer = null;

// Switch between the different screens.
function showScreen(screen) {
  loadingScreen.hidden = screen !== loadingScreen;
  playbackScreen.hidden = screen !== playbackScreen;
  finishScreen.hidden = screen !== finishScreen;
  errorScreen.hidden = screen !== errorScreen;
}

// Stop polling the backend.
function stopPolling() {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

// Remove terminal formatting from processing logs.
function cleanLog(log) {
  return String(log).replace(
    /\x1b\[[0-9;]*m/g,
    ""
  );
}

// Update the progress bar.
function setProgress(percentage) {
  const value = Math.max(
    0,
    Math.min(100, percentage)
  );

  progressFill.style.width = `${value}%`;

  progressPercentage.textContent =
    `${Math.floor(value)}%`;

  progressTrack.setAttribute(
    "aria-valuenow",
    String(Math.floor(value))
  );
}

// Extract progress information from the backend logs.
function updateProgress(logs) {
  const lines = logs
    .map(cleanLog)
    .join("\n")
    .split("\n");

  const latestProgress = [...lines]
    .reverse()
    .find((line) =>
      /\[\s*\d+(?:\.\d+)?%\]/.test(line)
    );

  if (!latestProgress) {
    progressLabel.textContent =
      "Preparing deepfake...";

    progressPercentage.textContent = "0%";

    etaElement.textContent =
      "Calculating remaining time...";

    return;
  }

  const percentageMatch =
    latestProgress.match(
      /\[\s*(\d+(?:\.\d+)?)%\]/
    );

  const frameMatch =
    latestProgress.match(
      /frame\s+(\d+)\/(\d+)/
    );

  const etaMatch =
    latestProgress.match(
      /ETA\s+(.+?)(?=\s+swapped|\s+cache|$)/
    );

  const percentage = percentageMatch
    ? Number(percentageMatch[1])
    : 0;

  setProgress(percentage);

  if (percentage >= 100) {
    progressLabel.textContent =
      "Finalizing movie...";

    etaElement.textContent =
      "Combining the video and original audio...";

    return;
  }

  if (frameMatch) {
    progressLabel.textContent =
      `Processing frame ${frameMatch[1]} of ${frameMatch[2]}`;
  } else {
    progressLabel.textContent =
      "Generating deepfake...";
  }

  if (etaMatch) {
    etaElement.textContent =
      `Estimated time remaining: ${etaMatch[1].trim()}`;
  } else {
    etaElement.textContent =
      "Calculating remaining time...";
  }
}

// Display technical logs.
function updateLogs(logs) {
  logsElement.textContent = logs.length
    ? logs.map(cleanLog).join("\n")
    : "Waiting for processing...";

  logsElement.scrollTop =
    logsElement.scrollHeight;
}

// Show a user-friendly error.
function showError(message) {
  stopPolling();

  videoElement.pause();

  showScreen(errorScreen);

  errorMessage.textContent = message;

  statusElement.textContent =
    "The experience could not be completed.";

  statusElement.className = "status error";
}

// Convert technical errors into useful instructions.
function getErrorMessage(logs) {
  const text = logs.map(cleanLog).join("\n");

  if (/no face detected/i.test(text)) {
    return (
      "No face could be detected in the captured photo. " +
      "Return to setup and capture a new, clear photo " +
      "of the participant."
    );
  }

  if (/model.*not found/i.test(text)) {
    return (
      "A required deepfake model is missing. " +
      "Check the installation before trying again."
    );
  }

  if (/video.*not found/i.test(text)) {
    return (
      "The cinema movie could not be found. " +
      "Check the movie file and try again."
    );
  }

  return (
    "Something went wrong while generating the movie. " +
    "Check the technical information below or return " +
    "to setup and try again."
  );
}

// Load the finished personalized movie.
function loadMovie() {
  if (movieLoaded) {
    return;
  }

  movieLoaded = true;

  stopPolling();

  setProgress(100);

  videoElement.src =
    `/api/output?run=${Date.now()}`;

  videoElement.hidden = false;
  videoElement.loop = false;

  showScreen(playbackScreen);

  playButton.disabled = true;

  statusElement.className = "status success";

  statusElement.textContent =
    "Movie generated successfully. Loading video...";

  videoElement.load();
}

// Retrieve the current backend status.
async function refreshPreview() {
  if (isChecking || movieLoaded) {
    return;
  }

  isChecking = true;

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

    const logs = Array.isArray(status.logs)
      ? status.logs
      : [];

    updateLogs(logs);

    switch (status.state) {
      case "idle":
        showError(
          "No cinema experience has been started. " +
          "Return to setup to begin."
        );

        break;

      case "running":
        showScreen(loadingScreen);

        updateProgress(logs);

        statusElement.className = "status";

        statusElement.textContent =
          "The personalized movie is being prepared.";

        break;

      case "succeeded":
        loadMovie();

        break;

      case "failed":
        showError(getErrorMessage(logs));

        break;

      default:
        statusElement.textContent =
          "Waiting for the cinema experience...";

        break;
    }

  } catch (error) {
    statusElement.className = "status error";

    statusElement.textContent =
      "Connection interrupted. Trying to reconnect...";

  } finally {
    isChecking = false;
  }
}

// Play or resume the movie.
async function playMovie() {
  try {
    await videoElement.play();

    statusElement.className = "status";

    statusElement.textContent =
      "Cinema experience in progress.";

  } catch (error) {
    statusElement.className = "status error";

    statusElement.textContent =
      "Playback could not start. Please try again.";
  }
}

// Play button.
playButton.addEventListener("click", async () => {
  if (videoElement.paused) {
    await playMovie();
  } else {
    videoElement.pause();
  }
});

// Fullscreen button.
fullscreenButton.addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();

    } else if (videoElement.requestFullscreen) {
      await videoElement.requestFullscreen();

    } else if (videoElement.webkitEnterFullscreen) {
      videoElement.webkitEnterFullscreen();

    } else {
      throw new Error("Fullscreen is unavailable.");
    }

  } catch (error) {
    statusElement.textContent =
      "Fullscreen is not available in this browser.";
  }
});

// Update fullscreen button text.
document.addEventListener("fullscreenchange", () => {
  fullscreenButton.textContent =
    document.fullscreenElement
      ? "Exit fullscreen"
      : "Fullscreen";
});

// Replay the same personalized movie.
replayButton.addEventListener("click", async () => {
  showScreen(playbackScreen);

  videoElement.currentTime = 0;

  await playMovie();
});

// Movie is ready for playback.
videoElement.addEventListener("loadeddata", () => {
  playButton.disabled = false;

  statusElement.className = "status success";

  statusElement.textContent =
    "The movie is ready. Press play to begin.";
});

// Update controls while playing.
videoElement.addEventListener("play", () => {
  playButton.textContent = "Pause movie";

  statusElement.className = "status";

  statusElement.textContent =
    "Cinema experience in progress.";
});

// Update controls when paused.
videoElement.addEventListener("pause", () => {
  playButton.textContent = "Play movie";

  if (!videoElement.ended && movieLoaded) {
    statusElement.textContent =
      "Movie paused.";
  }
});

// Show the finish screen when playback ends.
videoElement.addEventListener("ended", async () => {
  if (document.fullscreenElement) {
    try {
      await document.exitFullscreen();
    } catch (error) {
      // Continue even if fullscreen cannot be closed.
    }
  }

  playButton.textContent = "Play movie";

  showScreen(finishScreen);

  statusElement.className = "status success";

  statusElement.textContent =
    "Cinema experience completed successfully.";
});

// Handle playback errors.
videoElement.addEventListener("error", () => {
  showError(
    "The personalized movie could not be loaded. " +
    "Return to setup and check the installation."
  );
});

// Stop polling when leaving the page.
window.addEventListener("pagehide", stopPolling);

// Initialize the application.
videoElement.hidden = true;
videoElement.loop = false;

playButton.disabled = true;

showScreen(loadingScreen);

setProgress(0);

statusElement.textContent =
  "Preparing your cinema experience...";

pollTimer = window.setInterval(
  refreshPreview,
  1000
);

refreshPreview();
