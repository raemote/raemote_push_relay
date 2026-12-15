-- Rename the paid plan from premium to pro in existing databases.
UPDATE accounts SET plan = 'pro' WHERE plan = 'premium';
