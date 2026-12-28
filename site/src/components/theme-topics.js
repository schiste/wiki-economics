/**
 * The Wikimedia topics behind each theme, in words and by their official names.
 * A test checks them against config/article-themes.json, which does the counting.
 */
export const THEME_TOPICS = {
  people: {about: "Articles about a person, living or dead.",
    topics: ["Culture.Biography.Biography*", "Culture.Biography.Women"]},
  media: {about: "Films, television, music, radio, video games, comics and life on the internet.",
    topics: ["Culture.Media.Media*", "Culture.Media.Films", "Culture.Media.Television", "Culture.Media.Music", "Culture.Media.Radio",
      "Culture.Media.Entertainment", "Culture.Media.Video_games", "Culture.Visual_arts.Comics_and_Anime", "Culture.Internet_culture"]},
  sport: {about: "Athletes, teams, matches, seasons and competitions.", topics: ["Culture.Sports"]},
  arts: {about: "Books, visual and performing arts, architecture, fashion, language, belief and food.",
    topics: ["Culture.Literature", "Culture.Media.Books", "Culture.Visual_arts.Visual_arts*", "Culture.Visual_arts.Architecture",
      "Culture.Visual_arts.Fashion", "Culture.Performing_arts", "Culture.Philosophy_and_religion", "Culture.Linguistics", "Culture.Food_and_drink"]},
  places: {about: "Towns, rivers, mountains and other places. Also articles known only by their world region.",
    topics: ["Geography.Geographical"]},
  society: {about: "History, politics, war, business, education, transport and society.",
    topics: ["Business_and_economics", "Education", "History", "Military_and_warfare", "Politics_and_government", "Society", "Transportation"]
      .map(name => "History_and_Society." + name)},
  science: {about: "Science, medicine, technology, computing and software.",
    topics: [...["STEM*", "Biology", "Chemistry", "Computing", "Earth_and_environment", "Engineering", "Libraries_&_Information", "Mathematics",
      "Medicine_&_Health", "Physics", "Space", "Technology"].map(name => "STEM." + name), "Culture.Media.Software"]},
  other: {about: "Articles without a known topic, disambiguation pages, redirects and deleted articles.", topics: []},
};

/** "Culture.Media.Video_games" as "Video games"; a star marks the general topic of a group. */
export function topicName(topic) {
  const name = topic.split(".").at(-1).replaceAll("_", " ");
  return name.endsWith("*") ? `${name.slice(0, -1)} in general` : name;
}
