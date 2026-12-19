const QUALITIES = {
  video: [
    { label: "1080p", value: "1080" },
    { label: "720p", value: "720" },
    { label: "480p", value: "480" },
  ],
  audio: [
    { label: "320 kbps", value: "320" },
    { label: "128 kbps", value: "128" },
  ],
  image: [],
};

const $ = (id) => document.getElementById(id);
const form = $("form");
const urlInput = $("url");
const chips = $("chips");
const qBlock = $("quality-block");
const playlistOption = $("playlist-option");
const playlist = $("playlist");
const out = $("out");
const notice = document.createElement("div");
out.append(notice);
const bar = $("bar");
const tabs = [...document.querySelectorAll(".tab")];
const ink = document.querySelector(".tab-ink");

const state = { mode: "video", quality: { video: "720", audio: "320" } };
const queue = [];
let working = false;
const LINK_HINTS = {
  video: "Paste a public video post URL",
  audio: "Paste a public video post URL",
  image: "Paste a photo, carousel, or YouTube thumbnail link",
};

function moveInk() {
  const el = document.querySelector(".tab.active");
  ink.style.width = el.offsetWidth + "px";
  ink.style.transform = `translateX(${el.offsetLeft}px)`;
}

function renderChips() {
  const list = QUALITIES[state.mode];
  qBlock.hidden = list.length === 0;
  chips.replaceChildren(
    ...list.map((q) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.textContent = q.label;
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(state.quality[state.mode] === q.value));
      b.addEventListener("click", () => {
        state.quality[state.mode] = q.value;
        renderChips();
      });
      return b;
    })
  );
}

function setMode(mode) {
  if (mode === state.mode) return;
  state.mode = mode;
  urlInput.placeholder = LINK_HINTS[mode];
  playlistOption.hidden = mode === "image";
  tabs.forEach((t) => {
    const on = t.dataset.mode === mode;
    t.classList.toggle("active", on);
    t.setAttribute("aria-selected", String(on));
  });
  moveInk();
  qBlock.classList.add("swap");
  setTimeout(() => {
    renderChips();
    qBlock.classList.remove("swap");
  }, 180);
  notice.replaceChildren();
}

function say(text, isError, target = notice) {
  const p = document.createElement("p");
  p.className = "msg" + (isError ? " err" : "");
  p.textContent = text;
  target.replaceChildren(p);
}

function showFiles(job, { items, incomplete, archive, retry }) {
  const wrap = document.createElement("div");
  wrap.className = "files";
  if (archive) {
    const all = document.createElement("a");
    all.className = "file";
    all.href = archive.url;
    all.download = archive.filename;
    all.textContent = "Download All (ZIP)";
    wrap.append(all);
  }
  items.forEach((it) => {
    const a = document.createElement("a");
    a.className = "file";
    a.href = it.url;
    a.setAttribute("download", it.filename || "");
    const name = document.createElement("span");
    name.textContent = it.filename || it.label;
    const act = document.createElement("b");
    act.textContent = "[ save ]";
    a.append(name, act);
    wrap.append(a);
  });
  const expiry = document.createElement("p");
  expiry.className = "msg";
  expiry.textContent = incomplete
    ? "Some playlist entries were skipped. Save the available files within 10 minutes."
    : "Save your files within 10 minutes.";
  job.files.replaceChildren(wrap, expiry);
  if (retry) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chip";
    button.textContent = "Retry missing playlist items";
    button.addEventListener("click", () => {
      job.input.retry = retry;
      button.disabled = true;
      job.retryButton = button;
      enqueue(job);
    });
    job.files.append(button);
  }
}

function validUrl(v) {
  try {
    const u = new URL(v);
    return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password && !u.port;
  } catch {
    return false;
  }
}

tabs.forEach((t) => t.addEventListener("click", () => setMode(t.dataset.mode)));
window.addEventListener("resize", moveInk);

$("paste").addEventListener("click", async () => {
  try {
    urlInput.value = (await navigator.clipboard.readText()).trim();
    urlInput.focus();
  } catch {
    say("Clipboard blocked. Paste manually with Ctrl+V.", true);
  }
});

function enqueue(job) {
  queue.push(job);
  say(`Queued · ${job.label}`, false, job.status);
  void processQueue();
}

async function processQueue() {
  if (working) return;
  working = true;
  bar.classList.add("on");
  while (queue.length) await runJob(queue.shift());
  bar.classList.remove("on");
  working = false;
}

async function runJob(job) {
  let timer;
  let finished = false;
  say(`Preparing · ${job.label}`, false, job.status);
  if (job.input.playlist && typeof crypto.randomUUID === "function") {
    job.input.progressId = crypto.randomUUID();
    const url = `/api/progress/${job.input.progressId}`;
    const poll = async () => {
      try {
        const res = await fetch(url);
        if (!res.ok || finished) return;
        const { index, total, percent, converting } = await res.json();
        if (finished || !index) return;
        const position = total ? `${index}/${total}` : index;
        const message = converting ? `Checking MP4 ${position}`
          : `Downloading item ${position} · ${Math.round(percent)}%`;
        say(`${message} · ${job.label}`, false, job.status);
      } catch {
        // A status request can fail while the download continues.
      }
    };
    timer = setInterval(poll, 1000);
  }

  try {
    const res = await fetch("/api/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(job.input),
    });
    const data = res.headers.get("content-type")?.includes("application/json") ? await res.json() : null;
    if (!data || !res.ok || data.error) {
      say(data?.error || "The server is temporarily unavailable. Try again shortly.", true, job.status);
    } else if (data.items?.length) {
      say(`Ready · ${job.label}`, false, job.status);
      showFiles(job, data);
    } else {
      say("Nothing to download from that link.", true, job.status);
    }
  } catch {
    say("Could not reach the server. Check your connection and try again.", true, job.status);
  } finally {
    finished = true;
    clearInterval(timer);
    if (job.retryButton) job.retryButton.disabled = false;
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  const url = urlInput.value.trim();

  if (!validUrl(url)) {
    urlInput.classList.remove("bad");
    void urlInput.offsetWidth;
    urlInput.classList.add("bad");
    say("Enter an HTTP or HTTPS link without credentials or a custom port.", true);
    return;
  }

  notice.replaceChildren();
  const link = new URL(url);
  const playlistUrl = /^(?:(?:www|m|music)\.)?youtube\.com$/i.test(link.hostname) && /^\/playlist\/?$/.test(link.pathname);
  const input = {
    url, mode: state.mode, quality: state.quality[state.mode] || null,
    playlist: state.mode !== "image" && (playlist.checked || playlistUrl),
  };
  const id = input.playlist ? link.searchParams.get("list") : link.searchParams.get("v");
  const label = (input.playlist ? "YouTube playlist " : "") + (id || link.hostname + link.pathname).slice(0, 100);
  const card = document.createElement("section");
  const status = document.createElement("div");
  const files = document.createElement("div");
  card.append(status, files);
  out.append(card);
  enqueue({ input, label, status, files });
});

renderChips();
requestAnimationFrame(moveInk);
document.fonts && document.fonts.ready.then(moveInk);
