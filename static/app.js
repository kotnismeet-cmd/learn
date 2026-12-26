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
      toast(err.message, "err");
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
    } catch (err) { toast(err.message, "err"); b.disabled = false; b.textContent = "Manage billing"; }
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
  } catch (err) { toast(err.message, "err"); }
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
  stopVideoStudio();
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
    try { await api("/me", { method: "DELETE" }); location.hash = ""; location.reload(); } catch (err) { toast(err.message, "err"); }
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

function toast(msg, kind = "info", ms = 3600) {
  let stack = $("#toastStack");
  if (!stack) {
    stack = document.createElement("div");
    stack.id = "toastStack";
    document.body.appendChild(stack);
  }
  const el = document.createElement("div");
  el.className = "toast" + (kind === "err" ? " err" : kind === "ok" ? " ok" : "");
  el.textContent = String(msg || "");
  stack.appendChild(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 260); }, ms);
}

const fmtDate = d => new Date(d + "T00:00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" });
async function showCourse(id) {
  let offlineCourse = false;
  try {
    course = await api("/courses/" + id);
    cacheSet("course_" + id, course);
  } catch (err) {
    const cached = await cacheGet("course_" + id);
    if (!cached) { toast(err.message, "err"); location.hash = ""; return; }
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
      toast("Share link copied to clipboard!", "ok"); prompt("Share this link so anyone can add this course to their LearnIt account:", r.url);
    } catch (err) { toast(err.message, "err"); }
    finally { b.disabled = false; b.textContent = "Share course"; }
  };
  const tabViews = { path: renderPath, revise: renderRevise, quiz: renderQuizTab, cards: renderCardsTab, video: renderVideoTab, mastery: renderMastery, sources: renderSources };
  const switchTab = nextTab => {
    stopVideoStudio();
    stopSpeech();
    tab = nextTab;
    app.querySelectorAll(".tab").forEach(x => x.classList.toggle("on", x.dataset.t === tab));
    (tabViews[tab] || renderPath)();
  };
  app.querySelectorAll(".tab").forEach(b => {
    b.classList.toggle("on", b.dataset.t === tab);
    b.onclick = () => switchTab(b.dataset.t);
  });
  (tabViews[tab] || renderPath)();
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
    } catch (err) { toast(err.message, "err"); renderRevise(); }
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
    } catch (err) { if (err.upgrade_required) openProModal(err.message); else toast(err.message, "err"); renderQuizTab(); }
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
      catch (err) { toast(err.message, "err"); e.target.disabled = false; e.target.textContent = "Add to my courses"; }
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
      catch (err) { toast(err.message, "err"); renderCardsTab(); }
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
    catch (err) { toast(err.message, "err"); renderCardsTab(); }
  };
  if ($("#fcCard")) {
    $("#fcCard").onclick = () => { stopSpeech(); fcState.flipped = !fcState.flipped; renderCardsTab(); };
    $("#fcPrev").onclick = () => { stopSpeech(); if (fcState.idx > 0) { fcState.idx--; fcState.flipped = false; renderCardsTab(); } };
    $("#fcNext").onclick = () => { stopSpeech(); if (fcState.idx < cards.length - 1) { fcState.idx++; fcState.flipped = false; renderCardsTab(); } };
    $("#fcSpeak").onclick = e => toggleSpeak(fcState.flipped ? c.back : c.front, e.target);
  }
}


/* ------------------------------------------------------------------ Animated Explainer Video Studio (720p HD + Voice + .webm export) */
let vidState = {
  cid: null,
  data: null,
  idx: 0,
  playing: false,
  recording: false,
  voiceMode: "neural",
  voiceId: "en-US-AriaNeural",
  speed: 1.0,
  raf: null,
  sceneStart: 0,
  sceneDur: 7000,
  audioEl: null,
  audioCache: {},
};

function stopVideoStudio() {
  vidState.playing = false;
  vidState.recording = false;
  if (vidState.raf) { cancelAnimationFrame(vidState.raf); vidState.raf = null; }
  if (vidState.audioEl) {
    try { vidState.audioEl.pause(); vidState.audioEl.src = ""; } catch {}
    vidState.audioEl = null;
  }
  stopSpeech();
}

