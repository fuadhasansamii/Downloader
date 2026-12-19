const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { createProxy, DownloadError, requestPublic, webUrl } = require("./public-network");

const VIDEO_QUALITIES = ["1080", "720", "480"];
const AUDIO_QUALITIES = ["320", "128"];
const IMAGE_TYPES = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
};
const IMAGE_EXTENSIONS = new Set([".jpeg", ...Object.values(IMAGE_TYPES)]);
const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 80 * 1024 * 1024;
const MAX_TRANSFER_BYTES = 100 * 1024 * 1024;
const FILENAME_ORDER = new Intl.Collator("en", { numeric: true });
const FILE_MARKER = "DOWNLOAD_IT_FILE:";
const PROGRESS_MARKER = "DOWNLOAD_IT_PROGRESS:";

function socialPost(url) {
  const host = url.hostname.replace(/^(www\.|m\.|mobile\.|web\.)/, "");
  const pathname = url.pathname;
  if (host === "youtube.com" || host === "youtu.be") {
    const hasVideo = host === "youtu.be" ? /^\/[\w-]{11}\/?$/.test(pathname)
      : (pathname === "/watch" && /^[\w-]{11}$/.test(url.searchParams.get("v") || ""))
        || /^\/(?:shorts|live|embed)\/[\w-]{11}\/?$/.test(pathname);
    if (hasVideo) return "video";
  }
  if (host === "instagram.com" && /^\/(?:[^/]+\/)?(?:p|reels?|tv)\/[\w-]+\/?$/.test(pathname)) return "both";
  if ((host === "tiktok.com" && /^\/(?:@[^/]+\/(?:video|photo)\/\d+|t\/[\w-]+|(?:embed(?:\/v2)?|v)\/\d+)\/?$/.test(pathname))
    || (["vm.tiktok.com", "vt.tiktok.com"].includes(host) && /^\/[\w-]+\/?$/.test(pathname))) return "both";
  if ((["facebook.com", "fb.com"].includes(host) && (/\/(?:videos|reels?|posts)\/[^/]+/.test(pathname)
    || /^\/share\/(?:r\/|v\/|p\/)?[\w-]+\/?$/.test(pathname)
    || (/^\/(?:watch\/?|video\.php)$/.test(pathname) && url.searchParams.has("v"))
    || (/^\/(?:story|permalink)\.php$/.test(pathname) && url.searchParams.has("story_fbid"))))
    || (host === "fb.watch" && /^\/[\w-]+\/?$/.test(pathname))) return "video";
  if (["x.com", "twitter.com"].includes(host) && /^\/(?:[^/]+|i\/web)\/status\/\d+(?:\/(?:photo|video)\/\d+)?\/?$/.test(pathname)) return "both";
  if ((["reddit.com", "old.reddit.com"].includes(host) && /^\/(?:r\/[^/]+\/)?comments\/[\w]+(?:\/[^/]+)?\/?$/.test(pathname))
    || (host === "redd.it" && /^\/[\w]+\/?$/.test(pathname))) return "both";
  if ((host === "vimeo.com" && /^\/(?:channels\/[^/]+\/|groups\/[^/]+\/videos\/)?\d+(?:\/[\w]+)?\/?$/.test(pathname))
    || (host === "player.vimeo.com" && /^\/video\/\d+\/?$/.test(pathname))) return "video";
  if (host === "imgur.com" && /^\/(?:a\/|gallery\/)?[\w-]+\/?$/.test(pathname)) return "image";
  if (host === "bsky.app" && /^\/profile\/[^/]+\/post\/[\w]+\/?$/.test(pathname)) return "both";
  return null;
}

