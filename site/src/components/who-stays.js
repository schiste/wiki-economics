import {html} from "npm:htl@1.0.0";
import {homeEdition, projectOf} from "./edition-home.js";
import {editionName, fullEditionName} from "./edition-name.js";
import {copyText} from "./share-bar.js";
import {experimentLink} from "./share-link.js";
import {play, stayCrowd} from "./stay-crowd.js";
import {dealRounds, newcomerClasses, remaining, scoreGuess} from "./stay-rounds.js";

const ROUNDS = 5;
const RANKS = [[425, "You know editors better than most editors do."], [300, "You have a good feel for the crowd."],
  [150, "People surprised you."], [0, "Almost nobody guesses this one right at first."]];
const later = years => years === 1 ? "one year later" : `${years} years later`;

/** The finished game: the score, and every guess next to the truth. */
function summary(played, total) {
  return html`<div class="stays-summary">
    <p class="stays-total"><strong>${total}</strong> out of ${ROUNDS * 100}</p>
    <p>${RANKS.find(([least]) => total >= least)[1]}</p>
    <ol>${played.map(({wiki, joined, years, guess, answer, points}) => html`<li>
      <span>${editionName(wiki)} ${joined}, ${later(years)}</span>
      <span class="stays-track" style=${{"--guess": guess, "--answer": answer}}><i></i><b></b></span>
      <span>You said ${guess}, it was ${answer}</span><strong>+${points}</strong></li>`)}</ol>
  </div>`;
}

