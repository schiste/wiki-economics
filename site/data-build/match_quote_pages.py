#!/usr/bin/env python3
"""Find the Wikidata item of Wikiquote pages that are not linked to one.

A quote page is usually named after the person or subject it quotes, so it gets
the item of the Wikipedia article with the same title: in its own language, or
otherwise in English. Runs on Toolforge, next to the database replicas, and
replaces one table for all editions:

    match_quote_pages.py config/wiki-lifecycle.json data/article-topics/2024-07
"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sys

# The site release this runs from is checked file by file, so nothing may be added to it.
sys.dont_write_bytecode = True
from wikidata_items import items_of, query  # noqa: E402

TABLE = "matched-quote-pages.tsv"
# Toolforge allows ten connections; the other jobs need some of them.
EDITIONS_AT_ONCE = 5

UNLINKED = """select page_id, page_title from page
  left join page_props on pp_page = page_id and pp_propname = 'wikibase_item'
  where page_namespace = 0 and page_is_redirect = 0 and pp_page is null;"""


def matched_pages(wiki: str, wikipedias: set[str], run=query) -> list[str]:
    pages = {title: page for page, title in run(wiki, UNLINKED)}
    found: dict[str, str] = {}
    for wikipedia in dict.fromkeys([wiki.removesuffix("quote"), "enwiki"]):
        if wikipedia in wikipedias:
            found |= items_of(wikipedia, [title for title in pages if title not in found], run)
    return [f"{wiki}\t{pages[title]}\t{item}" for title, item in found.items() if title in pages]


def replace_table(path: Path, rows: list[str]) -> None:
    """A table that lost half of its rows points at a failed query, not at half the pages being linked."""
    previous = len(path.read_text().splitlines()) if path.exists() else 0
    if not rows or len(rows) * 2 < previous:
        raise SystemExit(f"Only {len(rows)} matched pages, there were {previous}; keeping the previous table")
    draft = path.with_name(f".{path.name}.{os.getpid()}")
    draft.write_text("\n".join(sorted(rows)) + "\n")
    draft.replace(path)


def main() -> None:
    wikis = json.loads(Path(sys.argv[1]).read_text())["wikis"]
    editions = sorted(wiki for wiki in wikis if wiki.endswith("wikiquote"))
    wikipedias = {wiki for wiki in wikis if wiki.endswith("wiki")}
    with ThreadPoolExecutor(EDITIONS_AT_ONCE) as pool:
        found = list(pool.map(lambda wiki: matched_pages(wiki, wikipedias), editions))
    rows = [row for edition in found for row in edition]
    replace_table(Path(sys.argv[2]) / TABLE, rows)
    print(f"{len(rows)} Wikiquote pages matched in {sum(map(bool, found))} of {len(editions)} editions")


if __name__ == "__main__":
    main()
