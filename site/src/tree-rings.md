---
title: How to read a tree
toc: false
---

<link rel="stylesheet" href="./experiments.css">

```js
import {directionTable, themeTable, treeExample} from "./components/tree-guide.js"
```

# How to read a tree

On the [experiments page](/experiments), every edition is drawn as a tree trunk cut open. The rings show how much it was edited each year, and the shape shows what those edits were about. What a direction means depends on the project:

- **Wikipedia and Wikiquote:** [the topic of the page](#which-topics-make-up-each-theme)
- **Wiktionary:** [the language of the word](#wiktionary-the-language-of-the-word)
- **Wikisource:** [the part of the library](#wikisource-the-part-of-the-library)

The example below is a Wikipedia. Wikibooks has no trees yet.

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

- **Compare shapes, not sizes.** Every tree fills its own drawing, so a small edition looks as large as English. The number of edits is written beside the tree.
- **Compare within one project.** A dictionary and an encyclopedia are divided in different ways, so their shapes say different things.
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

Many Wikiquote pages are not linked to a subject. They get the subject of the Wikipedia article with the same title, in their own language or in English.

## Wiktionary: the language of the word

```js
display(directionTable("languages", "Direction"))
```

- Every edition names languages in its own way. We read them from the headings of an entry, and otherwise from its templates or categories.
- An entry that describes a word in several groups of languages shares its edits equally between them.
- “Own language” is taken out of its family. In the French Wiktionary, French counts as its own language and not as Romance.
- Some editions name a language only when it is not their own. There, an entry without one counts as “Own language”.
- Where that is not certain, an entry without a language we know goes to “Not recognised”.

## Wikisource: the part of the library

```js
display(directionTable("sections", "Direction"))
```

- Wikisource keeps each kind of page in its own section, so nothing has to be guessed.
- Here every edit counts, on talk and user pages too.

## What to keep in mind

- Themes and languages are those of the page today. Past edits follow them, even if the page was different then.
- Topics are predictions made by a computer model, so some articles are in the wrong place.
- Outside Wikisource, only edits to articles, entries and quote pages count. Talk pages, user pages and files are left out.
- A redirect counts for the page it leads to.
- **Pages that no longer exist are not in the tree.** Nothing tells us what a deleted page was about, or a redirect that leads nowhere, so their edits are given beside the tree. Some editions lost most of their pages this way, often ones that bots had made.
- “Other” is not a subject. It holds pages without a known topic.

## Sources

- [The model that predicts article topics](https://meta.wikimedia.org/wiki/Machine_learning_models/Production/Language_agnostic_link-based_article_topic), on Meta-Wiki
- [The 64 topics and where they come from](https://www.mediawiki.org/wiki/ORES/Articletopic), on MediaWiki
- The exact lists we use for [topics](https://github.com/schiste/wiki-economics/blob/main/config/article-themes.json), [languages](https://github.com/schiste/wiki-economics/blob/main/config/wiktionary-languages.json) and [parts of the library](https://github.com/schiste/wiki-economics/blob/main/config/wikisource-sections.json), in our source code

[Back to the trees](/experiments#rings)
