import {
  ApiError,
  all,
  audit,
  cleanFaqTranslations,
  cleanInt,
  cleanSupportCategory,
  cleanText,
  faqJson,
  first,
  insertId,
  isoNow,
  notify,
  run,
  supportApplyRead,
  supportJson,
  supportNow,
  supportUnread,
  markTyping,
  typingMapFor,
} from "./shared.js";

function parseFaqTranslations(row) {
  try {
    const parsed = JSON.parse((row && row.translations) || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function boolField(value, label) {
  if (typeof value !== "boolean") throw new ApiError(400, `${label} must be true or false.`);
  return value;
}

function faqFields(data, existing = null) {
  const category = cleanSupportCategory(
    "category" in data ? data.category : existing ? existing.category : "other",
    "other",
  );
  const popular = "popular" in data
    ? boolField(data.popular, "Popular")
    : existing ? Boolean(existing.popular) : false;
  const sortOrder = "sortOrder" in data
    ? cleanInt(data.sortOrder, "Sort order", 0, 9999)
    : existing ? Number(existing.sort_order) : 100;
  const enabled = "enabled" in data
    ? boolField(data.enabled, "Enabled")
    : existing ? Boolean(existing.enabled) : true;
  let translations;
  if (existing && !("translations" in data)) {
    translations = cleanFaqTranslations(parseFaqTranslations(existing));
  } else {
    const incoming = data.translations;
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
      throw new ApiError(400, "Add the question and answer in every language.");
    }
    const merged = existing ? { ...parseFaqTranslations(existing), ...incoming } : incoming;
    translations = cleanFaqTranslations(merged);
  }
  return { category, popular, sortOrder, enabled, translations };
}

function repliesByTicket(rows) {
  const map = new Map();
  for (const reply of rows) {
    if (!map.has(reply.ticket_id)) map.set(reply.ticket_id, []);
    map.get(reply.ticket_id).push(reply);
  }
  return map;
}

const ATTACHMENT_MAX_BYTES = 1_500_000;
const ATTACHMENT_MIMES = ["image/jpeg", "image/png", "image/webp", "application/pdf"];

function cleanAttachment(data) {
  const raw = data && data.attachment;
  if (raw === undefined || raw === null || raw === "") {
    return { name: "", mime: "", data: "" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "Choose a file to attach.");
  }
  const name = cleanText(raw.name || "attachment", "File name", 120);
  const mime = cleanText(raw.mime || "", "File type", 80).toLowerCase();
  if (!ATTACHMENT_MIMES.includes(mime)) {
    throw new ApiError(400, "Attach a JPEG, PNG, WebP image or PDF file.");
  }
  const value = String(raw.data || "");
  const match = value.match(/^data:[^;]+;base64,([A-Za-z0-9+/=\s]+)$/);
  const encoded = (match ? match[1] : value).replace(/\s+/g, "");
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new ApiError(400, "The attachment could not be read.");
  }
  let bytes;
  try {
    const binary = atob(encoded);
    bytes = binary.length;
  } catch {
    throw new ApiError(400, "The attachment could not be read.");
  }
  if (!bytes) throw new ApiError(400, "The attachment is empty.");
  if (bytes > ATTACHMENT_MAX_BYTES) throw new ApiError(413, "Attachments must be smaller than 1.5 MB.");
  return { name, mime, data: encoded };
}

function macroJson(row) {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function faqTranslations(row) {
  try {
    const parsed = JSON.parse((row && row.translations) || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const BOT_KEYWORDS = [
  { words: ["pending", "still pending", "transfer pending"], faq: "Why is my transfer still pending?" },
  { words: ["deposit", "clear", "clearing", "check deposit"], faq: "How long do deposits take to clear?" },
  { words: ["password", "pin", "reset"], faq: "How do I reset my password or PIN?" },
  { words: ["wrong person", "wrong recipient", "sent to wrong"], faq: "What if I sent money to the wrong person?" },
  { words: ["freeze", "unfreeze", "frozen"], faq: "How do I freeze or unfreeze my card?" },
  { words: ["declined", "card declined"], faq: "Why was my card declined?" },
  { words: ["lost card", "replace", "replacement"], faq: "How do I replace a lost card?" },
  { words: ["phone number", "address", "contact details"], faq: "How do I update my phone number or address?" },
  { words: ["statement", "download", "csv"], faq: "How do I download a statement?" },
  { words: ["open another", "new account", "open account"], faq: "How do I open another account?" },
  { words: ["loan", "loan payment", "repay"], faq: "When is my next loan payment due?" },
  { words: ["scheduled", "cancel payment", "bill payment"], faq: "Can I change or cancel a scheduled bill payment?" },
  { words: ["fraud", "unrecognised", "unrecognized", "don't recognise", "do not recognise"], faq: "What should I do if I see a payment I do not recognise?" },
  { words: ["futurebank", "what is futurebank"], faq: "What is Futurebank?" },
];

async function findAutoReply(db, text) {
  const lower = String(text || "").toLowerCase();
  if (!lower.trim()) return null;
  const faqs = await all(db, "SELECT * FROM support_faqs WHERE enabled = 1 ORDER BY popular DESC, sort_order ASC, id ASC");
  const rows = faqs.map((row) => ({ row, tr: faqTranslations(row) })).filter((item) => item.tr.en && item.tr.en.a);
  for (const rule of BOT_KEYWORDS) {
    if (!rule.words.some((word) => lower.includes(word))) continue;
    const match = rows.find((item) => String(item.tr.en.q || "").toLowerCase() === rule.faq.toLowerCase());
    if (match) return match.tr.en.a;
  }
  let best = null;
  let bestScore = 0;
  for (const item of rows) {
    const q = String(item.tr.en.q || "").toLowerCase();
    const tokens = q.replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 4);
    let score = 0;
    for (const token of tokens) if (lower.includes(token)) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = item.tr.en.a;
    }
  }
  return bestScore >= 2 ? best : null;
}

async function addAutoReply(db, ticketId, body) {
  if (!body) return false;
  await run(
    db,
    "INSERT INTO support_replies (ticket_id, author, author_id, body, is_auto, created_at) " +
      "VALUES (?, 'support', NULL, ?, 1, ?)",
    [ticketId, body, supportNow()],
  );
  return true;
}

export async function customerSupportList(ctx) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const rows = await all(
    db,
    "SELECT * FROM support_messages WHERE user_id = ? " +
      "ORDER BY CASE status WHEN 'closed' THEN 1 ELSE 0 END, created_at DESC, id DESC",
    [user.id],
  );
  const replies = await all(
    db,
    "SELECT r.* FROM support_replies r JOIN support_messages s ON s.id = r.ticket_id " +
      "WHERE s.user_id = ? ORDER BY r.id",
    [user.id],
  );
  const map = repliesByTicket(replies);
  const typingMap = await typingMapFor(db);
  const tickets = [];
  let unread = 0;
  for (const row of rows) {
    const payload = supportJson(row, map.get(row.id) || [], typingMap);
    payload.unread = supportUnread(row, payload, "customer");
    unread += payload.unread;
    tickets.push(payload);
  }
  const faqs = await all(
    db,
    "SELECT * FROM support_faqs WHERE enabled = 1 " +
      "ORDER BY popular DESC, sort_order ASC, id ASC",
  );
  return ctx.json(200, {
    tickets,
    online: await ctx.supportAgentOnline(),
    unread,
    faqs: faqs.map(faqJson),
  });
}

export async function customerSupportCreate(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const subject = cleanText(data.subject, "Subject", 100, true);
  const body = cleanText(data.body ?? "", "Message", 2000, false);
  const attachment = cleanAttachment(data);
  if (!body && !attachment.data) throw new ApiError(400, "Message is required.");
  const category = cleanSupportCategory(data.category, "other");
  const human = data.human === true;
  const db = ctx.db;
  const messageId = await insertId(
    db,
    "INSERT INTO support_messages (user_id, subject, body, category, status, human_requested, " +
      "attachment_name, attachment_mime, attachment_data, created_at) " +
      "VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)",
    [
      user.id, subject, body || "Attachment", category, human ? 1 : 0,
      attachment.name, attachment.mime, attachment.data, supportNow(),
    ],
  );
  await notify(
    db, user.id, "Support request received",
    `We received "${subject}" and our support team will reply here.`,
    "support",
  );
  if (!human) {
    const answer = await findAutoReply(db, `${subject} ${body}`);
    await addAutoReply(db, messageId, answer);
  }
  const row = await first(db, "SELECT * FROM support_messages WHERE id = ?", [messageId]);
  const replies = await all(db, "SELECT * FROM support_replies WHERE ticket_id = ? ORDER BY id", [messageId]);
  return ctx.json(201, { ticket: supportJson(row, replies) });
}

export async function customerSupportReply(ctx, ticketId) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const body = cleanText(data.body ?? "", "Message", 2000, false);
  const attachment = cleanAttachment(data);
  if (!body && !attachment.data) throw new ApiError(400, "Message is required.");
  const db = ctx.db;
  const row = await first(
    db,
    "SELECT * FROM support_messages WHERE id = ? AND user_id = ?",
    [ticketId, user.id],
  );
  if (!row) throw new ApiError(404, "Ticket not found.");
  const now = supportNow();
  const human = data.human === true || Boolean(row.human_requested);
  await run(
    db,
    "INSERT INTO support_replies (ticket_id, author, author_id, body, attachment_name, " +
      "attachment_mime, attachment_data, created_at) VALUES (?, 'customer', ?, ?, ?, ?, ?, ?)",
    [ticketId, user.id, body || "Attachment", attachment.name, attachment.mime, attachment.data, now],
  );
  await supportApplyRead(db, ticketId, "customer", data.through);
  await run(
    db,
    "UPDATE support_messages SET status = 'open', human_requested = CASE WHEN ? THEN 1 ELSE human_requested END WHERE id = ?",
    [human ? 1 : 0, ticketId],
  );
  if (!human) {
    const answer = await findAutoReply(db, body);
    await addAutoReply(db, ticketId, answer);
  }
  await audit(db, user.id, "replied to support", "support", ticketId, row.subject);
  const updated = await first(db, "SELECT * FROM support_messages WHERE id = ?", [ticketId]);
  const replies = await all(
    db,
    "SELECT * FROM support_replies WHERE ticket_id = ? ORDER BY id",
    [ticketId],
  );
  return ctx.json(201, { ticket: supportJson(updated, replies) });
}

export async function customerSupportHandoff(ctx, ticketId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(
    db,
    "SELECT * FROM support_messages WHERE id = ? AND user_id = ?",
    [ticketId, user.id],
  );
  if (!row) throw new ApiError(404, "Ticket not found.");
  if (!row.human_requested) {
    await run(db, "UPDATE support_messages SET human_requested = 1, status = 'open' WHERE id = ?", [ticketId]);
    await addAutoReply(
      db, ticketId,
      "You are now connected with our customer care team. A specialist will join this chat shortly.",
    );
    await audit(db, user.id, "requested a support specialist", "support", ticketId, row.subject);
  }
  const updated = await first(db, "SELECT * FROM support_messages WHERE id = ?", [ticketId]);
  const replies = await all(db, "SELECT * FROM support_replies WHERE ticket_id = ? ORDER BY id", [ticketId]);
  return ctx.json(200, { ticket: supportJson(updated, replies) });
}

export async function customerSupportRead(ctx, ticketId) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const db = ctx.db;
  const row = await first(
    db,
    "SELECT id FROM support_messages WHERE id = ? AND user_id = ?",
    [ticketId, user.id],
  );
  if (!row) throw new ApiError(404, "Ticket not found.");
  const marker = await supportApplyRead(db, ticketId, "customer", data.through);
  return ctx.json(200, { ok: true, readAt: marker });
}

