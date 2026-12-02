# makefun-tiny-spreadsheet

A tiny spreadsheet formula evaluator, built for the make.fun bounty
[Tiny Spreadsheet](https://make.fun/bounty/tiny-spreadsheet-01-run-20261201).

`main.ts` (Node 22, no dependencies) reads each workbook at
`/input/<id>/workbook.txt`, evaluates every formula cell under make.fun's
formula subset (references and ranges, arithmetic, comparison, IF, SUM,
AVERAGE, MIN, MAX, COUNT, VLOOKUP, INDEX, MATCH, CONCAT, LEFT, RIGHT, LEN,
DATE/YEAR/MONTH/DAY over Excel date serials, the stated coercions and error
codes, and `#CIRC!` for cells on a circular reference), and writes the
answers to `/output/<id>/values.txt`.

Verified locally against the kit's practice set and against freshly
generated instances from the kit's own generator.

License: MIT.
