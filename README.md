# XML Viewer and XML Explorer

Two tools in this folder, both running only on this computer:

- **XML Explorer** (`explorer/`): give it a folder of linked XML files (invoices,
  contracts, budgets, payments…). It loads them into SQL tables, finds how the files
  link to each other, and lets you drill from any record into what is inside it and
  what points at it. Start it with `explorer\start.cmd`.
- **XML Viewer** (`index.html`): open one XML file of any size as a tree, with search,
  tables and a formatted copy. Double-click it.

## XML Explorer

Double-click `explorer\start.cmd`. It opens http://127.0.0.1:3044 in your browser.
Type or browse to the folder that holds your XML files and click **Load folder**.
Needs Node.js 22.13 or newer, which has SQLite built in, so there is nothing to install.

What happens when a folder loads, in every file and at every depth:
- every element that repeats (an Invoice, its Lines, each Line's Taxes, …) becomes a
  table, one row per element, linked to the record it sits in. "Repeats" is checked in
  every record of the whole file: if any single parent holds two or more of an element,
  even one invoice in a million with two Discounts, it is a list for all records. The
  list header says what was found, such as "Up to 4 in one Invoice · checked in all
  30,000 Invoice records";
- everything else inside a record becomes columns: attributes (`@InvoiceNo`), single
  children (`Amount`), and nested single objects (`Customer/Address/City`);
- links between files are found by matching values: a column links to another table
  when most of its values appear in that table's unique column (`Payment.InvoiceRef` →
  `Invoice.InvoiceNo`). Strong matches are used straight away; matches that only work
  when case, spaces and dashes are ignored (`CC-007` and `cc007`), or where the names
  do not agree, wait under **Links** for you to accept or reject. You can also add a
  link yourself. Your choices are kept when the folder is loaded again.

Using it:
- the left side lists each file's tables with row counts; pick one to list its rows;
- search a list, sort by any column, and **Export to Excel**, with the columns of each
  row's parent records in front (a Tax row carries its Line and Invoice);
- click a row to open the record: its fields, what is inside it, the records it points
  at in other files and the records that point at it. Click any of those to keep
  drilling; the trail at the top takes you back. **Show XML** shows the record as
  written in the file, and **Export to Excel** on a record saves it with everything
  related, one sheet each;
- **Copy XML** and **Download XML** on a record give its full XML, formatted;
- **Export all** at the top saves the whole folder: **Everything to Excel** (a sheet per
  table plus Contents and Links sheets; each row carries its own id and its parent's id
  and name, so the sheets join back together) or **All files as one XML**;
- single nested objects inside a record (one Customer, its one Address) show as their
  own boxes on the record page; in lists and Excel they stay as columns;
- when two lookups find the same record (a Budget's CONTRACT_ID and CT_NUMBER both
  finding one Contract), it shows once, naming both fields; records pointing back are
  one list per table, each record once. Lookups that find different records (an invoice
  and the invoice it adjusts) stay separate;
- inside a record, a related list with exactly one entry (one Discount, the one Contract
  it points at) shows as a box with its fields; two or more show as a table;
- the search box at the top searches every table in every file (Ctrl+K);
- **Query** (the Query button at the top, or the top of the left side) has a builder, so you never need to know table names:
  pick a table from the list (shown by its own name, such as "Invoice · 30,000 rows"),
  tick its fields, add related tables (the record it sits in, what is inside it, what it
  looks up, what points at it), add conditions (is, contains, greater than, is empty…)
  and a sort. The SQL is written into the editor below as you pick, and can be changed
  by hand. It runs SQL over every table of every file. Tables are
  named `file__Element` (`invoices__Invoice`); every table has `_id` and `_parent` (the
  `_id` of the record it sits in). **Examples** has ready queries built from your own
  tables and links (records with their children, records across files, records with no
  match, counts). Results show in the same grid: a value that is a record key or a lookup
  opens that record on the right, and so does clicking a row, so you can keep drilling.
  Queries are read-only (only SELECT runs, on a read-only connection, stopped after two
  minutes). **Save** keeps a query for this folder; **Export to Excel** saves every row;
