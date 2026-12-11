import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";
const PDFJS_WORKER = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";
const MAMMOTH = "https://cdn.jsdelivr.net/npm/mammoth@1.13.1/mammoth.browser.min.js";

const STATUSES = [
  ["new", "New"], ["saved", "Saved"], ["applied", "Applied"], ["interview", "Interview"],
  ["offer", "Offer"], ["rejected", "Rejected"], ["archived", "Archived"],
];
const STATUS_LABEL = Object.fromEntries(STATUSES);
const PIPELINE = ["saved", "applied", "interview", "offer", "rejected"];
const ACTIVE = new Set(["new", "saved", "applied", "interview", "offer"]);
const SOURCE_LABEL = {
  remotive: "Remotive", remoteok: "Remote OK", jobicy: "Jobicy", arbeitnow: "Arbeitnow",
  himalayas: "Himalayas", jsearch: "Google Jobs", manual: "Added by you",
};
const JOB_COLUMNS = "id,source,title,company,location,is_remote,eligibility,url,salary,posted_at,score,score_reason,status,notes,applied_at,created_at";

// ---------- small helpers ----------
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const list = (s) => String(s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const safeUrl = (u) => (/^https?:\/\//i.test(u ?? "") ? u : null);

function ago(iso) {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d < 30 ? `${d} d ago` : new Date(iso).toLocaleDateString();
}

function store(key, val) {
  try {
    if (val === undefined) return JSON.parse(localStorage.getItem(key) ?? "null");
    localStorage.setItem(key, JSON.stringify(val));
  } catch { return null; }
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `show${isError ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ""), isError ? 7000 : 4000);
}

async function fnError(error) {
  try {
    const body = await error?.context?.json?.();
    if (body?.error) return body.error;
  } catch { /* ignore */ }
  return error?.message ?? String(error);
}

// ---------- state ----------
const DEFAULT_FILTERS = { type: "all", status: "active", minScore: 0, hideNo: true, q: "", sort: "score" };
const state = {
  session: null,
  profile: null,
  jobs: [],
  tab: "jobs",
  filters: { ...DEFAULT_FILTERS, ...(store("jobcrm.filters") ?? {}) },
  expanded: new Set(),
  descs: {},
  asked: new Set(), // jobs whose apply page was just opened
  adding: false,
  busy: "",
  resumeDraft: "",
  sentTo: "",
};

// ---------- setup check ----------
const configured = !SUPABASE_URL.includes("YOUR-PROJECT-REF") && !SUPABASE_ANON_KEY.startsWith("YOUR-");
const sb = configured ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

// ---------- data ----------
async function loadAll() {
  const uid = state.session.user.id;
  const [p, j] = await Promise.all([
    sb.from("profiles").select("*").eq("user_id", uid).maybeSingle(),
    sb.from("jobs").select(JOB_COLUMNS).order("created_at", { ascending: false }).limit(2000),
  ]);
  if (p.error) toast(p.error.message, true);
  if (j.error) toast(j.error.message, true);
  state.profile = p.data ?? null;
  state.jobs = j.data ?? [];
  if (!state.profile?.titles?.length && state.tab === "jobs" && !state.jobs.length) state.tab = "profile";
  render();
}

async function updateJob(id, patch) {
  const job = state.jobs.find((j) => j.id === id);
  if (!job) return;
  const before = { ...job };
  if (patch.status === "applied" && !job.applied_at) patch.applied_at = new Date().toISOString();
  Object.assign(job, patch);
  render();
  const { error } = await sb.from("jobs").update(patch).eq("id", id);
  if (error) {
    Object.assign(job, before);
    render();
    toast(`Couldn't save: ${error.message}`, true);
  }
}

async function fetchNow() {
  state.busy = "fetch";
  render();
  toast("Fetching jobs and scoring them… this can take a minute or two.");
  const { data, error } = await sb.functions.invoke("fetch-jobs", { body: {} });
  state.busy = "";
  if (error) {
    render();
    return toast(await fnError(error), true);
  }
  const r = data?.results?.[0];
  await loadAll();
  if (r) {
    const failed = Object.entries(r.sources).filter(([, v]) => typeof v === "string").map(([k]) => SOURCE_LABEL[k] ?? k);
    toast(`Added ${r.inserted} new job${r.inserted === 1 ? "" : "s"}, scored ${r.scoring?.scored ?? 0}.` +
      (failed.length ? ` Couldn't reach: ${failed.join(", ")}.` : ""));
  }
}

// ---------- resume reading ----------
async function readResumeFile(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith(".pdf")) {
    const pdfjs = await import(PDFJS);
    pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const content = await (await doc.getPage(i)).getTextContent();
      pages.push(content.items.map((it) => it.str + (it.hasEOL ? "\n" : " ")).join(""));
    }
    return pages.join("\n\n");
  }
  if (name.endsWith(".docx")) {
    if (!window.mammoth) {
      await new Promise((ok, fail) => {
        const s = document.createElement("script");
        s.src = MAMMOTH;
        s.onload = ok;
        s.onerror = () => fail(new Error("Couldn't load the Word reader."));
        document.head.appendChild(s);
      });
    }
    const r = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return r.value;
  }
  if (name.endsWith(".txt") || name.endsWith(".md")) return file.text();
  throw new Error("Use a PDF, Word (.docx) or text file.");
}

