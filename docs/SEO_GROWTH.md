# SEO and GitHub growth

Updated: 2026-12-28
Site: https://martino-vigiani.github.io/sense-calibrator/
Repository: https://github.com/martino-vigiani/sense-calibrator

## Goal

Make Sense Calibrator useful and trustworthy enough to earn hundreds of GitHub stars over time.

Keep one clear workflow:

1. Measure the controller.
2. Separate a stable offset from mechanical wear.
3. Calibrate only what software can correct.
4. Repeat the same test.

Keep the scope to the standard DualSense instead of becoming a generic controller tester.
Sensitivity Finder and Gameplay Lab remain preview-only until they have product and hardware validation.

## Starting point

These numbers were captured on 2026-09-12. GitHub Traffic covers the previous 14 days. Stars and forks are lifetime totals.

| Signal | Value |
|---|---:|
| Stars | 4 |
| Forks | 1 |
| Repository views | 372, including 214 unique |
| Clones | 10, including 10 unique |
| Google referrer | 246, including 151 unique |
| Hosted site referrer | 32, including 17 unique |
| Bing referrer | 19, including 15 unique |
| ChatGPT referrer | 19, including 5 unique |

A clone does not prove that the tool worked. A visitor to star rate would also be invalid here because the traffic window and lifetime star total cover different periods.

The homepage is indexed and the Search Console property is verified at owner level.

Search Console for 2026-08-17 through 2026-09-13 reports 95 clicks, 1,122 impressions, 8.47% CTR and average position 21.21. The preceding 28 days had 18 clicks and 174 impressions. From 2026-09-01 through 2026-09-13, average position improved to 6.88 with 10.80% CTR.

Google's last recorded crawl was 2026-08-07, before the 2026-09-12 release. These numbers therefore validate the stick-drift page, not the experimental sensitivity copy. Preserve that search intent until a fresh crawl and enough post-crawl data exist.

## Search Console on 2026-10-12

Period 2026-09-13 to 2026-10-11, compared with 2026-08-16 to 2026-09-12.

| Signal | Now | Before |
|---|---:|---:|
| Clicks | 166 | 96 |
| Impressions | 1,059 | 1,106 |
| CTR | 15.7% | 8.7% |
| Average position | 4.9 | 21.5 |

The gain is mostly brand demand. The query `sense calibrator` brings 97 of the 166 clicks at position 2.1. Generic queries barely appear yet:

| Query | Impressions | Position |
|---|---:|---:|
| `dualsense calibration` | 2 | 9 |
| `ps5 controller stick drift fix website` | 2 | 40 |
| `controller recenter test` | not recorded | 13.5 |
| `dualsense calibration gui` | not recorded | 65 |
| `dualshock tools github io ps5` | 25 | 8.6 |
| `dualshock-tools github io ps5` | 8 | not recorded |
| `ps5 stick drift test` | almost none | not recorded |

Pages: the homepage has 164 clicks from 1,049 impressions. `guides/ps5-controller-stick-drift-test/` has 1 click from 35 impressions at position 9.5, `guides/calibrate-dualsense-controller/` 0 from 8, `guides/ps5-stick-drift-fix/` no data. All guides were indexed on 2026-10-04; the sitemap submitted that day had not been fetched yet.

Desktop brings 86% of clicks. Mobile CTR is 7.9%, which fits a tool that needs desktop Chrome or Edge. Top countries: United States, France, Iran, United Kingdom, Germany, Italy.

What changed on 2026-10-12, and why:

