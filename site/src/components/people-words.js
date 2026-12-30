/** The levels of activity and the other names that the page about people uses. */
export const LEVELS = ["1 to 4", "5 to 24", "25 to 99", "100 or more"];
export const LEAST = [1, 5, 25, 100];
export const PLACES = ["Stopped", "Paused", "1 to 4 edits", "5 to 24 edits", "25 to 99 edits", "100 or more edits"];
export const MOVES = ["Stayed", "Now mostly in English", "Now mostly in another language", "Hardly active", "Stopped"];
export const HIDDEN = "Too few people to tell";

/** Whether all months of a year are in the data. */
export const isWhole = (year, snapshot) => `${year}-12` <= snapshot;
