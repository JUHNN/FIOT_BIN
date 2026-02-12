require("dotenv").config();

const express = require("express");
const mysql = require("mysql2/promise");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const session = require("express-session");

const app = express();
const PORT = 5001;

const authorizedBins = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

// ---------- Middleware ----------
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(session({
    secret: process.env.SESSION_SECRET || "dev-secret",
    resave: false,
    saveUninitialized: true,
}));

app.set("view engine", "ejs");

// Static: public + uploaded maps
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads", express.static(path.join(__dirname, "public", "uploads")));

// ---------- DB ----------
const pool = mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
});

async function getActiveEventId() {
    const [rows] = await pool.query(`SELECT active_event_id FROM app_state WHERE id=1`);
    return rows?.[0]?.active_event_id ?? null;
}

async function setActiveEventId(eventIdOrNull) {
    await pool.execute(`UPDATE app_state SET active_event_id=? WHERE id=1`, [eventIdOrNull]);
}

function formatSGTime(dateObj) {
    return new Date(dateObj).toLocaleTimeString("en-SG", { timeZone: "Asia/Singapore" });
}
function getDemoBinDisplay(binId) {
  // Demo bins: 1..13 only (14,15 stay "Never"/null)
  if (binId < 1 || binId > 13) return null;

  // Hard-coded proof-of-concept values
  const demo = {
    1: 62.5,
    2: 18.0,
    3: 45.2,
    4: 91.0,
    5: 33.3,
    6: 76.8,
    7: 12.4,
    8: 58.9,
    9: 87.6,
    10: 24.1,
    11: 69.7,
    12: 8.0,
    13: 95.0
  };

  return demo[binId] ?? 0;
}


// ---------- Upload (5MB PNG/JPG) ----------
const uploadDir = path.join(__dirname, "public", "uploads");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, `eventmap_${Date.now()}${ext}`);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ok = file.mimetype === "image/png" || file.mimetype === "image/jpeg";
        cb(ok ? null : new Error("Only PNG/JPG allowed"), ok);
    }
});

// ---------- Helpers ----------
async function requireActiveEvent(req, res, next) {
    const eventId = await getActiveEventId();
    if (!eventId) return res.redirect("/");
    req.activeEventId = eventId;
    next();
}

async function seedEventBins(eventId) {
    // seed bins snapshot + positions for 1..15
    const binValues = authorizedBins.map(id => [eventId, id]);
    await pool.query(
        `INSERT IGNORE INTO bins (event_id, bin_id) VALUES ?`,
        [binValues]
    );
    await pool.query(
        `INSERT IGNORE INTO event_bin_positions (event_id, bin_id) VALUES ?`,
        [binValues]
    );
}

// =====================
// 1) Landing: Events
// =====================
app.get("/", async (req, res) => {
    const [events] = await pool.query(
        `SELECT event_id, name, location, map_filename, created_at
     FROM events
     ORDER BY created_at DESC`
    );
    const activeEventId = await getActiveEventId();
    res.render("events", { events, activeEventId });
});

app.get("/events/new", (req, res) => {
    res.render("event_new");
});

app.post("/events", upload.single("map"), async (req, res) => {
    const name = String(req.body.name || "").trim();
    const location = String(req.body.location || "").trim();
    if (!name || !location) return res.status(400).send("name and location required");

    const mapFilename = req.file ? req.file.filename : null;

    const [result] = await pool.execute(
        `INSERT INTO events (name, location, map_filename) VALUES (?, ?, ?)`,
        [name, location, mapFilename]
    );
    const eventId = result.insertId;

    await seedEventBins(eventId);
    await setActiveEventId(eventId); // auto-select new event
    res.redirect("/dashboard");
});

app.post("/events/:id/select", async (req, res) => {
    const eventId = Number(req.params.id);
    const [rows] = await pool.execute(`SELECT event_id FROM events WHERE event_id=?`, [eventId]);
    if (!rows.length) return res.status(404).send("Event not found");
    await seedEventBins(eventId);
    await setActiveEventId(eventId);
    res.redirect("/dashboard");
});

app.post("/events/:id/delete", async (req, res) => {
    const eventId = Number(req.params.id);

    // If deleting active event, clear active
    const active = await getActiveEventId();
    if (active === eventId) await setActiveEventId(null);

    // remove map file (optional)
    const [rows] = await pool.execute(`SELECT map_filename FROM events WHERE event_id=?`, [eventId]);
    if (rows.length && rows[0].map_filename) {
        const f = path.join(uploadDir, rows[0].map_filename);
        if (fs.existsSync(f)) fs.unlinkSync(f);
    }

    // Cascades will remove bins/readings/positions
    await pool.execute(`DELETE FROM events WHERE event_id=?`, [eventId]);
    res.redirect("/");
});

