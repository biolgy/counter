-- Deletes one Session row; shared ancestor segments and append-only event rows remain intact for any forked children.
-- Binds: session_id.
DELETE FROM sessions WHERE session_id = ?;
