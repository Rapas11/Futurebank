import {
  ApiError,
  all,
  audit,
  cleanText,
  first,
  insertId,
  notify,
  run,
  supportApplyRead,
  supportJson,
  supportNow,
  supportUnread,
  markTyping,
  typingMapFor,
} from "./shared.js";

function repliesByTicket(rows) {
  const map = new Map();
  for (const reply of rows) {
    if (!map.has(reply.ticket_id)) map.set(reply.ticket_id, []);
    map.get(reply.ticket_id).push(reply);
  }
  return map;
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
  return ctx.json(200, {
    tickets,
    online: await ctx.supportAgentOnline(),
    unread,
  });
}

export async function customerSupportCreate(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const subject = cleanText(data.subject, "Subject", 100, true);
  const body = cleanText(data.body, "Message", 2000, true);
  const db = ctx.db;
  const messageId = await insertId(
    db,
    "INSERT INTO support_messages (user_id, subject, body, status, created_at) VALUES (?, ?, ?, 'open', ?)",
    [user.id, subject, body, supportNow()],
  );
  await notify(
    db, user.id, "Support request received",
    `We received "${subject}" and our support team will reply here.`,
    "support",
  );
  const row = await first(db, "SELECT * FROM support_messages WHERE id = ?", [messageId]);
  return ctx.json(201, { ticket: supportJson(row) });
}

export async function customerSupportReply(ctx, ticketId) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const body = cleanText(data.body, "Message", 2000, true);
  const db = ctx.db;
  const row = await first(
    db,
    "SELECT * FROM support_messages WHERE id = ? AND user_id = ?",
    [ticketId, user.id],
  );
  if (!row) throw new ApiError(404, "Ticket not found.");
  const now = supportNow();
  await run(
    db,
    "INSERT INTO support_replies (ticket_id, author, author_id, body, created_at) VALUES (?, 'customer', ?, ?, ?)",
    [ticketId, user.id, body, now],
  );
  await supportApplyRead(db, ticketId, "customer", data.through);
  await run(db, "UPDATE support_messages SET status = 'open' WHERE id = ?", [ticketId]);
  await audit(db, user.id, "replied to support", "support", ticketId, row.subject);
  const updated = await first(db, "SELECT * FROM support_messages WHERE id = ?", [ticketId]);
  const replies = await all(
    db,
    "SELECT * FROM support_replies WHERE ticket_id = ? ORDER BY id",
    [ticketId],
  );
  return ctx.json(201, { ticket: supportJson(updated, replies) });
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
  const reply = cleanText(data.reply, "Reply", 2000);
  const status = data.status === undefined ? "answered" : data.status;
  if (status !== "open" && status !== "answered" && status !== "closed") {
    throw new ApiError(400, "Invalid ticket status.");
  }
  if (!reply && status !== "closed") {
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
  if (reply) {
    await run(
      db,
      "INSERT INTO support_replies (ticket_id, author, author_id, body, created_at) " +
        "VALUES (?, 'support', ?, ?, ?)",
      [ticketId, admin.id, reply, now],
    );
    await notify(
      db, row.user_id, "Support replied",
      `"${row.subject}" has a reply from Futurebank support.`,
      "support",
    );
  }
  await audit(db, admin.id, "replied to support", "support", ticketId, row.subject);
  return ctx.json(200, { ok: true });
}

// Support threads should only show a typing flag while the other side is
// actually still typing. Expired rows are filtered by typingMapFor().
