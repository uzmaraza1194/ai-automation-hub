require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { createClient } = require("@supabase/supabase-js");
const nodemailer = require("nodemailer");

const app = express();
app.use(cors());
app.use(express.json());

// Clients Initialize
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const GROQ_API_KEY = process.env.GROQ_API_KEY;

const BLOCKED_GROQ_KEYWORDS = ["guard", "whisper", "tts", "audio", "embedding", "safeguard"];

const BLOCKED_EMAIL_PREFIXES = [
  "noreply",
  "no-reply",
  "donotreply",
  "mailer-daemon",
  "postmaster",
  "abuse",
  "security",
  "privacy",
  "legal",
  "dmca",
  "compliance",
  "press",
  "media",
  "pr",
  "billing",
  "invoice",
  "invoicing",
  "accounts",
  "accounting",
  "hr",
  "jobs",
  "careers",
  "unsubscribe",
];

const BLOCKED_DOMAINS = [
  "example.com",
  "test.com",
  "localhost",
  "w3.org",
  "wikipedia.org",
  "wikimedia.org",
  "upwork.com",
  "fiverr.com",
  "freelancer.com",
  "peopleperhour.com",
  "99designs.com",
  "linkedin.com",
  "facebook.com",
  "instagram.com",
  "twitter.com",
  "x.com",
  "youtube.com",
  "tiktok.com",
  "github.com",
  "sentry.io",
  "wixpress.com",
  "googletagmanager.com",
  "gstatic.com",
  "schema.org",
];

function isValidChatModel(modelId) {
  if (!modelId || typeof modelId !== "string") return false;
  const lower = modelId.toLowerCase();
  return !BLOCKED_GROQ_KEYWORDS.some((kw) => lower.includes(kw));
}

function isAuthenticLeadEmail(email) {
  const normalized = String(email || "").toLowerCase().trim();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(normalized)) {
    return false;
  }

  if (/\.(png|jpe?g|webp|gif|svg|css|js|woff2?|ttf|map)$/i.test(normalized)) {
    return false;
  }

  const [localPart, domain] = normalized.split("@");
  if (!localPart || !domain) return false;

  const cleanDomain = domain.replace(/^www\./, "");
  if (
    BLOCKED_DOMAINS.some(
      (blocked) => cleanDomain === blocked || cleanDomain.endsWith(`.${blocked}`)
    )
  ) {
    return false;
  }

  if (
    BLOCKED_EMAIL_PREFIXES.some((prefix) => {
      return (
        localPart === prefix ||
        localPart.startsWith(`${prefix}.`) ||
        localPart.startsWith(`${prefix}-`) ||
        localPart.startsWith(`${prefix}_`)
      );
    })
  ) {
    return false;
  }

  return true;
}

function isBlockedWebsiteUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    return BLOCKED_DOMAINS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
  } catch {
    return true;
  }
}

function formatLeadNameFromEmail(email) {
  const localPart = String(email || "").split("@")[0].toLowerCase().trim();
  const genericRoles = [
    "info",
    "hello",
    "hi",
    "contact",
    "support",
    "sales",
    "admin",
    "team",
    "office",
    "inquiry",
    "inquiries",
    "mail",
    "desk",
  ];

  if (!localPart || localPart.length <= 2 || genericRoles.includes(localPart)) {
    return "there";
  }

  const cleaned = localPart
    .replace(/[0-9]+/g, " ")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned || cleaned.length <= 2) {
    return "there";
  }

  return cleaned.replace(/\b\w/g, (c) => c.toUpperCase());
}

let activeGroqModel = isValidChatModel(process.env.GROQ_MODEL) ? process.env.GROQ_MODEL : null;

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
});

const DAILY_LIMIT = Number(process.env.DAILY_EMAIL_LIMIT) || 10;

