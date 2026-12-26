/* LearnIt frontend - vanilla JS, no build step */
const $ = (s, el = document) => el.querySelector(s);
const app = $("#app");
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const norm = s => String(s).toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

function renderRich(s) {
  let out = esc(s ?? "");
  const blocks = [];
  out = out.replace(/```(?:[a-zA-Z0-9_-]+)?\n?([\s\S]*?)```/g, (_, code) => {
    blocks.push(`<pre><code>${code.trim()}</code></pre>`);
    return `@@BLOCK${blocks.length - 1}@@`;
  });
  out = out.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  out = out.replace(/\n/g, "<br>");
  blocks.forEach((b, i) => { out = out.replace(`@@BLOCK${i}@@`, b); });
  return out;
}

function typesetMath(root = document.body) {
  if (typeof window.renderMathInElement !== "function" || !root) return;
  try {
    window.renderMathInElement(root, {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "$", right: "$", display: false },
        { left: "\\(", right: "\\)", display: false },
        { left: "\\[", right: "\\]", display: true },
      ],
      throwOnError: false,
    });
  } catch {}
}

let speakingBtn = null;
function stopSpeech() {
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  if (speakingBtn) {
    speakingBtn.classList.remove("on");
    speakingBtn.textContent = "🔊 Listen";
    speakingBtn = null;
  }
}
function toggleSpeak(text, btn) {
  if (!("speechSynthesis" in window)) return alert("Read-aloud is not supported in this browser.");
  if (speakingBtn === btn) return stopSpeech();
  stopSpeech();
  const clean = String(text || "").replace(/```[\s\S]*?```/g, " code example ").replace(/[$`*_#]/g, "");
  const u = new SpeechSynthesisUtterance(clean);
  u.rate = 0.96;
  speakingBtn = btn;
  btn.classList.add("on");
  btn.textContent = "⏹ Stop";
  u.onend = u.onerror = () => { if (speakingBtn === btn) stopSpeech(); };
  window.speechSynthesis.speak(u);
}

async function api(path, opts = {}) {
  const r = await fetch("/api" + path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) {
    const err = new Error(data.error || "Request failed (" + r.status + ")");
    if (data.upgrade_required) { err.upgrade_required = true; err.feature = data.feature || "pro"; }
    throw err;
  }
  return data;
}
const post = (p, body) => api(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });

function uploadWithProgress(path, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api" + path);
    xhr.upload.onprogress = e => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded, e.total);
    };
    xhr.upload.onload = () => { if (onProgress) onProgress(1, 1, true); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || "{}"); } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && !data.error) resolve(data);
      else {
        const err = new Error(data.error || "Request failed (" + xhr.status + ")");
        if (data.upgrade_required) { err.upgrade_required = true; err.feature = data.feature || "pro"; }
        reject(err);
      }
    };
    xhr.onerror = () => reject(new Error("Network error while uploading. Please try again."));
    xhr.send(formData);
  });
}


/* ------------------------------------------------------------------ IndexedDB offline cache & sync queue */
const IDB_NAME = "learnit_offline_v1";
function openIDB() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) return reject(new Error("No IndexedDB"));
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function cacheSet(key, val) {
  try {
    const db = await openIDB();
    await new Promise((res, rej) => {
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(val, key);
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
  } catch {}
}
async function cacheGet(key) {
  try {
    const db = await openIDB();
    return await new Promise((res, rej) => {
      const tx = db.transaction("kv", "readonly");
      const r = tx.objectStore("kv").get(key);
      r.onsuccess = () => res(r.result ?? null);
      r.onerror = () => rej(r.error);
    });
  } catch { return null; }
}
async function queueResult(cid, payload) {
  const q = (await cacheGet("pending_results")) || [];
  q.push({ cid, payload, at: Date.now() });
  await cacheSet("pending_results", q);
}
async function flushQueuedResults() {
  if (!navigator.onLine) return;
  const q = (await cacheGet("pending_results")) || [];
  if (!q.length) return;
  const left = [];
  for (const item of q) {
    try { await post(`/courses/${item.cid}/result`, item.payload); }
    catch { left.push(item); }
  }
  await cacheSet("pending_results", left);
  if (left.length < q.length) refreshStats().catch(() => {});
}
window.addEventListener("online", () => flushQueuedResults());

let course = null;        // currently opened course (full payload)
let chatHistory = [];
let currentUser = null;   // {email, name, is_admin, plan, plan_until, has_stripe}
let userPlan = "free";
let plansMeta = null;
let stripeEnabled = false;
let authMode = "login";
const isPro = () => userPlan === "pro";

async function refreshAuth() {
  try {
    const a = await api("/auth/me");
    currentUser = a.signed_in ? a.user : null;
    userPlan = a.plan || "free";
    plansMeta = a.plans || plansMeta;
    stripeEnabled = Boolean(a.stripe_enabled);
  } catch {
    currentUser = null;
    userPlan = "free";
  }
  const btn = $("#authBtn");
  if (btn) {
    if (currentUser) {
      btn.textContent = currentUser.name;
      btn.classList.add("signed");
      btn.title = "Signed in as " + currentUser.email;
    } else {
      btn.textContent = "Sign in";
      btn.classList.remove("signed");
      btn.title = "Sign in to save progress to your account";
    }
  }
  const pb = $("#proBtn");
  if (pb) {
    pb.classList.toggle("active", isPro());
    pb.textContent = isPro() ? "✦ PRO" : "✦ Upgrade";
    pb.title = isPro() ? "LearnIt Pro active — view plan" : "Upgrade to LearnIt Pro";
  }
  const ab = $("#adminBtn");
  if (ab) ab.classList.toggle("hidden", !(currentUser && currentUser.is_admin));
}

function openProModal(reason = "") {
  const m = $("#proModal");
  if (!m) return;
  const rEl = $("#proReason");
  if (reason) { rEl.textContent = reason; rEl.classList.remove("hidden"); }
  else { rEl.textContent = ""; rEl.classList.add("hidden"); }
  if (plansMeta) {
    if ($("#freeMaxCourses")) $("#freeMaxCourses").textContent = plansMeta.free.max_courses;
    if ($("#proMaxCourses")) $("#proMaxCourses").textContent = plansMeta.pro.max_courses;
    if ($("#proPriceTxt")) $("#proPriceTxt").textContent = plansMeta.pro.price;
  }
  const activeBox = $("#proActiveBox");
  const upBtn = $("#upgradeGoBtn");
  const mgBtn = $("#manageSubBtn");
  if (isPro()) {
    activeBox.classList.remove("hidden");
    const until = currentUser?.plan_until;
    $("#proUntilTxt").textContent = until === "lifetime" ? "Lifetime Pro access unlocked." : until ? `Active until ${fmtDate(until)}.` : "Pro access active.";
    mgBtn.classList.toggle("hidden", !(currentUser?.has_stripe && stripeEnabled));
    upBtn.textContent = "✦ Pro Active";
    upBtn.disabled = true;
  } else {
    activeBox.classList.add("hidden");
    mgBtn.classList.add("hidden");
    upBtn.disabled = false;
    upBtn.textContent = currentUser
      ? (stripeEnabled ? `Upgrade to Pro (${plansMeta?.pro?.price || "$7 / month"})` : "Upgrade via Pro Access Code ↓")
      : "Sign in to Upgrade";
  }
  $("#redeemMsg").textContent = "";
  m.classList.remove("hidden");
}

if ($("#proBtn")) $("#proBtn").onclick = () => openProModal();
if ($("#proClose")) $("#proClose").onclick = () => $("#proModal").classList.add("hidden");
if ($("#proModal")) $("#proModal").onclick = e => { if (e.target.id === "proModal") $("#proModal").classList.add("hidden"); };

if ($("#upgradeGoBtn")) {
  $("#upgradeGoBtn").onclick = async e => {
    if (!currentUser) {
      $("#proModal").classList.add("hidden");
      openAuthModal("register");
      return;
    }
    if (!stripeEnabled) {
      $("#promoIn").focus();
      $("#redeemMsg").style.color = "var(--teal)";
      $("#redeemMsg").textContent = "Enter a Pro access code below, or ask the site admin to enable Stripe checkout.";
      return;
    }
    const b = e.target; b.disabled = true; b.innerHTML = '<span class="spin"></span>Opening secure Stripe checkout…';
    try {
      const r = await post("/billing/checkout", {});
      if (r.url) location.href = r.url;
    } catch (err) {
      alert(err.message);
      b.disabled = false; b.textContent = "Upgrade to Pro";
    }
  };
}

if ($("#manageSubBtn")) {
  $("#manageSubBtn").onclick = async e => {
    const b = e.target; b.disabled = true; b.textContent = "Opening portal…";
    try {
      const r = await post("/billing/portal", {});
      if (r.url) location.href = r.url;
    } catch (err) { alert(err.message); b.disabled = false; b.textContent = "Manage billing"; }
  };
}

if ($("#redeemForm")) {
  $("#redeemForm").onsubmit = async e => {
    e.preventDefault();
    const code = $("#promoIn").value.trim();
    const msg = $("#redeemMsg");
    if (!code) return;
    if (!currentUser) {
      $("#proModal").classList.add("hidden");
      openAuthModal("login");
      return;
    }
    const b = $("#redeemBtn"); b.disabled = true; b.textContent = "Checking…";
    msg.textContent = "";
    try {
      const r = await post("/billing/redeem", { code });
      playSfx("win");
      $("#promoIn").value = "";
      await refreshAuth();
      openProModal();
      msg.style.color = "var(--g)";
      msg.textContent = r.plan_until === "lifetime" ? "✦ Lifetime LearnIt Pro unlocked!" : `✦ LearnIt Pro unlocked until ${fmtDate(r.plan_until)}!`;
      route();
    } catch (err) {
      msg.style.color = "var(--r)";
      msg.textContent = err.message;
    } finally {
      b.disabled = false; b.textContent = "Redeem";
    }
  };
}

function openAuthModal(mode = "login") {
  authMode = mode;
  const modal = $("#authModal");
  $("#authErr").textContent = "";
  if (currentUser) {
    $("#authTitle").textContent = "Your account";
    $("#authSignedOut").classList.add("hidden");
    $("#authSignedIn").classList.remove("hidden");
    $("#acctName").textContent = currentUser.name;
    $("#acctEmail").textContent = currentUser.email;
  } else {
    $("#authSignedOut").classList.remove("hidden");
    $("#authSignedIn").classList.add("hidden");
    setAuthMode(mode);
  }
  modal.classList.remove("hidden");
}

let resetToken = null;
function setAuthMode(mode) {
  authMode = mode;
  $("#authErr").textContent = "";
  $("#authOk").textContent = "";
  const f = $("#authForm");
  const isForgot = mode === "forgot";
  const isReset = mode === "reset";
  $("#authTitle").textContent = mode === "register" ? "Create your account" : isForgot ? "Reset password" : isReset ? "Choose a new password" : "Sign in to LearnIt";
  $("#authNameWrap").classList.toggle("hidden", mode !== "register");
  if ($("#ageGateWrap")) $("#ageGateWrap").classList.toggle("hidden", mode !== "register");
  if (f.age_confirmed) f.age_confirmed.required = (mode === "register");
  f.email.parentElement && (f.email.previousElementSibling.classList.toggle("hidden", isReset), f.email.classList.toggle("hidden", isReset));
  f.email.required = !isReset;
  f.password.previousElementSibling.classList.toggle("hidden", isForgot);
  f.password.classList.toggle("hidden", isForgot);
  f.password.required = !isForgot;
  $("#forgotLink").classList.toggle("hidden", mode !== "login");
  $("#authSubmit").textContent = mode === "register" ? "Create account" : isForgot ? "Send reset link" : isReset ? "Save new password" : "Sign in";
  f.password.autocomplete = (mode === "register" || isReset) ? "new-password" : "current-password";
  document.querySelectorAll("[data-amode]").forEach(b => b.classList.toggle("on", b.dataset.amode === mode));
}
$("#forgotLink").onclick = () => setAuthMode("forgot");

$("#authBtn").onclick = () => openAuthModal("login");
$("#authClose").onclick = () => $("#authModal").classList.add("hidden");
$("#authModal").onclick = e => { if (e.target.id === "authModal") $("#authModal").classList.add("hidden"); };
document.querySelectorAll("[data-amode]").forEach(b => b.onclick = () => setAuthMode(b.dataset.amode));

$("#authForm").onsubmit = async e => {
  e.preventDefault();
  const f = e.target;
  const btn = $("#authSubmit");
  $("#authErr").textContent = "";
  $("#authOk").textContent = "";
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span>Working…';
  try {
    if (authMode === "forgot") {
      const r = await post("/auth/forgot", { email: f.email.value.trim() });
      $("#authOk").textContent = r.message || "Reset link sent.";
      return;
    }
    if (authMode === "reset") {
      await post("/auth/reset", { token: resetToken, password: f.password.value });
      resetToken = null;
      f.reset();
      $("#authModal").classList.add("hidden");
      await refreshAuth();
      alert("Password updated! You are now signed in.");
      location.hash = "";
      route();
      return;
    }
    const endpoint = authMode === "register" ? "/auth/register" : "/auth/login";
    const body = { email: f.email.value.trim(), password: f.password.value };
    if (authMode === "register") {
      body.name = f.name.value.trim();
      body.age_confirmed = !!(f.age_confirmed && f.age_confirmed.checked);
    }
    const r = await post(endpoint, body);
    f.reset();
    $("#authModal").classList.add("hidden");
    await refreshAuth();
    if (r.merged > 0) alert(`Signed in! Moved ${r.merged} course${r.merged > 1 ? "s" : ""} from this device into your account.`);
    location.hash = "";
    route();
  } catch (err) {
    $("#authErr").textContent = err.message;
  } finally {
    btn.disabled = false;
    setAuthMode(authMode);
    if ($("#authOk").textContent) $("#authErr").textContent = "";
  }
};

$("#logoutBtn").onclick = async () => {
  try {
    await post("/auth/logout", {});
    $("#authModal").classList.add("hidden");
    await refreshAuth();
    location.hash = "";
    route();
  } catch (err) { alert(err.message); }
};

async function refreshStats() {
  const s = await api("/stats");
  $("#streak").innerHTML = "<i></i>" + (+s.streak) + " day streak";
  $("#xp").innerHTML = '<i class="x"></i>' + (+s.xp) + " XP";
}

/* ------------------------------------------------------------------ routing */
window.addEventListener("hashchange", route);
if ($("#adminBtn")) $("#adminBtn").onclick = () => { location.hash = "#/admin"; };

async function route() {
  stopSpeech();
  stopVideoPlayer();
  await refreshAuth();
  flushQueuedResults().catch(() => {});
  refreshStats().catch(() => {});
  if (location.hash === "#/admin") return showAdmin();
  if (location.hash === "#/pricing") { await showHome(); openProModal(); return; }
  if (location.hash === "#/billing/success") {
    location.hash = "";
    await showHome();
    openProModal(isPro() ? "Welcome to LearnIt Pro! Your subscription is active." : "Payment received! Your Pro upgrade will activate in a moment — refresh if needed.");
    return;
  }
  const rs = location.hash.match(/^#\/reset\/([A-Za-z0-9_-]+)/);
  if (rs) {
    resetToken = rs[1];
    await showHome();
    openAuthModal("reset");
    return;
  }
  const sh = location.hash.match(/^#\/share\/([A-Za-z0-9]+)/);
  if (sh) return showShared(sh[1]);
  const m = location.hash.match(/^#\/course\/(\d+)/);
  m ? showCourse(+m[1]) : showHome();
}

/* ------------------------------------------------------------------ home */
async function showHome() {
  course = null; chatHistory = []; $("#chatFab").classList.add("hidden"); $("#chatPanel").classList.add("hidden");
  let courses = [], offline = false;
  try {
    courses = await api("/courses");
    cacheSet("courses_list", courses);
  } catch {
    courses = (await cacheGet("courses_list")) || [];
    offline = true;
  }
  app.innerHTML = `
    ${offline ? `<div class="offline-banner"><b>Offline mode</b><span>Showing cached courses saved on this device.</span></div>` : ""}<section class="hero"><div class="eyebrow"><span class="live-dot"></span>Neural Learning OS // ${offline ? "Offline Cache" : "Online"}</div>
    <h1>Learn it once. <span>Master it for good.</span></h1>
    <p>Give LearnIt a topic or your own notes. It builds short lessons, quizzes you on what you miss, and a tutor answers from your material.</p>
    <div class="feats"><span>Web research</span><span>Your PDFs &amp; notes</span><span>Adaptive quizzes</span><span>AI tutor</span></div></section>
    ${currentUser
      ? `<div class="sync-banner on"><div><b>Account synced</b><div class="small">Signed in as ${esc(currentUser.name)} (${esc(currentUser.email)}) — courses and progress follow you across devices.</div></div><button class="btn ghost" type="button" id="acctManageBtn">Account</button></div>`
      : `<div class="sync-banner"><div><b>Save progress to your account</b><div class="small">Right now your courses are only tied to this browser. Sign in to keep your progress across devices.</div></div><div class="row"><button class="btn" type="button" id="bannerSignIn">Sign in</button><button class="btn ghost" type="button" id="bannerSignUp">Create account</button></div></div>`}
    <div class="card">
      <form id="newForm">
        <label>Topic</label>
        <input type="text" name="topic" placeholder="e.g. Photosynthesis, Python decorators, Roman history…">
        <div class="row">
          <div style="flex:1"><label>Which year are you in?</label>
            <select name="year">
              <optgroup label="Primary / Elementary">
                <option value="grade_1_2">Grades 1–2 / Years 2–3 (Ages 6–8)</option>
                <option value="grade_3_4">Grades 3–4 / Years 4–5 (Ages 8–10)</option>
                <option value="grade_5">Grade 5 / Year 6 (Ages 10–11)</option>
                <option value="grade_6">Grade 6 / Year 7 (Ages 11–12)</option>
              </optgroup>
              <optgroup label="Middle / High School">
                <option value="grade_7_8">Grades 7–8 / Years 8–9 (Ages 12–14)</option>
                <option value="grade_9_10" selected>Grades 9–10 / Years 10–11 (Ages 14–16)</option>
                <option value="grade_11_12">Grades 11–12 / Years 12–13 (Ages 16–18)</option>
              </optgroup>
              <optgroup label="Higher Ed / Other">
                <option value="university">University / College</option>
                <option value="adult">Adult / Self-learner</option>
              </optgroup>
            </select></div>
          <div style="flex:1"><label>Curriculum / Board</label>
            <select name="board">
              <option value="general" selected>General / International</option>
              <option value="cbse">CBSE (NCERT)</option>
              <option value="icse">ICSE / ISC</option>
              <option value="gcse">UK National / GCSE / A-Level</option>
              <option value="common_core">US Common Core / NGSS</option>
              <option value="ap">AP (College Board)</option>
              <option value="ib">IB (PYP / MYP / DP)</option>
            </select></div>
          <div style="flex:1"><label>Level</label>
            <select name="level"><option>beginner</option><option>intermediate</option><option>advanced</option></select></div>
        </div>
        <label>Goal (optional)</label>
        <input type="text" name="goal" placeholder="e.g. pass my exam in 2 weeks">
        <label>Your study material (PDF, DOCX, PPTX, Photos/Images, TXT, MD)</label>
        <input type="file" name="files" multiple accept=".pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.txt,.md,.csv">
        <div class="small" id="fileInfo"></div>
        <label>Web pages to include (one URL per line)</label>
        <textarea name="urls" rows="2" placeholder="https://…"></textarea>
        <label style="font-weight:600"><input type="checkbox" name="web" checked> Also research the internet for this topic</label>
        <div class="small" id="webHint"></div>
        <p class="small">Lessons are built only from the material gathered here, so what you upload shapes what you learn. Your text is sent to Gemini to build the course. See the <a href="/privacy" target="_blank">Privacy Policy</a>.</p>
        <button class="btn" id="goBtn">Create course</button>
        <div id="buildProg" class="prog-box hidden" aria-live="polite"></div>
      </form>
    </div>
    <h2>Your courses</h2>
    ${courses.length ? courses.map(c => `
      <div class="card course" data-id="${c.id}">
        <div style="flex:1"><b>${esc(c.title)}</b><div class="small">${c.year_label ? esc(c.year_label) + " · " : ""}${c.board && c.board !== "general" ? esc(c.board_label) + " · " : ""}${esc(c.level)} · ${c.done}/${c.total} lessons${c.due ? ` · <span class="badge">${c.due} to review</span>` : ""}</div>
          <div class="bar" style="margin-top:8px"><i style="width:${c.total ? 100 * c.done / c.total : 0}%"></i></div></div>
        <button class="btn ghost del" data-id="${c.id}">Delete</button>
      </div>`).join("") : '<p class="small">No courses yet. Create your first one above.</p>'}
    <div class="danger"><button class="btn ghost" id="wipe">Delete all my data</button>
    <span class="small">Removes every course, score and setting tied to ${currentUser ? "your account" : "this browser"}.</span></div>`;
  if ($("#bannerSignIn")) $("#bannerSignIn").onclick = () => openAuthModal("login");
  if ($("#bannerSignUp")) $("#bannerSignUp").onclick = () => openAuthModal("register");
  if ($("#acctManageBtn")) $("#acctManageBtn").onclick = () => openAuthModal("login");
  $("#wipe").onclick = async e => {
    const b = e.target;
    if (!b.dataset.arm) { b.dataset.arm = 1; b.textContent = "Click again to delete everything"; b.classList.add("red"); setTimeout(() => { if (b.isConnected) { delete b.dataset.arm; b.textContent = "Delete all my data"; b.classList.remove("red"); } }, 4000); return; }
    try { await api("/me", { method: "DELETE" }); location.hash = ""; location.reload(); } catch (err) { alert(err.message); }
  };
  const form = $("#newForm");
  let webTouched = false;
  form.web.addEventListener("change", () => {
    webTouched = true;
    $("#webHint").textContent = "";
  });
  form.files.addEventListener("change", () => {
    const list = [...form.files.files];
    if (list.length) {
      const mb = (list.reduce((s, f) => s + f.size, 0) / (1024 * 1024)).toFixed(1);
      $("#fileInfo").textContent = `${list.length} file${list.length > 1 ? "s" : ""} selected (${mb} MB)`;
      if (!webTouched) {
        form.web.checked = false;
        $("#webHint").textContent = "Unchecked automatically for faster course creation from your files — tick if you also want web research.";
      }
    } else {
      $("#fileInfo").textContent = "";
      if (!webTouched) {
        form.web.checked = true;
        $("#webHint").textContent = "";
      }
    }
  });

  form.onsubmit = async e => {
    e.preventDefault();
    const picked = [...form.files.files];
    const urlCount = form.urls.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean).length;
    const useWeb = form.web.checked;
    const fd = new FormData(form);
    fd.set("web", useWeb ? "true" : "false");
    if (!fd.get("topic").trim() && !picked.length) return alert("Enter a topic or upload a file.");

    const steps = [];
    if (picked.length) {
      steps.push({ id: "upload", label: `Uploading ${picked.length} file${picked.length > 1 ? "s" : ""}`, detail: "Sending files to server…" });
      steps.push({ id: "scan", label: `Scanning & indexing ${picked.length} file${picked.length > 1 ? "s" : ""} in parallel`, detail: "Extracting text and indexing searchable chunks…", estMs: Math.min(6000, 900 + picked.length * 600) });
    }
    if (urlCount) {
      steps.push({ id: "urls", label: `Fetching ${urlCount} web page${urlCount > 1 ? "s" : ""}`, detail: "Downloading and cleaning page text in parallel…", estMs: 1800 + urlCount * 400 });
    }
    if (useWeb) {
      steps.push({ id: "web", label: "Researching topic online", detail: "Gathering year-appropriate notes in parallel…", estMs: 8000 });
    }
    steps.push({ id: "outline", label: "Building your course outline", detail: "Organizing units and bite-sized lessons with Gemini…" });

    let active = 0, uploadPct = 0, stepTimer = null;
    const startedAt = Date.now();
    const prog = $("#buildProg");
    const btn = $("#goBtn");
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span>Building course…';
    prog.classList.remove("hidden");

    const renderProg = (doneAll = false, fromCache = false) => {
      const secs = Math.floor((Date.now() - startedAt) / 1000);
      const elapsed = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
      let pct = doneAll ? 100 : Math.round(((active + (steps[active]?.id === "upload" ? uploadPct / 100 : 0.45)) / steps.length) * 100);
      if (!doneAll) pct = Math.min(95, Math.max(5, pct));
      prog.innerHTML = `
        <div class="row" style="justify-content:space-between;margin-bottom:8px">
          <b>${doneAll ? (fromCache ? "Instant course ready!" : "Course ready!") : esc(steps[active].label)}</b>
          <span class="small">${elapsed}</span>
        </div>
        <div class="bar"><i style="width:${pct}%"></i></div>
        <div class="small" style="margin:8px 0 10px">${doneAll ? (fromCache ? "Loaded from shared cache — opening now…" : "Opening your course…") : esc(steps[active].detail)}</div>
        <div class="prog-steps">${steps.map((st, i) => {
          const state = doneAll || i < active ? "done" : i === active ? "now" : "wait";
          const icon = state === "done" ? "✓" : state === "now" ? '<span class="spin" style="width:12px;height:12px;border-width:2px;margin:0"></span>' : "○";
          return `<div class="pstep ${state}"><span class="picon">${icon}</span><span>${esc(st.label)}</span></div>`;
        }).join("")}</div>`;
    };

    const scheduleAdvance = () => {
      clearTimeout(stepTimer);
      const cur = steps[active];
      if (!cur || !cur.estMs || active >= steps.length - 1) return;
      stepTimer = setTimeout(() => {
        if (active < steps.length - 1) { active++; renderProg(); scheduleAdvance(); }
      }, cur.estMs);
    };

    const clock = setInterval(() => renderProg(), 1000);
    renderProg();
    if (!picked.length) scheduleAdvance();

    try {
      const r = await uploadWithProgress("/courses", fd, (loaded, total, done) => {
        if (!picked.length || steps[active]?.id !== "upload") return;
        if (done) {
          uploadPct = 100;
          active = Math.min(active + 1, steps.length - 1);
          renderProg();
          scheduleAdvance();
        } else if (total > 0) {
          uploadPct = Math.round((loaded / total) * 100);
          steps[0].detail = `Uploaded ${(loaded / (1024 * 1024)).toFixed(1)} / ${(total / (1024 * 1024)).toFixed(1)} MB (${uploadPct}%)`;
          renderProg();
        }
      });
      clearInterval(clock); clearTimeout(stepTimer);
      renderProg(true, r.cached);
      setTimeout(() => { location.hash = "#/course/" + r.id; }, r.cached ? 180 : 300);
    } catch (err) {
      clearInterval(clock); clearTimeout(stepTimer);
      btn.disabled = false;
      btn.textContent = "Create course";
      prog.innerHTML = `<div class="small" style="color:var(--r);font-weight:700">${esc(err.message)}</div>`;
      if (err.upgrade_required) openProModal(err.message);
    }
  };
  app.querySelectorAll(".course").forEach(el => el.onclick = e => { if (!e.target.classList.contains("del")) location.hash = "#/course/" + el.dataset.id; });
  app.querySelectorAll(".del").forEach(b => b.onclick = async e => {
    e.stopPropagation();
    if (confirm("Delete this course and its progress?")) { await api("/courses/" + b.dataset.id, { method: "DELETE" }); showHome(); }
  });
}

/* ------------------------------------------------------------------ course page */
let tab = "path";
const fmtDate = d => new Date(d + "T00:00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" });
async function showCourse(id) {
  let offlineCourse = false;
  try {
    course = await api("/courses/" + id);
    cacheSet("course_" + id, course);
  } catch (err) {
    const cached = await cacheGet("course_" + id);
    if (!cached) { alert(err.message); location.hash = ""; return; }
    course = cached;
    offlineCourse = true;
  }
  $("#chatFab").classList.remove("hidden");
  const o = course.outline;
  const total = o.units.reduce((n, u) => n + u.lessons.length, 0);
  const done = o.units.reduce((n, u) => n + u.lessons.filter(l => l.done).length, 0);
  app.innerHTML = `
    <div class="row no-print" style="justify-content:space-between">
      <a href="#/" class="small">← All courses</a>
      <button class="btn ghost" id="shareBtn" type="button" style="padding:7px 14px;font-size:13px">Share course</button>
    </div>
    <h1>${esc(o.title)}</h1>
    ${offlineCourse ? `<div class="offline-banner"><b>Offline mode</b><span>You can read cached teaching cards, flashcards, and cheat sheets offline.</span></div>` : ""}
    <p class="small">${course.year_label ? esc(course.year_label) + " · " : ""}${course.board && course.board !== "general" ? esc(course.board_label) + " · " : ""}${esc(course.level || "")}${o.description ? " — " + esc(o.description) : ""}</p>
    <div class="row no-print"><div class="bar"><i style="width:${total ? 100 * done / total : 0}%"></i></div><span class="small">${done}/${total}</span></div>
    <div class="tabs no-print">
      <button class="tab" data-t="path">Learn</button>
      <button class="tab" data-t="revise">Revise${course.due_count ? ` <span class="badge">${course.due_count}</span>` : ""}</button>
      <button class="tab" data-t="quiz">Quiz</button>
      <button class="tab" data-t="cards">Cards</button>
      <button class="tab" data-t="video">Video</button>
      <button class="tab" data-t="mastery">Mastery</button>
      <button class="tab" data-t="sources">Sources</button>
    </div>
    <div id="tabBody"></div>`;
  $("#shareBtn").onclick = async e => {
    const b = e.target; b.disabled = true; b.textContent = "Creating link…";
    try {
      const r = await post(`/courses/${course.id}/share`, {});
      if (navigator.clipboard) await navigator.clipboard.writeText(r.url).catch(() => {});
      prompt("Share this link so anyone can add this course to their LearnIt account:", r.url);
    } catch (err) { alert(err.message); }
    finally { b.disabled = false; b.textContent = "Share course"; }
  };
  app.querySelectorAll(".tab").forEach(b => { b.classList.toggle("on", b.dataset.t === tab); b.onclick = () => { stopVideoPlayer(); tab = b.dataset.t; showCourse(id); }; });
  ({ path: renderPath, revise: renderRevise, quiz: renderQuizTab, cards: renderCardsTab, video: renderVideoTab, mastery: renderMastery, sources: renderSources })[tab]();
}

function renderPath() {
  const banner = course.due_count ? `<div class="due-banner"><div><b>${course.due_count} concept${course.due_count > 1 ? "s" : ""} due for review today</b><div class="small">A few minutes now helps you remember them.</div></div><button class="btn" id="goRev">Revise now</button></div>` : "";
  $("#tabBody").innerHTML = banner + course.outline.units.map((u, ui) => `
    <div class="unit ${ui % 2 ? "alt" : ""}"><h3>Unit ${ui + 1}: ${esc(u.title)}</h3><p>${esc(u.summary || "")}</p></div>
    <div class="path">${u.lessons.map((l, li) => {
      const prevDone = (ui === 0 && li === 0) || (li > 0 ? u.lessons[li - 1].done : course.outline.units[ui - 1].lessons.at(-1).done);
      const state = l.done ? "done" : prevDone ? "current" : "locked";
      const offset = Math.sin((li + ui) * 1.2) * 55;
      return `<div style="transform:translateX(${offset}px);text-align:center">
        <button class="node ${state}" data-u="${ui}" data-l="${li}" ${state === "locked" ? "disabled" : ""}>${l.done ? "★" : state === "locked" ? "🔒" : "▶"}</button>
        <div class="nlabel">${esc(l.title)}${l.done ? `<br><span class="small">best ${l.best}%</span>` : ""}</div></div>`;
    }).join("")}</div>`).join("");
  app.querySelectorAll(".node:not(.locked)").forEach(b => b.onclick = () => startLesson(+b.dataset.u, +b.dataset.l));
  if ($("#goRev")) $("#goRev").onclick = () => { tab = "revise"; showCourse(course.id); };
}

function renderRevise() {
  const due = course.concepts.filter(c => c.is_due);
  const upcoming = course.concepts.filter(c => !c.is_due && c.due).sort((a, b) => a.due.localeCompare(b.due));
  $("#tabBody").innerHTML = `<div class="card"><h3>Daily revision</h3>
    <p class="small">LearnIt brings each concept back after 1, 3, 7, 14 and 30 days. Miss one and it returns tomorrow.</p>
    ${due.length ? `<p><b>${due.length} due today:</b> ${due.map(c => esc(c.name)).join(", ")}</p><p><button class="btn" id="revGo">Start revision</button></p>`
      : `<p>Nothing is due today.${upcoming.length ? ` Next review: <b>${fmtDate(upcoming[0].due)}</b> (${esc(upcoming[0].name)}).` : " Finish a lesson and your first reviews will appear here."}</p>`}
    </div>`;
  if ($("#revGo")) $("#revGo").onclick = async e => {
    e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span>Preparing your revision…';
    try {
      const d = await post(`/courses/${course.id}/revise`, {});
      if (d.empty) return showCourse(course.id);
      runSession({ title: "Revision", exercises: d.exercises, cards: [], sid: d.sid, kind: "revise" });
    } catch (err) { alert(err.message); renderRevise(); }
  };
}

function renderQuizTab() {
  $("#tabBody").innerHTML = `
    <div class="card">
      <h3>Mastery quiz</h3>
      <p class="small">Fresh questions every time, weighted toward concepts you've missed. Practice as much as you like.</p>
      <label>Focus on (optional)</label><input type="text" id="qFocus" placeholder="e.g. chapter 3, a specific concept">
      <label>Questions</label><select id="qN"><option>5</option><option selected>10</option><option>15</option><option>20</option></select>
      <label style="font-weight:600;text-transform:none;letter-spacing:0"><input type="checkbox" id="qExam"> Exam mode: timed, answers explained only at the end ${isPro() ? "" : '<span class="pro-tag">PRO</span>'}</label>
      <p><button class="btn blue" id="qGo">Start quiz</button></p>
    </div>`;
  $("#qExam").onchange = e => {
    if (e.target.checked && !isPro()) {
      e.target.checked = false;
      openProModal("Timed Exam Mode is a LearnIt Pro feature. Upgrade to practice under real exam pressure!");
    }
  };
  $("#qGo").onclick = async e => {
    e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span>Writing and checking your quiz…';
    try {
      const n = +$("#qN").value, exam = $("#qExam").checked;
      const d = await post(`/courses/${course.id}/quiz`, { n, focus: $("#qFocus").value, exam });
      runSession({ title: exam ? "Exam" : "Mastery quiz", exercises: d.exercises, cards: [], sid: d.sid, kind: "quiz", exam, timer: exam ? Math.round(n * 75) : 0 });
    } catch (err) { if (err.upgrade_required) openProModal(err.message); else alert(err.message); renderQuizTab(); }
  };
}

async function showShared(code) {
  course = null; chatHistory = []; $("#chatFab").classList.add("hidden"); $("#chatPanel").classList.add("hidden");
  try {
    const s = await api("/share/" + code);
    const o = s.outline;
    app.innerHTML = `
      <a href="#/" class="small">← Back to LearnIt</a>
      <div class="card" style="margin-top:14px">
        <div class="eyebrow">Shared course</div>
        <h1 style="margin:8px 0">${esc(o.title)}</h1>
        <p class="small">${esc(s.year_label)} · ${esc(s.level)} · ${o.units.length} units · ${s.source_count} sources</p>
        <p>${esc(o.description || "")}</p>
        <p><button class="btn" id="cloneBtn">Add to my courses</button></p>
      </div>
      ${o.units.map((u, i) => `<div class="card"><b>Unit ${i + 1}: ${esc(u.title)}</b><div class="small">${esc(u.summary || "")}</div>
        <div class="small" style="margin-top:6px">${u.lessons.map(l => "• " + esc(l.title)).join("  ")}</div></div>`).join("")}`;
    $("#cloneBtn").onclick = async e => {
      e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span>Copying to your account…';
      try { const r = await post("/share/" + code + "/clone", {}); location.hash = "#/course/" + r.id; }
      catch (err) { alert(err.message); e.target.disabled = false; e.target.textContent = "Add to my courses"; }
    };
  } catch (err) {
    app.innerHTML = `<div class="card"><h3>Shared course unavailable</h3><p class="small">${esc(err.message)}</p><p><a href="#/" class="btn">Go home</a></p></div>`;
  }
}

let fcState = { data: null, cid: null, view: "cards", idx: 0, flipped: false };
async function renderCardsTab() {
  const tb = $("#tabBody");
  if (fcState.cid !== course.id) fcState = { data: null, cid: course.id, view: "cards", idx: 0, flipped: false };
  if (!fcState.data) {
    tb.innerHTML = `<div class="card"><p class="small"><span class="spin"></span>Loading flashcards &amp; cheat sheet…</p></div>`;
    try {
      const existing = await api(`/courses/${course.id}/flashcards`);
      if (existing && existing.ready) { fcState.data = existing; cacheSet("fc_" + course.id, existing); }
    } catch {
      const cachedFc = await cacheGet("fc_" + course.id);
      if (cachedFc && cachedFc.ready) fcState.data = cachedFc;
    }
  }
  if (!fcState.data) {
    tb.innerHTML = `<div class="card"><h3>Flashcards &amp; Cheat Sheet</h3>
      <p class="small">Generate a swipeable deck of study flashcards and a 1-page printable cheat sheet directly from your course sources.</p>
      <p><button class="btn" id="genFc">Generate flashcards &amp; cheat sheet</button></p></div>`;
    $("#genFc").onclick = async e => {
      e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span>Creating flashcards &amp; cheat sheet…';
      try { fcState.data = await post(`/courses/${course.id}/flashcards`, {}); cacheSet("fc_" + course.id, fcState.data); renderCardsTab(); }
      catch (err) { alert(err.message); renderCardsTab(); }
    };
    return;
  }
  const cards = fcState.data.cards || [];
  const cs = fcState.data.cheatsheet || [];
  const c = cards[fcState.idx] || { front: "", back: "", tag: "" };
  tb.innerHTML = `
    <div class="row no-print" style="justify-content:space-between;margin-bottom:10px">
      <div class="row">
        <button class="btn ${fcState.view === "cards" ? "" : "ghost"}" id="vCards" style="padding:8px 14px;font-size:13px">Flashcards (${cards.length})</button>
        <button class="btn ${fcState.view === "sheet" ? "" : "ghost"}" id="vSheet" style="padding:8px 14px;font-size:13px">Cheat Sheet${isPro() ? "" : ' <span class="pro-tag">PRO</span>'}</button>
      </div>
      <div class="row">
        ${fcState.view === "sheet" ? `<button class="btn ghost" id="printCs" style="padding:8px 14px;font-size:13px">Print / Save PDF</button>` : ""}
        <button class="btn ghost" id="regenFc" style="padding:8px 14px;font-size:13px">Regenerate</button>
      </div>
    </div>
    ${fcState.view === "cards" ? `
      <div class="fc-wrap">
        <div class="fc-card ${fcState.flipped ? "flipped" : ""}" id="fcCard">
          <div class="fc-side">${fcState.flipped ? "Answer" : "Question"}${c.tag ? " · " + esc(c.tag) : ""}</div>
          <div class="fc-text rich">${renderRich(fcState.flipped ? c.back : c.front)}</div>
          <div class="small" style="margin-top:18px">Click card to flip</div>
        </div>
      </div>
      <div class="row" style="justify-content:space-between">
        <button class="btn ghost" id="fcPrev" ${fcState.idx === 0 ? "disabled" : ""}>← Prev</button>
        <div class="row">
          <span class="small">${fcState.idx + 1} / ${cards.length}</span>
          <button class="speak-btn" id="fcSpeak" type="button">🔊 Listen</button>
        </div>
        <button class="btn ghost" id="fcNext" ${fcState.idx >= cards.length - 1 ? "disabled" : ""}>Next →</button>
      </div>` : `
      <div id="csPrint">
        <h2>${esc(course.outline.title)} — Cheat Sheet</h2>
        <p class="small">${esc(course.year_label || "")} · ${esc(course.level || "")}</p>
        ${cs.map(sec => `<div class="cs-sec"><h3>${esc(sec.heading)}</h3>
          <ul class="rich">${(sec.bullets || []).map(b => `<li>${renderRich(b)}</li>`).join("")}</ul></div>`).join("")}
      </div>`}`;
  typesetMath(tb);
  $("#vCards").onclick = () => { stopSpeech(); fcState.view = "cards"; renderCardsTab(); };
  $("#vSheet").onclick = () => {
    if (!isPro()) return openProModal("Printable 1-Page Cheat Sheets are a LearnIt Pro feature.");
    stopSpeech(); fcState.view = "sheet"; renderCardsTab();
  };
  if ($("#printCs")) $("#printCs").onclick = () => window.print();
  $("#regenFc").onclick = async e => {
    e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span>Regenerating…';
    try { fcState.data = await post(`/courses/${course.id}/flashcards`, { force: true }); fcState.idx = 0; fcState.flipped = false; renderCardsTab(); }
    catch (err) { alert(err.message); renderCardsTab(); }
  };
  if ($("#fcCard")) {
    $("#fcCard").onclick = () => { stopSpeech(); fcState.flipped = !fcState.flipped; renderCardsTab(); };
    $("#fcPrev").onclick = () => { stopSpeech(); if (fcState.idx > 0) { fcState.idx--; fcState.flipped = false; renderCardsTab(); } };
    $("#fcNext").onclick = () => { stopSpeech(); if (fcState.idx < cards.length - 1) { fcState.idx++; fcState.flipped = false; renderCardsTab(); } };
    $("#fcSpeak").onclick = e => toggleSpeak(fcState.flipped ? c.back : c.front, e.target);
  }
}


/* ------------------------------------------------------------------ Animated Explainer Video Studio */
let vidState = {
  cid: null, data: null, voices: null,
  voice: localStorage.getItem("learnit_vid_voice") || "en-US-AriaNeural",
  speed: 1.0,
  playing: false, exporting: false,
  sceneIdx: 0, sceneElapsed: 0, lastTs: 0, raf: null,
  waitingAudio: false, audioDone: false,
  playRunId: 0, advanceTimer: null,
  audioEl: null, audioUrl: null, audioCache: new Map(), audioInflight: new Map(),
};

function stopVideoPlayer() {
  vidState.playing = false;
  vidState.waitingAudio = false;
  vidState.audioDone = false;
  vidState.playRunId++;
  if (vidState.advanceTimer) { clearTimeout(vidState.advanceTimer); vidState.advanceTimer = null; }
  if (vidState.raf) { cancelAnimationFrame(vidState.raf); vidState.raf = null; }
  if (vidState.audioEl) {
    try { vidState.audioEl.onended = null; vidState.audioEl.onerror = null; vidState.audioEl.pause(); } catch {}
    vidState.audioEl = null;
  }
  if (vidState.audioUrl) {
    try { URL.revokeObjectURL(vidState.audioUrl); } catch {}
    vidState.audioUrl = null;
  }
  stopSpeech();
}

async function fetchSceneAudioBlob(cid, text, voice, speed) {
  if (voice === "browser" || !text) return null;
  const key = `${cid}|${voice}|${speed}|${text}`;
  if (vidState.audioCache.has(key)) return vidState.audioCache.get(key);
  if (vidState.audioInflight.has(key)) return vidState.audioInflight.get(key);
  const promise = (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch(`/api/courses/${cid}/video/tts`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, voice, speed }),
        });
        if (!r.ok) {
          if (attempt === 0) { await new Promise(res => setTimeout(res, 400)); continue; }
          return null;
        }
        const blob = await r.blob();
        if (blob && blob.size > 100) {
          vidState.audioCache.set(key, blob);
          return blob;
        }
      } catch {
        if (attempt === 0) await new Promise(res => setTimeout(res, 400));
      }
    }
    return null;
  })();
  vidState.audioInflight.set(key, promise);
  try { return await promise; }
  finally { vidState.audioInflight.delete(key); }
}

function wrapCanvasLines(ctx, text, maxW, maxLines = 4) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    const test = line ? line + " " + w : w;
    if (ctx.measureText(test).width > maxW && line) {
      lines.push(line);
      line = w;
      if (lines.length >= maxLines - 1) break;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, maxLines);
}

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawExplainerFrame(ctx, data, sceneIdx, st) {
  const W = 1280, H = 720;
  const scenes = data.scenes || [];
  const sc = scenes[sceneIdx] || { layout: "intro", heading: data.title || "LearnIt", bullets: [], caption: "" };
  const easeOut = t => { const c = Math.max(0, Math.min(1, t)); return 1 - Math.pow(1 - c, 3); };

  // Background deep space + cyber grid + ambient plasma blobs
  ctx.fillStyle = "#030612";
  ctx.fillRect(0, 0, W, H);

  const g1 = ctx.createRadialGradient(180, 120, 10, 180, 120, 420);
  g1.addColorStop(0, "rgba(124,92,255,0.28)");
  g1.addColorStop(1, "rgba(124,92,255,0)");
  ctx.fillStyle = g1; ctx.fillRect(0, 0, W, H);

  const g2 = ctx.createRadialGradient(1100, 580, 10, 1100, 580, 440);
  g2.addColorStop(0, "rgba(0,245,212,0.22)");
  g2.addColorStop(1, "rgba(0,245,212,0)");
  ctx.fillStyle = g2; ctx.fillRect(0, 0, W, H);

  ctx.strokeStyle = "rgba(56,189,248,0.065)";
  ctx.lineWidth = 1;
  for (let x = 0; x <= W; x += 48) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
  for (let y = 0; y <= H; y += 48) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }

  // Top HUD pills
  roundRectPath(ctx, 40, 26, 290, 38, 19);
  ctx.fillStyle = "rgba(10,20,48,0.88)"; ctx.fill();
  ctx.strokeStyle = "#00f5d4"; ctx.lineWidth = 1.8; ctx.stroke();
  ctx.fillStyle = "#00f5d4"; ctx.beginPath(); ctx.arc(62, 45, 5.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "#eef5ff"; ctx.font = "700 15px 'JetBrains Mono', monospace";
  ctx.fillText("LEARNIT // EXPLAINER", 80, 50);

  roundRectPath(ctx, W - 210, 26, 170, 38, 19);
  ctx.fillStyle = "rgba(10,20,48,0.88)"; ctx.fill();
  ctx.strokeStyle = "#7c5cff"; ctx.lineWidth = 1.8; ctx.stroke();
  ctx.fillStyle = "#c084fc"; ctx.font = "700 15px 'JetBrains Mono', monospace";
  ctx.fillText(`SCENE ${sceneIdx + 1} / ${scenes.length}`, W - 186, 50);

  // Main scene content
  if (sc.layout === "intro") {
    const p = easeOut(st * 2.2);
    const yOff = (1 - p) * 28;
    roundRectPath(ctx, 100, 120 + yOff, W - 200, 445, 24);
    ctx.fillStyle = "rgba(10,18,44,0.86)"; ctx.fill();
    ctx.strokeStyle = "#00f5d4"; ctx.lineWidth = 2; ctx.stroke();

    ctx.fillStyle = "#00f5d4"; ctx.font = "700 16px 'JetBrains Mono', monospace";
    ctx.fillText((data.badge || "LEARNIT EXPLAINER").toUpperCase(), 150, 172 + yOff);

    ctx.fillStyle = "#eef5ff"; ctx.font = "800 42px 'Sora', sans-serif";
    const titleLines = wrapCanvasLines(ctx, sc.heading, W - 300, 2);
    titleLines.forEach((ln, i) => ctx.fillText(ln, 150, 228 + i * 50 + yOff));

    let curY = 228 + titleLines.length * 50 + 8 + yOff;
    if (sc.subtitle) {
      ctx.fillStyle = "#94a4cc"; ctx.font = "500 22px 'DM Sans', sans-serif";
      ctx.fillText(sc.subtitle.slice(0, 72), 150, curY);
      curY += 46;
    }
    (sc.bullets || []).forEach((b, i) => {
      const reveal = easeOut((st - (0.14 + i * 0.17)) * 4.5);
      if (reveal <= 0) return;
      ctx.save();
      ctx.globalAlpha = reveal;
      ctx.fillStyle = "#00f5d4"; ctx.beginPath(); ctx.arc(162, curY - 7, 5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "#e2eeff"; ctx.font = "600 23px 'DM Sans', sans-serif";
      ctx.fillText(b.slice(0, 68), 182, curY);
      ctx.restore();
      curY += 46;
    });
  } else if (sc.layout === "diagram") {
    ctx.fillStyle = "#eef5ff"; ctx.font = "800 34px 'Sora', sans-serif";
    ctx.fillText(sc.heading.slice(0, 48), 70, 120);

    const ins = sc.inputs || ["Input"];
    const outs = sc.outputs || ["Output"];
    const cols = ["#fbbf24", "#38bdf8", "#c084fc"];
    const outCols = ["#34d399", "#00f5d4", "#60a5fa"];
    const cx = W / 2, cy = 350;

    ins.forEach((lbl, i) => {
      const y = ins.length === 1 ? cy : 220 + (i * 260) / Math.max(1, ins.length - 1);
      const col = cols[i % cols.length];
      ctx.strokeStyle = "rgba(80,115,175,0.65)"; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(350, y); ctx.lineTo(cx - 125, cy); ctx.stroke();
      const prog = (st * 1.5 + i * 0.18) % 1;
      const ax = 350 + (cx - 125 - 350) * prog;
      const ay = y + (cy - y) * prog;
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(ax, ay, 7.5, 0, Math.PI * 2); ctx.fill();

      roundRectPath(ctx, 80, y - 34, 270, 68, 16);
      ctx.fillStyle = "rgba(12,22,52,0.92)"; ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 2.6; ctx.stroke();
      ctx.fillStyle = "#eef5ff"; ctx.font = "700 21px 'DM Sans', sans-serif";
      ctx.fillText(lbl.slice(0, 22), 106, y + 8);
    });

    const pulse = 6 * Math.sin(st * Math.PI * 4);
    ctx.beginPath(); ctx.ellipse(cx, cy, 128 + pulse, 96 + pulse, 0, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(10,48,50,0.92)"; ctx.fill();
    ctx.strokeStyle = "#00f5d4"; ctx.lineWidth = 3.5; ctx.stroke();
    ctx.fillStyle = "#00f5d4"; ctx.font = "800 20px 'JetBrains Mono', monospace";
    const coreW = ctx.measureText((sc.core || "CORE").slice(0, 18)).width;
    ctx.fillText((sc.core || "CORE").slice(0, 18), cx - coreW / 2, cy - (sc.core_sub ? 6 : -6));
    if (sc.core_sub) {
      ctx.fillStyle = "#dbeafe"; ctx.font = "500 18px 'DM Sans', sans-serif";
      const subW = ctx.measureText(sc.core_sub.slice(0, 22)).width;
      ctx.fillText(sc.core_sub.slice(0, 22), cx - subW / 2, cy + 26);
    }

    outs.forEach((lbl, i) => {
      const y = outs.length === 1 ? cy : 250 + (i * 200) / Math.max(1, outs.length - 1);
      const col = outCols[i % outCols.length];
      ctx.strokeStyle = "rgba(50,120,135,0.7)"; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(cx + 125, cy); ctx.lineTo(930, y); ctx.stroke();
      if (st > 0.25) {
        const prog = ((st - 0.25) * 1.6 + i * 0.2) % 1;
        const ax = (cx + 125) + (930 - (cx + 125)) * prog;
        const ay = cy + (y - cy) * prog;
        ctx.fillStyle = col; ctx.beginPath(); ctx.arc(ax, ay, 7.5, 0, Math.PI * 2); ctx.fill();
      }
      roundRectPath(ctx, 930, y - 34, 270, 68, 16);
      ctx.fillStyle = "rgba(12,26,52,0.92)"; ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 2.6; ctx.stroke();
      ctx.fillStyle = "#eef5ff"; ctx.font = "700 21px 'DM Sans', sans-serif";
      ctx.fillText(lbl.slice(0, 22), 954, y + 8);
    });
  } else if (sc.layout === "formula") {
    ctx.fillStyle = "#eef5ff"; ctx.font = "800 34px 'Sora', sans-serif";
    ctx.fillText(sc.heading.slice(0, 50), 70, 125);

    const p = easeOut(st * 2.4);
    roundRectPath(ctx, 90, 185, W - 180, 155, 22);
    ctx.fillStyle = "rgba(12,24,58,0.92)"; ctx.fill();
    ctx.strokeStyle = "#00f5d4"; ctx.lineWidth = 3; ctx.stroke();
    ctx.save();
    ctx.globalAlpha = p;
    ctx.fillStyle = "#00f5d4"; ctx.font = "800 32px 'JetBrains Mono', monospace";
    const fLines = wrapCanvasLines(ctx, sc.formula || "", W - 250, 2);
    fLines.forEach((ln, i) => {
      const fw = ctx.measureText(ln).width;
      ctx.fillText(ln, (W - fw) / 2, 255 + i * 44 - (fLines.length - 1) * 18);
    });
    ctx.restore();

    const tipP = easeOut((st - 0.25) * 3.2);
    if (tipP > 0 && sc.tip) {
      ctx.save();
      ctx.globalAlpha = tipP;
      roundRectPath(ctx, 130, 385, W - 260, 150, 20);
      ctx.fillStyle = "rgba(18,22,56,0.9)"; ctx.fill();
      ctx.strokeStyle = "#7c5cff"; ctx.lineWidth = 2.2; ctx.stroke();
      ctx.fillStyle = "#c084fc"; ctx.font = "700 16px 'JetBrains Mono', monospace";
      ctx.fillText("QUICK EXAM TIP", 170, 426);
      ctx.fillStyle = "#eef5ff"; ctx.font = "600 23px 'DM Sans', sans-serif";
      const tLines = wrapCanvasLines(ctx, sc.tip, W - 340, 2);
      tLines.forEach((ln, i) => ctx.fillText(ln, 170, 468 + i * 36));
      ctx.restore();
    }
  } else {
    // compare layout
    ctx.fillStyle = "#eef5ff"; ctx.font = "800 34px 'Sora', sans-serif";
    ctx.fillText(sc.heading.slice(0, 50), 70, 120);

    const drawCol = (x, title, items, col, delay) => {
      const p = easeOut((st - delay) * 3.0);
      if (p <= 0) return;
      ctx.save(); ctx.globalAlpha = p;
      roundRectPath(ctx, x, 165, 540, 390, 22);
      ctx.fillStyle = "rgba(12,22,52,0.9)"; ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 2.6; ctx.stroke();
      ctx.fillStyle = col; ctx.font = "800 24px 'Sora', sans-serif";
      ctx.fillText((title || "").slice(0, 28), x + 32, 218);
      ctx.fillStyle = "#e2eeff"; ctx.font = "600 21px 'DM Sans', sans-serif";
      let y = 272;
      (items || []).forEach(it => {
        const lns = wrapCanvasLines(ctx, "• " + it, 476, 2);
        lns.forEach(ln => { ctx.fillText(ln, x + 32, y); y += 30; });
        y += 16;
      });
      ctx.restore();
    };
    drawCol(70, sc.left_title, sc.left_items, "#38bdf8", 0.02);
    drawCol(670, sc.right_title, sc.right_items, "#00f5d4", 0.18);
  }

  // Bottom caption bar
  if (sc.caption) {
    roundRectPath(ctx, 90, H - 104, W - 180, 58, 15);
    ctx.fillStyle = "rgba(6,13,34,0.92)"; ctx.fill();
    ctx.strokeStyle = "rgba(56,189,248,0.65)"; ctx.lineWidth = 1.6; ctx.stroke();
    ctx.fillStyle = "#eef5ff"; ctx.font = "600 20px 'DM Sans', sans-serif";
    const cap = sc.caption.slice(0, 88);
    const cw = ctx.measureText(cap).width;
    ctx.fillText(cap, Math.max(110, (W - cw) / 2), H - 68);
  }

  // Overall progress bar
  const totalProg = (sceneIdx + Math.max(0, Math.min(1, st))) / Math.max(1, scenes.length);
  roundRectPath(ctx, 40, H - 26, W - 80, 10, 5);
  ctx.fillStyle = "rgba(25,38,74,0.9)"; ctx.fill();
  const bw = Math.max(8, (W - 80) * totalProg);
  roundRectPath(ctx, 40, H - 26, bw, 10, 5);
  ctx.fillStyle = "#00f5d4"; ctx.fill();
}

async function renderVideoTab() {
  stopVideoPlayer();
  const tb = $("#tabBody");
  if (vidState.cid !== course.id) {
    vidState.cid = course.id;
    vidState.data = null;
    vidState.sceneIdx = 0;
    vidState.sceneElapsed = 0;
    vidState.audioCache.clear();
    vidState.audioInflight.clear();
  }
  if (!vidState.data) {
    tb.innerHTML = `<div class="card"><p class="small"><span class="spin"></span>Loading video explainer…</p></div>`;
    try {
      const existing = await api(`/courses/${course.id}/video`);
      if (existing && existing.voices) vidState.voices = existing.voices;
      if (existing && existing.ready) {
        vidState.data = existing;
        cacheSet("video_" + course.id, existing);
      }
    } catch {
      const cachedV = await cacheGet("video_" + course.id);
      if (cachedV && cachedV.ready) vidState.data = cachedV;
    }
  }
  if (!vidState.data) {
    tb.innerHTML = `<div class="card"><h3>Animated Explainer Video</h3>
      <p class="small">Turn your study material into a 720p HD animated explainer video with diagrams, formulas, synced neural voiceover, and one-click <b>.webm</b> video download.</p>
      <p><button class="btn" id="genVid">Generate explainer video</button></p></div>`;
    $("#genVid").onclick = async e => {
      e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span>Writing storyboard &amp; animated diagrams…';
      try {
        const res = await post(`/courses/${course.id}/video`, {});
        vidState.data = res;
        if (res.voices) vidState.voices = res.voices;
        vidState.sceneIdx = 0; vidState.sceneElapsed = 0;
        cacheSet("video_" + course.id, res);
        renderVideoTab();
      } catch (err) {
        if (err.upgrade_required) openProModal(err.message); else alert(err.message);
        renderVideoTab();
      }
    };
    return;
  }

  const scenes = vidState.data.scenes || [];
  const voices = vidState.voices || {
    "en-US-AriaNeural": "Aria (US Female)",
    "en-US-GuyNeural": "Guy (US Male)",
    "en-IN-NeerjaNeural": "Neerja (India Female)",
    "en-IN-PrabhatNeural": "Prabhat (India Male)",
    "en-GB-SoniaNeural": "Sonia (UK Female)",
  };
  const voiceOpts = Object.entries(voices)
    .map(([k, v]) => `<option value="${esc(k)}" ${vidState.voice === k ? "selected" : ""}>${esc(v)}</option>`)
    .join("") + `<option value="browser" ${vidState.voice === "browser" ? "selected" : ""}>Browser Voice (Offline)</option>`;

  tb.innerHTML = `
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <div><b>${esc(vidState.data.title || course.outline.title)}</b> <span class="small">· ${scenes.length} animated scenes · 720p HD</span></div>
      <div class="row">
        <button class="btn blue" id="vidExport" type="button" style="padding:8px 14px;font-size:13px">⬇ Download Video (.webm)</button>
        <button class="btn ghost" id="vidRegen" type="button" style="padding:8px 14px;font-size:13px">Regenerate</button>
      </div>
    </div>
    <div id="vidStatus" class="small" style="min-height:18px;color:var(--teal);font-weight:700"></div>
    <div class="vid-stage" id="vidStage">
      <canvas id="vidCanvas" width="1280" height="720"></canvas>
      <div class="vid-controls">
        <input type="range" id="vidScrub" class="vid-scrub" min="0" max="${Math.max(0, scenes.length - 1)}" step="0.01" value="${vidState.sceneIdx}">
        <div class="row" style="gap:8px">
          <button class="btn" id="vidPlay" type="button" style="padding:8px 16px;font-size:13px">▶ Play</button>
          <button class="btn ghost" id="vidPrev" type="button" style="padding:8px 12px;font-size:13px">⏮</button>
          <button class="btn ghost" id="vidNext" type="button" style="padding:8px 12px;font-size:13px">⏭</button>
          <button class="btn ghost" id="vidFull" type="button" style="padding:8px 12px;font-size:13px" title="Fullscreen">⛶</button>
        </div>
        <div class="row" style="gap:8px">
          <select id="vidVoice" style="width:auto;margin:0;padding:7px 10px;font-size:13px">${voiceOpts}</select>
          <select id="vidSpeed" style="width:auto;margin:0;padding:7px 10px;font-size:13px">
            <option value="0.85" ${vidState.speed === 0.85 ? "selected" : ""}>0.85×</option>
            <option value="1" ${vidState.speed === 1 ? "selected" : ""}>1.0×</option>
            <option value="1.25" ${vidState.speed === 1.25 ? "selected" : ""}>1.25×</option>
          </select>
        </div>
      </div>
    </div>
    <div class="vid-scenes">
      ${scenes.map((sc, i) => `<button class="vid-scene-btn ${i === vidState.sceneIdx ? "on" : ""}" data-si="${i}" type="button">
        <small>Scene ${i + 1} · ${esc(sc.layout)}</small>${esc(sc.heading)}</button>`).join("")}
    </div>`;

  const canvas = $("#vidCanvas");
  const ctx = canvas.getContext("2d");
  const scrub = $("#vidScrub");
  const playBtn = $("#vidPlay");
  const statusEl = $("#vidStatus");

  const clearCachedDurs = () => scenes.forEach(sc => { delete sc._actualDur; });

  const highlightSceneBtn = () => {
    tb.querySelectorAll(".vid-scene-btn").forEach(b => b.classList.toggle("on", +b.dataset.si === vidState.sceneIdx));
  };

  const redrawStatic = () => {
    const sc = scenes[vidState.sceneIdx] || { duration: 6 };
    const dur = sc._actualDur || ((sc.duration || 6) / vidState.speed);
    const st = Math.min(1, vidState.sceneElapsed / Math.max(1, dur));
    drawExplainerFrame(ctx, vidState.data, vidState.sceneIdx, st);
    scrub.value = (vidState.sceneIdx + st).toFixed(2);
    highlightSceneBtn();
  };
  redrawStatic();

  function prefetchNextScene(idx) {
    if (vidState.voice === "browser") return;
    const nextSc = scenes[idx + 1];
    if (nextSc && nextSc.narration) {
      fetchSceneAudioBlob(course.id, nextSc.narration, vidState.voice, vidState.speed).catch(() => {});
    }
  }

  function advanceToNextScene(runId) {
    if (!vidState.playing || vidState.playRunId !== runId) return;
    if (vidState.advanceTimer) { clearTimeout(vidState.advanceTimer); vidState.advanceTimer = null; }
    vidState.advanceTimer = setTimeout(() => {
      vidState.advanceTimer = null;
      if (!vidState.playing || vidState.playRunId !== runId) return;
      if (vidState.sceneIdx + 1 < scenes.length) {
        vidState.sceneIdx++;
        vidState.sceneElapsed = 0;
        vidState.lastTs = 0;
        highlightSceneBtn();
        startSceneNarration(vidState.sceneIdx, runId);
      } else {
        stopVideoPlayer();
        playBtn.textContent = "↻ Replay";
        vidState.sceneIdx = 0;
        vidState.sceneElapsed = 0;
        redrawStatic();
      }
    }, 350);
  }

  async function startSceneNarration(idx, runId = vidState.playRunId) {
    if (vidState.advanceTimer) { clearTimeout(vidState.advanceTimer); vidState.advanceTimer = null; }
    if (vidState.audioEl) {
      try { vidState.audioEl.onended = null; vidState.audioEl.onerror = null; vidState.audioEl.pause(); } catch {}
      vidState.audioEl = null;
    }
    if (vidState.audioUrl) {
      try { URL.revokeObjectURL(vidState.audioUrl); } catch {}
      vidState.audioUrl = null;
    }
    stopSpeech();

    const sc = scenes[idx];
    if (!sc || !vidState.playing || vidState.playRunId !== runId) return;

    vidState.waitingAudio = true;
    vidState.audioDone = false;
    vidState.sceneElapsed = 0;
    vidState.lastTs = 0;
    drawExplainerFrame(ctx, vidState.data, idx, 0);

    // Preload the next scene in parallel so transitions never pause or skip
    prefetchNextScene(idx);

    if (vidState.voice !== "browser") {
      statusEl.textContent = `Loading neural voice for scene ${idx + 1}…`;
      const blob = await fetchSceneAudioBlob(course.id, sc.narration, vidState.voice, vidState.speed);
      if (!vidState.playing || vidState.playRunId !== runId || vidState.sceneIdx !== idx) return;
      if (blob) {
        statusEl.textContent = "";
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        vidState.audioEl = audio;
        vidState.audioUrl = url;
        audio.onloadedmetadata = () => {
          if (Number.isFinite(audio.duration) && audio.duration > 0.5) {
            sc._actualDur = audio.duration;
          }
        };
        audio.onended = () => {
          if (vidState.playRunId !== runId || vidState.sceneIdx !== idx) return;
          vidState.audioDone = true;
          drawExplainerFrame(ctx, vidState.data, idx, 1);
          scrub.value = (idx + 0.99).toFixed(2);
          advanceToNextScene(runId);
        };
        audio.onerror = () => {
          if (vidState.playRunId !== runId || vidState.sceneIdx !== idx) return;
          vidState.waitingAudio = false;
          vidState.audioDone = true;
        };
        try {
          await audio.play();
          if (!vidState.playing || vidState.playRunId !== runId || vidState.sceneIdx !== idx) {
            audio.pause();
            return;
          }
          vidState.waitingAudio = false;
          vidState.lastTs = 0;
          return;
        } catch {
          // Autoplay blocked or decode error — fall back to browser voice below
          try { audio.pause(); } catch {}
          vidState.audioEl = null;
        }
      }
      statusEl.textContent = "Using browser voiceover (neural voice unavailable).";
    } else {
      statusEl.textContent = "";
    }

    // Browser Web Speech fallback — wait for utterance.onend before advancing
    vidState.waitingAudio = false;
    vidState.lastTs = 0;
    if ("speechSynthesis" in window && sc.narration) {
      const u = new SpeechSynthesisUtterance(sc.narration);
      u.rate = vidState.speed;
      let finished = false;
      const onFinish = () => {
        if (finished || !vidState.playing || vidState.playRunId !== runId || vidState.sceneIdx !== idx) return;
        finished = true;
        vidState.audioDone = true;
        drawExplainerFrame(ctx, vidState.data, idx, 1);
        advanceToNextScene(runId);
      };
      u.onend = onFinish;
      u.onerror = onFinish;
      window.speechSynthesis.speak(u);
      // Safety ceiling in case browser speechSynthesis stalls without firing onend
      const maxWaitMs = Math.max(8000, Math.round(((sc.narration.split(/\s+/).length / 1.5) / vidState.speed + 4) * 1000));
      setTimeout(() => {
        if (!finished && vidState.playing && vidState.playRunId === runId && vidState.sceneIdx === idx && !window.speechSynthesis.speaking) {
          onFinish();
        }
      }, maxWaitMs);
    } else {
      // Silent timer fallback if browser has no speech API
      vidState.audioDone = true;
    }
  }

  function stepFrame(ts) {
    if (!vidState.playing) return;
    const sc = scenes[vidState.sceneIdx];
    if (!sc) return;

    // Freeze animation timer while audio is downloading so voice is NEVER cut short
    if (vidState.waitingAudio) {
      vidState.lastTs = ts;
      vidState.raf = requestAnimationFrame(stepFrame);
      return;
    }

    const audio = vidState.audioEl;
    if (audio && Number.isFinite(audio.duration) && audio.duration > 0.5) {
      // Lock animation 1:1 to real neural audio playback position
      vidState.sceneElapsed = audio.currentTime;
      const st = Math.min(1, audio.currentTime / audio.duration);
      drawExplainerFrame(ctx, vidState.data, vidState.sceneIdx, st);
      scrub.value = (vidState.sceneIdx + st).toFixed(2);
    } else {
      if (!vidState.lastTs) vidState.lastTs = ts;
      const dt = Math.min(0.15, (ts - vidState.lastTs) / 1000);
      vidState.lastTs = ts;
      const dur = sc._actualDur || ((sc.duration || 6) / vidState.speed);
      vidState.sceneElapsed += dt;
      const st = Math.min(1, vidState.sceneElapsed / Math.max(1.5, dur));
      drawExplainerFrame(ctx, vidState.data, vidState.sceneIdx, st);
      scrub.value = (vidState.sceneIdx + st).toFixed(2);

      // Only advance via timer when no active audio/speech is still speaking
      if (vidState.sceneElapsed >= dur && vidState.audioDone && !vidState.advanceTimer) {
        advanceToNextScene(vidState.playRunId);
      }
    }
    vidState.raf = requestAnimationFrame(stepFrame);
  }

  function startPlayback() {
    if (vidState.exporting) return;
    stopVideoPlayer();
    vidState.playing = true;
    vidState.lastTs = 0;
    const runId = vidState.playRunId;
    playBtn.textContent = "⏸ Pause";
    startSceneNarration(vidState.sceneIdx, runId);
    vidState.raf = requestAnimationFrame(stepFrame);
  }

  playBtn.onclick = () => {
    if (vidState.playing) {
      stopVideoPlayer();
      playBtn.textContent = "▶ Play";
    } else {
      startPlayback();
    }
  };
  $("#vidPrev").onclick = () => {
    vidState.sceneIdx = Math.max(0, vidState.sceneIdx - 1);
    vidState.sceneElapsed = 0;
    redrawStatic();
    if (vidState.playing) startSceneNarration(vidState.sceneIdx, vidState.playRunId);
  };
  $("#vidNext").onclick = () => {
    vidState.sceneIdx = Math.min(scenes.length - 1, vidState.sceneIdx + 1);
    vidState.sceneElapsed = 0;
    redrawStatic();
    if (vidState.playing) startSceneNarration(vidState.sceneIdx, vidState.playRunId);
  };
  $("#vidFull").onclick = () => {
    const stg = $("#vidStage");
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else stg.requestFullscreen?.().catch(() => {});
  };
  scrub.oninput = () => {
    const v = parseFloat(scrub.value);
    const ni = Math.min(scenes.length - 1, Math.floor(v));
    const frac = v - ni;
    const sc = scenes[ni] || { duration: 6 };
    const changed = ni !== vidState.sceneIdx;
    vidState.sceneIdx = ni;
    vidState.sceneElapsed = frac * (sc._actualDur || ((sc.duration || 6) / vidState.speed));
    redrawStatic();
    if (changed && vidState.playing) startSceneNarration(ni, vidState.playRunId);
    else if (!changed && vidState.playing && vidState.audioEl && Number.isFinite(vidState.audioEl.duration)) {
      vidState.audioEl.currentTime = Math.min(vidState.audioEl.duration - 0.1, frac * vidState.audioEl.duration);
    }
  };
  tb.querySelectorAll(".vid-scene-btn").forEach(b => b.onclick = () => {
    vidState.sceneIdx = +b.dataset.si;
    vidState.sceneElapsed = 0;
    redrawStatic();
    if (vidState.playing) startSceneNarration(vidState.sceneIdx, vidState.playRunId);
  });
  $("#vidVoice").onchange = e => {
    vidState.voice = e.target.value;
    localStorage.setItem("learnit_vid_voice", vidState.voice);
    clearCachedDurs();
    if (vidState.playing) startSceneNarration(vidState.sceneIdx, vidState.playRunId);
  };
  $("#vidSpeed").onchange = e => {
    vidState.speed = parseFloat(e.target.value) || 1.0;
    clearCachedDurs();
    if (vidState.playing) startSceneNarration(vidState.sceneIdx, vidState.playRunId);
  };
  $("#vidRegen").onclick = async e => {
    stopVideoPlayer();
    e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span>Regenerating…';
    try {
      const res = await post(`/courses/${course.id}/video`, { force: true });
      vidState.data = res; vidState.sceneIdx = 0; vidState.sceneElapsed = 0;
      vidState.audioCache.clear(); vidState.audioInflight.clear();
      cacheSet("video_" + course.id, res);
      renderVideoTab();
    } catch (err) {
      if (err.upgrade_required) openProModal(err.message); else alert(err.message);
      renderVideoTab();
    }
  };

  // Download Narrated .webm Video via Canvas captureStream + AudioContext + MediaRecorder
  $("#vidExport").onclick = async e => {
    if (vidState.exporting) return;
    if (typeof MediaRecorder === "undefined" || !canvas.captureStream) {
      return alert("Video export requires a modern desktop or Android browser (Chrome/Edge/Firefox).");
    }
    stopVideoPlayer();
    vidState.exporting = true;
    const btn = e.target;
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span>Preparing voiceover…';
    try {
      const exportVoice = vidState.voice === "browser" ? "en-US-AriaNeural" : vidState.voice;
      const AC = window.AudioContext || window.webkitAudioContext;
      const ac = AC ? new AC() : null;
      const dest = ac ? ac.createMediaStreamDestination() : null;

      // 1. Pre-fetch & decode neural TTS audio for each scene
      const decodedBuffers = [];
      for (let i = 0; i < scenes.length; i++) {
        statusEl.textContent = `Synthesizing voiceover (${i + 1}/${scenes.length})…`;
        const blob = await fetchSceneAudioBlob(course.id, scenes[i].narration, exportVoice, vidState.speed);
        let abuf = null;
        if (blob && ac) {
          try { abuf = await ac.decodeAudioData(await blob.arrayBuffer()); } catch {}
        }
        decodedBuffers.push(abuf);
      }

      // 2. Mix canvas video stream + neural audio stream into MediaRecorder
      const vStream = canvas.captureStream(24);
      const tracks = [...vStream.getVideoTracks()];
      if (dest && decodedBuffers.some(Boolean)) tracks.push(...dest.stream.getAudioTracks());
      const mixed = new MediaStream(tracks);
      const mime = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"]
        .find(m => MediaRecorder.isTypeSupported(m)) || "";
      const rec = new MediaRecorder(mixed, mime ? { mimeType: mime, videoBitsPerSecond: 2_800_000 } : undefined);
      const chunks = [];
      rec.ondataavailable = ev => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
      const donePromise = new Promise(res => { rec.onstop = res; });

      rec.start(250);
      btn.innerHTML = '<span class="spin"></span>Recording video…';

      for (let i = 0; i < scenes.length; i++) {
        statusEl.textContent = `Recording scene ${i + 1}/${scenes.length} with voiceover…`;
        const abuf = decodedBuffers[i];
        const durMs = Math.max(3500, abuf ? (abuf.duration * 1000 + 450) : ((scenes[i].duration || 5.5) * 1000 / vidState.speed));
        if (abuf && ac && dest) {
          if (ac.state === "suspended") await ac.resume();
          const srcNode = ac.createBufferSource();
          srcNode.buffer = abuf;
          srcNode.connect(dest);
          srcNode.start();
        }
        const t0 = performance.now();
        await new Promise(resolve => {
          function tick(now) {
            const st = Math.min(1, (now - t0) / durMs);
            drawExplainerFrame(ctx, vidState.data, i, st);
            if (now - t0 < durMs) requestAnimationFrame(tick);
            else resolve();
          }
          requestAnimationFrame(tick);
        });
      }

      rec.stop();
      await donePromise;
      if (ac) ac.close().catch(() => {});

      const outBlob = new Blob(chunks, { type: mime || "video/webm" });
      const dlUrl = URL.createObjectURL(outBlob);
      const a = document.createElement("a");
      a.href = dlUrl;
      a.download = `${(course.outline.title || "learnit-explainer").toLowerCase().replace(/[^a-z0-9]+/g, "-")}.webm`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(dlUrl), 15000);
      statusEl.textContent = "Video downloaded! (.webm with synced voiceover)";
      redrawStatic();
    } catch (err) {
      statusEl.textContent = "";
      alert("Export failed: " + err.message);
    } finally {
      vidState.exporting = false;
      btn.disabled = false;
      btn.textContent = "⬇ Download Video (.webm)";
    }
  };
}

function renderMastery() {
  const c = course.concepts;
  const when = x => !x.due ? "" : x.is_due ? "review due" : x.stage >= 5 ? "mastered" : "next review " + fmtDate(x.due);
  $("#tabBody").innerHTML = c.length ? `<div class="card"><h3>Concept mastery</h3>
    ${c.map(x => `<div class="mast"><span class="n">${esc(x.name)}<br><span class="small">${when(x)}</span></span><div class="bar"><i style="width:${x.mastery}%;background:${x.mastery > 75 ? "var(--g)" : x.mastery > 45 ? "var(--y)" : "var(--r)"}"></i></div><span class="small">${x.mastery}%</span></div>`).join("")}
    </div><p class="small">Red bars are your weak spots. Quizzes and revision focus on them.</p>`
    : '<p class="small">Finish a lesson to see your mastery map.</p>';
}

function renderSources() {
  const S = course.sources;
  const doneCount = course.outline.units.reduce((n, u) => n + u.lessons.filter(l => l.done).length, 0);
  $("#tabBody").innerHTML = `
    <div class="card"><h3>Add more material</h3>
      <input type="file" id="sFiles" multiple accept=".pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.txt,.md,.csv">
      <textarea id="sUrls" rows="2" placeholder="URLs, one per line"></textarea>
      <input type="text" id="sResearch" placeholder="Research the web for… (e.g. 'common exam questions')">
      <label style="font-weight:600;text-transform:none;letter-spacing:0"><input type="checkbox" id="sRebuild" ${doneCount === 0 ? "checked" : ""}> Update course units &amp; lessons with this new material${doneCount > 0 ? " (resets lesson progress)" : ""}</label>
      <p><button class="btn blue" id="sAdd">Add</button></p>
      <p class="small">When ticked, LearnIt rebuilds your Learn path using all sources (including what you just added). Otherwise, uncompleted lessons, quizzes and chat will use the new material.</p></div>
    <div class="card"><h3>${S.length} sources</h3>
    ${S.map(s => `<div class="src"><span class="tag">${esc(s.kind)}</span>${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a>` : esc(s.title)}</div>`).join("")}</div>`;
  $("#sAdd").onclick = async e => {
    const fd = new FormData();
    [...$("#sFiles").files].forEach(f => fd.append("files", f));
    fd.set("urls", $("#sUrls").value);
    fd.set("research", $("#sResearch").value);
    const rebuild = $("#sRebuild").checked;
    fd.set("rebuild", rebuild ? "true" : "false");
    e.target.disabled = true;
    e.target.innerHTML = rebuild ? '<span class="spin"></span>Adding &amp; updating course path…' : '<span class="spin"></span>Adding…';
    try {
      const r = await api(`/courses/${course.id}/sources`, { method: "POST", body: fd });
      if (r.rebuilt) {
        alert(r.added + " source(s) added and course path updated.");
        tab = "path";
      } else {
        alert(r.added + " source(s) added.");
      }
      showCourse(course.id);
    } catch (err) {
      alert(err.message);
      showCourse(course.id);
    }
  };
}

/* ------------------------------------------------------------------ lesson / quiz / revision player */
async function startLesson(u, l) {
  app.insertAdjacentHTML("beforeend", `<div class="player" id="loading"><div class="pbody center" style="margin-top:30vh"><p><span class="spin"></span>Preparing and checking your lesson…</p></div></div>`);
  const cacheKey = `lesson_${course.id}_${u}_${l}`;
  try {
    const d = await api(`/courses/${course.id}/lesson/${u}/${l}`);
    cacheSet(cacheKey, { title: d.title, cards: d.cards || [] });
    $("#loading").remove();
    runSession({ ...d, kind: "lesson", unit: u, idx: l, prevBest: course.outline.units[u].lessons[l].best || 0 });
  } catch (err) {
    $("#loading").remove();
    const cached = await cacheGet(cacheKey);
    if (cached && cached.cards && cached.cards.length) {
      runSession({ title: cached.title, cards: cached.cards, exercises: [], kind: "lesson", unit: u, idx: l, offlineStudy: true });
    } else {
      alert(err.message);
    }
  }
}

const srcLine = s => s ? `<div class="srcnote"><b>From your notes:</b> “${esc(s.quote)}” <span class="small">· ${esc(s.title)}</span></div>` : `<div class="srcnote ai">AI explanation, not tied to a specific source. Check important facts.</div>`;
function answerText(e) {
  if (e.type === "mcq") return e.options[e.answer];
  if (e.type === "tf") return e.answer ? "True" : "False";
  if (e.type === "order") return e.items.map((t, i) => (i + 1) + ". " + t).join("  ");
  if (e.type === "match") return e.pairs.map(p => p[0] + " → " + p[1]).join("; ");
  if (e.type === "num") return e.answer + (e.unit ? " " + e.unit : "");
  return e.answer;
}

function runSession(s) {
  const queue = [...(s.cards || []).map(c => ({ _card: c })), ...(s.exercises || []).map(e => ({ ...e }))];
  const totalEx = (s.exercises || []).length;
  let pos = 0, correctFirst = 0, xp = 0, answered = 0, timeLeft = s.timer || 0, tick = null, ended = false;
  const results = [], missed = [], seen = new Set(), retried = new Set();
  const el = document.createElement("div");
  el.className = "player"; document.body.appendChild(el);

  const exit = () => { stopSpeech(); clearInterval(tick); el.remove(); showCourse(course.id); };
  const mmss = t => Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
  function frame(body, foot) {
    const pct = totalEx ? (100 * answered / totalEx) : (100 * pos / Math.max(1, queue.length));
    el.innerHTML = `<div class="ptop"><button class="x" id="pq" aria-label="Quit">✕</button><div class="bar"><i style="width:${pct}%"></i></div>
      <b class="timer" id="tm">${s.timer ? mmss(timeLeft) : ""}</b></div><div class="pbody">${body}</div><div class="pfoot" id="pf"><div class="in">${foot}</div></div>`;
    $("#pq").onclick = () => confirm("Quit? Progress in this session will be lost.") && exit();
  }
  if (s.timer) tick = setInterval(() => { timeLeft--; const t = $("#tm"); if (t) t.textContent = mmss(Math.max(0, timeLeft)); if (timeLeft <= 0) finish(); }, 1000);

  function next() {
    if (ended) return;
    if (pos >= queue.length) return finish();
    const item = queue[pos];
    item._card ? showCard(item._card) : showExercise(item);
  }

  function showCard(c) {
    stopSpeech();
    frame(`${s.offlineStudy ? `<div class="offline-banner"><b>Offline study mode</b><span>Reading cached teaching cards. Reconnect to take graded exercises.</span></div>` : ""}
      <div class="row" style="justify-content:space-between;align-items:flex-start"><h2>${esc(c.title)}</h2><button class="speak-btn" id="speakBtn" type="button">🔊 Listen</button></div>
      <div class="teach rich">${renderRich(c.body)}${c.example ? `<div class="ex rich">💡 ${renderRich(c.example)}</div>` : ""}${srcLine(c.source)}</div>`,
      `<span class="small">AI can make mistakes. Check key facts with your textbook.</span><button class="btn" id="cont">Continue</button>`);
    typesetMath(el);
    $("#speakBtn").onclick = e => toggleSpeak(`${c.title}. ${c.body}${c.example ? ". Example: " + c.example : ""}`, e.target);
    $("#cont").onclick = () => { stopSpeech(); pos++; next(); };
  }

  function showExercise(ex) {
    stopSpeech();
    let getPayload, highlightResult, locked = false;
    let body = `<div class="row" style="justify-content:space-between;align-items:flex-start"><h2 class="rich">${renderRich(ex.q)}</h2><button class="speak-btn" id="speakBtn" type="button">🔊 Listen</button></div>`;
    if (ex.type === "mcq") {
      body += (ex.options || []).map((t, i) => `<button class="opt" data-i="${i}">${esc(t)}</button>`).join("");
    } else if (ex.type === "tf") {
      body += `<button class="opt" data-i="true">True</button><button class="opt" data-i="false">False</button>`;
    } else if (ex.type === "fill") {
      body += `<input type="text" class="fill" id="fillIn" autocomplete="off" placeholder="Type your answer">`;
    } else if (ex.type === "num") {
      body += `<div class="row"><input type="text" class="fill" id="numIn" inputmode="decimal" autocomplete="off" placeholder="Your answer" style="flex:1">${ex.unit ? `<b>${esc(ex.unit)}</b>` : ""}</div>`;
    } else if (ex.type === "order") {
      body += `<div class="ans" id="ans"></div><div class="bank" id="bank"></div>`;
    } else if (ex.type === "match") {
      body += `<p class="small" style="margin:0 0 8px">Tap one item on the left, then its match on the right. Tap any paired item to unlink it.</p><div class="match"><div id="mL"></div><div id="mR"></div></div>`;
    }
    frame(body, `<span></span><button class="btn" id="check" disabled>Check</button>`);
    typesetMath(el);
    $("#speakBtn").onclick = e => toggleSpeak(ex.q, e.target);
    const check = $("#check");
    const setReady = v => check.disabled = !v;
    let value = null;

    if (ex.type === "mcq" || ex.type === "tf") {
      el.querySelectorAll(".opt").forEach(b => b.onclick = () => {
        if (locked) return;
        el.querySelectorAll(".opt").forEach(x => x.classList.remove("sel")); b.classList.add("sel");
        value = b.dataset.i; setReady(true);
      });
      getPayload = () => (ex.type === "mcq" ? +value : value);
      highlightResult = res => {
        if (res.correct_value === undefined || res.correct_value === null) return;
        const right = String(res.correct_value);
        el.querySelectorAll(".opt").forEach(b => {
          if (b.dataset.i === right) b.classList.add("ok");
          else if (b.classList.contains("sel")) b.classList.add("bad");
        });
      };
    } else if (ex.type === "fill" || ex.type === "num") {
      const inp = $(ex.type === "fill" ? "#fillIn" : "#numIn"); inp.focus();
      inp.oninput = () => setReady(inp.value.trim());
      inp.addEventListener("keydown", e => {
        if (e.key === "Enter" && !check.disabled) { e.preventDefault(); check.click(); }
      });
      getPayload = () => { inp.disabled = true; return inp.value.trim(); };
    } else if (ex.type === "order") {
      const placed = [], bank = [...(ex.items || [])];
      const draw = () => {
        $("#ans").innerHTML = placed.map((t, k) => `<button class="tok" data-k="${k}">${esc(t)}</button>`).join("");
        $("#bank").innerHTML = bank.map((t, k) => `<button class="tok" data-k="${k}">${esc(t)}</button>`).join("");
        $("#ans").querySelectorAll(".tok").forEach(b => b.onclick = () => { if (!locked) { bank.push(placed.splice(+b.dataset.k, 1)[0]); draw(); } });
        $("#bank").querySelectorAll(".tok").forEach(b => b.onclick = () => { if (!locked) { placed.push(bank.splice(+b.dataset.k, 1)[0]); draw(); } });
        setReady(!bank.length);
      };
      draw();
      getPayload = () => [...placed];
    } else if (ex.type === "match") {
      const lefts = ex.left || [], rights = ex.right || [];
      const pairs = {};       // leftText -> rightText
      const pairIds = {};     // leftText -> 1..N
      let selL = null;
      const drawMatch = () => {
        const rightToNum = {};
        Object.entries(pairs).forEach(([l, r]) => { rightToNum[r] = pairIds[l]; });
        $("#mL").innerHTML = lefts.map((t, i) => {
          const num = pairIds[t];
          return `<button class="tok match-row ${selL === t ? "sel" : ""}" data-l="${i}"><span>${esc(t)}</span>${num ? `<span class="mchip">${num}</span>` : ""}</button>`;
        }).join("");
        $("#mR").innerHTML = rights.map((t, i) => {
          const num = rightToNum[t];
          return `<button class="tok match-row" data-r="${i}"><span>${esc(t)}</span>${num ? `<span class="mchip">${num}</span>` : ""}</button>`;
        }).join("");
        $("#mL").querySelectorAll(".tok").forEach(b => b.onclick = () => {
          if (locked) return;
          const lt = lefts[+b.dataset.l];
          if (pairs[lt]) { delete pairs[lt]; delete pairIds[lt]; selL = lt; }
          else selL = (selL === lt ? null : lt);
          drawMatch();
        });
        $("#mR").querySelectorAll(".tok").forEach(b => b.onclick = () => {
          if (locked) return;
          const rt = rights[+b.dataset.r];
          // If already paired and nothing selected, unlink it
          const existingLeft = Object.keys(pairs).find(k => pairs[k] === rt);
          if (!selL) {
            if (existingLeft) { delete pairs[existingLeft]; delete pairIds[existingLeft]; drawMatch(); }
            return;
          }
          if (existingLeft) { delete pairs[existingLeft]; delete pairIds[existingLeft]; }
          pairs[selL] = rt;
          const usedNums = new Set(Object.values(pairIds));
          let n = 1; while (usedNums.has(n)) n++;
          pairIds[selL] = n;
          selL = null;
          drawMatch();
        });
        setReady(Object.keys(pairs).length === lefts.length);
      };
      drawMatch();
      getPayload = () => ({ ...pairs });
    }

    check.onclick = async () => {
      if (ended || locked) return;
      locked = true;
      check.disabled = true;
      check.innerHTML = '<span class="spin"></span>Checking…';
      const response = getPayload();
      let res;
      try {
        res = await post(`/courses/${course.id}/check`, { sid: s.sid, qidx: ex.qidx, response });
      } catch (err) {
        locked = false;
        check.disabled = false;
        check.textContent = "Check";
        const inp = $("#fillIn") || $("#numIn");
        if (inp) { inp.disabled = false; inp.focus(); }
        alert(err.message);
        return;
      }

      const firstTry = !seen.has(ex);
      seen.add(ex);
      const pf = $("#pf");

      if (s.exam) {
        if (firstTry) answered++;
        const bar = el.querySelector(".ptop .bar > i"); if (bar) bar.style.width = (100 * answered / Math.max(1, totalEx)) + "%";
        pf.className = "pfoot";
        pf.innerHTML = `<div class="in"><div><b>Answer saved</b></div><button class="btn" id="cont">Next</button></div>`;
        $("#cont").onclick = () => { stopSpeech(); pos++; next(); };
        $("#cont").focus();
        return;
      }

      const ok = !!res.ok;
      if (highlightResult) highlightResult(res);
      if (firstTry) { results.push({ concept: ex.concept || "general", correct: ok }); answered++; }
      if (ok) { playSfx("ok"); if (firstTry) { correctFirst++; xp += 10; } else xp += 5; }
      else {
        playSfx("bad");
        if (firstTry) missed.push({ ...ex, correct_text: res.correct_text, explain: res.explain, source: res.source });
        if (!retried.has(ex)) { retried.add(ex); queue.push(ex); }
      }
      const bar = el.querySelector(".ptop .bar > i"); if (bar) bar.style.width = (100 * answered / Math.max(1, totalEx)) + "%";
      pf.className = "pfoot " + (ok ? "ok" : "bad");
      const reveal = !ok ? `<div class="small">Answer: ${esc(res.correct_text || "")}</div>` : "";
      pf.innerHTML = `<div class="in"><div><b>${ok ? "Correct" : "Not quite. This one will come back."}</b>${reveal}
        <div class="small rich" style="color:inherit">${renderRich(res.explain || "")}</div>${srcLine(res.source)}
        <button class="linkbtn" id="rep">Report a problem with this question</button></div>
        <button class="btn ${ok ? "" : "red"}" id="cont">Continue</button></div>`;
      $("#rep").onclick = async e => {
        try { await post(`/courses/${course.id}/report`, { question: ex.q, ref: ex.concept, reason: "wrong or unclear" }); e.target.textContent = "Reported. Thank you."; } catch (err) { e.target.textContent = err.message; }
        e.target.disabled = true;
      };
      typesetMath(pf);
      $("#cont").onclick = () => { stopSpeech(); pos++; next(); };
      $("#cont").focus();
    };
  }

  async function finish() {
    if (ended) return; ended = true; clearInterval(tick); playSfx("win");
    if (s.offlineStudy) {
      el.innerHTML = `<div class="pbody center" style="margin-top:12vh">
        <div class="big">📘</div><h1>Cards reviewed</h1>
        <p class="small">Reconnect to the internet to complete the interactive exercises and earn XP.</p>
        <p><button class="btn" id="done">Back to course</button></p></div>`;
      $("#done").onclick = exit;
      return;
    }

    let finalScore, finalXp, finalResults = results, finalMissed = missed;
    if (s.exam && s.sid) {
      try {
        const er = await post(`/courses/${course.id}/exam-finish`, { sid: s.sid });
        finalScore = er.score;
        finalXp = er.xp;
        finalResults = er.results;
        finalMissed = er.missed;
      } catch {
        finalScore = 0; finalXp = 10;
      }
    } else {
      finalScore = Math.round(100 * correctFirst / Math.max(1, totalEx));
      finalXp = xp + 10 + (s.kind === "lesson" && s.prevBest > 0 && finalScore > s.prevBest ? 20 : 0);
    }

    const payload = { kind: s.kind === "lesson" ? "lesson" : "quiz", unit: s.unit, idx: s.idx, results: finalResults, xp: finalXp, score: finalScore };
    try { await post(`/courses/${course.id}/result`, payload); }
    catch { await queueResult(course.id, payload); }

    const weak = [...new Set(finalMissed.map(m => m.concept || "general"))];
    const review = s.exam && finalMissed.length ? `<div class="reviewlist"><h3>What to review</h3>${finalMissed.map(m => `<div class="card"><b>${esc(m.q)}</b><div class="small">Answer: ${esc(m.correct_text || "")}</div><div class="small rich">${renderRich(m.explain || "")}</div>${srcLine(m.source)}</div>`).join("")}</div>` : "";
    el.innerHTML = `<div class="pbody center" style="margin-top:8vh">
      <div class="big">${finalScore >= 80 ? "🏆" : finalScore >= 50 ? "👍" : "💪"}</div>
      <h1>${s.exam ? "Exam finished" : s.kind === "revise" ? "Revision done" : "Lesson complete"}</h1>
      <p>You scored <b>${finalScore}%</b> and earned <b>${finalXp} XP</b>.</p>
      ${weak.length ? `<p class="small">To revisit: ${weak.map(esc).join(", ")}. These come back tomorrow in Revise.</p>` : `<p class="small">Nothing missed. Your next review is scheduled automatically.</p>`}
      <p><button class="btn" id="done">Continue</button></p>${review}</div>`;
    typesetMath(el);
    $("#done").onclick = exit;
    refreshStats();
  }
  next();
}

/* ------------------------------------------------------------------ Admin Dashboard */
async function showAdmin() {
  course = null; chatHistory = []; $("#chatFab").classList.add("hidden"); $("#chatPanel").classList.add("hidden");
  app.innerHTML = `<div class="card"><p class="small"><span class="spin"></span>Loading admin dashboard…</p></div>`;
  try {
    const d = await api("/admin/overview");
    const c = d.counts || {};
    const usageEntries = Object.entries(d.usage_today || {});
    app.innerHTML = `
      <a href="#/" class="small">← Back to LearnIt</a>
      <h1 style="margin-top:8px">Admin Dashboard</h1>
      <p class="small">DB: <b>${esc(c.db)}</b> · Model: <b>${esc(c.model)}</b> · Rate limits bypassed for your admin account</p>
      <div class="stat-grid">
        <div class="stat-tile"><b>${+c.accounts}</b><span class="small">Accounts</span></div>
        <div class="stat-tile"><b>${+c.users}</b><span class="small">Total visitors</span></div>
        <div class="stat-tile"><b>${+c.courses}</b><span class="small">Courses</span></div>
        <div class="stat-tile"><b>${+c.lessons}</b><span class="small">Cached lessons</span></div>
        <div class="stat-tile"><b>${+c.pro_accounts || 0}</b><span class="small">Pro users</span></div>
        <div class="stat-tile"><b>${+c.open_reports}</b><span class="small">Open reports</span></div>
      </div>
      <div class="card">
        <h3>Grant or Revoke LearnIt Pro</h3>
        <form id="admPlanForm" class="row" style="margin-top:8px">
          <input type="email" id="admEmail" required placeholder="user@example.com" style="flex:2;margin:0">
          <select id="admDays" style="flex:1;margin:0">
            <option value="30">Pro (30 days)</option>
            <option value="90">Pro (90 days)</option>
            <option value="365">Pro (1 year)</option>
            <option value="0">Pro (Lifetime)</option>
            <option value="-1">Set Free</option>
          </select>
          <button class="btn" style="padding:11px 16px">Update</button>
        </form>
        <div id="admPlanMsg" class="small" style="margin-top:8px;font-weight:700"></div>
        ${(d.accounts || []).length ? `<div style="margin-top:12px">${d.accounts.slice(0, 15).map(a => `<div class="src"><span class="tag">${a.plan === "pro" ? "PRO" : "FREE"}</span><span style="flex:1"><b>${esc(a.email)}</b> ${a.plan_until ? `<span class="small">(${esc(a.plan_until)})</span>` : ""}</span></div>`).join("")}</div>` : ""}
      </div>
      <div class="card">
        <h3>Generate Pro Access / Promo Codes</h3>
        <form id="admPromoForm" class="row" style="margin-top:8px">
          <input type="text" id="admCode" placeholder="Custom code (optional)" style="flex:2;margin:0;text-transform:uppercase">
          <select id="admPromoDays" style="flex:1;margin:0">
            <option value="30">30 days</option>
            <option value="90">90 days</option>
            <option value="365">1 year</option>
            <option value="0">Lifetime</option>
          </select>
          <input type="text" id="admPromoUses" value="1" inputmode="numeric" placeholder="Max uses" style="width:90px;margin:0">
          <button class="btn blue" style="padding:11px 16px">Create</button>
        </form>
        <div id="admPromoMsg" class="small" style="margin-top:8px;font-weight:700"></div>
        ${(d.promos || []).length ? `<div style="margin-top:12px">${d.promos.map(p => `<div class="src"><span class="tag">${esc(p.code)}</span><span>${p.days === 0 ? "Lifetime" : p.days + " days"} · used ${+p.uses}/${+p.max_uses}</span></div>`).join("")}</div>` : '<p class="small" style="margin-top:8px">No access codes created yet.</p>'}
      </div>
      <div class="card">
        <h3>Today's API usage</h3>
        ${usageEntries.length ? usageEntries.map(([k, v]) => `<div class="src"><span class="tag">${esc(k)}</span><span><b>${+v}</b> calls today</span></div>`).join("") : '<p class="small">No usage logged today yet.</p>'}
      </div>
      <div class="card">
        <h3>Flagged question reports (${d.reports.length})</h3>
        ${d.reports.length ? d.reports.map(r => `
          <div class="src" style="flex-direction:column;align-items:stretch;gap:6px">
            <div class="row" style="justify-content:space-between">
              <div><span class="tag">Course #${+r.course_id}</span> <span class="small">${esc(r.ref || "general")} · ${esc((r.created || "").slice(0, 16).replace("T", " "))}</span></div>
              <button class="btn ghost resRep" data-rid="${r.id}" style="padding:6px 12px;font-size:12px">Mark resolved</button>
            </div>
            <div><b>${esc(r.question)}</b></div>
            <div class="small">${esc(r.reason)}</div>
          </div>`).join("") : '<p class="small">No open reports. Nice!</p>'}
      </div>`;
    $("#admPlanForm").onsubmit = async e => {
      e.preventDefault();
      const days = +$("#admDays").value;
      const msg = $("#admPlanMsg");
      try {
        const r = await post("/admin/plan", { email: $("#admEmail").value.trim(), plan: days < 0 ? "free" : "pro", days: Math.max(0, days) });
        msg.style.color = "var(--g)";
        msg.textContent = r.plan === "pro" ? `Granted Pro to ${r.email} (${r.plan_until}).` : `Set ${r.email} back to Free.`;
        setTimeout(() => showAdmin(), 700);
      } catch (err) { msg.style.color = "var(--r)"; msg.textContent = err.message; }
    };
    $("#admPromoForm").onsubmit = async e => {
      e.preventDefault();
      const msg = $("#admPromoMsg");
      try {
        const r = await post("/admin/promos", { code: $("#admCode").value.trim(), days: +$("#admPromoDays").value, max_uses: Math.max(1, +$("#admPromoUses").value || 1) });
        if (navigator.clipboard) navigator.clipboard.writeText(r.code).catch(() => {});
        msg.style.color = "var(--g)";
        msg.textContent = `Created code ${r.code} (copied to clipboard).`;
        setTimeout(() => showAdmin(), 700);
      } catch (err) { msg.style.color = "var(--r)"; msg.textContent = err.message; }
    };
    app.querySelectorAll(".resRep").forEach(b => b.onclick = async e => {
      e.target.disabled = true; e.target.textContent = "Resolving…";
      try { await post(`/admin/reports/${b.dataset.rid}/resolve`, {}); showAdmin(); }
      catch (err) { alert(err.message); e.target.disabled = false; e.target.textContent = "Mark resolved"; }
    });
  } catch (err) {
    app.innerHTML = `<div class="card"><h3>Admin access required</h3><p class="small">${esc(err.message)}</p><p><a href="#/" class="btn">Go home</a></p></div>`;
  }
}

/* ------------------------------------------------------------------ chat */
$("#chatFab").onclick = () => {
  $("#chatPanel").classList.remove("hidden");
  if (!chatHistory.length) addMsg("a", "Hi! Ask me anything about this course. I answer from your sources (and the web if you tick “search web”), then quiz you to check you got it.");
  $("#chatInput").focus();
};
$("#chatClose").onclick = () => $("#chatPanel").classList.add("hidden");
function addMsg(who, text, extra = "") {
  const d = document.createElement("div"); d.className = "msg " + who; d.textContent = text;
  if (extra) d.insertAdjacentHTML("beforeend", extra);
  $("#chatLog").appendChild(d); $("#chatLog").scrollTop = 1e9; return d;
}
$("#chatForm").onsubmit = async e => {
  e.preventDefault();
  const input = $("#chatInput"), text = input.value.trim();
  if (!text || !course) return;
  input.value = ""; addMsg("u", text);
  chatHistory.push({ role: "user", content: text });
  const wait = addMsg("a", "…");
  try {
    const r = await post(`/courses/${course.id}/chat`, { messages: chatHistory, web: $("#chatWeb").checked });
    const links = r.web.map(w => `<a href="${esc(w.url)}" target="_blank" rel="noopener">${esc(w.title)}</a>`).join(" · ");
    const refs = r.refs.length ? `<span class="refs">Sources: ${r.refs.map(x => `[S${x.n}] ${esc(x.title)}`).join("; ")}${links ? "<br>Web: " + links : ""}</span>` : "";
    wait.classList.add("rich"); wait.innerHTML = renderRich(r.reply) + refs; typesetMath(wait);
    chatHistory.push({ role: "assistant", content: r.reply });
  } catch (err) { wait.textContent = "Error: " + err.message; chatHistory.pop(); }
  $("#chatLog").scrollTop = 1e9;
};

route();

/* ------------------------------------------------------------------ PWA & interactive hover spotlight */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

let deferredInstall = null;
window.addEventListener("beforeinstallprompt", e => {
  e.preventDefault();
  deferredInstall = e;
  const btn = $("#installBtn");
  if (btn) btn.classList.remove("hidden");
});
window.addEventListener("appinstalled", () => {
  deferredInstall = null;
  const btn = $("#installBtn");
  if (btn) btn.classList.add("hidden");
});
if ($("#installBtn")) {
  $("#installBtn").onclick = async () => {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    try { await deferredInstall.userChoice; } catch {}
    deferredInstall = null;
    $("#installBtn").classList.add("hidden");
  };
}

// ------------------------------------------------------------------ Futuristic Synth UI Sound Engine (Web Audio)
let sfxOn = localStorage.getItem("learnit_sfx") !== "off";
let audioCtx = null;
function syncSfxBtn() {
  const b = $("#sfxBtn");
  if (!b) return;
  b.classList.toggle("on", sfxOn);
  b.textContent = sfxOn ? "✦ SFX" : "✕ SFX";
}
syncSfxBtn();
if ($("#sfxBtn")) {
  $("#sfxBtn").onclick = () => {
    sfxOn = !sfxOn;
    localStorage.setItem("learnit_sfx", sfxOn ? "on" : "off");
    syncSfxBtn();
    if (sfxOn) playSfx("tap");
  };
}
function playSfx(kind = "tap") {
  if (!sfxOn) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const now = audioCtx.currentTime;
    const tone = (freq, dur, delay = 0, type = "sine", vol = 0.035) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now + delay);
      gain.gain.setValueAtTime(0.0001, now + delay);
      gain.gain.exponentialRampToValueAtTime(vol, now + delay + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + delay + dur);
      osc.connect(gain); gain.connect(audioCtx.destination);
      osc.start(now + delay); osc.stop(now + delay + dur + 0.02);
    };
    if (kind === "tap") tone(760, 0.055, 0, "triangle", 0.022);
    else if (kind === "ok") { tone(587.3, 0.11, 0, "sine", 0.04); tone(880, 0.16, 0.07, "sine", 0.045); }
    else if (kind === "bad") { tone(240, 0.14, 0, "sawtooth", 0.028); tone(190, 0.18, 0.08, "triangle", 0.03); }
    else if (kind === "win") { [523.2, 659.2, 783.9, 1046.5].forEach((f, i) => tone(f, 0.2, i * 0.075, "sine", 0.045)); }
  } catch {}
}
document.addEventListener("click", e => {
  if (e.target.closest?.(".btn, .tab, .node:not(.locked), .opt, .fc-card, #chatFab")) playSfx("tap");
});