export async function customerSupportTyping(ctx, ticketId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(
    db,
    "SELECT id FROM support_messages WHERE id = ? AND user_id = ?",
    [ticketId, user.id],
  );
  if (!row) throw new ApiError(404, "Ticket not found.");
  await markTyping(db, ticketId, "customer");
  return ctx.json(200, { ok: true });
}

export async function adminSupportList(ctx) {
  await ctx.requireUser("admin");
  const db = ctx.db;
  const rows = await all(
    db,
    "SELECT s.*, u.name AS owner_name, u.email AS owner_email FROM support_messages s " +
      "JOIN users u ON u.id = s.user_id ORDER BY " +
      "CASE s.status WHEN 'open' THEN 0 ELSE 1 END, s.created_at DESC",
  );
  const replies = await all(db, "SELECT * FROM support_replies ORDER BY id");
  const map = repliesByTicket(replies);
  const typingMap = await typingMapFor(db);
  const tickets = [];
  let unread = 0;
  for (const row of rows) {
    const payload = supportJson(row, map.get(row.id) || [], typingMap);
    payload.unread = supportUnread(row, payload, "admin");
    unread += payload.unread;
    tickets.push(payload);
  }
  return ctx.json(200, { tickets, unread });
}

export async function adminSupportRead(ctx, ticketId) {
  await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const db = ctx.db;
  const row = await first(db, "SELECT id FROM support_messages WHERE id = ?", [ticketId]);
  if (!row) throw new ApiError(404, "Ticket not found.");
  const marker = await supportApplyRead(db, ticketId, "support", data.through);
  return ctx.json(200, { ok: true, readAt: marker });
}

