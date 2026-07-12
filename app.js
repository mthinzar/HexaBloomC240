// app.js - HexaBloom (single-file Express app, in-memory data, session-based auth)
require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const session = require('express-session');
const multer = require('multer');
const mammoth = require('mammoth');
const JSZip = require('jszip');
const { PDFParse } = require('pdf-parse');

const app = express();
const PORT = process.env.PORT || 3000;

// ---------- Uploaded files (kept outside /public so they can only be reached via the authenticated download route) ----------
const UPLOAD_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}${path.extname(file.originalname)}`)
  }),
  limits: { fileSize: 25 * 1024 * 1024 }
});

// ---------- Express settings ----------
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(session({
  secret: 'hexabloom-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 8 }
}));

app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  next();
});

// ---------- Password hashing (Node's built-in crypto, no extra dependency) ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const hashBuffer = Buffer.from(hash, 'hex');
  const suppliedBuffer = crypto.scryptSync(password, salt, 64);
  return hashBuffer.length === suppliedBuffer.length && crypto.timingSafeEqual(hashBuffer, suppliedBuffer);
}

const STRONG_PASSWORD_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
const PASSWORD_HINT = 'Password must be at least 8 characters and include an uppercase letter, a lowercase letter, a number, and a special character.';

function ensureAuthenticated(req, res, next) {
  if (!req.session.userId) {
    req.session.returnTo = req.originalUrl;
    return res.redirect('/login');
  }
  next();
}

// ---------- Small helpers ----------
function nextId(list) {
  return list.reduce((max, item) => Math.max(max, item.id), 0) + 1;
}
function dateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function buildMonthGrid(year, month, eventsByDay, todayKey) {
  const firstWeekday = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = [];

  const makeCell = (d, inMonth) => {
    const key = dateKey(d);
    return { day: d.getDate(), key, inMonth, isToday: key === todayKey, items: eventsByDay.get(key) || [] };
  };

  for (let i = firstWeekday; i > 0; i--) cells.push(makeCell(new Date(year, month, 1 - i), false));
  for (let day = 1; day <= daysInMonth; day++) cells.push(makeCell(new Date(year, month, day), true));
  let next = 1;
  while (cells.length % 7 !== 0) cells.push(makeCell(new Date(year, month + 1, next++), false));

  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}
function startOfWeek(d) {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  copy.setDate(copy.getDate() - copy.getDay());
  return copy;
}
function addDays(d, n) {
  const copy = new Date(d);
  copy.setDate(copy.getDate() + n);
  return copy;
}
function goalDueBadge(goal) {
  if (!goal || !goal.due_date) return null;
  const due = new Date(goal.due_date);
  const today = new Date();
  const days = Math.ceil((new Date(due.getFullYear(), due.getMonth(), due.getDate()) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
  if (days < 0) return 'Overdue';
  if (days === 0) return 'Due today';
  if (days === 1) return 'Due tomorrow';
  return `Due in ${days} days`;
}
function homeworkStatus(h) {
  if (h.status === 'completed') return 'completed';
  if (h.due_date && new Date(h.due_date) < new Date()) return 'overdue';
  if (!h.progress) return 'not_started';
  return 'pending';
}

// ---------- n8n webhook helper ----------
async function sendToN8n(payload) {
  const webhookUrl = process.env.N8N_WEBHOOK_URL;
  const securityToken = process.env.N8N_SECURITY_TOKEN;

  if (!webhookUrl) {
    throw new Error('N8N_WEBHOOK_URL is missing.');
  }

  if (!securityToken) {
    throw new Error('N8N_SECURITY_TOKEN is missing.');
  }

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-acebot-token': securityToken
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    throw new Error(`n8n returned ${response.status}`);
  }

  return await response.json();
}
const HW_ICONS = ['bi-journal-text', 'bi-question-circle', 'bi-flask', 'bi-gear', 'bi-file-earmark-text'];
function homeworkIcon(h) {
  return HW_ICONS[h.id % HW_ICONS.length];
}

// ---------- In-memory data stores (reset on restart) ----------
let users = [];
let nextUserId = 1;

let homeworkList = [];   // { id, user_id, title, subject, description, due_date, status, progress }
let eventsList = [];     // { id, user_id, title, description, start_time, end_time, category }
let notesList = [];      // { id, user_id, title, body, subject, pinned, updated_at }
let filesList = [];      // { id, user_id, original_name, subject, uploaded_at }
let goalsList = [];      // { id, user_id, title, due_date, progress, status }
let chatHistory = [];    // { id, user_id, question, answer, created_at }

function currentUser(req) {
  return users.find(u => u.id === req.session.userId);
}

function buildNotifications(userId) {
  const now = new Date();
  const todayKey = dateKey(now);
  const notifications = [];
  const user = users.find(u => u.id === userId);
  const prefs = (user && user.notifyPrefs) || { homework: true, overdue: true, events: true };

  homeworkList
    .filter(h => h.user_id === userId && h.status !== 'completed' && h.due_date)
    .forEach(h => {
      const due = new Date(h.due_date);
      const days = Math.ceil((new Date(due.getFullYear(), due.getMonth(), due.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      if (days < 0 && prefs.overdue) notifications.push({ icon: 'bi-exclamation-circle', type: 'overdue', text: `"${h.title}" is overdue`, at: due });
      else if (days === 0 && prefs.homework) notifications.push({ icon: 'bi-alarm', type: 'due', text: `"${h.title}" is due today`, at: due });
      else if (days === 1 && prefs.homework) notifications.push({ icon: 'bi-alarm', type: 'due', text: `"${h.title}" is due tomorrow`, at: due });
    });

  if (prefs.events) {
    eventsList
      .filter(e => e.user_id === userId && e.start_time && dateKey(new Date(e.start_time)) === todayKey)
      .forEach(e => notifications.push({ icon: 'bi-calendar-event', type: 'event', text: `"${e.title}" is today`, at: new Date(e.start_time) }));
  }

  return notifications.sort((a, b) => a.at - b.at).slice(0, 8);
}

app.use((req, res, next) => {
  res.locals.notifications = req.session.userId ? buildNotifications(req.session.userId) : [];
  const account = req.session.userId ? currentUser(req) : null;
  res.locals.theme = (account && account.theme) || 'dark';
  if (req.session.userId) {
    const myFiles = filesList.filter(f => f.user_id === req.session.userId);
    const totalBytes = myFiles.reduce((sum, f) => sum + (f.size || 0), 0);
    res.locals.storage = { fileCount: myFiles.length, totalMb: (totalBytes / (1024 * 1024)).toFixed(1) };
  } else {
    res.locals.storage = null;
  }
  next();
});

// ================= Public / Auth =================
app.get('/', (req, res) => {
  if (req.session.userId) return res.redirect('/dashboard');
  res.render('landing', { title: 'HexaBloom' });
});

app.get('/login', (req, res) => {
  if (req.session.userId) return res.redirect('/dashboard');
  res.render('login', { title: 'Login', error: null });
});

app.post('/login', (req, res) => {
  const { email, password } = req.body;
  const user = users.find(u => u.email === email);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.render('login', { title: 'Login', error: 'Incorrect email or password.' });
  }
  req.session.userId = user.id;
  req.session.user = { id: user.id, name: user.name, email: user.email };
  const redirectTo = req.session.returnTo || '/dashboard';
  delete req.session.returnTo;
  res.redirect(redirectTo);
});

app.get('/signup', (req, res) => {
  if (req.session.userId) return res.redirect('/dashboard');
  res.render('signup', { title: 'Create Account', error: null });
});

app.post('/signup', (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) {
    return res.render('signup', { title: 'Create Account', error: 'All fields are required.' });
  }
  if (users.some(u => u.email === email)) {
    return res.render('signup', { title: 'Create Account', error: 'An account with this email already exists.' });
  }
  if (!STRONG_PASSWORD_RE.test(password)) {
    return res.render('signup', { title: 'Create Account', error: PASSWORD_HINT });
  }
  const user = {
    id: nextUserId++, name, email, passwordHash: hashPassword(password),
    theme: 'dark',
    notifyPrefs: { homework: true, overdue: true, events: true },
    studyGoalHours: 2,
    preferredTime: 'evening',
    privacy: { showStreak: true }
  };
  users.push(user);
  req.session.userId = user.id;
  req.session.user = { id: user.id, name: user.name, email: user.email };
  res.redirect('/dashboard');
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

// ================= Dashboard =================
app.get('/dashboard', ensureAuthenticated, (req, res) => {
  const userId = req.session.userId;
  const myHomework = homeworkList.filter(h => h.user_id === userId);
  const myFiles = filesList.filter(f => f.user_id === userId);
  const myEvents = eventsList.filter(e => e.user_id === userId);
  const myGoals = goalsList.filter(g => g.user_id === userId);

  const tasksCompleted = myHomework.filter(h => h.status === 'completed').length;
  const tasksTotal = myHomework.length;
  const tasksPercent = tasksTotal ? Math.round((tasksCompleted / tasksTotal) * 100) : 0;

  const now = new Date();
  const todayKey = dateKey(now);

  const todaysEvents = myEvents.filter(e => e.start_time && dateKey(new Date(e.start_time)) === todayKey);
  const activeGoal = myGoals
    .filter(g => g.status === 'active')
    .sort((a, b) => (a.due_date ? new Date(a.due_date) : Infinity) - (b.due_date ? new Date(b.due_date) : Infinity))[0];

  const hour = now.getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  res.render('dashboard', {
    title: 'Dashboard',
    greeting,
    homework: myHomework,
    files: myFiles,
    todaysEvents,
    goal: activeGoal,
    goalDueBadge: goalDueBadge(activeGoal),
    stats: { tasksCompleted, tasksTotal, tasksPercent }
  });
});

app.post('/dashboard/goal/add', ensureAuthenticated, (req, res) => {
  const { title, due_date } = req.body;
  if (title) goalsList.push({ id: nextId(goalsList), user_id: req.session.userId, title, due_date: due_date || null, progress: 0, status: 'active' });
  res.redirect('/dashboard');
});

app.post('/dashboard/goal/:id/bump', ensureAuthenticated, (req, res) => {
  const goal = goalsList.find(g => g.id === parseInt(req.params.id, 10) && g.user_id === req.session.userId);
  if (goal) {
    goal.progress = Math.min(100, (goal.progress || 0) + 10);
    if (goal.progress >= 100) goal.status = 'completed';
  }
  res.redirect('/dashboard');
});

app.post('/dashboard/goal/:id/complete', ensureAuthenticated, (req, res) => {
  const goal = goalsList.find(g => g.id === parseInt(req.params.id, 10) && g.user_id === req.session.userId);
  if (goal) { goal.progress = 100; goal.status = 'completed'; }
  res.redirect('/dashboard');
});

// ================= Calendar =================
app.get('/calendar', ensureAuthenticated, (req, res) => {
  const userId = req.session.userId;
  const myEvents = eventsList.filter(e => e.user_id === userId);
  const homeworkAsEvents = homeworkList
    .filter(h => h.user_id === userId && h.due_date)
    .map(h => ({
      id: `hw-${h.id}`,
      title: h.title,
      description: h.subject || '',
      start_time: h.due_date,
      end_time: null,
      category: 'homework',
      isHomework: true,
      completed: h.status === 'completed',
      color: h.status === 'completed' ? 'var(--success)' : 'var(--warning)',
      icon: h.status === 'completed' ? 'bi-check-circle-fill' : 'bi-journal-text'
    }));
  const mine = [...myEvents, ...homeworkAsEvents];

  const now = new Date();
  const view = ['week', 'day'].includes(req.query.view) ? req.query.view : 'month';
  const year = parseInt(req.query.y, 10) || now.getFullYear();
  const month = (parseInt(req.query.m, 10) || now.getMonth() + 1) - 1;
  const todayKey = dateKey(now);

  const eventsByDay = new Map();
  mine.forEach(e => {
    if (!e.start_time) return;
    const key = dateKey(new Date(e.start_time));
    if (!eventsByDay.has(key)) eventsByDay.set(key, []);
    eventsByDay.get(key).push(e);
  });
  eventsByDay.forEach(list => list.sort((a, b) => new Date(a.start_time) - new Date(b.start_time)));

  const weeks = buildMonthGrid(year, month, eventsByDay, todayKey);
  const monthLabel = new Date(year, month, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });
  const prev = month === 0 ? { y: year - 1, m: 12 } : { y: year, m: month };
  const next = month === 11 ? { y: year + 1, m: 1 } : { y: year, m: month + 2 };

  const parsedAnchor = req.query.date ? new Date(`${req.query.date}T00:00:00`) : null;
  const anchor = parsedAnchor && !isNaN(parsedAnchor) ? parsedAnchor : new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const anchorKey = dateKey(anchor);

  let weekDays = null, weekLabel = null, weekPrevKey = null, weekNextKey = null;
  if (view === 'week') {
    const start = startOfWeek(anchor);
    weekDays = [];
    for (let i = 0; i < 7; i++) {
      const d = addDays(start, i);
      const key = dateKey(d);
      weekDays.push({
        key, isToday: key === todayKey,
        label: d.toLocaleDateString('en-US', { weekday: 'short' }),
        dayNum: d.getDate(),
        items: eventsByDay.get(key) || []
      });
    }
    const end = addDays(start, 6);
    weekLabel = `${start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} - ${end.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
    weekPrevKey = dateKey(addDays(start, -7));
    weekNextKey = dateKey(addDays(start, 7));
  }

  let day = null;
  if (view === 'day') {
    day = {
      key: anchorKey,
      isToday: anchorKey === todayKey,
      label: anchor.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
      items: eventsByDay.get(anchorKey) || [],
      prevKey: dateKey(addDays(anchor, -1)),
      nextKey: dateKey(addDays(anchor, 1))
    };
  }

  const allUpcoming = mine
    .filter(e => e.start_time && new Date(e.start_time) >= new Date(new Date().toDateString()))
    .sort((a, b) => new Date(a.start_time) - new Date(b.start_time));

  const returnQuery = view === 'month'
    ? `view=month&y=${year}&m=${month + 1}`
    : `view=${view}&date=${anchorKey}`;

  const eventIdParam = parseInt(req.query.event, 10);
  const selectedEvent = eventIdParam ? myEvents.find(e => e.id === eventIdParam) : null;

  res.render('calendar', {
    title: 'Calendar',
    calendar: { weeks, monthLabel, prev, next, year, month: month + 1, view, anchorKey, weekDays, weekLabel, weekPrevKey, weekNextKey, day, returnQuery },
    upcoming: allUpcoming.slice(0, 6),
    allUpcoming,
    selectedEvent
  });
});

