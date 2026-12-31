const { addonBuilder, getRouter } = require("stremio-addon-sdk");
const express = require("express");
const axios = require("./vsm-client");

// Override via the API_BASE_URL env var in Render's "Environment" tab if
// VSM's domain ever changes — every endpoint below is built from this one
// constant, so nothing else needs editing.
const API = process.env.API_BASE_URL || "https://vsmov.com/api";

// If posters/thumbnails show as black/broken for some titles, it's likely
// the image CDN (team.vsmov.com in particular) rejecting requests that
// don't carry its own site as Referer — the same hotlink protection that
// may affect the .m3u8 stream URLs. Flip this on in Render's Environment
// tab (no code change needed) if a direct-URL test in an incognito browser
// tab confirms that diagnosis; see README for the test steps.
const IMAGE_PROXY_ENABLED = String(process.env.IMAGE_PROXY_ENABLED || "false").toLowerCase() === "true";
const IMAGE_PROXY_REFERER = process.env.IMAGE_PROXY_REFERER || "https://vsmov.com/";

// From GET /api/the-loai (confirmed live response).
const GENRES = {
  "action-adventure": "Action & Adventure",
  "bi-an": "Bí Ẩn",
  "chien-tranh": "Chiến Tranh",
  "chinh-kich": "Chính Kịch",
  "chinh-tri-chien-tranh": "Chính Trị - Chiến Tranh",
  "chu-de-thuc-te": "Chủ Đề Thực Tế",
  "co-trang": "Cổ Trang",
  "drama": "Drama",
  "gia-dinh": "Gia Đình",
  "gia-tuong": "Giả Tưởng",
  "giat-gan": "Giật Gân",
  "hai": "Hài",
  "hanh-dong": "Hành Động",
  "hanh-dong-phieu-luu": "Hành Động & Phiêu Lưu",
  "hinh-su": "Hình Sự",
  "hoat-hinh": "Hoạt Hình",
  "hoc-duong": "Học Đường",
  "hon-nhan": "Hôn Nhân",
  "hu-cau": "Hư Cấu",
  "khoa-hoc-vien-tuong": "Khoa Học Viễn Tưởng",
  "khoa-hoc-vien-tuong-gia-tuong": "Khoa Học Viễn Tưởng & Giả Tưởng",
  "kiem-hiep": "Kiếm Hiệp",
  "kinh-di": "Kinh Dị",
  "lang-man": "Lãng Mạn",
  "lang-mang": "Lãng Mạng",
  "lgbt": "LGBT",
  "phieu-luu": "Phiêu Lưu",
  "phim-nhac": "Phim Nhạc",
  "phuctrangcodai": "Phục Trang Cổ Đại",
  "sci-fi-fantasy": "Sci-Fi & Fantasy",
  "thanh-xuan": "Thanh Xuân",
  "thieu-nhi": "Thiếu Nhi",
  "thuong-truong": "Thương Trường",
  "tien-hiep": "Tiên Hiệp",
  "tieu-thuyet-chuyen-the": "Tiểu Thuyết Chuyển Thể",
  "tinh-ban": "Tình Bạn",
  "tinh-tiet": "Tình Tiết",
  "tinh-yeu-ngot-ngao": "Tình Yêu Ngọt Ngào",
  "toi-pham": "Tội Phạm",
  "tra-thu": "Trả Thù",
  "truyen-hinh-thuc-te": "Truyền Hình Thực Tế",
  "vien-tuong": "Viễn Tưởng",
  "vo-hiep": "Võ Hiệp",
  "vo-thuat": "Võ Thuật",
  "xa-hoi-den": "Xã Hội Đen"
};

const ITEMS_PER_PAGE = Number(process.env.ITEMS_PER_PAGE) || 24;