// ---------- views ----------
function render() {
  const app = $("#app");
  if (!configured) return (app.innerHTML = viewSetup());
  if (!state.session) return (app.innerHTML = viewLogin());
  app.innerHTML = viewHeader() + `<main>${
    state.tab === "jobs" ? viewJobs() : state.tab === "pipeline" ? viewPipeline() : viewProfile()
  }</main>`;
}

function viewSetup() {
  return `<div class="login"><h1>Almost there</h1>
    <p>Open <code>config.js</code> and paste your Supabase project URL and anon (publishable) key, then reload this page.</p>
    <p class="hint">The README walks through every step.</p></div>`;
}

function viewLogin() {
  if (state.sentTo) {
    return `<div class="login"><h1>Check your email</h1>
      <p>We sent a sign-in link to <strong>${esc(state.sentTo)}</strong>. Open it on this device.</p>
      <button class="btn link" data-action="login-reset">Use a different email</button></div>`;
  }
  return `<div class="login">
    <h1>Job CRM</h1>
    <p class="hint">Jobs picked for you from your resume: remote worldwide, or in Islamabad/Rawalpindi.</p>
    <form data-form="login">
      <label class="field">Email<input type="email" name="email" required autocomplete="email" placeholder="you@example.com"></label>
      <button class="btn primary" ${state.busy ? "disabled" : ""}>Send sign-in link</button>
    </form></div>`;
}

function viewHeader() {
  const tab = (id, label) => `<button class="tab" data-action="tab" data-tab="${id}" ${state.tab === id ? 'aria-current="page"' : ""}>${label}</button>`;
  return `<header class="top"><div class="top-inner">
    <div class="brand"><span class="brand-mark"></span>Job CRM</div>
    <nav class="tabs">${tab("jobs", "Jobs")}${tab("pipeline", "Pipeline")}${tab("profile", "Profile")}</nav>
    <span class="spacer"></span>
    <span class="who">${esc(state.session.user.email)}</span>
  </div></header>`;
}