// =====================
// 2) Dashboard
// =====================
// =====================
// 2) Dashboard
// =====================
app.get("/dashboard", requireActiveEvent, async (req, res) => {
  try {
    const eventId = req.activeEventId;

    // Get active event info
    const [[event]] = await pool.execute(
      `SELECT event_id, name, location, map_filename
       FROM events
       WHERE event_id=?`,
      [eventId]
    );

    // Get latest snapshot for all bins in this event
    let [binsRows] = await pool.execute(
      `SELECT bin_id, fullness, last_update
       FROM bins
       WHERE event_id=?
       ORDER BY bin_id ASC`,
      [eventId]
    );

    // --- DEMO injection (display-only) for bins 1..13 if they have never updated ---
    // Leaves bins 14 & 15 untouched.
    binsRows = binsRows.map(b => {
      const hasRealData = !!b.last_update;
      if (!hasRealData) {
        const demoVal = getDemoBinDisplay(b.bin_id); // must exist in your file
        if (demoVal !== null) {
          return { ...b, fullness: demoVal, __demo: true };
        }
      }
      return b;
    });

    // KPI: full bins count (>= 90%)
    const fullBinsCount = binsRows.filter(b => Number(b.fullness) >= 90).length;

    // Top bin = highest current fullness
    let topBin = binsRows[0] || { bin_id: 1, fullness: 0 };
    for (const b of binsRows) {
      if (Number(b.fullness) > Number(topBin.fullness)) topBin = b;
    }

    // Chart data (last 30 minutes)
    let chartLabels = [];
    let chartValues = [];

    if (topBin.__demo) {
      // Generate a simple demo trend (30 min at 15s interval = 120 points)
      const points = 120;
      const base = Number(topBin.fullness);

      for (let i = points - 1; i >= 0; i--) {
        // label: "Xm ago" (simple, avoids timezone fuss for demo)
        const minsAgo = Math.round((i * 15) / 60);
        chartLabels.push(`${minsAgo}m ago`);

        // small smooth wobble around base
        const wobble = Math.sin(i / 8) * 3;
        const v = Math.max(0, Math.min(100, +(base + wobble).toFixed(1)));
        chartValues.push(v);
      }
    } else {
      // Real DB trend for the top bin
      const [histRows] = await pool.execute(
        `SELECT fullness, reading_time
         FROM bin_readings
         WHERE event_id=? AND bin_id=?
           AND reading_time >= (NOW() - INTERVAL 30 MINUTE)
         ORDER BY reading_time ASC`,
        [eventId, topBin.bin_id]
      );

      chartLabels = histRows.map(r =>
        new Date(r.reading_time).toLocaleTimeString("en-SG", { timeZone: "Asia/Singapore" })
      );
      chartValues = histRows.map(r => Number(r.fullness));
    }

    // Render dashboard
    res.render("dashboard", {
      event,
      numberOfBins: 15,
      fullBinsCount,
      topBinId: topBin.bin_id,
      chartLabels,
      chartValues
    });
  } catch (err) {
    console.error(err);
    res.status(500).send("Server error");
  }
});


