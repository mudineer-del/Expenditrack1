-- OGDCL Invoice Tracker — mud system and mud SG per well milestone
--
-- Run once in the Supabase SQL Editor (safe to re-run). Adds the mud system and mud specific
-- gravity in use at each Well Data milestone, entered in the Well Data row form.

alter table public.well_milestones add column if not exists mud_system text;
alter table public.well_milestones add column if not exists mud_sg numeric;