export async function adminSupportTyping(ctx, ticketId) {
  await ctx.requireUser("admin");
  const db = ctx.db;
  const row = await first(db, "SELECT id FROM support_messages WHERE id = ?", [ticketId]);
  if (!row) throw new ApiError(404, "Ticket not found.");
  await markTyping(db, ticketId, "support");
  return ctx.json(200, { ok: true });
}

export async function adminSupportReply(ctx, ticketId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const reply = cleanText(data.reply ?? "", "Reply", 2000);
  const attachment = cleanAttachment(data);
  const status = data.status === undefined ? "answered" : data.status;
  if (status !== "open" && status !== "answered" && status !== "closed") {
    throw new ApiError(400, "Invalid ticket status.");
  }
  if (!reply && !attachment.data && status !== "closed") {
    throw new ApiError(400, "Write a reply before sending.");
  }
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM support_messages WHERE id = ?", [ticketId]);
  if (!row) throw new ApiError(404, "Ticket not found.");
  const now = supportNow();
  const finalReply = reply || row.reply;
  await run(
    db,
    "UPDATE support_messages SET reply = ?, status = ?, replied_at = ? WHERE id = ?",
    [finalReply, status, now, ticketId],
  );
  await supportApplyRead(db, ticketId, "support", data.through);
  if (reply || attachment.data) {
    await run(
      db,
      "INSERT INTO support_replies (ticket_id, author, author_id, body, attachment_name, " +
        "attachment_mime, attachment_data, created_at) VALUES (?, 'support', ?, ?, ?, ?, ?, ?)",
      [ticketId, admin.id, reply || "Attachment", attachment.name, attachment.mime, attachment.data, now],
    );
    await notify(
      db, row.user_id, "Support replied",
      `"${row.subject}" has a reply from Futurebank support.`,
      "support",
    );
  }
  await audit(db, admin.id, "replied to support", "support", ticketId, row.subject);
  const updated = await first(db, "SELECT * FROM support_messages WHERE id = ?", [ticketId]);
  const replies = await all(db, "SELECT * FROM support_replies WHERE ticket_id = ? ORDER BY id", [ticketId]);
  return ctx.json(200, { ok: true, ticket: supportJson(updated, replies) });
}