// Analyse -> Gemini -> redirect to chat
// Analyse -> Gemini -> redirect to chat
app.post("/analyse", requireActiveEvent, async (req, res) => {
  const eventId = req.activeEventId;

  const [[event]] = await pool.execute(
    `SELECT event_id, name, location FROM events WHERE event_id=?`,
    [eventId]
  );

  let [binsRows] = await pool.execute(
    `SELECT bin_id, fullness, last_update
     FROM bins WHERE event_id=? ORDER BY bin_id ASC`,
    [eventId]
  );

  const [posRows] = await pool.execute(
    `SELECT bin_id, x_pct, y_pct
     FROM event_bin_positions WHERE event_id=? ORDER BY bin_id ASC`,
    [eventId]
  );

  // --- DEMO injection for analysis (same rule: only if never updated) ---
  // bins 1..13 get demo fullness; bins 14..15 remain unchanged.
  binsRows = binsRows.map(b => {
    const hasRealData = !!b.last_update;
    if (!hasRealData) {
      const demoVal = getDemoBinDisplay(b.bin_id);
      if (demoVal !== null) {
        return { ...b, fullness: demoVal, __demo: true };
      }
    }
    return b;
  });

  const fullBins = binsRows
    .filter(b => Number(b.fullness) >= 90)
    .map(b => b.bin_id);

  // Build a compact context for AI
  const binsSummary = binsRows.map(b => ({
    binID: b.bin_id,
    fullness: Number(b.fullness),
    // If demo, tell AI it's demo, so it won't claim "inactive"
    lastUpdate: b.__demo
      ? "Demo"
      : (b.last_update ? formatSGTime(b.last_update) : "Never"),
  }));

  const positions = posRows.map(p => ({
    binID: p.bin_id,
    xPct: p.x_pct === null ? null : Number(p.x_pct),
    yPct: p.y_pct === null ? null : Number(p.y_pct),
  }));

  const prompt =
`You are a waste management assistant for event organisers.

Event: ${event.name} (${event.location})

Notes:
- Some bins may show "Demo" data (proof-of-concept). Do NOT call those bins inactive.

Current bin status (15 bins):
${JSON.stringify(binsSummary)}

Bins >= 90% full:
${JSON.stringify(fullBins)}

Bin locations on the event map (percent coordinates, can be null if not placed):
${JSON.stringify(positions)}

Task:
1) Identify issues (full bins, clusters, missing placements).
2) Recommend improvements (collection frequency, route plan, placement improvements).
3) If placements are missing (null), tell the organiser what to do next on the map page.
Keep it concise and actionable (bullets).`;

  try {
    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({}); // uses GEMINI_API_KEY from env

    const response = await ai.models.generateContent({
      model: "gemini-3-flash-preview",
      contents: prompt,
    });

    const text = response.text || "(No response text)";

    req.session.chat = req.session.chat || [];
    req.session.chat.push({ role: "assistant", text, isAnalysis: true, time: Date.now() });

    res.redirect("/chat");
  } catch (e) {
    console.error(e);
    req.session.chat = req.session.chat || [];
    req.session.chat.push({
      role: "assistant",
      text: "AI analysis failed (check GEMINI_API_KEY / internet).",
      isAnalysis: true,
      time: Date.now()
    });
    res.redirect("/chat");
  }
});


// =====================
// 3) Map (drag bins)
// =====================
app.get("/map", requireActiveEvent, async (req, res) => {
    const eventId = req.activeEventId;

    const [[event]] = await pool.execute(
        `SELECT event_id, name, location, map_filename
     FROM events WHERE event_id=?`,
        [eventId]
    );

    const [posRows] = await pool.execute(
        `SELECT bin_id, x_pct, y_pct
     FROM event_bin_positions WHERE event_id=? ORDER BY bin_id ASC`,
        [eventId]
    );

    res.render("map", { event, positions: posRows });
});

app.post("/map/position", requireActiveEvent, async (req, res) => {
    const eventId = req.activeEventId;
    const binID = Number(req.body.binID);
    const xPct = req.body.xPct === null ? null : Number(req.body.xPct);
    const yPct = req.body.yPct === null ? null : Number(req.body.yPct);

    if (!authorizedBins.includes(binID)) return res.status(400).json({ error: "Invalid binID" });
    if ((xPct !== null && !Number.isFinite(xPct)) || (yPct !== null && !Number.isFinite(yPct))) {
        return res.status(400).json({ error: "Invalid coordinates" });
    }

    await pool.execute(
        `UPDATE event_bin_positions
     SET x_pct=?, y_pct=?
     WHERE event_id=? AND bin_id=?`,
        [xPct, yPct, eventId, binID]
    );

    res.json({ ok: true });
});

// =====================
// 4) Monitor (your existing page, moved to /monitor)
// =====================
// ROUTE: Monitor page
app.get("/monitor", requireActiveEvent, async (req, res) => {
  const eventId = req.activeEventId;

  const [rows] = await pool.execute(
    `SELECT bin_id, fullness, initial_distance, last_update
     FROM bins WHERE event_id=? ORDER BY bin_id ASC`,
    [eventId]
  );

  const bins = {};
  for (const r of rows) {
    const hasRealData = !!r.last_update; // if never updated, it's demo-eligible

    let fullness = Number(r.fullness ?? 0);
    let initialDistance = r.initial_distance === null ? "-" : Number(r.initial_distance);
    let lastUpdate = r.last_update ? formatSGTime(r.last_update) : "Never";

    // If no real data yet, inject demo values for bins 1..13
    if (!hasRealData) {
      const demoVal = getDemoBinDisplay(r.bin_id);
      if (demoVal !== null) {
        fullness = demoVal;
        initialDistance = initialDistance === "-" ? "-" : initialDistance;
        lastUpdate = "Demo";
      }
    }

    bins[r.bin_id] = { fullness, initialDistance, lastUpdate };
  }

  res.render("index", { bins });
});