const manifest = {
  id: "org.vsmov.stremio",
  version: "1.0.0",
  name: "VSM Phim",
  description: "Kho phim VSM (vsmov.com) – Phim Lẻ, Phim Bộ, Vietsub và Thuyết Minh.",
  resources: ["catalog", "meta", "stream"],
  types: ["movie", "series"],
  behaviorHints: { configurable: true },
  catalogs: [
    {
      type: "movie",
      id: "vsm-movie",
      name: "VSM - Phim lẻ",
      extra: [{ name: "search", isRequired: false }, { name: "skip", isRequired: false }]
    },
    {
      type: "series",
      id: "vsm-series",
      name: "VSM - Phim bộ",
      extra: [{ name: "search", isRequired: false }, { name: "skip", isRequired: false }]
    }
  ],
  idPrefixes: ["vsm:", "tt"]
};

// --- Helpers -----------------------------------------------------------

function normalizeImage(url) {
  // VSM sometimes returns poster_url as an empty object {} instead of a string.
  if (typeof url !== "string" || !url.startsWith("http")) return undefined;
  return url;
}

// Some titles have a valid poster_url but an empty/broken thumb_url, or the
// reverse — try one, fall back to the other, rather than showing nothing.
function pickImage(primaryUrl, fallbackUrl) {
  return normalizeImage(primaryUrl) || normalizeImage(fallbackUrl);
}

// Routes an image through our own server (with the right Referer header)
// instead of handing Stremio the raw CDN URL directly. Off by default —
// only turn on IMAGE_PROXY_ENABLED if testing confirms the CDN is
// rejecting hotlinked requests (see README).
function proxyImage(url) {
  if (!url) return undefined;
  if (!IMAGE_PROXY_ENABLED) return url;
  return `/img?url=${encodeURIComponent(url)}`;
}

// Catalog/search list items carry tmdb.type ("tv" | "movie"), which is far
// more reliable than KKPhim's category/type string guessing.
function listItemType(item, fallbackType = "movie") {
  const raw = String(item?.tmdb?.type || "").toLowerCase();
  if (raw === "tv") return "series";
  if (raw === "movie") return "movie";
  return fallbackType;
}

// Detail response uses movie.type: "single" | "series" directly.
function detailType(movie) {
  const raw = String(movie?.type || "").toLowerCase();
  if (raw === "series") return "series";
  if (raw === "single") return "movie";
  return "movie";
}

function mapItemToMeta(item, fallbackType) {
  return {
    id: `vsm:${item.slug}`,
    type: listItemType(item, fallbackType),
    name: item.name,
    poster: proxyImage(pickImage(item.poster_url, item.thumb_url)),
    description: item.origin_name || ""
  };
}

function cleanServerName(name) {
  return String(name || "Server")
    .replace(/\s+/g, " ")
    .trim();
}

function qualityLabel(quality) {
  const raw = String(quality || "").toUpperCase();
  if (raw.includes("4K") || raw.includes("2160")) return "4K";
  if (raw.includes("FHD") || raw.includes("1080")) return "1080p";
  if (raw.includes("HD") || raw.includes("720")) return "720p";
  if (raw.includes("CAM")) return "CAM";
  if (raw.includes("480")) return "480p";
  return raw || "";
}

// Confirmed transform: https://vX.streamvsmov.com/video/{uuid}
//                   -> https://vX.streamvsmov.com/stream/{uuid}/master.m3u8
// NOTE: if playback 403s in Stremio, this host enforces a Referer/Origin
// check and these URLs will need to be proxied through this server instead
// of handed to the player directly. Test with VLC first (see README).
function linkEmbedToM3u8(linkEmbed) {
  if (!linkEmbed || !linkEmbed.includes("/video/")) return null;
  return linkEmbed.replace("/video/", "/stream/") + "/master.m3u8";
}

async function fetchDetail(slug) {
  const response = await axios.get(`${API}/phim/${encodeURIComponent(slug)}`, { noCache: true });
  return response.data;
}