function parseDownload(input, local = false) {
  if (!input || typeof input.url !== "string" || input.url.length > 2048) {
    throw new DownloadError("Enter a valid link of up to 2,048 characters.", 400);
  }
  const { mode, quality } = input;
  if (!["video", "audio", "image"].includes(mode)) throw new DownloadError("Invalid media type.", 400);
  if (mode === "video" && !VIDEO_QUALITIES.includes(quality)) throw new DownloadError("Invalid video quality.", 400);
  if (mode === "audio" && !AUDIO_QUALITIES.includes(quality)) throw new DownloadError("Invalid audio quality.", 400);

  let url;
  try {
    url = webUrl(input.url.trim());
  } catch {
    throw new DownloadError("Enter a valid HTTP or HTTPS link without credentials or a custom port.", 400);
  }
  url.hash = "";
  const youtube = /^(?:(?:www|m|music)\.)?youtube\.com$|^youtu\.be$/.test(url.hostname);
  const playlist = input.playlist === true || (mode !== "image" && youtube && /^\/playlist\/?$/.test(url.pathname));
  if (playlist) {
    if (!local) throw new DownloadError("YouTube playlist downloads are available in local mode.", 400);
    const list = url.searchParams.get("list") || "";
    if (mode === "image" || !youtube || !/^[\w-]{2,100}$/.test(list)) {
      throw new DownloadError("Paste a YouTube playlist link and choose Video or Audio.", 400);
    }
    const video = url.searchParams.get("v") || (url.hostname === "youtu.be" ? url.pathname.slice(1) : "");
    const target = list.startsWith("RD") && /^[\w-]{11}$/.test(video)
      ? `https://www.youtube.com/watch?v=${video}&list=${list}`
      : `https://www.youtube.com/playlist?list=${list}`;
    return { url: new URL(target), mode, quality, playlist };
  }
  const direct = mode === "image" && IMAGE_EXTENSIONS.has(path.extname(url.pathname).toLowerCase());
  const post = socialPost(url);
  const thumbnail = mode === "image" && post === "video"
    && /^(?:(?:www|m|mobile|web)\.)?youtube\.com$|^youtu\.be$/.test(url.hostname);
  if (thumbnail) return { url, mode, thumbnail };
  if (!direct && post !== "both" && post !== (mode === "image" ? "image" : "video")) {
    if (url.pathname === "/playlist" && url.hostname.replace(/^www\./, "") === "youtube.com") {
      throw new DownloadError("Select Download YouTube playlist to use this link.", 400);
    }
    throw new DownloadError("Use a supported single post for this media type or a direct image link in Image mode.", 400);
  }
  return { url, mode, quality, direct };
}

function run(command, args, { cwd, signal, onProgress, maxOutput = 8192 } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    const child = spawn(command, args, {
      cwd,
      detached: !windows,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let errorOutput = "";
    let output = "";
    let pending = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      if (!onProgress) {
        output = (output + data).slice(-maxOutput);
        return;
      }
      const lines = (pending + data).split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (line.startsWith(PROGRESS_MARKER)) {
          onProgress({ percent: parseFloat(line.slice(PROGRESS_MARKER.length)) || 0 });
        } else if (line.startsWith(FILE_MARKER)) {
          output += line + "\n";
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data) => { errorOutput = (errorOutput + data).slice(-8192); });
    function stop() {
      if (!child.pid) return;
      if (windows) {
        const killer = spawn("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
          stdio: "ignore", windowsHide: true,
        });
        killer.on("error", () => child.kill());
      } else {
        try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
          if (error.code !== "ESRCH") child.kill();
        }
      }
    }
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    let spawnError;
    child.once("error", (error) => { spawnError = error; });
    child.once("close", (code) => {
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) reject(signal.reason);
      else if (spawnError) reject(spawnError);
      else if (code !== 0) reject(new Error(errorOutput));
      else resolve(output);
    });
  });
}

function cookieArgs(allowCookies) {
  if (!allowCookies) return [];
  const filename = path.join(__dirname, "cookies.txt");
  if (fs.existsSync(filename)) return ["--cookies", filename];
  if (process.env.COOKIES_BROWSER) return ["--cookies-from-browser", process.env.COOKIES_BROWSER];
  return [];
}

