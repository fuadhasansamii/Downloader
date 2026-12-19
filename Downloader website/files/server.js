const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { downloadMedia, MAX_OUTPUT_BYTES, parseDownload, run } = require("./media");
const { DownloadError } = require("./public-network");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 3000);
const RENDER = process.env.RENDER === "true";
const LOCAL = !RENDER && process.env.NODE_ENV !== "production"
  && ["127.0.0.1", "::1", "localhost"].includes(HOST);
const JOB_TIME = 120_000;
const FILE_TTL = 10 * 60_000;
const STORAGE_LIMIT = 256 * 1024 * 1024;
const RATE_WINDOW = 5 * 60_000;
const RATE_LIMIT = 5;
const BODY_LIMIT = 8192;
const PAGES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/script.js", ["script.js", "text/javascript; charset=utf-8"]],
]);

const downloads = fs.mkdtempSync(path.join(os.tmpdir(), "download-it-"));
const results = new Map();
const progress = new Map();
const rate = new Map();
const dependencies = ["yt-dlp", "gallery-dl", "ffmpeg", "ffprobe", "deno"];
let missing = dependencies;
let activeJob;
let retainedBytes = 0;
let stopping = false;

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readInput(req) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new DownloadError("Send a JSON request.", 415);
  }
  if (Number(req.headers["content-length"]) > BODY_LIMIT) throw new DownloadError("Request is too large.", 413);
  let size = 0;
  const chunks = [];
  // Leave the socket available for a 413 response if the body exceeds the limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new DownloadError("Request is too large.", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new DownloadError("Invalid JSON request.", 400);
  }
}

function takeRateSlot(req) {
  if (LOCAL) return;
  // Render puts the client address first in this header.
  const forwarded = RENDER && req.headers["x-forwarded-for"]?.split(",")[0]?.trim();
  const client = forwarded && net.isIP(forwarded) ? forwarded : req.socket.remoteAddress;
  const now = Date.now();
  let bucket = rate.get(client);
  if (!bucket || bucket.until <= now) {
    if (rate.size >= 10_000) throw new DownloadError("The server is busy. Try again later.", 503);
    bucket = { until: now + RATE_WINDOW, count: 0 };
    rate.set(client, bucket);
  }
  if (bucket.count >= RATE_LIMIT) throw new DownloadError("Too many downloads. Try again in a few minutes.", 429);
  bucket.count++;
}

async function erase(dir) {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
    console.error(`Temporary file cleanup failed (${error.code}).`);
  });
}

async function expire(id, result) {
  if (result.readers || result.removing) return;
  result.removing = true;
  try {
    await fs.promises.rm(result.dir, { recursive: true, force: true, maxRetries: 3 });
    results.delete(id);
    retainedBytes -= result.bytes;
  } catch (error) {
    result.removing = false;
    console.error(`Temporary file cleanup failed (${error.code}).`);
  }
}

const sweep = setInterval(() => {
  const now = Date.now();
  for (const [id, result] of results) {
    if (result.expires <= now) void expire(id, result);
  }
  for (const [key, bucket] of rate) {
    if (bucket.until <= now) rate.delete(key);
  }
}, 30_000);
sweep.unref();

async function handleDownload(req, res) {
  const request = await readInput(req);
  const input = parseDownload(request, LOCAL);
  if (stopping || activeJob || (!LOCAL && retainedBytes + MAX_OUTPUT_BYTES > STORAGE_LIMIT)) {
    throw new DownloadError("The server is busy. Try again shortly.", 503);
  }
  takeRateSlot(req);
  const signature = input.playlist ? `${input.url.href}|${input.mode}|${input.quality}` : null;
  const previous = input.playlist && typeof request.retry === "string" ? results.get(request.retry) : null;
  if (input.playlist && request.retry && (!previous || previous.signature !== signature
    || !previous.incomplete || previous.expires <= Date.now())) {
    throw new DownloadError("The previous playlist result expired. Add the playlist again to start a new download.", 404);
  }
  const progressId = input.playlist && typeof request.progressId === "string"
    && /^[a-f0-9-]{36}$/.test(request.progressId) ? request.progressId : null;

  const controller = new AbortController();
  activeJob = controller;
  const cancel = () => {
    if (!res.writableFinished) controller.abort(new DownloadError("Download cancelled."));
  };
  res.on("close", cancel);
  if (res.destroyed) cancel();
  const timeout = LOCAL ? undefined
    : setTimeout(() => controller.abort(new DownloadError("The download timed out. Try a smaller post.", 504)), JOB_TIME);
  let dir;
  let retained = false;
  if (previous) previous.readers++;
  if (progressId) progress.set(progressId, {});
  try {
    dir = await fs.promises.mkdtemp(path.join(downloads, "job-"));
    for (const { file, filename } of previous?.files || []) {
      await fs.promises.link(file, path.join(dir, filename));
    }
    const { files, incomplete } = await downloadMedia(input, dir, controller, LOCAL, {
      previous: previous?.files,
      onProgress: progressId ? (update) => progress.set(progressId, update) : undefined,
    });
    controller.signal.throwIfAborted();
    const id = randomUUID();
    const bytes = files.reduce((total, file) => total + file.size, 0);
    const zipName = input.playlist ? `youtube-playlist-${input.mode === "audio" ? "mp3" : "mp4"}.zip` : null;
    results.set(id, { dir, files, bytes, zipName, signature, incomplete, expires: Date.now() + FILE_TTL, readers: 0 });
    retainedBytes += bytes;
    retained = true;
    json(res, 200, {
      items: files.map(({ filename }, index) => ({ url: `/files/${id}/${index}`, filename })),
      archive: zipName ? { url: `/files/${id}/all.zip`, filename: zipName } : null,
      incomplete,
      retry: input.playlist && incomplete ? id : null,
    });
  } finally {
    clearTimeout(timeout);
    res.off("close", cancel);
    if (previous) previous.readers--;
    if (progressId) progress.delete(progressId);
    if (dir && !retained) await erase(dir);
    activeJob = undefined;
  }
}

