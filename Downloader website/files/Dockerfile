FROM denoland/deno:bin-2.9.9 AS deno
FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3-venv \
    && rm -rf /var/lib/apt/lists/*

COPY --from=deno /deno /usr/local/bin/deno
WORKDIR /app
COPY requirements.txt ./
RUN python3 -m venv /opt/downloader \
    && /opt/downloader/bin/pip install --no-cache-dir -r requirements.txt

COPY index.html style.css script.js server.js media.js public-network.js ./
ENV PATH=/opt/downloader/bin:$PATH \
    DENO_DIR=/tmp/deno \
    HOST=0.0.0.0 \
    PORT=10000 \
    NODE_ENV=production
RUN yt-dlp --version && gallery-dl --version && deno --version \
    && ffmpeg -version && ffprobe -version

USER node
EXPOSE 10000
CMD ["node", "server.js"]
