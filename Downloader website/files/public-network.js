const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const dns = require("node:dns/promises");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const blocked = new net.BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) {
  blocked.addSubnet(address, bits);
}

class DownloadError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.status = status;
  }
}

function webUrl(value) {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) {
    throw new DownloadError("Use an HTTP or HTTPS link without credentials or a custom port.");
  }
  return url;
}

async function publicAddress(hostname) {
  if (hostname.startsWith("[") || !hostname.includes(".") || hostname.endsWith(".localhost")) {
    throw new DownloadError("This network address is not supported.");
  }
  const records = await dns.lookup(hostname, { all: true, family: 4 });
  if (!records.length || records.some(({ address }) => blocked.check(address))) {
    throw new DownloadError("This network address is not supported.");
  }
  return records[0].address;
}

async function requestPublic(url, { method = "GET", headers, signal } = {}) {
  const address = await publicAddress(url.hostname);
  const client = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.request(url, {
      agent: false,
      family: 4,
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, [{ address, family: 4 }]);
        else callback(null, address, 4);
      },
      method,
      headers,
      signal,
    }, resolve);
    request.setTimeout(15_000, () => request.destroy(new Error("Upstream request timed out")));
    request.on("error", reject);
    request.end();
  });
}

// Both extractors follow their own redirects. The proxy resolves every new destination
// and connects to the checked address, so a redirect or DNS change cannot select a private IP.
async function createProxy(controller, maxBytes) {
  const { signal } = controller;
  const sockets = new Set();
  let bytes = 0;

  function meter() {
    return new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          const error = new DownloadError("This download exceeds the server size limit.");
          callback(error);
          controller.abort(error);
        } else {
          callback(null, chunk);
        }
      },
    });
  }

  function track(socket) {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setTimeout(30_000, () => socket.destroy());
  }

  const server = http.createServer(async (req, res) => {
    // Plain HTTP is limited to read-only requests. HTTPS requests go through CONNECT.
    try {
      if (!["GET", "HEAD"].includes(req.method)) return res.writeHead(405).end();
      const url = webUrl(req.url);
      if (url.protocol !== "http:") return res.writeHead(400).end();
      const headers = {};
      for (const name of ["user-agent", "accept", "range", "referer"]) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      const upstream = await requestPublic(url, { method: req.method, headers, signal });
      const responseHeaders = { ...upstream.headers };
      delete responseHeaders["transfer-encoding"];
      delete responseHeaders.connection;
      res.writeHead(upstream.statusCode, responseHeaders);
      await pipeline(upstream, meter(), res, { signal });
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      else res.destroy();
    }
  });
  server.on("connection", track);
  server.on("connect", async (req, socket, head) => {
    // CONNECT must use HTTPS's standard port and must name exactly one host.
    socket.on("error", () => socket.destroy());
    try {
      const match = /^([a-z0-9.-]+):443$/i.exec(req.url);
      if (!match) throw new Error("Invalid tunnel target");
      const address = await publicAddress(match[1]);
      if (socket.destroyed || signal.aborted) return;
      const upstream = net.connect({ host: address, port: 443, family: 4 });
      track(upstream);
      upstream.once("error", () => socket.destroy());
      upstream.once("close", () => socket.destroy());
      socket.once("close", () => upstream.destroy());
      upstream.once("connect", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        socket.pipe(upstream);
        pipeline(upstream, meter(), socket, { signal }).catch(() => upstream.destroy());
      });
    } catch {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const close = () => {
    signal.removeEventListener("abort", close);
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) {
    close();
    signal.throwIfAborted();
  }
  return { url: `http://127.0.0.1:${server.address().port}`, close };
}

module.exports = { createProxy, DownloadError, requestPublic, webUrl };
