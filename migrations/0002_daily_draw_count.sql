-- Allow up to 5 drawings per artist per Asia/Dhaka day
ALTER TABLE artists ADD COLUMN daily_draw_count INTEGER NOT NULL DEFAULT 0;
UPDATE artists SET daily_draw_count = 1 WHERE last_drew_date IS NOT NULL AND daily_draw_count = 0;