// ------------------------------------------------------------------ Holographic Cursor Spotlight, 3D Tilt & Magnetic Pull
const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
const lowEndDevice = (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4) || (navigator.deviceMemory && navigator.deviceMemory <= 4);
let liteMode = localStorage.getItem("learnit_lite") === "on" || (localStorage.getItem("learnit_lite") === null && Boolean(lowEndDevice));

function applyLiteMode() {
  document.body.classList.toggle("lite-fx", liteMode);
  const b = $("#liteBtn");
  if (b) {
    b.classList.toggle("on", liteMode);
    b.textContent = liteMode ? "⚡ Lite ON" : "⚡ Lite";
  }
}
applyLiteMode();
if ($("#liteBtn")) {
  $("#liteBtn").onclick = () => {
    liteMode = !liteMode;
    localStorage.setItem("learnit_lite", liteMode ? "on" : "off");
    applyLiteMode();
    if (!liteMode) location.reload();
  };
}
const canHover = window.matchMedia?.("(hover: hover) and (pointer: fine)")?.matches;

if (!reduceMotion && canHover) {
  let tiltedEl = null;
  let magEl = null;

  document.addEventListener("pointermove", e => {
    if (liteMode) return;
    const spot = e.target.closest?.(".card, .sync-banner, .cs-sec, .fc-card, .unit");
    if (spot) {
      const r = spot.getBoundingClientRect();
      spot.style.setProperty("--mx", (e.clientX - r.left) + "px");
      spot.style.setProperty("--my", (e.clientY - r.top) + "px");
    }

    const tiltTarget = e.target.closest?.(".course, .fc-card, .unit");
    if (tiltedEl && tiltedEl !== tiltTarget) {
      tiltedEl.style.transform = "";
      tiltedEl = null;
    }
    if (tiltTarget) {
      const r = tiltTarget.getBoundingClientRect();
      const px = (e.clientX - r.left) / r.width - 0.5;
      const py = (e.clientY - r.top) / r.height - 0.5;
      const rx = (-py * 7).toFixed(2);
      const ry = (px * 8).toFixed(2);
      tiltTarget.style.transform = `perspective(900px) rotateX(${rx}deg) rotateY(${ry}deg) translateY(-4px)`;
      tiltedEl = tiltTarget;
    }

    const magTarget = e.target.closest?.("#chatFab");
    if (magEl && magEl !== magTarget) {
      magEl.style.transform = "";
      magEl = null;
    }
    if (magTarget) {
      const r = magTarget.getBoundingClientRect();
      const dx = ((e.clientX - (r.left + r.width / 2)) * 0.18).toFixed(1);
      const dy = ((e.clientY - (r.top + r.height / 2)) * 0.18).toFixed(1);
      magTarget.style.transform = `translate(${dx}px, ${dy}px) scale(1.05)`;
      magEl = magTarget;
    }
  }, { passive: true });

  document.addEventListener("pointerleave", () => {
    if (tiltedEl) { tiltedEl.style.transform = ""; tiltedEl = null; }
    if (magEl) { magEl.style.transform = ""; magEl = null; }
  });
}

