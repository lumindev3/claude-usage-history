#!/usr/bin/env node
require("dotenv").config();

const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");

const app = express();
const PORT = 1111;
const CLAUDE_DIR = process.env.CLAUDE_DIR || path.join(os.homedir(), ".claude");

if (!fs.existsSync(CLAUDE_DIR)) {
  console.error(`CLAUDE_DIR "${CLAUDE_DIR}" does not exist. Set CLAUDE_DIR in .env or ensure ~/.claude exists.`);
  process.exit(1);
}

app.use(express.static(__dirname));

// GET /api/stats — return stats-cache.json as-is
app.get("/api/stats", (req, res) => {
  try {
    const data = JSON.parse(
      fs.readFileSync(path.join(CLAUDE_DIR, "stats-cache.json"), "utf8"),
    );
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/history — extract user prompts from per-project JSONL files
app.get("/api/history", async (req, res) => {
  try {
    const entries = await collectUserPrompts();
    entries.sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""));
    const limit = parseInt(req.query.limit ?? "500", 10);
    res.json(entries.slice(0, limit));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sessions — read sessions/*.json
app.get("/api/sessions", (req, res) => {
  try {
    const sessionsDir = path.join(CLAUDE_DIR, "sessions");
    const files = fs
      .readdirSync(sessionsDir)
      .filter((f) => f.endsWith(".json"));
    const sessions = files.map((f) =>
      JSON.parse(fs.readFileSync(path.join(sessionsDir, f), "utf8")),
    );
    res.json(sessions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/tool-calls — aggregate tool calls from all project session JSONL files
app.get("/api/tool-calls", async (req, res) => {
  try {
    const projectsDir = path.join(CLAUDE_DIR, "projects");
    const toolCounts = {};
    const toolsByProject = {};

    const projectDirs = fs
      .readdirSync(projectsDir)
      .filter((d) => fs.statSync(path.join(projectsDir, d)).isDirectory());

    for (const projDir of projectDirs) {
      const projPath = path.join(projectsDir, projDir);
      const jsonlFiles = findJsonlFiles(projPath);

      for (const file of jsonlFiles) {
        await parseJsonlForTools(file, projDir, toolCounts, toolsByProject);
      }
    }

    // Sort by count descending
    const sorted = Object.entries(toolCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([tool, count]) => ({ tool, count }));

    res.json({ tools: sorted, byProject: toolsByProject });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/tool-details/:toolName — return individual calls for a specific tool
app.get("/api/tool-details/:toolName", async (req, res) => {
  try {
    const toolName = req.params.toolName;
    const projectsDir = path.join(CLAUDE_DIR, "projects");
    const calls = [];

    const projectDirs = fs
      .readdirSync(projectsDir)
      .filter((d) => fs.statSync(path.join(projectsDir, d)).isDirectory());

    for (const projDir of projectDirs) {
      const projPath = path.join(projectsDir, projDir);
      const jsonlFiles = findJsonlFiles(projPath);

      for (const file of jsonlFiles) {
        await parseJsonlForToolDetails(file, projDir, toolName, calls);
      }
    }

    // Sort by timestamp descending (most recent first)
    calls.sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""));
    res.json(calls);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/projects — project-level summary aggregated from per-project JSONL files
app.get("/api/projects", async (req, res) => {
  try {
    const projects = {};
    await walkProjectsJsonl((projDir, obj) => {
      if (obj.type !== "user") return;
      if (!isUserPrompt(obj)) return; // skip tool_result messages
      if (!projects[projDir]) {
        projects[projDir] = {
          messages: 0,
          sessions: new Set(),
          firstSeen: null,
          lastSeen: null,
        };
      }
      projects[projDir].messages++;
      if (obj.sessionId) projects[projDir].sessions.add(obj.sessionId);
      const ts = obj.timestamp;
      if (ts) {
        if (!projects[projDir].firstSeen || ts < projects[projDir].firstSeen) {
          projects[projDir].firstSeen = ts;
        }
        if (!projects[projDir].lastSeen || ts > projects[projDir].lastSeen) {
          projects[projDir].lastSeen = ts;
        }
      }
    });

    const result = Object.entries(projects).map(([name, data]) => ({
      name,
      shortName: projectShortName(name),
      messages: data.messages,
      sessions: data.sessions.size,
      firstSeen: data.firstSeen,
      lastSeen: data.lastSeen,
    }));

    result.sort((a, b) => b.messages - a.messages);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/daily-costs — token usage and estimated cost per day
app.get("/api/daily-costs", async (req, res) => {
  try {
    const projectsDir = path.join(CLAUDE_DIR, "projects");
    const daily = {};

    const projectDirs = fs
      .readdirSync(projectsDir)
      .filter((d) => fs.statSync(path.join(projectsDir, d)).isDirectory());

    for (const projDir of projectDirs) {
      const projPath = path.join(projectsDir, projDir);
      const jsonlFiles = findJsonlFiles(projPath);
      for (const file of jsonlFiles) {
        await parseDailyCosts(file, daily);
      }
    }

    const days = Object.keys(daily)
      .sort()
      .map((date) => {
        const d = daily[date];
        return {
          date,
          messages: d.messages,
          toolCalls: d.toolCalls,
          sessions: d.sessions.size,
          input: d.input,
          output: d.output,
          cacheRead: d.cacheRead,
          cacheCreate: d.cacheCreate,
          models: d.models,
        };
      });

    const totals = days.reduce(
      (acc, d) => {
        acc.messages += d.messages;
        acc.toolCalls += d.toolCalls;
        acc.sessions += d.sessions;
        acc.input += d.input;
        acc.output += d.output;
        acc.cacheRead += d.cacheRead;
        acc.cacheCreate += d.cacheCreate;
        return acc;
      },
      {
        messages: 0,
        toolCalls: 0,
        sessions: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheCreate: 0,
        models: {},
      },
    );

    // Merge all per-model token breakdowns into totals
    for (const d of days) {
      for (const [model, m] of Object.entries(d.models || {})) {
        if (!totals.models[model]) {
          totals.models[model] = {
            responses: 0,
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheCreate: 0,
          };
        }
        totals.models[model].responses += m.responses || 0;
        totals.models[model].input += m.input || 0;
        totals.models[model].output += m.output || 0;
        totals.models[model].cacheRead += m.cacheRead || 0;
        totals.models[model].cacheCreate += m.cacheCreate || 0;
      }
    }

    res.json({ days, totals });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Recursively find all .jsonl files in a directory
function findJsonlFiles(dir) {
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findJsonlFiles(fullPath));
    } else if (entry.name.endsWith(".jsonl")) {
      results.push(fullPath);
    }
  }
  return results;
}

// Derive a human-friendly short name from a project directory name.
// Project dirs are stored as the absolute path with "/" replaced by "-",
// e.g. "-Users-luminous-m3-1-Downloads-apps-battle-arena-Damna" -> "Damna".
function projectShortName(dirName) {
  const parts = dirName.split("-").filter(Boolean);
  return parts[parts.length - 1] || dirName;
}

// True if this user-typed entry is an actual prompt (not a tool_result reply).
function isUserPrompt(obj) {
  const content = obj.message && obj.message.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (Array.isArray(content)) {
    return content.some((c) => c && c.type === "text" && typeof c.text === "string" && c.text.trim());
  }
  return false;
}

// Extract the displayable prompt text from a user message.
function extractUserText(obj) {
  const content = obj.message && obj.message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n")
      .trim();
    return text;
  }
  return "";
}

// Walk every JSONL line under ~/.claude/projects/, invoking cb(projDir, obj).
async function walkProjectsJsonl(cb) {
  const projectsDir = path.join(CLAUDE_DIR, "projects");
  if (!fs.existsSync(projectsDir)) return;
  const projectDirs = fs
    .readdirSync(projectsDir)
    .filter((d) => fs.statSync(path.join(projectsDir, d)).isDirectory());

  for (const projDir of projectDirs) {
    const files = findJsonlFiles(path.join(projectsDir, projDir));
    for (const file of files) {
      await new Promise((resolve) => {
        const stream = fs.createReadStream(file, { encoding: "utf8" });
        const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        rl.on("line", (line) => {
          try {
            cb(projDir, JSON.parse(line));
          } catch {
            // skip malformed lines
          }
        });
        rl.on("close", resolve);
        rl.on("error", resolve);
      });
    }
  }
}

// Collect every user prompt across all projects, with project + session metadata.
async function collectUserPrompts() {
  const entries = [];
  await walkProjectsJsonl((projDir, obj) => {
    if (obj.type !== "user") return;
    if (!isUserPrompt(obj)) return;
    const text = extractUserText(obj);
    if (!text) return;
    entries.push({
      display: text.length > 500 ? text.slice(0, 500) + "…" : text,
      timestamp: obj.timestamp || null,
      project: projDir,
      projectShort: projectShortName(projDir),
      sessionId: obj.sessionId || null,
    });
  });
  return entries;
}

// Parse a JSONL file and extract tool_use entries
function parseJsonlForTools(filePath, projDir, toolCounts, toolsByProject) {
  return new Promise((resolve) => {
    const stream = fs.createReadStream(filePath, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    rl.on("line", (line) => {
      try {
        const obj = JSON.parse(line);
        if (obj.type !== "assistant" || !obj.message) return;
        const content = obj.message.content;
        if (!Array.isArray(content)) return;

        for (const item of content) {
          if (item.type === "tool_use") {
            const tool = item.name;
            toolCounts[tool] = (toolCounts[tool] || 0) + 1;

            if (!toolsByProject[projDir]) toolsByProject[projDir] = {};
            toolsByProject[projDir][tool] =
              (toolsByProject[projDir][tool] || 0) + 1;
          }
        }
      } catch {
        // skip malformed lines
      }
    });

    rl.on("close", resolve);
    rl.on("error", resolve);
  });
}

// Parse a JSONL file and accumulate daily token usage
function parseDailyCosts(filePath, daily) {
  return new Promise((resolve) => {
    const stream = fs.createReadStream(filePath, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    rl.on("line", (line) => {
      try {
        const obj = JSON.parse(line);
        const ts = obj.timestamp;
        if (!ts) return;
        const day = ts.slice(0, 10);

        if (!daily[day]) {
          daily[day] = {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheCreate: 0,
            messages: 0,
            toolCalls: 0,
            sessions: new Set(),
            models: {},
          };
        }

        const sid = obj.sessionId || "";

        if (obj.type === "user") {
          daily[day].messages++;
          daily[day].sessions.add(sid);
        }

        if (obj.type === "assistant" && obj.message) {
          const usage = obj.message.usage || {};
          const inTok = usage.input_tokens || 0;
          const outTok = usage.output_tokens || 0;
          const cacheR = usage.cache_read_input_tokens || 0;
          const cacheC = usage.cache_creation_input_tokens || 0;

          daily[day].input += inTok;
          daily[day].output += outTok;
          daily[day].cacheRead += cacheR;
          daily[day].cacheCreate += cacheC;

          // Per-model token breakdown
          const model = obj.message.model || "unknown";
          if (!daily[day].models[model]) {
            daily[day].models[model] = {
              responses: 0,
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheCreate: 0,
            };
          }
          daily[day].models[model].responses++;
          daily[day].models[model].input += inTok;
          daily[day].models[model].output += outTok;
          daily[day].models[model].cacheRead += cacheR;
          daily[day].models[model].cacheCreate += cacheC;

          const content = obj.message.content;
          if (Array.isArray(content)) {
            for (const item of content) {
              if (item.type === "tool_use") daily[day].toolCalls++;
            }
          }
        }
      } catch {
        // skip
      }
    });

    rl.on("close", resolve);
    rl.on("error", resolve);
  });
}

// Parse a JSONL file and extract details for a specific tool
function parseJsonlForToolDetails(filePath, projDir, toolName, calls) {
  return new Promise((resolve) => {
    const stream = fs.createReadStream(filePath, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    rl.on("line", (line) => {
      try {
        const obj = JSON.parse(line);
        if (obj.type !== "assistant" || !obj.message) return;
        const content = obj.message.content;
        if (!Array.isArray(content)) return;

        for (const item of content) {
          if (item.type === "tool_use" && item.name === toolName) {
            const input = item.input || {};
            const detail = { project: projDir, timestamp: obj.timestamp };

            // Extract relevant fields based on tool type
            if (toolName === "Bash") {
              detail.command = input.command || "";
              detail.description = input.description || "";
            } else if (toolName === "Read") {
              detail.file_path = input.file_path || "";
            } else if (toolName === "Edit") {
              detail.file_path = input.file_path || "";
            } else if (toolName === "Write") {
              detail.file_path = input.file_path || "";
            } else if (toolName === "Grep") {
              detail.pattern = input.pattern || "";
              detail.path = input.path || "";
              detail.glob = input.glob || "";
            } else if (toolName === "Glob") {
              detail.pattern = input.pattern || "";
              detail.path = input.path || "";
            } else if (toolName === "Agent") {
              detail.description = input.description || "";
              detail.subagent_type = input.subagent_type || "";
            } else {
              // Generic: include all input keys
              detail.input = JSON.stringify(input).slice(0, 200);
            }

            calls.push(detail);
          }
        }
      } catch {
        // skip malformed lines
      }
    });

    rl.on("close", resolve);
    rl.on("error", resolve);
  });
}

app.listen(PORT, () => {
  console.log(`Claude Usage Dashboard running at http://localhost:${PORT}`);
});