- The guide titles, descriptions and headings now match the generic intent: "PS5 controller stick drift test online" and "DualSense calibration online".
- The two guides carry a short visible FAQ. Its `FAQPage` data repeats the visible text exactly. Google stopped showing FAQ rich results on 7 May 2026 ([documentation updates](https://developers.google.com/search/docs/appearance/structured-data/faqpage)), so the value is the answers themselves, not a snippet.
- Searches for dualshock-tools reach this site at position 8.6. Instead of competing for that brand, `guides/sense-calibrator-vs-dualshock-tools/` explains honestly when to use each tool and credits the shared protocol.
- Every guide links to every other guide and the homepage lists all four.
- Phone visitors get **Send link to my computer** and the typed address, so the visit can continue on a desktop.

Next check: the first full 28 days after Google fetches the new sitemap. Compare non-brand clicks (excluding `sense calibrator`) and the impressions of the four guide URLs, not total clicks.

## Audit on 2026-12-22

No new Search Console export was taken for this audit. The observations below come from the repository, the live site and one web search tool that only returns US results. They are not Google rankings.

### Observed

- All published guides, the sitemap and the social image answered HTTP 200. Development folders answered 404.
- `https://martino-vigiani.github.io/` and its `robots.txt` answer 404. The `robots.txt` in this repository is served under `/sense-calibrator/`, where crawlers do not read it.
- In searches for "PS5 stick drift test online", none of the site's pages appeared. Generic gamepad testers did.
- For "DualSense calibration online browser", the GitHub repository appeared and the site itself did not. Other WebHID calibration pages did.
- Repair-or-calibrate, drift-after-calibration and drift-percentage searches returned repair shops and tester sites. Their drift thresholds disagreed widely.
- The dualshock-tools README and site still support what the comparison guide says about them, including both quoted warnings.
- On the live homepage, `app.js` is preloaded but the roughly 30 modules it imports are only discovered after it arrives.

### Inferred, not measured

- The site's gap is mostly authority and discovery: few inbound links and no host root of its own. On-page changes alone are unlikely to win generic queries.
- "How much stick drift is normal" is a question the site can answer from its own measurement code. It may also be quotable by AI answers.

### Changed

- New guide `guides/dualsense-stick-drift-percentage/`: why a reading is not 0%, the steps behind each percentage, and why testers differ. A test ties its figures to `js/calib/lattice.js`.
- New guide `guides/stick-drift-after-calibration/`: saved or not, what the test reads, where the stick stops after release, what else moves the center.
- Calibration guide title now covers "PS5 controller calibration" as well as DualSense, and it says no PS5 is needed.
- Contextual links from the older guides and the 404 page to the new ones.
- Guide JSON-LD now defines the `WebSite` node it refers to and links every page to its breadcrumb.
- Comparison guide facts rechecked and redated. Sitemap has seven URLs.

The homepage cards for the two new guides belong to the homepage body and are not part of this change. Until they are added, the new guides are reached from the other guides and the sitemap. After adding them, give each entry in `test/seo-guides.test.js` its `card` text.

### Off-site actions, in order

1. After publishing, submit the sitemap again in Search Console, then inspect and request indexing once for the homepage, the five language pages and the six guides (there is a daily limit).
2. Create the `martino-vigiani.github.io` repository with a small root page that links to the tool. Google sets [favicons](https://developers.google.com/search/docs/appearance/favicon-in-search) and [site names](https://developers.google.com/search/docs/appearance/site-names) per host, not per subfolder, and `robots.txt` only works at the root. Give that page a square PNG favicon of at least 48 px.
3. Link the guides from pages you already control: [subralabs.com/developers.html](https://subralabs.com/developers.html) (the old write-up was removed on 2026-12-28), your profile README and the repository README, with descriptive link text.
4. Publish one real before and after case with board, firmware and one limitation, then share it where the rules allow, saying you made the tool (see "How to grow it").
5. Add the property to Bing Webmaster Tools. It can import from Search Console, and Bing already appears among the referrers.
6. Regenerate the social card once the homepage redesign is final. The current one shows an older headline.

A custom domain would also give the site its own host, but it changes every URL. Treat that as a separate decision.

### Left for later

- Add `modulepreload` links for the imported modules once the module layout stops changing.
- Judge the new pages and title only after Search Console shows 28 complete days following the crawl.

## 2026-12-28: shorter guides

The six guides were cut to about half their length. Titles, descriptions, H1s, URLs and links between guides did not change, except for the calibration guide (below). If a guide loses impressions over the 28 days after Google recrawls it, compare its text with the version before this date first.

## Search Console on 2026-12-28

Period 2026-11-28 to 2026-12-26, compared with the 28 days before.

| Signal | Now | Before |
|---|---:|---:|
| Clicks | about 389 | about 400 |
| Impressions | about 12,100 | about 8,700 |

| Page | Clicks | Impressions | Position |
|---|---:|---:|---:|
| Homepage | 313 | 4,290 | 10.5 |
| `sense-calibrator-vs-dualshock-tools/` | 67 | 7,600 | 8.8 |
| `ps5-controller-stick-drift-test/` | 12 | 937 | 20.5 |

- `sense calibrator` alone brings 165 clicks from 273 impressions. Clicks have been flat at about 100 a week since mid November.
- Most new impressions are people typing the address of dualshock-tools. They want that site: a low CTR there is normal and not worth chasing.
- Generic queries (`ps5 controller calibration`, `stick drift test`) sit between positions 32 and 80, so they bring nothing yet.
- Queries in other languages had 1 to 3 impressions each and no clicks, because the translated page had no address of its own.
- `calibrate-dualsense-controller/` and `ps5-stick-drift-fix/` are "Crawled, currently not indexed" (last crawl 18 October). The two guides of 22 December are not known to Google yet. The sitemap has been pending since 18 October.

### Changed on 2026-12-28

- **One page per language**: `/de/`, `/es/`, `/fr/`, `/it/`, `/pt/`, each with the whole tool. See [translations.md](translations.md). In several of these countries a translated tool page ranks first for the local query, and searches are many (monthly estimates: Germany 2,900 for `ps5 controller kalibrieren`, Brazil 1,900 for `calibrar controle ps5`, France 720, Spain 590). Portuguese is new.
- The homepage H1 is "PS5 controller calibration and stick drift test". The page never said "PS5 controller calibration" in its visible text. The title stays, because the brand query brings most clicks. The description says "Open source on GitHub", which about 1,300 impressions a month ask for.
- The calibration guide is now "How to calibrate a PS5 controller", starts with six steps and links to the tool with descriptive text. The homepage cards say what people ask.

### What to expect

No source gives a growth rate for a site like this. Flat is the base case. The language pages are the only change with room for a real gain, and it takes months.

Judge 28 full days after Google recrawls a page, against the numbers above. With 389 clicks, a change under 20% is noise; week against week, under 40%. For the language pages look at impressions and position of the local queries first, clicks later. A Google core update is announced for January 2027: wait a week after it ends, and leave the homepage and the comparison guide alone meanwhile.

### Decided against

Pages generated for every query, an `llms.txt`, FAQ or HowTo markup added for snippets, the Indexing API, bought or exchanged links, listing sites, automatic posts on Reddit or X, and a custom domain for now (locks and choices are stored per address, so everyone would lose them). None had evidence of a gain here, and some break Google's rules.

## Search queries to watch

| Query group | What the visitor wants |
|---|---|
| `ps5 controller kalibrieren`, `calibrar controle ps5`, `calibrer manette ps5`, `calibrar mando ps5`, `test controller ps5` | The tool, in their language |
| `ps5 stick drift test`, `dualsense drift test online` | Check whether a stick moves at rest |
| `dualsense calibration online`, `ps5 controller calibration browser` | Recalibrate a standard DualSense |
| `can calibration fix dualsense drift`, `calibration vs repair` | Decide between calibration and repair |
| `how much stick drift is normal`, `ps5 stick drift percentage` | Understand a reading from a tester |
| `drift came back after calibration`, `dualsense calibration not saving` | Find out why a calibration did not last |
| `dualshock tools github io ps5`, `dualshock-tools vs` | Choose between the two browser tools; answer with the comparison guide, never by imitating their brand |
| `sense calibrator` | Return to the product |

Do not target sensitivity, polling-rate or latency queries while those tools remain preview-only. Gameplay Lab measures USB report timing and browser frame pacing, not complete input latency.

Wait to target replacement stick or Hall effect queries until that hardware has been tested.

## Repository settings

Description:

> Test and recalibrate stick drift on a standard PS5 DualSense from the browser. WebHID, USB, no install.

Topics:

`dualsense`, `ps5`, `stick-drift`, `controller-calibration`, `controller-testing`, `gamepad`, `webhid`, `javascript`

Remove `claude` and `fable-5`. Keep the current homepage URL and Issues enabled.

The project MIT license belongs in `LICENSE`. The original dualshock-tools license belongs in `THIRD_PARTY_NOTICES.md`.

## Publish checklist

1. Test the complete flow with a real DualSense.
2. Confirm preview-only tools do not appear in the default UI, metadata, FAQ or README.
3. Publish the site, README, metadata, FAQ and social image together.
4. Set `paper/assets/social-card-v2.png` as the GitHub social preview.
5. Update the repository description and topics.
6. Confirm that GitHub detects the MIT license.
7. Submit `https://martino-vigiani.github.io/sense-calibrator/sitemap.xml`.
8. Inspect the homepage in Search Console and request indexing once.

## Search Console

1. Select `https://martino-vigiani.github.io/sense-calibrator/`.
2. Confirm the deployed page before requesting a crawl.
3. Submit `https://martino-vigiani.github.io/sense-calibrator/sitemap.xml` after deployment. The submission from 2026-07-30 was still pending on 2026-09-16, and the one from 2026-10-04 had not been fetched on 2026-10-12.
4. Inspect the canonical homepage and request indexing once.
5. Compare the first complete 28-day period after the crawl with the preceding period.
6. Export queries, pages, devices and countries.
7. Keep raw exports outside the public repository.

The repository already contains two HTML verification files. Identify the active token before removing or adding one.

## What to record

During launch week, record GitHub numbers every day. After that, update them once a week.

| Week ending | GSC clicks | Impressions | CTR | Repo visitors | Stars gained | Unique clones | Completed before and after tests | Notes |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| | | | | | | | | |

Use Search Console for impressions, clicks, queries, pages, devices and countries. Use GitHub Traffic for repository visitors, referrers and clones. Use GitHub API snapshots for stars and forks.

Use the existing product events for completed drift tests and calibrations. People can opt out, so those numbers are a selected sample.

## How to read the numbers

- Impressions rise but CTR does not: improve the title and description.
- Clicks rise but controller connections do not: clarify browser, controller and USB cable requirements.
- Drift tests rise but before and after tests do not: inspect calibration confidence and safety friction.
- Site referrals rise but stars do not: improve the README, release quality and proof.
- Traffic rises without reports, stars or returning searches: count it as reach, not validation.

## How to grow it

Start with one real before and after case. Show the board revision, firmware, method, measurements and one limitation. Never include the controller serial number or another stable identifier.

Then:

1. Publish one short before and after video.
2. Publish one technical post explaining the protocol and safety limits.
3. Ask a small number of controller repair or WebHID creators to test it.
4. Share it in relevant repair communities after reading their rules.
5. Submit to Show HN when the public tool is working and you can answer questions.
6. Add structured GitHub issue templates for controller results and bugs.
7. Publish a tagged release with known limits.

Ask people to test the same workflow and report measurements, not to vote.

The strongest long term feature is a result card that users can save and share. It should stay local by default, exclude serial numbers and link back to the tool and repository.

## Competitors

| Project | What to learn |
|---|---|
| [dualshock-tools](https://dualshock-tools.github.io/) | Broad support and strong community trust. It had 737 stars and 257 forks on 2026-09-12 and 765 stars on 2026-10-12. Keep the warning that calibration cannot repair wear. The comparison guide states only what its README and site say; recheck them before editing that page. |
| [ControllerTesting.com](https://controllertesting.com/test/controller/ps-calibration) | Many dedicated tools and pages. Stay narrower and clearer. |
| [GPadTester](https://gpadtester.com/calibration) | Strong repair content. Publish replacement hardware instructions only after testing it. |
| [DualSense Studio](https://dualsense.studio/) | Good playground and presets. Keep hardware calibration and repeatable comparison as the difference. |

## Privacy

Use Search Console, GitHub Traffic, GitHub API snapshots and voluntary GitHub issues before adding another tracker.

Any future product event must avoid serial numbers, device identifiers, full referrers, query strings and fingerprints. It needs a short retention period, a public payload description and a new consent review before implementation.