function wrapCanvasText(ctx, text, maxW, maxLines = 3) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = "";
  for (const w of words) {
    const test = cur ? cur + " " + w : w;
    if (ctx.measureText(test).width > maxW && cur) {
      lines.push(cur);
      cur = w;
      if (lines.length >= maxLines - 1) break;
    } else {
      cur = test;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, maxLines);
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function renderVideoFrame(ctx, data, sceneIdx, st) {
  const W = 1280, H = 720;
  const scenes = data.scenes || [];
  const sc = scenes[sceneIdx] || scenes[0];
  if (!sc) return;
  const ease = t => 1 - Math.pow(1 - Math.max(0, Math.min(1, t)), 3);

  // 1. Cyber-space background + ambient glows + grid
  ctx.fillStyle = "#030612";
  ctx.fillRect(0, 0, W, H);
  const g1 = ctx.createRadialGradient(180, 120, 20, 180, 120, 420);
  g1.addColorStop(0, "rgba(124,92,255,0.28)");
  g1.addColorStop(1, "rgba(3,6,18,0)");
  ctx.fillStyle = g1; ctx.fillRect(0, 0, W, H);

  const g2 = ctx.createRadialGradient(1100, 560, 20, 1100, 560, 440);
  g2.addColorStop(0, "rgba(0,245,212,0.24)");
  g2.addColorStop(1, "rgba(3,6,18,0)");
  ctx.fillStyle = g2; ctx.fillRect(0, 0, W, H);

  ctx.strokeStyle = "rgba(56,189,248,0.06)";
  ctx.lineWidth = 1;
  for (let x = 0; x < W; x += 48) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
  for (let y = 0; y < H; y += 48) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }

  // 2. Top HUD pills
  drawRoundedRect(ctx, 40, 26, 285, 40, 20);
  ctx.fillStyle = "rgba(10,20,48,0.88)"; ctx.fill();
  ctx.strokeStyle = "#00f5d4"; ctx.lineWidth = 2; ctx.stroke();
  ctx.fillStyle = "#00f5d4";
  ctx.beginPath(); ctx.arc(64, 46, 6, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "#eef5ff"; ctx.font = "700 16px 'JetBrains Mono', monospace";
  ctx.fillText("LEARNIT // EXPLAINER", 82, 52);

  drawRoundedRect(ctx, W - 210, 26, 170, 40, 20);
  ctx.fillStyle = "rgba(10,20,48,0.88)"; ctx.fill();
  ctx.strokeStyle = "#7c5cff"; ctx.lineWidth = 2; ctx.stroke();
  ctx.fillStyle = "#c084fc"; ctx.font = "700 16px 'JetBrains Mono', monospace";
  ctx.fillText(`SCENE ${sceneIdx + 1} / ${scenes.length}`, W - 186, 52);

  // 3. Scene Layout Renderer
  const p = ease(st * 2.2);
  const yOff = (1 - p) * 26;
  const layout = sc.layout || "bullets";

  if (layout === "title") {
    drawRoundedRect(ctx, 100, 128 + yOff, W - 200, 420, 24);
    ctx.fillStyle = "rgba(10,18,44,0.88)"; ctx.fill();
    ctx.strokeStyle = "#00f5d4"; ctx.lineWidth = 2; ctx.stroke();

    ctx.fillStyle = "#00f5d4"; ctx.font = "700 17px 'JetBrains Mono', monospace";
    ctx.fillText((sc.badge || data.subtitle || "STUDY EXPLAINER").toUpperCase().slice(0, 48), 150, 182 + yOff);

    ctx.fillStyle = "#eef5ff"; ctx.font = "800 44px 'Sora', sans-serif";
    const tLines = wrapCanvasText(ctx, sc.heading || data.title, W - 300, 2);
    tLines.forEach((ln, i) => ctx.fillText(ln, 150, 242 + i * 54 + yOff));

    ctx.fillStyle = "#94a4cc"; ctx.font = "500 22px 'DM Sans', sans-serif";
    ctx.fillText((sc.subtitle || data.subtitle || "").slice(0, 74), 150, 242 + tLines.length * 54 + 10 + yOff);

    const bullets = (sc.bullets || []).slice(0, 3);
    ctx.font = "600 22px 'DM Sans', sans-serif";
    bullets.forEach((b, i) => {
      if (st > 0.18 + i * 0.18) {
        const by = 382 + i * 48 + yOff;
        ctx.fillStyle = "#00f5d4";
        ctx.beginPath(); ctx.arc(164, by - 7, 5, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#dceeff";
        ctx.fillText(String(b).slice(0, 76), 184, by);
      }
    });
  } else if (layout === "diagram" && sc.diagram) {
    ctx.fillStyle = "#eef5ff"; ctx.font = "800 34px 'Sora', sans-serif";
    ctx.fillText((sc.heading || "").slice(0, 56), 70, 124);

    const ins = (sc.diagram.inputs || ["Input 1", "Input 2"]).slice(0, 3);
    const outs = (sc.diagram.outputs || ["Output 1", "Output 2"]).slice(0, 3);
    const inCols = ["#fbbf24", "#38bdf8", "#c084fc"];
    const outCols = ["#34d399", "#00f5d4", "#6d7cff"];
    const cyMid = 348;

    ins.forEach((lbl, i) => {
      const cy = ins.length === 2 ? 275 + i * 146 : 220 + i * 128;
      const col = inCols[i % inCols.length];
      ctx.strokeStyle = "rgba(80,115,175,0.65)"; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(350, cy); ctx.lineTo(520, cyMid); ctx.stroke();
      const prog = (st * 1.45 + i * 0.2) % 1;
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(350 + 170 * prog, cy + (cyMid - cy) * prog, 7, 0, Math.PI * 2); ctx.fill();

      drawRoundedRect(ctx, 72, cy - 34, 278, 68, 16);
      ctx.fillStyle = "rgba(12,22,52,0.92)"; ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 3; ctx.stroke();
      ctx.fillStyle = "#eef5ff"; ctx.font = "700 20px 'DM Sans', sans-serif";
      ctx.fillText(String(lbl).slice(0, 24), 94, cy + 7);
    });

    outs.forEach((lbl, i) => {
      const cy = outs.length === 2 ? 275 + i * 146 : 220 + i * 128;
      const col = outCols[i % outCols.length];
      ctx.strokeStyle = "rgba(56,145,165,0.65)"; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(760, cyMid); ctx.lineTo(930, cy); ctx.stroke();
      if (st > 0.25) {
        const prog = ((st - 0.25) * 1.55 + i * 0.2) % 1;
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.arc(760 + 170 * prog, cyMid + (cy - cyMid) * prog, 7, 0, Math.PI * 2); ctx.fill();
      }
      drawRoundedRect(ctx, 930, cy - 34, 278, 68, 16);
      ctx.fillStyle = "rgba(12,26,52,0.92)"; ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 3; ctx.stroke();
      ctx.fillStyle = "#eef5ff"; ctx.font = "700 20px 'DM Sans', sans-serif";
      ctx.fillText(String(lbl).slice(0, 24), 952, cy + 7);
    });

    // Glowing core
    const pulse = Math.sin(st * Math.PI * 4) * 6;
    ctx.beginPath(); ctx.ellipse(640, cyMid, 124 + pulse, 92 + pulse, 0, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(10,48,48,0.94)"; ctx.fill();
    ctx.strokeStyle = "#00f5d4"; ctx.lineWidth = 4; ctx.stroke();
    ctx.fillStyle = "#00f5d4"; ctx.font = "800 18px 'JetBrains Mono', monospace";
    const coreLines = wrapCanvasText(ctx, (sc.diagram.core || "CORE PROCESS").toUpperCase(), 210, 2);
    coreLines.forEach((ln, i) => {
      const tw = ctx.measureText(ln).width;
      ctx.fillText(ln, 640 - tw / 2, cyMid - 4 + i * 26);
    });
  } else if (layout === "formula") {
    ctx.fillStyle = "#eef5ff"; ctx.font = "800 34px 'Sora', sans-serif";
    ctx.fillText((sc.heading || "Key Formula").slice(0, 56), 70, 124);

    drawRoundedRect(ctx, 84, 178 + yOff, W - 168, 150, 22);
    ctx.fillStyle = "rgba(12,24,58,0.92)"; ctx.fill();
    ctx.strokeStyle = "#00f5d4"; ctx.lineWidth = 3; ctx.stroke();
    ctx.fillStyle = "#00f5d4"; ctx.font = "700 32px 'Sora', sans-serif";
    const eqLines = wrapCanvasText(ctx, sc.formula || sc.subtitle || sc.heading, W - 240, 2);
    eqLines.forEach((ln, i) => {
      const tw = ctx.measureText(ln).width;
      ctx.fillText(ln, (W - tw) / 2, 248 + i * 44 + yOff);
    });

    if (st > 0.22 && (sc.tip || (sc.bullets && sc.bullets[0]))) {
      drawRoundedRect(ctx, 110, 368, W - 220, 165, 20);
      ctx.fillStyle = "rgba(18,22,56,0.9)"; ctx.fill();
      ctx.strokeStyle = "#7c5cff"; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = "#c084fc"; ctx.font = "700 16px 'JetBrains Mono', monospace";
      ctx.fillText("EXAM TIP & TAKEAWAY", 148, 410);
      ctx.fillStyle = "#eef5ff"; ctx.font = "600 23px 'DM Sans', sans-serif";
      const tipLines = wrapCanvasText(ctx, sc.tip || sc.bullets[0], W - 300, 2);
      tipLines.forEach((ln, i) => ctx.fillText(ln, 148, 456 + i * 36));
    }
  } else if (layout === "compare" && sc.compare) {
    ctx.fillStyle = "#eef5ff"; ctx.font = "800 34px 'Sora', sans-serif";
    ctx.fillText((sc.heading || "Comparison").slice(0, 56), 70, 124);

    const cols = [
      { x: 70, title: sc.compare.left_title || "Concept A", items: sc.compare.left || [], col: "#38bdf8" },
      { x: 660, title: sc.compare.right_title || "Concept B", items: sc.compare.right || [], col: "#00f5d4" },
    ];
    cols.forEach((c, ci) => {
      drawRoundedRect(ctx, c.x, 168 + yOff, 550, 385, 20);
      ctx.fillStyle = "rgba(12,20,48,0.9)"; ctx.fill();
      ctx.strokeStyle = c.col; ctx.lineWidth = 2.5; ctx.stroke();
      ctx.fillStyle = c.col; ctx.font = "800 24px 'Sora', sans-serif";
      ctx.fillText(String(c.title).slice(0, 28), c.x + 28, 218 + yOff);
      ctx.fillStyle = "#e2eeff"; ctx.font = "600 20px 'DM Sans', sans-serif";
      (c.items || []).slice(0, 4).forEach((it, ii) => {
        if (st > 0.12 + (ii + ci * 0.5) * 0.14) {
          const lines = wrapCanvasText(ctx, "• " + it, 490, 2);
          lines.forEach((ln, li) => ctx.fillText(ln, c.x + 28, 272 + ii * 72 + li * 28 + yOff));
        }
      });
    });
  } else {
    // bullets / summary
    ctx.fillStyle = "#00f5d4"; ctx.font = "700 15px 'JetBrains Mono', monospace";
    ctx.fillText((sc.badge || (layout === "summary" ? "KEY RECAP" : "CONCEPT BREAKDOWN")).toUpperCase(), 76, 114);
    ctx.fillStyle = "#eef5ff"; ctx.font = "800 36px 'Sora', sans-serif";
    ctx.fillText((sc.heading || "").slice(0, 54), 76, 158);

    const bullets = (sc.bullets || []).slice(0, 4);
    bullets.forEach((b, i) => {
      if (st > 0.12 + i * 0.16) {
        const by = 196 + i * 86;
        drawRoundedRect(ctx, 76, by, W - 152, 70, 16);
        ctx.fillStyle = "rgba(12,22,52,0.88)"; ctx.fill();
        ctx.strokeStyle = i % 2 === 0 ? "rgba(0,245,212,0.55)" : "rgba(124,92,255,0.55)";
        ctx.lineWidth = 2; ctx.stroke();
        ctx.fillStyle = "#00f5d4"; ctx.font = "700 19px 'JetBrains Mono', monospace";
        ctx.fillText(String(i + 1).padStart(2, "0"), 102, by + 42);
        ctx.fillStyle = "#eef5ff"; ctx.font = "600 22px 'DM Sans', sans-serif";
        ctx.fillText(String(b).slice(0, 78), 148, by + 42);
      }
    });
  }

  // 4. Bottom caption bar
  drawRoundedRect(ctx, 90, H - 102, W - 180, 58, 14);
  ctx.fillStyle = "rgba(7,13,34,0.92)"; ctx.fill();
  ctx.strokeStyle = "rgba(56,189,248,0.65)"; ctx.lineWidth = 2; ctx.stroke();
  ctx.fillStyle = "#eef5ff"; ctx.font = "600 21px 'DM Sans', sans-serif";
  const cap = String(sc.caption || sc.narration || "").slice(0, 96);
  const capW = ctx.measureText(cap).width;
  ctx.fillText(cap, Math.max(112, (W - capW) / 2), H - 66);

  // 5. Overall timeline progress bar
  const totalProg = (sceneIdx + Math.min(1, st)) / Math.max(1, scenes.length);
  drawRoundedRect(ctx, 40, H - 24, W - 80, 10, 5);
  ctx.fillStyle = "rgba(25,38,74,0.9)"; ctx.fill();
  if (totalProg > 0.01) {
    drawRoundedRect(ctx, 40, H - 24, Math.max(12, (W - 80) * totalProg), 10, 5);
    const pg = ctx.createLinearGradient(40, 0, W - 40, 0);
    pg.addColorStop(0, "#7c5cff"); pg.addColorStop(1, "#00f5d4");
    ctx.fillStyle = pg; ctx.fill();
  }
}

async function fetchSceneAudioBlob(cid, text, voice) {
  const key = `${cid}:${voice}:${text}`;
  if (vidState.audioCache[key]) return vidState.audioCache[key];
  const r = await fetch(API + `/courses/${cid}/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice }),
  });
  if (!r.ok) throw new Error("Neural voice unavailable");
  const blob = await r.blob();
  vidState.audioCache[key] = blob;
  return blob;
}

async function renderVideoTab() {
  stopVideoStudio();
  const tb = $("#tabBody");
  if (vidState.cid !== course.id) {
    vidState = { ...vidState, cid: course.id, data: null, idx: 0, audioCache: {} };
  }
  if (!vidState.data) {
    tb.innerHTML = `<div class="card"><p class="small"><span class="spin"></span>Loading Explainer Video Studio…</p></div>`;
    try {
      const existing = await api(`/courses/${course.id}/video`);
      if (existing && existing.ready) { vidState.data = existing; cacheSet("video_" + course.id, existing); }
    } catch {
      const cached = await cacheGet("video_" + course.id);
      if (cached && cached.ready) vidState.data = cached;
    }
  }
  if (!vidState.data) {
    tb.innerHTML = `<div class="card">
      <h3>🎬 Animated Explainer Video Studio</h3>
      <p class="small">Turn your uploaded PDFs, slides, photos, and notes into a 720p HD animated explainer video with neural voiceover, diagrams, captions, and downloadable <code>.webm</code> export.</p>
      <label>Focus topic (optional)</label>
      <input type="text" id="vidFocus" placeholder="Leave blank for full course, or e.g. 'Chapter 2 formulas'">
      <p><button class="btn" id="genVid">Generate Explainer Video</button></p>
    </div>`;
    $("#genVid").onclick = async e => {
      e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span>Directing scenes &amp; voiceover script…';
      try {
        const d = await post(`/courses/${course.id}/video`, { focus: $("#vidFocus").value.trim() });
        vidState.data = d; vidState.idx = 0;
        cacheSet("video_" + course.id, d);
        renderVideoTab();
      } catch (err) {
        if (err.upgrade_required) openProModal(err.message);
        else toast(err.message, "err");
        renderVideoTab();
      }
    };
    return;
  }

  const data = vidState.data;
  const scenes = data.scenes || [];
  const voices = data.voices || { "en-US-AriaNeural": "Aria (US · Friendly)" };
  if (!voices[vidState.voiceId]) vidState.voiceId = data.default_voice || Object.keys(voices)[0];

  tb.innerHTML = `
    <div class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:10px">
        <div><h3 style="margin:0">${esc(data.title)}</h3><div class="small">${scenes.length} animated scenes · 720p HD · Voiceover synced</div></div>
        <button class="btn ghost" id="regenVid" style="padding:7px 14px;font-size:13px">Regenerate</button>
      </div>
      <div class="vid-stage"><canvas id="vidCanvas" width="1280" height="720"></canvas></div>
      <div class="vid-bar">
        <div class="row">
          <button class="btn" id="vPlay" style="padding:9px 18px">▶ Play with Voice</button>
          <button class="btn ghost" id="vPrev" style="padding:9px 13px">◀</button>
          <button class="btn ghost" id="vNext" style="padding:9px 13px">▶</button>
        </div>
        <div class="row">
          <select id="vVoice" style="width:auto;margin:0;padding:8px 12px;font-size:13px">
            ${Object.entries(voices).map(([k, lbl]) => `<option value="neural:${esc(k)}" ${vidState.voiceMode === "neural" && vidState.voiceId === k ? "selected" : ""}>🎙 ${esc(lbl)}</option>`).join("")}
            <option value="browser" ${vidState.voiceMode === "browser" ? "selected" : ""}>🔊 Browser Voice (Offline)</option>
            <option value="mute" ${vidState.voiceMode === "mute" ? "selected" : ""}>🔇 Mute</option>
          </select>
          <select id="vSpeed" style="width:auto;margin:0;padding:8px 10px;font-size:13px">
            <option value="0.85" ${vidState.speed === 0.85 ? "selected" : ""}>0.85×</option>
            <option value="1" ${vidState.speed === 1 ? "selected" : ""}>1×</option>
            <option value="1.25" ${vidState.speed === 1.25 ? "selected" : ""}>1.25×</option>
          </select>
          <button class="btn blue" id="vExport" style="padding:9px 15px;font-size:13px">⬇ Download Video</button>
        </div>
      </div>
      <div id="vExportMsg" class="small" style="font-weight:700;color:var(--teal);min-height:18px"></div>
      <div class="vid-scenes" id="vChips">
        ${scenes.map((sc, i) => `<button class="vid-chip ${i === vidState.idx ? "on" : ""}" data-si="${i}">${i + 1}. ${esc(sc.heading.slice(0, 24))}</button>`).join("")}
      </div>
      <div class="vid-script" id="vScript"><b>Scene ${vidState.idx + 1} voiceover:</b> ${esc(scenes[vidState.idx]?.narration || "")}</div>
    </div>`;

  const canvas = $("#vidCanvas");
  const ctx = canvas.getContext("2d");

  const updateMeta = () => {
    const sc = scenes[vidState.idx];
    if ($("#vScript")) $("#vScript").innerHTML = `<b>Scene ${vidState.idx + 1} voiceover:</b> ${esc(sc?.narration || "")}`;
    tb.querySelectorAll(".vid-chip").forEach((c, i) => c.classList.toggle("on", i === vidState.idx));
    if ($("#vPlay")) $("#vPlay").textContent = vidState.playing ? "⏸ Pause" : "▶ Play with Voice";
  };

  renderVideoFrame(ctx, data, vidState.idx, 0.85);

  const playScene = async idx => {
    if (!vidState.playing) return;
    if (idx >= scenes.length) {
      stopVideoStudio();
      vidState.idx = 0;
      renderVideoFrame(ctx, data, 0, 1);
      updateMeta();
      return;
    }
    vidState.idx = idx;
    updateMeta();
    const sc = scenes[idx];
    const baseMs = Math.max(4500, ((+sc.duration || 7) * 1000) / vidState.speed);
    vidState.sceneDur = baseMs;
    vidState.sceneStart = performance.now();
    let advanced = false;
    const goNext = () => {
      if (advanced || !vidState.playing) return;
      advanced = true;
      playScene(idx + 1);
    };

    const tick = now => {
      if (!vidState.playing) return;
      const st = Math.min(1, (now - vidState.sceneStart) / Math.max(1000, vidState.sceneDur));
      renderVideoFrame(ctx, data, idx, st);
      if (st < 1) vidState.raf = requestAnimationFrame(tick);
      else if (vidState.voiceMode === "mute") goNext();
    };
    if (vidState.raf) cancelAnimationFrame(vidState.raf);
    vidState.raf = requestAnimationFrame(tick);

    const narr = sc.narration || sc.caption || sc.heading;
    if (vidState.voiceMode === "neural") {
      try {
        const blob = await fetchSceneAudioBlob(course.id, narr, vidState.voiceId);
        if (!vidState.playing || vidState.idx !== idx) return;
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audio.playbackRate = vidState.speed;
        vidState.audioEl = audio;
        audio.onloadedmetadata = () => {
          if (audio.duration && Number.isFinite(audio.duration)) {
            vidState.sceneDur = Math.max(3500, (audio.duration * 1000) / vidState.speed);
          }
        };
        audio.onended = () => { URL.revokeObjectURL(url); goNext(); };
        audio.onerror = () => { URL.revokeObjectURL(url); setTimeout(goNext, 2500); };
        await audio.play();
        return;
      } catch {
        // Seamless fallback to browser speechSynthesis
      }
    }
    if (vidState.voiceMode !== "mute" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(narr);
      u.rate = vidState.speed;
      u.onend = () => goNext();
      u.onerror = () => setTimeout(goNext, 2500);
      window.speechSynthesis.speak(u);
    }
  };

  $("#vPlay").onclick = () => {
    if (vidState.playing) {
      stopVideoStudio();
      updateMeta();
    } else {
      vidState.playing = true;
      playScene(vidState.idx);
    }
  };
  $("#vPrev").onclick = () => {
    const was = vidState.playing; stopVideoStudio();
    vidState.idx = Math.max(0, vidState.idx - 1);
    renderVideoFrame(ctx, data, vidState.idx, 0.9); updateMeta();
    if (was) { vidState.playing = true; playScene(vidState.idx); }
  };
  $("#vNext").onclick = () => {
    const was = vidState.playing; stopVideoStudio();
    vidState.idx = Math.min(scenes.length - 1, vidState.idx + 1);
    renderVideoFrame(ctx, data, vidState.idx, 0.9); updateMeta();
    if (was) { vidState.playing = true; playScene(vidState.idx); }
  };
  tb.querySelectorAll(".vid-chip").forEach(c => c.onclick = () => {
    const was = vidState.playing; stopVideoStudio();
    vidState.idx = +c.dataset.si;
    renderVideoFrame(ctx, data, vidState.idx, 0.9); updateMeta();
    if (was) { vidState.playing = true; playScene(vidState.idx); }
  });
  $("#vVoice").onchange = e => {
    const val = e.target.value;
    if (val.startsWith("neural:")) { vidState.voiceMode = "neural"; vidState.voiceId = val.slice(7); }
    else vidState.voiceMode = val;
  };
  $("#vSpeed").onchange = e => { vidState.speed = +e.target.value || 1; };
  $("#regenVid").onclick = async e => {
    stopVideoStudio();
    e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span>Regenerating…';
    try {
      const d = await post(`/courses/${course.id}/video`, { force: true });
      vidState.data = d; vidState.idx = 0; vidState.audioCache = {};
      cacheSet("video_" + course.id, d);
      renderVideoTab();
    } catch (err) { toast(err.message, "err"); renderVideoTab(); }
  };

  // Download full narrated 720p .webm video (Canvas + Web Audio neural voice mix)
  $("#vExport").onclick = async e => {
    if (typeof MediaRecorder === "undefined") return toast("Video export is not supported in this browser. Try Chrome, Edge, or Safari 16+.", "err");
    stopVideoStudio();
    vidState.recording = true;
    const btn = e.target;
    const msg = $("#vExportMsg");
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span>Preparing voice…';

    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const actx = new AC();
      const dest = actx.createMediaStreamDestination();
      const buffers = [];
      let hasVoice = false;

      if (vidState.voiceMode !== "mute") {
        for (let i = 0; i < scenes.length; i++) {
          if (!vidState.recording) throw new Error("Export cancelled");
          msg.textContent = `Synthesizing voiceover (${i + 1}/${scenes.length})…`;
          try {
            const blob = await fetchSceneAudioBlob(course.id, scenes[i].narration || scenes[i].caption, vidState.voiceId);
            const ab = await blob.arrayBuffer();
            buffers.push(await actx.decodeAudioData(ab.slice(0)));
            hasVoice = true;
          } catch {
            buffers.push(null);
          }
        }
      }

      const canvasStream = canvas.captureStream(24);
      const tracks = [...canvasStream.getVideoTracks(), ...(hasVoice ? dest.stream.getAudioTracks() : [])];
      const mimeCandidates = [
        "video/webm;codecs=vp9,opus",
        "video/webm;codecs=vp8,opus",
        "video/webm",
        "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
        "video/mp4",
      ];
      const mime = mimeCandidates.find(m => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) || "";
      const isMp4 = mime.startsWith("video/mp4");
      const recOpts = mime ? { mimeType: mime, videoBitsPerSecond: 2_800_000 } : { videoBitsPerSecond: 2_800_000 };
      const recorder = new MediaRecorder(new MediaStream(tracks), recOpts);
      const chunks = [];
      recorder.ondataavailable = ev => { if (ev.data && ev.data.size) chunks.push(ev.data); };
      const donePromise = new Promise(res => { recorder.onstop = res; });

      btn.innerHTML = '<span class="spin"></span>Recording HD video…';
      recorder.start(250);

      for (let i = 0; i < scenes.length; i++) {
        if (!vidState.recording) break;
        vidState.idx = i;
        updateMeta();
        msg.textContent = `Recording scene ${i + 1} / ${scenes.length}${hasVoice ? " (with voiceover)" : ""}…`;
        const buf = buffers[i];
        const durMs = buf ? Math.max(3000, (buf.duration * 1000) / vidState.speed + 450) : Math.max(4000, ((+scenes[i].duration || 6) * 1000) / vidState.speed);
        if (buf) {
          const src = actx.createBufferSource();
          src.buffer = buf;
          src.playbackRate.value = vidState.speed;
          src.connect(dest);
          src.start();
        }
        const t0 = performance.now();
        await new Promise(res => {
          const step = now => {
            const st = Math.min(1, (now - t0) / durMs);
            renderVideoFrame(ctx, data, i, st);
            if (st < 1 && vidState.recording) requestAnimationFrame(step);
            else res();
          };
          requestAnimationFrame(step);
        });
      }

      recorder.stop();
      await donePromise;
      await actx.close().catch(() => {});

      const outBlob = new Blob(chunks, { type: isMp4 ? "video/mp4" : "video/webm" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(outBlob);
      a.download = (data.title || "learnit-explainer").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48) + (isMp4 ? "-explainer.mp4" : "-explainer.webm");
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      msg.textContent = hasVoice
        ? "✓ Downloaded 720p HD explainer video with neural voiceover!"
        : "✓ Downloaded 720p HD explainer video (silent — neural voice unavailable).";
    } catch (err) {
      msg.textContent = err.message;
    } finally {
      vidState.recording = false;
      btn.disabled = false;
      btn.textContent = "⬇ Download Video";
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
      toast(err.message, "err");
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
      toast(err.message, "err");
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
      body += `<input class="fill" id="fillIn" autocomplete="off" placeholder="Type your answer">`;
    } else if (ex.type === "num") {
      body += `<div class="row"><input class="fill" id="numIn" inputmode="decimal" autocomplete="off" placeholder="Your answer" style="flex:1">${ex.unit ? `<b>${esc(ex.unit)}</b>` : ""}</div>`;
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
      inp.onkeydown = e => e.key === "Enter" && !check.disabled && check.click();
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
        toast(err.message, "err");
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

    const payload = { sid: s.sid, kind: s.kind === "lesson" ? "lesson" : "quiz", unit: s.unit, idx: s.idx, results: finalResults, xp: finalXp, score: finalScore };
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
      catch (err) { toast(err.message, "err"); e.target.disabled = false; e.target.textContent = "Mark resolved"; }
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