function mediaArgs({ mode, quality, url, playlistIndex }, proxy, cookies, local) {
  const args = [
    "--ignore-config", "--no-plugin-dirs", "--no-remote-components", "--no-cache-dir",
    "--proxy", proxy, "--socket-timeout", "15",
    "--retries", "1", "--fragment-retries", "1", "--extractor-retries", "1",
    "--no-playlist", "--playlist-items", "1",
    ...(playlistIndex ? ["--progress", "--newline", "--progress-delta", "0.5", "--progress-template",
      `download:${PROGRESS_MARKER}%(progress._percent_str)s`]
      : ["--no-progress"]),
    "--no-mtime",
    "--restrict-filenames", "--match-filters", local ? "!is_live" : "!is_live & duration <=? 600",
    "--downloader", "dash,m3u8:native",
    "--downloader-args", "ffmpeg_i:-protocol_whitelist file,pipe",
    "--postprocessor-args", "ffmpeg_i:-protocol_whitelist file,pipe",
    "--no-simulate", "--print", `after_move:${FILE_MARKER}%(id)s\t%(filepath)s`,
    "-o", (playlistIndex ? `${playlistIndex}-` : "") + "%(title).80B-%(id).32B.%(ext)s",
    ...cookies,
  ];
  if (!local) args.push("--max-filesize", "80M");
  if (mode === "video") {
    const height = `[height<=?${quality}]`;
    args.push("-f", `bv${height}[ext=mp4][vcodec^=avc1]+ba[ext=m4a][acodec^=mp4a]/b${height}[ext=mp4][vcodec^=avc1][acodec^=mp4a]/bv${height}+ba/b${height}/bv${height}/b`,
      "--merge-output-format", "mp4/mkv");
  } else {
    args.push("-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", `${quality}K`);
  }
  return args.concat("--", url.href);
}

async function getPlaylistEntries(url, proxy, cookies, cwd, signal) {
  let output;
  try {
    output = await run("yt-dlp", [
      "--ignore-config", "--no-plugin-dirs", "--no-remote-components", "--no-cache-dir",
      "--proxy", proxy, "--socket-timeout", "15", "--retries", "1", "--extractor-retries", "1",
      "--yes-playlist", "--flat-playlist", "--skip-download",
      "--print", "%(playlist_index)s|%(id)s", ...cookies, "--", url.href,
    ], { cwd, signal, maxOutput: Infinity });
  } catch (error) {
    signal.throwIfAborted();
    const detail = extractorError(error, "video");
    if (detail.message.startsWith("Could not process this post.")) {
      throw new DownloadError("YouTube did not return the playlist. Check the full playlist link and its visibility.");
    }
    throw detail;
  }
  const entries = output.trim().split(/\r?\n/).flatMap((line) => {
    const match = /^(\d+)\|([\w-]{11})$/.exec(line);
    return match ? [{ index: Number(match[1]), id: match[2] }] : [];
  });
  if (!entries.length) throw new DownloadError("No videos were found in this YouTube playlist.");
  return entries;
}

async function saveImage(url, dir, signal, local, filename) {
  const maxBytes = local ? Infinity : MAX_IMAGE_BYTES;
  for (let redirects = 0; redirects <= 4; redirects++) {
    const response = await requestPublic(url, {
      signal,
      headers: { "User-Agent": "DownloadIt/1.0", Accept: Object.keys(IMAGE_TYPES).join(", ") },
    });
    const status = response.statusCode;
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
      response.destroy();
      url = webUrl(new URL(response.headers.location, url).href);
      continue;
    }
    const type = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (status !== 200 || !Object.hasOwn(IMAGE_TYPES, type)) {
      response.destroy();
      throw new DownloadError(status === 200 ? "The direct link did not return a supported image."
        : "The image host did not return this file. Check that the link is public and current.");
    }
    if (Number(response.headers["content-length"]) > maxBytes) {
      response.destroy();
      throw new DownloadError("The image exceeds 15 MiB.");
    }
    const extension = IMAGE_TYPES[type];
    const basename = path.posix.basename(url.pathname, path.posix.extname(url.pathname));
    const stem = basename.replace(/[^\w-]/g, "_").slice(0, 80) || "image";
    let bytes = 0;
    const limit = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > maxBytes) callback(new DownloadError("The image exceeds 15 MiB."));
        else callback(null, chunk);
      },
    });
    const target = path.join(dir, (filename || stem) + extension);
    try {
      await pipeline(response, limit, fs.createWriteStream(target, { flags: "wx" }), { signal });
    } catch (error) {
      await fs.promises.rm(target, { force: true });
      throw error;
    }
    return;
  }
  throw new DownloadError("The image link redirected too many times.");
}