app.post('/calendar/add', ensureAuthenticated, (req, res) => {
  const { title, description, start, end, category, returnQuery } = req.body;
  eventsList.push({ id: nextId(eventsList), user_id: req.session.userId, title, description, start_time: start || null, end_time: end || null, category });
  res.redirect(returnQuery ? `/calendar?${returnQuery}` : '/calendar');
});

app.post('/calendar/:id/edit', ensureAuthenticated, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const event = eventsList.find(e => e.id === id && e.user_id === req.session.userId);
  const { title, description, start, end, returnQuery } = req.body;
  if (event) {
    event.title = title;
    event.description = description;
    event.start_time = start || null;
    event.end_time = end || null;
  }
  res.redirect(`/calendar?${returnQuery || ''}${event ? `&event=${event.id}` : ''}`);
});

app.post('/calendar/:id/delete', ensureAuthenticated, (req, res) => {
  const id = parseInt(req.params.id, 10);
  eventsList = eventsList.filter(e => !(e.id === id && e.user_id === req.session.userId));
  const returnQuery = req.body.returnQuery;
  res.redirect(returnQuery ? `/calendar?${returnQuery}` : '/calendar');
});

// ================= Homework =================
app.get('/homework', ensureAuthenticated, (req, res) => {
  const all = homeworkList
    .filter(h => h.user_id === req.session.userId)
    .sort((a, b) => new Date(a.due_date) - new Date(b.due_date));

  const withStatus = all.map(h => ({ ...h, displayStatus: homeworkStatus(h), icon: homeworkIcon(h) }));

  const filter = req.query.filter || 'all';
  const filtered = withStatus.filter(h => {
    if (filter === 'pending') return h.displayStatus === 'pending' || h.displayStatus === 'not_started';
    if (filter === 'completed') return h.displayStatus === 'completed';
    if (filter === 'overdue') return h.displayStatus === 'overdue';
    return true;
  });

  const counts = {
    total: withStatus.length,
    pending: withStatus.filter(h => h.displayStatus === 'pending').length,
    completed: withStatus.filter(h => h.displayStatus === 'completed').length,
    overdue: withStatus.filter(h => h.displayStatus === 'overdue').length,
    notStarted: withStatus.filter(h => h.displayStatus === 'not_started').length
  };

  const upcoming = withStatus.filter(h => h.displayStatus !== 'completed').slice(0, 4);

  const segments = [
    { color: 'var(--primary)', value: counts.pending },
    { color: 'var(--success)', value: counts.completed },
    { color: 'var(--warning)', value: counts.overdue },
    { color: 'var(--muted)', value: counts.notStarted }
  ];
  let cursor = 0;
  const stops = [];
  segments.forEach(seg => {
    if (!seg.value) return;
    const pct = (seg.value / (counts.total || 1)) * 100;
    stops.push(`${seg.color} ${cursor}% ${cursor + pct}%`);
    cursor += pct;
  });
  const donutGradient = stops.length ? `conic-gradient(${stops.join(', ')})` : 'conic-gradient(rgba(var(--fg-rgb),0.08) 0 100%)';

  res.render('homework', { title: 'Homework', homework: filtered, filter, counts, upcoming, donutGradient, error: req.query.error || null });
});

