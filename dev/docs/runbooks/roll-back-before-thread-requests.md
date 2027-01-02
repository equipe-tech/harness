# Roll back before thread requests, notices, room posts or captains

Return to a Harness build older than [thread requests](../adr/0107-coordinate-independent-threads-through-requests.md), [thread notices](../adr/0130-send-one-way-notices-between-threads.md), [room posts](../adr/0137-share-a-room-between-the-threads-of-a-group.md) or [captains](../adr/0138-give-each-project-a-captain.md) after a newer build used the thread database.
The first request, notice or `RoomPostsRead` event that the older build cannot read is a one-way boundary. The only supported rollback after it restores a backup taken before it. A [captain](#captains) is not such a boundary: only its own thread stops working.
The local user owns the database.

A build that supports notices but not rooms can use a database that has rooms until a thread records `RoomPostsRead`. After that it cannot open that thread. Turning off the room does not remove the event. The room triggers still run on writes by an older build.

A build that supports requests but not notices reads a database with requests. It cannot open a thread that holds `ThreadNoticeQueued`, `ThreadNoticeRead` or `RoomPostsRead`.

A build that supports rooms but not captains can use the database. It cannot open, run or continue the thread of a captain, and it sends no standing orders. Its other threads work.

A build older than requests must not open a database that holds requests, notices or reads of room posts:

- It does not know `ThreadRequested`, `ThreadRequestProgress`, `ThreadNotificationSkipped` and `ThreadRequestClosed`. It cannot decode a sender history that holds one, so that thread does not open. The same applies to the two notice events and `RoomPostsRead`.
- It opens a recipient history but ignores the `origin` of `InputQueued`. It shows agent input as if the user typed it and can run queued agent input with user authority.

## Before you start

- Authorization from the database owner to replace the thread database.
- The `sqlite3` command and write access to the database directory.
- The database path: `HARNESS_DATABASE`, or `~/.harness/threads.sqlite` by default.
- Whether the older build supports thread requests, notices, room posts, room watches and captains. This decides which compatibility check to run.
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

3. Check the copy. It prints `ok`:

   ```sh
   sqlite3 ~/.harness/threads.before-requests.sqlite "PRAGMA integrity_check"
   ```

4. Run the [compatibility check](#check-compatibility) of the older build against `~/.harness/threads.before-requests.sqlite`. It prints `0`.

### Check compatibility

Set `DATABASE` to the file to check. Run the room watch check first, then the event check for the build that you return to. Each applicable check must print `0`. The count of [captains](#captains) is the exception.

If the older build does not support room watches, check the saved waits of the newer build:

```sh
sqlite3 "$DATABASE" "SELECT COUNT(*) FROM background_waits WHERE json_extract(watch, '$.target.kind') = 'room'"
```

If the backup predates the table or its `watch` column, skip this check. A single pending room watch prevents the older server from decoding the list of watches at startup. It retries that read, so other watches do not resume either. Even a met watch prevents reading the waits of its thread until the row is gone. The report in a past `InputQueued` event is not a barrier: a build that understands room posts ignores the extra field.

If the count is positive, stay on the newer build. Cancel active room watches in the environment panel or let them end. Let any queued follow-ups finish and do not start new watches. Stop the server and repeat the check. Do not delete wait rows by hand. A build that supports room posts needs no further event check.

- The older build supports notices but not rooms:

  ```sh
  sqlite3 "$DATABASE" "SELECT COUNT(*) FROM thread_events WHERE json_valid(payload) AND json_extract(payload, '$._tag') = 'RoomPostsRead'"
  ```

- The older build supports requests but not notices:

  ```sh
  sqlite3 "$DATABASE" "SELECT COUNT(*) FROM thread_events WHERE json_valid(payload) AND json_extract(payload, '$._tag') IN ('ThreadNoticeQueued', 'ThreadNoticeRead', 'RoomPostsRead')"
  ```

- The older build supports neither:

  ```sh
  sqlite3 "$DATABASE" "SELECT COUNT(*) FROM thread_events WHERE json_valid(payload) AND (json_extract(payload, '$._tag') IN ('ThreadRequested', 'ThreadRequestProgress', 'ThreadNotificationSkipped', 'ThreadRequestClosed', 'ThreadNoticeQueued', 'ThreadNoticeRead', 'RoomPostsRead') OR json_extract(payload, '$.origin') IS NOT NULL)"
  ```

### Captains

The history of a captain starts with `CaptainAppointed`. If the older build does not support captains, count the threads that it cannot open:

```sh
sqlite3 "$DATABASE" "SELECT COUNT(*) FROM thread_events WHERE sequence = 1 AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'CaptainAppointed' ELSE 0 END"
```

If the count is positive, first use the newer build to stop the run of each captain, cancel its requests and watches, and discard its queued messages. The older build cannot deliver anything to that thread.

The older build lists a captain but cannot open it. It can mark it completed after inactivity. Reopen it after the upgrade. Do not archive it there, because that ends the appointment for good.

### Drain requests

Skip this if the older build supports requests. Otherwise do it in the newer build before you stop it. Draining stops agent work in progress. It does not make the database readable by an older build.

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
2. Run the [compatibility check](#check-compatibility) of the older build against `~/.harness/threads.sqlite`. If every applicable check prints `0`, keep the database, skip steps 3 and 4, and start the older build.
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
| No backup that passes the check exists | The boundary was crossed without a copy | Stay on the newer build with collaboration turned off |
| The older build lists a thread but cannot open it | The database holds events that the build does not know | Stop the older build at once and restore the backup |
| A request stays open after collaboration is off | Its sender history cannot be read or its thread is busy | Check the server log for the sender, stop its run, and repeat the check |
| Worktrees exist that no restored thread uses | Threads started after the backup created them | Review each with `git worktree list` and keep any uncommitted work |
| The dialog keeps saying "This thread changed. Review it and confirm again." | An old client omits the room from the confirmation for the last thread of a group whose room has posts. The server returns `DeletionChanged` each time and deletes nothing | Reload the page or update the app, review the room loss and confirm again. To keep the room, archive the thread instead |
| Ungrouping, moving or removing the last thread fails with `InvalidSettings` | The client cannot confirm loss of the room log | Reload the page or update the app and confirm again |
| A room has no group | An older build ended the group without deleting the room | Leave it in place. Newer builds ignore it. For optional cleanup, follow the steps below |

### Rooms without a group

List the room ID, project, group ID and post count:

```sh
sqlite3 "$DATABASE" "SELECT r.id, r.project, r.group_id, (SELECT COUNT(*) FROM room_posts p WHERE p.room = r.id) FROM rooms r WHERE NOT EXISTS (SELECT 1 FROM threads t WHERE t.coordinator IS NULL AND json_valid(t.thread_group) AND json_extract(t.thread_group, '$.id') = r.group_id)"
```

If the owner authorizes deleting a room and its posts, stop the server, make a fresh backup and repeat the query. If the room is still listed, replace `...` with its ID and run `DELETE FROM rooms WHERE id = '...';` in that database. The triggers delete its log. Repeat the query to verify the room is gone before restarting the server.
