# Roll back before thread requests

Return to a Harness build older than [thread requests](../adr/0107-coordinate-independent-threads-through-requests.md) after a newer build used the thread database.
Recording the first request is a one-way boundary. The only supported rollback after it restores a backup taken before it.
The local user owns the database.

An older build must not open a database that holds thread requests:

- It does not know `ThreadRequested`, `ThreadRequestProgress`, `ThreadNotificationSkipped` and `ThreadRequestClosed`. It cannot decode a sender history that holds one, so that thread does not open. The same applies to `ThreadNoticeQueued` and `ThreadNoticeRead` in the history of a thread that received a [notice](../adr/0130-send-one-way-notices-between-threads.md). A build that knows requests but not notices has this limit too.
- It opens a recipient history but ignores the `origin` of `InputQueued`. It shows agent input as if the user typed it and can run queued agent input with user authority.

## Before you start

- Authorization from the database owner to replace the thread database.
- The `sqlite3` command and write access to the database directory.
- The database path: `HARNESS_DATABASE`, or `~/.harness/threads.sqlite` by default.
- Enough free space for a copy of the database and its `threads.sqlite.attachments` directory.

## Steps

### Back up before the first use

Do this before you start the newer build for the first time. Collaboration between threads is on by default, so any thread can record the first request.

1. Stop the older server. `threads.sqlite.server.json` must be absent.
2. Copy the database and its attachments:

   ```sh
   sqlite3 ~/.harness/threads.sqlite ".backup '$HOME/.harness/threads.before-requests.sqlite'"
   cp -R ~/.harness/threads.sqlite.attachments ~/.harness/threads.before-requests.sqlite.attachments
   ```

   Skip the second command if the attachments directory does not exist.

3. Check the copy. The first command prints `ok` and the second prints `0`:

   ```sh
   sqlite3 ~/.harness/threads.before-requests.sqlite "PRAGMA integrity_check"
   sqlite3 ~/.harness/threads.before-requests.sqlite "SELECT COUNT(*) FROM thread_events WHERE json_valid(payload) AND (json_extract(payload, '$._tag') IN ('ThreadRequested', 'ThreadRequestProgress', 'ThreadNotificationSkipped', 'ThreadRequestClosed', 'ThreadNoticeQueued', 'ThreadNoticeRead') OR json_extract(payload, '$.origin') IS NOT NULL)"
   ```

### Drain requests

Do this in the newer build before you stop it. Draining stops agent work in progress. It does not make the database readable by an older build.

1. If you need the results of open requests, wait for them to finish and for each sender to receive its outcomes. Step 2 drops an outcome that its sender did not accept yet.
2. In Settings > Threads, turn off **Let agents work with other threads**. The server closes the remaining requests as unavailable and withdraws the agent input that no run accepted. It wakes no sender for these outcomes. Accepted work continues.
3. Let the runs that agent input started finish, or stop them.
4. Confirm that no request is open. The command prints `0`:

   ```sh
   sqlite3 ~/.harness/threads.sqlite "SELECT COUNT(*) FROM thread_events r WHERE json_valid(r.payload) AND json_extract(r.payload, '$._tag') = 'ThreadRequested' AND NOT EXISTS (SELECT 1 FROM thread_events c WHERE c.thread_id = r.thread_id AND json_valid(c.payload) AND json_extract(c.payload, '$._tag') = 'ThreadRequestClosed' AND json_extract(c.payload, '$.request') = json_extract(r.payload, '$.request'))"
   ```

5. Confirm that no agent input is queued. The command prints `0`:

   ```sh
   sqlite3 ~/.harness/threads.sqlite "SELECT COUNT(*) FROM thread_events q WHERE json_valid(q.payload) AND json_extract(q.payload, '$._tag') = 'InputQueued' AND json_extract(q.payload, '$.origin') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM thread_events s WHERE s.thread_id = q.thread_id AND json_valid(s.payload) AND json_extract(s.payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn') AND json_extract(s.payload, '$.inputId') = json_extract(q.payload, '$.inputId'))"
   ```

### Restore

1. Stop the server. `threads.sqlite.server.json` must be absent.
2. Run the count from step 3 of the backup against `~/.harness/threads.sqlite`. If it prints `0`, no request and no notice was ever recorded: keep the database, skip steps 3 and 4, and start the older build.
3. Move the current database aside, with its `-wal` and `-shm` files and its attachments directory if they exist. Keep them together under one new name.
4. Copy the backup and its attachments back to the original paths.
5. Start the older build.

## Verify

The older build lists the threads of the backup, opens one, and accepts a new message in it.

## Back out

Stop the older build, move its database aside, and restore the files from step 3 of the restore. Start the newer build. Work done in the older build stays in the other database, and nothing merges the two.

## If it fails

| Symptom | Cause | Action |
| --- | --- | --- |
| No backup from before the first request exists | The boundary was crossed without a copy | Stay on the newer build with collaboration turned off |
| The older build lists a thread but cannot open it | The database holds request events | Stop the older build at once and restore the backup |
| A request stays open after collaboration is off | Its sender history cannot be read or its thread is busy | Check the server log for the sender, stop its run, and repeat the check |
| Worktrees exist that no restored thread uses | Threads started after the backup created them | Review each with `git worktree list` and keep any uncommitted work |