// Helper: Chat/Email generation ke liye live available Groq model dhoondhna
async function resolveGroqModel() {
  if (!GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY is missing in .env file");
  }
  if (activeGroqModel && isValidChatModel(activeGroqModel)) {
    return activeGroqModel;
  }

  const res = await fetch("https://api.groq.com/openai/v1/models", {
    headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error?.message || `Failed to list Groq models (${res.status})`);
  }

  const models = Array.isArray(data.data)
    ? data.data.map((m) => m.id).filter((id) => isValidChatModel(id))
    : [];

  if (!models.length) {
    throw new Error("No chat-capable Groq models found for this API key.");
  }

  const preferred =
    models.find((id) => id.includes("llama-3.3") || id.includes("llama-3.1")) ||
    models.find((id) => id.includes("llama") || id.includes("qwen") || id.includes("gemma")) ||
    models[0];

  activeGroqModel = preferred;
  console.log("Auto-selected Groq Model:", activeGroqModel);
  return activeGroqModel;
}

// Helper: Response text se safely JSON object nikalna
function parseJsonObject(rawText) {
  const cleaned = String(rawText || "").replace(/```json|```/gi, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("Groq did not return valid JSON");
  }
}

// Helper: Groq Chat Completion Call
async function callGroq(prompt, expectJson = false, retried = false) {
  const model = await resolveGroqModel();

  const finalPrompt = expectJson
    ? `${prompt}\n\nReturn ONLY a raw JSON object in this exact format: {"subject": "...", "body": "..."}`
    : prompt;

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${GROQ_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: finalPrompt }],
      max_tokens: 450,
      temperature: 0.7,
    }),
  });

  const data = await res.json();

  if (!res.ok) {
    const errMsg = data.error?.message || `Groq API error (${res.status})`;
    if (
      !retried &&
      (errMsg.toLowerCase().includes("does not exist") ||
        errMsg.toLowerCase().includes("decommissioned") ||
        errMsg.toLowerCase().includes("json"))
    ) {
      activeGroqModel = null;
      return callGroq(prompt, expectJson, true);
    }
    throw new Error(errMsg);
  }

  const content = data.choices?.[0]?.message?.content?.trim() || "";
  if (expectJson) {
    return parseJsonObject(content);
  }
  return content;
}

// Helper 1: Check aaj kitni emails bheji ja chuki hain
async function getTodaySentCount() {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const { count, error } = await supabase
    .from("leads")
    .select("*", { count: "exact", head: true })
    .eq("email_sent", true)
    .gte("created_at", startOfDay.toISOString());

  if (error) {
    console.error("Supabase count error:", error.message);
    return 0;
  }
  return count || 0;
}

