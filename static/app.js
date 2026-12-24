/* LearnIt frontend - vanilla JS, no build step */
const $ = (s, el = document) => el.querySelector(s);
const app = $("#app");
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const norm = s => String(s).toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

async function api(path, opts = {}) {
  const r = await fetch("/api" + path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) throw new Error(data.error || "Request failed (" + r.status + ")");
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
      else reject(new Error(data.error || "Request failed (" + xhr.status + ")"));
    };
    xhr.onerror = () => reject(new Error("Network error while uploading. Please try again."));
    xhr.send(formData);
  });
}

let course = null;        // currently opened course (full payload)
let chatHistory = [];
let currentUser = null;   // {email, name} when signed in, else null
let authMode = "login";

async function refreshAuth() {
  try {
    const a = await api("/auth/me");
    currentUser = a.signed_in ? a.user : null;
  } catch {
    currentUser = null;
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

function setAuthMode(mode) {
  authMode = mode;
  $("#authErr").textContent = "";
  $("#authTitle").textContent = mode === "register" ? "Create your account" : "Sign in to LearnIt";
  $("#authNameWrap").classList.toggle("hidden", mode !== "register");
  $("#authSubmit").textContent = mode === "register" ? "Create account" : "Sign in";
  $("#authForm").password.autocomplete = mode === "register" ? "new-password" : "current-password";
  document.querySelectorAll("[data-amode]").forEach(b => b.classList.toggle("on", b.dataset.amode === mode));
}

$("#authBtn").onclick = () => openAuthModal("login");
$("#authClose").onclick = () => $("#authModal").classList.add("hidden");
$("#authModal").onclick = e => { if (e.target.id === "authModal") $("#authModal").classList.add("hidden"); };
document.querySelectorAll("[data-amode]").forEach(b => b.onclick = () => setAuthMode(b.dataset.amode));

$("#authForm").onsubmit = async e => {
  e.preventDefault();
  const f = e.target;
  const btn = $("#authSubmit");
  $("#authErr").textContent = "";
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span>' + (authMode === "register" ? "Creating account…" : "Signing in…");
  try {
    const endpoint = authMode === "register" ? "/auth/register" : "/auth/login";
    const body = { email: f.email.value.trim(), password: f.password.value };
    if (authMode === "register") body.name = f.name.value.trim();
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
    btn.textContent = authMode === "register" ? "Create account" : "Sign in";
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
async function route() {
  await refreshAuth();
  refreshStats().catch(() => {});
  const m = location.hash.match(/^#\/course\/(\d+)/);
  m ? showCourse(+m[1]) : showHome();
}

/* ------------------------------------------------------------------ home */
async function showHome() {
  course = null; chatHistory = []; $("#chatFab").classList.add("hidden"); $("#chatPanel").classList.add("hidden");
  const courses = await api("/courses");
  app.innerHTML = `
    <section class="hero"><div class="eyebrow">Adaptive learning</div>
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
          <div style="flex:1"><label>Level</label>
            <select name="level"><option>beginner</option><option>intermediate</option><option>advanced</option></select></div>
        </div>
        <label>Goal (optional)</label>
        <input type="text" name="goal" placeholder="e.g. pass my exam in 2 weeks">
        <label>Your study material (PDF, DOCX, PPTX, TXT, MD)</label>
        <input type="file" name="files" multiple accept=".pdf,.docx,.pptx,.txt,.md,.csv">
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
        <div style="flex:1"><b>${esc(c.title)}</b><div class="small">${c.year_label ? esc(c.year_label) + " · " : ""}${esc(c.level)} · ${c.done}/${c.total} lessons${c.due ? ` · <span class="badge">${c.due} to review</span>` : ""}</div>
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
  course = await api("/courses/" + id);
  $("#chatFab").classList.remove("hidden");
  const o = course.outline;
  const total = o.units.reduce((n, u) => n + u.lessons.length, 0);
  const done = o.units.reduce((n, u) => n + u.lessons.filter(l => l.done).length, 0);
  app.innerHTML = `
    <a href="#/" class="small">← All courses</a>
    <h1>${esc(o.title)}</h1>
    <p class="small">${course.year_label ? esc(course.year_label) + " · " : ""}${esc(course.level || "")}${o.description ? " — " + esc(o.description) : ""}</p>
    <div class="row"><div class="bar"><i style="width:${total ? 100 * done / total : 0}%"></i></div><span class="small">${done}/${total}</span></div>
    <div class="tabs">
      <button class="tab" data-t="path">Learn</button>
      <button class="tab" data-t="revise">Revise${course.due_count ? ` <span class="badge">${course.due_count}</span>` : ""}</button>
      <button class="tab" data-t="quiz">Quiz</button><button class="tab" data-t="mastery">Mastery</button><button class="tab" data-t="sources">Sources</button>
    </div>
    <div id="tabBody"></div>`;
  app.querySelectorAll(".tab").forEach(b => { b.classList.toggle("on", b.dataset.t === tab); b.onclick = () => { tab = b.dataset.t; showCourse(id); }; });
  ({ path: renderPath, revise: renderRevise, quiz: renderQuizTab, mastery: renderMastery, sources: renderSources })[tab]();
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
      runSession({ title: "Revision", exercises: d.exercises, cards: [], kind: "revise" });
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
      <label style="font-weight:600"><input type="checkbox" id="qExam"> Exam mode: timed, answers explained only at the end</label>
      <p><button class="btn blue" id="qGo">Start quiz</button></p>
    </div>`;
  $("#qGo").onclick = async e => {
    e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span>Writing and checking your quiz…';
    try {
      const n = +$("#qN").value, exam = $("#qExam").checked;
      const d = await post(`/courses/${course.id}/quiz`, { n, focus: $("#qFocus").value });
      runSession({ title: exam ? "Exam" : "Mastery quiz", exercises: d.exercises, cards: [], kind: "quiz", exam, timer: exam ? Math.round(n * 75) : 0 });
    } catch (err) { alert(err.message); renderQuizTab(); }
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
      <input type="file" id="sFiles" multiple accept=".pdf,.docx,.pptx,.txt,.md,.csv">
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
  try {
    const d = await api(`/courses/${course.id}/lesson/${u}/${l}`);
    $("#loading").remove();
    runSession({ ...d, kind: "lesson", unit: u, idx: l, prevBest: course.outline.units[u].lessons[l].best || 0 });
  } catch (err) { $("#loading").remove(); alert(err.message); }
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
  const queue = [...(s.cards || []).map(c => ({ _card: c })), ...s.exercises.map(e => ({ ...e }))];
  const totalEx = s.exercises.length;
  let pos = 0, correctFirst = 0, xp = 0, answered = 0, timeLeft = s.timer || 0, tick = null, ended = false;
  const results = [], missed = [], seen = new Set(), retried = new Set();
  const el = document.createElement("div");
  el.className = "player"; document.body.appendChild(el);

  const exit = () => { clearInterval(tick); el.remove(); showCourse(course.id); };
  const mmss = t => Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
  function frame(body, foot) {
    el.innerHTML = `<div class="ptop"><button class="x" id="pq" aria-label="Quit">✕</button><div class="bar"><i style="width:${100 * answered / Math.max(1, totalEx)}%"></i></div>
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
    frame(`<h2>${esc(c.title)}</h2><div class="teach">${esc(c.body)}${c.example ? `<div class="ex">💡 ${esc(c.example)}</div>` : ""}${srcLine(c.source)}</div>`,
      `<span class="small">AI can make mistakes. Check key facts with your textbook.</span><button class="btn" id="cont">Continue</button>`);
    $("#cont").onclick = () => { pos++; next(); };
  }

  function showExercise(ex) {
    let getAnswer, locked = false;
    let body = `<h2>${esc(ex.q)}</h2>`;
    if (ex.type === "mcq") {
      body += shuffle(ex.options.map((t, i) => ({ t, i }))).map(o => `<button class="opt" data-i="${o.i}">${esc(o.t)}</button>`).join("");
    } else if (ex.type === "tf") {
      body += `<button class="opt" data-i="true">True</button><button class="opt" data-i="false">False</button>`;
    } else if (ex.type === "fill") {
      body += `<input class="fill" id="fillIn" autocomplete="off" placeholder="Type your answer">`;
    } else if (ex.type === "num") {
      body += `<div class="row"><input class="fill" id="numIn" inputmode="decimal" autocomplete="off" placeholder="Your answer" style="flex:1">${ex.unit ? `<b>${esc(ex.unit)}</b>` : ""}</div>`;
    } else if (ex.type === "order") {
      body += `<div class="ans" id="ans"></div><div class="bank" id="bank"></div>`;
    } else if (ex.type === "match") {
      body += `<div class="match"><div id="mL"></div><div id="mR"></div></div>`;
    }
    frame(body, `<span></span><button class="btn" id="check" disabled>Check</button>`);
    const check = $("#check");
    const setReady = v => check.disabled = !v;
    let value = null;

    if (ex.type === "mcq" || ex.type === "tf") {
      el.querySelectorAll(".opt").forEach(b => b.onclick = () => {
        if (locked) return;
        el.querySelectorAll(".opt").forEach(x => x.classList.remove("sel")); b.classList.add("sel");
        value = b.dataset.i; setReady(true);
      });
      getAnswer = () => {
        const right = String(ex.answer);
        el.querySelectorAll(".opt").forEach(b => { if (b.dataset.i === right) b.classList.add("ok"); else if (b.classList.contains("sel")) b.classList.add("bad"); });
        return value === right;
      };
    } else if (ex.type === "fill" || ex.type === "num") {
      const inp = $(ex.type === "fill" ? "#fillIn" : "#numIn"); inp.focus();
      inp.oninput = () => setReady(inp.value.trim());
      inp.onkeydown = e => e.key === "Enter" && !check.disabled && check.click();
      getAnswer = () => {
        inp.disabled = true;
        if (ex.type === "fill") return [ex.answer, ...(ex.accept || [])].map(norm).includes(norm(inp.value));
        const v = parseFloat(inp.value.replace(/,/g, "")), a = +ex.answer;
        const tol = +ex.tolerance > 0 ? +ex.tolerance : Math.abs(a) * 0.01;
        return Number.isFinite(v) && Math.abs(v - a) <= tol + 1e-9;
      };
    } else if (ex.type === "order") {
      const placed = [], bank = shuffle(ex.items.map((t, i) => ({ t, i })));
      const draw = () => {
        $("#ans").innerHTML = placed.map((p, k) => `<button class="tok" data-k="${k}">${esc(p.t)}</button>`).join("");
        $("#bank").innerHTML = bank.map((p, k) => `<button class="tok" data-k="${k}">${esc(p.t)}</button>`).join("");
        $("#ans").querySelectorAll(".tok").forEach(b => b.onclick = () => { if (!locked) { bank.push(placed.splice(+b.dataset.k, 1)[0]); draw(); } });
        $("#bank").querySelectorAll(".tok").forEach(b => b.onclick = () => { if (!locked) { placed.push(bank.splice(+b.dataset.k, 1)[0]); draw(); } });
        setReady(!bank.length);
      };
      draw();
      getAnswer = () => placed.every((p, k) => p.i === k);
    } else if (ex.type === "match") {
      const L = shuffle(ex.pairs.map((p, i) => ({ t: p[0], i }))), R = shuffle(ex.pairs.map((p, i) => ({ t: p[1], i })));
      let selL = null, left = ex.pairs.length, mistakes = 0;
      $("#mL").innerHTML = L.map(p => `<button class="tok" style="width:100%;margin:5px 0" data-i="${p.i}">${esc(p.t)}</button>`).join("");
      $("#mR").innerHTML = R.map(p => `<button class="tok" style="width:100%;margin:5px 0" data-i="${p.i}">${esc(p.t)}</button>`).join("");
      $("#mL").querySelectorAll(".tok").forEach(b => b.onclick = () => { $("#mL").querySelectorAll(".tok").forEach(x => x.classList.remove("sel")); b.classList.add("sel"); selL = b; });
      $("#mR").querySelectorAll(".tok").forEach(b => b.onclick = () => {
        if (!selL) return;
        if (selL.dataset.i === b.dataset.i) { selL.classList.add("gone"); b.classList.add("gone"); selL = null; if (--left === 0) setReady(true); }
        else { mistakes++; b.classList.add("wrong"); setTimeout(() => b.classList.remove("wrong"), 500); }
      });
      getAnswer = () => mistakes === 0;
    }

    check.onclick = () => {
      if (ended) return;
      locked = true;
      const ok = getAnswer();
      const firstTry = !seen.has(ex);
      seen.add(ex);
      if (firstTry) { results.push({ concept: ex.concept || "general", correct: ok }); answered++; }
      if (ok) { if (firstTry) { correctFirst++; xp += 10; } else xp += 5; }
      else {
        if (firstTry) missed.push(ex);
        if (!s.exam && !retried.has(ex)) { retried.add(ex); queue.push(ex); }        // one more try later, no penalty
      }
      const bar = el.querySelector(".ptop .bar > i"); if (bar) bar.style.width = (100 * answered / Math.max(1, totalEx)) + "%";
      const pf = $("#pf"); pf.className = "pfoot " + (ok ? "ok" : "bad");
      if (s.exam) {
        pf.innerHTML = `<div class="in"><div><b>Answer saved</b></div><button class="btn" id="cont">Next</button></div>`;
      } else {
        const reveal = !ok ? `<div class="small">Answer: ${esc(answerText(ex))}</div>` : "";
        pf.innerHTML = `<div class="in"><div><b>${ok ? "Correct" : "Not quite. This one will come back."}</b>${reveal}
          <div class="small" style="color:inherit">${esc(ex.explain || "")}</div>${srcLine(ex.source)}
          <button class="linkbtn" id="rep">Report a problem with this question</button></div>
          <button class="btn ${ok ? "" : "red"}" id="cont">Continue</button></div>`;
        $("#rep").onclick = async e => {
          try { await post(`/courses/${course.id}/report`, { question: ex.q, ref: ex.concept, reason: "wrong or unclear" }); e.target.textContent = "Reported. Thank you."; } catch (err) { e.target.textContent = err.message; }
          e.target.disabled = true;
        };
      }
      $("#cont").onclick = () => { pos++; next(); };
      $("#cont").focus();
    };
  }

  async function finish() {
    if (ended) return; ended = true; clearInterval(tick);
    const score = Math.round(100 * correctFirst / Math.max(1, totalEx));
    xp += 10;
    if (s.kind === "lesson" && s.prevBest > 0 && score > s.prevBest) xp += 20;             // reward improvement
    try { await post(`/courses/${course.id}/result`, { kind: s.kind === "lesson" ? "lesson" : "quiz", unit: s.unit, idx: s.idx, results, xp, score }); } catch (e) { }
    const weak = [...new Set(missed.map(m => m.concept || "general"))];
    const review = s.exam && missed.length ? `<div class="reviewlist"><h3>What to review</h3>${missed.map(m => `<div class="card"><b>${esc(m.q)}</b><div class="small">Answer: ${esc(answerText(m))}</div><div class="small">${esc(m.explain || "")}</div>${srcLine(m.source)}</div>`).join("")}</div>` : "";
    el.innerHTML = `<div class="pbody center" style="margin-top:8vh">
      <div class="big">${score >= 80 ? "🏆" : score >= 50 ? "👍" : "💪"}</div>
      <h1>${s.exam ? "Exam finished" : s.kind === "revise" ? "Revision done" : "Lesson complete"}</h1>
      <p>You scored <b>${score}%</b> and earned <b>${xp} XP</b>.</p>
      ${weak.length ? `<p class="small">To revisit: ${weak.map(esc).join(", ")}. These come back tomorrow in Revise.</p>` : `<p class="small">Nothing missed. Your next review is scheduled automatically.</p>`}
      <p><button class="btn" id="done">Continue</button></p>${review}</div>`;
    $("#done").onclick = exit;
    refreshStats();
  }
  next();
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
    wait.textContent = r.reply; wait.insertAdjacentHTML("beforeend", refs);
    chatHistory.push({ role: "assistant", content: r.reply });
  } catch (err) { wait.textContent = "Error: " + err.message; chatHistory.pop(); }
  $("#chatLog").scrollTop = 1e9;
};

route();