app.post('/homework/add', ensureAuthenticated, async (req, res) => {

  try {

    const {
      title,
      subject,
      description,
      due_date,
      progress
    } = req.body;

    if (!title) {
      return res.redirect("/homework?error=Title is required");
    }

    const user = currentUser(req);
    // Best-effort notification only — n8n being unreachable must never block adding homework.
    // due_date arrives as a single "YYYY-MM-DDTHH:mm" value from the datetime-local input;
    // the n8n workflow expects separate due_date / due_time fields.
    const [dueDateOnly, dueTimeOnly] = (due_date || '').split('T');
    sendToN8n({
      action: "add_homework",
      student_id: req.session.userId,
      student_name: user.name,
      student_email: user.email,
      title,
      subject,
      description,
      due_date: dueDateOnly || '',
      due_time: dueTimeOnly || ''
    }).catch(err => console.error('n8n notify failed:', err.message));

    homeworkList.push({
      id: nextId(homeworkList),
      user_id: req.session.userId,
      title,
      subject,
      description,
      due_date,
      status: "pending",
      progress: parseInt(progress) || 0

    });
    res.redirect("/homework");

  }
  catch(err){
    console.error(err);
    res.redirect("/homework?error=" + encodeURIComponent(err.message));
  }

});

app.post('/homework/:id/complete', ensureAuthenticated, (req, res) => {
  const h = homeworkList.find(item => item.id === parseInt(req.params.id, 10) && item.user_id === req.session.userId);
  if (h) { h.status = 'completed'; h.progress = 100; }
  res.redirect('/homework');
});

