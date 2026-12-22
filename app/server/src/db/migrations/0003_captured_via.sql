-- Which agent connection sent a dump (null for the app and Shortcut). captured_from keeps its fixed set of channels.
ALTER TABLE dumps ADD COLUMN captured_via TEXT;