async function downloadYoutubeThumbnail(url, dir, proxy, cookies, signal, local) {
  const id = url.pathname === "/watch" ? url.searchParams.get("v") : url.pathname.split("/").filter(Boolean).at(-1);
  if (!/^[\w-]{11}$/.test(id || "")) throw new DownloadError("Use a YouTube video or Shorts link.", 400);
  let thumbnails = [];
  let metadataError;
  try {
    const output = await run("yt-dlp", [
      "--ignore-config", "--no-plugin-dirs", "--no-remote-components", "--no-cache-dir",
      "--proxy", proxy, "--socket-timeout", "15", "--no-playlist", "--playlist-items", "1",
      "--skip-download", "--print", "%(thumbnails)j", ...cookies, "--",
      `https://www.youtube.com/watch?v=${id}`,
    ], { cwd: dir, signal, maxOutput: 256_000 });
    const metadata = JSON.parse(output.trim());
    if (Array.isArray(metadata)) thumbnails = metadata.filter((item) => item && typeof item.url === "string");
  } catch (error) {
    signal.throwIfAborted();
    metadataError = error;
  }
  const area = ({ width, height }) => (width || 0) * (height || 0);
  thumbnails.reverse();
  // Public YouTube image variants also work if the video metadata is unavailable.
  for (const [variant, width, height] of [["maxresdefault", 1280, 720], ["sddefault", 640, 480],
    ["hqdefault", 480, 360], ["mqdefault", 320, 180], ["default", 120, 90]]) {
    thumbnails.push({ url: `https://i.ytimg.com/vi/${id}/${variant}.jpg`, width, height });
  }
  thumbnails.sort((a, b) => area(b) - area(a));
  for (const thumbnail of thumbnails) {
    try {
      const source = webUrl(thumbnail.url);
      await saveImage(source, dir, signal, local, `youtube-${id}-thumbnail`);
      return;
    } catch {
      signal.throwIfAborted();
    }
  }
  if (metadataError && /private video|video unavailable|removed/i.test(metadataError.message)) {
    throw new DownloadError("This YouTube video is private, unavailable, or removed.");
  }
  throw new DownloadError("YouTube did not provide an accessible thumbnail for this video.");
}

function extractorError(error, mode) {
  if (error.code === "ENOENT") {
    return new DownloadError(`${mode === "image" ? "gallery-dl" : "yt-dlp"} is unavailable on the server.`, 503);
  }
  const message = String(error.message);
  if (/ffmpeg|ffprobe/i.test(message) && /not (?:found|installed)|could not find/i.test(message)) {
    return new DownloadError("FFmpeg and FFprobe are required for media conversion.", 503);
  }
  if (/login|log in|sign in|cookie|private|forbidden|unauthori[sz]ed|captcha|HTTP Error (?:401|403|429)/i.test(message)) {
    return new DownloadError("This post could not be accessed from the server. Check that it is public and opens without signing in.");
  }
  if (/unsupported|no suitable/i.test(message)) return new DownloadError("This link is currently unsupported for the selected media type.");
  if (/requested format is not available|no video formats/i.test(message)) {
    return new DownloadError("The platform did not provide a downloadable media format for this post.");
  }
  if (/timed out|connection reset|unable to download webpage/i.test(message)) {
    return new DownloadError("Could not reach the platform. Try again or paste the full post URL.");
  }
  if (/HTTP Error (?:404|410)|video unavailable|post (?:was )?(?:deleted|not found)|has been removed/i.test(message)) {
    return new DownloadError("The platform says this post is unavailable or has been removed. Open the original link to check it.");
  }
  if (/unable to extract|failed to extract|unable to parse/i.test(message)) {
    return new DownloadError("The downloader could not read this platform’s post. Try its full post URL instead of a share link.");
  }
  return new DownloadError("Could not process this post. Check the link and try another quality or media type.");
}