app.post('/homework/:id/delete', ensureAuthenticated, (req, res) => {
  const id = parseInt(req.params.id, 10);
  homeworkList = homeworkList.filter(h => !(h.id === id && h.user_id === req.session.userId));
  res.redirect('/homework');
});

// ================= AceBot (canned, keyword-based) =================
function askAceBot(question) {
  const q = (question || '').toLowerCase();
  if (q.includes('deadline') || q.includes('homework') || q.includes('assignment')) {
    return 'A good way to manage deadlines is to list each task, set a reminder, and break it into smaller steps.';
  }
  if (q.includes('calendar') || q.includes('schedule') || q.includes('class')) {
    return 'Try grouping your classes and study blocks into a weekly timetable so you can stay consistent.';
  }
  if (q.includes('note') || q.includes('lecture') || q.includes('summar')) {
    return 'You can summarise each lecture into key points, definitions, and examples to make revision easier.';
  }
  if (q.includes('quiz')) {
    return "Here's a quick idea: turn each heading in your notes into a question, then try answering it from memory.";
  }
  if (q.includes('study') || q.includes('revise') || q.includes('tip')) {
    return 'For revision, focus on the main concepts first, then test yourself with short questions.';
  }
  return 'I can help explain your lecturer notes in simple terms. Please ask about a topic or concept.';
}