async function streamArchive(res, result) {
  const windows = process.platform === "win32";
  const venv = path.join(__dirname, ".venv", windows ? "Scripts/python.exe" : "bin/python");
  const installed = fs.existsSync(venv);
  const command = installed ? venv : windows ? "py" : "python3";
  const args = windows && !installed ? ["-3"] : [];
  const child = spawn(command, args.concat("-I", path.join(__dirname, "playlist-zip.py")), {
    cwd: result.dir, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill(); };
  res.once("close", stop);
  try {
    await once(child, "spawn");
  } catch {
    res.off("close", stop);
    await closed;
    throw new DownloadError("Install Python 3 to download the playlist as a ZIP.", 503);
  }

  child.stdin.on("error", () => child.kill());
  child.stdin.end(JSON.stringify(result.files.map(({ filename }) => filename)), "utf8");
  try {
    // Wait for the first ZIP bytes before committing the attachment headers.
    const chunks = child.stdout[Symbol.asyncIterator]();
    const first = await chunks.next();
    if (first.done) throw new DownloadError("Could not open the playlist ZIP. Check that Python 3 is installed.", 503);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${result.zipName}"`);
    res.setHeader("Cache-Control", "private, no-store");
    await pipeline((async function* () {
      yield first.value;
      yield* { [Symbol.asyncIterator]: () => chunks };
      if (await closed !== 0) throw new Error("Playlist ZIP creation failed");
    })(), res);
  } finally {
    res.off("close", stop);
    stop();
    await closed;
  }
}

async function sendResult(res, id, index) {
  const result = results.get(id);
  if (!result) return json(res, 404, { error: "Download link expired or was not found." });
  if (result.expires <= Date.now()) {
    void expire(id, result);
    return json(res, 404, { error: "Download link expired or was not found." });
  }
  if (index === "all.zip") {
    if (!result.zipName) return json(res, 404, { error: "Playlist ZIP was not found." });
    result.readers++;
    try {
      return await streamArchive(res, result);
    } finally {
      result.readers--;
      if (result.expires <= Date.now()) void expire(id, result);
    }
  }
  const item = result.files[index];
  if (!item) return json(res, 404, { error: "File was not found." });

  const encoded = encodeURIComponent(item.filename).replace(/['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  const fallback = item.filename.replace(/[^\w .-]/g, "_");
  result.readers++;
  try {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": item.size,
      "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
      "Cache-Control": "private, no-store",
    });
    await pipeline(fs.createReadStream(item.file), res);
  } finally {
    result.readers--;
    if (result.expires <= Date.now()) void expire(id, result);
  }
}

async function route(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  const { pathname } = new URL(req.url, "http://localhost");
  if (req.method === "POST" && pathname === "/api/download") return handleDownload(req, res);
  const job = /^\/api\/progress\/([a-f0-9-]{36})$/.exec(pathname);
  if (req.method === "GET" && job && progress.has(job[1])) return json(res, 200, progress.get(job[1]));
  if (req.method === "GET" && pathname === "/healthz") {
    return json(res, missing.length ? 503 : 200, { ready: missing.length === 0 });
  }
  if (req.method === "GET" && PAGES.has(pathname)) {
    const [filename, type] = PAGES.get(pathname);
    const bytes = await fs.promises.readFile(path.join(__dirname, filename));
    res.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length });
    return res.end(bytes);
  }
  const match = /^\/files\/([0-9a-f-]{36})\/(\d{1,8}|all\.zip)$/.exec(pathname);
  if (req.method === "GET" && match) return sendResult(res, match[1], match[2]);
  return json(res, 404, { error: "Not found." });
}

const server = http.createServer({
  requestTimeout: 15_000,
  headersTimeout: 10_000,
  connectionsCheckingInterval: 1000,
}, (req, res) => {
  route(req, res).catch((error) => {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    req.resume();
    if (error instanceof DownloadError) {
      if (error.status === 413) res.setHeader("Connection", "close");
      json(res, error.status, { error: error.message });
    } else {
      console.error(`Request failed (${error.code || error.name}).`);
      json(res, 500, { error: "The server could not finish this request." });
    }
  });
});

server.on("error", (error) => {
  console.error(`Download It could not start (${error.code || error.name}).`);
  void erase(downloads).then(() => { process.exitCode = 1; });
});
server.listen(PORT, HOST, async () => {
  console.log(`Download It is listening on ${HOST}:${server.address().port}`);
  const checks = await Promise.allSettled(dependencies.map((name) => {
    const flag = ["ffmpeg", "ffprobe"].includes(name) ? "-version" : "--version";
    return run(name, [flag], { signal: AbortSignal.timeout(15_000) });
  }));
  missing = dependencies.filter((_, index) => checks[index].status === "rejected");
  if (missing.length) console.warn(`Unavailable on PATH: ${missing.join(", ")}`);
});

function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(sweep);
  activeJob?.abort(new DownloadError("The server is restarting. Try again shortly.", 503));
  server.close(() => { void erase(downloads); });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