export async function adminFaqList(ctx) {
  await ctx.requireUser("admin");
  const rows = await all(
    ctx.db,
    "SELECT * FROM support_faqs ORDER BY popular DESC, sort_order ASC, id ASC",
  );
  return ctx.json(200, { faqs: rows.map(faqJson) });
}

export async function adminFaqCreate(ctx) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const fields = faqFields(data);
  const db = ctx.db;
  const now = isoNow();
  const id = await insertId(
    db,
    "INSERT INTO support_faqs (category, popular, sort_order, translations, enabled, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      fields.category,
      fields.popular ? 1 : 0,
      fields.sortOrder,
      JSON.stringify(fields.translations),
      fields.enabled ? 1 : 0,
      now,
      now,
    ],
  );
  await audit(
    db, admin.id, "created FAQ", "faq", id,
    fields.translations.en.q.slice(0, 80),
  );
  const row = await first(db, "SELECT * FROM support_faqs WHERE id = ?", [id]);
  return ctx.json(201, { faq: faqJson(row) });
}

export async function adminFaqUpdate(ctx, faqId) {
  const admin = await ctx.requireUser("admin");
  const db = ctx.db;
  const existing = await first(db, "SELECT * FROM support_faqs WHERE id = ?", [faqId]);
  if (!existing) throw new ApiError(404, "FAQ not found.");
  const data = await ctx.readJson();
  const fields = faqFields(data, existing);
  await run(
    db,
    "UPDATE support_faqs SET category = ?, popular = ?, sort_order = ?, translations = ?, " +
      "enabled = ?, updated_at = ? WHERE id = ?",
    [
      fields.category,
      fields.popular ? 1 : 0,
      fields.sortOrder,
      JSON.stringify(fields.translations),
      fields.enabled ? 1 : 0,
      isoNow(),
      faqId,
    ],
  );
  await audit(
    db, admin.id, "updated FAQ", "faq", faqId,
    fields.translations.en.q.slice(0, 80),
  );
  const row = await first(db, "SELECT * FROM support_faqs WHERE id = ?", [faqId]);
  return ctx.json(200, { faq: faqJson(row) });
}