const ACEBOT_PLAINTEXT_EXTENSIONS = ['txt', 'md', 'markdown', 'csv', 'json', 'log'];
const ACEBOT_READABLE_EXTENSIONS = [...ACEBOT_PLAINTEXT_EXTENSIONS, 'pdf', 'docx', 'pptx'];
const ACEBOT_STOPWORDS = new Set(['what', 'is', 'are', 'the', 'a', 'an', 'of', 'in', 'on', 'to', 'for', 'and', 'or', 'how', 'does', 'do', 'can', 'you', 'please', 'me', 'my', 'about', 'this', 'that', 'with']);

function extractKeywords(question) {
  return ((question || '').toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => w.length > 2 && !ACEBOT_STOPWORDS.has(w));
}

// ---------- File content extraction (so AceBot can actually read uploaded study material) ----------
async function extractPdfText(filePath) {
  const parser = new PDFParse({ data: fs.readFileSync(filePath) });
  try {
    const result = await parser.getText();
    return result.text;
  } finally {
    await parser.destroy();
  }
}

async function extractDocxText(filePath) {
  const result = await mammoth.extractRawText({ path: filePath });
  return result.value;
}

async function extractPptxText(filePath) {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const slideFiles = Object.keys(zip.files)
    .filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => parseInt(a.match(/slide(\d+)\.xml/)[1], 10) - parseInt(b.match(/slide(\d+)\.xml/)[1], 10));

  const slideTexts = [];
  for (const name of slideFiles) {
    const xml = await zip.files[name].async('string');
    const runs = [...xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(m => m[1]);
    if (runs.length) slideTexts.push(`Slide ${slideTexts.length + 1}: ${runs.join(' ')}`);
  }
  return slideTexts.join('\n');
}