// Finds the server with the most episodes, used to enumerate meta.videos
// (actual stream resolution later checks every server, not just this one).
function bestServer(episodes) {
  if (!Array.isArray(episodes) || !episodes.length) return null;
  return episodes.reduce((best, server) => {
    const count = Array.isArray(server?.server_data) ? server.server_data.length : 0;
    const bestCount = Array.isArray(best?.server_data) ? best.server_data.length : 0;
    return count > bestCount ? server : best;
  }, episodes[0]);
}

// Resolves an IMDb id + season to a VSM slug by matching on exact TMDB id and
// season number (both present on VSM list items) rather than fuzzy title
// matching. Much more reliable than the KKPhim approach.
async function resolveImdbToSlug(imdbId, type, season) {
  let cinemeta;
  try {
    const metaType = type === "series" ? "series" : "movie";
    const response = await axios.get(
      `https://v3-cinemeta.strem.io/meta/${metaType}/${encodeURIComponent(imdbId)}.json`,
      { timeout: 8000 }
    );
    cinemeta = response.data?.meta;
  } catch (error) {
    console.log(`Cinemeta lookup failed for ${imdbId}: ${error.message}`);
    return null;
  }
  if (!cinemeta?.name) return null;

  let tmdbId = null;
  for (const link of Array.isArray(cinemeta.links) ? cinemeta.links : []) {
    const raw = String(link?.url || link?.id || link?.name || "");
    const match = raw.match(/tmdb[:/](\d+)/i);
    if (match) { tmdbId = match[1]; break; }
  }

  try {
    const result = await axios.get(`${API}/tim-kiem`, {
      params: { keyword: cinemeta.name, limit: 24 },
      timeout: 8000
    });
    const items = result.data?.items || [];
    const candidates = items.filter(item => {
      if (tmdbId && String(item?.tmdb?.id) !== String(tmdbId)) return false;
      if (!tmdbId && String(item?.imdb?.id || "") !== imdbId) return false;
      if (type === "series") return Number(item?.tmdb?.season) === Number(season);
      return true;
    });
    if (candidates[0]?.slug) return candidates[0].slug;
  } catch (error) {
    console.log(`VSM search failed while resolving ${imdbId}: ${error.message}`);
  }
  return null;
}

// --- Addon builder -------------------------------------------------------

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id, extra }) => {
  const search = extra?.search?.trim();
  const skip = Number(extra?.skip || 0);
  const page = Math.floor(skip / ITEMS_PER_PAGE) + 1;

  try {
    if (search) {
      const response = await axios.get(`${API}/tim-kiem`, {
        params: { keyword: search, limit: ITEMS_PER_PAGE, page }
      });
      const items = response.data?.items || [];
      const metas = items
        .map(item => mapItemToMeta(item, type))
        .filter(meta => meta.type === type);
      return { metas };
    }

    if (id?.startsWith("genre-")) {
      const genre = id.replace("genre-", "");
      if (!GENRES[genre]) return { metas: [] };
      // ASSUMPTION: mirrors KKPhim's /the-loai/{slug} filter endpoint shape.
      // Verify this path exists on VSM before relying on genre catalogs.
      const response = await axios.get(`${API}/the-loai/${genre}`, {
        params: { page }
      });
      const items = response.data?.items || response.data?.data?.items || [];
      const metas = items.map(item => mapItemToMeta(item, "movie"));
      return { metas };
    }

    // ASSUMPTION: /danh-sach/phim-le exists, mirroring the confirmed
    // /danh-sach/phim-bo?page=N endpoint. Verify once deployed.
    const endpoint = type === "series"
      ? `${API}/danh-sach/phim-bo`
      : `${API}/danh-sach/phim-le`;
    const response = await axios.get(endpoint, { params: { page } });
    const items = response.data?.items || [];

    const uniqueItems = Array.from(new Map(items.map(item => [item.slug, item])).values());
    const metas = uniqueItems.map(item => mapItemToMeta(item, type));
    return { metas };
  } catch (error) {
    console.error("Catalog error:", error.message);
    return { metas: [] };
  }
});

