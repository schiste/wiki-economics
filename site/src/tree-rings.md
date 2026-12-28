---
title: How to read a tree
toc: false
---

<link rel="stylesheet" href="./experiments.css">

```js
import {themeTable, treeExample} from "./components/tree-guide.js"
```

# How to read a tree

On the [experiments page](/experiments), every Wikipedia is drawn as a tree trunk cut open. The rings show how much its articles were edited each year, and the shape shows what those edits were about.

<section class="experiment tree-guide">

```js
display(treeExample())
```

<ol>
  <li><strong>One ring is one year.</strong> The oldest year, 2001 at the earliest, is in the middle and the latest is at the bark. A wide ring means many edits that year. Two shades alternate only to tell the years apart.</li>
  <li><strong>One direction is one theme.</strong> The further the tree reaches, the more edits that theme received. This example leans towards Sport.</li>
  <li><strong>Gold is people, blue is bots.</strong> Bots are accounts recognised as automated. Here they were busy with Places in the second year.</li>
  <li><strong>A dot is a page surge.</strong> It marks one of the edition's 20 largest jumps in edits to a single page from one week to the next.</li>
</ol>

<p class="tree-guide-note">This example uses made-up numbers.</p>

</section>

## What you can compare

- **Compare shapes, not sizes.** Every tree fills its own drawing, so a small Wikipedia looks as large as English. The number of edits is written beside the tree.
- **The area grows with the edits.** Four times as many edits reach twice as far, not four times as far. This keeps a large theme from looking larger than it is.
- **A line instead of a trunk** means that nearly all edits went to one theme.
- **The latest ring can be thin** because the current year is not finished.

## Which topics make up each theme

Wikimedia sorts articles into 64 topics. We group them into seven themes, and everything else goes to “Other”.

```js
display(themeTable())
```

## How an article gets its themes

1. **We look at the subject first.** The same subject in several languages gets the same themes, based on topics compared across language versions in July 2024.
2. **Otherwise we use the article itself.** For newer or unknown subjects, we take the topics that Wikimedia predicts for that article.
3. **Several themes share an edit.** An article about a footballer belongs to Biographies and to Sport, so each edit counts half for one and half for the other.
4. **Without a theme, it goes to “Other”.**

## What to keep in mind

- Topics are predictions made by a computer model, so some articles are in the wrong place.
- Past edits use the themes known today, even if an article was about something else at the time.
- Only edits to articles count. Talk pages, user pages and files are left out.
- “Other” is not a subject. It is large in editions with many redirects, deleted articles or articles without a known topic.

## Sources

- [The model that predicts article topics](https://meta.wikimedia.org/wiki/Machine_learning_models/Production/Language_agnostic_link-based_article_topic), on Meta-Wiki
- [The 64 topics and where they come from](https://www.mediawiki.org/wiki/ORES/Articletopic), on MediaWiki
- [The exact grouping we use](https://github.com/schiste/wiki-economics/blob/main/config/article-themes.json), in our source code

[Back to the trees](/experiments#rings)
