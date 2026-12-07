# Downgrade below code mode only

Run a Harness build older than the removal of the direct tool mode against a thread database that a newer build opened.
The newer thread catalog drops the `tool_mode` column of `threads` when it opens the database, as [ADR-0014](../adr/0014-work-through-code-mode.md#later-decision) records.
An older build selects and inserts that column, so it cannot create or resume threads until the column returns.
The local user owns the database.

## Before you start

- Authorization from the database owner to change the thread database.
- The `sqlite3` command and write access to the database file.
- The database path: `HARNESS_DATABASE`, or `~/.harness/threads.sqlite` by default.
- No running Harness server for that database. `threads.sqlite.server.json` must be absent.

## Steps

1. Stop the server with Ctrl-C in its terminal.
2. Copy the database file, for example to `threads.sqlite.before-downgrade`.
3. Confirm that the column is absent. The command prints nothing:

   ```sh
   sqlite3 ~/.harness/threads.sqlite "SELECT name FROM pragma_table_info('threads') WHERE name = 'tool_mode'"
   ```

4. Add the column back with the code mode value for every thread:

   ```sh
   sqlite3 ~/.harness/threads.sqlite "ALTER TABLE threads ADD COLUMN tool_mode TEXT NOT NULL DEFAULT 'code'"
   ```

5. Start the older build with `harness server`.

## Verify

The query from step 3 prints `tool_mode`. The older build lists the saved threads, resumes one, and creates a new thread.

## Back out

Start a build with code mode only. Its catalog drops the column again when it opens the database. Threads that the older build created keep their history and continue in code mode.

## If it fails

| Symptom | Cause | Action |
| --- | --- | --- |
| `database is locked` | A server or CLI still holds the database | Stop the process that `threads.sqlite.server.json` names and repeat step 4 |
| `duplicate column name: tool_mode` | The column already exists | Skip step 4 and start the older build |
| The older build fails with `NOT NULL constraint failed: threads.tool_mode` | Step 4 did not run on this database | Check `HARNESS_DATABASE` and repeat step 4 on that file |
