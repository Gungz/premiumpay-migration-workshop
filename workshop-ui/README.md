# Workshop UI

The whole workshop day in a browser: presenter slides, the attendee lab guide, and live demos that run this repository's real code on a seeded offline dataset. No dependencies and no build step. Node 22.6 or later is enough.

```bash
cd workshop-ui
npm start                   # http://localhost:4173
HOST=0.0.0.0 npm start      # serve attendees on the venue network
npm test                    # renderer, content, live panels, HTTP server
npm run pdf                 # the whole day as ONE pdf: ../out/pdf/premiumpay-workshop.pdf (pdfkit, no browser needed)
```

The live demos run offline. To check the labs against real Capella and Atlas clusters, follow [docs/TESTING.md](../docs/TESTING.md).

| View | URL | For |
|---|---|---|
| Home | `/#/` | Agenda with live "now / next", entry points |
| Guide | `/#/guide/<session>` | Attendees: the whole session as one page, Option A/B filter, checkboxes (saved in the browser), copy buttons, live demos |
| Present | `/#/present/<session>/<slide>` | Instructor: one slide per screen. The footer compares the time with the agenda (minutes left or over) |
| Speaker console | `/#/speaker` | Second screen: current and next slide, notes, slide timer. Synced with Present, either can drive |
| Print | `/print` or `/print/<session>` | All slides stacked for printing — open in any browser and Cmd+P to PDF (one 16:9 page per slide) |

Presenter keys:

| Key | Action |
|---|---|
| <kbd>→</kbd> / <kbd>←</kbd> | Next / previous slide (crosses into the next session) |
| <kbd>N</kbd> | Notes |
| <kbd>S</kbd> | Speaker console |
| <kbd>O</kbd> | Overview |
| <kbd>F</kbd> | Full screen |
| <kbd>B</kbd> | Black screen |
| <kbd>?</kbd> | Help |

Settings (⚙) offer three things:

- shift the whole agenda when you start late;
- a rehearsal clock for dry runs;
- show the instructor notes inside the guide.

## Content

`content/NN-<id>.md` is one file per agenda row. The front matter is the agenda entry (`id`, `start`, `end`, `title`, `type`, `kind`, `summary`); `test/content.test.ts` pins it to the agreed agenda. A line containing only `---` starts a new slide. In the guide, all slides of a session render as one page. Extensions to Markdown, all rendered by `server/markdown.ts`:

| Syntax | Effect |
|---|---|
| `:::notes` … `:::` | Speaker notes. Shown in the presenter drawer and the console, never on the slide |
| `:::option-a` / `:::option-b` | Capella / Enterprise Edition call-outs, filtered by the top-bar selector |
| `:::tip` `:::info` `:::warn` `:::checkpoint` `:::answer` `[title]` | Call-outs |
| `:::compare` with `:::col [title]` | Side-by-side columns |
| `:::guide-only` / `:::slides-only` | Content for one view only |
| `:::live <panel> k=v …` | A live demo (`public/panels.js`); the inner Markdown is the fallback |
| ```` ```code file=<repo path> from="text" to="exact line" \| lines=N title="…" ```` | A snippet read from the repository at render time. `npm test` fails if the anchor disappears |
| `- [ ] step` | A checkbox the attendee view remembers |
| `<!-- class: title -->`, `<!-- eyebrow: … -->` | Slide class, small label |

Edit a Markdown file and reload the browser: sessions are rendered on every request.

## Live demos

All of them are offline and in-process. Each runs on the data generator's `tiny` dataset (about 8,600 documents, with every Lab 3 trap present), written to the OS temp directory at first use.

| Panel | Session | Runs |
|---|---|---|
| `tour` | Welcome, Modules 1–2 | Three copies of the real API side by side (Couchbase adapter over the SDK stand-in, MongoDB adapter over the driver stand-in, reference backend). Shows each request and what each database stores. Each browser gets its own copy |
| `assess` | Lab 1 | `migration-toolkit` assess → `migration-inventory.md`, with the generator's answer key |
| `validator`, `atlas-plan` | Lab 2 | The `atlas-assets` validators on migrated documents (break them on purpose); everything `setup:atlas` creates |
| `traps`, `rehearse` | Lab 3 | Each planted trap through `transformRecord` (editable); load + validate, with a classic transformer bug planted on request |
| `concurrency` | Lab 4 | CAS vs `version`, `getAndLock` vs lease, on both adapters |
| `golden`, `replay` | Lab 5 | Legacy UDFs vs domain services; Eventing vs Atlas Trigger when a change is delivered twice |
| `cdc` | Module 5 | The Lab 6 pipeline code end to end: runbook order vs wrong order, Kafka records, validation, reverse sync |

The stand-ins do not parse SQL++ or run aggregations. Read models (Policy 360, aging, search) therefore run on the reference backend here, and on the real clusters in the labs.
