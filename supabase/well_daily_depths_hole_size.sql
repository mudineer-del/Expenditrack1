-- OGDCL Invoice Tracker — hole and casing size per well per day
--
-- Run once in the Supabase SQL Editor (safe to re-run). Adds the hole or casing size in use on
-- each report date, shown next to the depth in the Daily Cost Log. Entered on the field entry
-- form; a DMR import leaves it untouched.

alter table public.well_daily_depths add column if not exists hole_casing_size text;
alter table public.well_daily_depths add column if not exists casing_size text;