- the button at the top left hides or shows the tables (Ctrl+B), and the corner button
  on the list and on the record makes that pane fill the window; Esc goes back.

The tables are kept in `explorer\data\` (one SQLite file per folder), so opening the
same folder again is instant. When a file changes, the folder is loaded again.
The server listens on 127.0.0.1 only and refuses requests from other web sites; the
page has no access to the internet.

Tests: `node explorer/test/loader.test.mjs` and `node explorer/test/server.test.mjs`
(they build a synthetic linked folder with `explorer/test/make-linked.mjs`).

---

# XML Viewer

A single offline page for opening large XML files: tree, search, path queries,
tables built from the structure, a structure overview, and a formatted copy.

The file is read inside your browser on this computer. The page has no network
access at all (its Content-Security-Policy blocks every connection), so nothing
you open is uploaded anywhere.

## Use

1. Double-click `index.html` (Chrome or Edge).
2. Click **Open file**, or drop the XML file onto the page.

A 63 MB single-line file opens in about 3 seconds.

### Tree
- Click the arrow (or double-click a row) to open and close. Alt+click opens or closes everything inside.
- **Expand 1 / 2 / 3 / All / Collapse** set the whole tree to a level. All works on millions of nodes.
- Keyboard: arrows, Page Up/Down, Home/End, Enter to open and close.
- The right panel shows the selected node: path, attributes, value, and a formatted
  preview, with Copy path, Copy XML, **Save this part** and table buttons.

### Search (Ctrl+F)
- **Text**: finds the words anywhere in element names, attribute names, attribute values,
  text and comments. The **In:** menu limits where it looks. `Aa` matches case,
  `ab` matches whole words, `.*` treats the query as a regular expression.
  Text search reads the file as written, so `&amp;` is searched as `&amp;`.
- **Path**: XPath-style queries, for example
  - `//invoice` all invoices, at any depth (`invoice` alone means the same)
  - `/ledger/invoices/invoice[3]/amount`
  - `//invoice[@status="overdue" and amount > 99000]`
  - `//customer[contains(lower-case(name), "sons")]`
  - `//item[not(@id)]`, `//order[count(line) > 5]`, `//item[last()]`, `//price/@currency`

  Names without a prefix also match prefixed names (`item` finds `p:item`).
  Supported functions: contains, starts-with, ends-with, not, last, position, count,
  text, string, name, local-name, normalize-space, string-length, lower-case,
  upper-case, number.
- Enter or ↓ goes to the next match, Shift+Enter or ↑ to the previous one, F3 too.
  The **Results** tab lists every match. Click one to jump to it.

### Table
Pick any element whose children repeat (for example `<invoices>` holding thousands
of `<invoice>`). Each child becomes a row. The columns are found from the structure:
attributes (`@id`), simple child values (`amount`), values one level down
(`customer/name`), and child attributes (`customer/@code`). A repeating list inside a
row is shown as a count. Use the **Rows** menu to switch to another repeating element.
Filter rows by any text, and **Export CSV** to open the rows in Excel.

### Overview
Element and attribute counts, every distinct path with how often it appears, the
most used names, the biggest lists (each with a Table button), elements per level,
and any problems in the file with line numbers. Click any name or path to find it.

### Save formatted
Writes a pretty-printed copy of the whole file (2-space indent, UTF-8) to your
downloads folder as `<name>.formatted.xml`.

## Broken files
Mismatched or missing closing tags do not stop the viewer. Each one is listed in
the Overview with its line and column, the affected elements are marked
`unclosed` in the tree, and the formatted copy closes them.

## Limits
- Tested to about 100 MB. Very large files (several hundred MB) depend on the
  browser's memory; Chrome cannot hold a single text larger than about 500 MB.
- The XML is checked for structure, not against a schema or DTD. Entities other
  than the five standard ones and numeric ones are shown as written.

## Tests
```
node test/core.test.mjs          # parser, search, paths, formatting, tables
node test/core.test.mjs --big    # plus a synthetic 63 MB file, with timings
node test/make-sample.mjs sample.xml 63   # write a synthetic file to try
```