async function extractFileText(filePath, ext) {
  if (ACEBOT_PLAINTEXT_EXTENSIONS.includes(ext)) return fs.readFileSync(filePath, 'utf8');
  if (ext === 'pdf') return extractPdfText(filePath);
  if (ext === 'docx') return extractDocxText(filePath);
  if (ext === 'pptx') return extractPptxText(filePath);
  return null;
}

// Splits extracted text into short, independently-searchable chunks (PDF/PPTX text often
// arrives as one long block per page/slide, so we also split on sentence boundaries).
function splitIntoChunks(text) {
  return text
    .split(/\r?\n/)
    .flatMap(line => line.split(/(?<=[.?!])\s+(?=[A-Z0-9])/))
    .map(s => s.trim())
    .filter(Boolean);
}

function askAceBotAboutSources(question, sources) {
  const keywords = extractKeywords(question);
  const grouped = [];
  sources.forEach(src => {
    const chunks = splitIntoChunks(src.text || '');
    const scored = chunks
      .map(chunk => {
        const lower = chunk.toLowerCase();
        const score = keywords.reduce((acc, k) => acc + (lower.includes(k) ? 1 : 0), 0);
        return { chunk, score };
      })
      .filter(c => c.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(c => (c.chunk.length > 280 ? `${c.chunk.slice(0, 277)}…` : c.chunk));
    if (scored.length) grouped.push({ name: src.name, matches: scored });
  });
  if (!grouped.length) {
    const names = sources.map(s => `"${s.name}"`).join(', ');
    return `I looked through ${names} but couldn't find anything matching "${question}" directly. ${askAceBot(question)}`;
  }
  return grouped.map(g => `From "${g.name}":\n${g.matches.map(m => `• ${m}`).join('\n')}`).join('\n\n');
}

app.get('/acebot', ensureAuthenticated, (req, res) => {
  const userId = req.session.userId;
  const history = chatHistory.filter(c => c.user_id === userId).sort((a, b) => b.created_at - a.created_at);
  const entryId = parseInt(req.query.entry, 10);
  const selectedEntry = entryId ? history.find(c => c.id === entryId) : null;

  const files = filesList.filter(f => f.user_id === userId).sort((a, b) => new Date(b.uploaded_at) - new Date(a.uploaded_at));
  const filesWithMeta = files.map(f => {
    const ext = (f.original_name.split('.').pop() || '').toLowerCase();
    return { ...f, readable: ACEBOT_READABLE_EXTENSIONS.includes(ext) };
  });
  const notes = notesList.filter(n => n.user_id === userId).sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));

  const modules = [...new Set([...files, ...notes].map(item => item.subject).filter(Boolean))].sort();
  const selectedModule = req.query.module || '';
  const selectedLessonId = parseInt(req.query.lesson, 10) || null;
  const lessonsForModule = selectedModule ? notes.filter(n => n.subject === selectedModule) : notes;

  res.render('acebot', {
    title: 'AceBot',
    latest: selectedEntry || history[0] || null,
    history: history.slice(0, 8),
    files: filesWithMeta,
    modules,
    selectedModule,
    selectedLessonId,
    lessonsForModule
  });
});

app.post('/acebot', ensureAuthenticated, async (req, res) => {
  const userId = req.session.userId;
  const question = req.body.question || '';
  const selectedModule = req.body.module || '';
  const lessonId = parseInt(req.body.lessonId, 10);

  const activeFiles = filesList.filter(f => f.user_id === userId && f.usedForStudy)
    .filter(f => !selectedModule || (f.subject || 'General') === selectedModule);

  const sources = [];
  for (const file of activeFiles) {
    const ext = (file.original_name.split('.').pop() || '').toLowerCase();
    if (!ACEBOT_READABLE_EXTENSIONS.includes(ext)) continue;
    try {
      const text = await extractFileText(path.join(UPLOAD_DIR, file.stored_name), ext);
      if (text && text.trim()) sources.push({ name: file.original_name, text });
    } catch (err) {
      console.error(`AceBot could not read "${file.original_name}":`, err.message);
    }
  }

  if (lessonId) {
    const lessonNote = notesList.find(n => n.id === lessonId && n.user_id === userId);
    if (lessonNote) sources.push({ name: lessonNote.title || 'Note', text: lessonNote.body || '' });
  }

  const answer = sources.length ? askAceBotAboutSources(question, sources) : askAceBot(question);

  chatHistory.push({
    id: nextId(chatHistory), user_id: userId, question, answer,
    source_names: sources.map(s => s.name), created_at: new Date()
  });

  const params = new URLSearchParams();
  if (selectedModule) params.set('module', selectedModule);
  if (lessonId) params.set('lesson', lessonId);
  res.redirect(`/acebot${params.toString() ? '?' + params.toString() : ''}`);
});

