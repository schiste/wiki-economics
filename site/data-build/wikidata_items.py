"""Wikidata items of articles, from the database replicas on Toolforge."""
from pathlib import Path
import subprocess

BATCH = 500
# A title can be a redirect to the article.
ITEMS = """select named.page_title, pp_value from page named
  left join redirect on rd_from = named.page_id and rd_namespace = 0 and coalesce(rd_interwiki, '') = ''
  left join page target on target.page_namespace = 0 and target.page_title = rd_title
  join page_props on pp_page = coalesce(target.page_id, named.page_id) and pp_propname = 'wikibase_item'
  where named.page_namespace = 0 and named.page_title in ({titles});"""


def query(wiki: str, sql: str) -> list[list[str]]:
    command = ["mariadb", f"--defaults-file={Path.home()}/replica.my.cnf", "--batch", "--raw", "--skip-column-names",
               "--default-character-set=utf8mb4", "-h", f"{wiki}.analytics.db.svc.wikimedia.cloud", f"{wiki}_p"]
    result = subprocess.run(command, input=sql.encode(), stdout=subprocess.PIPE, check=True, timeout=900)
    return [line.split("\t") for line in result.stdout.decode().split("\n") if line]


def quoted(title: str) -> str:
    return "'" + title.replace("\\", "\\\\").replace("'", "''") + "'"


def items_of(wiki: str, titles: list[str], run=query) -> dict[str, str]:
    """The item of every article with one of these titles."""
    batches = [titles[start:start + BATCH] for start in range(0, len(titles), BATCH)]
    sql = "".join(ITEMS.format(titles=", ".join(map(quoted, batch))) for batch in batches)
    return {title: item.removeprefix("Q") for title, item in run(wiki, sql)} if sql else {}