// =====================
// 5) Bin trend + reset history (current event)
// =====================
app.get("/bin/:id", requireActiveEvent, (req, res) => {
    const binID = Number(req.params.id);
    if (!authorizedBins.includes(binID)) return res.status(404).send("Bin not found");
    res.render("bin", { binID });
});

app.get("/bin/:id/history", requireActiveEvent, async (req, res) => {
    const eventId = req.activeEventId;
    const binID = Number(req.params.id);
    if (!authorizedBins.includes(binID)) return res.status(404).json({ error: "Bin not found" });

    const [rows] = await pool.execute(
        `SELECT fullness, reading_time
     FROM bin_readings
     WHERE event_id=? AND bin_id=?
       AND reading_time >= (NOW() - INTERVAL 30 MINUTE)
     ORDER BY reading_time ASC`,
        [eventId, binID]
    );

    const labels = rows.map(r => new Date(r.reading_time).toLocaleTimeString("en-SG", { timeZone: "Asia/Singapore" }));
    const values = rows.map(r => Number(r.fullness));
    res.json({ labels, values });
});

app.post("/bin/:id/reset", requireActiveEvent, async (req, res) => {
    const eventId = req.activeEventId;
    const binID = Number(req.params.id);
    if (!authorizedBins.includes(binID)) return res.status(404).json({ error: "Bin not found" });

    await pool.execute(`DELETE FROM bin_readings WHERE event_id=? AND bin_id=?`, [eventId, binID]);
    await pool.execute(
        `UPDATE bins SET fullness=0.0, initial_distance=NULL, last_update=NULL
     WHERE event_id=? AND bin_id=?`,
        [eventId, binID]
    );

    res.json({ ok: true });
});

// =====================
// 6) Chatbot (per session)
// =====================
app.get("/chat", requireActiveEvent, (req, res) => {
    req.session.chat = req.session.chat || [];
    res.render("chat", { chat: req.session.chat });
});

app.post("/chat", requireActiveEvent, async (req, res) => {
    const userText = String(req.body.message || "").trim();
    if (!userText) return res.redirect("/chat");

    req.session.chat = req.session.chat || [];
    req.session.chat.push({ role: "user", text: userText, time: Date.now() });

    try {
        const { GoogleGenAI } = await import("@google/genai");
        const ai = new GoogleGenAI({});

        const history = req.session.chat.slice(-10).map(m => `${m.role.toUpperCase()}: ${m.text}`).join("\n");
        const prompt = `You are a helpful waste management assistant for event organisers.\nConversation:\n${history}\n\nReply helpfully in short bullet points when appropriate.`;

        const response = await ai.models.generateContent({
            model: "gemini-3-flash-preview",
            contents: prompt,
        });

        req.session.chat.push({ role: "assistant", text: response.text || "(No response text)", time: Date.now() });
    } catch (e) {
        console.error(e);
        req.session.chat.push({ role: "assistant", text: "AI reply failed (check GEMINI_API_KEY / internet).", time: Date.now() });
    }

    res.redirect("/chat");
});

// =====================
// Arduino endpoint
// =====================
app.post("/data", async (req, res) => {
    try {
        const activeEventId = await getActiveEventId();
        if (!activeEventId) return res.status(409).send("No active event selected");

        const binID = Number(req.body.binID);
        const fullness = Number(req.body.fullness);
        const initialDistance = req.body.initialDistance === undefined ? null : Number(req.body.initialDistance);

        if (!authorizedBins.includes(binID)) return res.status(401).send("Unauthorized Bin ID");
        if (!Number.isFinite(fullness)) return res.status(400).send("Invalid fullness");
        if (initialDistance !== null && !Number.isFinite(initialDistance)) return res.status(400).send("Invalid initialDistance");

        // history
        await pool.execute(
            `INSERT INTO bin_readings (event_id, bin_id, fullness, initial_distance)
       VALUES (?, ?, ?, ?)`,
            [activeEventId, binID, fullness, initialDistance]
        );

        // snapshot upsert
        await pool.execute(
            `INSERT INTO bins (event_id, bin_id, fullness, initial_distance, last_update)
       VALUES (?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE
         fullness=VALUES(fullness),
         initial_distance=VALUES(initial_distance),
         last_update=NOW()`,
            [activeEventId, binID, fullness, initialDistance]
        );

        res.status(200).send("OK");
    } catch (e) {
        console.error(e);
        res.status(500).send("Server error");
    }
});

app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
});
