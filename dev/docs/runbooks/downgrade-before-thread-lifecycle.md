# Downgrade below thread completion and snooze

Run a Harness build older than thread completion and snooze against a thread database that a newer build opened.
[ADR-0108](../adr/0108-complete-and-snooze-threads-without-archiving-them.md) describes the saved state.
An older build ignores it: completed and snoozed threads reappear in the sidebar, no deadline wakes a thread, and completion rules do not run.
The local user owns the database.

## Before you start

- Authorization from the database owner to change completion rules and threads.
- The `sqlite3` command and read access to the database file.
- The database path: `HARNESS_DATABASE`, or `~/.harness/threads.sqlite` by default.
- The newer server still running. Its browser is the only interface for these changes.

## Steps

1. In Settings > Threads, under Automatic completion, turn off the inactivity and merge rules and save.
2. List the projects with saved rules of their own:

   ```sh
   sqlite3 -readonly ~/.harness/threads.sqlite "SELECT substr(name, 12) FROM workspace_settings WHERE name GLOB 'completion:?*' AND json_type(value, '$.policy') = 'object'"
   ```

3. For each project, open it in Settings > Projects and turn off the same rules, or let it inherit the global ones.
4. List the snoozed threads:

   ```sh
   sqlite3 -readonly ~/.harness/threads.sqlite "SELECT id, title, archived_at IS NOT NULL AS archived FROM threads WHERE json_extract(lifecycle, '$.state') = 'Snoozed'"
   ```

5. Wake each unarchived thread from the Snoozed view. An archived thread keeps its snooze until someone unarchives it.
6. Stop the server, copy the database file, and start the older server and browser together.

## Verify

Before step 6, the query from step 4 lists only archived threads, and Preview in Automatic completion shows no thread to complete.
After it, the older build lists the completed threads among the active ones.

## Back out

Start the newer build. Threads still marked completed leave the active list again, except those that received input, a question or a failure in between.
A snooze left in place wakes at startup if its deadline has passed. Turn the rules on again by hand.
Neither direction restores a thread that a rule completed. Reopen it in the newer build.

## If it fails

| Symptom | Cause | Action |
| --- | --- | --- |
| A completed thread is hidden again after the upgrade | The older build kept its saved state | Reopen it from the Completed view |
| Archive completed fails with a request to update the server | The browser is newer than the server | Load the browser build that ships with that server |
