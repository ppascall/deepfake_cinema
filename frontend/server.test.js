"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const { createServer } = require("./server");

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
  }
}

async function withServer(server, callback) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}


const IMAGE = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);

async function createFixture(options = {}) {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "deepfake-cinema-"));
  const inputDirectory = path.join(projectRoot, "input");
  const captureDirectory = path.join(projectRoot, "output", "captured_faces");
  await fs.mkdir(inputDirectory, { recursive: true });
  await fs.mkdir(captureDirectory, { recursive: true });
  await fs.writeFile(path.join(inputDirectory, "movie.mp4"), Buffer.from("original movie"));
  await fs.writeFile(path.join(captureDirectory, "face_manual.jpg"), IMAGE);

  const processorCalls = [];
  const ffmpegCalls = [];
  const server = createServer({
    python: "test-python",
    projectRoot,
    inputDirectory,
    captureDirectory,
    outputVideo: path.join(projectRoot, "output", "final_movie.mp4"),
    probeVideoDuration: async () => 130,
    spawnFFmpeg(command, args) {
      ffmpegCalls.push({ command, args });
      const child = new FakeChild();
      setImmediate(async () => {
        await fs.writeFile(args.at(-1), Buffer.from("sample stitched movie"));
        child.emit("close", 0);
      });
      return child;
    },
    spawnProcess(command, args) {
      processorCalls.push({ command, args });
      const child = new FakeChild();
      setImmediate(async () => {
        child.stdout.write("Processing started\n");
        await fs.writeFile(args[args.indexOf("--output") + 1], Buffer.from("processed scene"));
        child.emit("close", 0);
      });
      return child;
    },
    ...options,
  });

  return {
    server,
    projectRoot,
    processorCalls,
    ffmpegCalls,
    cleanup: () => fs.rm(projectRoot, { recursive: true, force: true }),
  };
}

function postJson(baseUrl, body) {
  return fetch(`${baseUrl}/api/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function waitForState(baseUrl, expected) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await (await fetch(`${baseUrl}/api/status`)).json();
    if (status.state === expected) {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`The run never reached the '${expected}' state.`);
}

test("serves the UI, validates input and runs the local CPU pipeline", async () => {
  const fixture = await createFixture();

  await withServer(fixture.server, async (baseUrl) => {
    const page = await (await fetch(baseUrl)).text();
    assert.match(page, /Start cinema experience/);
    assert.match(page, /shutdown-after-job/);

    assert.equal((await fetch(`${baseUrl}/api/output`)).status, 404);
    assert.equal((await (await fetch(`${baseUrl}/api/status`)).json()).state, "idle");

    const deniedCapture = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: { "content-type": "image/jpeg" },
      body: IMAGE,
    });
    assert.equal(deniedCapture.status, 403);

    const captured = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: { "content-type": "image/jpeg", "x-participant-consent": "true" },
      body: IMAGE,
    });
    assert.equal(captured.status, 201);
    const { sourceFace } = await captured.json();
    assert.match(sourceFace, /^capture:face_/);
    assert.equal(fixture.processorCalls.length, 0);

    assert.equal((await postJson(baseUrl, { sourceFace })).status, 403);
    assert.equal((await postJson(baseUrl, {
      sourceFace: "capture:missing.jpg", participantConsent: true,
    })).status, 400);
    assert.equal(fixture.processorCalls.length, 0);

    const started = await postJson(baseUrl, { sourceFace, participantConsent: true });
    assert.equal(started.status, 202);
    assert.equal((await postJson(baseUrl, { sourceFace, participantConsent: true })).status, 409);

    const status = await waitForState(baseUrl, "succeeded");
    assert.equal(status.exitCode, 0);
    assert.ok(status.logs.includes("Processing started"));

    const [call] = fixture.processorCalls;
    assert.equal(call.command, "test-python");
    assert.deepEqual(call.args.slice(0, 2), ["-m", "src.process_video"]);
    assert.equal(call.args[call.args.indexOf("--device") + 1], "cpu");
    assert.equal(call.args[call.args.indexOf("--max-seconds") + 1], "0");

    const video = await fetch(`${baseUrl}/api/output`, { headers: { range: "bytes=0-5" } });
    assert.equal(video.status, 206);
    assert.equal(video.headers.get("content-range"), "bytes 0-5/21");
    assert.equal(await video.text(), "sample");
  }).finally(fixture.cleanup);
});

test("passes the configured CUDA device to the local processor", async () => {
  const fixture = await createFixture({ device: "cuda" });

  await withServer(fixture.server, async (baseUrl) => {
    const started = await postJson(baseUrl, {
      sourceFace: "capture:face_manual.jpg", participantConsent: true,
    });
    assert.equal(started.status, 202);
    await waitForState(baseUrl, "succeeded");
    const [call] = fixture.processorCalls;
    assert.equal(call.args[call.args.indexOf("--device") + 1], "cuda");
  }).finally(fixture.cleanup);
});

async function createBridge(projectRoot, jobStates) {
  const tokenPath = path.join(projectRoot, "bridge-token");
  await fs.writeFile(tokenPath, "test-bridge-token");
  const submittedJobs = [];
  let polls = 0;
  const bridge = http.createServer(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer test-bridge-token");
    response.setHeader("content-type", "application/json");
    if (request.method === "POST") {
      let body = "";
      request.setEncoding("utf8");
      for await (const chunk of request) {
        body += chunk;
      }
      submittedJobs.push(JSON.parse(body));
      response.writeHead(202);
      response.end(JSON.stringify({ jobId: "job-test-1", state: "running" }));
      return;
    }
    const state = jobStates[Math.min(polls, jobStates.length - 1)];
    polls += 1;
    if (state.beforeResponse) {
      await state.beforeResponse(submittedJobs[0]);
    }
    response.end(JSON.stringify({ jobId: "job-test-1", ...state.body }));
  });
  await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  return {
    tokenPath,
    submittedJobs,
    url: `http://127.0.0.1:${bridge.address().port}`,
    close: () => new Promise((resolve) => bridge.close(resolve)),
  };
}