builder.defineMetaHandler(async ({ type, id }) => {
  try {
    if (!id || !id.startsWith("vsm:")) return { meta: null };
    const slug = id.slice("vsm:".length).split(":")[0];
    if (!slug) return { meta: null };

    const data = await fetchDetail(slug);
    const movie = data?.movie;
    if (!movie) return { meta: null };

    const meta = {
      id,
      type: detailType(movie),
      name: movie.name,
      poster: proxyImage(pickImage(movie.poster_url, movie.thumb_url)),
      background: proxyImage(pickImage(movie.thumb_url, movie.poster_url)),
      description: movie.content || "",
      releaseInfo: movie.year ? String(movie.year) : undefined,
      genres: Array.isArray(movie.category) ? movie.category.map(c => c.name) : undefined
    };

    if (meta.type === "series") {
      const seasonNumber = Number(movie?.tmdb?.season) || 1;
      const server = bestServer(data.episodes);
      const videos = (server?.server_data || []).map(ep => {
        const episodeNumber = parseInt(ep.name, 10) || 1;
        return {
          id: `${id}:${episodeNumber}`,
          title: `Tập ${ep.name}`,
          thumbnail: meta.background || meta.poster,
          season: seasonNumber,
          episode: episodeNumber
        };
      });
      meta.videos = videos;
    }

    return { meta };
  } catch (error) {
    console.error("Meta error:", error.message);
    return { meta: null };
  }
});

async function resolveStream({ type, id }) {
  let slug;
  let requestedEpisode = null;

  if (id.startsWith("vsm:")) {
    const parts = id.split(":");
    slug = parts[1];
    if (parts.length >= 3) requestedEpisode = Number(parts[2]);
  } else if (id.startsWith("tt")) {
    const parts = id.split(":");
    const imdbId = parts[0];
    const season = type === "series" ? Number(parts[1]) : null;
    requestedEpisode = type === "series" ? Number(parts[2]) : null;
    slug = await resolveImdbToSlug(imdbId, type, season);
    if (!slug) return { streams: [] };
  } else {
    return { streams: [] };
  }

  const data = await fetchDetail(slug);
  const movie = data?.movie;
  if (!movie || !Array.isArray(data.episodes) || !data.episodes.length) {
    return { streams: [] };
  }

  const movieName = movie.name || movie.origin_name || "VSM";
  const displayName = movie.year ? `${movieName} • ${movie.year}` : movieName;
  const resolution = qualityLabel(movie.quality);
  const streams = [];

  for (const server of data.episodes) {
    let episode;
    if (detailType(movie) === "series") {
      episode = (server.server_data || []).find(ep => parseInt(ep.name, 10) === requestedEpisode);
    } else {
      episode = (server.server_data || [])[0]; // movies have a single "Full" entry
    }
    if (!episode) continue;

    const url = linkEmbedToM3u8(episode.link_embed);
    if (!url) continue;

    const serverName = cleanServerName(server.server_name);
    streams.push({
      name: displayName,
      title: `VSM • ${serverName}${resolution ? ` • ${resolution}` : ""}${movie.lang ? ` • ${movie.lang}` : ""}`,
      url
    });
  }

  return { streams };
}

builder.defineStreamHandler(async ({ type, id }) => {
  try {
    return await resolveStream({ type, id });
  } catch (error) {
    console.error("Stream error:", error.message);
    return { streams: [] };
  }
});

// --- Server ---------------------------------------------------------------

const app = express();
const port = process.env.PORT || 7000;

// Only reachable in practice when IMAGE_PROXY_ENABLED=true, since that's
// the only condition under which proxyImage() ever points here.
app.get("/img", async (req, res) => {
  const target = req.query.url;
  if (typeof target !== "string" || !/^https:\/\//.test(target)) {
    return res.status(400).end();
  }
  try {
    const upstream = await axios.get(target, {
      responseType: "arraybuffer",
      timeout: 8000,
      noCache: true,
      headers: { Referer: IMAGE_PROXY_REFERER, Origin: IMAGE_PROXY_REFERER.replace(/\/$/, "") }
    });
    res.set("Content-Type", upstream.headers["content-type"] || "image/jpeg");
    res.set("Cache-Control", "public, max-age=86400");
    res.send(Buffer.from(upstream.data));
  } catch (error) {
    console.error("Image proxy error:", error.message);
    res.status(502).end();
  }
});

