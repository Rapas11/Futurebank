-- Add plan icon metadata and seed additional real investment products.
ALTER TABLE investment_plans ADD COLUMN icon TEXT NOT NULL DEFAULT 'trend';

INSERT INTO investment_plans
    (name, tagline, invest_cents, payout_cents, term_days, accent, icon, enabled, sort_order, created_at, updated_at)
SELECT 'Real Estate Trust',
       'A property-backed portfolio with a five-times payout after 45 days.',
       250000, 1250000, 45, 'blue', 'building', 1, 30,
       '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM investment_plans WHERE name = 'Real Estate Trust');

INSERT INTO investment_plans
    (name, tagline, invest_cents, payout_cents, term_days, accent, icon, enabled, sort_order, created_at, updated_at)
SELECT 'Tech Stocks Portfolio',
       'A focused basket of leading technology companies over 90 days.',
       500000, 2500000, 90, 'violet', 'chart', 1, 40,
       '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM investment_plans WHERE name = 'Tech Stocks Portfolio');

INSERT INTO investment_plans
    (name, tagline, invest_cents, payout_cents, term_days, accent, icon, enabled, sort_order, created_at, updated_at)
SELECT 'Crypto Growth Fund',
       'A diversified digital-asset fund with a five-times payout after 30 days.',
       150000, 750000, 30, 'amber', 'coins', 1, 50,
       '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM investment_plans WHERE name = 'Crypto Growth Fund');

INSERT INTO investment_plans
    (name, tagline, invest_cents, payout_cents, term_days, accent, icon, enabled, sort_order, created_at, updated_at)
SELECT 'Balanced Income Fund',
       'A steadier allocation across income assets over 120 days.',
       2000000, 8000000, 120, 'slate', 'pie', 1, 60,
       '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM investment_plans WHERE name = 'Balanced Income Fund');