/** A five-round game: out of 100 newcomers, how many were still editing years later? */
export function whoStays(data, initialWiki, {invalidation}) {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const classes = newcomerClasses(data);
  const enough = [...new Set(classes.map(({wiki}) => wiki))].filter(wiki => classes.filter(item => item.wiki === wiki).length >= ROUNDS);
  const home = homeEdition(enough, initialWiki);
  if (!home) return html`<p>There are not enough newcomers to play with yet.</p>`;
  const language = html`<select><option value="">Mixed languages</option>
    ${enough.sort((a, b) => editionName(a).localeCompare(editionName(b))).map(wiki => html`<option value=${wiki}>${editionName(wiki)}</option>`)}</select>`;
  const pips = Array.from({length: ROUNDS}, () => html`<li></li>`);
  const progress = html`<ol class="stays-progress" aria-hidden="true">${pips}</ol>`;
  const round = html`<p class="stays-round"></p>`;
  const score = html`<p class="stays-score"></p>`;
  const words = html`<div class="stays-words" aria-live="polite"></div>`;
  const number = html`<output class="stays-number"></output>`;
  const unit = html`<span></span>`;
  const slider = html`<input type="range" min="0" max="100" step="1" aria-label="How many of the 100 are still editing">`;
  const button = html`<button type="button" class="exp-button is-primary stays-go"></button>`;
  const crowd = stayCrowd(value => { if (!slider.disabled) choose(value); });
  const answer = html`<div class="stays-answer"><p>${number} ${unit}</p>${slider}</div>`;
  const key = html`<p class="stays-key"><span>Still editing</span><span>Your guess</span></p>`;
  const root = html`<div class="stays" role="group" aria-label="Guess who stays, a game in five rounds">
    <header>${round}${progress}${score}</header>
    <div class="stays-board"><div class="stays-seats">${crowd}${key}</div><div class="stays-side">${words}${answer}${button}</div></div>
  </div>`;
  let rounds = [];
  let played = [];
  let motion;

  function choose(guess) {
    slider.value = guess;
    number.textContent = guess;
    unit.textContent = "of 100 still editing";
    slider.setAttribute("aria-valuetext", `${guess} of 100`);
    crowd.show(guess, guess);
    button.disabled = false;
    button.textContent = `Lock in ${guess}`;
  }

  /** Set the stage for one step of the game. The button always sits in the same place and moves the game on. */
  function stage(name, label, next) {
    root.dataset.stage = name;
    slider.disabled = name !== "ask";
    button.disabled = name === "ask";
    button.textContent = label;
    button.onclick = next;
    const total = played.reduce((sum, {points}) => sum + points, 0);
    pips.forEach((pip, i) => {
      pip.className = played[i] ? "is-played" : i === played.length && name !== "intro" ? "is-now" : "";
      pip.textContent = played[i] ? played[i].points : "";
    });
    round.textContent = name === "intro" ? "Five rounds" : name === "end" ? "Final score" : `Round ${name === "told" ? played.length : played.length + 1} of ${ROUNDS}`;
    score.textContent = name === "intro" ? `Up to ${ROUNDS * 100} points` : `${total} points`;
    return total;
  }

  const reveal = question => {
    const guess = Number(slider.value);
    const {wiki, joined, stayed, years, answer: truth} = question;
    const draw = share => {
      const left = Math.round(remaining(stayed, years * share));
      crowd.show(left, guess);
      number.textContent = left;
      unit.textContent = `still editing in ${joined + Math.floor(years * share)}`;
    };
    const told = () => {
      const {points, verdict} = scoreGuess(guess, truth);
      played.push({...question, guess, points});
      const last = played.length === ROUNDS;
      stage("told", last ? "See your score" : "Next round", last ? end : ask);
      words.replaceChildren(html`<h3>${verdict} <span class="stays-points">+${points}</span></h3>`,
        html`<p>You said ${guess}. It was <strong>${truth === 0 ? "fewer than 1" : truth}</strong> of every 100.</p>`,
        html`<p class="stays-fact">${stayed[years].toLocaleString("en")} of the ${stayed[0].toLocaleString("en")} people who joined ${fullEditionName(wiki)} in ${joined} were still editing ${later(years)}.</p>`);
    };
    stage("reveal", "Skip", () => motion.finish());
    motion = play(still ? 1 : 1600 + 120 * years, draw, told);
  };

  const ask = () => {
    const question = rounds[played.length];
    stage("ask", "Make your guess", () => reveal(question));
    slider.value = 50;
    slider.setAttribute("aria-valuetext", "No guess yet");
    number.textContent = "?";
    unit.textContent = "of 100 still editing";
    crowd.show(100);
    words.replaceChildren(html`<h3>${question.stayed[0].toLocaleString("en")} people joined ${fullEditionName(question.wiki)} in ${question.joined}.</h3>`,
      html`<p>Picture them as 100 people. How many were still editing <strong>${later(question.years)}</strong>, in ${question.joined + question.years}?</p>`,
      html`<p class="stays-hint">Tap the crowd or drag the slider.</p>`);
  };

  const begin = () => {
    rounds = dealRounds(language.value ? classes.filter(({wiki}) => wiki === language.value) : classes, language.value || home);
    played = [];
    ask();
    root.scrollIntoView({block: "nearest"});
  };

  const end = () => {
    const total = stage("end", "Play again", begin);
    const status = html`<span class="share-status" role="status"></span>`;
    const copy = html`<button type="button" class="exp-button">Copy my score</button>`;
    copy.addEventListener("click", () => copyText(`I scored ${total} out of ${ROUNDS * 100} at guessing who stays on ${projectOf(home).name}. Can you beat me? ${experimentLink("stays", {}, location.href)}`, status, "Score copied"));
    words.replaceChildren(summary(played, total), html`<div class="share-bar">${copy}${status}</div>`, html`<label>Play with ${language}</label>`);
  };

  stage("intro", "Start the game", begin);
  crowd.show(100);
  words.replaceChildren(html`<h3>100 people make their first edit. How many stay?</h3>`,
    html`<ol class="stays-steps"><li>Meet a group of newcomers.</li><li>Guess how many are still editing years later.</li><li>Watch them leave. The closer your guess, the more points.</li></ol>`,
    html`<label>Play with ${language}</label>`);
  slider.addEventListener("input", () => choose(Number(slider.value)));
  // Pressing the slider without moving it is a guess too.
  slider.addEventListener("click", () => { if (!slider.disabled) choose(Number(slider.value)); });
  invalidation.then(() => motion?.cancel());
  return root;
}