function filteredJobs() {
  const f = state.filters;
  const q = f.q.trim().toLowerCase();
  const out = state.jobs.filter((j) => {
    if (f.type === "remote" && !j.is_remote) return false;
    if (f.type === "local" && j.is_remote) return false;
    if (f.status === "active" ? !ACTIVE.has(j.status) : f.status !== "all" && j.status !== f.status) return false;
    if (f.minScore && (j.score ?? -1) < f.minScore) return false;
    if (f.hideNo && j.eligibility === "no") return false;
    if (q && !`${j.title} ${j.company} ${j.location}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const t = (j) => new Date(j.posted_at ?? j.created_at).getTime();
  out.sort(f.sort === "newest" ? (a, b) => t(b) - t(a) : (a, b) => (b.score ?? -1) - (a.score ?? -1) || t(b) - t(a));
  return out;
}

function viewJobs() {
  const f = state.filters;
  const p = state.profile;
  const seg = (val, label) => `<button data-action="filter-type" data-val="${val}" aria-pressed="${f.type === val}">${label}</button>`;
  const opt = (val, label, cur) => `<option value="${val}" ${String(cur) === String(val) ? "selected" : ""}>${label}</option>`;
  const fetching = state.busy === "fetch";

  return `
  <div class="toolbar">
    <button class="btn primary" data-action="fetch" ${fetching ? "disabled" : ""}>${fetching ? "Fetching…" : "Fetch new jobs"}</button>
    <button class="btn" data-action="add-toggle">${state.adding ? "Cancel" : "Add a job"}</button>
    <span class="spacer"></span>
    <span class="hint">${p?.last_fetch_at ? `Last updated ${ago(p.last_fetch_at)}` : "Not fetched yet"}</span>
  </div>
  ${state.adding ? viewAddForm() : ""}
  <div class="filters">
    <span class="seg" role="group" aria-label="Job type">${seg("all", "All")}${seg("remote", "Remote")}${seg("local", "On-site")}</span>
    <select data-filter="status" aria-label="Status">
      ${opt("active", "Active", f.status)}${STATUSES.map(([v, l]) => opt(v, l, f.status)).join("")}${opt("all", "All statuses", f.status)}
    </select>
    <select data-filter="minScore" aria-label="Minimum match">
      ${opt(0, "Any match", f.minScore)}${opt(50, "Match 50+", f.minScore)}${opt(70, "Match 70+", f.minScore)}${opt(80, "Match 80+", f.minScore)}
    </select>
    <select data-filter="sort" aria-label="Sort">${opt("score", "Best match", f.sort)}${opt("newest", "Newest", f.sort)}</select>
    <label class="check"><input type="checkbox" data-filter="hideNo" ${f.hideNo ? "checked" : ""}> Hide jobs not open to Pakistan</label>
    <input type="search" data-filter="q" placeholder="Search title, company, place" value="${esc(f.q)}">
  </div>
  <div id="job-list">${viewJobList()}</div>`;
}

function viewJobList() {
  if (!state.jobs.length) {
    const ready = state.profile?.titles?.length;
    return `<div class="empty"><h2>${ready ? "No jobs yet" : "Start with your resume"}</h2>
      <p>${ready ? "Press <strong>Fetch new jobs</strong>. After that, new jobs arrive every morning." : "Upload it on the Profile tab, and Gemini will work out what to search for."}</p>
      ${ready ? "" : `<button class="btn primary" data-action="tab" data-tab="profile">Go to Profile</button>`}</div>`;
  }
  const jobs = filteredJobs();
  if (!jobs.length) return `<div class="empty"><h2>Nothing matches these filters</h2><button class="btn" data-action="clear-filters">Clear filters</button></div>`;
  const shown = jobs.slice(0, 200);
  return `<p class="count">Showing ${shown.length} of ${jobs.length} job${jobs.length === 1 ? "" : "s"}</p>
    <div class="jobs">${shown.map(viewJob).join("")}</div>`;
}

function scoreBox(j) {
  if (j.score == null) return `<div class="score" title="Not scored yet">–</div>`;
  const cls = j.score >= 80 ? "high" : j.score >= 50 ? "mid" : "";
  return `<div class="score ${cls}" title="Match score">${j.score}<small>match</small></div>`;
}

function viewJob(j) {
  const url = safeUrl(j.url);
  const open = state.expanded.has(j.id);
  const elig = j.eligibility === "no"
    ? `<span class="badge warn">Probably not open to Pakistan</span>`
    : j.eligibility === "maybe" && j.is_remote ? `<span class="badge maybe">Check location rules</span>` : "";
  return `<article class="job">
    ${scoreBox(j)}
    <div>
      <h3>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(j.title)}</a>` : esc(j.title)}</h3>
      <div class="meta">
        ${j.company ? `<span>${esc(j.company)}</span>` : ""}
        <span>${esc(j.location || "")}</span>
        <span class="badge ${j.is_remote ? "remote" : ""}">${j.is_remote ? "Remote" : "On-site"}</span>
        ${elig}
        ${j.salary ? `<span>${esc(j.salary)}</span>` : ""}
        <span>${esc(SOURCE_LABEL[j.source] ?? j.source)} · ${ago(j.posted_at ?? j.created_at)}</span>
      </div>
      ${j.score_reason ? `<p class="reason">${esc(j.score_reason)}</p>` : ""}
      <div class="actions">
        ${url ? `<button class="btn small primary" data-action="apply" data-id="${j.id}">Open & apply</button>` : ""}
        <select data-action="status" data-id="${j.id}" aria-label="Status">
          ${STATUSES.map(([v, l]) => `<option value="${v}" ${j.status === v ? "selected" : ""}>${l}</option>`).join("")}
        </select>
        ${j.status === "new" ? `<button class="btn small" data-action="set-status" data-status="saved" data-id="${j.id}">Save</button>
          <button class="btn small" data-action="set-status" data-status="archived" data-id="${j.id}">Not for me</button>` : ""}
        <button class="btn small link" data-action="expand" data-id="${j.id}" aria-expanded="${open}">${open ? "Hide details" : "Details & notes"}</button>
        ${j.applied_at ? `<span class="hint">Applied ${new Date(j.applied_at).toLocaleDateString()}</span>` : ""}
      </div>
      ${state.asked.has(j.id) && j.status !== "applied" ? `<div class="ask">Did you apply?
        <button class="btn small primary" data-action="set-status" data-status="applied" data-id="${j.id}">Yes, mark as applied</button>
        <button class="btn small" data-action="dismiss-ask" data-id="${j.id}">Not yet</button></div>` : ""}
      ${open ? `<div class="details">
        <div class="desc">${state.descs[j.id] === undefined ? "Loading…" : esc(state.descs[j.id] || "No description saved for this job.")}</div>
        <label class="field">Notes<textarea rows="3" data-action="notes" data-id="${j.id}" placeholder="Contacts, salary asked, interview dates…">${esc(j.notes)}</textarea></label>
        <div><button class="btn small" data-action="delete" data-id="${j.id}">Delete job</button></div>
      </div>` : ""}
    </div>
  </article>`;
}

function viewAddForm() {
  return `<form class="add-form" data-form="add">
    <label class="field">Job title<input type="text" name="title" required></label>
    <label class="field">Company<input type="text" name="company"></label>
    <label class="field">Location<input type="text" name="location" placeholder="Islamabad"></label>
    <label class="field">Link<input type="url" name="url" placeholder="https://…"></label>
    <div class="row-end">
      <label class="check"><input type="checkbox" name="remote"> Remote</label>
      <span class="spacer" style="flex:1"></span>
      <button class="btn primary">Add job</button>
    </div>
    <p class="hint" style="grid-column:1/-1;margin:0">For jobs you find yourself, e.g. on LinkedIn or Rozee. It gets a match score on the next fetch.</p>
  </form>`;
}

function viewPipeline() {
  const cols = PIPELINE.map((s) => {
    const items = state.jobs.filter((j) => j.status === s)
      .sort((a, b) => new Date(b.applied_at ?? b.created_at) - new Date(a.applied_at ?? a.created_at));
    return `<section class="col" data-drop="${s}"><h2><span>${STATUS_LABEL[s]}</span><span>${items.length}</span></h2>
      ${items.map((j) => `<div class="mini" draggable="true" data-drag="${j.id}">
        <strong>${esc(j.title)}</strong>
        <div class="meta"><span>${esc(j.company ?? "")}</span>${j.applied_at ? `<span>Applied ${new Date(j.applied_at).toLocaleDateString()}</span>` : ""}</div>
        <select data-action="status" data-id="${j.id}" aria-label="Move to">
          ${STATUSES.map(([v, l]) => `<option value="${v}" ${j.status === v ? "selected" : ""}>${l}</option>`).join("")}
        </select></div>`).join("") || `<p class="hint">Nothing here yet.</p>`}
    </section>`;
  }).join("");
  return `<p class="hint" style="margin-top:0">Drag cards between columns, or change the status on a card.</p><div class="board">${cols}</div>`;
}

function viewProfile() {
  const p = state.profile ?? {};
  const resume = state.resumeDraft || p.resume_text || "";
  const analyzing = state.busy === "analyze";
  const field = (name, label, hint) => `<label class="field">${label}
    <input type="text" name="${name}" value="${esc((p[name] ?? []).join(", "))}">
    ${hint ? `<span class="hint">${hint}</span>` : ""}</label>`;
  const last = p.last_fetch_summary;

  return `<div class="cards">
    <section class="card">
      <h2>1. Your resume</h2>
      <p class="hint">Upload a PDF or Word file, or paste the text. It's sent to Gemini to work out what to search for.</p>
      <input type="file" accept=".pdf,.docx,.txt,.md" data-action="resume-file" aria-label="Resume file">
      <textarea rows="8" data-action="resume-text" style="margin-top:10px" placeholder="…or paste your resume here">${esc(resume)}</textarea>
      <div class="row">
        <button class="btn primary" data-action="analyze" ${analyzing ? "disabled" : ""}>${analyzing ? "Analyzing…" : p.titles?.length ? "Analyze again" : "Analyze with Gemini"}</button>
        <span class="hint">${resume ? `${resume.length.toLocaleString()} characters` : ""}</span>
      </div>
    </section>

    ${p.titles?.length ? `<section class="card">
      <h2>2. What to search for</h2>
      <p class="hint">Filled in from your resume. Edit anything, separating items with commas, then save.</p>
      ${p.summary ? `<div class="summary">${esc(p.summary)}</div>` : ""}
      <form data-form="profile">
        <div class="grid2">
          ${field("titles", "Job titles")}
          ${field("skills", "Skills")}
          ${field("remote_queries", "Remote search phrases", "Used on Remotive. Keep them short.")}
          ${field("remote_tags", "Remote tags", "Single words, used on Remote OK and Jobicy.")}
          ${field("local_queries", "On-site search phrases", "Searched in each city below through Google Jobs.")}
          ${field("cities", "Cities")}
          <label class="field">Seniority
            <select name="seniority">${["intern", "junior", "mid", "senior", "lead"].map((s) => `<option ${p.seniority === s ? "selected" : ""}>${s}</option>`).join("")}</select>
          </label>
        </div>
        <div class="row"><button class="btn primary">Save</button></div>
      </form>
    </section>` : ""}

    ${last ? `<section class="card">
      <h2>Last fetch</h2>
      <p class="hint">${new Date(last.at).toLocaleString()} · ${last.inserted} new of ${last.found} found · ${last.scoring?.scored ?? 0} scored</p>
      <dl class="kv">${Object.entries(last.sources ?? {}).map(([k, v]) =>
        `<dt>${esc(SOURCE_LABEL[k] ?? k)}</dt><dd>${typeof v === "number" ? `${v} matching` : esc(v)}</dd>`).join("")}</dl>
      ${last.scoring?.pending ? `<p class="hint">${last.scoring.pending} jobs still waiting for a score; they get scored on the next fetch.</p>` : ""}
    </section>` : ""}

    <section class="card">
      <h2>Account</h2>
      <p class="hint">Signed in as ${esc(state.session.user.email)}</p>
      <button class="btn" data-action="logout">Sign out</button>
    </section>
  </div>`;
}

// ---------- events ----------
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-action]");
  if (!el || el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.type === "file") return;
  const id = Number(el.dataset.id);
  switch (el.dataset.action) {
    case "tab":
      state.tab = el.dataset.tab;
      render();
      window.scrollTo(0, 0);
      break;
    case "fetch":
      fetchNow();
      break;
    case "add-toggle":
      state.adding = !state.adding;
      render();
      break;
    case "filter-type":
      setFilter("type", el.dataset.val);
      break;
    case "clear-filters":
      state.filters = { ...DEFAULT_FILTERS };
      store("jobcrm.filters", state.filters);
      render();
      break;
    case "apply": {
      const job = state.jobs.find((j) => j.id === id);
      if (job?.url) window.open(job.url, "_blank", "noopener");
      state.asked.add(id);
      render();
      break;
    }
    case "dismiss-ask":
      state.asked.delete(id);
      render();
      break;
    case "set-status":
      state.asked.delete(id);
      updateJob(id, { status: el.dataset.status });
      break;
    case "expand":
      if (state.expanded.has(id)) state.expanded.delete(id);
      else {
        state.expanded.add(id);
        if (state.descs[id] === undefined) {
          sb.from("jobs").select("description").eq("id", id).single().then(({ data }) => {
            state.descs[id] = data?.description ?? "";
            render();
          });
        }
      }
      render();
      break;
    case "delete":
      if (!window.confirm("Delete this job from your list?")) return;
      state.jobs = state.jobs.filter((j) => j.id !== id);
      render();
      {
        const { error } = await sb.from("jobs").delete().eq("id", id);
        if (error) toast(error.message, true);
      }
      break;
    case "analyze":
      analyze();
      break;
    case "logout":
      await sb.auth.signOut();
      break;
    case "login-reset":
      state.sentTo = "";
      render();
      break;
  }
});

