//ORO-CONNECT — ORO MEDIA ROUTER v2 (production)
(function () {
  "use strict";
  if (window.OroMediaRouter && window.OroMediaRouter.version >= 2) return;

  var KB = 1024;
  var MB = 1024 * 1024;
  var USER_CFG = window.ORO_MEDIA_CONFIG || {};

  var CFG = {
    workerUrl: String(USER_CFG.r2WorkerUrl || USER_CFG.workerUrl || "").replace(/\/+$/, ""),
    publicBase: String(USER_CFG.r2PublicBase || USER_CFG.publicBase || "").replace(/\/+$/, ""),
    publicBucket: USER_CFG.publicBucket || "oro-public-media",
    privateBucket: USER_CFG.privateBucket || "oro-private-media",
    // "none" (default) | "supabase" (Supabase Image Transformation, Pro plan)
    imageTransform: USER_CFG.imageTransform || "none",
    signedUrlTtl: 3600,
    timeoutMs: 20 * 60 * 1000
  };

  /* Bucket duraan (legacy). Firestore keessatti docs duraa kanneen
     "Oro-image" / "Oro-private" kan ibsan ni hojjetu. */
  var LEGACY_BUCKETS = { "Oro-image": "public", "Oro-private": "private" };

  /* ------------------------------ LIMITS ------------------------------ */
  var LIMITS = Object.freeze({
    MB: MB,
    SMALL_MAX: 5 * MB,                 // <= 5 MB => Supabase, > 5 MB => R2
    STORY_MAX_SEC: 10,                 // story viidiyoo <= 10 sek
    STORY_IMAGE_SEC: 5,                // story suuraa agarsiisuu (<= 10 sek)
    VIDEO_MAX_SEC: 180,                // reels <= 3 daqiiqaa
    TOLERANCE_SEC: 0.5,
    PROFILE_IMAGE_MAX: 3 * MB,
    THUMBNAIL_MAX: 500 * KB,
    STORY_IMAGE_MAX: 5 * MB,
    STORY_VIDEO_MAX: 25 * MB,
    POST_IMAGE_MAX: 25 * MB,
    POST_VIDEO_MAX: 100 * MB,
    REEL_MAX: 100 * MB,
    AD_IMAGE_MAX: 5 * MB,
    CHAT_IMAGE_MAX: 25 * MB,
    CHAT_VIDEO_MAX: 100 * MB,
    VOICE_MAX: 25 * MB,
    AUDIO_MAX: 25 * MB,
    DOC_SMALL_MAX: 5 * MB,
    DOC_CHAT_MAX: 25 * MB,
    ORIGINAL_VIDEO_MAX: 100 * MB
  });
  window.ORO_MEDIA_LIMITS = LIMITS;

  var IMG3 = ["image/jpeg", "image/png", "image/webp"];
  var IMG4 = IMG3.concat(["image/gif"]);
  var VID3 = ["video/mp4", "video/webm", "video/quicktime"];
  var AUD = ["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/aac", "audio/wav"];

  /* kind -> folder, scope, max size per type, allowed MIME (null = chat classifier) */
  var KINDS = {
    Profile:   { folder: "profiles",   scope: "public",  image: LIMITS.PROFILE_IMAGE_MAX, mimes: IMG3 },
    Thumbnail: { folder: "thumbnails", scope: "public",  image: LIMITS.THUMBNAIL_MAX,     mimes: IMG3 },
    story:     { folder: "stories",    scope: "public",  image: LIMITS.STORY_IMAGE_MAX, video: LIMITS.STORY_VIDEO_MAX, mimes: IMG4.concat(["video/mp4", "video/webm"]) },
    Post:      { folder: "posts",      scope: "public",  image: LIMITS.POST_IMAGE_MAX,  video: LIMITS.POST_VIDEO_MAX,  mimes: IMG3.concat(VID3) },
    media:     { folder: "media",      scope: "public",  image: LIMITS.POST_IMAGE_MAX,  video: LIMITS.POST_VIDEO_MAX,  mimes: IMG3.concat(VID3) },
    reel:      { folder: "videos",     scope: "public",  video: LIMITS.REEL_MAX, mimes: VID3 },
    Ad:        { folder: "ads",        scope: "public",  image: LIMITS.AD_IMAGE_MAX, mimes: IMG4 },
    Audio:     { folder: "audio",      scope: "public",  audio: LIMITS.AUDIO_MAX, mimes: AUD },
    Original:  { folder: "originals",  scope: "private", video: LIMITS.ORIGINAL_VIDEO_MAX, mimes: VID3 },
    document:  { folder: "documents",  scope: "private", file: LIMITS.DOC_SMALL_MAX, mimes: null },
    chat:      { folder: "chats/media", scope: "private", image: LIMITS.CHAT_IMAGE_MAX, video: LIMITS.CHAT_VIDEO_MAX, audio: LIMITS.AUDIO_MAX, file: LIMITS.DOC_CHAT_MAX, mimes: null, needsChat: true },
    voice:     { folder: "chats/voice", scope: "private", audio: LIMITS.VOICE_MAX, mimes: AUD, needsChat: true }
  };

  var BLOCKED_EXT = /^(exe|msi|bat|cmd|com|scr|js|mjs|vbs|ps1|sh|apk|dmg|jar|html|htm|svg|php|dll|iso|lnk)$/i;
  var MIME_EXT = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
    "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
    "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3",
    "audio/aac": "aac", "audio/wav": "wav", "application/pdf": "pdf"
  };

  /* ------------------------------ HELPERS ------------------------------ */
  function err(msg, code) { var e = new Error(msg); if (code) e.code = code; return e; }
  function mbText(n) { return (n / MB).toFixed(n % MB ? 1 : 0) + " MB"; }
  function uuid() {
    if (window.crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  }
  function getAuth() {
    var a = window.auth;
    if (!a || !a.currentUser) throw err("Maaloo dura seeni.");
    return a;
  }
  async function idToken(force) { return await getAuth().currentUser.getIdToken(!!force); }
  function needWorker() {
    if (!CFG.workerUrl) throw err("Cloudflare R2 Worker URL (ORO_MEDIA_CONFIG.r2WorkerUrl) hin qophoofne.");
    return CFG.workerUrl;
  }
  function encPath(p) { return String(p).split("/").map(encodeURIComponent).join("/"); }
  function sbBase() { return String(window.supabaseUrl || "").replace(/\/+$/, ""); }

  var _roleUid = null, _rolePromise = null;
  async function ensureSupabaseAuth() {
    var uid = getAuth().currentUser.uid;
    if (typeof window.ensureSupabaseRole !== "function") throw err("Supabase authentication hin argamne.");
    if (_roleUid !== uid || !_rolePromise) {
      _roleUid = uid;
      _rolePromise = window.ensureSupabaseRole().catch(function (e) { _rolePromise = null; _roleUid = null; throw e; });
    }
    await _rolePromise;
    return uid;
  }

  function classify(file, opts) {
    opts = opts || {};
    var mime = String(opts.mimeType || file.type || "").split(";")[0].trim().toLowerCase();
    var ext = String(opts.ext || "").toLowerCase();
    if (!ext) {
      var nm = String(file.name || "");
      ext = nm.indexOf(".") >= 0 ? nm.split(".").pop().toLowerCase() : "";
    }
    if (!/^[a-z0-9]{1,10}$/.test(ext)) ext = "";
    var type = opts.fileType || "";
    if (!type) {
      if (mime.indexOf("image/") === 0) type = "image";
      else if (mime.indexOf("video/") === 0) type = "video";
      else if (mime.indexOf("audio/") === 0) type = "audio";
      else type = "file";
    }
    if (!ext) ext = MIME_EXT[mime] || "bin";
    return { mime: mime || "application/octet-stream", ext: ext, type: type };
  }

  /* --------------- Validate (sync) + route plan ---------------- */
  function validate(file, kind, opts) {
    opts = opts || {};
    var K = KINDS[kind];
    if (!K) throw err("Media kind hin beekamne: " + kind);
    if (!file || !file.size) throw err("Faayiliin duwwaa dha.");
    var c = classify(file, opts);
    if (BLOCKED_EXT.test(c.ext) || c.mime === "image/svg+xml" || c.mime === "text/html" || c.mime === "application/javascript") {
      throw err("Gosti faayilii kanaa nageenyaaf hin hayyamamu.");
    }
    if (K.mimes && K.mimes.indexOf(c.mime) < 0) {
      throw err("Gosti faayilii kun (" + c.mime + ") kutaa kanaaf hin hayyamamu.");
    }
    var max = K[c.type];
    if (!max) throw err("Gosti faayilii kun kutaa kanaaf hin hayyamamu.");
    if (file.size > max) {
      var label = c.type === "image" ? "Suuraan" : c.type === "video" ? "Viidiyoon" : c.type === "audio" ? "Sagaleen" : "Faayiliin";
      throw err(label + " " + mbText(max) + " ol ta'uu hin qabu.");
    }
    if (K.needsChat && !(opts.chatId && /^[A-Za-z0-9_-]{3,300}$/.test(String(opts.chatId)))) {
      throw err("Chat ID sirrii miti.");
    }
    return c;
  }

  function plan(file, kind, c) {
    var K = KINDS[kind];
    var priv = K.scope === "private";
    var provider;
    if (c.type === "video" || c.type === "audio") provider = "r2";      // seera 3
    else if (file.size <= LIMITS.SMALL_MAX) provider = "supabase";      // seera 1
    else provider = "r2";                                               // seera 2
    return {
      provider: provider,
      scope: priv ? "private" : "public",
      bucket: priv ? CFG.privateBucket : CFG.publicBucket
    };
  }

  function supabasePath(kind, uid, c, opts) {
    var K = KINDS[kind];
    var name = uuid() + "." + c.ext;
    return K.needsChat
      ? K.folder + "/" + opts.chatId + "/" + uid + "/" + name
      : K.folder + "/" + uid + "/" + name;
  }

  /* ------------------------------ XHR ------------------------------ */
  function xhrSend(o) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      var done = false;
      function fail(e) { if (!done) { done = true; reject(e); } }
      xhr.open(o.method, o.url, true);
      Object.keys(o.headers || {}).forEach(function (k) { xhr.setRequestHeader(k, o.headers[k]); });
      xhr.timeout = o.timeout || CFG.timeoutMs;
      if (typeof o.onXhr === "function") { try { o.onXhr(xhr); } catch (_) {} }
      if (xhr.upload && typeof o.onProgress === "function") {
        xhr.upload.addEventListener("progress", function (e) {
          if (e.lengthComputable && e.total > 0) o.onProgress((e.loaded / e.total) * 100);
        });
      }
      xhr.onload = function () {
        if (done) return; done = true;
        resolve({ status: xhr.status, text: xhr.responseText || "" });
      };
      xhr.onerror = function () { fail(err("Network error yeroo upload.", "network")); };
      xhr.ontimeout = function () { fail(err("Upload timeout.", "timeout")); };
      xhr.onabort = function () { fail(err("Upload cancelled.", "storage/canceled")); };
      try { xhr.send(o.body); } catch (e) { fail(e); }
    });
  }

  function parseJSON(t) { try { return JSON.parse(t); } catch (_) { return {}; } }

  async function workerJSON(path, body) {
    var res = await fetch(needWorker() + path, {
      method: "POST",
      Headers: { "Content-Type": "application/json", "Authorization": "Bearer " + (await idToken(false)) },
      body: JSON.stringify(body)
    });
    var data = {};
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) throw err(data.error || data.message || ("Media Worker error (HTTP " + res.status + ")."), "worker/" + res.status);
    return data;
  }

  /* ------------------------------ UPLOAD: SUPABASE ------------------------------ */
  async function uploadSupabase(file, kind, c, p, opts) {
    var uid = await ensureSupabaseAuth();
    var path = supabasePath(kind, uid, c, opts);
    var url = sbBase() + "/storage/v1/object/" + encodeURIComponent(p.bucket) + "/" + encPath(path);
    var token = await idToken(true);
    if (getAuth().currentUser.uid !== uid) throw err("Session jijjiirame.");
    var r = await xhrSend({
      method: "POST", url: url, body: file,
      Headers: {
        "apikey": String(window.supabaseKey || ""),
        "Authorization": "Bearer " + token,
        "Content-Type": c.mime,
        "Cache-Control": "max-age=31536000",
        "x-upsert": "false"
      },
      onXhr: opts.onXhr, onProgress: opts.onProgress
    });
    if (r.status < 200 || r.status >= 300) {
      var j = parseJSON(r.text);
      throw err(j.message || j.error || ("Supabase upload hin milkoofne (HTTP " + r.status + ")."), "supabase/" + r.status);
    }
    return {
      path: path,
      url: p.scope === "public" ? sbBase() + "/storage/v1/object/public/" + encodeURIComponent(p.bucket) + "/" + encPath(path) : ""
    };
  }

  /* ------------------------------ UPLOAD: R2 ------------------------------ */
  async function uploadR2(file, kind, c, p, opts) {
    var init = await workerJSON("/v1/upload/init", {
      kind: kind, contentType: c.mime, size: file.size, ext: c.ext,
      fileType: c.type, chatId: opts.chatId || null
    });
    if (!init || !init.key || !init.uploadUrl) throw err("R2 upload URL hin argamne.");
    if (opts.isCancelled && opts.isCancelled()) throw err("Upload cancelled.", "storage/canceled");
    var r = await xhrSend({
      method: "PUT", url: init.uploadUrl, body: file,
      Headers: Object.assign({}, init.headers || {}),
      onXhr: opts.onXhr, onProgress: opts.onProgress
    });
    if (r.status < 200 || r.status >= 300) {
      throw err("R2 upload hin milkoofne (HTTP " + r.status + ").", "r2/" + r.status);
    }
    try {
      await workerJSON("/v1/upload/complete", { bucket: init.bucket || p.bucket, key: init.key, kind: kind });
    } catch (e) {
      try { await workerJSON("/v1/delete", { bucket: init.bucket || p.bucket, key: init.key }); } catch (_) {}
      throw e;
    }
    var pub = "";
    if (p.scope === "public") {
      pub = init.publicUrl || (CFG.publicBase ? CFG.publicBase + "/" + encPath(init.key) : "");
      if (!pub) throw err("R2 public URL (ORO_MEDIA_CONFIG.r2PublicBase) hin qophoofne.");
    }
    return { path: init.key, url: pub, bucket: init.bucket || p.bucket };
  }

  /* ------------------------------ PUBLIC API ------------------------------ */
  async function upload(file, kind, opts) {
    opts = opts || {};
    getAuth();
    var c = validate(file, kind, opts);

    // Dheerina yeroo (daangaa dhuunfaa): story <= 10 sek, reel <= 3 daqiiqaa
    if (c.type === "video" && (kind === "story" || kind === "reel")) {
      var dur = await getMediaDuration(file);
      var cap = kind === "story" ? LIMITS.STORY_MAX_SEC : LIMITS.VIDEO_MAX_SEC;
      if (dur > cap + LIMITS.TOLERANCE_SEC) {
        throw err(kind === "story"
          ? "Viidiyoon story sekondii " + LIMITS.STORY_MAX_SEC + " ol ta'uu hin qabu!"
          : "Viidiyoon daqiiqaa 3 ol ta'uu hin danda'u!");
      }
    }
    if (opts.isCancelled && opts.isCancelled()) throw err("Upload cancelled.", "storage/canceled");

    var p = plan(file, kind, c);
    var res = p.provider === "supabase"
      ? await uploadSupabase(file, kind, c, p, opts)
      : await uploadR2(file, kind, c, p, opts);

    return {
      url: res.url,
      path: res.path,
      bucket: res.bucket || p.bucket,
      provider: p.provider,
      scope: p.scope,
      kind: kind,
      fileType: c.type,
      mimeType: c.mime,
      size: file.size,
      // Firestore keessatti kuusi (storageProvider/Bucket/Path)
      Firestore: {
        storageProvider: p.provider,
        storageBucket: res.bucket || p.bucket,
        storagePath: res.path
      }
    };
  }

  function normRef(ref) {
    if (!ref) return null;
    var provider = ref.provider || ref.storageProvider || "supabase";
    var bucket = ref.bucket || ref.storageBucket || "";
    var path = ref.path || ref.storagePath || "";
    if (!path) return null;
    return { provider: String(provider).toLowerCase(), bucket: bucket, path: path };
  }

  async function remove(ref) {
    var r = normRef(ref);
    if (!r) return false;
    var user = getAuth().currentUser;
    var path = String(r.path).trim().replace(/^\/+/, "");
    if (!path || path.indexOf("..") >= 0 || path.indexOf("\\") >= 0 || path.indexOf("//") >= 0) {
      throw err("Storage path sirrii miti.");
    }
    if (r.provider === "r2") {
      var rb = r.bucket || CFG.publicBucket;
      await workerJSON("/v1/delete", { bucket: rb, key: path });
      return true;
    }
    // Supabase
    var bucket = r.bucket || (/^chats\/|^voice_messages\//.test(path) ? "Oro-private" : CFG.publicBucket);
    if (LEGACY_BUCKETS[bucket]) {
      // Bucket duraa: dura RLS (abbaa isaa) yaali, yoo hin milkoofne Worker duraa fayyadami
      try {
        await ensureSupabaseAuth();
        var lq = await window.supabaseClient.storage.from(bucket).remove([path]);
        if (!lq.error && lq.data && lq.data.length) return true;
      } catch (_) { /* Worker duraatti darbi */ }
      var token = await idToken(true);
      if (getAuth().currentUser.uid !== user.uid) throw err("Firebase session jijjiirameera.");
      var resp = await fetch("https://oro-connect-ai.oroconnect1.workers.dev/", {
        method: "POST",
        Headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
        body: JSON.stringify({ task: "delete", filePath: path, bucket: bucket })
      });
      var out = {};
      try { out = await resp.json(); } catch (_) {}
      if (!resp.ok || out.success !== true) throw err(out.error || out.message || "Faayilii haquun hin milkoofne.");
      return true;
    }
    await ensureSupabaseAuth();
    var q = await window.supabaseClient.storage.from(bucket).remove([path]);
    if (q.error) throw q.error;
    return true;
  }

  function imageVariants(up) {
    var u = (up && up.url) || "";
    var out = { low: u, medium: u, high: u };
    if (u && up.provider === "supabase" && up.scope === "public" && CFG.imageTransform === "supabase") {
      var base = sbBase() + "/storage/v1/render/image/public/" + encodeURIComponent(up.bucket) + "/" + encPath(up.path);
      out.low = base + "?width=480&quality=55";
      out.medium = base + "?width=960&quality=70";
      out.high = base + "?width=1600&quality=80";
    }
    return out;
  }

  /* ------------------------ PRIVATE MEDIA: SIGNED URLs ------------------------ */
  var signCache = new Map();
  function sigKey(m) {
    var provider = String(m.storageProvider || m.provider || "supabase").toLowerCase();
    var bucket = m.storageBucket || m.bucket || "Oro-private";
    var path = m.storagePath || m.path || "";
    return provider + ":" + bucket + "/" + path;
  }
  function cachedSignedUrl(m) {
    if (!m || !(m.storagePath || m.path)) return "";
    var hit = signCache.get(sigKey(m));
    return hit && hit.exp > Date.now() ? hit.url : "";
  }
  async function resolveSigned(list) {
    if (!Array.isArray(list) || !list.length) return false;
    var user = window.auth && window.auth.currentUser;
    if (!user) return false;
    var todo = list.filter(function (m) { return m && (m.storagePath || m.path) && !cachedSignedUrl(m); });
    if (!todo.length) return true;
    var sb = [], r2 = [];
    todo.forEach(function (m) {
      (String(m.storageProvider || "supabase").toLowerCase() === "r2" ? r2 : sb).push(m);
    });
    var exp = Date.now() + (CFG.signedUrlTtl - 300) * 1000;
    var ok = true;

    if (sb.length) {
      try {
        await ensureSupabaseAuth();
        await Promise.all(sb.map(async function (m) {
          var bucket = m.storageBucket || "Oro-private";
          var path = m.storagePath;
          var isFile = m.type === "file" || m.type === "document";
          try {
            var q = isFile
              ? await window.supabaseClient.storage.from(bucket).createSignedUrl(path, CFG.signedUrlTtl, { download: m.fileName || true })
              : await window.supabaseClient.storage.from(bucket).createSignedUrl(path, CFG.signedUrlTtl);
            if (q.error || !q.data || !q.data.signedUrl) { ok = false; console.warn("[ORO-MEDIA] Signed URL failed:", path, q.error && q.error.message); return; }
            signCache.set(sigKey(m), { url: q.data.signedUrl, exp: exp });
          } catch (e) { ok = false; console.warn("[ORO-MEDIA] Signed URL error:", e); }
        }));
      } catch (e) { ok = false; console.warn("[ORO-MEDIA] Supabase role:", e); }
    }

    for (var i = 0; i < r2.length; i += 50) {
      var chunk = r2.slice(i, i + 50);
      try {
        var out = await workerJSON("/v1/sign", {
          Items: chunk.map(function (m) {
            var isFile = m.type === "file" || m.type === "document";
            return { bucket: m.storageBucket || CFG.privateBucket, key: m.storagePath, download: isFile ? (m.fileName || true) : null };
          })
        });
        (out.urls || []).forEach(function (u, idx) { if (u) signCache.set(sigKey(chunk[idx]), { url: u, exp: exp }); else ok = false; });
      } catch (e) { ok = false; console.warn("[ORO-MEDIA] R2 sign error:", e); }
    }
    return ok;
  }

  /* ------------------------------ DURATION ------------------------------ */
  function getMediaDuration(file) {
    return new Promise(function (resolve, reject) {
      if (!file) return reject(err("Faayiliin hin jiru."));
      var isAudio = String(file.type || "").indexOf("audio/") === 0;
      var el = document.createElement(isAudio ? "audio" : "video");
      var url = URL.createObjectURL(file);
      var timer = setTimeout(function () { cleanup(); reject(err("Viidiyoo dubbisuun hin danda'amne (timeout).")); }, 15000);
      function cleanup() { clearTimeout(timer); try { URL.revokeObjectURL(url); } catch (_) {} el.removeAttribute("src"); try { el.load(); } catch (_) {} }
      el.preload = "metadata";
      el.muted = true;
      el.onloadedmetadata = function () {
        var d = el.duration;
        if (!isFinite(d) || d <= 0) {
          // Faayilii MediaRecorder tokko tokko Infinity dha: seek gochuun sirreessi
          el.currentTime = 1e101;
          el.ontimeupdate = function () {
            el.ontimeupdate = null;
            var dd = el.duration;
            cleanup();
            if (isFinite(dd) && dd > 0) resolve(dd); else reject(err("Yeroo viidiyoo dubbisuun hin danda'amne."));
          };
          return;
        }
        cleanup();
        resolve(d);
      };
      el.onerror = function () { cleanup(); reject(err("Viidiyoon kun manca'eera ykn brawuzarii kanaan hin deeggaramu.")); };
      el.src = url;
    });
  }
  window.getMediaDuration = getMediaDuration;

  window.OroMediaRouter = Object.freeze({
    version: 2,
    Config: CFG,
    Limits: LIMITS,
    Kinds: KINDS,
    validate: validate,
    plan: function (file, kind, opts) { return plan(file, kind, validate(file, kind, opts)); },
    upload: upload,
    remove: remove,
    imageVariants: imageVariants,
    cachedSignedUrl: cachedSignedUrl,
    resolveSigned: resolveSigned,
    getMediaDuration: getMediaDuration
  });
})();