// ================= Notes =================
app.get('/notes', ensureAuthenticated, (req, res) => {
  const userId = req.session.userId;
  const mine = notesList
    .filter(n => n.user_id === userId)
    .sort((a, b) => (b.pinned - a.pinned) || (new Date(b.updated_at) - new Date(a.updated_at)));

  const q = (req.query.q || '').toLowerCase();
  const filtered = q ? mine.filter(n => (n.title || '').toLowerCase().includes(q)) : mine;

  const categoryCounts = {};
  mine.forEach(n => {
    const cat = n.subject || 'Others';
    categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
  });
  const categoryFilter = req.query.category;
  const finalList = categoryFilter ? filtered.filter(n => (n.subject || 'Others') === categoryFilter) : filtered;

  const pinned = mine.filter(n => n.pinned).slice(0, 3);
  const selectedId = parseInt(req.query.id, 10);
  const active = finalList.find(n => n.id === selectedId) || finalList[0] || null;

  res.render('notes', {
    title: 'Notes',
    notes: finalList,
    active,
    categoryCounts,
    totalCount: mine.length,
    pinned,
    search: req.query.q || '',
    categoryFilter: categoryFilter || null
  });
});

app.post('/notes/add', ensureAuthenticated, (req, res) => {
  const { title, body, subject, pinned } = req.body;
  notesList.push({ id: nextId(notesList), user_id: req.session.userId, title, body, subject, pinned: pinned === 'on', updated_at: new Date() });
  res.redirect('/notes');
});

app.post('/notes/:id/pin', ensureAuthenticated, (req, res) => {
  const n = notesList.find(item => item.id === parseInt(req.params.id, 10) && item.user_id === req.session.userId);
  if (n) n.pinned = !n.pinned;
  res.redirect('/notes');
});

app.post('/notes/:id/delete', ensureAuthenticated, (req, res) => {
  const id = parseInt(req.params.id, 10);
  notesList = notesList.filter(n => !(n.id === id && n.user_id === req.session.userId));
  res.redirect('/notes');
});

// ================= Files (mock records, no real upload) =================
app.get('/files', ensureAuthenticated, (req, res) => {
  const userId = req.session.userId;
  const mine = filesList.filter(f => f.user_id === userId);

  const q = (req.query.q || '').toLowerCase();
  const filtered = q ? mine.filter(f => f.original_name.toLowerCase().includes(q)) : mine;

  const folderCounts = {};
  mine.forEach(f => {
    const folder = f.subject || 'General';
    folderCounts[folder] = (folderCounts[folder] || 0) + 1;
  });
  const folderFilter = req.query.folder;
  const finalList = folderFilter ? filtered.filter(f => (f.subject || 'General') === folderFilter) : filtered;
  const sortedList = finalList.slice().reverse();

  res.render('files', {
    title: 'Files',
    files: sortedList,
    recentFiles: mine.slice().reverse().slice(0, 5),
    folderCounts,
    totalCount: mine.length,
    search: req.query.q || '',
    folderFilter: folderFilter || null
  });
});

app.post('/files/add', ensureAuthenticated, upload.array('files', 100), (req, res) => {
  const { subject } = req.body;
  (req.files || []).forEach(file => {
    filesList.push({
      id: nextId(filesList), user_id: req.session.userId,
      original_name: file.originalname, stored_name: file.filename,
      size: file.size, subject, uploaded_at: new Date(), usedForStudy: true
    });
  });
  const redirectTo = req.body.redirectTo === '/acebot' ? '/acebot' : '/files';
  res.redirect(redirectTo);
});

app.get('/files/:id/download', ensureAuthenticated, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const file = filesList.find(f => f.id === id && f.user_id === req.session.userId);
  if (!file) return res.status(404).render('404', { title: 'Page Not Found' });
  res.download(path.join(UPLOAD_DIR, file.stored_name), file.original_name);
});

