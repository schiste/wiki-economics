/**
 * What the eight directions of a tree stand for, clockwise from the top. The ids
 * match the files in config/ that do the counting; the last one is always "other".
 */
const TOPICS = [
  {id: "people", label: "Biographies"},
  {id: "media", label: "Film, music & games"},
  {id: "sport", label: "Sport"},
  {id: "arts", label: "Arts & ideas"},
  {id: "places", label: "Places"},
  {id: "society", label: "History & society"},
  {id: "science", label: "Science & tech"},
  {id: "other", label: "Other"},
];
const LANGUAGES = [
  {id: "own", label: "Own language", about: "Words of the language the dictionary is written in."},
  {id: "germanic", label: "Germanic", about: "English, German, Dutch, Swedish and their relatives."},
  {id: "romance", label: "Romance & Latin", about: "Latin, French, Spanish, Italian, Romanian and their relatives."},
  {id: "slavic", label: "Slavic & Baltic", about: "Russian, Polish, Czech, Serbian, Latvian, Lithuanian and their relatives."},
  {id: "europe", label: "Rest of Europe", about: "Greek, Finnish, Hungarian, Basque, Albanian, Irish, Welsh and other languages of Europe."},
  {id: "asia", label: "Asia & Middle East", about: "Languages of Asia, the Middle East and the Caucasus, with all Turkic languages, Arabic and Hebrew."},
  {id: "world", label: "Rest of the world", about: "Languages of Africa, the Americas and Oceania, constructed languages such as Esperanto, and signs used in every language."},
  {id: "other", label: "Not recognised", about: "Entries whose page does not name a language we recognise, redirects and deleted entries."},
];
const SECTIONS = [
  {id: "texts", label: "Texts", about: "The works as readers see them, translations by the community included."},
  {id: "scans", label: "Scanned pages", about: "Single pages of a scanned book, typed out and proofread beside the picture."},
  {id: "books", label: "Book indexes", about: "The overview of a scanned book that lists its pages and their state, and catalogues of archives."},
  {id: "authors", label: "Authors", about: "Pages about an author, with a list of their works."},
  {id: "discussion", label: "Discussion", about: "Every talk page."},
  {id: "community", label: "Community", about: "User pages, project pages and help."},
  {id: "tools", label: "Templates & files", about: "Templates, categories, files and other building blocks."},
  {id: "other", label: "Other", about: "Portals, publishers and other special sections, and pages that were deleted."},
];
const DIRECTIONS = {topics: TOPICS, languages: LANGUAGES, sections: SECTIONS};

const TUG = "In the middle, nothing stands out. Choose an edition to see its ropes and the path it took.";
const PICK = "Pick an edition from the list or from the forest below.";
/** Words that change with what the directions stand for. */
const WORDS = {
  topics: {edits: "article edits", direction: "theme", guide: "/tree-rings", more: "See every topic",
    rings: "Cut an edition open and count its rings",
    ringsText: `Every year adds a ring, and each direction is a theme. The more edits a theme received, the more wood it grew there, so a tree leans towards what its editors write about. ${PICK}`,
    tug: "Watch eight themes pull at every edition",
    tugText: `Every edition is pulled towards the themes it edits more than the average edition does, and stands where the forces balance. ${TUG}`},
  languages: {edits: "entry edits", direction: "group of languages", guide: "/tree-rings#wiktionary-the-language-of-the-word", more: "How languages are grouped",
    rings: "Cut a dictionary open and count its rings",
    ringsText: `Every year adds a ring, and each direction is a group of languages. A dictionary that mostly describes its own language grows upwards; one that collects words from everywhere grows round. ${PICK}`,
    tug: "Watch the languages pull at every dictionary",
    tugText: `Every edition is pulled towards the languages it describes more than the average edition does, and stands where the forces balance. ${TUG}`},
  sections: {edits: "edits", direction: "part of the library", guide: "/tree-rings#wikisource-the-part-of-the-library", more: "How a library is divided",
    rings: "Cut a library open and count its rings",
    ringsText: `Every year adds a ring, and each direction is a part of the library. A tree that leans towards the scans belongs to a community of proofreaders. ${PICK}`,
    tug: "Watch eight kinds of work pull at every library",
    tugText: `Every edition is pulled towards the parts it edits more than the average edition does, and stands where the forces balance. ${TUG}`},
};

/** The directions for one project; `themes` comes from config/wikimedia-projects.json. */
export function directionsOf({themes}) {
  return DIRECTIONS[themes] ?? TOPICS;
}

export function treeWords({themes}) {
  return WORDS[themes] ?? WORDS.topics;
}
