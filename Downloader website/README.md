# Download It

Save authorized public video posts as MP4 or MP3, or save photos from a supported post or carousel. The original Windows launcher and the Render container serve the same frontend and download API.

## Run on Windows

Install [Node.js 24 LTS](https://nodejs.org/), [Python 3.11 or newer](https://www.python.org/downloads/), [FFmpeg and FFprobe](https://ffmpeg.org/download.html), and [Deno](https://docs.deno.com/runtime/getting_started/installation/). Add Node, the FFmpeg executables and Deno to your PATH. Run the following in PowerShell from the repository root.

```powershell
py -m venv files/.venv
& .\files\.venv\Scripts\python.exe -m pip install -r files/requirements.txt
.\files\start.bat
```

Open [Download It](http://127.0.0.1:3000/). Check [server readiness](http://127.0.0.1:3000/healthz) to confirm the command-line tools are available. The server logs any missing tools.

## Deploy on Render Free

Push this directory, including `render.yaml`, to a Git repository. In Render, create a **Blueprint** from that repository. The blueprint configures one Docker Web Service on the Free plan. For manual setup, create a **Web Service**, select **Docker** and **Free**, set **Root Directory** to `files`, and set **Health Check Path** to `/healthz`. Once healthy, open the service's `onrender.com` URL.

Use these commands to build and run the same container locally with a Docker engine.

```sh
docker build -t download-it ./files
docker run --rm -p 127.0.0.1:3000:10000 download-it
```

[Render Free](https://render.com/docs/free) can sleep when idle and drops temporary files on restart. Downloads use the workspace's [outbound bandwidth allowance](https://render.com/pricing).

## Supported links

- **Video and MP3** use yt-dlp for supported individual posts from YouTube, TikTok, Instagram, Facebook, X, Reddit, Vimeo and Bluesky.
- In local mode, paste a YouTube playlist URL in Video or Audio. Direct playlist URLs are detected automatically. For a watch URL with a playlist, select **Download YouTube playlist** to download the list. Completed entries appear in playlist order and can be saved individually or together with **Download All (ZIP)**.
- Add more links in the same tab while a download is running to queue them. Playlist jobs show the current item and its download progress. If some entries are skipped, **Retry missing playlist items** keeps the completed files and tries the rest again while the result is available.
- In **Image** mode, a YouTube video URL downloads the highest-resolution thumbnail the extractor lists and the image host serves.
- **Image** uses gallery-dl for supported individual posts and carousels on Instagram, TikTok, X, Reddit and Bluesky, plus Imgur galleries. Every selected photo has its own save button. Direct JPG, PNG, WebP, GIF and AVIF URLs also work when the host returns an image.
- Platform support varies by post and hosting IP. Test with content you own or are allowed to download. A public Render instance uses no browser session or cookie file.

Locally, downloads are limited by available disk space and the source site. On Render, each job can run for up to two minutes and return up to 80 MiB. Render video and audio jobs skip videos with a known duration over ten minutes, and image jobs return up to 20 photos or a direct image up to 15 MiB. Both modes accept one active job at a time, skip live streams, and expire result links ten minutes after processing.