test("submits the scene to the authenticated Runcrate bridge and stitches the result", async () => {
  const fixture = await createFixture();
  const bridge = await createBridge(fixture.projectRoot, [
    { body: { state: "running", exitCode: null, logs: ["Uploading to the GPU"] } },
    {
      beforeResponse: (job) => fs.writeFile(path.join(fixture.projectRoot, job.output), "gpu scene"),
      body: { state: "succeeded", exitCode: 0, logs: ["Uploading to the GPU", "GPU job finished"] },
    },
  ]);
  const server = createServer({
    python: "test-python",
    projectRoot: fixture.projectRoot,
    inputDirectory: path.join(fixture.projectRoot, "input"),
    captureDirectory: path.join(fixture.projectRoot, "output", "captured_faces"),
    outputVideo: path.join(fixture.projectRoot, "output", "final_movie.mp4"),
    probeVideoDuration: async () => 130,
    spawnFFmpeg: (command, args) => {
      const child = new FakeChild();
      setImmediate(async () => {
        await fs.writeFile(args.at(-1), Buffer.from("sample stitched movie"));
        child.emit("close", 0);
      });
      return child;
    },
    spawnProcess() { throw new Error("local processing must not run"); },
    runcrateBridgeUrl: bridge.url,
    runcrateBridgeTokenPath: bridge.tokenPath,
    runcrateInstance: "face-swap",
    bridgePollIntervalMs: 10,
  });

  await withServer(server, async (baseUrl) => {
    const started = await postJson(baseUrl, {
      sourceFace: "capture:face_manual.jpg",
      participantConsent: true,
      shutdownAfterJob: true,
    });
    assert.equal(started.status, 202);

    const status = await waitForState(baseUrl, "succeeded");
    const [job] = bridge.submittedJobs;
    assert.deepEqual(job, {
      instance: "face-swap",
      video: "output/clips/deepfake_scene.mp4",
      sourceFace: "output/captured_faces/face_manual.jpg",
      output: job.output,
      maxSeconds: 0,
      shutdownAfterJob: true,
    });
    assert.match(job.output, /^output\/\.deepfake_segment_.+\.mp4$/);
    assert.ok(status.logs.includes("GPU job finished"));

    assert.equal((await fetch(`${baseUrl}/api/output`)).status, 200);
  }).finally(async () => {
    await bridge.close();
    await fixture.cleanup();
  });
});

test("reports a failed Runcrate job without exposing an output", async () => {
  const fixture = await createFixture();
  const bridge = await createBridge(fixture.projectRoot, [
    { body: { state: "failed", exitCode: 2, logs: ["ERROR: instance is stopped"] } },
  ]);
  const server = createServer({
    projectRoot: fixture.projectRoot,
    inputDirectory: path.join(fixture.projectRoot, "input"),
    captureDirectory: path.join(fixture.projectRoot, "output", "captured_faces"),
    outputVideo: path.join(fixture.projectRoot, "output", "final_movie.mp4"),
    probeVideoDuration: async () => 130,
    spawnFFmpeg: (command, args) => {
      const child = new FakeChild();
      setImmediate(async () => {
        await fs.writeFile(args.at(-1), Buffer.from("clip"));
        child.emit("close", 0);
      });
      return child;
    },
    runcrateBridgeUrl: bridge.url,
    runcrateBridgeTokenPath: bridge.tokenPath,
    bridgePollIntervalMs: 10,
  });

  await withServer(server, async (baseUrl) => {
    await postJson(baseUrl, { sourceFace: "capture:face_manual.jpg", participantConsent: true });
    const status = await waitForState(baseUrl, "failed");
    assert.ok(status.logs.includes("ERROR: instance is stopped"));
    assert.equal((await fetch(`${baseUrl}/api/output`)).status, 404);
  }).finally(async () => {
    await bridge.close();
    await fixture.cleanup();
  });
});