async function compatibleVideo(file, dir, quality, signal) {
  if (path.dirname(file) !== dir || !(await fs.promises.lstat(file)).isFile()) {
    throw new DownloadError("The video download did not produce a usable file.");
  }
  const height = Number(quality);
  const { streams } = JSON.parse(await run("ffprobe", [
    "-v", "error", "-protocol_whitelist", "file,pipe",
    "-show_entries", "stream=codec_type,codec_name,pix_fmt,height", "-of", "json", file,
  ], { cwd: dir, signal }));
  const video = streams.find(({ codec_type }) => codec_type === "video");
  const audio = streams.find(({ codec_type }) => codec_type === "audio");
  if (!video) throw new DownloadError("This post did not contain a video.");
  if (path.extname(file).toLowerCase() === ".mp4" && video.codec_name === "h264"
    && video.pix_fmt === "yuv420p" && video.height <= height && (!audio || audio.codec_name === "aac")) return file;

  const target = path.join(dir, path.parse(file).name + "-compatible.mp4");
  try {
    await run("ffmpeg", [
      "-nostdin", "-n", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", file,
      "-map", "0:v:0", "-map", "0:a:0?", "-vf", `scale=-2:trunc(min(ih\\,${height})/2)*2`,
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-threads", "2",
      "-c:a", "aac", "-ac", "2", "-movflags", "+faststart", target,
    ], { cwd: dir, signal });
  } catch {
    signal.throwIfAborted();
    throw new DownloadError("The post downloaded, but its video could not be converted to a playable MP4.");
  }
  return target;
}

