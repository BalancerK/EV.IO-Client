import { test } from "node:test";
import assert from "node:assert/strict";
import { pickLanguage, readPhrases } from "../src/phrases.ts";
import { statsRows } from "../src/match-stats.ts";
import { setPhrases, tr } from "../../hud/src/texts.ts";

test("translated texts: ev.io's language choice, and only the asked texts from its file", () => {
  assert.deepEqual(["en-US", "es-ES", "ja-JP", "zh-TW", "zh", "pt-BR", "fil", "xx"].map(pickLanguage), [null, "es", "jp-ja", "zh-tw", "zh-cn", "pt", "ph", null]);
  const file = "x t.translateAllText=t.translateText=void 0;var n={game:{vi:'a',es:'juego'},'Wave {0} in {1}':{es:'Oleada {0} en {1}',de:'W'},'It\\'s':{es:'Es \\'eso\\''},Other:{es:'no'}},t.translateText=function";
  const got = readPhrases(file, ["game", "Wave {0} in {1}", "It's", "none"], "es");
  assert.deepEqual(got, { game: "juego", "Wave {0} in {1}": "Oleada {0} en {1}", "It's": "Es 'eso'" });
  setPhrases(got);
  assert.equal(tr("Wave {0} in {1}", 3, "0:10"), "Oleada 3 en 0:10");
  setPhrases({});
  assert.equal(tr("Hold {0}: {1}", "{0}", "Ash"), "Hold {0}: Ash");
});

test("results: our shots added to ev.io's rows, zero rows left out as it does", () => {
  assert.deepEqual(statsRows({ shots: 10, hits: 4, damage: 50 }, { shots: 10, hits: 6, damage: 70.4 }), [["Shots Fired", "20"], ["Shots Missed", "10"], ["Shots Hit", "10"], ["Percent of shots landed", "50%"], ["Total damage done", "120"]]);
  assert.deepEqual(statsRows({ shots: 0, hits: 0, damage: 0 }, { shots: 3, hits: 0, damage: 0 }), [["Shots Fired", "3"], ["Shots Missed", "3"], ["Percent of shots landed", "0%"]]);
});
