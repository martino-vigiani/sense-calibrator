# Translations

The page speaks English, German, Spanish, French, Italian and Brazilian Portuguese. The person picks the language in the header; the choice stays in `localStorage` (`sense-language`). Nothing about the language is sent anywhere, and no text goes to a translation service: the dictionaries are files of this repository.

## How it works

- The code keeps writing English. No module reads a translated text to decide anything, and no calibration module knows the language.
- `js/i18n.js` (pure) turns an English sentence into the chosen language with a dictionary from `js/i18n/<code>.js`, loaded only when needed.
- `js/app/language.js` watches the page with a `MutationObserver` and replaces new text before the browser paints. In English the observer doesn't exist and the page behaves as if there were no translations.
- `js/app/translate-dom.js` rewrites text nodes, `aria-label` and `title`. It remembers the English of each one, so the language can change with a controller connected.
- A sentence without a translation stays in English.

Not translated: the HID command log, raw HID errors, controller colour names, the guides, the diagnostic report file, Sensitivity Finder and Gameplay Lab. Mark other untranslatable text with `translate="no"`.

## A page for each language

`de/`, `es/`, `fr/`, `it/` and `pt/` are the home page already translated, at an address of its own. A search engine can't see a language chosen from a menu. They are full copies of the tool, not landing pages.

- `node scripts/build-language-pages.mjs` writes them from `index.html` and the dictionaries, with the same translator the site uses. Never edit them by hand. **Run it after every change to `index.html` or to a dictionary**: `test/language-pages.test.js` fails when a page is old.
- The title and the H1 come from the dictionaries. The meta description is in `PAGES`, in that script.
- Only what is visible without a controller is translated in the file. The rest is translated at start-up, as on the home page, because some modules read it as their English starting text.
- Each page carries the English of its static texts (`#page-english`, `data-en`), so the menu works there too. `rememberEnglish` in `translate-dom.js` reads it before any other module writes.
- The address wins over the remembered choice. Nobody is redirected by browser language or country.
- Every page names all the others and itself with `hreflang`; the footer links to them.

## The dictionaries

Keys are English sentences, one per sentence, not one per paragraph.

- `{n}`, `{n2}`: a number. Any name that starts with `n` matches only numbers.
- `{side}`, `{who}`, `{where}`…: words. If the dictionary has keys like `side:left`, the hole accepts only those words and uses that translation, so each language can decline them.
- `{list}`, `{o}`, `{msg}`…: any text up to the end of the sentence, translated in turn.
- Tags stay in the same order as in English (`<b>`, `<a>`, `<code>`, `<br>`), because only the text around them is rewritten.
- Straight and curly apostrophes are the same in keys. Translations use the curly one.

When you change an English sentence, change its key in every dictionary. `test/i18n.test.js` finds old keys, missing sentences, lost holes or tags, and characters the fonts don't have. It can't find a new sentence that nobody added: run `ops/ui-check/i18n-check.mjs` for that.

## Rules for the text

1. **A translation never promises more than the English.** "Should", "may" and "not confirmed" stay a doubt. A test checks the first and the last.
2. Safety instructions stay complete: hands off, hold PS for 10 s, don't write, don't unplug.
3. Address the person directly and informally: *tu*, *du*, *tú*, *você*; French uses *vous*.
4. Short sentences and the words players use. Don't translate word for word.
5. A button is named in the text exactly as on the button.
6. Decimals keep the point (`4.0%`), like the numbers the page measures.
7. A link to a guide says that the guide is in English.

## Glossary

| English | Deutsch | Español | Français | Italiano | Português (Brasil) |
|---|---|---|---|---|---|
| stick | Stick | stick | stick | stick | analógico |
| drift | Drift | drift | drift | drift | drift |
| drift test | Drift-Test | prueba de drift | test de drift | test del drift | teste de drift |
| Quick calibration / Quick | Schnellkalibrierung | calibración rápida / la rápida | calibration rapide / la rapide | calibrazione rapida / la rapida | calibração rápida / a rápida |
| Guided calibration / Guided | geführte Kalibrierung | calibración guiada / la guiada | calibration guidée / la guidée | calibrazione guidata / la guidata | calibração guiada / a guiada |
| Range calibration / Range | Bereichskalibrierung | calibración del recorrido | calibration de la course | calibrazione della corsa | calibração de alcance |
| precision test | Präzisionstest | prueba de precisión | test de précision | test di precisione | teste de precisão |
| Write to memory (button) | In den Speicher schreiben | Escribir en la memoria | Écrire en mémoire | Scrivi in memoria | Gravar na memória |
| Write is off | Schreiben ist gesperrt | La escritura está desactivada | L’écriture est désactivée | La scrittura è disattivata | A gravação está desativada |
| Restart (button) | Neu starten | Reiniciar | Redémarrer | Riavvia | Reiniciar |
| Done (button) | Fertig | Listo | Terminé | Fine | Pronto |
| Continue (button) | Weiter | Continuar | Continuer | Continua | Continuar |
| Start (button) | Start | Empezar | Démarrer | Inizia | Iniciar |
| hold PS for 10 s | PS 10 s gedrückt halten | mantén pulsado PS 10 s | maintenez PS 10 s | tieni premuto PS per 10 s | segure PS por 10 s |
| let go of both sticks | lass beide Sticks los | suelta los dos sticks | lâchez les deux sticks | lascia entrambi gli stick | solte os dois analógicos |
| hands off | Hände weg | no toques el mando | ne touchez pas la manette | non toccare | não toque no controle |
| controller | Controller | mando | manette | controller | controle |
| center / off-center | Mitte / neben der Mitte | centro / descentrado | centre / décentré | centro / fuori centro | centro / fora do centro |
| rest (a stick rests) | in Ruhe stehen | quedar en reposo | au repos | fermarsi | ficar em repouso |
| step (unit of the reading) | Schritt | paso | pas | passo | passo |
| at floor | am Minimum | en el mínimo | au minimum | al minimo | mínimo |
| offset | Abweichung | desviación | écart | scarto | desvio |
| pass | Durchgang | pasada | passe | passata | passada |
| rim / edge | Rand | borde | bord | bordo | borda |
| dead zone | Deadzone | zona muerta | zone morte | zona morta | zona morta |
| temporary / not saved | vorübergehend / nicht gespeichert | temporal / sin guardar | temporaire / non enregistré | temporanea / non salvata | temporária / não salva |

## Adding a language

1. Copy `js/i18n/it.js` to `js/i18n/<code>.js` and translate the values. Keep the keys.
2. Add the language to `LANGUAGES` in `js/i18n.js`, and in `index.html` to the menu, the footer links and the `hreflang` tags. Add its description to `PAGES` in `scripts/build-language-pages.mjs`, run it, and add the page to `sitemap.xml`.
3. Add its "should" and "not confirmed" words to `test/i18n.test.js`, and a column to the glossary.
4. The fonts cover Latin-1. Other scripts need a font, and right-to-left ones need layout work.
5. Ask a native speaker who has used the page to read it before a release.

German, Spanish, French and Portuguese have not been read by a native speaker yet. In Portuguese, check first the PS5 menu path of the firmware update, which was written without a console at hand.