document.addEventListener("change", async (e) => {
  const el = e.target;
  if (el.dataset.filter) {
    const v = el.type === "checkbox" ? el.checked : el.dataset.filter === "minScore" ? Number(el.value) : el.value;
    return setFilter(el.dataset.filter, v);
  }
  if (el.dataset.action === "status") return updateJob(Number(el.dataset.id), { status: el.value });
  if (el.dataset.action === "notes") return updateJob(Number(el.dataset.id), { notes: el.value });
  if (el.dataset.action === "resume-file" && el.files?.[0]) {
    try {
      toast("Reading your resume…");
      state.resumeDraft = (await readResumeFile(el.files[0])).trim();
      if (state.resumeDraft.length < 200) toast("Very little text came out of that file. If it's a scanned PDF, paste the text instead.", true);
      else toast("Resume read. Now press Analyze with Gemini.");
      render();
    } catch (err) {
      toast(err.message, true);
    }
  }
});

document.addEventListener("input", (e) => {
  const el = e.target;
  if (el.dataset.filter === "q") setFilter("q", el.value, true);
  if (el.dataset.action === "resume-text") state.resumeDraft = el.value;
});

document.addEventListener("submit", async (e) => {
  const form = e.target;
  e.preventDefault();
  const fd = new FormData(form);
  if (form.dataset.form === "login") {
    const email = String(fd.get("email")).trim();
    state.busy = "login";
    render();
    const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
    state.busy = "";
    if (error) {
      render();
      return toast(error.message, true);
    }
    state.sentTo = email;
    render();
  }
  if (form.dataset.form === "add") {
    const url = String(fd.get("url") || "").trim();
    const row = {
      user_id: state.session.user.id,
      source: "manual",
      external_id: crypto.randomUUID(),
      title: String(fd.get("title")).trim(),
      company: String(fd.get("company") || "").trim() || null,
      location: String(fd.get("location") || "").trim() || null,
      url: url || null,
      is_remote: fd.get("remote") === "on",
      eligibility: "yes",
      status: "saved",
    };
    const { data, error } = await sb.from("jobs").insert(row).select(JOB_COLUMNS).single();
    if (error) return toast(error.message, true);
    state.jobs.unshift(data);
    state.adding = false;
    render();
    toast("Job added to Saved.");
  }
  if (form.dataset.form === "profile") {
    const patch = {
      user_id: state.session.user.id,
      titles: list(fd.get("titles")),
      skills: list(fd.get("skills")),
      remote_queries: list(fd.get("remote_queries")),
      remote_tags: list(fd.get("remote_tags")).map((t) => t.toLowerCase().replace(/\s+/g, "-")),
      local_queries: list(fd.get("local_queries")),
      cities: list(fd.get("cities")),
      seniority: String(fd.get("seniority")),
    };
    const { data, error } = await sb.from("profiles").upsert(patch).select().single();
    if (error) return toast(error.message, true);
    state.profile = data;
    render();
    toast("Saved. The next fetch will use these.");
  }
});