// ------------------------------------------------------------------ Live Interactive Neural Mesh Canvas Background
(function initNeuralCanvas() {
  if (reduceMotion || liteMode) return;
  const canvas = $("#fxCanvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  let W = 0, H = 0, nodes = [], raf = null;
  const mouse = { x: -9999, y: -9999 };
  const isLight = () => window.matchMedia?.("(prefers-color-scheme: light)")?.matches;

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.floor(W * dpr);
    canvas.height = Math.floor(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = W < 640 ? 24 : 46;
    nodes = Array.from({ length: count }, () => ({
      x: Math.random() * W,
      y: Math.random() * H,
      vx: (Math.random() - 0.5) * 0.38,
      vy: (Math.random() - 0.5) * 0.38,
      r: 1.2 + Math.random() * 1.6,
      hue: Math.random() > 0.45 ? "0,245,212" : "124,92,255"
    }));
  }

  window.addEventListener("resize", resize, { passive: true });
  window.addEventListener("pointermove", e => { mouse.x = e.clientX; mouse.y = e.clientY; }, { passive: true });
  window.addEventListener("pointerleave", () => { mouse.x = -9999; mouse.y = -9999; });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && raf) { cancelAnimationFrame(raf); raf = null; }
    else if (!document.hidden && !raf) draw();
  });

  function draw() {
    ctx.clearRect(0, 0, W, H);
    const light = isLight();
    const maxDist = W < 640 ? 115 : 150;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      a.x += a.vx; a.y += a.vy;
      if (a.x < 0 || a.x > W) a.vx *= -1;
      if (a.y < 0 || a.y > H) a.vy *= -1;

      const mdx = a.x - mouse.x, mdy = a.y - mouse.y;
      const md = Math.hypot(mdx, mdy);
      if (md < 140 && md > 1) {
        a.x += (mdx / md) * 0.65;
        a.y += (mdy / md) * 0.65;
      }

      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist < maxDist) {
          const alpha = (1 - dist / maxDist) * (light ? 0.16 : 0.24);
          ctx.strokeStyle = `rgba(0,245,212,${alpha.toFixed(3)})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }

      ctx.fillStyle = `rgba(${a.hue},${light ? 0.45 : 0.72})`;
      ctx.beginPath();
      ctx.arc(a.x, a.y, a.r, 0, Math.PI * 2);
      ctx.fill();
    }
    raf = requestAnimationFrame(draw);
  }

  resize();
  draw();
})();