app.post('/files/:id/toggle-study', ensureAuthenticated, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const file = filesList.find(f => f.id === id && f.user_id === req.session.userId);
  if (file) file.usedForStudy = !file.usedForStudy;
  const redirectTo = req.body.redirectTo === '/files' ? '/files' : '/acebot';
  const params = new URLSearchParams();
  if (req.body.module) params.set('module', req.body.module);
  if (req.body.lesson) params.set('lesson', req.body.lesson);
  res.redirect(`${redirectTo}${params.toString() ? '?' + params.toString() : ''}`);
});

app.post('/files/:id/delete', ensureAuthenticated, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const file = filesList.find(f => f.id === id && f.user_id === req.session.userId);
  if (file) {
    fs.unlink(path.join(UPLOAD_DIR, file.stored_name), () => {});
    filesList = filesList.filter(f => f.id !== id);
  }
  res.redirect('/files');
});

// ================= Settings (account) =================
app.get('/settings', ensureAuthenticated, (req, res) => {
  res.render('settings', { title: 'Settings', error: null, success: null, tab: req.query.tab || 'account', user: currentUser(req) });
});

app.post('/settings/profile', ensureAuthenticated, (req, res) => {
  const user = currentUser(req);
  const { name } = req.body;
  if (name) {
    user.name = name;
    req.session.user.name = name;
  }
  res.render('settings', { title: 'Settings', error: null, success: 'Profile updated.', tab: 'account', user });
});

app.post('/settings/password', ensureAuthenticated, (req, res) => {
  const user = currentUser(req);
  const { current_password, new_password } = req.body;
  if (!verifyPassword(current_password, user.passwordHash)) {
    return res.render('settings', { title: 'Settings', error: 'Current password is incorrect.', success: null, tab: 'account', user });
  }
  if (!STRONG_PASSWORD_RE.test(new_password)) {
    return res.render('settings', { title: 'Settings', error: PASSWORD_HINT, success: null, tab: 'account', user });
  }
  user.passwordHash = hashPassword(new_password);
  res.render('settings', { title: 'Settings', error: null, success: 'Password changed.', tab: 'account', user });
});

app.post('/settings/appearance', ensureAuthenticated, (req, res) => {
  const user = currentUser(req);
  if (req.body.theme === 'dark' || req.body.theme === 'light') user.theme = req.body.theme;
  res.locals.theme = user.theme;
  res.render('settings', { title: 'Settings', error: null, success: 'Appearance updated.', tab: 'appearance', user });
});

app.post('/settings/notifications', ensureAuthenticated, (req, res) => {
  const user = currentUser(req);
  user.notifyPrefs = {
    homework: req.body.notify_homework === 'on',
    overdue: req.body.notify_overdue === 'on',
    events: req.body.notify_events === 'on'
  };
  res.render('settings', { title: 'Settings', error: null, success: 'Notification preferences saved.', tab: 'notifications', user });
});

app.post('/settings/study', ensureAuthenticated, (req, res) => {
  const user = currentUser(req);
  const hours = parseFloat(req.body.study_goal_hours);
  if (hours > 0) user.studyGoalHours = hours;
  if (req.body.preferred_time) user.preferredTime = req.body.preferred_time;
  res.render('settings', { title: 'Settings', error: null, success: 'Study preferences saved.', tab: 'study', user });
});

app.post('/settings/privacy', ensureAuthenticated, (req, res) => {
  const user = currentUser(req);
  user.privacy = { showStreak: req.body.show_streak === 'on' };
  res.render('settings', { title: 'Settings', error: null, success: 'Privacy settings saved.', tab: 'privacy', user });
});

app.post('/settings/delete-account', ensureAuthenticated, (req, res) => {
  const userId = req.session.userId;
  users = users.filter(u => u.id !== userId);
  homeworkList = homeworkList.filter(h => h.user_id !== userId);
  eventsList = eventsList.filter(e => e.user_id !== userId);
  notesList = notesList.filter(n => n.user_id !== userId);
  filesList.filter(f => f.user_id === userId).forEach(f => fs.unlink(path.join(UPLOAD_DIR, f.stored_name), () => {}));
  filesList = filesList.filter(f => f.user_id !== userId);
  goalsList = goalsList.filter(g => g.user_id !== userId);
  chatHistory = chatHistory.filter(c => c.user_id !== userId);
  req.session.destroy(() => res.redirect('/'));
});

// ---------- 404 handler ----------
app.use((req, res) => {
  res.status(404).render('404', { title: 'Page Not Found' });
});

// ---------- Error handler ----------
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).send('Internal server error');
});

app.listen(PORT, () => {
  console.log(`HexaBloom running on http://localhost:${PORT}`);
});
