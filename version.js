(() => {
  "use strict";
  const DISPLAY_ID = "ludmath-version";
  const REGISTRY_URL = "https://raw.githubusercontent.com/cedarparkjacob/sites/main/sites.json";
  const API = "https://api.github.com/repos/";
  if (document.getElementById(DISPLAY_ID)) return;

  const style = document.createElement("style");
  style.textContent = `
    #ludmath-version {
      position: fixed; right: 12px; bottom: 10px; z-index: 99999;
      font: 11px/1.4 system-ui, sans-serif; color: #8b93a7;
      opacity: 0.7; cursor: default; user-select: none;
    }
    #ludmath-version:hover { opacity: 1; }
  `;
  (document.head || document.documentElement).appendChild(style);

  const display = document.createElement("div");
  display.id = DISPLAY_ID;
  display.textContent = "Version…";
  (document.body || document.documentElement).appendChild(display);

  const normalize = value => {
    const path = (value || "/").split("?")[0].split("#")[0];
    return path.endsWith("/") ? path : path + "/";
  };

  async function getCommits(repo, path) {
    const commits = new Map();
    let page = 1;
    while (page <= 10) {
      const url = API + repo + "/commits?per_page=100&page=" + page +
        (path ? "&path=" + encodeURIComponent(path) : "");
      const response = await fetch(url, { headers: { Accept: "application/vnd.github+json" } });
      if (!response.ok) throw new Error("GitHub history unavailable (" + response.status + ")");
      const rows = await response.json();
      for (const item of rows) {
        commits.set(item.sha, item.commit?.author?.date || item.commit?.committer?.date || "");
      }
      if (rows.length < 100) break;
      page++;
    }
    return [...commits.values()].filter(Boolean).sort().reverse();
  }

  async function showVersion() {
    const response = await fetch(REGISTRY_URL, { cache: "no-store" });
    if (!response.ok) throw new Error("Page registry unavailable");
    const pages = await response.json();
    const currentPath = normalize(location.pathname);
    const currentHost = location.hostname.replace(/^www\\./, "").toLowerCase();
    const page = pages.find(item =>
      String(item.domain || "").toLowerCase() === currentHost &&
      normalize(item.route) === currentPath
    );
    if (!page) {
      display.textContent = "Version untracked";
      return;
    }

    const paths = page.paths?.length ? page.paths : [page.path || ""];
    const allDates = new Set();
    for (const path of paths) {
      const dates = await getCommits(page.repo, path);
      for (const date of dates) allDates.add(date);
    }
    const sorted = [...allDates].sort().reverse();
    const version = "v" + String(allDates.size).padStart(2, "0");
    display.textContent = version;
    display.title = "Page version " + version +
      (sorted[0] ? " · Last updated " + new Date(sorted[0]).toLocaleString() : "");
    const values = {
      "site-version": version,
      "site-updated": sorted[0] ? new Date(sorted[0]).toLocaleString() : "Unavailable",
      "site-commit": "Page history"
    };
    Object.entries(values).forEach(([id, value]) => {
      const element = document.getElementById(id);
      if (element) element.textContent = value;
    });
  }

  showVersion().catch(error => {
    console.error("[Page Version]", error);
    display.textContent = "Version unavailable";
    ["site-version", "site-updated", "site-commit"].forEach(id => {
      const element = document.getElementById(id);
      if (element) element.textContent = "Unavailable";
    });
  });
})();