app.get("/configure", (req, res) => {
  const genreOptions = Object.entries(GENRES)
    .map(([slug, name]) => `
      <label class="option">
        <input type="checkbox" value="${slug}">
        <span>${name}</span>
      </label>`)
    .join("");

  res.send(`<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cấu hình VSM Phim</title>
<style>
  body { font-family: Arial, sans-serif; background: #0f0a23; color: #fff; margin: 0; padding: 24px; }
  .container { max-width: 760px; margin: 0 auto; }
  h1 { text-align: center; }
  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; margin: 16px 0; }
  .option { background: #1e1740; border: 1px solid #5c3cff; border-radius: 10px; padding: 10px; display: flex; align-items: center; gap: 10px; cursor: pointer; font-size: 14px; }
  .option input { width: 18px; height: 18px; accent-color: #a73cff; }
  button { width: 100%; padding: 16px; border: 0; border-radius: 12px; background: linear-gradient(90deg,#bd2cff,#5c3cff); color: #fff; font-size: 16px; font-weight: 700; cursor: pointer; margin-top: 8px; }
  .note { text-align: center; color: #aaa2bf; margin-top: 12px; font-size: 13px; }
</style>
</head>
<body>
<div class="container">
  <h1>⚙️ Cấu hình VSM Phim</h1>
  <div class="grid">
    <label class="option"><input type="checkbox" id="movie" checked><span>🎞️ Phim lẻ</span></label>
    <label class="option"><input type="checkbox" id="series" checked><span>🎬 Phim bộ</span></label>
  </div>
  <div class="grid" id="genres">${genreOptions}</div>
  <button onclick="installAddon()">🧩 CÀI VÀO STREMIO</button>
  <button onclick="copyManifest()">📋 SAO CHÉP ĐƯỜNG DẪN MANIFEST</button>
  <div class="note">Chọn danh mục rồi nhấn nút để cài hoặc lấy link manifest.</div>
</div>
<script>
function buildConfig() {
  const selected = [];
  if (document.getElementById("movie").checked) selected.push("movie");
  if (document.getElementById("series").checked) selected.push("series");
  document.querySelectorAll("#genres input:checked").forEach(i => selected.push(i.value));
  return selected.join(",");
}
function manifestPath() {
  return "/config/" + buildConfig() + "/manifest.json";
}
function installAddon() {
  window.location.href = "stremio://" + window.location.host + manifestPath();
}
function copyManifest() {
  const url = window.location.origin + manifestPath();
  navigator.clipboard.writeText(url);
  alert("Đã sao chép: " + url);
}
</script>
</body>
</html>`);
});

app.get("/config/:selected/configure", (req, res) => {
  res.redirect("/configure");
});

app.get("/config/:selected/manifest.json", (req, res) => {
  const selected = req.params.selected.split(",");
  const showMovie = selected.includes("movie");
  const showSeries = selected.includes("series");
  const selectedGenres = selected.filter(item => GENRES[item]);

  const catalogs = [];
  if (showMovie) catalogs.push(manifest.catalogs[0]);
  if (showSeries) catalogs.push(manifest.catalogs[1]);
  selectedGenres.forEach(genre => {
    catalogs.push({
      type: "movie",
      id: `genre-${genre}`,
      name: `VSM - ${GENRES[genre]}`,
      extra: [{ name: "skip", isRequired: false }]
    });
  });

  res.json({ ...manifest, catalogs });
});

app.use("/config/:selected", (req, res, next) => getRouter(builder.getInterface())(req, res, next));
app.get("/", (req, res) => res.redirect("/configure"));
app.use("/", getRouter(builder.getInterface()));

app.listen(port, () => {
  console.log(`VSM Stremio addon running on port ${port}`);
});