export async function adminFaqDelete(ctx, faqId) {
  const admin = await ctx.requireUser("admin");
  const db = ctx.db;
  const existing = await first(db, "SELECT * FROM support_faqs WHERE id = ?", [faqId]);
  if (!existing) throw new ApiError(404, "FAQ not found.");
  await run(db, "DELETE FROM support_faqs WHERE id = ?", [faqId]);
  await audit(db, admin.id, "deleted FAQ", "faq", faqId, String(existing.translations || "").slice(0, 80));
  return ctx.json(200, { ok: true });
}


export async function adminSupportMacros(ctx) {
  await ctx.requireUser("admin");
  const rows = await all(ctx.db, "SELECT * FROM support_macros ORDER BY id");
  return ctx.json(200, { macros: rows.map(macroJson) });
}

export async function adminSupportMacroCreate(ctx) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const title = cleanText(data.title, "Title", 80, true);
  const body = cleanText(data.body, "Reply text", 2000, true);
  const now = isoNow();
  const id = await insertId(
    ctx.db,
    "INSERT INTO support_macros (title, body, created_at, updated_at) VALUES (?, ?, ?, ?)",
    [title, body, now, now],
  );
  await audit(ctx.db, admin.id, "created support macro", "support_macro", id, title);
  const row = await first(ctx.db, "SELECT * FROM support_macros WHERE id = ?", [id]);
  return ctx.json(201, { macro: macroJson(row) });
}

export async function adminSupportMacroUpdate(ctx, macroId) {
  const admin = await ctx.requireUser("admin");
  const db = ctx.db;
  const existing = await first(db, "SELECT * FROM support_macros WHERE id = ?", [macroId]);
  if (!existing) throw new ApiError(404, "Saved reply not found.");
  const data = await ctx.readJson();
  const title = cleanText("title" in data ? data.title : existing.title, "Title", 80, true);
  const body = cleanText("body" in data ? data.body : existing.body, "Reply text", 2000, true);
  const now = isoNow();
  await run(db, "UPDATE support_macros SET title = ?, body = ?, updated_at = ? WHERE id = ?", [title, body, now, macroId]);
  await audit(db, admin.id, "updated support macro", "support_macro", macroId, title);
  const row = await first(db, "SELECT * FROM support_macros WHERE id = ?", [macroId]);
  return ctx.json(200, { macro: macroJson(row) });
}

export async function adminSupportMacroDelete(ctx, macroId) {
  const admin = await ctx.requireUser("admin");
  const db = ctx.db;
  const existing = await first(db, "SELECT * FROM support_macros WHERE id = ?", [macroId]);
  if (!existing) throw new ApiError(404, "Saved reply not found.");
  await run(db, "DELETE FROM support_macros WHERE id = ?", [macroId]);
  await audit(db, admin.id, "deleted support macro", "support_macro", macroId, existing.title);
  return ctx.json(200, { ok: true });
}

// Support threads should only show a typing flag while the other side is
// actually still typing. Expired rows are filtered by typingMapFor().

