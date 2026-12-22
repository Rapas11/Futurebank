-- Customer care upgrades: attachments, keyword assistant replies, human hand-off
-- and saved agent reply macros.

ALTER TABLE support_messages ADD COLUMN human_requested INTEGER NOT NULL DEFAULT 0;
ALTER TABLE support_messages ADD COLUMN attachment_name TEXT NOT NULL DEFAULT '';
ALTER TABLE support_messages ADD COLUMN attachment_mime TEXT NOT NULL DEFAULT '';
ALTER TABLE support_messages ADD COLUMN attachment_data TEXT NOT NULL DEFAULT '';

ALTER TABLE support_replies ADD COLUMN is_auto INTEGER NOT NULL DEFAULT 0;
ALTER TABLE support_replies ADD COLUMN attachment_name TEXT NOT NULL DEFAULT '';
ALTER TABLE support_replies ADD COLUMN attachment_mime TEXT NOT NULL DEFAULT '';
ALTER TABLE support_replies ADD COLUMN attachment_data TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS support_macros (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

INSERT INTO support_macros (title, body, created_at, updated_at)
SELECT 'Greeting', 'Hi there — thanks for reaching out to Futurebank Care. I am looking into this for you now.', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM support_macros);

INSERT INTO support_macros (title, body, created_at, updated_at)
SELECT 'Request details', 'Could you share the date, amount and reference for the transaction so I can look into it right away?', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM support_macros WHERE title = 'Request details');

INSERT INTO support_macros (title, body, created_at, updated_at)
SELECT 'Card frozen', 'I have placed a freeze on your card while we investigate. You can manage the card any time under Card in the app.', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM support_macros WHERE title = 'Card frozen');

INSERT INTO support_macros (title, body, created_at, updated_at)
SELECT 'Closing note', 'Everything is sorted. Thanks for your patience — feel free to reply here if you need anything else.', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM support_macros WHERE title = 'Closing note');
