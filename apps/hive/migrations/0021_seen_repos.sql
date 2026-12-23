-- 0021: seen repos. A repo becomes known the first time something writes about it (a factory record, an agent's
-- episode, a fact in repo:<key>, a curator's approve or move there); it is indexed only once registered by path or URL.
-- A seen row has no local_path, clone_url or token; registered_at is when it was first seen.
alter table repos drop constraint repos_source_check;
alter table repos add constraint repos_source_check check (source in ('path', 'url', 'seen'));
alter table repos add column seen_via text check (seen_via in ('asf', 'agent', 'fact', 'curator'));