// Helper: Check karein ke is email ko pehle email to nahi bheji gayi
async function isAlreadyEmailed(email) {
  const { data, error } = await supabase
    .from("leads")
    .select("id")
    .eq("email", email)
    .eq("email_sent", true)
    .limit(1);

  if (error) {
    console.error("Supabase duplicate check error:", error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

// Helper 2: Groq se Personalized Email likhwana
async function generateOutreachEmail(lead) {
  const greetingName = lead.name && lead.name !== "there" ? lead.name : "there";
  const prompt = `Write a short, friendly, professional cold outreach email to ${greetingName} at ${lead.company || "their company"}.
Our services: ${process.env.MY_SERVICES || "AI automation and workflow solutions"}.
Keep it under 120 words, focused on how we can save them time and grow their business.`;

  const parsed = await callGroq(prompt, true);
  if (!parsed || !parsed.subject || !parsed.body) {
    throw new Error("Groq response missing subject or body");
  }
  return {
    subject: String(parsed.subject).trim(),
    body: String(parsed.body).trim(),
  };
}

// Helper 3: Single Lead ko Process & Email Send Karna (Limit & Duplicate Check ke sath)
async function processAndEmailLead(lead) {
  const cleanEmail = String(lead.email || "").toLowerCase().trim();
  if (!isAuthenticLeadEmail(cleanEmail)) {
    return { status: "skipped", to: lead.email, reason: "Filtered out as non-authentic or department email" };
  }

  const sentToday = await getTodaySentCount();
  if (sentToday >= DAILY_LIMIT) {
    return { status: "skipped", to: cleanEmail, reason: `Daily limit (${DAILY_LIMIT}) reached` };
  }

  const alreadySent = await isAlreadyEmailed(cleanEmail);
  if (alreadySent) {
    return { status: "skipped", to: cleanEmail, reason: "Already emailed earlier" };
  }

  const normalizedLead = {
    name:
      lead.name && String(lead.name).trim().length > 2
        ? String(lead.name).trim()
        : formatLeadNameFromEmail(cleanEmail),
    email: cleanEmail,
    company: String(lead.company || cleanEmail.split("@")[1] || "")
      .replace(/^www\./, "")
      .trim(),
  };

  const emailContent = await generateOutreachEmail(normalizedLead);

  const mailInfo = await transporter.sendMail({
    from: process.env.GMAIL_USER,
    to: normalizedLead.email,
    subject: emailContent.subject,
    text: emailContent.body,
  });

  const { data: insertedRow, error: insertError } = await supabase
    .from("leads")
    .insert([
      {
        name: normalizedLead.name,
        email: normalizedLead.email,
        company: normalizedLead.company,
        email_subject: emailContent.subject,
        email_body: emailContent.body,
        email_sent: true,
      },
    ])
    .select()
    .single();

  if (insertError) {
    console.error("Supabase insert error:", insertError);
    throw new Error(`Email sent (${mailInfo.messageId}), but Supabase insert failed: ${insertError.message}`);
  }

  return {
    status: "sent",
    to: normalizedLead.email,
    messageId: mailInfo.messageId,
    insertedId: insertedRow?.id ?? null,
    remainingToday: Math.max(0, DAILY_LIMIT - (sentToday + 1)),
  };
}

// Helper 4: Target Niche ke mutabiq Authentic Leads Generate Karna (Testing ke liye)
async function generateLeadsByNiche(niche = "AI & SaaS startups", count = 5) {
  const safeCount = Math.min(Math.max(Number(count) || 5, 1), 10);
  const prompt = `Generate ${safeCount} authentic, realistic B2B business prospects for "${niche}".
Use natural business/founder/contact emails (never use noreply@, press@, privacy@, legal@, abuse@, or example.com).
Return ONLY a raw JSON object in this exact format:
{
  "leads": [
    { "name": "Full Name", "email": "name@company.com", "company": "Company Name" }
  ]
}`;

  const raw = await callGroq(prompt, false);
  const parsed = parseJsonObject(raw);
  const list = Array.isArray(parsed.leads) ? parsed.leads : [];
  return list.filter((item) => item?.email && isAuthenticLeadEmail(item.email));
}

// Helper 5: Website aur uske Contact/About/Team pages se Authentic Emails Fetch Karna
async function crawlWebsiteForLeads(startUrl, maxPages = 5) {
  if (!startUrl || !/^https?:\/\//i.test(startUrl)) {
    throw new Error("Valid http/https URL is required");
  }

  if (isBlockedWebsiteUrl(startUrl)) {
    return [];
  }

  const parsedStart = new URL(startUrl);
  const origin = parsedStart.origin;
  const hostname = parsedStart.hostname.replace(/^www\./, "");

  const visited = new Set();
  const queue = [startUrl];
  const foundEmails = new Set();

  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  };

  while (queue.length > 0 && visited.size < maxPages) {
    const currentUrl = queue.shift();
    if (visited.has(currentUrl)) continue;
    visited.add(currentUrl);

    try {
      const res = await fetch(currentUrl, { headers });
      if (!res.ok) continue;

      const html = await res.text();

      const emailMatches = html.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
      for (const rawEmail of emailMatches) {
        const email = rawEmail.toLowerCase().trim();
        if (isAuthenticLeadEmail(email)) {
          foundEmails.add(email);
        }
      }

      const hrefMatches = [...html.matchAll(/href=["']([^"']+)["']/gi)];
      for (const match of hrefMatches) {
        const href = match[1];
        if (!href || href.startsWith("mailto:") || href.startsWith("tel:") || href.startsWith("#")) {
          continue;
        }
        try {
          const fullUrl = new URL(href, currentUrl);
          if (fullUrl.origin === origin) {
            const lowerPath = fullUrl.pathname.toLowerCase();
            if (
              lowerPath.includes("contact") ||
              lowerPath.includes("about") ||
              lowerPath.includes("team") ||
              lowerPath.includes("company") ||
              lowerPath.includes("support")
            ) {
              const cleanUrl = `${fullUrl.origin}${fullUrl.pathname}`;
              if (!visited.has(cleanUrl) && !queue.includes(cleanUrl)) {
                queue.push(cleanUrl);
              }
            }
          }
        } catch {
          // Invalid relative URL ignore karein
        }
      }
    } catch (err) {
      console.error(`Crawl error on ${currentUrl}:`, err.message);
    }
  }

  return [...foundEmails].map((email) => ({
    name: formatLeadNameFromEmail(email),
    email,
    company: hostname,
  }));
}

// Helper 6: Groq se Authentic Niche Websites Dhoondh kar Unse Leads Nikalna
async function discoverAndCrawlLeads(niche = "AI automation agencies", siteCount = 5, maxPagesPerSite = 4) {
  const safeSiteCount = Math.min(Math.max(Number(siteCount) || 5, 1), 10);
  const safeMaxPages = Math.min(Math.max(Number(maxPagesPerSite) || 4, 1), 6);

  const prompt = `List ${safeSiteCount} authentic, independent B2B agency or company websites for the niche: "${niche}".
STRICT RULES:
- Only return real independent agencies, studios, or B2B companies likely to have public business/team/contact emails.
- NEVER return freelance marketplaces, job boards, directories, or social networks (such as upwork.com, fiverr.com, freelancer.com, peopleperhour.com, 99designs.com, linkedin.com, wikipedia.org, example.com).
Return ONLY a raw JSON object in this exact format:
{
  "websites": [
    "https://example-agency.com"
  ]
}`;

  const raw = await callGroq(prompt, false);
  const parsed = parseJsonObject(raw);
  const rawUrls = Array.isArray(parsed.websites) ? parsed.websites : [];

  const validUrls = [
    ...new Set(
      rawUrls
        .map((u) => String(u || "").trim())
        .filter((u) => /^https?:\/\/[^ "]+$/i.test(u) && !isBlockedWebsiteUrl(u))
    ),
  ].slice(0, safeSiteCount);

  const allLeads = [];
  const seenEmails = new Set();
  const crawledSites = [];

  for (const siteUrl of validUrls) {
    try {
      const leads = await crawlWebsiteForLeads(siteUrl, safeMaxPages);
      crawledSites.push({ url: siteUrl, found: leads.length });

      for (const lead of leads) {
        const key = String(lead.email || "").toLowerCase().trim();
        if (key && isAuthenticLeadEmail(key) && !seenEmails.has(key)) {
          seenEmails.add(key);
          allLeads.push(lead);
        }
      }
    } catch (err) {
      crawledSites.push({ url: siteUrl, found: 0, error: err.message });
    }
  }

  return {
    niche,
    crawledSites,
    leads: allLeads,
  };
}

// Main Webhook Route
app.post("/webhook/ai-hub-lead-v2", async (req, res) => {
  try {
    const body = req.body.body || req.body;
    const { action } = body;

    // 1. Health Check
    if (action === "health_check") {
      return res.json({ status: "success", message: "AI Automation Hub Node.js Server Connected!" });
    }

    // 2. Single Lead & Email Outreach
    if (action === "new_lead" || action === "send_campaign") {
      if (!body.email) {
        return res.status(400).json({ status: "error", message: "Lead email is required" });
      }
      const result = await processAndEmailLead(body);
      return res.json(result);
    }

    // 2b. Batch Leads Outreach
    if (action === "batch_leads") {
      const leadsList = Array.isArray(body.leads) ? body.leads : [];
      if (!leadsList.length) {
        return res.status(400).json({ status: "error", message: "leads array is required" });
      }

      const results = [];
      for (const lead of leadsList) {
        if (!lead?.email) {
          results.push({ status: "skipped", reason: "Missing email" });
          continue;
        }
        const outcome = await processAndEmailLead(lead);
        results.push(outcome);
        if (outcome.status === "skipped" && String(outcome.reason).includes("Daily limit")) {
          break;
        }
      }

      const sentToday = await getTodaySentCount();
      return res.json({
        status: "completed",
        processed: results.length,
        sentThisRun: results.filter((r) => r.status === "sent").length,
        remainingToday: Math.max(0, DAILY_LIMIT - sentToday),
        results,
      });
    }

    // 3. Generate Sample Authentic Leads by Niche (Testing ke liye)
    if (action === "generate_leads") {
      const niche = body.niche || process.env.MY_SERVICES || "AI automation agencies";
      const count = body.count || 5;
      const autoSend = Boolean(body.auto_send);

      const generatedLeads = await generateLeadsByNiche(niche, count);

      if (!autoSend) {
        return res.json({ status: "success", count: generatedLeads.length, leads: generatedLeads });
      }

      const results = [];
      for (const lead of generatedLeads) {
        if (lead?.email) {
          const outcome = await processAndEmailLead(lead);
          results.push(outcome);
        }
      }
      return res.json({ status: "completed", generated: generatedLeads.length, results });
    }

    // 3b. Website se Khud Authentic Leads Crawl & Fetch Karna
    if (action === "crawl_website_leads") {
      const url = body.url;
      const maxPages = body.max_pages || 5;
      const autoSend = Boolean(body.auto_send);

      const leads = await crawlWebsiteForLeads(url, maxPages);

      if (!autoSend) {
        return res.json({
          status: "success",
          url,
          count: leads.length,
          leads,
        });
      }

      const results = [];
      for (const lead of leads) {
        const outcome = await processAndEmailLead(lead);
        results.push(outcome);
        if (outcome.status === "skipped" && String(outcome.reason).includes("Daily limit")) {
          break;
        }
      }

      const sentToday = await getTodaySentCount();
      return res.json({
        status: "completed",
        url,
        found: leads.length,
        sentThisRun: results.filter((r) => r.status === "sent").length,
        remainingToday: Math.max(0, DAILY_LIMIT - sentToday),
        results,
      });
    }

    // 3c. Groq Khud Authentic Websites Dhoonde aur Unse Leads Nikale
    if (action === "auto_discover_leads") {
      const niche = body.niche || process.env.MY_SERVICES || "AI automation and workflow agencies";
      const siteCount = body.site_count || 6;
      const maxPages = body.max_pages || 4;
      const autoSend = Boolean(body.auto_send);

      const discovered = await discoverAndCrawlLeads(niche, siteCount, maxPages);

      if (!autoSend) {
        return res.json({
          status: "success",
          niche: discovered.niche,
          crawledSites: discovered.crawledSites,
          count: discovered.leads.length,
          leads: discovered.leads,
        });
      }

      const results = [];
      for (const lead of discovered.leads) {
        const outcome = await processAndEmailLead(lead);
        results.push(outcome);
        if (outcome.status === "skipped" && String(outcome.reason).includes("Daily limit")) {
          break;
        }
      }

      const sentToday = await getTodaySentCount();
      return res.json({
        status: "completed",
        niche: discovered.niche,
        crawledSites: discovered.crawledSites,
        found: discovered.leads.length,
        sentThisRun: results.filter((r) => r.status === "sent").length,
        remainingToday: Math.max(0, DAILY_LIMIT - sentToday),
        results,
      });
    }

    // 4. AI Live Conversation
    if (action === "ai_conversation") {
      const userMsg = (body.message || body.user_message || "").trim();
      if (!userMsg) {
        return res.status(400).json({ status: "error", message: "Message is required" });
      }

      const replyText = await callGroq(
        `You are a helpful, clear AI assistant for AI Automation Hub offering: ${
          process.env.MY_SERVICES || "AI automation and workflow solutions"
        }. Answer concisely and helpfully.\n\nUser: ${userMsg}`,
        false
      );

      const { data: savedConv, error: convError } = await supabase
        .from("ai_conversations")
        .insert([
          {
            user_message: userMsg,
            ai_reply: replyText,
          },
        ])
        .select()
        .single();

      if (convError) {
        console.error("Supabase ai_conversations insert error:", convError);
      }

      return res.json({
        status: "success",
        reply: replyText,
        savedId: savedConv?.id ?? null,
      });
    }

    return res.status(400).json({ status: "error", message: `Unknown action: ${action}` });
  } catch (err) {
    console.error("Server Error:", err);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});