// Pipeline drag and drop
document.addEventListener("dragstart", (e) => {
  const card = e.target.closest?.("[data-drag]");
  if (card) e.dataTransfer.setData("text/plain", card.dataset.drag);
});
document.addEventListener("dragover", (e) => {
  const col = e.target.closest?.("[data-drop]");
  if (!col) return;
  e.preventDefault();
  document.querySelectorAll(".col.drop").forEach((c) => c !== col && c.classList.remove("drop"));
  col.classList.add("drop");
});
document.addEventListener("dragleave", (e) => {
  const col = e.target.closest?.("[data-drop]");
  if (col && !col.contains(e.relatedTarget)) col.classList.remove("drop");
});
document.addEventListener("drop", (e) => {
  const col = e.target.closest?.("[data-drop]");
  if (!col) return;
  e.preventDefault();
  col.classList.remove("drop");
  const id = Number(e.dataTransfer.getData("text/plain"));
  const job = state.jobs.find((j) => j.id === id);
  if (job && job.status !== col.dataset.drop) updateJob(id, { status: col.dataset.drop });
});

function setFilter(key, val, listOnly = false) {
  state.filters[key] = val;
  store("jobcrm.filters", state.filters);
  if (listOnly) $("#job-list").innerHTML = viewJobList();
  else render();
}

async function analyze() {
  const text = (state.resumeDraft || state.profile?.resume_text || "").trim();
  if (text.length < 200) return toast("Upload or paste your full resume first.", true);
  state.busy = "analyze";
  render();
  const { data, error } = await sb.functions.invoke("analyze-resume", { body: { resume_text: text } });
  state.busy = "";
  if (error) {
    render();
    return toast(await fnError(error), true);
  }
  state.profile = data.profile;
  state.resumeDraft = "";
  render();
  toast("Done. Check the search terms below, then fetch jobs on the Jobs tab.");
}

// ---------- start ----------
if (!configured) render();
else {
  const { data } = await sb.auth.getSession();
  state.session = data.session;
  if (state.session) loadAll();
  else render();
  sb.auth.onAuthStateChange((event, session) => {
    const was = state.session?.user?.id;
    state.session = session;
    if (!session) {
      state.jobs = [];
      state.profile = null;
      state.sentTo = "";
      render();
    } else if (session.user.id !== was) {
      setTimeout(loadAll, 0); // don't call Supabase inside the auth callback
    }
  });
}
