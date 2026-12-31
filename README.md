<p align="center">
  <img src="build/icon.png" width="96" alt="">
</p>

# Hedgerow

[![CI](https://github.com/nalyDzzz/hedgerow/actions/workflows/ci.yml/badge.svg)](https://github.com/nalyDzzz/hedgerow/actions/workflows/ci.yml)

An open-source desktop SQL client for Windows, macOS and Linux. No paid tier, no locked features.

A hedgerow is a row of shrubs that divides fields. A database table is rows and fields.

![Hedgerow showing query results, with a JSON value opened beside the grid](docs/screenshot-light.png)

The project is early: MySQL works today, and the driver layer is built so PostgreSQL, SQLite and others can
be added without touching the UI.

## What works

- Saved connections, with passwords encrypted by the operating system's keychain
- Encrypted connections, on by default. A connection can also verify who the server is, against the public
  certificate authorities or a certificate file of your own, as hosted databases need
- A schema tree: databases, tables, views, columns and keys, and each database's stored procedures,
  functions, triggers and events. Type in the box above it (Ctrl+P, ⌘P on a Mac) to narrow it to the tables
  and stored programs whose names hold what you typed, and open one with the arrow keys and Enter
- Change a stored procedure, function, trigger or event: double-click it in the tree, and a tab opens with
  the statements that make it again as it is. MySQL cannot change one in place, so the tab drops it and
  makes it again, with the name in full so that it lands where it was. A comment above says what else to
  know first, such as a definer this user cannot make it for, or an sql_mode other than the connection's.
  Right-click a procedure or a function to run it: a tab opens with a call that has the name of each
  parameter where its value goes, and fails until values are put in. Drop asks first, as it does for a table
- A SQL editor with MySQL syntax, schema-aware autocomplete and multiple tabs. After `JOIN`, autocomplete offers
  whole joins made from the foreign keys of the tables already named, such as
  `customers c ON c.id = o.customer_id`, with an alias when the statement gives its tables aliases. After `ON` it
  offers the condition alone, and after `GROUP BY` in a query that adds rows up, the columns of the select list
  that still have to be grouped
- Query tabs that outlast the app: close Hedgerow, or let it restart for an update, and the tabs come back with
  their SQL and row limit, on the same connections and databases. Results are not kept, nor the values given
  for parameters, and a tab that comes back has run nothing. A tab on a connection that was deleted does not
  come back
- Run the statement under the cursor, the selection, or the whole tab; stop a running statement, or close its
  tab, which stops it and runs nothing after it. The definition of a stored procedure, function, trigger or
  event runs as one statement, with or without a `DELIMITER` line
- A history of what was run on each connection: search it (Ctrl+Alt+E, ⌘⌥E on a Mac, or **History** above
  the editor) and put a statement back into the tab, or open it in a new one in the database it ran in. Only the
  SQL is kept, on this computer, with when it ran, how long it took and whether it failed; results never are.
  It is saved a quarter of a second's worth of statements at a time, so a long Run all does not wait on the disk.
  A statement run again moves to the top instead of being listed twice. Each connection keeps its newest 5,000
  statements, the history can be cleared, and a connection can be set to keep none. What you type or edit and
  run is recorded. Opening a table or using the Commit and Rollback buttons adds no history entry.
  Statements keep their parameters such as `${customer}`. The values you supply stay out of history.
  A statement that carries a password, such as `CREATE USER … IDENTIFIED BY '…'`, is left out entirely.
  The word in a string or a comment does not count. Explain Analyze runs a statement, so history includes
  it with a label. A plain Explain runs nothing and leaves no entry
- Explain a statement: how MySQL will run it, as a tree of steps with the table and index each one reads, the
  rows and cost it expects, and a warning on a full table scan, a join without an index, a filesort or a
  temporary table. Explain Analyze (MySQL 8.0.18 and later) runs the statement and shows how each step really
  went beside what was expected, and asks first when the statement does more than read. The plan goes beside
  the results instead of replacing them, and MySQL's own answer is a click away
- A question before a statement that would change every row of a table: an `UPDATE` or `DELETE` with no
  `WHERE`, or with one that holds for every row such as `WHERE 1`, and a `TRUNCATE` typed by hand. It names
  the table, and Cancel has the focus. Run all asks once, about each statement it would stop at, and then
  runs all of them or none. A `WHERE` in a comment or a string does not count
- Parameters in a query, written `${name}`. Before it runs, a window asks for a value for each and shows the
  statement that will run. A value goes in as text, quoted for you, as a number, or as SQL, such as `NOW()`.
  What you type is taken for a number when it reads as one, except with a leading zero: `007` stays text
  unless Number is picked. Text is written the way the tab's own session reads a backslash. If the tab needs
  a new session, it opens one before asking for values.
  The values a tab last ran with are offered again, so another id is one value and Enter, and the editor keeps
  the parameters. Run all asks once for the batch, and Explain and Explain Analyze ask as Run does. A `${...}` in
  a string, a quoted name or a comment is left as it is
- A mark on a tab that has a transaction open, with Commit and Rollback beside it, and a question before closing
  it rolls the transaction back
- Manual commit mode for a tab, from a switch on its toolbar: what changes data stays in a transaction until you
  press Commit or Rollback. Every session the tab opens is put in that mode first, and one that cannot be is not
  used. Auto-commit is not turned back on while a transaction is open, since that would commit it. The mode is
  not kept when the app quits
- A results grid that stays fast on large results, with resizable columns and keyboard navigation
- Hide, move and pin the columns of a result. **Columns** above the grid (Ctrl+F12 in the grid, ⌘F12 on a Mac)
  lists them all: clear a column's box to hide it, drag it or press Alt and an arrow (⌥ on a Mac) to move it,
  pin it so that it stays at the left while the rest scroll, or type part of its name and press Enter to go to
  it. A header can be dragged to move its column, and right-clicked to hide or pin it. Only the grid changes:
  the statement and the rows stay as they were. The arrow keys, a selection, copying and the search in loaded
  rows go by the columns on show, in the order they are drawn. A table keeps how its columns were arranged
  while it is filtered, ordered or paged, and when it is opened again, until Hedgerow closes. A query keeps it
  in its tab for as long as it returns the same columns
- Select a block of cells by dragging, with Shift and a click or the arrow keys, whole rows from their
  numbers, or whole columns with Ctrl+click on a header (⌘-click on a Mac). Ctrl+C copies the block as
  tab-separated text, which pastes into a spreadsheet in the same shape. **Copy as** in the right-click menu
  writes it as CSV, a Markdown table, JSON, `INSERT` statements or a `WHERE` clause that finds the same
  rows. The SQL reads the same however the session that runs it treats a backslash, and the start of a
  binary value that was not loaded whole is never passed off as the whole value
- Export a result to a file with **Export** above the grid: CSV, JSON, a Markdown table or `INSERT`
  statements, written exactly as **Copy as** writes them, with every column in the order of the result. In CSV
  a NULL is an empty field and empty text is `""`. In JSON a decimal or a large integer is a number with every
  digit, and a JSON column's document is part of the file instead of a string. The file has the rows that were
  loaded, and before you choose where to save it Hedgerow says what it leaves out: rows past the row limit or
  on other pages, the rest of a binary value longer than was loaded, and changes not saved
- Import a CSV file on a writable connection. Right-click a database in the tree to make a new table,
  or right-click an existing table to add rows. Import commits on a separate session. Rolling back a tab's
  transaction leaves the imported rows in place. The preview lets you change the encoding, delimiter,
  quote character, header row and text for NULL. Hedgerow matches columns by name. For a new table it
  suggests a type based on every value and shows the `CREATE TABLE` statement as you make changes. The
  rows go in, a thousand at a time, inside one transaction: a row the table refuses, or Stop, leaves the
  table as it was and drops a table made for the import, and the window names the line and the reason. A
  MyISAM table cannot take rows back, and the window says so first. Hedgerow reads a file whole, up to
  100 MB
- The count, sum, average, lowest and highest of the selected cells, in the bar above the grid. Decimals and
  large integers are added up digit by digit, so the sum is exact to the last place. NULLs and values that
  are not numbers are counted apart, and a click on a figure copies it. Only the rows that were loaded are
  counted, and the bar says so when the selection runs into rows that were not
- Pages for a result longer than the row limit: step to the next page or back, or count the rows and go to
  the last. Each page runs the query again and the editor's statement is left as it is. Only a `SELECT`
  gets pages, and not one that sets variables, writes a file or takes a named lock, since running it again
  must not change anything. A function of your database's own that writes cannot be told apart, so a query
  that calls one would run it again. A table sorted by a column is also sorted by its key, so that a row
  cannot move from one page to another; a query of your own needs an `ORDER BY` that does the same
- A value panel that formats JSON, including JSON stored in text columns, without altering numbers.
  Double-click a cell of a JSON column to edit it there, indented and in the same colors
- A record view for tables too wide to read across: the selected row as a list of fields, each name beside
  its value, in the order the grid draws the columns. Ctrl+Shift+Enter in the grid opens it (⌘⇧Enter on a
  Mac), and pressed again inside it closes it. Up and Down go to the row before or after, and the grid follows.
  Tab moves through the fields. You can edit the same fields as in the grid, including long values that
  need more room. On a read-only connection you can still browse and copy fields
- Edit cells, add rows and delete rows in the results grid. Changes are staged, you see the exact SQL before
  it runs, and a save is one transaction that takes effect only if every statement changes exactly one row.
  While the tab has a transaction open, or is in manual commit mode, a save goes into that transaction instead
  and is not committed: the grid says so until you commit, and says when it was rolled back.
  A new row sets only the cells you fill in, and leaves the rest to the table's defaults. Tables whose
  engine cannot undo a change, such as MyISAM, are read-only in the grid
- Create a table or change one without writing the statement by hand: columns, the primary key, indexes and
  foreign keys. Right-click a table or a database in the tree. The exact statement is shown as you edit, and
  anything that would lose data is called out before it runs. A change to a table is one statement wherever
  MySQL allows it, so it happens whole or not at all. Rename, empty and drop a table from the same menu
- A diagram of a database's tables and the foreign keys between them: right-click a database in the tree and
  choose **Show diagram**, or a table for it and the tables it is linked to. Each table is a box of its
  columns with the primary key marked, and each foreign key an arrow to the table it points at, dashed when the
  key accepts NULL. Drag the boxes, scroll to zoom, and double-click a table to add the tables it is linked to.
  A database of more than 60 tables starts from the table with the most links. **Export** copies the diagram
  as Mermaid, which GitHub draws in a README or an issue, or as a picture, and saves it as PNG or SVG
- Filter and sort a table without rewriting the query: type a condition and an order above the grid, click a
  column header, or right-click a cell to keep or leave out its value. The database does the filtering, and
  the editor shows the statement that ran
- Follow a foreign key from a cell. Right-click a value of a key, such as the `customer_id` of an order, and
  choose **Go to customers row**, or Ctrl+click it (⌘-click on a Mac): a tab opens on that table, filtered to
  the row it points at. **Rows that point here** goes the other way, from any row to the rows of each table whose
  key points at it, such as the orders of a customer. A key of several columns filters on all of them, and the
  filter is the table's own, so it can be changed or cleared above the grid
- Search the rows a query returned, and order them by clicking a column header. Both work on the rows that
  were loaded, without asking the database again, and say so
- A color per connection that tints the window, so production never looks like local
- Read-only connections, for a database that must not change by mistake. The grid and record view disable
  editing. The tree disables New table, Modify table, Rename, Import CSV, Truncate and Drop and says why
  when you point at them. Sessions open read-only, so the server refuses a statement that writes and says the
  connection is read-only. What MySQL would let past that is not sent: a statement that turns it off, such as
  `START TRANSACTION READ WRITE`, a prepared statement, or one that acts on the server itself, such as
  `SET GLOBAL`, `KILL` or `FLUSH`. MySQL does not explain a statement that writes in a read-only session, even
  without running it, so Explain works there only for one that reads. There is nothing to commit, so there is no
  manual commit mode either. The title bar and the connection's tabs show a lock. A stored procedure can still
  start a read-write transaction of its own, so for a guarantee, also connect as a user that may only read
- A notice when a newer version is out. On Windows, and from the AppImage on Linux, it downloads the
  update, checks it, and installs it when you say so
- Light and dark themes, and on [Omarchy](https://omarchy.org) the desktop's own: its colors, corners and
  font, changing when it does

Values are shown exactly as stored: large integers and decimals keep every digit, and dates are not
shifted into your timezone.

![The same table in the dark theme, in a connection marked red](docs/screenshot-dark.png)

Each connection has a color. This one is marked red, so there is no mistaking it for a local database.

## Get it

On Linux and macOS, this installs the latest version. Run it again to update.

```sh
curl -fsSL https://raw.githubusercontent.com/nalyDzzz/hedgerow/main/install.sh | sh
```

It picks the file for your system, checks it against the checksum published with the release, and tells you how to
remove Hedgerow again:

- **Omarchy and Arch Linux:** installs the package with `pacman`, which asks for your password.
- **Other Linux:** puts the AppImage in `~/.local/bin/hedgerow` and adds Hedgerow to the app launcher. An AppImage
  needs FUSE 2. Where that is missing, the script installs it with `apt`, `dnf` or `zypper`, which asks for your
  password.
- **macOS:** puts Hedgerow in `/Applications`. macOS does not block an app that was downloaded this way, so
  the extra step below is not needed. [Read the script](install.sh) first if you would rather know what it does.

### Download it yourself

Each version is on the [releases page](https://github.com/nalyDzzz/hedgerow/releases/latest).

| System | File to download |
| --- | --- |
| Windows | `Hedgerow-…-win-x64.exe` |
| macOS, Apple silicon | `Hedgerow-…-mac-arm64.dmg` |
| macOS, Intel | `Hedgerow-…-mac-x64.dmg` |
| Omarchy, Arch Linux | `Hedgerow-…-linux-x64.pacman` |
| Other Linux | `Hedgerow-…-linux-x86_64.AppImage` |

The builds are not code-signed yet ([#7](https://github.com/nalyDzzz/hedgerow/issues/7)), so each system
asks for one extra step the first time:

- **Windows:** SmartScreen says it protected your PC. Choose **More info**, then **Run anyway**.
- **macOS:** the first launch is blocked. Open **System Settings → Privacy & Security** and choose
  **Open Anyway**. If that button does not appear, run
  `xattr -dr com.apple.quarantine /Applications/Hedgerow.app` in Terminal.
- **Omarchy and Arch Linux:** install the package with `sudo pacman -U` and the path to the file. Hedgerow is
  then in the app launcher, and `hedgerow` starts it from a terminal. `sudo pacman -R hedgerow` removes it.
- **Other Linux:** make the file executable with `chmod +x`, then run it. Ubuntu 23.10 and later do not let an
  AppImage use Chromium's sandbox, so there Hedgerow runs without it. If it stops with a sandbox error all the
  same, start it with `--no-sandbox`.

Each release lists SHA-256 checksums in `SHA256SUMS.txt`.

### On Omarchy and other Linux desktops

On Omarchy, Hedgerow takes on the theme: its colors, how round Hyprland draws windows, and the font picked with
`omarchy font set`. It follows a change to any of them while it runs. A color that would be hard to read on the
theme's background is made lighter or darker until it is not. Two things stay Hedgerow's own: the color of a
connection, and the colors that warn. The button in the top right corner goes from **Match Omarchy** to
Hedgerow's own light and dark themes and back.

Passwords are encrypted with a key kept in the system's keyring, on Hyprland, Sway and other window managers
as on GNOME: GNOME Keyring, KeePassXC or anything else that offers the Secret Service. On KDE it is KWallet.
With none of them running, a password is held until Hedgerow closes, and the window for a connection says so.
To pick the storage yourself, start Hedgerow with Chromium's `--password-store`.

### Updates

Hedgerow tells you when a newer version is out. Nothing is downloaded or installed until you choose it.

- **Windows and the AppImage:** **Download and install** fetches the new version and checks it against the
  SHA-256 checksum published with the release. Then **Restart now** closes Hedgerow, installs the update and
  opens it again, or **Later** installs it the next time you close Hedgerow. Your saved connections are kept,
  and so are your open tabs and their SQL. Results are not, and the notice says what else a restart would lose,
  such as changes in the grid that are not saved.
- **macOS:** the notice hands the new `.dmg` to your browser, and you replace the app yourself. Installing
  from inside the app waits for a signed build
  ([#28](https://github.com/nalyDzzz/hedgerow/issues/28)).
- **The package for Arch Linux:** the notice hands the new package to your browser, and `sudo pacman -U` installs
  it over the old one.
- A copy that was not put in place by the installer, such as an unpacked folder on Windows or an AppImage in
  a folder you cannot write to, also gets the download through the browser.

To find out about a new version, Hedgerow asks GitHub which release is the latest. That request names the
app and nothing else: no version, no system, nothing about you or your databases. You can turn the check off
where it is shown, by clicking the version number in the bottom right corner.

Downloading an update is two more requests, made only once you choose **Download and install**: one for the
release's checksums and one for the installer for your system. Like any download, they show GitHub which
files were asked for, and so which version is being fetched and which system it is for. They carry nothing
else: the same three headers as the check, with no version of the copy that is running and nothing about you
or your databases.

## Run it from source

You need [Node.js](https://nodejs.org) 24 and [pnpm](https://pnpm.io). The repository pins its pnpm version
in `package.json`, and pnpm switches to it by itself.

```sh
pnpm install
pnpm dev
```

`pnpm dev` opens the app with hot reload. `pnpm build` produces the production bundle in `out/`, and
`pnpm start` runs that bundle.

### A database to try it on

```sh
docker run -d --name hedgerow-mysql-dev -e MYSQL_ROOT_PASSWORD=devpass -p 127.0.0.1:3307:3306 mysql:8.4
docker exec -i hedgerow-mysql-dev mysql -uroot -pdevpass < dev/sample-data.sql
```

Then add a connection to `127.0.0.1`, port `3307`, user `root`, password `devpass`. The sample data is a
small shop: customers, products and 2,500 orders with JSON columns, two stored procedures, a function,
a trigger and an event that is switched off.

### Build an installer

```sh
pnpm dist
```

This builds an installer for the operating system you run it on and puts it in `dist/`: an `.exe` setup on
Windows, a `.dmg` on macOS, an AppImage and a pacman package on Linux. The package takes `bsdtar`, which Arch
has and Ubuntu has in `libarchive-tools`. `pnpm package` builds the app unpacked instead, which is
quicker when you only want to try the packaged build.

`pnpm smoke` then starts the packaged app and checks that it works. CI does this on all three systems for
every change. It also runs `install.sh` with the new installers on Linux and macOS, and on a bare Arch Linux with
`scripts/check-arch-package.sh`.

### Making a release

Set the version in `package.json`, merge that, then push a tag with the same number. For version 1.2.3:

```sh
git tag v1.2.3
git push origin v1.2.3
```

CI builds and tests the installers and attaches them to a draft release. It stops if the tag and the version
in `package.json` differ. Read the draft, edit its notes, and publish it from the releases page.

## Roadmap

Planned, roughly in this order:

- PostgreSQL ([#3](https://github.com/nalyDzzz/hedgerow/issues/3)) and SQLite
  ([#4](https://github.com/nalyDzzz/hedgerow/issues/4)) drivers
- Export every row of a result, not only the rows that were loaded
  ([#72](https://github.com/nalyDzzz/hedgerow/issues/72))
- Connections through an SSH tunnel ([#6](https://github.com/nalyDzzz/hedgerow/issues/6))
- Signed installers ([#7](https://github.com/nalyDzzz/hedgerow/issues/7)), and with them installing an
  update without leaving the app on macOS ([#28](https://github.com/nalyDzzz/hedgerow/issues/28))
- Optional AI help that uses your own Claude or Codex account
  ([#9](https://github.com/nalyDzzz/hedgerow/issues/9))

If you would like to take one of these on, say so on its issue first so the work is not done twice.

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to set up,
what to check before opening a pull request, and what reviewers look for. To report a security problem, see
[SECURITY.md](SECURITY.md).

## Checks

```sh
pnpm typecheck
pnpm test
```

The driver tests run against a real server and are skipped unless you point them at one:

```sh
TEST_MYSQL_PORT=3307 TEST_MYSQL_PASSWORD=devpass pnpm test
```

## How it is put together

The app is [Electron](https://www.electronjs.org) with TypeScript throughout.

| Folder | What lives there |
| --- | --- |
| `src/shared` | Types shared by every process: the driver contract and the API the UI calls |
| `src/drivers` | One folder per database. Plain Node code, no Electron |
| `src/main` | The main process: window, saved connections, tabs and history, the files you save and open, and the bridge to the drivers |
| `src/preload` | Exposes the API to the UI as `window.api` |
| `src/renderer` | The UI: React, Tailwind, CodeMirror, TanStack Table |
| `build` | The icon artwork (`icon.svg`, and `icon-small.svg` for tiny sizes) and the icon files made from it |

After changing the icon artwork, run `pnpm icons` to regenerate the `.ico` and `.png` files, those in `build/icons`
among them.

Database connections live in a separate process (`src/main/driver-host.ts`), so a slow query or a huge
result never freezes the window. The UI has no direct access to Node or to passwords.

## Adding a database

1. Add the id to `DriverId` and `DRIVER_INFO` in `src/shared/driver.ts`.
2. Implement the `Driver` interface from that file in `src/drivers/<id>/index.ts`. `src/drivers/mysql` is the
   reference.
3. Register it in `src/drivers/index.ts`.

A driver returns plain data only: strings, numbers, `null`, and a small summary object for binary values.
Return anything that would lose precision as a string.

A driver also writes every statement the app generates, because each database quotes names and values its
own way, and it decides which results can be edited. It reads the statements a person runs before they are
sent, too, to say which would change every row of a table, to find their parameters and write values in for
them, and to say which carry a password, which the history leaves out. It opens a session read-only when the
connection is, and refuses before sending the statements its database would let past that. It commits, rolls
back and turns auto-commit off and on when asked, and a save made while a transaction is open goes into it
without committing it. `src/drivers/mysql/sql.ts` is where MySQL's statements for rows are put together,
including the rows a file adds to a table, and `src/drivers/mysql/ddl.ts` reads a table's definition and
writes the statements that change one. Plans are the driver's too: `src/drivers/mysql/explain.ts` reads
MySQL's answer to `EXPLAIN` into the small plan type the UI shows, so the UI never reads a database's own format.

## License

Copyright (C) 2026 the Hedgerow contributors.

Licensed under the [GNU General Public License, version 3](LICENSE). You are free to use, study, change and
share this program. If you distribute it, changed or not, you must do so under the same license and make the
source available. It comes with no warranty.