async function downloadMedia(input, dir, controller, local, { onProgress, previous = [] } = {}) {
  const { mode, url, direct, thumbnail } = input;
  const { signal } = controller;
  signal.throwIfAborted();
  let proxy;
  const finalFiles = new Set(previous.map(({ filename }) => path.join(dir, filename)));
  const sourceIds = new Map(previous.map(({ filename, sourceId }) => [path.join(dir, filename), sourceId]));
  let incomplete = false;
  try {
    if (direct) {
      await saveImage(url, dir, signal, local);
    } else {
      proxy = await createProxy(controller, local ? Infinity : MAX_TRANSFER_BYTES);
      const cookies = cookieArgs(local);
      if (thumbnail) {
        await downloadYoutubeThumbnail(url, dir, proxy.url, cookies, signal, local);
      } else if (mode === "image") {
        const filter = "extension.lower() in ('jpg','jpeg','png','webp','gif','avif')";
        await run("gallery-dl", [
          "--config-ignore", "--no-input", "--proxy", proxy.url, "--http-timeout", "15",
          "--retries", "1", "--directory", dir, "--restrict-filenames", "ascii",
          "--cache-file", path.join(dir, "gallery-cache.sqlite3"),
          "--post-range", "1", "--filter", filter,
          ...(local ? [] : ["--range", `1-${MAX_IMAGES}`]),
          ...cookies, "--", url.href,
        ], { cwd: dir, signal });
      } else {
        try {
          await Promise.all(["ffmpeg", "ffprobe"].map((tool) => run(tool, ["-version"], { cwd: dir, signal })));
        } catch {
          signal.throwIfAborted();
          throw new DownloadError("Install FFmpeg and FFprobe, add them to PATH, then restart Download It.", 503);
        }
        const entries = input.playlist ? await getPlaylistEntries(url, proxy.url, cookies, dir, signal) : [null];
        const done = new Set(previous.map(({ filename, sourceId }) => `${filename.split("-")[0]}:${sourceId}`));
        const total = Math.max(entries.length, entries.at(-1)?.index || 0);
        let firstFailure;
        for (const entry of entries) {
          const prefix = entry && String(entry.index).padStart(5, "0");
          if (entry && done.has(`${prefix}:${entry.id}`)) continue;
          const current = entry ? {
            ...input, url: new URL(`https://www.youtube.com/watch?v=${entry.id}`), playlistIndex: prefix,
          } : input;
          if (entry) onProgress?.({ index: entry.index, total, percent: 0 });
          try {
            const output = await run("yt-dlp", mediaArgs(current, proxy.url, cookies, local), {
              cwd: dir, signal, onProgress: entry && onProgress
                ? ({ percent }) => onProgress({ index: entry.index, total, percent })
                : undefined,
            });
            const line = output.split(/\r?\n/).findLast((value) => value.startsWith(FILE_MARKER));
            const reported = line?.slice(FILE_MARKER.length).split("\t")[1];
            if (!reported) throw new DownloadError("No downloadable file was produced for this video.");
            const file = path.resolve(dir, reported);
            if (entry && mode === "video") onProgress?.({ converting: true, index: entry.index, total });
            const complete = mode === "video" ? await compatibleVideo(file, dir, input.quality, signal) : file;
            finalFiles.add(complete);
            if (entry) sourceIds.set(complete, entry.id);
          } catch (error) {
            signal.throwIfAborted();
            if (!input.playlist) throw error;
            incomplete = true;
            firstFailure ||= error;
          }
        }
        if (!finalFiles.size && firstFailure) throw firstFailure;
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DownloadError) throw error;
    const publicError = extractorError(error, mode);
    if (local && publicError.message.startsWith("Could not process this post.")) {
      const detail = String(error.message).split(/\r?\n/).filter(Boolean).at(-1) || error.name;
      console.warn(`Download failed (${url.hostname}, ${mode}): ${detail.replace(/https?:\/\/\S+/gi, "[link]").replace(/[\x00-\x1f\x7f]/g, "").slice(0, 320)}`);
    }
    throw publicError;
  } finally {
    proxy?.close();
  }

  const contents = await fs.promises.readdir(dir, { withFileTypes: true });
  const extensions = mode === "image" ? IMAGE_EXTENSIONS : new Set([mode === "video" ? ".mp4" : ".mp3"]);
  const files = [];
  for (const entry of contents.sort((a, b) => FILENAME_ORDER.compare(a.name, b.name))) {
    if (!entry.isFile() || !extensions.has(path.extname(entry.name).toLowerCase())) continue;
    const file = path.join(dir, entry.name);
    if (mode !== "image" && !finalFiles.has(file)) continue;
    const { size } = await fs.promises.stat(file);
    if (size > 0) files.push({ file, filename: entry.name, size, sourceId: sourceIds.get(file) });
  }
  if (!files.length) {
    const message = mode === "image" ? "No post images were found. Try the Video tab for clips."
      : local ? "No media matched this quality." : "No media matched this quality and the server's size and duration limits.";
    throw new DownloadError(message);
  }
  if (!local && files.reduce((total, file) => total + file.size, 0) > MAX_OUTPUT_BYTES) {
    throw new DownloadError("This download exceeds the server size limit.");
  }
  const keep = new Set(files.map(({ filename }) => filename));
  await Promise.all(contents.filter(({ name }) => !keep.has(name)).map(({ name }) =>
    fs.promises.rm(path.join(dir, name), { recursive: true, force: true })));
  return { files, incomplete };
}

module.exports = { downloadMedia, MAX_OUTPUT_BYTES, parseDownload, run };
