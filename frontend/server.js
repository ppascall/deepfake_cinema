"use strict";

const http = require("node:http");
const { spawn } = require("node:child_process");
const { createReadStream } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const DEFAULT_INPUT_DIRECTORY = path.join(PROJECT_ROOT, "input");
const DEFAULT_OUTPUT_VIDEO = path.join(PROJECT_ROOT, "output", "final_movie.mp4");
const DEFAULT_CAPTURE_DIRECTORY = path.join(PROJECT_ROOT, "output", "captured_faces");

const MOVIE_NAME = "movie.mp4";
const DEEPFAKE_START = 100;
const MAX_CAPTURE_BYTES = 5 * 1024 * 1024;
const MAX_LOG_LINES = 500;
const MAX_LOG_LINE_LENGTH = 2000;
const BRIDGE_POLL_INTERVAL_MS = 2000;
const BRIDGE_MAX_CONSECUTIVE_FAILURES = 30;

const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/video", ["video.html", "text/html; charset=utf-8"]],
  ["/video.html", ["video.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/video.js", ["video.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
]);

function createServer({
  spawnProcess = spawn,
  spawnFFmpeg = spawn,
  probeVideoDuration = getVideoDuration,
  python = process.env.PYTHON || "python3",
  device = process.env.DEEPFAKE_DEVICE || "cpu",
  runcrateBridgeUrl = process.env.RUNCRATE_BRIDGE_URL || "",
  runcrateBridgeTokenPath = process.env.RUNCRATE_BRIDGE_TOKEN_PATH || "",
  runcrateInstance = process.env.RUNCRATE_INSTANCE || "face-swap",
  bridgePollIntervalMs = BRIDGE_POLL_INTERVAL_MS,
  projectRoot = PROJECT_ROOT,
  captureDirectory = DEFAULT_CAPTURE_DIRECTORY,
  inputDirectory = DEFAULT_INPUT_DIRECTORY,
  outputVideo = DEFAULT_OUTPUT_VIDEO,
} = {}) {
  const moviePath = path.join(inputDirectory, MOVIE_NAME);
  const remoteRuncrate = Boolean(runcrateBridgeUrl && runcrateBridgeTokenPath);
  const outputDirectory = path.dirname(outputVideo);

  let currentOutputVideo = null;

  const run = {
    state: "idle",
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    logs: [],
    child: null,
    pendingOutput: {
      stdout: "",
      stderr: "",
    },
  };

  function addLog(line) {
    run.logs.push(String(line).slice(0, 2000));

    if (run.logs.length > MAX_LOG_LINES) {
      run.logs.splice(0, run.logs.length - MAX_LOG_LINES);
    }
  }

  function collectOutput(stream, chunk) {
    const text = run.pendingOutput[stream] + chunk.toString("utf8");
    const lines = text.split(/\r?\n/);

    run.pendingOutput[stream] = lines.pop() || "";

    for (const line of lines) {
      addLog(line);
    }
  }

  function finishRun(state, exitCode) {
    for (const stream of ["stdout", "stderr"]) {
      if (run.pendingOutput[stream]) {
        addLog(run.pendingOutput[stream]);
        run.pendingOutput[stream] = "";
      }
    }

    run.state = state;
    run.exitCode = exitCode;
    run.finishedAt = new Date().toISOString();
    run.child = null;
  }

  function statusSnapshot() {
    return {
      state: run.state,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      exitCode: run.exitCode,
      logs: run.logs,
      video: MOVIE_NAME,
      startTime: DEEPFAKE_START,
      outputReady: run.state === "succeeded",
    };
  }

  function sendJson(response, statusCode, data) {
    response.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });

    response.end(JSON.stringify(data));
  }

  async function readBody(request, maxBytes) {
    const chunks = [];
    let size = 0;

    for await (const chunk of request) {
      size += chunk.length;

      if (size > maxBytes) {
        const error = new Error("Request is too large.");
        error.statusCode = 413;
        throw error;
      }

      chunks.push(chunk);
    }

    return Buffer.concat(chunks);
  }

  async function readJsonBody(request) {
    const body = await readBody(request, 64 * 1024);

    try {
      return JSON.parse(body.toString("utf8"));
    } catch {
      const error = new Error("Invalid JSON request.");
      error.statusCode = 400;
      throw error;
    }
  }

  async function readCapture(request) {
    const contentType = request.headers["content-type"]
      ?.split(";")[0]
      .trim()
      .toLowerCase();

    if (contentType !== "image/jpeg") {
      const error = new Error("Send the captured photo as a JPEG.");
      error.statusCode = 415;
      throw error;
    }

    const image = await readBody(request, MAX_CAPTURE_BYTES);

    if (
      image.length < 4 ||
      image[0] !== 0xff ||
      image[1] !== 0xd8 ||
      image[image.length - 2] !== 0xff ||
      image[image.length - 1] !== 0xd9
    ) {
      const error = new Error("Invalid JPEG image.");
      error.statusCode = 400;
      throw error;
    }

    return image;
  }

  async function saveCapture(image) {
    await fs.mkdir(captureDirectory, {
      recursive: true,
    });

    const timestamp = new Date()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}Z$/, "Z");

    const fileName = `face_${timestamp}_${randomUUID()}.jpg`;
    const filePath = path.join(captureDirectory, fileName);

    await fs.writeFile(filePath, image, {
      flag: "wx",
    });

    return filePath;
  }

  async function listSourceFaces() {
    const faces = [];

    const defaultFace = path.join(inputDirectory, "person.jpg");

    try {
      const stats = await fs.stat(defaultFace);

      if (stats.isFile()) {
        faces.push({
          name: "person.jpg",
          sourceFace: "person.jpg",
          modifiedAt: stats.mtime.toISOString(),
        });
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }

    await fs.mkdir(captureDirectory, {
      recursive: true,
    });

    const entries = await fs.readdir(captureDirectory, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      if (!entry.isFile() || !/^face_.*\.jpg$/i.test(entry.name)) {
        continue;
      }

      const stats = await fs.stat(
        path.join(captureDirectory, entry.name)
      );

      faces.push({
        name: `${entry.name} (camera capture)`,
        sourceFace: `capture:${entry.name}`,
        modifiedAt: stats.mtime.toISOString(),
      });
    }

    faces.sort((a, b) =>
      b.modifiedAt.localeCompare(a.modifiedAt)
    );

    return faces;
  }

  async function resolveSourceFace(sourceFace) {
    let filePath;

    if (sourceFace === "person.jpg") {
      filePath = path.join(inputDirectory, "person.jpg");
    } else if (
      typeof sourceFace === "string" &&
      sourceFace.startsWith("capture:")
    ) {
      const fileName = sourceFace.slice("capture:".length);

      if (
        path.basename(fileName) !== fileName ||
        !/^face_[A-Za-z0-9_-]+\.jpg$/i.test(fileName)
      ) {
        throw new Error("Invalid source face.");
      }

      filePath = path.join(captureDirectory, fileName);
    } else {
      throw new Error("Capture or select a face first.");
    }

    const stats = await fs.stat(filePath);

    if (!stats.isFile()) {
      throw new Error("Source face is not a valid file.");
    }

    return filePath;
  }

  async function serveStatic(pathname, response) {
    const entry = STATIC_FILES.get(pathname);

    if (!entry) {
      return false;
    }

    const [fileName, contentType] = entry;

    try {
      const content = await fs.readFile(
        path.join(__dirname, "public", fileName)
      );

      response.writeHead(200, {
        "content-type": contentType,
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
      });

      response.end(content);
    } catch (error) {
      console.error(error);

      sendJson(response, 500, {
        error: "Could not load frontend file.",
      });
    }

    return true;
  }

  async function streamVideoFile(request, response, filePath) {
    let stats;

    try {
      stats = await fs.stat(filePath);

      if (!stats.isFile() || stats.size === 0) {
        throw new Error("Invalid video file.");
      }
    } catch {
      response.writeHead(404);
      response.end();
      return;
    }

    const headers = {
      "content-type": "video/mp4",
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };

    let start = 0;
    let end = stats.size - 1;
    let statusCode = 200;

    const range = request.headers.range;

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);

      if (!match || (!match[1] && !match[2])) {
        response.writeHead(416, {
          ...headers,
          "content-range": `bytes */${stats.size}`,
        });

        response.end();
        return;
      }

      if (!match[1]) {
        const suffixLength = Number(match[2]);
        start = Math.max(stats.size - suffixLength, 0);
      } else {
        start = Number(match[1]);

        if (match[2]) {
          end = Number(match[2]);
        }
      }

      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start >= stats.size ||
        end < start
      ) {
        response.writeHead(416, {
          ...headers,
          "content-range": `bytes */${stats.size}`,
        });

        response.end();
        return;
      }

      end = Math.min(end, stats.size - 1);
      statusCode = 206;

      headers["content-range"] =
        `bytes ${start}-${end}/${stats.size}`;
    }

    headers["content-length"] = end - start + 1;

    response.writeHead(statusCode, headers);

    const stream = createReadStream(filePath, {
      start,
      end,
    });

    stream.on("error", (error) => {
      console.error(error);
      response.destroy(error);
    });

    response.on("close", () => {
      stream.destroy();
    });

    stream.pipe(response);
  }

  function executeFFmpeg(args, description) {
    return new Promise((resolve, reject) => {
      const child = spawnFFmpeg("ffmpeg", args);

      let stderr = "";

      child.stderr?.on("data", (chunk) => {
        stderr = (stderr + chunk.toString()).slice(-4000);
      });

      child.on("error", reject);

      child.on("close", (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(
              `${description} failed (${code}): ${stderr}`
            )
          );
        }
      });
    });
  }

  async function prepareDeepfakeClip(duration) {
    const clipDirectory = path.join(
      outputDirectory,
      "clips"
    );

    await fs.mkdir(clipDirectory, {
      recursive: true,
    });

    const clipPath = path.join(
      clipDirectory,
      "deepfake_scene.mp4"
    );

    const cachePath = path.join(
      clipDirectory,
      "deepfake_scene.json"
    );

    const movieStats = await fs.stat(moviePath);

    const cacheKey = {
      size: movieStats.size,
      modifiedAt: movieStats.mtimeMs,
      startTime: DEEPFAKE_START,
      duration,
      version: 1,
    };

    // Reuse the prepared scene if the source movie has not changed.
    try {
      const cached = JSON.parse(
        await fs.readFile(cachePath, "utf8")
      );

      const clipStats = await fs.stat(clipPath);

      if (
        JSON.stringify(cached) === JSON.stringify(cacheKey) &&
        clipStats.isFile() &&
        clipStats.size > 0
      ) {
        addLog("Using previously prepared deepfake scene.");
        return clipPath;
      }
    } catch {
      // No valid cached scene exists yet.
    }

    addLog("Preparing fixed deepfake scene...");
    addLog(`Scene starts at ${DEEPFAKE_START} seconds.`);
    addLog(`Scene ends at ${duration.toFixed(2)} seconds.`);

    const temporaryClip = path.join(
      clipDirectory,
      "deepfake_scene.tmp.mp4"
    );

    await executeFFmpeg([
      "-hide_banner",
      "-loglevel", "error",
      "-y",
      "-ss", String(DEEPFAKE_START),
      "-i", moviePath,
      "-map", "0:v:0",
      "-vf", "scale=-2:720,fps=20,setsar=1",
      "-an",
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-crf", "18",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      temporaryClip,
    ], "Preparing deepfake scene");

    await fs.rename(temporaryClip, clipPath);

    await fs.writeFile(
      cachePath,
      JSON.stringify(cacheKey)
    );

    addLog("Deepfake scene prepared successfully.");

    return clipPath;
  }

  async function stitchFullMovie(
    processedPath,
    finalPath,
    duration
  ) {
    addLog("Combining original movie and deepfake scene...");

    const filters = [
      `[0:v]trim=start=0:end=${DEEPFAKE_START},` +
        "setpts=PTS-STARTPTS," +
        "scale=-2:720,fps=20,setsar=1," +
        "format=yuv420p[original]",

      "[1:v]setpts=PTS-STARTPTS," +
        "scale=-2:720,fps=20,setsar=1," +
        "format=yuv420p[deepfake]",

      "[original][deepfake]concat=n=2:v=1:a=0[final]",
    ].join(";");

    await executeFFmpeg([
      "-hide_banner",
      "-loglevel", "error",
      "-y",

      "-i", moviePath,
      "-i", processedPath,

      "-filter_complex", filters,

      "-map", "[final]",
      "-map", "0:a:0?",

      "-c:v", "libx264",
      "-preset", "veryfast",
      "-crf", "18",
      "-pix_fmt", "yuv420p",

      "-c:a", "aac",
      "-b:a", "192k",

      "-t", String(duration),
      "-movflags", "+faststart",

      finalPath,
    ], "Combining full movie");

    addLog("Complete personalized movie generated.");
  }

  async function bridgeRequest(pathname, options = {}) {
    let token;

    try {
      token = (await fs.readFile(runcrateBridgeTokenPath, "utf8")).trim();
    } catch {
      throw new Error(
        "The host Runcrate bridge token is unavailable. Restart the app with scripts/start-with-runcrate.sh."
      );
    }

    const response = await fetch(new URL(pathname, runcrateBridgeUrl), {
      ...options,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...options.headers,
      },
      signal: AbortSignal.timeout(5000),
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(
        result.error || `The Runcrate bridge returned HTTP ${response.status}.`
      );
    }

    return result;
  }

  function relativeToProject(filePath) {
    return path.relative(projectRoot, filePath).split(path.sep).join("/");
  }

  async function processDeepfakeOnRuncrate(
    sourceFacePath,
    clipPath,
    processedPath,
    shutdownAfterJob
  ) {
    addLog(`Submitting the deepfake scene to Runcrate instance '${runcrateInstance}'...`);

    let remote;

    try {
      remote = await bridgeRequest("/jobs", {
        method: "POST",
        body: JSON.stringify({
          instance: runcrateInstance,
          video: relativeToProject(clipPath),
          sourceFace: relativeToProject(sourceFacePath),
          output: relativeToProject(processedPath),
          maxSeconds: 0,
          shutdownAfterJob,
        }),
      });
    } catch (error) {
      throw new Error(`Could not submit the Runcrate job: ${error.message}`);
    }

    addLog(`Runcrate job ${remote.jobId} submitted.`);

    const localLogs = run.logs.slice();
    let failures = 0;

    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, bridgePollIntervalMs));

      let snapshot;

      try {
        snapshot = await bridgeRequest(
          `/jobs/${encodeURIComponent(remote.jobId)}`
        );
        failures = 0;
      } catch (error) {
        failures += 1;

        if (failures >= BRIDGE_MAX_CONSECUTIVE_FAILURES) {
          throw new Error(`Runcrate status is unavailable: ${error.message}`);
        }

        continue;
      }

      if (Array.isArray(snapshot.logs)) {
        run.logs = localLogs
          .concat(
            snapshot.logs.map((line) =>
              String(line).slice(0, MAX_LOG_LINE_LENGTH)
            )
          )
          .slice(-MAX_LOG_LINES);
      }

      if (snapshot.state === "succeeded") {
        return;
      }

      if (snapshot.state !== "running") {
        throw new Error(
          `Runcrate processing failed (${snapshot.exitCode ?? "unknown"}).`
        );
      }
    }
  }

  function processDeepfake(sourceFacePath, clipPath, processedPath) {
    return new Promise((resolve, reject) => {
      const args = [
        "-m", "src.process_video",

        "--video", clipPath,
        "--source-face", sourceFacePath,
        "--output", processedPath,

        "--device", device,
        "--max-seconds", "0",
        "--fps", "20",
        "--scale-height", "720",
        "--det-size", "640",
        "--overwrite",
      ];

      addLog("Starting deepfake processing...");
      addLog("Only the final scene will be processed.");

      const child = spawnProcess(python, args, {
        cwd: PROJECT_ROOT,

        env: {
          ...process.env,
          PYTHONUNBUFFERED: "1",
        },

        stdio: ["ignore", "pipe", "pipe"],
      });

      run.child = child;

      child.stdout?.on("data", (chunk) => {
        collectOutput("stdout", chunk);
      });

      child.stderr?.on("data", (chunk) => {
        collectOutput("stderr", chunk);
      });

      child.on("error", reject);

      child.on("close", (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(`Deepfake processing failed (${code}).`)
          );
        }
      });
    });
  }

  async function generateMovie(sourceFacePath, shutdownAfterJob = false) {
    let processedPath = null;
    let finalPath = null;

    try {
      await fs.mkdir(outputDirectory, {
        recursive: true,
      });

      const duration = await probeVideoDuration(moviePath);

      if (duration <= DEEPFAKE_START) {
        throw new Error(
          "The movie must be longer than 100 seconds."
        );
      }

      const timestamp = new Date()
        .toISOString()
        .replace(/[:.]/g, "-");

      const runId = `${timestamp}_${randomUUID()}`;

      finalPath = path.join(
        outputDirectory,
        `final_movie_${runId}.mp4`
      );

      processedPath = path.join(
        outputDirectory,
        `.deepfake_segment_${runId}.mp4`
      );

      addLog(`Movie: ${MOVIE_NAME}`);
      addLog(`Duration: ${duration.toFixed(2)} seconds`);
      addLog("Original scene: 0:00 - 1:40");
      addLog("Deepfake scene: 1:40 - end of movie");

      const clipPath = await prepareDeepfakeClip(duration);

      if (remoteRuncrate) {
        await processDeepfakeOnRuncrate(
          sourceFacePath,
          clipPath,
          processedPath,
          shutdownAfterJob
        );
      } else {
        await processDeepfake(
          sourceFacePath,
          clipPath,
          processedPath
        );
      }

      await stitchFullMovie(
        processedPath,
        finalPath,
        duration
      );

      // Only expose the completed movie.
      currentOutputVideo = finalPath;

      addLog(`Finished: ${path.basename(finalPath)}`);

      finishRun("succeeded", 0);
    } catch (error) {
      addLog(`ERROR: ${error.message}`);

      if (finalPath) {
        await fs.unlink(finalPath).catch(() => {});
      }

      finishRun("failed", 1);
    } finally {
      if (processedPath) {
        await fs.unlink(processedPath).catch(() => {});
      }
    }
  }

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(
        request.url,
        "http://localhost"
      );

      const pathname = url.pathname;

      // Processing status.
      if (
        request.method === "GET" &&
        pathname === "/api/status"
      ) {
        return sendJson(response, 200, statusSnapshot());
      }

      // Always return the fixed movie.
      if (
        request.method === "GET" &&
        pathname === "/api/videos"
      ) {
        const stats = await fs.stat(moviePath);

        return sendJson(response, 200, {
          videos: [
            {
              name: MOVIE_NAME,
              size: stats.size,
              modifiedAt: stats.mtime.toISOString(),
            },
          ],
        });
      }

      // Available source photos.
      if (
        request.method === "GET" &&
        pathname === "/api/faces"
      ) {
        return sendJson(response, 200, {
          faces: await listSourceFaces(),
        });
      }

      // Save a consented camera capture.
      if (
        request.method === "POST" &&
        pathname === "/api/capture"
      ) {
        if (
          request.headers["x-participant-consent"] !== "true"
        ) {
          return sendJson(response, 403, {
            error: "Participant consent is required.",
          });
        }

        if (run.state === "running") {
          return sendJson(response, 409, {
            error: "A movie is already being generated.",
          });
        }

        const image = await readCapture(request);
        const filePath = await saveCapture(image);

        return sendJson(response, 201, {
          name: path.basename(filePath),
          sourceFace: `capture:${path.basename(filePath)}`,
        });
      }

      // Start generating one personalized movie.
      if (
        request.method === "POST" &&
        pathname === "/api/start"
      ) {
        if (run.state === "running") {
          return sendJson(response, 409, {
            error: "Processing is already running.",
          });
        }

        const config = await readJsonBody(request);

        if (!config || typeof config !== "object") {
          return sendJson(response, 400, {
            error: "Invalid configuration.",
          });
        }

        if (config.participantConsent !== true) {
          return sendJson(response, 403, {
            error: "Participant consent is required.",
          });
        }

        let sourceFacePath;

        try {
          sourceFacePath = await resolveSourceFace(
            config.sourceFace || config.source_face
          );

          await fs.access(moviePath);
        } catch (error) {
          return sendJson(response, 400, {
            error: error.message,
          });
        }

        // Check again after asynchronous validation.
        if (run.state === "running") {
          return sendJson(response, 409, {
            error: "Processing is already running.",
          });
        }

        currentOutputVideo = null;

        run.state = "running";
        run.startedAt = new Date().toISOString();
        run.finishedAt = null;
        run.exitCode = null;
        run.logs = [];
        run.child = null;

        run.pendingOutput = {
          stdout: "",
          stderr: "",
        };

        // Generate in the background.
        void generateMovie(
          sourceFacePath,
          config.shutdownAfterJob === true
        );

        return sendJson(response, 202, statusSnapshot());
      }

      // Serve only the completed personalized movie.
      if (
        request.method === "GET" &&
        pathname === "/api/output"
      ) {
        if (
          run.state !== "succeeded" ||
          !currentOutputVideo
        ) {
          return sendJson(response, 404, {
            error: "The personalized movie is not ready yet.",
          });
        }

        return streamVideoFile(
          request,
          response,
          currentOutputVideo
        );
      }

      // Original movie endpoint.
      // Kept for compatibility with the current frontend.
      if (
        request.method === "GET" &&
        pathname === "/api/video"
      ) {
        return streamVideoFile(
          request,
          response,
          moviePath
        );
      }

      // Uploading other movies is no longer supported.
      if (
        request.method === "POST" &&
        pathname === "/api/upload"
      ) {
        return sendJson(response, 403, {
          error: "Deepfake Cinema uses the fixed movie.mp4.",
        });
      }

      // Frontend files.
      if (
        request.method === "GET" &&
        await serveStatic(pathname, response)
      ) {
        return;
      }

      if (pathname.startsWith("/api/")) {
        return sendJson(response, 404, {
          error: "API endpoint not found.",
        });
      }

      response.writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
      });

      response.end("Not found");
    } catch (error) {
      console.error(error);

      if (!response.headersSent) {
        sendJson(response, error.statusCode || 500, {
          error: error.message || "Internal server error.",
        });
      } else {
        response.destroy();
      }
    }
  });

  return server;
}

function getVideoDuration(videoPath) {
  return new Promise((resolve, reject) => {
    const ffprobe = spawn("ffprobe", [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      videoPath,
    ]);

    let stdout = "";
    let stderr = "";

    ffprobe.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });

    ffprobe.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    ffprobe.on("error", reject);

    ffprobe.on("close", (code) => {
      const duration = Number.parseFloat(stdout.trim());

      if (
        code === 0 &&
        Number.isFinite(duration) &&
        duration > 0
      ) {
        resolve(duration);
      } else {
        reject(
          new Error(
            `Could not read movie duration: ${stderr.trim()}`
          )
        );
      }
    });
  });
}

if (require.main === module) {
  const port = Number.parseInt(
    process.env.PORT || "3000",
    10
  );

  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    console.error("Invalid port.");
    process.exitCode = 1;
  } else {
    const server = createServer();

    server.listen(port, "0.0.0.0", () => {
      console.log(
        `Deepfake Cinema running on http://0.0.0.0:${port}`
      );

      console.log(`Fixed movie: ${MOVIE_NAME}`);
      console.log("Deepfake starts at 1:40.");
    });

    server.on("error", (error) => {
      console.error(error);
      process.exitCode = 1;
    });
  }
}

module.exports = { createServer };